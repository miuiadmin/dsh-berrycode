/**
 * Layer 2 宿主 berry_step 处理器与原子单元验证引擎（由 tools.ts 拆分）。
 * 契约依据：.agents/plans/dsh-host/design.md §2、docs/ARCHITECTURE.md §4–§5 & §7.1。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  computeDownstreamBlocked,
  computeInvariants,
  globMatches,
  normalizePosixPath,
  reduceFailureRung,
  sha256Hex,
  shouldRecordRedReceipt,
  transitionRun,
  truncateUtf8,
  type AssessVerdict,
  type BerryErrorCode,
  type BerrycodeVerifierExt,
  type FailureCategory,
  type InPlaceOracleInput,
  type LedgerNote,
  type OracleExecutionReceipt,
  type OracleRecord,
  type PauseReason,
  type RunEvent,
  type TimeoutTier,
  type WorkUnitRecord,
} from '@berrycode/core';
import {
  computeTestClosureHashes,
  computeWorktreeDigest,
  countLexicalTestCases,
  execHardenedGit,
  reconcileReceiptWithLockedTests,
  runFlakyProbes,
  runNativeAnalyzers,
  listDirtyPaths,
  runOracleInPlace,
  type ReceiptReconcileVerdict,
  type LedgerNoteInput,
  type UpsertUnitInput,
} from '@berrycode/engines';
import { listBaseCommitFiles, toCanonicalBaseRelPath } from './bridges/firewall-post-exec.js';
import { closureCoveredPaths, findLockedBaselineDrift, loadClaimLockedBaseline, sha256FileCached } from './bridges/firewall-helpers.js';
import type { DshPluginConfig, DshToolResult, DshToolRunContext } from './dsh-types.js';
import {
  applyTr,
  asArr,
  buildHostGitDiff,
  buildSnapshot,
  checkHostGuards,
  clearRunMem,
  errRes,
  filterClosureForProd,
  loadRun,
  logEv,
  okRes,
  scopedDiffObserved,
  type HostMem,
  type OracleMeta,
  type RunContext,
  type RunData,
  type ToolHostHooks,
} from './plan-handlers.js';
import { applyFsmTransition, checkStopEvent, drainAndReleaseRun, inFlightWriterGate, isWorkspaceCleanForCancel } from './commands.js';
import { asStr, pauseRunInStore, type BerrycodeRuntimeState, type BerrycodeServiceImpl } from './service.js';
import { classifyOracleForRedReceipt, readOracleLocksViaStore } from './v2-enforcement.js';
import { isBaselineAttributedFailure, rerunDeferredWave0Oracles } from './v2-oracle-baseline.js';
import {
  checkHostRedReceiptRequirement,
  evaluateHostRung4Coverage,
  hasUnitTargetStub,
  resetC5IfPositiveTransition,
  validateClaimUnitHygiene,
} from './v2-tool-gates.js';

const SYNTAX_ERR_RE = /\b(?:SyntaxError|IndentationError|TS\d{4}|Cannot find module)\b/i;

function shaFile(root: string, rel: string): string {
  const p = join(root, rel);
  if (existsSync(p)) {
    try {
      return createHash('sha256').update(readFileSync(p)).digest('hex');
    } catch {
      /* fallback */
    }
  }
  return sha256Hex(rel);
}

const computeGitTreeDigest = (repoRoot: string): Promise<string> =>
  computeWorktreeDigest(repoRoot, false, true).catch(() => '');

function inferOracleCwd(
  root: string,
  argv: readonly string[],
  locked: readonly string[],
): string | undefined {
  const bin = (argv[0] ?? '').split(/[\\/]/).pop()?.toLowerCase() ?? '';
  const isPyUnittest = (bin === 'python' || bin === 'python3') && argv[1] === '-m' && argv[2] === 'unittest';
  const marker =
    bin === 'go' ? 'go.mod' : bin === 'cargo' ? 'Cargo.toml' : isPyUnittest ? 'pyproject.toml' : null;
  if (!marker || existsSync(join(root, marker)) || locked.length === 0) return undefined;
  if (bin === 'go' && existsSync(join(root, 'go.work'))) return undefined;
  for (let d = normalizePosixPath(locked[0]!).split('/').slice(0, -1); d.length > 0; d.pop()) {
    const rel = d.join('/');
    const hasMarker = existsSync(join(root, rel, marker));
    const hasGoWork = bin === 'go' && existsSync(join(root, rel, 'go.work'));
    const hasPyTests = marker === 'pyproject.toml' && existsSync(join(root, rel, 'tests'));
    if (hasMarker || hasGoWork || hasPyTests) return rel;
  }
  return undefined;
}

function mergeReceipts(
  a: OracleExecutionReceipt,
  b: OracleExecutionReceipt,
): OracleExecutionReceipt {
  return {
    ...b,
    ok: a.ok && b.ok,
    exitCode: b.ok ? (a.exitCode ?? b.exitCode) : b.exitCode,
    durationMs: a.durationMs + b.durationMs,
    passedCount: a.passedCount || b.passedCount,
    failedCount: a.failedCount + b.failedCount,
    skippedCount: a.skippedCount + b.skippedCount,
    coveredPaths: [...new Set([...a.coveredPaths, ...b.coveredPaths])].sort(),
    v8DiffCoverage: b.v8DiffCoverage ?? a.v8DiffCoverage,
    summary: a.summary && b.summary ? `${a.summary} | ${b.summary}` : (b.summary || a.summary),
  };
}

interface VerificationOutcome {
  readonly failCode: BerryErrorCode | null;
  readonly failCat: FailureCategory;
  readonly failDetail: string;
  readonly failedOracleId?: string;
  readonly receipts: OracleExecutionReceipt[];
  readonly changedPaths: readonly string[];
  readonly isGitRepo: boolean;
  /** Rung 4 degraded/advisory reason (V2-R13), surfaced in submit_unit and the verification event. */
  readonly coverageDegradedReason?: string;
  /** V2-R10: oracles whose failure matched the lock-time baseline signature (still proofStatus=failed). */
  readonly baselineAttributed?: readonly string[];
}

