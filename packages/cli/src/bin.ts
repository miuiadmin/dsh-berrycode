import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyEventHashChain, type LedgerNote, type RunRecord } from '@berrycode/core';

export interface CliOptions { readonly cwd?: string; readonly dshHome?: string; }
export interface CliResult { readonly exitCode: number; readonly stdout: string; readonly stderr: string; }

interface SqliteCtx { readonly engines: typeof import('@berrycode/engines'); readonly repoRoot: string; readonly store: import('@berrycode/engines').SqliteStateStore; }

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
const safeReal = (p: string): string => { const abs = resolve(p); try { return existsSync(abs) ? realpathSync(abs) : abs; } catch { return abs; } };

function findActiveRun(store: SqliteCtx['store'], repoRoot: string): RunRecord | null {
  const abs = resolve(repoRoot), real = safeReal(abs);
  return store.getActiveRun(abs) ?? (real !== abs ? store.getActiveRun(real) : null) ?? store.listRuns(true).find((r) => safeReal(r.workspaceRoot) === real) ?? null;
}

async function resolveGitInfo(cwd: string): Promise<{ isGit: boolean; gitCommonDir: string; repoRoot: string }> {
  const { execHardenedGit } = await import('@berrycode/engines/git-workspace');
  const abs = resolve(cwd), rev = await execHardenedGit(abs, ['rev-parse', '--is-inside-work-tree', '--git-common-dir', '--show-toplevel']);
  const [inside, common, top] = rev.stdout.trim().split(/\r?\n/);
  if (rev.exitCode !== 0 || inside !== 'true') return { isGit: false, gitCommonDir: abs, repoRoot: abs };
  return { isGit: true, gitCommonDir: common ? resolve(safeReal(abs), common) : abs, repoRoot: top ? resolve(safeReal(abs), top) : abs };
}

type StoreRes<T> = { readonly status: 'no_sqlite' | 'no_db' } | { readonly status: 'tampered' | 'refused'; readonly detail: string } | { readonly status: 'ok'; readonly value: T };

async function withExistingStore<T>(cwd: string, dshHome: string | undefined, fn: (ctx: SqliteCtx) => T): Promise<StoreRes<T>> {
  let sqlite: typeof import('node:sqlite');
  try { sqlite = await import('node:sqlite'); } catch { return { status: 'no_sqlite' }; }
  const engines = await import('@berrycode/engines'), { gitCommonDir, repoRoot } = await resolveGitInfo(cwd);
  const { dbPath } = engines.resolveExternalDbPath(gitCommonDir, dshHome);
  if (!existsSync(dbPath)) return { status: 'no_db' };
  let store: SqliteCtx['store'] | undefined;
  try {
    if (statSync(dbPath).size === 0) return { status: 'tampered', detail: 'state.db is empty (truncated)' };
    const probe = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      probe.exec('PRAGMA busy_timeout = 5000;');
      const qc = (probe.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined)?.quick_check;
      if (qc !== 'ok') return { status: 'tampered', detail: `quick_check=${qc ?? 'failed'}` };
    } finally { probe.close(); }
    store = engines.SqliteStateStore.open({ dbPath, readOnly: true });
    await store.bridgeMovedWorktreeRun(repoRoot);
    return { status: 'ok', value: fn({ engines, repoRoot, store }) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err), code = err instanceof Error ? (err as { readonly code?: unknown }).code : undefined;
    if (code === 'SCHEMA_NEEDS_MIGRATION' || code === 'SCHEMA_VERSION_TOO_NEW') return { status: 'refused', detail: `CONTROL_PLANE_TAMPERED: ${detail}` };
    return code === 'READ_ONLY_STORE_WRITE' ? { status: 'refused', detail } : { status: 'tampered', detail };
  }
  finally { store?.close(); }
}

