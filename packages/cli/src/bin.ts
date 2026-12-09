import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyEventHashChain, type DiffGuardReport, type LedgerNote, type RunRecord } from '@berrycode/core';
type PendingGitUndoView = import('./v2-commands.js').PendingGitUndoView;

/** `git rev-parse HEAD` of the workspace (read-only); null when it cannot be resolved. */
function headOf(repoRoot: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

/** Lazy like migrate/auth-token: keeps v2-commands.js out of bin.js's static chunk (bin.js byte cap, node:sqlite isolation). */
async function loadPendingGitUndoTools(): Promise<
  Pick<typeof import('./v2-commands.js'), 'readPendingGitUndo' | 'renderPendingGitUndo'>
> {
  return import('./v2-commands.js');
}

export interface CliOptions {
  readonly cwd?: string;
  readonly dshHome?: string;
  readonly isTty?: boolean;
  readonly ppidChain?: readonly number[];
}

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface SqliteCtx {
  readonly engines: typeof import('@berrycode/engines');
  readonly repoRoot: string;
  readonly store: import('@berrycode/engines').SqliteStateStore;
}

const USAGE = [
  'Usage: berrycode <command> [options]',
  '  check                                                Run Rung 1 diff-guard + Rung 2 native analyzers (no SQLite, no .git/hooks)',
  '  status                                               Show active BerryCode Run summary or IDLE (never creates DB)',
  '  debt [query]                                         List active debt ledger notes via searchLedgerNotes',
  '  rollback [runId] [--reanchor]                       Create non-destructive crash snapshot ref without moving HEAD',
  '                                                         --reanchor (TTY, human): re-establish the rollback anchor from the',
  '                                                         current state.db and clear CONTROL_PLANE_TAMPERED on consistent runs',
  '  selftest                                             Run BerryCode synthetic detector selftest',
  '  export [--curia|--overwrite|--json] [--run <id>]  Export flight report to $DSH_HOME/berrycode/exports/ (+ <cwd>/.agents)',
  '  migrate                                              Upgrade external SQLite state DB to current schema version',
  '  auth-token <runId> <action> [--note|--note-id]       Mint one-shot out-of-band human auth token (TTY required)',
  '  --help                                               Show this help message',
].join('\n');

const ok = (text: string): CliResult => ({
  exitCode: 0,
  stdout: text.endsWith('\n') ? text : `${text}\n`,
  stderr: '',
});

const fail = (text: string): CliResult => ({
  exitCode: 1,
  stdout: '',
  stderr: text.endsWith('\n') ? text : `${text}\n`,
});

const resolveDshHome = (dshHome?: string): string =>
  dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh');

const safeReal = (p: string): string => {
  const abs = resolve(p);
  try {
    return existsSync(abs) ? realpathSync(abs) : abs;
  } catch {
    return abs;
  }
};

function findActiveRun(store: SqliteCtx['store'], repoRoot: string): RunRecord | null {
  const abs = resolve(repoRoot);
  const real = safeReal(abs);
  return (
    store.getActiveRun(abs) ??
    (real !== abs ? store.getActiveRun(real) : null) ??
    store.listRuns(true).find((r) => safeReal(r.workspaceRoot) === real) ??
    null
  );
}

async function resolveGitInfo(
  cwd: string,
): Promise<{ isGit: boolean; gitCommonDir: string; repoRoot: string }> {
  const { execHardenedGit } = await import('@berrycode/engines/git-workspace');
  const abs = resolve(cwd);
  const rev = await execHardenedGit(abs, [
    'rev-parse',
    '--is-inside-work-tree',
    '--git-common-dir',
    '--show-toplevel',
  ]);
  const [inside, common, top] = rev.stdout.trim().split(/\r?\n/);
  if (rev.exitCode !== 0 || inside !== 'true') {
    return { isGit: false, gitCommonDir: abs, repoRoot: abs };
  }
  return {
    isGit: true,
    gitCommonDir: common ? resolve(safeReal(abs), common) : abs,
    repoRoot: top ? resolve(safeReal(abs), top) : abs,
  };
}

type StoreRes<T> =
  | { readonly status: 'no_sqlite' | 'no_db' }
  | { readonly status: 'tampered' | 'refused'; readonly detail: string }
  | { readonly status: 'ok'; readonly value: T };

export function mapStoreError<T>(err: unknown): StoreRes<T> {
  const detail = err instanceof Error ? err.message : String(err);
  const code = err instanceof Error ? (err as { readonly code?: unknown }).code : undefined;
  const diskVer = err instanceof Error ? (err as { readonly diskVersion?: unknown }).diskVersion : undefined;
  if (code === 'SCHEMA_NEEDS_MIGRATION' && typeof diskVer === 'number' && diskVer >= 1) {
    return { status: 'refused', detail: `${String(code)}: ${detail}` };
  }
  if (code === 'SCHEMA_VERSION_TOO_NEW') {
    return { status: 'refused', detail: `SCHEMA_VERSION_TOO_NEW: ${detail} (upgrade berrycode to read this state DB)` };
  }
  if (code === 'SCHEMA_NEEDS_MIGRATION') {
    // v0 header on a populated state DB means the header was reset out of band: keep it fail-closed as tamper.
    return { status: 'refused', detail: `CONTROL_PLANE_TAMPERED (SCHEMA_NEEDS_MIGRATION at v0): ${detail}` };
  }
  return code === 'READ_ONLY_STORE_WRITE' ? { status: 'refused', detail } : { status: 'tampered', detail };
}

/** The single raw `node:sqlite` construction site in the CLI (W68-CLI-01); everything else goes through SqliteStateStore. */
function openRawDb(sqlite: typeof import('node:sqlite'), dbPath: string, readOnly: boolean): InstanceType<typeof sqlite.DatabaseSync> {
  return new sqlite.DatabaseSync(dbPath, { readOnly });
}

async function withExistingStore<T>(
  cwd: string,
  dshHome: string | undefined,
  fn: (ctx: SqliteCtx) => T,
  forensic = false,
): Promise<StoreRes<T>> {
  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return { status: 'no_sqlite' };
  }
  const engines = await import('@berrycode/engines');
  const { gitCommonDir, repoRoot } = await resolveGitInfo(cwd);
  const { dbPath } = engines.resolveExternalDbPath(gitCommonDir, dshHome);
  if (!existsSync(dbPath)) return { status: 'no_db' };
  let store: SqliteCtx['store'] | undefined;
  try {
    if (statSync(dbPath).size === 0) {
      return { status: 'tampered', detail: 'state.db is empty (truncated)' };
    }
    const probe = openRawDb(sqlite, dbPath, true);
    try {
      probe.exec('PRAGMA busy_timeout = 5000;');
      const qc = (probe.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined)?.quick_check;
      if (qc !== 'ok') return { status: 'tampered', detail: `quick_check=${qc ?? 'failed'}` };
    } finally {
      probe.close();
    }
    store = engines.SqliteStateStore.open({ dbPath, readOnly: true, forensic });
    await store.bridgeMovedWorktreeRun(repoRoot);
    return { status: 'ok', value: fn({ engines, repoRoot, store }) };
  } catch (err) {
    return mapStoreError(err);
  } finally {
    store?.close();
  }
}