async function runPreOracleAnalyzers(
  rc: RunContext,
  unit: WorkUnitRecord,
  explicitPaths: readonly string[] | undefined,
  service: BerrycodeServiceImpl,
  cfg: DshPluginConfig | undefined,
  hooks?: ToolHostHooks,
): Promise<{
  readonly isGitRepo: boolean;
  readonly diffText: string;
  readonly unitPaths: readonly string[];
  /** R5：对账得到的工作区改动（Git 工作区 = 脏路径；非 Git 保留显式列表语义），用于覆盖率与验证记录，不含模型自报路径。 */
  readonly reconciledPaths?: readonly string[];
  readonly failure: VerificationOutcome | null;
}> {
  const { store, binding } = rc;
  const { isGitRepo, cp, changedPaths, dg, arch } = await checkHostGuards(
    binding.workspaceRoot,
    explicitPaths,
    '',
    store,
    cfg?.archFitnessMode,
  );
  const diffText = isGitRepo && cp.ok ? await buildHostGitDiff(binding.workspaceRoot) : '';
  const scopeDirty =
    unit.allowedWriteGlobs.length > 0
      ? changedPaths.filter((p) =>
          unit.allowedWriteGlobs.some((g) => globMatches(g.replace(/^(?:\.\/)+/, ''), p)),
        )
      : changedPaths;
  const unitPaths = [...new Set([...(scopeDirty.length > 0 ? scopeDirty : changedPaths), ...(explicitPaths ?? [])])];
  const reconciledPaths = isGitRepo
    ? [...new Set((await listDirtyPaths(binding.workspaceRoot).catch(() => []))
        .filter((d) => d.status !== '!' && d.status !== 'R_ORIG')
        .map((d) => normalizePosixPath(d.path)))]
    : unitPaths;

  const makeFail = (failCode: BerryErrorCode, failDetail: string): VerificationOutcome => ({
    failCode,
    failCat: 'DETERMINISTIC_CODE_DEFECT',
    failDetail,
    receipts: [],
    changedPaths: reconciledPaths,
    isGitRepo,
  });

  if (!cp.ok) {
    return {
      isGitRepo,
      diffText,
      unitPaths,
      failure: makeFail('CONTROL_PLANE_TAMPERED', cp.detail ?? 'Git control plane tampered'),
    };
  }
  if (dg && !dg.ok) {
    const detail = dg.findings.map((f) => `${f.ruleId}@${f.path}:${f.line ?? 0} ${f.message}`).join('; ');
    return { isGitRepo, diffText, unitPaths, failure: makeFail('FIREWALL_BLOCKED', detail) };
  }
  if (arch.length > 0) {
    const detail = arch.map((f) => `${f.analyzer}@${f.path}:${f.line ?? 0} ${f.message}`).join('; ');
    return { isGitRepo, diffText, unitPaths, failure: makeFail('ORACLE_FAILED', detail) };
  }
  if ((hooks?.runAnalyzers ?? cfg?.runAnalyzers) !== false) {
    const rep = await runNativeAnalyzers(binding.workspaceRoot, unitPaths, { archFitnessMode: cfg?.archFitnessMode });
    if (!rep.ok) {
      const detail = rep.findings.map((f) => `${f.analyzer}: ${f.message}`).join('; ');
      return { isGitRepo, diffText, unitPaths, failure: makeFail('ORACLE_FAILED', detail) };
    }
  }
  for (const ext of service.getAnalyzers()) {
    const errs = (await ext.analyze(binding.workspaceRoot, unitPaths)).filter((f) => f.severity === 'error');
    if (errs.length > 0) {
      const detail = errs.map((f) => `${ext.id}: ${f.message}`).join('; ');
      return { isGitRepo, diffText, unitPaths, failure: makeFail('ORACLE_FAILED', detail) };
    }
  }
  return { isGitRepo, diffText, unitPaths, reconciledPaths, failure: null };
}

/** R5：`git cat-file -e <sha>^{commit}`；非 Git 工作区或 git 出错失败关闭。 */
async function isCommitInRepo(workspaceRoot: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return false;
  try {
    const r = await execHardenedGit(workspaceRoot, ['cat-file', '-e', `${sha}^{commit}`], { timeoutMs: 3_000 });
    return r.exitCode === 0;
  } catch {
    return false;
  }
}

function selectOraclesForUnit(rc: RunContext, unit: WorkUnitRecord): OracleRecord[] {
  const { run } = rc;
  const inactiveReqs = new Set(rc.requirements.filter((r) => r.status !== 'active').map((r) => r.reqId));
  const pendingReqs = new Set(
    rc.units
      .filter(
        (u) =>
          u.unitId !== unit.unitId &&
          u.status !== 'done' &&
          u.status !== 'retired' &&
          (u.kind === 'task' || u.isSketch),
      )
      .flatMap((u) => u.reqIds)
      .filter((id) => !inactiveReqs.has(id)),
  );
  const matchingOracles = rc.oracles.filter(
    (x) => x.proofStatus !== 'retired' && x.reqIds.some((id) => unit.reqIds.includes(id)),
  );
  const readyOracles = matchingOracles.filter(
    (x) => x.reqIds.length <= 1 || !x.reqIds.some((id) => pendingReqs.has(id)),
  );
  const lastUnit = !rc.units.some(
    (u) =>
      u.unitId !== unit.unitId &&
      (u.kind === 'task' || u.isSketch) &&
      (u.status === 'pending' || u.status === 'in_progress'),
  );
  const staleProven = new Set(
    lastUnit
      ? rc.oracles
          .filter(
            (x) =>
              x.proofStatus !== 'retired' &&
              x.provenEpoch !== null &&
              (x.proofStatus !== 'proven' || x.provenEpoch < Math.max(x.dirtyEpoch, run.workspaceTreeEpoch)) &&
              !x.reqIds.some((id) => pendingReqs.has(id)),
          )
          .map((x) => x.oracleId)
      : [],
  );
  return [
    ...new Set([
      ...(readyOracles.length > 0 ? readyOracles : matchingOracles),
      ...rc.oracles.filter((x) => staleProven.has(x.oracleId)),
    ]),
  ];
}

interface OracleExecutionContext {
  readonly rc: RunContext;
  readonly unit: WorkUnitRecord;
  readonly mem: HostMem;
  readonly cfg: DshPluginConfig | undefined;
  readonly isGitRepo: boolean;
  readonly unitPaths: readonly string[];
  /** R5：对账 diff（不含模型自报 changedPaths），仅用于验证结果 / 绿色导出 / 失败 touchedPaths。 */
  readonly reconciledPaths: readonly string[];
  readonly baseFiles: ReadonlySet<string> | null;
  readonly preRunWip: ReadonlySet<string>;
  readonly prodGlobs: readonly string[];
  readonly baseVerifiers: readonly BerrycodeVerifierExt[];
  readonly chainVerifiers: readonly BerrycodeVerifierExt[];
  readonly dbMeta: ReturnType<RunContext['store']['getOracleMetaMap']>;
  readonly receipts: OracleExecutionReceipt[];
  readonly baselineAttributed: string[];
}

function computeActiveClosureHashes(
  repoRoot: string,
  o: OracleRecord,
  meta: OracleMeta,
  baseFiles: ReadonlySet<string> | null,
  prodGlobs: readonly string[],
): Readonly<Record<string, string>> {
  const redLocked = meta.redReceiptSha !== null && !meta.redReceiptSha.startsWith('deferred:');
  const eligible =
    o.provenEpoch === null && !redLocked && baseFiles !== null && meta.lockedTestPaths.length > 0;
  const canonDrafts = eligible
    ? meta.lockedTestPaths.map((p) => toCanonicalBaseRelPath(repoRoot, p))
    : [];
  const allNewDrafts =
    canonDrafts.length > 0 &&
    canonDrafts.every((c): c is string => c !== null && !/[*?]/.test(c) && !baseFiles!.has(c));
  if (!allNewDrafts) return meta.lockedClosureHashes;

  const draftSet = new Set(canonDrafts as string[]);
  const freshDraftHashes = filterClosureForProd(
    computeTestClosureHashes(repoRoot, [...draftSet]),
    [...draftSet],
    prodGlobs,
  );
  const nonDraftHashes = Object.fromEntries(
    Object.entries(meta.lockedClosureHashes).filter(([k]) => !draftSet.has(normalizePosixPath(k))),
  );
  return { ...freshDraftHashes, ...nonDraftHashes };
}

function updateRedReceiptOnOracleFailure(
  o: OracleRecord,
  meta: OracleMeta,
  receipt: OracleExecutionReceipt,
  failCode: BerryErrorCode,
  failCat: FailureCategory,
  ec: OracleExecutionContext,
): void {
  if (failCode !== 'ORACLE_FAILED') return;
  const isSyntaxErr = SYNTAX_ERR_RE.test(receipt.summary);
  const isNewOracle =
    classifyOracleForRedReceipt({
      kind: o.kind,
      wave: ec.unit.wave,
      lockedTestPaths: meta.lockedTestPaths,
      baseFiles: ec.baseFiles,
      preRunWip: ec.preRunWip,
    }) === 'new_behavioral';
  const recordRed = shouldRecordRedReceipt({
    oracleKind: o.kind,
    wave: ec.unit.wave,
    isNewOracle,
    failureCategory: failCat,
    failureIsSyntaxError: isSyntaxErr,
    redReceiptSha: meta.redReceiptSha,
  });
  if (recordRed) {
    meta.redReceiptSha = `red:${sha256Hex(`${ec.rc.run.runId}:${o.oracleId}:${receipt.exitCode ?? 'null'}:${receipt.summary}`)}`;
    return;
  }
  if (
    isSyntaxErr &&
    meta.redReceiptSha === null &&
    /Cannot find module|TS2307|ImportError/i.test(receipt.summary)
  ) {
    meta.redReceiptSha = `deferred:missing_symbol:${sha256Hex(`${ec.rc.run.runId}:${o.oracleId}:${receipt.summary}`).slice(0, 16)}`;
  }
}

