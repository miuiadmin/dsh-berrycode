/**
 * BerryCode 2.0 M5: Canonical-path filesystem intent guard (V2-R04 / F-08 / P-17).
 *
 * Hooks `fs/{write,edit,delete}-intent` with `{ prepend: true }` so BerryCode runs before
 * single-slot listeners such as `dsh-fs-observation-policy`. Uses O(1) memory bypass when
 * no active Run is bound to keep T0/T1 latency P99 < 1.0ms. Denials throw a typed FsError
 * (`FS_PERMISSION_DENIED`) and record once into the dual-track C5 window (deduped by token).
 */
import { homedir } from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_PROTECTED_GOVERNANCE_GLOBS,
  evaluateWrite,
  resolveStateWritePolicy,
} from '@berrycode/core';
import { ControlPlaneTamperedError, resolveSafePath } from '@berrycode/engines';
import {
  disposeDsh,
  dshAgentParentId,
  dshAgentSessionId,
  type DshAgent,
  type DshContext,
  type DshDisposable,
  type DshServiceMap,
  type DshFsTarget,
  type DshToolExecution,
} from '../dsh-types.js';
import { resolveAgentService } from '../capabilities.js';
import type { BerrycodeRuntimeState } from '../service.js';
import { execTokenKey, listBaseCommitFiles, recordFirewallBlock, toCanonicalBaseRelPath } from './firewall-post-exec.js';
import { resolveRootRealpath, checkHardlinkAlias } from './firewall-helpers.js';
import { createFsErrorFactory, type FsErrorFactory } from './fs-error-capture.js';
import { readOracleLocksViaStore, validateScopingTargetPath } from '../v2-enforcement.js';

export { BerryFsPermissionError } from './fs-error-capture.js';

export interface FsIntentGuardDeps {
  readonly state: BerrycodeRuntimeState;
  readonly dshHome?: string;
  readonly homeDir?: string;
}

function resolveActor(actor: unknown): { readonly agent?: DshAgent; readonly exec?: DshToolExecution } {
  if (!actor || typeof actor !== 'object') return {};
  const rec = actor as {
    agent?: DshAgent;
    id?: unknown;
    sessionId?: unknown;
    session?: unknown;
    token?: unknown;
    name?: unknown;
  };
  if (rec.agent && typeof rec.agent === 'object') {
    return { agent: rec.agent, exec: actor as DshToolExecution };
  }
  const hasAgent =
    (typeof rec.id === 'string' && rec.id.length > 0) ||
    (rec.session !== null && typeof rec.session === 'object');
  const hasExec =
    (typeof rec.sessionId === 'string' && rec.sessionId.length > 0) ||
    typeof rec.token === 'string' ||
    typeof rec.token === 'symbol' ||
    typeof rec.name === 'string';
  return {
    ...(hasAgent ? { agent: actor as DshAgent } : {}),
    ...(hasExec ? { exec: actor as DshToolExecution } : {}),
  };
}

function resolveBindingForActor(state: BerrycodeRuntimeState, agent?: DshAgent, exec?: DshToolExecution) {
  for (const id of [exec?.sessionId, dshAgentSessionId(agent), agent?.id, dshAgentParentId(agent)]) {
    if (!id) continue;
    const b = state.sessionToRun.get(state.resolveRootSession(id));
    if (b && b.tier >= 2) return b;
  }
  return undefined;
}

function loadFsRunSnapshot(
  store: NonNullable<ReturnType<BerrycodeRuntimeState['stores']['get']>>,
  runId: string,
  errors: FsErrorFactory,
) {
  try {
    return store.runInShortTx((tx) => ({
      run: tx.getRun(runId),
      requirements: tx.listRequirements(runId),
      units: tx.listUnits(runId),
      oracles: tx.listOracles(runId),
    }));
  } catch (err) {
    if (err instanceof ControlPlaneTamperedError) {
      throw errors.denied(`CONTROL_PLANE_TAMPERED: ${err.message}`);
    }
    throw err;
  }
}

function assertScopingFsWrite(
  resolvedPath: string,
  normRoot: string,
  baseFiles: ReadonlySet<string> | null,
  wipPaths: readonly string[] | undefined,
  locks: { readonly lockedTestPaths: readonly string[]; readonly lockedClosurePaths: readonly string[] },
  deny: (reason: string) => never,
): void {
  const denyExisting = new Set<string>([
    ...(baseFiles ?? []),
    ...(wipPaths ?? []),
    ...locks.lockedTestPaths,
    ...locks.lockedClosurePaths,
  ]);
  // R3：SCOPING 基线清单不可得时无法证明目标是新测试文件——失败关闭（否则基线提交里的既有测试可被改写）。
  if (baseFiles === null) deny('R2_OUT_OF_LEASE: SCOPING base-commit file listing unavailable; cannot prove the target is a new test file (fail closed)');
  const scopingErr = validateScopingTargetPath(resolvedPath, normRoot, denyExisting);
  if (scopingErr) deny(`R2_OUT_OF_LEASE: ${scopingErr}`);
}