function appendUntrackedSyntheticDiff(
  repoRoot: string,
  dirty: readonly { readonly path: string; readonly untracked: boolean }[],
  resolveSafePath: typeof import('@berrycode/engines/git-workspace').resolveSafePath,
  decodeDiffBytes: typeof import('@berrycode/engines/diff-guard').decodeDiffBytes,
  initialDiff: string,
): string {
  let diffText = initialDiff;
  let untrackedBytes = 0;
  for (const d of dirty) {
    if (!d.untracked || /[\r\n]/.test(d.path)) continue;
    const safe = resolveSafePath(repoRoot, d.path);
    if (!safe.insideRepo || safe.nestedSubmodule) continue;
    try {
      const st = lstatSync(join(repoRoot, d.path));
      const withinCap = st.isFile() && st.size > 0 && st.size <= 512 * 1024 && untrackedBytes + st.size <= 4 * 1024 * 1024;
      const buf = withinCap ? readFileSync(safe.resolvedPath) : null;
      const text = buf && buf.length <= 512 * 1024 ? decodeDiffBytes(buf) : null;
      if (text === null || text.length === 0) continue;
      untrackedBytes += buf!.length;
      const hunk = text.replace(/\r?\n$/, '').split(/\r?\n/).map((l) => `+${l}`);
      const sep = diffText && !diffText.endsWith('\n') ? '\n' : '';
      diffText +=
        `${sep}diff --git a/${d.path} b/${d.path}\n` +
        `--- /dev/null\n+++ b/${d.path}\n@@ -0,0 +1,${hunk.length} @@\n${hunk.join('\n')}\n`;
    } catch {
      /* skip unreadable untracked entry */
    }
  }
  return diffText;
}