const touchesChangedSurface = (
  unitPaths: readonly string[],
  coveredPaths: readonly string[],
  lockedTestPaths: readonly string[],
): boolean =>
  unitPaths.length > 0 &&
  (coveredPaths.length === 0 || unitPaths.some((p) => coveredPaths.includes(p) || lockedTestPaths.includes(p)));

async function handleFailedOracleReceipt(
  o: OracleRecord,
  meta: OracleMeta,
  input: InPlaceOracleInput,
  receipt: OracleExecutionReceipt,
  chainFailed: boolean,
  ec: OracleExecutionContext,
): Promise<VerificationOutcome | null> {
  const { run, store, binding } = ec.rc;
  let failCat: FailureCategory = receipt.failureCategory ?? 'DETERMINISTIC_CODE_DEFECT';
  const failCode: BerryErrorCode = receipt.errorCode ?? 'ORACLE_FAILED';
  const touches = touchesChangedSurface(ec.unitPaths, receipt.coveredPaths, meta.lockedTestPaths);
  const autoFlaky = ec.cfg?.autoFlakyProbe ?? true;
  const shouldProbeFlake =
    !chainFailed &&
    ec.baseVerifiers.length === 0 &&
    failCode === 'ORACLE_FAILED' &&
    failCat !== 'ENV_INFRA' &&
    autoFlaky &&
    o.argv.length > 0 &&
    existsSync(binding.workspaceRoot);

  if (shouldProbeFlake) {
    const probe = await runFlakyProbes({
      oracleInput: input,
      touchesChangedSurface: touches,
      initialReceipt: receipt,
      options: { runBuildBeforeTest: ec.cfg?.runBuildBeforeTest ?? true },
    });
    failCat = probe.category;
    ec.receipts.push(...probe.receipts);
  }

  updateRedReceiptOnOracleFailure(o, meta, receipt, failCode, failCat, ec);
  const attributed = isBaselineAttributedFailure({
    config: ec.cfg,
    runId: run.runId,
    oracle: o,
    unitWave: ec.unit.wave,
    lockedTestPaths: meta.lockedTestPaths,
    closurePaths: Object.keys(meta.lockedClosureHashes),
    baseFiles: ec.baseFiles,
    changedPaths: ec.reconciledPaths,
    receipt,
    failCode,
    failCat,
    chainFailed,
  });
  store.upsertOracles(run.runId, [
    {
      ...o,
      lockedTestPaths: meta.lockedTestPaths,
      lockedClosureHashes: meta.lockedClosureHashes,
      timeoutTier: meta.timeoutTier,
      redReceiptSha: meta.redReceiptSha,
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
      proofStatus: 'failed',
      lastExitCode: receipt.exitCode,
      v8DiffCoverage: receipt.v8DiffCoverage,
      lastSummary: receipt.summary,
    },
  ]);
  logEv(
    store,
    run.runId,
    'verification',
    {
      oracleId: o.oracleId,
      ok: false,
      errorCode: failCode,
      failureCategory: failCat,
      redReceiptSha: meta.redReceiptSha,
      ...(attributed
        ? { baselineAttributed: true, baselineFailureIdsPresent: (receipt?.failedTestIds?.length ?? 0) > 0 }
        : {}),
    },
    ec.unit.unitId,
  );
  if (attributed) {
    ec.baselineAttributed.push(o.oracleId);
    return null;
  }
  return {
    failCode,
    failCat,
    failDetail: receipt.summary,
    failedOracleId: o.oracleId,
    receipts: ec.receipts,
    changedPaths: ec.reconciledPaths,
    isGitRepo: ec.isGitRepo,
  };
}

function resolveOracleMetaForRun(o: OracleRecord, ec: OracleExecutionContext): OracleMeta {
  const key = `${ec.rc.run.runId}:${o.oracleId}`;
  const dbm = ec.dbMeta.get(o.oracleId);
  const memm = ec.mem.oracleMeta.get(key);
  const cwd = dbm?.cwd ?? memm?.cwd;
  const meta: OracleMeta = dbm
    ? { ...dbm, ...(cwd ? { cwd } : {}), runCount: memm?.runCount ?? 0 }
    : (memm ?? {
        lockedTestPaths: [],
        lockedClosureHashes: {},
        timeoutTier: 'fast_30s' as TimeoutTier,
        redReceiptSha: null,
        runCount: 0,
      });
  ec.mem.oracleMeta.set(key, meta);
  return meta;
}

async function runOracleWithVerifiers(
  input: InPlaceOracleInput,
  ec: OracleExecutionContext,
): Promise<{ readonly receipt: OracleExecutionReceipt; readonly chainFailed: boolean }> {
  const oracleOpts = { runBuildBeforeTest: ec.cfg?.runBuildBeforeTest ?? true };
  let receipt =
    ec.baseVerifiers.length > 0
      ? await ec.baseVerifiers[0]!.verify(input)
      : await runOracleInPlace(input, oracleOpts);
  let chainFailed = false;
  for (let i = 1; i < ec.baseVerifiers.length && receipt.ok; i += 1) {
    receipt = mergeReceipts(receipt, await ec.baseVerifiers[i]!.verify(input));
  }
  for (let i = 0; i < ec.chainVerifiers.length && receipt.ok; i += 1) {
    receipt = mergeReceipts(receipt, await ec.chainVerifiers[i]!.verify(input));
    if (!receipt.ok) chainFailed = true;
  }
  return { receipt, chainFailed };
}

function reconcileHostOracleReceipt(
  o: OracleRecord,
  meta: OracleMeta,
  receipt: OracleExecutionReceipt,
  cfg: DshPluginConfig | undefined,
  repoRoot: string,
): ReceiptReconcileVerdict {
  if (o.kind !== 'unit' && o.kind !== 'integration') return { ok: true };
  let lexicalCount = 0;
  for (const p of meta.lockedTestPaths) {
    try {
      lexicalCount += countLexicalTestCases(readFileSync(resolve(repoRoot, p), 'utf8'));
    } catch {
      /* ignore */
    }
  }
  return reconcileReceiptWithLockedTests({ receipt, argv: o.argv, lexicalCount, coverageEnforcement: cfg?.coverageEnforcement });
}

