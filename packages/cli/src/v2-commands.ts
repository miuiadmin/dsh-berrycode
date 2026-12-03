/**
 * BerryCode 2.0 CLI subcommands: `migrate` & `auth-token` (Layer 3b).
 * Strictly zero static `node:sqlite` imports (lazy dynamic import only).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export interface V2CliDeps {
  readonly cwd: string;
  readonly dshHome?: string;
  readonly isTty?: boolean;
  readonly ppidChain?: readonly number[];
  readonly safeReal: (p: string) => string;
  readonly resolveGitInfo: (cwd: string) => Promise<{ isGit: boolean; gitCommonDir: string; repoRoot: string }>;
  readonly loadActiveOwnerPids: (
    cwd: string,
    dshHome?: string,
  ) => Promise<
    | { readonly status: 'ok'; readonly pids: ReadonlySet<number> }
    | { readonly status: 'tampered'; readonly detail: string }
  >;
}

export interface V2CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const ok = (text: string): V2CliResult => ({ exitCode: 0, stdout: text.endsWith('\n') ? text : `${text}\n`, stderr: '' });
const fail = (text: string): V2CliResult => ({ exitCode: 1, stdout: '', stderr: text.endsWith('\n') ? text : `${text}\n` });

/**
 * V2-R3 A1: `ps` is never resolved through PATH (a model child process can plant a fake `ps` first on PATH and hide the
 * agent host from the ppid chain). Absolute binary only, scrubbed environment (no PATH lookup, no locale/PS_* vars).
 */
const PS_ENV = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' } as const;
const PS_CANDIDATES = ['/bin/ps', '/usr/bin/ps'] as const;
const MAX_PPID_DEPTH = 16;

export type PsRunner = (pid: number) => string | null;
export type PpidChainResult = { readonly ok: true; readonly chain: number[] } | { readonly ok: false; readonly reason: string };

export function resolvePsPath(): string | null {
  for (const cand of PS_CANDIDATES) {
    if (existsSync(cand)) return cand;
  }
  // Only when no absolute candidate exists: ask the shell builtin (`command -v` never runs a PATH binary itself).
  try {
    const out = execFileSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8', env: PS_ENV, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return isAbsolute(out) && existsSync(out) ? out : null;
  } catch {
    return null;
  }
}

function runPsAbsolute(pid: number): string | null {
  const psPath = resolvePsPath();
  if (!psPath) return null;
  const exec = (columns: string): string | null => {
    try {
      return execFileSync(psPath, ['-o', columns, '-p', String(pid)], {
        encoding: 'utf8',
        env: PS_ENV,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null;
    }
  };
  const withSess = exec('ppid=,sess=');
  if (withSess !== null) return withSess;
  // busybox ps has no `sess` column: fall back to ppid only (`-` placeholder), which just requires reaching pid 1.
  const ppidOnly = exec('ppid=');
  return ppidOnly === null ? null : `${ppidOnly.trim()} -`;
}

/**
 * Walks ppid -> ... -> 1 and returns the chain for the owner-pid check. Fails closed (ok=false) when the walk does not
 * terminate at pid 1, or at a session leader (pid === sess) above which `ps` cannot continue: a truncated chain would
 * let ancestors of the caller escape the check. `runPs` is injectable for tests only.
 */
export function collectPpidChain(runPs: PsRunner = runPsAbsolute, ppid = process.ppid): PpidChainResult {
  const chain: number[] = [];
  let cur = ppid;
  let leaderSeen = false;
  for (let depth = 0; depth < MAX_PPID_DEPTH; depth += 1) {
    if (!Number.isSafeInteger(cur) || cur <= 0) {
      return { ok: false, reason: `ppid chain broken: non-positive pid ${String(cur)} at depth ${depth}` };
    }
    chain.push(cur);
    if (cur === 1) return { ok: true, chain };
    const out = runPs(cur);
    const match = out ? /^(\d+)\s+(\d+|-)\s*$/.exec(out.trim()) : null;
    if (!match) {
      return leaderSeen
        ? { ok: true, chain }
        : { ok: false, reason: `ppid chain does not terminate at pid 1 or at a session leader (ps failed for pid ${cur})` };
    }
    const next = Number(match[1]);
    const sess = Number(match[2]);
    if (sess === cur) leaderSeen = true;
    if (next <= 0 || next === cur) {
      return { ok: false, reason: `ppid chain does not terminate at pid 1 or at a session leader (pid ${cur} -> ${next})` };
    }
    cur = next;
  }
  return { ok: false, reason: `ppid chain exceeds ${MAX_PPID_DEPTH} levels without reaching pid 1` };
}

function parseAuthTokenFlags(
  rest: readonly string[],
): { readonly ok: true; readonly note?: string; readonly noteId?: string } | { readonly ok: false; readonly err: string } {
  let note: string | undefined;
  let noteId: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i]!;
    if (a === '--note') note = rest[++i];
    else if (a.startsWith('--note=')) note = a.slice(7);
    else if (a === '--note-id') noteId = rest[++i];
    else if (a.startsWith('--note-id=')) noteId = a.slice(10);
    else return { ok: false, err: `Unknown auth-token option: ${a}` };
  }
  return { ok: true, ...(note ? { note } : {}), ...(noteId ? { noteId } : {}) };
}

