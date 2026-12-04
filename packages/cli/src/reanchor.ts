/**
 * V2-R3 S1 escape hatch (`berrycode rollback --reanchor`, TTY + ppid-chain gated like `auth-token`): after an operator
 * repaired state.db by hand the rollback anchor legitimately no longer matches. This re-anchors from the CURRENT DB and
 * clears the CONTROL_PLANE_TAMPERED pause_reason of PAUSED runs through a hash-chained `tamper_cleared` transition, so the
 * DB stays internally consistent. A DB that is still internally inconsistent is refused, never legitimised.
 *
 * Loaded lazily by bin.ts (keeps bin.js under its byte cap and node:sqlite out of bin.js's static chunks).
 */
import { existsSync, unlinkSync } from 'node:fs';
import { computeEventHash, GENESIS_HASH } from '@berrycode/core';
import { readRawOwnerPids, type V2CliDeps, type V2CliResult } from './v2-commands.js';

const ok = (text: string): V2CliResult => ({ exitCode: 0, stdout: text.endsWith('\n') ? text : `${text}\n`, stderr: '' });
const fail = (text: string): V2CliResult => ({ exitCode: 1, stdout: '', stderr: text.endsWith('\n') ? text : `${text}\n` });

export interface ReanchorDeps {
  readonly cwd: string;
  readonly dshHome?: string;
  readonly isTty?: boolean;
  readonly ppidChain?: readonly number[];
  readonly resolveGitInfo: V2CliDeps['resolveGitInfo'];
  readonly loadActiveOwnerPids: V2CliDeps['loadActiveOwnerPids'];
  readonly collectPpidChain: () => { readonly ok: true; readonly chain: number[] } | { readonly ok: false; readonly reason: string };
}

type EnginesMod = typeof import('@berrycode/engines');
type SqliteMod = typeof import('node:sqlite');
type Db = InstanceType<SqliteMod['DatabaseSync']>;

export async function runCmdReanchor(deps: ReanchorDeps): Promise<V2CliResult> {
  const authMod = await import('@berrycode/engines/auth-token');
  let ppidChain: readonly number[];
  if (deps.ppidChain) {
    ppidChain = deps.ppidChain;
  } else {
    const collected = deps.collectPpidChain();
    if (!collected.ok) return fail(`berrycode rollback --reanchor refused: ${collected.reason}`);
    ppidChain = collected.chain;
  }
  const ownerPids = await deps.loadActiveOwnerPids(deps.cwd, deps.dshHome);
  const caller = authMod.assertHumanCliCaller({
    isTty: deps.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ppidChain,
    activeOwnerPids: ownerPids.status === 'ok' ? ownerPids.pids : await readRawOwnerPids(deps),
  });
  if (!caller.ok) return fail(`berrycode rollback --reanchor refused: ${caller.reason}`);
  const engines = await import('@berrycode/engines');
  const sqlite = await import('node:sqlite');
  const { gitCommonDir } = await deps.resolveGitInfo(deps.cwd);
  const { dbPath } = engines.resolveExternalDbPath(gitCommonDir, deps.dshHome);
  if (!existsSync(dbPath)) return fail(`No BerryCode state DB found for workspace: ${deps.cwd}`);
  const tampered = consistentTamperedRuns(sqlite, engines, dbPath);
  if (typeof tampered === 'string') return fail(tampered);
  // Drop the stale anchor: the next writable open rebuilds it from the current DB (first-upgrade path) after re-verifying.
  try {
    unlinkSync(engines.anchorPathFor(dbPath));
  } catch {
    /* absent */
  }
  // R14-B：凭据属于「被修复前的 DB 内容」，一并作废，避免重启后的宿主据它继续写一个已不再可信的 Run。
  try {
    unlinkSync(engines.credentialPathFor(dbPath));
  } catch {
    /* absent */
  }
  const cleared = clearTamperedRuns(sqlite, dbPath, tampered);
  if (cleared !== null) return fail(cleared);
  try {
    engines.SqliteStateStore.open({ dbPath }).close();
  } catch (err) {
    return fail(`CONTROL_PLANE_TAMPERED: re-anchored DB failed verification: ${err instanceof Error ? err.message : String(err)}`);
  }
  const suffix = tampered.length === 0 ? '' : `; cleared CONTROL_PLANE_TAMPERED for ${tampered.join(', ')} (now HUMAN_PAUSE, resumable)`;
  return ok(`Re-anchored BerryCode state DB from its current content: ${dbPath}${suffix}`);
}

/** Read-only pre-check: quick_check + the same run/event consistency rule as open; returns the PAUSED(TAMPERED) run ids or an error. */
function consistentTamperedRuns(sqlite: SqliteMod, engines: EnginesMod, dbPath: string): string[] | string {
  const ro: Db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  ro.exec('PRAGMA busy_timeout = 5000;');
  try {
    const qc = (ro.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined)?.quick_check;
    if (qc !== 'ok') return `CONTROL_PLANE_TAMPERED: state.db is still inconsistent (quick_check=${qc ?? 'failed'})`;
    const detail = engines.verifyRunsEventConsistency(ro);
    if (detail !== null) return `CONTROL_PLANE_TAMPERED: state.db is still internally inconsistent, refusing to re-anchor: ${detail}`;
    const rows = ro
      .prepare("SELECT run_id FROM runs WHERE pause_reason='CONTROL_PLANE_TAMPERED' AND state='PAUSED' ORDER BY run_id")
      .all() as { run_id: string }[];
    return rows.map((r) => r.run_id);
  } finally {
    ro.close();
  }
}

/** One BEGIN IMMEDIATE tx: row back to HUMAN_PAUSE + hash-chained `tamper_cleared` transition per run. Null on success. */
function clearTamperedRuns(sqlite: SqliteMod, dbPath: string, runIds: readonly string[]): string | null {
  const db: Db = new sqlite.DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    for (const runId of runIds) {
      const prev = db.prepare('SELECT event_hash FROM events WHERE run_id=? ORDER BY seq DESC LIMIT 1').get(runId) as
        | { event_hash?: string }
        | undefined;
      const payload = JSON.stringify({
        event: 'tamper_cleared',
        from: 'PAUSED',
        to: 'PAUSED',
        reason: 'HUMAN_PAUSE',
        pauseReason: 'HUMAN_PAUSE',
        previousPauseReason: 'CONTROL_PLANE_TAMPERED',
        clearedBy: 'berrycode rollback --reanchor',
      });
      const hash = computeEventHash(prev?.event_hash ?? GENESIS_HASH, 'transition', payload);
      const now = Date.now();
      db.prepare(
        "UPDATE runs SET pause_reason='HUMAN_PAUSE',updated_at=? WHERE run_id=? AND pause_reason='CONTROL_PLANE_TAMPERED'",
      ).run(now, runId);
      db.prepare("INSERT INTO events (run_id,unit_id,kind,event_hash,payload_json,created_at) VALUES (?,NULL,'transition',?,?,?)").run(
        runId,
        hash,
        payload,
        now,
      );
    }
    db.exec('COMMIT;');
    return null;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      /* not in tx */
    }
    return `CONTROL_PLANE_TAMPERED: unable to clear CONTROL_PLANE_TAMPERED: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    db.close();
  }
}