async function verifySingleOracle(
  o: OracleRecord,
  ec: OracleExecutionContext,
): Promise<VerificationOutcome | null> {
  const { run, store, binding } = ec.rc;
  const meta = resolveOracleMetaForRun(o, ec);
  const activeClosureHashes = computeActiveClosureHashes(
    binding.workspaceRoot,
    o,
    meta,
    ec.baseFiles,
    ec.prodGlobs,
  );
  const oracleCwd =
    meta.cwd ??
    (ec.baseVerifiers.length === 0
      ? inferOracleCwd(binding.workspaceRoot, o.argv, meta.lockedTestPaths)
      : undefined);
  const input: InPlaceOracleInput = {
    repoRoot: binding.workspaceRoot,
    ...(oracleCwd ? { cwd: oracleCwd } : {}),
    oracleId: o.oracleId,
    kind: o.kind,
    argv: o.argv,
    timeoutTier: meta.timeoutTier,
    lockedClosureHashes: activeClosureHashes,
    candidateTreeDigest: ec.isGitRepo ? await computeGitTreeDigest(binding.workspaceRoot) : '',
  };
  const { receipt, chainFailed } = await runOracleWithVerifiers(input, ec);
  ec.receipts.push(receipt);
  meta.runCount += 1;

  if (!receipt.ok) {
    return handleFailedOracleReceipt(o, meta, input, receipt, chainFailed, ec);
  }
  // R8: a behavioural receipt must prove the locked tests actually ran (not-executed / partially executed under a name filter).
  const reconciled = reconcileHostOracleReceipt(o, meta, receipt, ec.cfg, binding.workspaceRoot);
  if (!reconciled.ok) {
    return {
      failCode: reconciled.code,
      failCat: 'DETERMINISTIC_CODE_DEFECT',
      failDetail: reconciled.reason,
      failedOracleId: o.oracleId,
      receipts: ec.receipts,
      changedPaths: ec.reconciledPaths,
      isGitRepo: ec.isGitRepo,
    };
  }
  if (ec.baseVerifiers.length === 0 || ec.cfg?.requireRedReceipt !== undefined) {
    const redGate = checkHostRedReceiptRequirement({
      config: ec.cfg,
      tier: run.tier,
      unit: ec.unit,
      oracle: o,
      lockedTestPaths: meta.lockedTestPaths,
      redReceiptSha: meta.redReceiptSha,
      baseFiles: ec.baseFiles,
      preRunWip: ec.preRunWip,
      allUnits: ec.rc.units,
    });
    if (!redGate.ok) {
      return {
        failCode: 'ORACLE_ALREADY_GREEN',
        failCat: 'DETERMINISTIC_CODE_DEFECT',
        failDetail: redGate.reason,
        failedOracleId: o.oracleId,
        receipts: ec.receipts,
        changedPaths: ec.reconciledPaths,
        isGitRepo: ec.isGitRepo,
      };
    }
  }
  meta.lockedClosureHashes = activeClosureHashes;
  store.upsertOracles(run.runId, [
    {
      ...o,
      lockedTestPaths: meta.lockedTestPaths,
      lockedClosureHashes: activeClosureHashes,
      timeoutTier: meta.timeoutTier,
      redReceiptSha: meta.redReceiptSha,
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
      proofStatus: 'proven',
      provenEpoch: run.workspaceTreeEpoch,
      lastExitCode: receipt.exitCode ?? 0,
      v8DiffCoverage: receipt.v8DiffCoverage,
      lastSummary: receipt.summary,
    },
  ]);
  if (receipt.coveredPaths.length > 0) {
    store.replaceOracleDepIndex(
      run.runId,
      o.oracleId,
      receipt.coveredPaths.map((p) => ({ repoPath: p, fileSha256: shaFile(binding.workspaceRoot, p) })),
    );
  }
  logEv(
    store,
    run.runId,
    'verification',
    { oracleId: o.oracleId, ok: true, passedCount: receipt.passedCount },
    ec.unit.unitId,
  );
  return null;
}

async function runVerification(
  args: Record<string, unknown>,
  rc: RunContext,
  unit: WorkUnitRecord,
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<VerificationOutcome> {
  const { run, store, binding } = rc;
  const explicitPaths = Array.isArray(args.changedPaths) ? asArr(args.changedPaths) : undefined;
  const cfg = hooks?.config ?? hooks?.commandDeps?.()?.config;
  const pre = await runPreOracleAnalyzers(rc, unit, explicitPaths, service, cfg, hooks);
  if (pre.failure) return pre.failure;

  const verifiers = service.getVerifiers();
  const baseVerifiers = verifiers.filter((v) => v.mode !== 'chain');
  const chainVerifiers = verifiers.filter((v) => v.mode === 'chain');
  const runOracles = selectOraclesForUnit(rc, unit);
  const baseFiles = pre.isGitRepo ? listBaseCommitFiles(binding.workspaceRoot, run.baseCommitSha) : null;
  const receipts: OracleExecutionReceipt[] = [];

  const ec: OracleExecutionContext = {
    rc,
    unit,
    mem,
    cfg,
    isGitRepo: pre.isGitRepo,
    unitPaths: pre.unitPaths,
    reconciledPaths: pre.reconciledPaths ?? pre.unitPaths,
    baseFiles,
    preRunWip: new Set(state.runWipBaselines.get(run.runId) ?? []),
    prodGlobs: rc.units.filter((u) => u.status !== 'retired').flatMap((u) => u.allowedWriteGlobs),
    baseVerifiers,
    chainVerifiers,
    dbMeta: store.getOracleMetaMap(run.runId),
    receipts,
    baselineAttributed: [],
  };

  for (const o of runOracles) {
    const failed = await verifySingleOracle(o, ec);
    if (failed) return failed;
  }

  const covRes = evaluateHostRung4Coverage({
    config: cfg,
    receipts,
    unit,
    changedPaths: ec.reconciledPaths,
    baseFiles,
    diffText: pre.diffText,
  });
  const degraded = covRes.degradedReason ? { coverageDegradedReason: covRes.degradedReason } : {};
  const attributed = ec.baselineAttributed.length > 0 ? { baselineAttributed: [...ec.baselineAttributed] } : {};
  logEv(
    store,
    run.runId,
    'verification',
    { phase: 'rung4_coverage', ok: covRes.ok, enforcement: covRes.enforcement, exempted: covRes.exempted, ...degraded, ...attributed },
    unit.unitId,
  );
  return {
    failCode: covRes.ok ? null : 'ORACLE_FAILED',
    failCat: 'DETERMINISTIC_CODE_DEFECT',
    failDetail: covRes.ok ? '' : (covRes.detail ?? 'Rung 4 diff coverage threshold not met'),
    receipts,
    // R5: reconciled diff only.
    changedPaths: ec.reconciledPaths,
    isGitRepo: pre.isGitRepo,
    ...degraded,
    ...attributed,
  };
}

async function computeClaimLockedBaseline(
  rc: RunContext,
  unit: WorkUnitRecord,
): Promise<{ readonly locked: Record<string, string>; readonly closure: Record<string, string>; readonly forbiddenDirty: readonly string[] }> {
  const baseFiles = listBaseCommitFiles(rc.binding.workspaceRoot, rc.run.baseCommitSha);
  const locks = readOracleLocksViaStore({
    store: rc.store,
    runId: rc.run.runId,
    oracles: rc.oracles,
    repoRoot: rc.binding.workspaceRoot,
    baseFiles,
    ...(unit.reqIds ? { activeUnitReqIds: unit.reqIds } : {}),
    toCanonicalRel: toCanonicalBaseRelPath,
  });
  const locked: Record<string, string> = {};
  const closure: Record<string, string> = {};
  for (const [bucket, raws] of [['locked', locks.lockedTestPaths], ['closure', locks.lockedClosurePaths]] as const) {
    for (const raw of raws) {
      const rel = normalizePosixPath(raw);
      if (!rel || /[*?]/.test(rel)) continue;
      const sha = sha256FileCached(join(rc.binding.workspaceRoot, rel));
      if (!(rel in locked)) bucket === 'locked' ? (locked[rel] = sha ?? '') : (closure[rel] = sha ?? '');
    }
  }
  const forbiddenGlobs = rc.requirements.filter((r) => r.status === 'active').flatMap((r) => r.forbiddenGlobs ?? []);
  const dirty = await listDirtyPaths(rc.binding.workspaceRoot).catch(() => []);
  const forbiddenDirty = dirty
    .map((e) => normalizePosixPath(e.path))
    .filter((rel) =>
      forbiddenGlobs.some((g) => globMatches(normalizePosixPath(g), rel) || globMatches(normalizePosixPath(g), `${rc.binding.workspaceRoot}/${rel}`)),
    )
    .sort();
  return { locked, closure, forbiddenDirty };
}

async function handleClaimUnitAction(
  args: Record<string, unknown>,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store, binding } = rc;
  const unitId = asStr(args.unitId);
  const unit = rc.units.find((u) => u.unitId === unitId);
  if (!unit || unit.status === 'retired' || unit.status === 'blocked_by_upstream') {
    return errRes('GUARD_BLOCKED', `Unit ${unitId || '(empty)'} is unavailable to claim`);
  }
  if (run.state !== 'EXECUTING') {
    return errRes('GUARD_BLOCKED', `claim_unit requires EXECUTING state (current: ${run.state})`);
  }
  const hygieneErr = validateClaimUnitHygiene(run, rc.units, unit);
  if (hygieneErr) return errRes('GUARD_BLOCKED', hygieneErr);
  const unmetDeps = unit.dependsOn.filter(
    (dep) => rc.units.find((u) => u.unitId === dep)?.status !== 'done',
  );
  if (unmetDeps.length > 0) {
    return errRes('GUARD_BLOCKED', `Unit ${unitId} has unmet dependsOn: ${unmetDeps.join(', ')}`);
  }
  // R3-F3: compute baseline before updating state.
  const baseline = await computeClaimLockedBaseline(rc, unit);
  if (baseline.forbiddenDirty.length > 0) {
    return errRes('GUARD_BLOCKED', `claim_unit: forbidden-glob paths are already dirty: ${baseline.forbiddenDirty.join(', ')}`);
  }
  store.updateRunFields(run.runId, { activeUnitId: unitId });
  store.upsertUnits(run.runId, [{ ...unit, status: 'in_progress' }]);
  logEv(
    store,
    run.runId,
    'checkpoint',
    {
      action: 'claim_unit',
      unitId,
      lockedBaseline: baseline.locked,
      closureBaseline: baseline.closure,
      forbiddenDirty: baseline.forbiddenDirty,
    },
    unitId,
  );
  await rerunDeferredWave0Oracles({
    store,
    runId: run.runId,
    repoRoot: binding.workspaceRoot,
    unit,
    oracles: rc.oracles,
    config: hooks?.config ?? hooks?.commandDeps?.()?.config,
  });
  state.turnStopInterventions.delete(run.runId);
  const prewarm = hooks?.onUnitClaimed
    ? await hooks.onUnitClaimed(run.runId, unitId, binding.workspaceRoot, unit.allowedWriteGlobs)
    : null;
  return okRes({
    action: 'claim_unit',
    runId: run.runId,
    unitId,
    status: 'in_progress',
    allowedWriteGlobs: unit.allowedWriteGlobs,
    ...(prewarm ? { prewarm } : {}),
  });
}