function evaluateFsRunWrite(
  rawPath: string,
  safe: ReturnType<typeof resolveSafePath>,
  binding: { readonly runId: string; readonly workspaceRoot: string },
  store: NonNullable<ReturnType<BerrycodeRuntimeState['stores']['get']>>,
  deps: FsIntentGuardDeps,
  deny: (reason: string) => never,
  errors: FsErrorFactory,
): void {
  const homeDir = deps.homeDir ?? process.env.HOME ?? homedir();
  const dshHome = deps.dshHome ?? process.env.DSH_HOME ?? path.join(homeDir, '.dsh');
  const snap = loadFsRunSnapshot(store, binding.runId, errors);
  if (!snap.run || snap.run.state === 'IDLE') return;

  const activeUnit = snap.run.activeUnitId
    ? snap.units.find((u) => u.status !== 'retired' && u.unitId === snap.run?.activeUnitId)
    : undefined;
  const baseFiles = listBaseCommitFiles(binding.workspaceRoot, snap.run.baseCommitSha);
  const locks = readOracleLocksViaStore({
    store,
    runId: binding.runId,
    oracles: snap.oracles,
    repoRoot: binding.workspaceRoot,
    baseFiles,
    ...(activeUnit?.reqIds ? { activeUnitReqIds: activeUnit.reqIds } : {}),
    toCanonicalRel: toCanonicalBaseRelPath,
  });
  const policy = resolveStateWritePolicy({
    state: snap.run.state,
    activeUnit,
    pauseReason: snap.run.pauseReason ?? deps.state.pauseReasons.get(binding.runId) ?? null,
    draftTestPaths: locks.draftTestPaths,
  });
  if (!safe.insideRepo || safe.nestedSubmodule) {
    deny(safe.nestedSubmodule ? `R2_ESCAPE(${rawPath}): nested git submodule` : `R2_ESCAPE(${rawPath} -> ${safe.resolvedPath})`);
  }
  // `safe.resolvedPath` is a realpath, so every root it is compared against must be a realpath too
  // (same as firewall-post-exec); otherwise a workspace under a symlink (macOS /tmp, /var) reads as R2_ESCAPE.
  const normRoot = resolveRootRealpath(binding.workspaceRoot);
  // R3-F2：仓外文件的硬链接别名（nlink>1 且 inode 不在基线树）。
  const alias = checkHardlinkAlias(normRoot, safe.resolvedPath);
  if (alias) {
    deny(`R4_HARDLINK_ALIAS(${rawPath} -> ${alias.rel}): target is a hard link (nlink=${alias.nlink}) to a file outside the base tree`);
  }
  const fw = evaluateWrite(
    { paths: [safe.resolvedPath], tool: 'fs-intent' },
    {
      repoRoot: normRoot,
      dshHome: resolveRootRealpath(dshHome),
      homeDir: resolveRootRealpath(homeDir),
      lockedTestPaths: locks.lockedTestPaths,
      lockedClosurePaths: [...locks.lockedClosurePaths, ...DEFAULT_PROTECTED_GOVERNANCE_GLOBS],
      forbiddenGlobs: snap.requirements.filter((r) => r.status === 'active').flatMap((r) => r.forbiddenGlobs ?? []),
      ...(policy.allowedWriteGlobs.length > 0 ? { allowedWriteGlobs: policy.allowedWriteGlobs } : {}),
      ...(policy.denyAllWrites ? { denyAllWrites: true } : {}),
    },
  );
  if (!fw.ok) deny(fw.violations.map((v) => `${v.code}(${v.path}): ${v.detail}`).join('; '));
  if (policy.scopingNewTestsOnly) {
    assertScopingFsWrite(safe.resolvedPath, normRoot, baseFiles, deps.state.runWipBaselines.get(binding.runId), locks, deny);
  }
}

function checkFsIntentPath(
  ctx: DshContext,
  target: DshFsTarget,
  actor: unknown,
  deps: FsIntentGuardDeps,
  errors: FsErrorFactory,
): void {
  if (deps.state.ablated || deps.state.sessionToRun.size === 0) return;
  const { agent, exec } = resolveActor(actor);
  const childPolicy = [agent?.id, dshAgentSessionId(agent), exec?.sessionId]
    .map((id) => (id ? deps.state.childPolicies.get(id) : undefined))
    .find((p) => p !== undefined);
  if (childPolicy === 'readonly') {
    throw errors.denied(`Read-only subagent cannot mutate filesystem path "${target.displayPath}"`);
  }
  const binding = resolveBindingForActor(deps.state, agent, exec);
  if (!binding) return;
  const store = deps.state.stores.get(binding.workspaceRoot);
  if (!store) return;

  const fsSvc = resolveAgentService<DshServiceMap['fs']>(ctx, 'fs', agent) ?? ctx.fs;
  const rawPath = fsSvc?.processPath ? fsSvc.processPath(target) : target.displayPath;
  const safe = resolveSafePath(binding.workspaceRoot, rawPath);
  const deny = (reason: string): never => {
    const tokKey = exec ? execTokenKey(exec) : undefined;
    recordFirewallBlock(undefined, deps.state, store, binding.runId, reason, tokKey);
    throw errors.denied(reason);
  };
  evaluateFsRunWrite(rawPath, safe, binding, store, deps, deny, errors);
}

export function attachFsIntentGuardBridge(ctx: DshContext, deps: FsIntentGuardDeps): () => void {
  // Real DSH FsError constructor, captured from ctx.fs without I/O; local look-alike until then or on failure.
  const errors = createFsErrorFactory(() => ctx.get?.('fs'));
  void errors.prime();
  const handler = (target: DshFsTarget, actor: unknown, next: () => unknown): unknown => {
    checkFsIntentPath(ctx, target, actor, deps, errors);
    return next();
  };
  const disposers: DshDisposable[] = [
    ctx.on('fs/write-intent', handler, { prepend: true }),
    ctx.on('fs/edit-intent', handler, { prepend: true }),
    ctx.on('fs/delete-intent', handler, { prepend: true }),
  ];
  return () => {
    for (const d of disposers.splice(0)) disposeDsh(d);
  };
}