export type MigrateErrorMapper = (
  err: unknown,
) => { readonly status: string; readonly detail?: string };

const isPidAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

function ownershipAt(
  db: InstanceType<typeof import('node:sqlite').DatabaseSync>,
  runId: string,
  sess: unknown,
  pid: number,
  startedAt: unknown,
): number | null {
  try {
    const row = db
      .prepare("SELECT created_at,payload_json FROM events WHERE run_id=? AND kind='recovery' ORDER BY seq DESC LIMIT 1")
      .get(runId) as { created_at?: unknown; payload_json?: string } | undefined;
    const p = row?.payload_json ? (JSON.parse(row.payload_json) as { newOwnerSessionId?: unknown; newOwnerPid?: unknown }) : null;
    if (p?.newOwnerSessionId === sess && p?.newOwnerPid === pid && Number.isFinite(Number(row?.created_at))) {
      return Number(row!.created_at);
    }
  } catch {
    // ignore missing/malformed recovery event and fall back to started_at
  }
  const started = Number(startedAt);
  return Number.isFinite(started) ? started : null;
}

function findLiveLeaseRun(
  sqlite: typeof import('node:sqlite'),
  engines: typeof import('@berrycode/engines'),
  dbPath: string,
): string | null {
  const ro = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!ro.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get()) return null;
    const rows = ro
      .prepare("SELECT run_id,owner_session_id,owner_pid,lease_expires_at,started_at FROM runs WHERE state != 'IDLE'")
      .all() as Record<string, unknown>[];
    const now = Date.now();
    for (const r of rows) {
      const pid = Number(r.owner_pid);
      if (!(Number(r.lease_expires_at) > now) || !Number.isSafeInteger(pid) || pid <= 0) continue;
      const runId = String(r.run_id ?? '');
      const alive = engines.isOwnerProcessAlive({
        pid,
        pidAlive: isPidAlive,
        identityEnabled: true,
        processStartEpoch: engines.processStartEpoch,
        ownershipRecordedAt: ownershipAt(ro, runId, r.owner_session_id, pid, r.started_at),
      });
      if (alive) return `Refusing migrate while active run ${runId} holds a live lease (owner_pid=${pid})`;
    }
    return null;
  } finally {
    ro.close();
  }
}

export async function runCmdMigrate(
  deps: Pick<V2CliDeps, 'cwd' | 'dshHome' | 'resolveGitInfo'> & { readonly mapStoreError?: MigrateErrorMapper },
): Promise<V2CliResult> {
  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return fail('Migrate requires node:sqlite support');
  }
  const engines = await import('@berrycode/engines');
  const { gitCommonDir } = await deps.resolveGitInfo(deps.cwd);
  const { dbPath } = engines.resolveExternalDbPath(gitCommonDir, deps.dshHome);
  if (!existsSync(dbPath)) return ok(`No BerryCode state DB found for workspace: ${deps.cwd}`);
  try {
    const liveConflict = findLiveLeaseRun(sqlite, engines, dbPath);
    if (liveConflict) return fail(liveConflict);
    const db = new sqlite.DatabaseSync(dbPath);
    let report: ReturnType<typeof engines.runSqliteMigrations>;
    try {
      report = engines.runSqliteMigrations(db, { dbPath });
    } finally {
      db.close();
    }
    // Full open re-checks schema inventory, sentinel and event hash chains after migrating.
    engines.SqliteStateStore.open({ dbPath }).close();
    if (report.appliedVersions.length === 0 && report.fromVersion === report.toVersion) {
      return ok(`BerryCode state DB already at v${report.toVersion}; nothing to migrate: ${dbPath}`);
    }
    const backup = report.backupPath ? `\nbackup: ${report.backupPath}` : '';
    return ok(`Migrated BerryCode state DB v${report.fromVersion} -> v${report.toVersion}: ${dbPath}${backup}`);
  } catch (err) {
    const mapped = deps.mapStoreError?.(err);
    const detail = mapped?.detail ?? (err instanceof Error ? err.message : String(err));
    return fail(mapped?.status === 'tampered' ? `CONTROL_PLANE_TAMPERED: ${detail}` : detail);
  }
}