function buildVerifiedUnitPatches(
  args: Record<string, unknown>,
  post: RunData,
  unit: WorkUnitRecord,
  tier: number,
): { readonly patches: UpsertUnitInput[]; readonly sliceCloseoutRequired?: string } {
  const doneUnit: UpsertUnitInput = {
    ...unit,
    status: 'done',
    lastFailureSig: null,
    commitSha: asStr(args.commitSha) || unit.commitSha,
  };
  const patches: UpsertUnitInput[] = [doneUnit];
  let sliceCloseoutRequired: string | undefined;

  if (unit.parentId) {
    const parent = post.units.find(
      (u) => u.unitId === unit.parentId && u.kind === 'slice' && !u.isSketch,
    );
    const sibs = parent
      ? post.units.filter((u) => u.parentId === parent.unitId && u.status !== 'retired')
      : [];
    if (parent && sibs.length > 0 && sibs.every((s) => s.unitId === unit.unitId || s.status === 'done')) {
      patches.push({ ...parent, status: tier >= 3 ? 'verifying' : 'done' });
      if (tier >= 3) sliceCloseoutRequired = parent.unitId;
    }
  }
  return sliceCloseoutRequired ? { patches, sliceCloseoutRequired } : { patches };
}

async function readPendingIntegrationTreeSha(
  workspaceRoot: string,
  isGitRepo: boolean,
): Promise<string | undefined> {
  if (!isGitRepo) return undefined;
  try {
    const wt = await execHardenedGit(workspaceRoot, ['write-tree']);
    const sha = wt.exitCode === 0 ? wt.stdout.trim() : '';
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

async function handleSubmitUnitVerified(
  args: Record<string, unknown>,
  exec: DshToolRunContext,
  rc: RunContext,
  post: RunData,
  unit: WorkUnitRecord,
  ver: VerificationOutcome,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store, binding } = rc;
  const unitId = unit.unitId;
  mem.failSigs.delete(`${run.runId}:${unitId}`);
  const { patches, sliceCloseoutRequired } = buildVerifiedUnitPatches(args, post, unit, run.tier);
  store.upsertUnits(run.runId, patches);

  const pMap = new Map(patches.map((u) => [u.unitId, u]));
  const updated = post.units.map((u) => pMap.get(u.unitId) ?? u);
  let nextState = post.run.state;
  if (updated.some((u) => u.status === 'pending')) {
    const adv = transitionRun(buildSnapshot(post, state, mem, { units: updated }), {
      type: 'retry_or_advance',
      mode: 'advance',
    });
    if (adv.ok) {
      nextState = adv.to;
      applyTr(store, run.runId, adv, { unitId }, unitId);
      resetC5IfPositiveTransition(state, run.runId, adv.event, 'advance', post.run.workspaceTreeEpoch);
    }
  }

  const pendingIntegrationTreeSha = await readPendingIntegrationTreeSha(
    binding.workspaceRoot,
    ver.isGitRepo,
  );
  const nextCount = post.run.unitsDoneSinceAssess + 1;
  store.updateRunFields(run.runId, {
    activeUnitId: null,
    unitsDoneSinceAssess: nextCount,
    ...(pendingIntegrationTreeSha ? { pendingIntegrationTreeSha } : {}),
  });
  const changedPaths =
    ver.changedPaths.length > 0
      ? ver.changedPaths
      : [...new Set(ver.receipts.flatMap((r) => r.coveredPaths))];
  await hooks?.onUnitVerified?.(run.runId, unitId, binding.workspaceRoot, changedPaths);

  const a2Interval = hooks?.config?.periodicAssessInterval ?? 4;
  let a2Verdict: AssessVerdict | undefined;
  const shouldRunPeriodic =
    run.tier >= 3 &&
    nextState === 'EXECUTING' &&
    nextCount >= a2Interval &&
    hooks?.runAssessmentWorkflow &&
    !sliceCloseoutRequired;
  if (shouldRunPeriodic) {
    const a2 = await hooks.runAssessmentWorkflow!({
      runId: run.runId,
      workspaceRoot: binding.workspaceRoot,
      checkpoint: 'periodic',
      ...(exec.agent ? { agent: exec.agent } : {}),
    });
    if (a2.ok) a2Verdict = a2.verdict;
  }
  return okRes({
    action: 'submit_unit',
    runId: run.runId,
    unitId,
    unitStatus: 'done',
    state: nextState,
    unitsDoneSinceAssess: nextCount,
    ...(sliceCloseoutRequired ? { sliceCloseoutRequired } : {}),
    ...(a2Verdict ? { periodicAssessVerdict: a2Verdict } : {}),
    ...(ver.coverageDegradedReason ? { coverageDegradedReason: ver.coverageDegradedReason } : {}),
    ...(ver.baselineAttributed ? { baselineAttributed: ver.baselineAttributed } : {}),
    receipts: ver.receipts,
  });
}

function transitionRunToBreakerPause(
  rc: RunContext,
  post: RunData,
  unitId: string,
  reason: PauseReason,
  meta: Record<string, unknown>,
  state: BerrycodeRuntimeState,
  mem: HostMem,
): void {
  const { run, store } = rc;
  const brk = transitionRun(buildSnapshot(post, state, mem), {
    type: 'breaker_or_redline',
    reason,
  });
  if (!brk.ok) return;
  state.pauseReasons.set(run.runId, reason);
  store.runInShortTx((tx) => {
    tx.updateRunState(run.runId, brk.to, brk.outcome);
    tx.appendEvent(
      run.runId,
      'transition',
      JSON.stringify({
        event: brk.event,
        from: brk.from,
        to: brk.to,
        ...(brk.outcome ? { outcome: brk.outcome } : {}),
        reason,
        pauseReason: reason,
        ...meta,
      }),
      unitId,
    );
    store.updateRunFields(run.runId, { pauseReason: reason });
  });
  state.notifyRunPaused(run.runId, reason);
}

function recordFlakeDebtNote(
  rc: RunContext,
  unitId: string,
  touchedPaths: readonly string[],
  flakeIsolations: number,
  ver: VerificationOutcome,
): void {
  const { run, store, binding } = rc;
  const noteKey = `${run.runId}:${unitId}:${ver.failedOracleId ?? ''}:${flakeIsolations}`;
  store.upsertLedgerNote(binding.workspaceRoot, {
    noteId: `flake-${sha256Hex(noteKey).slice(0, 12)}`,
    kind: 'debt',
    scopePath: touchedPaths[0] ?? '.',
    title: `Flaky oracle isolated (${ver.failedOracleId ?? unitId})`,
    summary: truncateUtf8(
      `Isolated suspected flake #${flakeIsolations}/3 for ${unitId}: ${ver.failDetail}`,
      400,
    ),
    ceiling: 'max 3 flake isolations per run',
    dueAt: null,
    maxFileLoc: null,
    upgradePlan: `Stabilize flaky oracle ${ver.failedOracleId ?? unitId} and remove isolation`,
    status: 'active',
  });
}

async function maybeDispatchR2Subagent(
  decision: string,
  exec: DshToolRunContext,
  runId: string,
  unitId: string,
  touchedPaths: readonly string[],
  failureSummary: string,
  hooks?: ToolHostHooks,
): Promise<{ readonly dispatched: boolean; readonly selection?: string } | undefined> {
  if (decision !== 'FRESH_SUBAGENT' || !hooks?.dispatchR2Subagent) return undefined;
  try {
    return await hooks.dispatchR2Subagent({
      runId,
      unitId,
      touchedPaths,
      failureSummary,
      ...(exec.agent ? { agent: exec.agent } : {}),
    });
  } catch {
    return { dispatched: false };
  }
}

async function handleSubmitUnitFailed(
  exec: DshToolRunContext,
  rc: RunContext,
  post: RunData,
  unit: WorkUnitRecord,
  ver: VerificationOutcome,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store } = rc;
  const unitId = unit.unitId;
  const failCode = ver.failCode!;

  if (failCode === 'CONTROL_PLANE_TAMPERED') {
    state.pauseReasons.set(run.runId, 'CONTROL_PLANE_TAMPERED');
    transitionRunToBreakerPause(rc, post, unitId, 'CONTROL_PLANE_TAMPERED', {}, state, mem);
    return errRes('CONTROL_PLANE_TAMPERED', ver.failDetail, { state: 'PAUSED', receipts: ver.receipts });
  }

  const c = mem.ladder.get(run.runId) ?? { infraRetries: 0, flakeIsolations: 0 };
  const fk = `${run.runId}:${unitId}`;
  const sig = sha256Hex(`${unitId}:${failCode}:${ver.failDetail}`);
  const prevSig = unit.lastFailureSig !== undefined ? unit.lastFailureSig : (mem.failSigs.get(fk) ?? null);
  const ladder = reduceFailureRung(
    { retryRung: unit.retryRung, infraRetries: c.infraRetries, flakeIsolations: c.flakeIsolations },
    ver.failCat,
    { sameFailureSignature: prevSig === sig },
  );
  mem.ladder.set(run.runId, {
    infraRetries: ladder.next.infraRetries,
    flakeIsolations: ladder.next.flakeIsolations,
  });
  mem.failSigs.set(fk, sig);

  if (ladder.decision === 'BREAKER') {
    const blocked = computeDownstreamBlocked(post.units, unitId);
    const bSet = new Set(blocked);
    store.upsertUnits(run.runId, [
      { ...unit, retryRung: ladder.next.retryRung, lastFailureSig: sig, status: 'in_progress' },
      ...post.units
        .filter((u) => bSet.has(u.unitId))
        .map((u) => ({ ...u, status: 'blocked_by_upstream' as const })),
    ]);
    const reason: PauseReason =
      ladder.code === 'INFRA_UNHEALTHY'
        ? 'INFRA_UNHEALTHY'
        : ladder.code === 'FLAKY_STORM_EXCEEDED'
          ? 'FLAKY_STORM_EXCEEDED'
          : 'R3_BREAKER';
    transitionRunToBreakerPause(rc, post, unitId, reason, { blockedUnitIds: blocked }, state, mem);
    return errRes(ladder.code ?? failCode, `${ladder.reason}: ${ver.failDetail}`, {
      decision: ladder.decision,
      retryRung: ladder.next.retryRung,
      blockedUnitIds: blocked,
      state: 'PAUSED',
      receipts: ver.receipts,
    });
  }

  const touchedPaths = ver.changedPaths.length > 0 ? ver.changedPaths : [...unit.allowedWriteGlobs];
  if (ladder.decision === 'ISOLATE_DEBT') {
    recordFlakeDebtNote(rc, unitId, touchedPaths, ladder.next.flakeIsolations, ver);
  }
  const r2Dispatch = await maybeDispatchR2Subagent(
    ladder.decision,
    exec,
    run.runId,
    unitId,
    touchedPaths,
    ver.failDetail,
    hooks,
  );
  store.upsertUnits(run.runId, [
    { ...unit, retryRung: ladder.next.retryRung, lastFailureSig: sig, status: 'in_progress' },
  ]);
  const retryTr = transitionRun(buildSnapshot(post, state, mem), {
    type: 'retry_or_advance',
    mode: 'retry',
  });
  if (retryTr.ok) {
    applyTr(
      store,
      run.runId,
      retryTr,
      { decision: ladder.decision, ...(r2Dispatch ? { r2Dispatch } : {}) },
      unitId,
    );
  }
  const oracleTag = ver.failedOracleId ? ` [${ver.failedOracleId}]` : '';
  return errRes(failCode, `${ladder.reason}${oracleTag}: ${ver.failDetail}`, {
    decision: ladder.decision,
    retryRung: ladder.next.retryRung,
    state: 'EXECUTING',
    ...(ver.failedOracleId ? { failedOracleId: ver.failedOracleId } : {}),
    ...(r2Dispatch ? { r2Dispatch } : {}),
    receipts: ver.receipts,
  });
}