async function cmdCheck(cwd: string): Promise<CliResult> {
  const [{ runDiffGuard, decodeDiffBytes }, { runNativeAnalyzers }, { execHardenedGit, listDirtyPaths, resolveSafePath, unbornStagedDiff }] = await Promise.all([import('@berrycode/engines/diff-guard'), import('@berrycode/engines/native-analyzers'), import('@berrycode/engines/git-workspace')]);
  const { isGit, repoRoot } = await resolveGitInfo(cwd);
  let diffText = '', stagedDiff = '', dirtyPaths: string[] = [], untrackedBytes = 0;
  if (isGit) {
    const [headDiff, cachedDiff, rawDirty] = await Promise.all([execHardenedGit(repoRoot, ['diff', 'HEAD', '--']), execHardenedGit(repoRoot, ['diff', '--cached', '--']), listDirtyPaths(repoRoot)]);
    // W88 / W89-F3：unborn HEAD（orphan 未提交）时 `git diff HEAD` 失败。工作树↔索引差分照取；staged 不再整体抑制
    // （新增暂存 slop 漏判），改经 unbornStagedDiff 以既有本地 ref 树为基线只判新增/改后重暂存内容，既有类文件不重判，与引擎 buildHostGitDiff 对齐。
    const unborn = headDiff.exitCode !== 0;
    const fallback = unborn ? await execHardenedGit(repoRoot, ['diff', '--']) : headDiff;
    diffText = fallback.exitCode === 0 ? fallback.stdout : '';
    stagedDiff = unborn ? await unbornStagedDiff(repoRoot) : (cachedDiff.exitCode === 0 ? cachedDiff.stdout : '');
    const dirty = rawDirty.filter((d) => d.status !== '!' && d.status !== 'R_ORIG'); dirtyPaths = dirty.map((d) => d.path);
    for (const d of dirty) if (d.untracked && !/[\r\n]/.test(d.path)) {
      const s = resolveSafePath(repoRoot, d.path); if (!s.insideRepo || s.nestedSubmodule) continue;
      try {
        const st = lstatSync(join(repoRoot, d.path)), buf = st.isFile() && st.size > 0 && st.size <= 512 * 1024 && untrackedBytes + st.size <= 4 * 1024 * 1024 ? readFileSync(s.resolvedPath) : null;
        const text = buf && buf.length <= 512 * 1024 ? decodeDiffBytes(buf) : null; if (text === null || text.length === 0) continue;
        untrackedBytes += buf!.length;
        const hunk = text.replace(/\r?\n$/, '').split(/\r?\n/).map((l) => `+${l}`);
        diffText += `${diffText && !diffText.endsWith('\n') ? '\n' : ''}diff --git a/${d.path} b/${d.path}\n--- /dev/null\n+++ b/${d.path}\n@@ -0,0 +1,${hunk.length} @@\n${hunk.join('\n')}\n`;
      } catch { /* skip unreadable untracked entry */ }
    }
  }
  let guard = runDiffGuard({ repoRoot, diffText, changedPaths: dirtyPaths });
  if (stagedDiff.trim() && stagedDiff !== diffText) {
    const sg = runDiffGuard({ repoRoot, diffText: stagedDiff, changedPaths: dirtyPaths }), seen = new Set(guard.findings.map((f) => `${f.ruleId}\0${f.path}\0${f.line ?? ''}\0${f.message}`));
    guard = { ok: guard.ok && sg.ok, durationMs: guard.durationMs + sg.durationMs, findings: [...guard.findings, ...sg.findings.filter((f) => !seen.has(`${f.ruleId}\0${f.path}\0${f.line ?? ''}\0${f.message}`))] };
  }
  const analyzers = await runNativeAnalyzers(repoRoot, dirtyPaths);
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
  const res = await withExistingStore(cwd, dshHome, ({ repoRoot, store }) => {
    const sentinel = store.assertIntegritySentinel(); if (!sentinel.ok) return fail(`CONTROL_PLANE_TAMPERED: ${sentinel.detail}`);
    const sentinelLabel = store.snapshotPinned ? 'PINNED@open (read-only WAL snapshot; post-open writes are not observable)' : 'OK'; const run = findActiveRun(store, repoRoot);
    if (!run) return ok(`BerryCode status: IDLE (no active run) | sentinel=${sentinelLabel}`);
    const chain = verifyEventHashChain(store.listEvents(run.runId)); if (!chain.ok) return fail(`CONTROL_PLANE_TAMPERED: broken event chain at index ${chain.brokenAtIndex}`);
    const snap = store.runInShortTx((tx) => ({ reqs: tx.listRequirements(run.runId), units: tx.listUnits(run.runId), oracles: tx.listOracles(run.runId) }));
    const done = snap.units.filter((u) => u.status === 'done').length, proven = snap.oracles.filter((o) => o.proofStatus === 'proven').length;
    return ok(`BerryCode status: run=${run.runId} state=${run.state} tier=T${run.tier} rev=${run.objectiveRevision} epoch=${run.workspaceTreeEpoch} reqs=${snap.reqs.length} units=${done}/${snap.units.length} oracles=${proven}/${snap.oracles.length} sentinel=${sentinelLabel} tokens=${run.spentTokens} usd=${run.spentUsd.toFixed(4)}`);
  });
  if (res.status === 'refused' || res.status === 'tampered') return fail(res.status === 'refused' ? res.detail : `CONTROL_PLANE_TAMPERED: ${res.detail}`);
  return res.status === 'ok' ? res.value : ok(`BerryCode status: IDLE (${res.status === 'no_sqlite' ? 'sqlite unavailable' : 'no active run'})`);
}

