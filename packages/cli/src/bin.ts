import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyEventHashChain, type LedgerNote, type RunRecord } from '@berrycode/core';
import type { SqliteStateStore } from '@berrycode/engines';

export interface CliOptions { readonly cwd?: string; readonly dshHome?: string; }
export interface CliResult { readonly exitCode: number; readonly stdout: string; readonly stderr: string; }

interface SqliteCtx { readonly sqlite: typeof import('node:sqlite'); readonly engines: typeof import('@berrycode/engines'); readonly dbPath: string; readonly store: SqliteStateStore; }

const USAGE = [
  'Usage: berrycode <command> [options]',
  '  check                                 Run Rung 1 diff-guard + Rung 2 native analyzers (no SQLite, no .git/hooks)',
  '  status                                Show active BerryCode Run summary or IDLE (never creates DB)',
  '  debt [query]                          List active debt ledger notes via searchLedgerNotes',
  '  rollback [runId]                      Create non-destructive crash snapshot ref without moving HEAD',
  '  selftest                              Run 12-leg BerryCode synthetic detector selftest',
  '  export [--curia|--json] [--run <id>]  Export flight report to $DSH_HOME/berrycode/exports/ (+ <cwd>/.agents)',
  '  --help                                Show this help message',
].join('\n');

const ok = (text: string): CliResult => ({ exitCode: 0, stdout: text.endsWith('\n') ? text : `${text}\n`, stderr: '' });
const fail = (text: string): CliResult => ({ exitCode: 1, stdout: '', stderr: text.endsWith('\n') ? text : `${text}\n` });
const resolveDshHome = (dshHome?: string): string => dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh');

function findActiveRun(store: SqliteStateStore, cwd: string): RunRecord | null {
  const abs = resolve(cwd), real = existsSync(abs) ? realpathSync(abs) : abs;
  return store.getActiveRun(abs) ?? (real !== abs ? store.getActiveRun(real) : null);
}

async function resolveGitInfo(cwd: string): Promise<{ isGit: boolean; gitCommonDir: string }> {
  const { execHardenedGit } = await import('@berrycode/engines');
  const inside = await execHardenedGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') return { isGit: false, gitCommonDir: resolve(cwd) };
  const common = await execHardenedGit(cwd, ['rev-parse', '--git-common-dir']);
  return { isGit: true, gitCommonDir: common.exitCode === 0 && common.stdout.trim() ? resolve(cwd, common.stdout.trim()) : resolve(cwd) };
}

type StoreRes<T> = { readonly status: 'no_sqlite' | 'no_db' } | { readonly status: 'tampered'; readonly detail: string } | { readonly status: 'ok'; readonly value: T };

async function withExistingStore<T>(cwd: string, dshHome: string | undefined, fn: (ctx: SqliteCtx) => T): Promise<StoreRes<T>> {
  let sqlite: typeof import('node:sqlite'), engines: typeof import('@berrycode/engines');
  try { [sqlite, engines] = await Promise.all([import('node:sqlite'), import('@berrycode/engines')]); } catch { return { status: 'no_sqlite' }; }
  const { dbPath } = engines.resolveExternalDbPath((await resolveGitInfo(cwd)).gitCommonDir, dshHome);
  if (!existsSync(dbPath)) return { status: 'no_db' };
  let store: SqliteStateStore | undefined;
  try {
    if (statSync(dbPath).size === 0) return { status: 'tampered', detail: 'state.db is empty (truncated)' };
    const probe = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const qc = (probe.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined)?.quick_check;
      const uv = Number((probe.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0);
      if (qc !== 'ok' || uv < 1) return { status: 'tampered', detail: qc !== 'ok' ? `quick_check=${qc ?? 'failed'}` : 'uninitialized schema (user_version=0)' };
    } finally { probe.close(); }
    store = engines.SqliteStateStore.open({ dbPath });
    return { status: 'ok', value: fn({ sqlite, engines, dbPath, store }) };
  } catch (err) { return { status: 'tampered', detail: err instanceof Error ? err.message : String(err) }; }
  finally { store?.close(); }
}