function ensureLadderLoaded(store: RunContext['store'], mem: HostMem, runId: string): void {
  if (mem.ladder.has(runId)) return;
  let flakeIsolations = 0;
  for (const ev of store.listEvents(runId)) {
    if (ev.kind !== 'verification') continue;
    try {
      const p = JSON.parse(ev.payloadJson) as { failureCategory?: string; baselineAttributed?: boolean };
      if (p.failureCategory === 'SUSPECTED_FLAKE' && !p.baselineAttributed) flakeIsolations += 1;
    } catch {
      /* ignore */
    }
  }
  mem.ladder.set(runId, { infraRetries: 0, flakeIsolations });
}

/**
 * R3-F3：`claim_unit` 持久化的锁定基线也可能在「两次派发之间」被分离守护进程或人工改掉，`submit_unit` 必须与
 * `write`（pre-exec）一样失败关闭——否则直接 submit 就能让被篡改的锁定测试通过验证。返回漂移说明，无漂移为 null。
 */
function submitUnitLockedDrift(
  state: BerrycodeRuntimeState,
  store: RunContext['store'],
  runId: string,
  workspaceRoot: string,
): string | null {
  const claimBaseline = loadClaimLockedBaseline(store, runId);
  if (!claimBaseline) return null;
  const covered = closureCoveredPaths(store.getOracleMetaMap(runId));
  const drifted = findLockedBaselineDrift(workspaceRoot, claimBaseline, covered);
  if (drifted.length === 0) return null;
  const plural = drifted.length > 1 ? 's' : '';
  const msg = `locked file${plural} changed outside a wrapped dispatch since claim_unit: ${drifted.slice(0, 5).join(', ')}`;
  pauseRunInStore(state, store, runId, 'CONTROL_PLANE_TAMPERED', { detail: msg });
  return msg;
}