async function cmdDebt(cwd: string, args: readonly string[], dshHome?: string): Promise<CliResult> {
  const query = args.join(' ').trim();
  const res = await withExistingStore(cwd, dshHome, ({ repoRoot, store }) => {
    const real = safeReal(repoRoot), seen = new Map<string, LedgerNote>();
    for (const ws of [...new Set([repoRoot, resolve(cwd), real, ...store.listRuns().map((r) => r.workspaceRoot)].filter((w) => safeReal(w) === real))]) {
      for (const n of store.searchLedgerNotes(query || 'debt', undefined, 16_384, ws)) if (n.kind === 'debt' && n.status !== 'retired') seen.set(n.noteId, n);
      if (!query) for (const n of store.listLedgerNotes(ws, 'debt')) if (n.status !== 'retired' && !seen.has(n.noteId)) seen.set(n.noteId, n);
    }
    return [...seen.values()];
  });
  if (res.status === 'refused' || res.status === 'tampered') return fail(res.status === 'refused' ? res.detail : `CONTROL_PLANE_TAMPERED: ${res.detail}`);
  if (res.status !== 'ok' || res.value.length === 0) return ok('No active debt ledger');
  return ok([`Active debt ledger (${res.value.length}):`, ...res.value.map((n) => `- [${n.status}] ${n.noteId} (${n.scopePath}) ${n.title}: ${n.summary}`)].join('\n'));
}

async function cmdRollback(cwd: string, args: readonly string[]): Promise<CliResult> {
  const { isGit, repoRoot } = await resolveGitInfo(cwd); if (!isGit) return fail(`Rollback requires a git repository: ${cwd}`);
  const { recoverCrashNonDestructively } = await import('@berrycode/engines/forensics');
  const plan = await recoverCrashNonDestructively({ repoRoot, runId: args[0]?.trim() || 'manual', state: 'PAUSED', activeUnitId: null, managedPaths: [], pendingIntegrationTreeSha: null });
  return ok(`Rollback snapshot complete: run=${plan.runId}${plan.degraded ? ' DEGRADED(crash snapshot failed)' : ''} crashRef=${plan.crashRef ?? 'none'} clearedLocks=${plan.clearedLocks.length} restored=${plan.restoredPaths.length} deleted=${plan.deletedPaths?.length ?? 0} preservedWip=${plan.preservedWipPaths.length}`);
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
  const res = await withExistingStore(cwd, dshHome, ({ engines, repoRoot, store }) => {
    const abs = resolve(repoRoot), real = safeReal(abs);
    const runId = explicitRunId ?? findActiveRun(store, repoRoot)?.runId ?? store.listRuns().find((r) => r.workspaceRoot === abs || r.workspaceRoot === real || safeReal(r.workspaceRoot) === real)?.runId;
    if (!runId) return fail('No run found to export');
    try {
      const r = engines.exportFlightReport({ store, runId, exportDir: join(resolveDshHome(dshHome), 'berrycode', 'exports'), ...(writeCuria ? { writeCuriaDir: join(repoRoot, '.agents') } : {}) });
      if (jsonMode) return ok(JSON.stringify(r, null, 2));
      return ok([`Exported run ${runId} (chain=${r.eventChainValid ? 'VALID' : 'BROKEN'}, ${r.durationMs}ms)`, `json: ${r.jsonPath}`, `md: ${r.mdPath}`, ...(r.curiaReportPath ? [`curiaReport: ${r.curiaReportPath}`] : []), ...(r.curiaNotePath ? [`curiaNote: ${r.curiaNotePath}`] : [])].join('\n'));
    } catch (err) { if (err instanceof engines.ControlPlaneTamperedError) throw err; return fail(err instanceof Error ? err.message : String(err)); }
  });
  if (res.status === 'refused' || res.status === 'tampered') return fail(res.status === 'refused' ? res.detail : `CONTROL_PLANE_TAMPERED: ${res.detail}`);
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
  if (cmd === 'rollback') return cmdRollback(cwd, rest);
  return cmd === 'selftest' ? cmdSelftest() : cmdExport(cwd, rest, dshHome);
}

const mainArg = process.argv[1];
if (mainArg && (import.meta.url === pathToFileURL(mainArg).href || (existsSync(mainArg) && import.meta.url === pathToFileURL(realpathSync(mainArg)).href))) {
  const res = await runCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.exitCode;
}