async function cmdCheck(cwd: string): Promise<CliResult> {
  const { execHardenedGit, runDiffGuard, runNativeAnalyzers } = await import('@berrycode/engines');
  const { isGit } = await resolveGitInfo(cwd);
  let diffText = '';
  if (isGit) {
    const headDiff = await execHardenedGit(cwd, ['diff', 'HEAD']);
    diffText = headDiff.exitCode === 0 ? headDiff.stdout : (await execHardenedGit(cwd, ['diff'])).stdout;
  }
  const guard = runDiffGuard({ repoRoot: cwd, diffText, changedPaths: [] });
  const analyzers = await runNativeAnalyzers(cwd, []);
  const passed = guard.ok && analyzers.ok;
  const lines = [
    `BerryCode check (${isGit ? 'git' : 'non-git'}): ${passed ? 'PASS' : 'FAIL'}`,
    `  diff-guard: ${guard.ok ? 'PASS' : 'FAIL'} (${guard.findings.length} findings, ${guard.durationMs}ms)`,
    ...guard.findings.map((f) => `    [${f.severity}] ${f.ruleId} ${f.path}${f.line ? `:${f.line}` : ''} - ${f.message}`),
    `  analyzers: ${analyzers.ok ? 'PASS' : 'FAIL'} (ran=[${analyzers.analyzersRun.join(', ')}], ${analyzers.findings.length} findings, ${analyzers.durationMs}ms)`,
    ...analyzers.findings.map((f) => `    [${f.severity}] ${f.analyzer} ${f.path}${f.line ? `:${f.line}` : ''} - ${f.message}`),
  ];
  return { exitCode: passed ? 0 : 1, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

async function cmdStatus(cwd: string, dshHome?: string): Promise<CliResult> {
  const res = await withExistingStore(cwd, dshHome, ({ store }) => {
    const sentinel = store.assertIntegritySentinel();
    if (!sentinel.ok) return fail(`CONTROL_PLANE_TAMPERED: ${sentinel.detail}`);
    const run = findActiveRun(store, cwd);
    if (!run) return ok('BerryCode status: IDLE (no active run) | sentinel=OK');
    const chain = verifyEventHashChain(store.listEvents(run.runId));
    if (!chain.ok) return fail(`CONTROL_PLANE_TAMPERED: broken event chain at index ${chain.brokenAtIndex}`);
    const snap = store.runInShortTx((tx) => ({ reqs: tx.listRequirements(run.runId), units: tx.listUnits(run.runId), oracles: tx.listOracles(run.runId) }));
    const done = snap.units.filter((u) => u.status === 'done').length, proven = snap.oracles.filter((o) => o.proofStatus === 'proven').length;
    return ok(`BerryCode status: run=${run.runId} state=${run.state} tier=T${run.tier} rev=${run.objectiveRevision} epoch=${run.workspaceTreeEpoch} reqs=${snap.reqs.length} units=${done}/${snap.units.length} oracles=${proven}/${snap.oracles.length} sentinel=OK tokens=${run.spentTokens} usd=${run.spentUsd.toFixed(4)}`);
  });
  if (res.status === 'tampered') return fail(`CONTROL_PLANE_TAMPERED: ${res.detail}`);
  return res.status === 'ok' ? res.value : ok(`BerryCode status: IDLE (${res.status === 'no_sqlite' ? 'sqlite unavailable' : 'no active run'})`);
}

async function cmdDebt(cwd: string, args: readonly string[], dshHome?: string): Promise<CliResult> {
  const query = args.join(' ').trim();
  const res = await withExistingStore(cwd, dshHome, ({ sqlite, dbPath, store }) => {
    const seen = new Map<string, LedgerNote>();
    for (const n of store.searchLedgerNotes(query || 'debt', undefined, 16_384)) {
      if (n.kind === 'debt' && n.status !== 'retired') seen.set(n.noteId, n);
    }
    if (!query) {
      const ro = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        for (const r of ro.prepare("SELECT note_id,scope_path,title,summary,status FROM ledger_notes WHERE kind='debt' AND status!='retired' ORDER BY updated_at DESC,note_id ASC").all() as Record<string, unknown>[]) {
          const id = String(r.note_id);
          if (!seen.has(id)) seen.set(id, { noteId: id, kind: 'debt', scopePath: String(r.scope_path), title: String(r.title), summary: String(r.summary), ceiling: null, dueAt: null, maxFileLoc: null, upgradePlan: null, status: String(r.status) as LedgerNote['status'] });
        }
      } finally { ro.close(); }
    }
    return [...seen.values()];
  });
  if (res.status === 'tampered') return fail(`CONTROL_PLANE_TAMPERED: ${res.detail}`);
  if (res.status !== 'ok' || res.value.length === 0) return ok('No active debt ledger');
  return ok([`Active debt ledger (${res.value.length}):`, ...res.value.map((n) => `- [${n.status}] ${n.noteId} (${n.scopePath}) ${n.title}: ${n.summary}`)].join('\n'));
}

async function cmdRollback(cwd: string, args: readonly string[], dshHome?: string): Promise<CliResult> {
  if (!(await resolveGitInfo(cwd)).isGit) return fail(`Rollback requires a git repository: ${cwd}`);
  const { recoverCrashNonDestructively } = await import('@berrycode/engines');
  const existing = await withExistingStore(cwd, dshHome, ({ store }) => findActiveRun(store, cwd));
  const activeRun = existing.status === 'ok' ? existing.value : null;
  const runId = args[0]?.trim() || activeRun?.runId || 'manual';
  const plan = await recoverCrashNonDestructively({ repoRoot: cwd, runId, state: activeRun?.state ?? 'PAUSED', activeUnitId: activeRun?.activeUnitId ?? null, managedPaths: [], pendingIntegrationTreeSha: activeRun?.pendingIntegrationTreeSha ?? null });
  return ok(`Rollback snapshot complete: run=${plan.runId} crashRef=${plan.crashRef ?? 'none'} clearedLocks=${plan.clearedLocks.length} restored=${plan.restoredPaths.length} preservedWip=${plan.preservedWipPaths.length}`);
}

async function cmdSelftest(): Promise<CliResult> {
  const { runBerrySelftest } = await import('@berrycode/engines');
  const report = await runBerrySelftest();
  const lines = [
    `BerryCode selftest: ${report.ok ? 'PASS' : 'FAIL'} (${report.passed}/${report.total}) in ${report.durationMs}ms`,
    ...report.legs.map((l) => `  [${l.ok ? 'PASS' : 'FAIL'}] #${String(l.leg).padStart(2, '0')} ${l.name} (${l.durationMs}ms): ${l.detail}`),
  ];
  return { exitCode: report.ok && report.passed === 12 ? 0 : 1, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

async function cmdExport(cwd: string, args: readonly string[], dshHome?: string): Promise<CliResult> {
  let writeCuria = false, jsonMode = false, explicitRunId: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === '--curia') writeCuria = true;
    else if (arg === '--json') jsonMode = true;
    else if (arg === '--run' || arg.startsWith('--run=')) { explicitRunId = arg === '--run' ? args[++i] : arg.slice(6); if (!explicitRunId || explicitRunId.startsWith('-')) return fail('Missing value for --run'); }
    else return fail(`Unknown export option: ${arg}`);
  }
  const res = await withExistingStore(cwd, dshHome, ({ sqlite, engines, dbPath, store }) => {
    let runId = explicitRunId ?? findActiveRun(store, cwd)?.runId;
    if (!runId) {
      const ro = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try { runId = (ro.prepare('SELECT run_id FROM runs ORDER BY updated_at DESC LIMIT 1').get() as { run_id?: string } | undefined)?.run_id; } finally { ro.close(); }
    }
    if (!runId) return fail('No run found to export');
    try {
      const r = engines.exportFlightReport({ store, runId, exportDir: join(resolveDshHome(dshHome), 'berrycode', 'exports'), ...(writeCuria ? { writeCuriaDir: join(cwd, '.agents') } : {}) });
      if (jsonMode) return ok(JSON.stringify(r, null, 2));
      return ok([`Exported run ${runId} (chain=${r.eventChainValid ? 'VALID' : 'BROKEN'}, ${r.durationMs}ms)`, `json: ${r.jsonPath}`, `md: ${r.mdPath}`, ...(r.curiaReportPath ? [`curiaReport: ${r.curiaReportPath}`] : []), ...(r.curiaNotePath ? [`curiaNote: ${r.curiaNotePath}`] : [])].join('\n'));
    } catch (err) { if (err instanceof engines.ControlPlaneTamperedError) throw err; return fail(err instanceof Error ? err.message : String(err)); }
  });
  if (res.status === 'tampered') return fail(`CONTROL_PLANE_TAMPERED: ${res.detail}`);
  return res.status === 'ok' ? res.value : fail(res.status === 'no_sqlite' ? 'Export requires node:sqlite support' : `No BerryCode state DB found for workspace: ${cwd}`);
}

export async function runCli(argv: readonly string[], options?: CliOptions): Promise<CliResult> {
  const cwd = resolve(options?.cwd ?? process.cwd()), dshHome = options?.dshHome, [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') return ok(USAGE);
  if (!['check', 'status', 'debt', 'rollback', 'selftest', 'export'].includes(cmd)) return fail(`Unknown command: ${cmd}\n${USAGE}`);
  if (rest.includes('--help') || rest.includes('-h')) return ok(USAGE);
  const badFlag = cmd !== 'export' ? rest.find((a) => a.startsWith('-')) : undefined;
  if (badFlag) return fail(`Unknown option: ${badFlag}\n${USAGE}`);
  if ((cmd === 'check' || cmd === 'status' || cmd === 'selftest') && rest.length > 0) return fail(`Unexpected argument: ${rest[0]}\n${USAGE}`);
  if (cmd === 'check') return cmdCheck(cwd);
  if (cmd === 'status') return cmdStatus(cwd, dshHome);
  if (cmd === 'debt') return cmdDebt(cwd, rest, dshHome);
  if (cmd === 'rollback') return cmdRollback(cwd, rest, dshHome);
  return cmd === 'selftest' ? cmdSelftest() : cmdExport(cwd, rest, dshHome);
}

const mainArg = process.argv[1];
if (mainArg && (import.meta.url === pathToFileURL(mainArg).href || (existsSync(mainArg) && import.meta.url === pathToFileURL(realpathSync(mainArg)).href))) {
  const res = await runCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.exitCode;
}