async function handleSubmitUnitAction(
  args: Record<string, unknown>,
  exec: DshToolRunContext,
  rc: RunContext,
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store, binding } = rc;
  const writers = state.activeBackgroundWriters.get(run.runId);
  if (writers && writers.size > 0) {
    return errRes(
      'BACKGROUND_JOB_ACTIVE',
      `Active background writers block submit_unit: ${[...writers].join(', ')}`,
    );
  }
  const unitId = asStr(args.unitId) || run.activeUnitId || '';
  const unit = rc.units.find((u) => u.unitId === unitId);
  if (!unit) return errRes('GUARD_BLOCKED', `Unit ${unitId || '(empty)'} not found`);
  if (unit.status === 'retired' || unit.status === 'done') {
    return errRes('GUARD_BLOCKED', `Unit ${unitId} is ${unit.status} and cannot be submitted`);
  }
  if (run.activeUnitId === null) {
    return errRes('GUARD_BLOCKED', `Unit ${unitId} is not claimed (active_unit_id is null); call berry_step(claim_unit) before submit_unit`);
  }
  if (run.activeUnitId !== unitId) {
    return errRes(
      'GUARD_BLOCKED',
      `Unit ${unitId} does not match claimed active_unit_id ${run.activeUnitId}`,
    );
  }
  const driftMsg = submitUnitLockedDrift(state, store, run.runId, binding.workspaceRoot);
  if (driftMsg !== null) return errRes('CONTROL_PLANE_TAMPERED', driftMsg);
  const claimedSha = asStr(args.commitSha);
  if (claimedSha && claimedSha !== unit.commitSha) {
    const real = await isCommitInRepo(binding.workspaceRoot, claimedSha);
    if (!real) return errRes('GUARD_BLOCKED', `commitSha ${claimedSha} is not a commit in this repository`);
  }

  const observed = await scopedDiffObserved(binding.workspaceRoot, unit.allowedWriteGlobs);
  const activeUnitHasDiff =
    (observed ?? true) || hasUnitTargetStub(binding.workspaceRoot, unit, rc.oracles);
  const unitOverrides =
    unit.status === 'verifying'
      ? { units: rc.units.map((u) => (u.unitId === unitId ? { ...u, status: 'in_progress' as const } : u)) }
      : {};
  const readyTr = transitionRun(
    buildSnapshot(rc, state, mem, { activeUnitHasDiff, ...unitOverrides }),
    { type: 'unit_ready' },
  );
  if (!readyTr.ok) return errRes(readyTr.code, readyTr.reason);

  store.upsertUnits(run.runId, [{ ...unit, status: 'verifying' }]);
  applyTr(store, run.runId, readyTr, { unitId }, unitId);
  state.turnStopInterventions.delete(run.runId);
  ensureLadderLoaded(store, mem, run.runId);

  const ver = await runVerification(args, rc, unit, service, state, mem, hooks);
  const post = loadRun(store, run.runId)!;
  return ver.failCode
    ? handleSubmitUnitFailed(exec, rc, post, unit, ver, state, mem, hooks)
    : handleSubmitUnitVerified(args, exec, rc, post, unit, ver, state, mem, hooks);
}

async function computeLocalT2Verdict(
  rc: RunContext,
  state: BerrycodeRuntimeState,
  mem: HostMem,
): Promise<AssessVerdict> {
  const g = await checkHostGuards(rc.binding.workspaceRoot, [], '', rc.store);
  const inv = computeInvariants(
    buildSnapshot(rc, state, mem, {
      invariantEvidence: {
        controlPlaneOk: g.cp.ok,
        antiSlopOk: g.dg?.ok ?? true,
        architectureOk: g.arch.length === 0,
        ledgerOk: g.ledgerOk,
      },
    }),
  );
  const hasSketch = rc.units.some(
    (u) => u.kind === 'slice' && u.isSketch && u.status !== 'retired' && u.status !== 'done',
  );
  const hasOpen = rc.units.some(
    (u) => u.status === 'pending' || u.status === 'in_progress' || u.status === 'verifying',
  );
  if (rc.oracles.some((o) => o.proofStatus === 'failed')) return 'REMEDIATION_REQUIRED';
  if (inv.allClosed && !hasOpen && !hasSketch) return 'READY_FOR_100PCT_CLOSEOUT';
  return hasSketch && !hasOpen ? 'REFINE_NEXT_SLICE' : 'CONTINUE';
}

function markCompletedVerifyingSlices(post: RunData, store: RunContext['store']): RunData {
  const doneSlices = post.units
    .filter((u) => {
      const kids =
        u.kind === 'slice' && u.status === 'verifying'
          ? post.units.filter(
              (c) => c.parentId === u.unitId && c.kind === 'task' && c.status !== 'retired',
            )
          : [];
      return kids.length > 0 && kids.every((c) => c.status === 'done');
    })
    .map((u) => ({ ...u, status: 'done' as const }));
  if (doneSlices.length === 0) return post;
  store.upsertUnits(post.run.runId, doneSlices);
  return loadRun(store, post.run.runId) ?? post;
}

interface ResolvedAssessOutcome {
  readonly verdict: AssessVerdict;
  readonly workflowId: string;
  readonly paused?: boolean;
  readonly pauseReason?: PauseReason;
  readonly remediationTasks?: readonly unknown[];
  readonly remediationUnitIds?: readonly string[];
}