/** git 的 HEAD 不存在报错（各语言界面；stdio 是管道不是终端，非 C locale 下 locale-message 常关闭，但仍兜底匹配）。 */
const UNBORN_HEAD_STDERR_RE =
  /ambiguous argument 'HEAD'|unknown revision or path not in the working tree|bad revision 'HEAD'|Needed a single revision|HEAD 不明|HEAD.*未知的修订|致命错误/;

/**
 * HEAD 是否**真正**不存在（unborn 分支）。先读 git 的 stderr 只接受明确的 HEAD 缺失报错；既不是就再问 `rev-parse --verify`。
 * `git diff` 也会因 HEAD 指向缺失对象而报「ambiguous argument/unknown revision」，所以 stderr 单独的「absent」判定不能放行回退
 * 时必须佐证：`--verify` 只有在仓库本身可读时才一致地给出 exit 1 + 空 stderr，仓库/refs 损坏一律 exit 128 + 有内容。
 */
async function isUnbornHead(
  repoRoot: string,
  diffStderr: string,
  gitMod: typeof import('@berrycode/engines/git-workspace'),
): Promise<boolean> {
  if (!UNBORN_HEAD_STDERR_RE.test(diffStderr)) {
    const probe = await gitMod.execHardenedGit(repoRoot, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
    return probe.exitCode !== 0 && probe.stdout.trim() === '' && probe.stderr.trim() === '';
  }
  // Report-only: a corrupt ref store must stay a failure, not a licence to fall back.
  const probe = await gitMod.execHardenedGit(repoRoot, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  return probe.exitCode !== 0 && probe.stderr.trim() === '';
}

/** Path rendering for report lines: control characters become visible escapes so a path can never forge a line. */
function escapeReportPath(p: string): string {
  return p.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, (ch) => {
    const named: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\0': '\\0' };
    return named[ch] ?? `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
}

/** True when `p` still exists in the worktree (as any kind of entry, symlinks included). */
function existsInWorktree(repoRoot: string, p: string): boolean {
  try {
    lstatSync(join(repoRoot, p));
    return true;
  } catch {
    return false;
  }
}

async function collectGitCheckInputs(
  repoRoot: string,
  gitMod: typeof import('@berrycode/engines/git-workspace'),
  decodeDiffBytes: typeof import('@berrycode/engines/diff-guard').decodeDiffBytes,
): Promise<{ readonly diffText: string; readonly stagedDiff: string; readonly dirtyPaths: string[] }
  | { readonly failure: string }> {
  const [headDiff, cachedDiff, rawDirty] = await Promise.all([
    gitMod.execHardenedGit(repoRoot, ['diff', 'HEAD', '--']),
    gitMod.execHardenedGit(repoRoot, ['diff', '--cached', '--']),
    gitMod.listDirtyPaths(repoRoot),
  ]);
  // 只有 HEAD 真正不存在（unborn）才 `git diff` 回退：工作树↔索引差分照取；staged 不再整体抑制（新增暂存 slop 漏判），
  // 改经 unbornStagedDiff 以既有本地 ref 树为基线只判新增/改后重暂存内容，与引擎 buildHostGitDiff 对齐。
  // 其它任何 `git diff HEAD` 失败都不得回退：未暂存回退出来的差分不含已提交部分，全暂存改动会被看空并通过。
  const unborn = headDiff.exitCode !== 0 && (await isUnbornHead(repoRoot, headDiff.stderr, gitMod));
  if (!unborn && headDiff.exitCode !== 0) {
    const detail = headDiff.stderr.trim().replace(/\s+/g, ' ').slice(0, 200);
    return { failure: `diff-unavailable: ${detail || `exit ${headDiff.exitCode}`}` };
  }
  const fallback = unborn ? await gitMod.execHardenedGit(repoRoot, ['diff', '--']) : headDiff;
  // Failing here used to degrade to an empty diff and report PASS; refuse instead.
  if (fallback.exitCode !== 0) return { failure: `diff-unavailable: ${fallback.stderr.trim().replace(/\s+/g, ' ').slice(0, 200)}` };
  const baseDiff = fallback.stdout;
  const staged = unborn ? await gitMod.unbornStagedDiff(repoRoot) : cachedDiff.stdout;
  if (!unborn && cachedDiff.exitCode !== 0) {
    return { failure: `staged-diff-unavailable: ${cachedDiff.stderr.trim().replace(/\s+/g, ' ').slice(0, 200)}` };
  }
  const stagedDiff = staged;
  const dirty = rawDirty.filter((d) => d.status !== '!' && d.status !== 'R_ORIG');
  const diffText = appendUntrackedSyntheticDiff(repoRoot, dirty, gitMod.resolveSafePath, decodeDiffBytes, baseDiff);
  return { diffText, stagedDiff, dirtyPaths: dirty.map((d) => d.path) };
}

function mergeStagedDiffGuard(
  guard: DiffGuardReport,
  stagedDiff: string,
  diffText: string,
  repoRoot: string,
  dirtyPaths: readonly string[],
  runDiffGuard: typeof import('@berrycode/engines/diff-guard').runDiffGuard,
): DiffGuardReport {
  if (!stagedDiff.trim() || stagedDiff === diffText) return guard;
  const sg = runDiffGuard({ repoRoot, diffText: stagedDiff, changedPaths: dirtyPaths });
  const keyOf = (f: DiffGuardReport['findings'][number]): string =>
    `${f.ruleId}\0${f.path}\0${f.line ?? ''}\0${f.message}`;
  const seen = new Set(guard.findings.map(keyOf));
  return {
    ok: guard.ok && sg.ok,
    durationMs: guard.durationMs + sg.durationMs,
    findings: [...guard.findings, ...sg.findings.filter((f) => !seen.has(keyOf(f)))],
  };
}

/** Analyzers that did not run at all (missing tooling) report `did not run` as a warn finding; the gate stays green, the label must not claim a check. */
function analyzerVerdict(analyzers: { readonly ok: boolean; readonly findings: readonly { readonly message: string }[] }): string {
  const skipped = analyzers.findings.filter((f) => /\bdid not run\b/.test(f.message)).length;
  if (!analyzers.ok) return 'FAIL';
  return skipped > 0 ? `ok (${skipped} analyzer(s) did not run; see findings)` : 'ok';
}

async function cmdCheck(cwd: string): Promise<CliResult> {
  const [diffMod, analyzerMod, gitMod] = await Promise.all([
    import('@berrycode/engines/diff-guard'),
    import('@berrycode/engines/native-analyzers'),
    import('@berrycode/engines/git-workspace'),
  ]);
  const { isGit, repoRoot } = await resolveGitInfo(cwd);
  let inputs: Awaited<ReturnType<typeof collectGitCheckInputs>>;
  try {
    inputs = isGit ? await collectGitCheckInputs(repoRoot, gitMod, diffMod.decodeDiffBytes) : { diffText: '', stagedDiff: '', dirtyPaths: [] };
  } catch (err) {
    // A crash here used to escape as a raw stack with no report; fail closed with a readable reason.
    const detail = err instanceof Error ? err.message.replace(/\s+/g, ' ').slice(0, 200) : String(err);
    return { exitCode: 1, stdout: `BerryCode check (git): FAIL\n  git: UNAVAILABLE - ${detail}\n`, stderr: '' };
  }
  if ('failure' in inputs) {
    return { exitCode: 1, stdout: `BerryCode check (git): FAIL\n  git: UNAVAILABLE - ${inputs.failure}\n`, stderr: '' };
  }
  if (!isGit) {
    // No worktree diff exists outside a git repository. Exit 0 keeps script compatibility, but a PASS verdict would
    // claim the worktree was compared: report SKIPPED instead and keep the analyzer leg on its own line.
    const a = await analyzerMod.runNativeAnalyzers(repoRoot, []);
    const lines = [
      'BerryCode check (non-git): SKIPPED (no worktree diff to compare; not a git repository)',
      `  analyzers: ${analyzerVerdict(a)} (ran=[${a.analyzersRun.join(', ')}], ${a.findings.length} findings, ${a.durationMs}ms)`,
      ...a.findings.map((f) => {
        const loc = f.line ? `:${f.line}` : '';
        return `    [${f.severity}] ${f.analyzer} ${escapeReportPath(f.path)}${loc} - ${f.message}`;
      }),
    ];
    return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
  }
  const { diffText, stagedDiff, dirtyPaths } = inputs;
  // Mode-only changes carry no hunks, so the diff guard cannot see them; say so
  // instead of implying the file was inspected.
  const modeOnly = isGit ? await gitMod.listModeOnlyPaths(repoRoot) : [];
  // The note explains paths that still exist but carry no content hunk; a deleted side has nothing left to point at.
  const modeOnlyPresent = modeOnly.filter((p) => existsInWorktree(repoRoot, p)).map(escapeReportPath);
  const baseGuard = diffMod.runDiffGuard({ repoRoot, diffText, changedPaths: dirtyPaths });
  const guard = mergeStagedDiffGuard(baseGuard, stagedDiff, diffText, repoRoot, dirtyPaths, diffMod.runDiffGuard);
  const analyzers = await analyzerMod.runNativeAnalyzers(repoRoot, dirtyPaths);
  const passed = guard.ok && analyzers.ok;
  const lines = [
    `BerryCode check (${isGit ? 'git' : 'non-git'}): ${passed ? 'PASS' : 'FAIL'}`,
    `  diff-guard: ${guard.ok ? 'PASS' : 'FAIL'} (${guard.findings.length} findings, ${guard.durationMs}ms)`,
    ...guard.findings.map((f) => `    [${f.severity}] ${f.ruleId} ${escapeReportPath(f.path)}${f.line ? `:${f.line}` : ''} - ${f.message}`),
    `  analyzers: ${analyzerVerdict(analyzers)} ` +
      `(ran=[${analyzers.analyzersRun.join(', ')}], ${analyzers.findings.length} findings, ${analyzers.durationMs}ms)`,
    ...analyzers.findings.map(
      (f) => `    [${f.severity}] ${f.analyzer} ${escapeReportPath(f.path)}${f.line ? `:${f.line}` : ''} - ${f.message}`,
    ),
    ...(modeOnlyPresent.length > 0
      ? [`  note: ${modeOnlyPresent.length} path(s) changed mode only (no content to inspect): ${modeOnlyPresent.join(', ')}`]
      : []),
  ];
  return { exitCode: passed ? 0 : 1, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

/**
 * R15: `sentinel=` 只描述句柄的开启期核验状态。取证（forensic）只读打开有意跳过核验，绝不能打印成 OK/PINNED@open：
 * `FORENSIC_UNVERIFIED` = 跳过了核验且没看见异常；`FORENSIC_TAMPERED` = 跳过了核验但观察到了离线篡改特征。
 */
function sentinelLabelOf(store: SqliteCtx['store'], engines: SqliteCtx['engines']): string {
  if (store.openIntegrity !== 'skipped-forensic') {
    return store.snapshotPinned ? 'PINNED@open (read-only WAL snapshot; post-open writes are not observable)' : 'OK';
  }
  const seen = observeForensic(store, engines);
  const label = seen.status === 'anomaly' ? 'FORENSIC_TAMPERED' : 'FORENSIC_UNVERIFIED';
  return `${label} (forensic open: open-time verification skipped${seen.status === 'anomaly' ? `; ${seen.detail}` : ''})`;
}

/** 只读观察（与开启期同源的三项检查）；观察失败本身也绝不等于「通过」。 */
function observeForensic(store: SqliteCtx['store'], engines: SqliteCtx['engines']): import('@berrycode/engines').ForensicObservation {
  try {
    return engines.observeHandle(store);
  } catch (err) {
    return { status: 'unobservable', detail: err instanceof Error ? err.message : String(err) };
  }
}

/** `export` 的三态标签：VALID 只在非空且逐条复算一致时出现；0 条事件是 UNVERIFIED，不是 VALID。 */
function chainLabel(r: { readonly eventChainStatus: 'valid' | 'unverified' | 'broken' }): string {
  return r.eventChainStatus === 'valid' ? 'VALID' : r.eventChainStatus === 'unverified' ? 'UNVERIFIED (0 events)' : 'BROKEN';
}

async function cmdStatus(cwd: string, dshHome?: string): Promise<CliResult> {
  const { readPendingGitUndo, renderPendingGitUndo } = await loadPendingGitUndoTools();
  const res = await withExistingStore(cwd, dshHome, ({ engines, repoRoot, store }) => {
    const sentinel = store.assertIntegritySentinel();
    if (!sentinel.ok) return fail(`CONTROL_PLANE_TAMPERED: ${sentinel.detail}`);
    const sentinelLabel = sentinelLabelOf(store, engines);
    const run = findActiveRun(store, repoRoot);
    if (!run) return ok(`BerryCode status: IDLE (no active run) | sentinel=${sentinelLabel}`);
    const chain = verifyEventHashChain(store.listEvents(run.runId));
    // Defense in depth: open() already rejects offline chain tamper; this catches a break that appears after open.
    // R15: an empty chain is UNVERIFIED (never VALID); on a forensic handle a break is reported, not fail-closed.
    if (chain.status === 'broken' && store.openIntegrity !== 'skipped-forensic') {
      return fail(`CONTROL_PLANE_TAMPERED: broken event chain at index ${chain.brokenAtIndex}`);
    }
    const chainShort = chain.status === 'valid' ? 'VALID' : chain.status === 'broken' ? `BROKEN@${chain.brokenAtIndex}` : 'UNVERIFIED';
    const snap = store.runInShortTx((tx) => ({
      reqs: tx.listRequirements(run.runId),
      units: tx.listUnits(run.runId),
      oracles: tx.listOracles(run.runId),
    }));
    const done = snap.units.filter((u) => u.status === 'done').length;
    const proven = snap.oracles.filter((o) => o.proofStatus === 'proven').length;
    // V2-R5: surface an unresolved F7 in-dispatch commit; pure read (listEvents), no DB write.
    const pendingUndo = readPendingGitUndo(run.runId, store);
    return ok(
      [
        `BerryCode status: run=${run.runId} state=${run.state} tier=T${run.tier} ` +
        `rev=${run.objectiveRevision} epoch=${run.workspaceTreeEpoch} reqs=${snap.reqs.length} ` +
        `units=${done}/${snap.units.length} oracles=${proven}/${snap.oracles.length} ` +
        `sentinel=${sentinelLabel} eventChain=${chainShort} tokens=${run.spentTokens} usd=${run.spentUsd.toFixed(4)}`,
        ...(pendingUndo
          ? ['', renderPendingGitUndo(pendingUndo, { currentHead: headOf(repoRoot), withheld: run.pauseReason === 'CONTROL_PLANE_TAMPERED' })]
          : []),
      ].join('\n'),
    );
  });
  if (res.status === 'refused' || res.status === 'tampered') {
    return fail(res.status === 'refused' ? res.detail : `CONTROL_PLANE_TAMPERED: ${res.detail}`);
  }
  return res.status === 'ok'
    ? res.value
    : ok(`BerryCode status: IDLE (${res.status === 'no_sqlite' ? 'sqlite unavailable' : 'no active run'})`);
}

async function cmdDebt(cwd: string, args: readonly string[], dshHome?: string): Promise<CliResult> {
  const query = args.join(' ').trim();
  const res = await withExistingStore(cwd, dshHome, ({ repoRoot, store }) => {
    const real = safeReal(repoRoot);
    const seen = new Map<string, LedgerNote>();
    const candidates = [repoRoot, resolve(cwd), real, ...store.listRuns().map((r) => r.workspaceRoot)];
    for (const ws of [...new Set(candidates.filter((w) => safeReal(w) === real))]) {
      for (const n of store.searchLedgerNotes(query || 'debt', undefined, 16_384, ws)) {
        if (n.kind === 'debt' && n.status !== 'retired') seen.set(n.noteId, n);
      }
      if (!query) {
        for (const n of store.listLedgerNotes(ws, 'debt')) {
          if (n.status !== 'retired' && !seen.has(n.noteId)) seen.set(n.noteId, n);
        }
      }
    }
    return [...seen.values()];
  });
  if (res.status === 'refused' || res.status === 'tampered') {
    return fail(res.status === 'refused' ? res.detail : `CONTROL_PLANE_TAMPERED: ${res.detail}`);
  }
  if (res.status !== 'ok' || res.value.length === 0) return ok('No active debt ledger');
  return ok(
    [
      `Active debt ledger (${res.value.length}):`,
      ...res.value.map((n) => `- [${n.status}] ${n.noteId} (${n.scopePath}) ${n.title}: ${n.summary}`),
    ].join('\n'),
  );
}

async function cmdRollback(cwd: string, args: readonly string[], dshHome?: string, options?: CliOptions): Promise<CliResult> {
  const reanchorIdx = args.indexOf('--reanchor');
  if (reanchorIdx !== -1) {
    const [{ runCmdReanchor }, { collectPpidChain }] = await Promise.all([import('./reanchor.js'), import('./v2-commands.js')]);
    const re = await runCmdReanchor({
      collectPpidChain,
      cwd,
      ...(dshHome ? { dshHome } : {}),
      ...(options?.isTty !== undefined ? { isTty: options.isTty } : {}),
      ...(options?.ppidChain ? { ppidChain: options.ppidChain } : {}),
      resolveGitInfo,
      loadActiveOwnerPids: loadOwnerPidsForAuth,
    });
    if (re.exitCode !== 0) return re;
    const snap = await cmdRollback(cwd, args.filter((_, i) => i !== reanchorIdx), dshHome, options);
    return snap.exitCode === 0 ? ok(`${re.stdout}${snap.stdout}`) : snap;
  }
  const { isGit, repoRoot } = await resolveGitInfo(cwd);
  if (!isGit) return fail(`Rollback requires a git repository: ${cwd}`);
  const { recoverCrashNonDestructively } = await import('@berrycode/engines/forensics');
  const plan = await recoverCrashNonDestructively({
    repoRoot,
    runId: args[0]?.trim() || 'manual',
    state: 'PAUSED',
    activeUnitId: null,
    managedPaths: [],
    pendingIntegrationTreeSha: null,
  });
  const deg = plan.degraded ? ' DEGRADED(crash snapshot failed)' : '';
  return ok(
    `Rollback snapshot complete: run=${plan.runId}${deg} crashRef=${plan.crashRef ?? 'none'} ` +
      `clearedLocks=${plan.clearedLocks.length} restored=${plan.restoredPaths.length} ` +
      `deleted=${plan.deletedPaths?.length ?? 0} preservedWip=${plan.preservedWipPaths.length}`,
  );
}

async function cmdSelftest(): Promise<CliResult> {
  const { runBerrySelftest } = await import('@berrycode/engines');
  const report = await runBerrySelftest();
  const lines = [
    `BerryCode selftest: ${report.ok ? 'PASS' : 'FAIL'} (${report.passed}/${report.total}) in ${report.durationMs}ms`,
    ...report.legs.map(
      (l) => `  [${l.ok ? 'PASS' : 'FAIL'}] #${String(l.leg).padStart(2, '0')} ${l.name} (${l.durationMs}ms): ${l.detail}`,
    ),
  ];
  return { exitCode: report.ok && report.passed === report.total ? 0 : 1, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

function parseExportArgs(
  args: readonly string[],
):
  | { readonly ok: true; readonly writeCuria: boolean; readonly overwrite: boolean; readonly jsonMode: boolean; readonly explicitRunId: string | undefined }
  | { readonly ok: false; readonly result: CliResult } {
  let writeCuria = false;
  let overwrite = false;
  let jsonMode = false;
  let explicitRunId: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === '--curia') writeCuria = true;
    else if (arg === '--overwrite') overwrite = true;
    else if (arg === '--json') jsonMode = true;
    else if (arg === '--run' || arg.startsWith('--run=')) {
      explicitRunId = arg === '--run' ? args[++i] : arg.slice(6);
      if (!explicitRunId || explicitRunId.startsWith('-')) {
        return { ok: false, result: fail('Missing value for --run') };
      }
    } else {
      return { ok: false, result: fail(`Unknown export option: ${arg}`) };
    }
  }
  return { ok: true, writeCuria, overwrite, jsonMode, explicitRunId };
}

async function cmdExport(cwd: string, args: readonly string[], dshHome?: string): Promise<CliResult> {
  const parsed = parseExportArgs(args);
  if (!parsed.ok) return parsed.result;
  const { writeCuria, overwrite, jsonMode, explicitRunId } = parsed;
  const res = await withExistingStore(cwd, dshHome, ({ engines, repoRoot, store }) => {
    const abs = resolve(repoRoot);
    const real = safeReal(abs);
    const matchedRun = store
      .listRuns()
      .find((r) => r.workspaceRoot === abs || r.workspaceRoot === real || safeReal(r.workspaceRoot) === real);
    const runId = explicitRunId ?? findActiveRun(store, repoRoot)?.runId ?? matchedRun?.runId;
    if (!runId) return fail('No run found to export');
    try {
      const r = engines.exportFlightReport({
        store,
        runId,
        exportDir: join(resolveDshHome(dshHome), 'berrycode', 'exports'),
        ...(writeCuria ? { writeCuriaDir: join(repoRoot, '.agents') } : {}),
        ...(overwrite ? { overwriteCuria: true } : {}),
      });
      if (jsonMode) return ok(JSON.stringify(r, null, 2));
      return ok(
        [
          `Exported run ${runId} (chain=${chainLabel(r)}, ${r.durationMs}ms)`,
          `json: ${r.jsonPath}`,
          `md: ${r.mdPath}`,
          ...(r.curiaReportPath ? [`curiaReport: ${r.curiaReportPath}`] : []),
          ...(r.curiaNotePath ? [`curiaNote: ${r.curiaNotePath}`] : []),
        ].join('\n'),
      );
    } catch (err) {
      if (err instanceof engines.ControlPlaneTamperedError) throw err;
      return fail(err instanceof Error ? err.message : String(err));
    }
  }, true);
  if (res.status === 'refused' || res.status === 'tampered') {
    return fail(res.status === 'refused' ? res.detail : `CONTROL_PLANE_TAMPERED: ${res.detail}`);
  }
  return res.status === 'ok'
    ? res.value
    : fail(
        res.status === 'no_sqlite'
          ? 'Export requires node:sqlite support'
          : `No BerryCode state DB found for workspace: ${cwd}`,
      );
}

async function loadOwnerPidsForAuth(
  cwd: string,
  dshHome?: string,
): Promise<
  | { readonly status: 'ok'; readonly pids: ReadonlySet<number> }
  | { readonly status: 'tampered'; readonly detail: string }
> {
  const pids = new Set<number>();
  const res = await withExistingStore(cwd, dshHome, ({ store }) => {
    for (const r of store.listRuns(true)) pids.add(r.ownerPid);
  });
  return res.status === 'tampered' ? { status: 'tampered', detail: res.detail } : { status: 'ok', pids };
}

export async function runCli(argv: readonly string[], options?: CliOptions): Promise<CliResult> {
  const cwd = resolve(options?.cwd ?? process.cwd());
  const dshHome = options?.dshHome;
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') return ok(USAGE);
  const allowed = ['check', 'status', 'debt', 'rollback', 'selftest', 'export', 'migrate', 'auth-token'];
  if (!allowed.includes(cmd)) return fail(`Unknown command: ${cmd}\n${USAGE}`);
  if (rest.includes('--help') || rest.includes('-h')) return ok(USAGE);
  const badFlag =
    cmd !== 'export' && cmd !== 'auth-token'
      ? rest.find((a) => a.startsWith('-') && !(cmd === 'rollback' && a === '--reanchor'))
      : undefined;
  if (badFlag) return fail(`Unknown option: ${badFlag}\n${USAGE}`);
  const noArgCmds = ['check', 'status', 'selftest', 'migrate'];
  if (noArgCmds.includes(cmd) && rest.length > 0) return fail(`Unexpected argument: ${rest[0]}\n${USAGE}`);
  // Lazy: keeps the auth-token / migrate code (and its chunk) out of the entry bundle.
  if (cmd === 'migrate') {
    const { runCmdMigrate } = await import('./v2-commands.js');
    return runCmdMigrate({ cwd, ...(dshHome ? { dshHome } : {}), resolveGitInfo, mapStoreError });
  }
  if (cmd === 'auth-token') {
    const { runCmdAuthToken } = await import('./v2-commands.js');
    return runCmdAuthToken(rest, {
      cwd,
      ...(dshHome ? { dshHome } : {}),
      ...(options?.isTty !== undefined ? { isTty: options.isTty } : {}),
      ...(options?.ppidChain ? { ppidChain: options.ppidChain } : {}),
      safeReal,
      resolveGitInfo,
      loadActiveOwnerPids: loadOwnerPidsForAuth,
    });
  }
  const handlers: Record<string, () => Promise<CliResult>> = {
    check: () => cmdCheck(cwd),
    status: () => cmdStatus(cwd, dshHome),
    debt: () => cmdDebt(cwd, rest, dshHome),
    rollback: () => cmdRollback(cwd, rest, dshHome, options),
    selftest: () => cmdSelftest(),
    export: () => cmdExport(cwd, rest, dshHome),
  };
  return handlers[cmd]!();
}

const mainArg = process.argv[1];
const isDirectMain =
  Boolean(mainArg) &&
  (import.meta.url === pathToFileURL(mainArg!).href ||
    (existsSync(mainArg!) && import.meta.url === pathToFileURL(realpathSync(mainArg!)).href));
if (isDirectMain) {
  const res = await runCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.exitCode;
}