/**
 * V2-R14 / item 16: a tampered store is refused by the sentinel, but its recorded owner pids are still read raw
 * (read-only, lazy node:sqlite) so the ppid-chain owner check is never skipped. Unreadable -> empty set.
 */
export async function readRawOwnerPids(
  deps: Pick<V2CliDeps, 'cwd' | 'dshHome' | 'resolveGitInfo'>,
): Promise<Set<number>> {
  const pids = new Set<number>();
  try {
    const sqlite = await import('node:sqlite');
    const engines = await import('@berrycode/engines');
    const { gitCommonDir } = await deps.resolveGitInfo(deps.cwd);
    const { dbPath } = engines.resolveExternalDbPath(gitCommonDir, deps.dshHome);
    if (!existsSync(dbPath)) return pids;
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare("SELECT owner_pid FROM runs WHERE state != 'IDLE'").all() as { owner_pid?: unknown }[];
      for (const r of rows) {
        const pid = Number(r.owner_pid);
        if (Number.isSafeInteger(pid) && pid > 1) pids.add(pid);
      }
    } finally {
      db.close();
    }
  } catch {
    /* unreadable store: TTY + ppid=1 checks still apply */
  }
  return pids;
}

export async function runCmdAuthToken(args: readonly string[], deps: V2CliDeps): Promise<V2CliResult> {
  const [runId, action, ...rest] = args;
  const authMod = await import('@berrycode/engines/auth-token');
  if (!runId || !action || !authMod.VALID_AUTH_TOKEN_ACTIONS.has(action)) {
    return fail(
      'Usage: berrycode auth-token <runId> <amend|pause|resume|replan|abort|cancel|retire-debt> [--note <text>] [--note-id <id>]',
    );
  }
  const parsed = parseAuthTokenFlags(rest);
  if (!parsed.ok) return fail(parsed.err);
  const pidsRes = await deps.loadActiveOwnerPids(deps.cwd, deps.dshHome);
  if (pidsRes.status === 'tampered' && action !== 'abort') {
    return fail(`CONTROL_PLANE_TAMPERED: ${pidsRes.detail}`);
  }
  let ppidChain: readonly number[];
  if (deps.ppidChain) {
    ppidChain = deps.ppidChain;
  } else {
    const collected = collectPpidChain();
    if (!collected.ok) return fail(`berrycode auth-token refused: ${collected.reason}`);
    ppidChain = collected.chain;
  }
  const callerCheck = authMod.assertHumanCliCaller({
    isTty: deps.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ppidChain,
    activeOwnerPids: pidsRes.status === 'ok' ? pidsRes.pids : await readRawOwnerPids(deps),
  });
  if (!callerCheck.ok) return fail(callerCheck.reason);
  const { gitCommonDir } = await deps.resolveGitInfo(deps.cwd);
  const repoHash = createHash('sha256').update(deps.safeReal(gitCommonDir)).digest('hex').slice(0, 16);
  try {
    const minted = authMod.mintOutOfBandAuthToken({
      ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
      repoHash,
      runId,
      action: action as import('@berrycode/engines/auth-token').AuthTokenAction,
      ...(parsed.note ? { note: parsed.note } : {}),
      ...(parsed.noteId ? { noteId: parsed.noteId } : {}),
    });
    return ok(`Minted one-shot human auth token (expires ${new Date(minted.expiresAt).toISOString()}):\n${minted.token}`);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}


/**
 * One unresolved git checkpoint recorded by the host as `checkpoint{action:…}`: F7 `pending_git_undo` (in-dispatch direct-child
 * commit carrying locked/forbidden paths; `/berry resume` applies a guarded soft reset) or R7 `pending_git_head_restore`
 * (HEAD moved to a non-child commit; display only — HEAD is never moved automatically).
 */
export interface PendingGitUndoView {
  readonly action: 'pending_git_undo' | 'pending_git_head_restore';
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly capturedHead: string;
  readonly head: string;
  readonly offenders: readonly string[];
  readonly reason: string;
}

type EventSource = { listEvents(runId: string): readonly { readonly kind: string; readonly payloadJson: string }[] };

/**
 * V2-R5 (R4 residual): read-only view of the latest unresolved `pending_git_undo` of a run. Mirrors the host's
 * `loadPendingGitUndo` (packages/dsh-host/src/bridges/firewall-git-undo.ts) without importing the host: the CLI has
 * zero runtime deps. A later `pending_git_undo_resolved` clears it; malformed records are ignored.
 */
export function readPendingGitUndo(runId: string, store: EventSource): PendingGitUndoView | null {
  let pending: PendingGitUndoView | null = null;
  for (const ev of store.listEvents(runId)) {
    if (ev.kind !== 'checkpoint') continue;
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(ev.payloadJson) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (p.action === 'pending_git_undo_resolved') pending = null;
    if (p.action !== 'pending_git_undo' && p.action !== 'pending_git_head_restore') continue;
    if (typeof p.capturedHead !== 'string' || typeof p.head !== 'string' || !Array.isArray(p.offenders)) continue;
    pending = {
      action: p.action,
      runId,
      workspaceRoot: typeof p.workspaceRoot === 'string' ? p.workspaceRoot : '',
      capturedHead: p.capturedHead,
      head: p.head,
      offenders: p.offenders.filter((o): o is string => typeof o === 'string'),
      reason: typeof p.reason === 'string' ? p.reason : '',
    };
  }
  return pending;
}

const shortOid = (oid: string): string => oid.slice(0, 12);

/**
 * R7 `pending_git_head_restore` block: HEAD was moved to a non-child commit inside a dispatch; files were restored from the
 * captured tree, HEAD is not moved automatically — a human decides (`git reset --hard/--soft <captured>` or keep the new HEAD).
 * Pure read; no next step touches the worktree on the operator's behalf.
 */
function renderPendingGitHeadRestore(rec: PendingGitUndoView, opts: { readonly currentHead: string | null; readonly withheld: boolean }): string {
  const lines = [
    `pending_git_head_restore: run=${rec.runId} (HEAD moved to a non-child commit inside a dispatch; not moved automatically — human decision)`,
    `  captured=${shortOid(rec.capturedHead)} head=${shortOid(rec.head)} current=${opts.currentHead ? shortOid(opts.currentHead) : 'unknown'}` +
      (rec.reason ? ` reason=${rec.reason}` : ''),
    '  next: inspect `git log --oneline -5`; either keep the new HEAD or restore the captured one yourself (e.g. `git reset --hard <captured>`); ' +
      'then clear CONTROL_PLANE_TAMPERED with `berrycode rollback --reanchor` if still paused',
  ];
  if (opts.withheld) lines.push('  note: run is CONTROL_PLANE_TAMPERED; `/berry resume` stays withheld until `berrycode rollback --reanchor`');
  return lines.join('\n');
}

/**
 * The `pending_git_undo` block for `berrycode status`. Next step is `/berry resume` (the host applies the guarded undo)
 * once the operator cleared CONTROL_PLANE_TAMPERED with `berrycode rollback --reanchor`; until then that is the step.
 */
export function renderPendingGitUndo(rec: PendingGitUndoView, opts: { readonly currentHead: string | null; readonly withheld: boolean }): string {
  if (rec.action === 'pending_git_head_restore') {
    return renderPendingGitHeadRestore(rec, opts);
  }
  const lines = [
    `pending_git_undo: run=${rec.runId} (in-dispatch commit ${shortOid(rec.head)} still carries locked/forbidden paths)`,
    `  captured=${shortOid(rec.capturedHead)} head=${shortOid(rec.head)} current=${opts.currentHead ? shortOid(opts.currentHead) : 'unknown'}` +
      (rec.reason ? ` reason=${rec.reason}` : ''),
    ...rec.offenders.map((o) => `  offender: ${o}`),
    opts.withheld
      ? '  next: run `berrycode rollback --reanchor` (TTY, human) to clear CONTROL_PLANE_TAMPERED, then `/berry resume` applies the guarded undo'
      : '  next: `/berry resume` after `berrycode rollback --reanchor` cleared CONTROL_PLANE_TAMPERED (resume applies the guarded soft reset)',
  ];
  return lines.join('\n');
}