async function runAssessmentSource(
  checkpoint: string,
  exec: DshToolRunContext,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<{ readonly ok: true; readonly data: ResolvedAssessOutcome } | { readonly ok: false; readonly res: DshToolResult }> {
  const { run, store, binding } = rc;
  if (hooks?.runAssessmentWorkflow) {
    const res = await hooks.runAssessmentWorkflow({
      runId: run.runId,
      workspaceRoot: binding.workspaceRoot,
      checkpoint,
      ...(exec.agent ? { agent: exec.agent } : {}),
    });
    if (!res.ok) {
      mem.attestations.set(run.runId, {
        epoch: run.workspaceTreeEpoch,
        ok: false,
        workflowId: res.workflowId,
        verdict: res.verdict,
      });
      logEv(store, run.runId, 'assessment', {
        checkpoint,
        ok: false,
        workflowId: res.workflowId,
        verdict: res.verdict,
        errorCode: res.errorCode,
      });
      return {
        ok: false,
        res: errRes(
          res.errorCode ?? 'SHELL_WORKFLOW_REJECTED',
          res.detail ?? `Assessment rejected (${res.verdict})`,
          { workflowId: res.workflowId, verdict: res.verdict },
        ),
      };
    }
    return {
      ok: true,
      data: {
        verdict: res.verdict,
        workflowId: res.workflowId,
        ...(res.paused !== undefined ? { paused: res.paused } : {}),
        ...(res.pauseReason ? { pauseReason: res.pauseReason } : {}),
        ...(res.remediationTasks ? { remediationTasks: res.remediationTasks } : {}),
        ...(res.remediationUnitIds ? { remediationUnitIds: res.remediationUnitIds } : {}),
      },
    };
  }
  if (run.tier >= 3) {
    return {
      ok: false,
      res: errRes(
        'ULTRACODE_ASSESSMENT_REQUIRED',
        'T3 assessment requires host-direct runAssessmentWorkflow hook; local self-certification is forbidden',
      ),
    };
  }
  const verdict = await computeLocalT2Verdict(rc, state, mem);
  return { ok: true, data: { verdict, workflowId: `local-deterministic-${checkpoint}` } };
}

async function handleAssessAction(
  args: Record<string, unknown>,
  exec: DshToolRunContext,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store } = rc;
  const checkpoint = asStr(args.checkpoint) || 'manual';
  const source = await runAssessmentSource(checkpoint, exec, rc, state, mem, hooks);
  if (!source.ok) return source.res;

  const { verdict, workflowId, paused, pauseReason, remediationTasks, remediationUnitIds } =
    source.data;
  const clean = verdict !== 'REMEDIATION_REQUIRED' && verdict !== 'PAUSE_FOR_HUMAN';
  const attestedOk =
    verdict === 'READY_FOR_100PCT_CLOSEOUT' &&
    workflowId.length > 0 &&
    !workflowId.startsWith('deterministic-') &&
    !workflowId.startsWith('local-deterministic-');
  store.updateRunFields(run.runId, {
    lastAssessEpoch: run.workspaceTreeEpoch,
    lastAssessVerdict: verdict,
    lastAssessWorkflowId: workflowId,
    ...(clean ? { unitsDoneSinceAssess: 0 } : {}),
  });
  mem.attestations.set(run.runId, {
    epoch: run.workspaceTreeEpoch,
    ok: attestedOk,
    workflowId,
    verdict,
  });
  state.turnStopInterventions.delete(run.runId);

  let post = loadRun(store, run.runId) ?? rc;
  if (clean && checkpoint === 'slice_closeout') {
    post = markCompletedVerifyingSlices(post, store);
  }
  let nextState = post.run.state;
  if (post.run.state === 'VERIFYING' && verdict === 'REFINE_NEXT_SLICE') {
    const refTr = transitionRun(buildSnapshot(post, state, mem), { type: 'refine_next_slice' });
    if (refTr.ok) {
      applyTr(store, run.runId, refTr, { checkpoint, workflowId });
      nextState = refTr.to;
      resetC5IfPositiveTransition(state, run.runId, refTr.event, undefined, post.run.workspaceTreeEpoch);
    }
  }
  logEv(store, run.runId, 'assessment', {
    checkpoint,
    ok: true,
    workflowId,
    verdict,
    epoch: run.workspaceTreeEpoch,
    state: nextState,
  });
  return okRes({
    action: 'assess',
    runId: run.runId,
    checkpoint,
    verdict,
    workflowId,
    assessEpoch: run.workspaceTreeEpoch,
    state: nextState,
    ...(paused !== undefined ? { paused } : {}),
    ...(pauseReason ? { pauseReason } : {}),
    ...(remediationTasks ? { remediationTasks } : {}),
    ...(remediationUnitIds?.length ? { remediationUnitIds } : {}),
  });
}

async function handleCloseAction(
  args: Record<string, unknown>,
  exec: DshToolRunContext,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store, binding } = rc;
  const archMode = (hooks?.config ?? hooks?.commandDeps?.()?.config)?.archFitnessMode;
  const { cp, dg, arch, ledgerOk } = await checkHostGuards(binding.workspaceRoot, [], '', store, archMode);
  const tr = transitionRun(
    buildSnapshot(rc, state, mem, {
      invariantEvidence: {
        controlPlaneOk: cp.ok,
        antiSlopOk: dg?.ok ?? true,
        architectureOk: arch.length === 0,
        ledgerOk,
      },
    }),
    { type: 'all_invariants_closed' },
  );
  if (!tr.ok) return errRes(tr.code, tr.reason);

  const finalSummary = asStr(args.finalSummary);
  applyTr(store, run.runId, tr, { finalSummary });
  resetC5IfPositiveTransition(state, run.runId, tr.event);
  await hooks?.onRunClosed?.(run.runId, exec.agent);
  state.clearSessionRun(rc.rootSessionId);
  clearRunMem(mem, run.runId);
  if (finalSummary.length > 0) exec.concludeTurn?.();
  return okRes({
    action: 'close',
    runId: run.runId,
    state: tr.to,
    outcome: tr.outcome,
    finalSummary,
  });
}

export async function handleStep(
  args: Record<string, unknown>,
  exec: DshToolRunContext,
  rc: RunContext,
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store, binding } = rc;
  const action = asStr(args.action);
  if (action === 'claim_unit') return handleClaimUnitAction(args, rc, state, hooks);
  if (action === 'submit_unit') {
    return handleSubmitUnitAction(args, exec, rc, service, state, mem, hooks);
  }
  if (action === 'assess') return handleAssessAction(args, exec, rc, state, mem, hooks);
  if (action === 'record_ruling') {
    const scopePath = asStr(args.scopePath);
    const title = asStr(args.title);
    const summary = truncateUtf8(asStr(args.summary), 400);
    if (!scopePath || !title || !summary) {
      return errRes('GUARD_BLOCKED', 'record_ruling requires scopePath, title, and summary');
    }
    // R8: model-authored ruling.
    const note: LedgerNoteInput = {
      noteId: `ruling-${randomUUID().slice(0, 8)}`,
      kind: 'ruling_precedent',
      source: 'model',
      scopePath,
      title,
      summary,
      status: 'active',
    };
    store.upsertLedgerNote(binding.workspaceRoot, note);
    logEv(store, run.runId, 'ruling', { noteId: note.noteId, scopePath, title });
    return okRes({ action, noteId: note.noteId, kind: note.kind, scopePath, title });
  }
  if (action === 'close') return handleCloseAction(args, exec, rc, state, mem, hooks);
  if (action === 'cancel') return handleAbortAction(args, exec, rc, state, mem, 'cancel', hooks);
  if (action === 'pause') return handleAbortAction(args, exec, rc, state, mem, 'pause', hooks);
  return errRes('GUARD_BLOCKED', `Unknown berry_step action: ${action}`);
}

async function handleAbortAction(
  args: Record<string, unknown>,
  exec: DshToolRunContext,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  kind: 'cancel' | 'pause',
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store, binding } = rc;
  const note = truncateUtf8(asStr(args.reason) || asStr(args.summary), 400);
  if (kind === 'cancel') {
    const gate = inFlightWriterGate(state, run.runId);
    if (gate) return errRes(gate.code ?? 'BACKGROUND_JOB_ACTIVE', gate.text);
  }
  const cleanWorkspace = kind === 'cancel' ? await isWorkspaceCleanForCancel(binding.workspaceRoot) : true;
  const event: RunEvent =
    kind === 'cancel' ? { type: 'cancel' } : { type: 'pause_scoping', reason: 'HUMAN_PAUSE' };
  const blockedEv = checkStopEvent(run, event);
  if (blockedEv) return errRes(blockedEv.code ?? 'INVALID_TRANSITION', blockedEv.text);
  const pauseMeta = kind === 'pause' ? { reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE' } : {};
  const tr = applyFsmTransition(
    store,
    run.runId,
    event,
    cleanWorkspace,
    { ...pauseMeta, ...(note ? { note } : {}) },
    kind === 'pause' ? { pauseReason: 'HUMAN_PAUSE' } : undefined,
  );
  if (!tr.ok) return errRes(tr.code, tr.reason);
  resetC5IfPositiveTransition(state, run.runId, tr.event);
  const cmdHooks = hooks?.commandDeps?.()?.hooks;
  const hookArgs = { runId: run.runId, sessionId: rc.rootSessionId, ...(exec.agent ? { agent: exec.agent } : {}) };
  if (kind === 'cancel') {
    await drainAndReleaseRun(state, run.runId, () => cmdHooks?.onCancel?.(hookArgs), rc.rootSessionId);
    clearRunMem(mem, run.runId);
    return okRes({ action: kind, runId: run.runId, state: tr.to, ...(note ? { note } : {}) });
  }
  state.pauseReasons.set(run.runId, 'HUMAN_PAUSE');
  await cmdHooks?.onPause?.(hookArgs);
  await state.notifyRunPaused(run.runId, 'HUMAN_PAUSE');
  return okRes({ action: kind, runId: run.runId, state: tr.to, pauseReason: 'HUMAN_PAUSE', ...(note ? { note } : {}) });
}
