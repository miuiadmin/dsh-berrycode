/** Layer 2 单动词命令面（/berry 与 /ultracode）及 Cordis commands 服务注册。契约依据：docs/ARCHITECTURE.md §7.2 与 .agents/plans/dsh-host/design.md。 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeRequirementCoverage, transitionRun, type BerryErrorCode, type PauseReason, type RunEvent, type RunRecord, type RunSnapshot, type RunState, type TransitionResult } from '@berrycode/core';
import { canonWs, ControlPlaneTamperedError, execHardenedGit, GitWorkspaceEngine, listDirtyPaths, resolveExternalDbPath, runBerrySelftest, RunLockedError, SqliteStateStore } from '@berrycode/engines';
import { disposeDsh, type DshAgent, type DshCommandsService, type DshContext, type DshPluginConfig } from './dsh-types.js';
import type { BerrycodeRuntimeState, BerrycodeServiceImpl } from './service.js';

export interface CommandHostHooks {
  readonly onAssess?: (args: { readonly runId: string; readonly workspaceRoot: string; readonly sessionId: string; readonly agent?: DshAgent }) => Promise<string>;
  readonly onExport?: (args: { readonly runId: string; readonly workspaceRoot: string; readonly format: 'md' | 'json' | 'curia' }) => Promise<string>;
  readonly onReview?: (args: { readonly runId: string | null; readonly workspaceRoot: string; readonly sessionId: string; readonly agent?: DshAgent }) => Promise<string>;
  readonly onResume?: (args: { readonly runId: string; readonly workspaceRoot: string; readonly sessionId: string; readonly mode: 'exec' | 'replan'; readonly agent?: DshAgent }) => Promise<string | void> | string | void;
  readonly onStartUltracode?: (args: { readonly runId: string; readonly objective: string; readonly sessionId: string; readonly agent?: DshAgent }) => Promise<void> | void;
  readonly onCancel?: (args: { readonly runId: string; readonly sessionId: string; readonly agent?: DshAgent }) => Promise<void> | void;
  readonly onAbort?: (args: { readonly runId: string; readonly sessionId: string; readonly agent?: DshAgent }) => Promise<void> | void;
  readonly runSelftest?: typeof runBerrySelftest;
}
export interface CommandExecContext { readonly sessionId: string; readonly workspaceRoot: string; readonly pid?: number; readonly agent?: DshAgent; }
export interface CommandDeps { readonly state: BerrycodeRuntimeState; readonly service: BerrycodeServiceImpl; readonly config?: DshPluginConfig; readonly hooks?: CommandHostHooks; }
export interface CommandResult { readonly ok: boolean; readonly text: string; readonly code?: BerryErrorCode; }
export type ParsedBerryCommand =
  | { readonly kind: 'start'; readonly tier: 2 | 3; readonly objective: string; readonly budgetUsd: number | null; readonly hours: number | null }
  | { readonly kind: 'amend'; readonly note: string } | { readonly kind: 'retire_debt'; readonly noteId: string } | { readonly kind: 'resume'; readonly mode: 'exec' | 'replan' }
  | { readonly kind: 'rollback'; readonly ref: string | null } | { readonly kind: 'export'; readonly format: 'md' | 'json' | 'curia' }
  | { readonly kind: 'ablate'; readonly mode: 'on' | 'off' | 'toggle' } | { readonly kind: 'invalid'; readonly detail: string }
  | { readonly kind: 'status' | 'pause' | 'cancel' | 'abort' | 'selftest' | 'assess' | 'review' | 'help' };

const DEFAULT_LEASE_MS = 30 * 60 * 1000;
const USAGE_HELP = 'Usage: /berry <objective> | /berry ultracode <objective> [--budget <usd>] [--hours <n>] | /berry <status|amend|retire-debt <noteId>|pause|resume [replan]|cancel|abort|rollback [ref]|assess|review|export [--curia|--json]|selftest|ablate [on|off]>';
const fail = (code: BerryErrorCode, text: string): CommandResult => ({ ok: false, code, text });
const pauseEventFor = (st: RunState, reason: PauseReason): RunEvent =>
  st === 'SCOPING' ? { type: 'pause_scoping', reason } : st === 'VERIFYING' ? { type: 'breaker_or_redline', reason } : { type: 'pause_or_stop', reason };

function parseUltracodeArgs(raw: string): ParsedBerryCommand {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let budgetUsd: number | null = null;
  let hours: number | null = null;
  const rest: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--budget' || tok.startsWith('--budget=') || tok === '--hours' || tok.startsWith('--hours=')) {
      const isBudget = tok.startsWith('--budget');
      const flag = isBudget ? '--budget' : '--hours';
      const val = tok === flag ? tokens[++i] : tok.slice(flag.length + 1);
      const n = Number(val);
      if (!val || !Number.isFinite(n) || n <= 0) return { kind: 'invalid', detail: `Invalid ${flag} value; expected positive number` };
      if (isBudget) budgetUsd = n; else hours = n;
    } else rest.push(tok);
  }
  return { kind: 'start', tier: 3, objective: rest.join(' ').trim(), budgetUsd, hours };
}

export function parseBerryCommand(input: string): ParsedBerryCommand {
  const trimmed = input.trim();
  if (!trimmed) return { kind: 'help' };
  const ultra = /^\/ultracode(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (ultra) return parseUltracodeArgs(ultra[1] ?? '');
  const berry = /^\/berry(?:\s+([\s\S]*))?$/i.exec(trimmed);
  const body = (berry ? (berry[1] ?? '') : trimmed).trim();
  if (!body) return { kind: 'help' };
  const sp = body.search(/\s/);
  const head = (sp === -1 ? body : body.slice(0, sp)).toLowerCase();
  const tail = sp === -1 ? '' : body.slice(sp + 1).trim();
  switch (head) {
    case 'ultracode': case 'marathon': return parseUltracodeArgs(tail);
    case 'amend': return { kind: 'amend', note: tail };
    case 'retire-debt': return { kind: 'retire_debt', noteId: tail.split(/\s+/)[0] ?? '' };
    case 'status': case 'pause': case 'cancel': case 'abort': case 'selftest': case 'assess': case 'review': case 'help': return { kind: head };
    case 'resume': return { kind: 'resume', mode: tail.toLowerCase().split(/\s+/)[0] === 'replan' ? 'replan' : 'exec' };
    case 'rollback': return { kind: 'rollback', ref: tail || null };
    case 'export': return { kind: 'export', format: tail.includes('--curia') ? 'curia' : tail.includes('--json') ? 'json' : 'md' };
    case 'ablate': {
      const arg = tail.toLowerCase();
      return !arg ? { kind: 'ablate', mode: 'toggle' } : arg === 'on' || arg === 'off' ? { kind: 'ablate', mode: arg } : { kind: 'invalid', detail: 'Usage: /berry ablate [on|off]' };
    }
    default: return { kind: 'start', tier: 2, objective: body, budgetUsd: null, hours: null };
  }
}

async function getStore(ws: string, state: BerrycodeRuntimeState, config: DshPluginConfig | undefined, createIfMissing: boolean): Promise<SqliteStateStore | null> {
  const existing = state.stores.get(ws);
  if (existing) return existing;
  const gitRes = await execHardenedGit(ws, ['rev-parse', '--git-common-dir']);
  const gitCommonDir = gitRes.exitCode === 0 && gitRes.stdout.trim() ? resolve(ws, gitRes.stdout.trim()) : resolve(ws);
  const { dbPath } = resolveExternalDbPath(gitCommonDir, config?.dshHome);
  for (const s of state.stores.values()) if (s.dbPath === dbPath) { if (s.assertIntegritySentinel().ok) s.addWorkspaceScope(ws); state.stores.set(ws, s); return s; }
  if (!createIfMissing && !existsSync(dbPath)) return null;
  const store = SqliteStateStore.open({ gitCommonDir, workspaceRoot: ws, ...(config?.dshHome ? { dshHome: config.dshHome } : {}) });
  state.stores.set(ws, store);
  return store;
}

function applyFsmTransition(store: SqliteStateStore, runId: string, ev: RunEvent, cleanWorkspace = true, meta: Record<string, unknown> = {}): TransitionResult {
  return store.runInShortTx((tx) => {
    const run = tx.getRun(runId);
    if (!run) return { ok: false, code: 'INVALID_TRANSITION', reason: `Run ${runId} not found` };
    const snap: RunSnapshot = {
      runId: run.runId, tier: run.tier, state: run.state, outcome: run.outcome, workspaceTreeEpoch: run.workspaceTreeEpoch,
      objectiveRevision: run.objectiveRevision, ultracodeClarified: run.ultracodeClarified, humanAmendAuthorized: false,
      activeUnitId: run.activeUnitId, activeUnitHasDiff: false, cleanWorkspace, backgroundWriters: 0,
      pendingFirewallRollbacks: 0, pendingAmendments: 0, unitsDoneSinceAssess: run.unitsDoneSinceAssess,
      remediationRounds: run.remediationRounds, maxRemediationRounds: 3, lastAssessEpoch: run.lastAssessEpoch, lastAssessVerdict: run.lastAssessVerdict,
      budget: { maxUsd: run.maxBudgetUsd, spentUsd: run.spentUsd, maxTokens: null, spentTokens: run.spentTokens, maxHours: run.maxHours, elapsedHours: Math.max(0, (Date.now() - run.startedAt) / 3_600_000) },
      requirements: tx.listRequirements(runId), units: tx.listUnits(runId), oracles: tx.listOracles(runId),
      invariantEvidence: { controlPlaneOk: true, antiSlopOk: true, architectureOk: true, ledgerOk: true, attestationOk: run.tier < 3 },
    };
    const res = transitionRun(snap, ev);
    if (res.ok) {
      tx.updateRunState(runId, res.to, res.outcome);
      tx.appendEvent(runId, 'transition', JSON.stringify({ event: res.event, from: res.from, to: res.to, ...(res.outcome ? { outcome: res.outcome } : {}), ...meta }));
    }
    return res;
  });
}

const isPidDead = (p: number): boolean => { if (!Number.isSafeInteger(p) || p <= 0) return true; try { process.kill(p, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'EPERM'; } };
const isFreshOracle = (o: { proofStatus: string; provenEpoch: number | null; dirtyEpoch: number }): boolean => o.proofStatus === 'proven' && o.provenEpoch !== null && o.provenEpoch >= o.dirtyEpoch;
function computeColdCoverage(store: SqliteStateStore, runId: string) {
  const snap = store.runInShortTx((tx) => ({ requirements: tx.listRequirements(runId), units: tx.listUnits(runId), oracles: tx.listOracles(runId) }));
  const covs = computeRequirementCoverage(snap), done = snap.units.filter((u) => u.status === 'done'), live = snap.oracles.filter((o) => o.proofStatus !== 'retired');
  const provenReqs = covs.filter((c) => { const b = live.filter((o) => o.reqIds.includes(c.reqId)); return c.satisfied && done.some((u) => u.reqIds.includes(c.reqId)) && b.every(isFreshOracle) && (c.pureDocOrConfig || b.some((o) => (o.kind === 'unit' || o.kind === 'integration') && isFreshOracle(o))); }).length;
  return { provenReqs, totalReqs: covs.length, staleOracles: live.filter((o) => o.proofStatus === 'stale_by_ripple' || (o.proofStatus === 'proven' && !isFreshOracle(o))).length };
}
function readLatestRun(store: SqliteStateStore, ws: string): RunRecord | null {
  if (!store.dbPath || store.dbPath === ':memory:') return null;
  let ro: DatabaseSync | undefined; const c = canonWs(ws);
  try { ro = new DatabaseSync(store.dbPath, { readOnly: true }); const rows = ro.prepare('SELECT run_id, workspace_root FROM runs ORDER BY updated_at DESC').all() as { run_id?: string; workspace_root?: string }[]; const hit = rows.find((r) => r.workspace_root !== undefined && canonWs(String(r.workspace_root)) === c) ?? rows[0]; return hit?.run_id ? store.runInShortTx((tx) => tx.getRun(hit.run_id!)) : null; } catch { return null; } finally { ro?.close(); }
}
function mapStoreErr(err: unknown): CommandResult {
  const code = (err as { code?: unknown } | null)?.code, msg = err instanceof Error ? err.message : String(err);
  if (err instanceof RunLockedError || code === 'RUN_LOCKED_BY_OTHER_SESSION') return fail('RUN_LOCKED_BY_OTHER_SESSION', msg);
  if (err instanceof ControlPlaneTamperedError || code === 'CONTROL_PLANE_TAMPERED') return fail('CONTROL_PLANE_TAMPERED', msg);
  return fail('INVALID_TRANSITION', msg);
}

export async function executeBerryCommand(rawInput: string, ctx: CommandExecContext, deps: CommandDeps): Promise<CommandResult> {
  const parsed = parseBerryCommand(rawInput);
  if (parsed.kind === 'help') return { ok: true, text: USAGE_HELP };
  if (parsed.kind === 'invalid') return fail('GUARD_BLOCKED', parsed.detail);

  const rootSessionId = deps.state.resolveRootSession(ctx.sessionId), pid = ctx.pid ?? process.pid;
  const binding = deps.state.sessionToRun.get(rootSessionId), ws = binding?.workspaceRoot ?? ctx.workspaceRoot, agentOpt = ctx.agent ? { agent: ctx.agent } : {};

  if (parsed.kind === 'ablate') {
    deps.state.ablated = parsed.mode === 'on' ? true : parsed.mode === 'off' ? false : !deps.state.ablated;
    return { ok: true, text: `BerryCode ablation mode: ${deps.state.ablated ? 'on' : 'off'}.` };
  }
  if (parsed.kind === 'selftest') {
    const r = await (deps.hooks?.runSelftest ?? runBerrySelftest)();
    const fails = r.legs.filter((l) => !l.ok).map((l) => `  #${l.leg} ${l.name}: ${l.detail}`);
    const head = `BerryCode selftest: ${r.ok ? 'PASS' : 'FAIL'} (${r.passed}/${r.total}) in ${r.durationMs}ms`;
    return { ok: r.ok, text: fails.length ? `${head}\n${fails.join('\n')}` : head };
  }
  if (parsed.kind === 'rollback') {
    const rev = parsed.ref ? (parsed.ref.startsWith('-') ? null : await execHardenedGit(ctx.workspaceRoot, ['rev-parse', '--verify', `${parsed.ref}^{commit}`])) : undefined;
    if (parsed.ref && (!rev || rev.exitCode !== 0 || !rev.stdout.trim())) return fail('GUARD_BLOCKED', `Invalid rollback ref: ${parsed.ref}`);
    const targetSha = rev?.stdout.trim() || null;
    const plan = await new GitWorkspaceEngine(deps.config?.dshHome ? { dshHome: deps.config.dshHome } : {}).snapshotCrashAndRecover(ctx.workspaceRoot, binding?.runId ?? 'manual');
    if (targetSha && (await execHardenedGit(ctx.workspaceRoot, ['checkout', targetSha, '--', '.'])).exitCode !== 0) return fail('INFRA_UNHEALTHY', `Rollback checkout failed for ${parsed.ref}`);
    return { ok: true, text: `Rollback snapshot preserved without moving HEAD: crashRef=${plan.crashRef ?? 'none'} wipFiles=${plan.preservedWipPaths.length}${targetSha ? ` targetRef=${parsed.ref} restoredSha=${targetSha.slice(0, 12)}` : ''}` };
  }
  if (parsed.kind === 'review') {
    return { ok: true, text: deps.hooks?.onReview ? await deps.hooks.onReview({ runId: binding?.runId ?? null, workspaceRoot: ctx.workspaceRoot, sessionId: rootSessionId, ...agentOpt }) : `Review ready for ${binding?.runId ?? ctx.workspaceRoot}; attach review hook or run diff-guard/native-analyzers.` };
  }
  if (parsed.kind === 'start') {
    if (!parsed.objective) return fail('GUARD_BLOCKED', 'Objective is required to start a BerryCode run.');
    if (binding && deps.service.getActiveRunSummary(rootSessionId)) return fail('INVALID_TRANSITION', `Session already bound to active run ${binding.runId}.`);
    if (binding) deps.state.clearSessionRun(rootSessionId);
    const store = await getStore(ctx.workspaceRoot, deps.state, deps.config, true);
    if (!store) return fail('INFRA_UNHEALTHY', 'Unable to open BerryCode state store.');
    const sentinel = store.assertIntegritySentinel();
    if (!sentinel.ok) return fail('CONTROL_PLANE_TAMPERED', sentinel.detail);
    const head = await execHardenedGit(ctx.workspaceRoot, ['rev-parse', '--verify', 'HEAD']);
    const baseCommitSha = head.exitCode === 0 && head.stdout.trim() ? head.stdout.trim() : '0'.repeat(40);
    let run: RunRecord;
    try {
      run = store.createRun({ runId: `run-${randomUUID().slice(0, 8)}`, workspaceRoot: ctx.workspaceRoot, ownerSessionId: rootSessionId, ownerPid: pid, leaseMs: DEFAULT_LEASE_MS, tier: parsed.tier, state: 'SCOPING', originalObjective: parsed.objective, baseCommitSha, maxBudgetUsd: parsed.budgetUsd, maxHours: parsed.hours });
      store.runInShortTx((tx) => { tx.appendEvent(run.runId, 'transition', JSON.stringify({ event: 'start_run', from: 'IDLE', to: 'SCOPING', tier: parsed.tier })); });
    } catch (err) { return mapStoreErr(err); }
    const latched = deps.state.latchSessionRun(rootSessionId, run.runId, ctx.workspaceRoot, parsed.tier);
    if (parsed.tier === 3) await deps.hooks?.onStartUltracode?.({ runId: run.runId, objective: parsed.objective, sessionId: rootSessionId, ...agentOpt });
    const limits = [parsed.budgetUsd !== null ? `budget=$${parsed.budgetUsd}` : '', parsed.hours !== null ? `hours=${parsed.hours}h` : ''].filter(Boolean).join(' ');
    return { ok: true, text: `Started T${parsed.tier} run ${run.runId} (SCOPING) tools=[${latched.latchedTools.join(', ')}]${limits ? ` ${limits}` : ''}: ${parsed.objective}` };
  }

  const store = await getStore(ws, deps.state, deps.config, false);
  if (parsed.kind === 'status') {
    if (!store) return { ok: true, text: `BerryCode status: IDLE (no active run) | ablated=${deps.state.ablated ? 'on' : 'off'}` };
    const sentinel = store.assertIntegritySentinel();
    const summary = binding ? deps.service.getActiveRunSummary(rootSessionId) : null;
    const run = sentinel.ok ? store.getActiveRun(ws) : null;
    const activeDebts = sentinel.ok ? store.listLedgerNotes(ws, 'debt').filter((n) => n.status !== 'retired').length : 0;
    if (!summary && !run) return { ok: true, text: `BerryCode status: IDLE (no active run) | debt=${activeDebts} | sentinel=${sentinel.ok ? 'OK' : 'TAMPERED'} | ablated=${deps.state.ablated ? 'on' : 'off'}` };
    const id = summary?.runId ?? run!.runId;
    const cov = summary ?? (sentinel.ok ? computeColdCoverage(store, id) : { provenReqs: 0, totalReqs: 0, staleOracles: 0 });
    const pause = summary?.pauseReason ?? (sentinel.ok ? deps.state.pauseReasons.get(id) ?? null : 'CONTROL_PLANE_TAMPERED');
    const budget = run ? `tokens=${run.spentTokens} usd=${run.spentUsd}${run.maxBudgetUsd !== null ? `/${run.maxBudgetUsd}` : ''}${run.maxHours !== null ? ` hours=${run.maxHours}` : ''}` : 'tokens=0';
    return { ok: true, text: `BerryCode status: run=${id} state=${summary?.state ?? (sentinel.ok ? run!.state : 'PAUSED')} tier=T${summary?.tier ?? run!.tier} rev=${summary?.objectiveRevision ?? run!.objectiveRevision} epoch=${summary?.workspaceTreeEpoch ?? run!.workspaceTreeEpoch} reqs=${cov.provenReqs}/${cov.totalReqs} staleOracles=${cov.staleOracles} debt=${activeDebts} sentinel=${sentinel.ok ? 'OK' : `TAMPERED(${sentinel.detail})`} ${budget} pauseReason=${pause ?? 'none'} ablated=${deps.state.ablated ? 'on' : 'off'}` };
  }

  if (!store) return fail('INVALID_TRANSITION', `No active run for /berry ${parsed.kind}.`);
  const sentinel = store.assertIntegritySentinel();
  if (!sentinel.ok) return fail('CONTROL_PLANE_TAMPERED', sentinel.detail);
  const run = binding ? store.runInShortTx((tx) => tx.getRun(binding.runId)) : store.getActiveRun(ws);
  if (parsed.kind === 'export') {
    const target = run ?? readLatestRun(store, ws);
    if (!target) return fail('INVALID_TRANSITION', 'No run found for /berry export.');
    if (deps.hooks?.onExport) return { ok: true, text: await deps.hooks.onExport({ runId: target.runId, workspaceRoot: ws, format: parsed.format }) };
    const snap = store.runInShortTx((tx) => ({ run: tx.getRun(target.runId), requirements: tx.listRequirements(target.runId), units: tx.listUnits(target.runId), oracles: tx.listOracles(target.runId) }));
    return { ok: true, text: parsed.format === 'json' ? JSON.stringify(snap, null, 2) : `# BerryCode Run ${target.runId} (${parsed.format})\n- State: ${target.state}${target.outcome ? `/${target.outcome}` : ''} (T${target.tier}, rev=${target.objectiveRevision}, epoch=${target.workspaceTreeEpoch})\n- Objective: ${target.currentObjective}\n- Counts: reqs=${snap.requirements.length}, units=${snap.units.length}, oracles=${snap.oracles.length}` };
  }
  if (!run || run.state === 'IDLE') return fail('INVALID_TRANSITION', `No active run for /berry ${parsed.kind}.`);

  if (parsed.kind === 'resume') {
    const crashed = run.state !== 'PAUSED' && (run.ownerSessionId !== rootSessionId || run.leaseExpiresAt <= Date.now() || isPidDead(run.ownerPid));
    let taken: RunRecord;
    try { taken = store.takeoverRunLease(run.runId, rootSessionId, pid, DEFAULT_LEASE_MS); } catch (err) { return mapStoreErr(err); }
    if (crashed) { const s = applyFsmTransition(store, taken.runId, pauseEventFor(taken.state, 'HUMAN_PAUSE'), true, { reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE', recovery: 'RECOVERY' }); if (!s.ok) return fail(s.code, s.reason); }
    const tr = applyFsmTransition(store, taken.runId, { type: parsed.mode === 'replan' ? 'resume_replan' : 'resume_exec' });
    if (!tr.ok) return fail(tr.code, tr.reason);
    for (const [sid, b] of deps.state.sessionToRun) if (b.runId === taken.runId && sid !== rootSessionId) deps.state.sessionToRun.delete(sid);
    store.addWorkspaceScope(taken.workspaceRoot); deps.state.stores.set(taken.workspaceRoot, store); deps.state.latchSessionRun(rootSessionId, taken.runId, taken.workspaceRoot, taken.tier);
    deps.state.pauseReasons.delete(taken.runId); deps.state.turnStopInterventions.delete(taken.runId);
    const extra = await deps.hooks?.onResume?.({ runId: taken.runId, workspaceRoot: taken.workspaceRoot, sessionId: rootSessionId, mode: parsed.mode, ...agentOpt });
    const base = `Resumed run ${taken.runId} (${crashed ? `${run.state} -> PAUSED -> ${tr.to}` : `PAUSED -> ${tr.to}`}).`;
    return { ok: true, text: typeof extra === 'string' && extra ? `${base}\n${extra}` : base };
  }
  if (parsed.kind === 'amend') {
    if (!parsed.note) return fail('GUARD_BLOCKED', 'Usage: /berry amend <new requirement>');
    const tok = deps.state.issueHumanAmendToken(run.runId, parsed.note);
    store.runInShortTx((tx) => { tx.appendEvent(run.runId, 'amendment', JSON.stringify({ phase: 'human_authorized', note: parsed.note, issuedAt: tok.issuedAt })); });
    return { ok: true, text: `Human amend token issued for ${run.runId} ("${parsed.note}"). berry_plan(action='amend') is now authorized once.` };
  }
  if (parsed.kind === 'retire_debt') {
    if (!parsed.noteId) return fail('GUARD_BLOCKED', 'Usage: /berry retire-debt <noteId>');
    if (!store.listLedgerNotes(ws, 'debt').some((n) => n.noteId === parsed.noteId)) return fail('GUARD_BLOCKED', `Debt note ${parsed.noteId} not found`);
    deps.state.issueHumanDebtRetireToken(run.runId, parsed.noteId);
    store.runInShortTx((tx) => { tx.appendEvent(run.runId, 'checkpoint', JSON.stringify({ action: 'retire_debt_authorized', noteId: parsed.noteId })); });
    return { ok: true, text: `Human debt-retire token issued for ${parsed.noteId}. berry_recall(action='retire_debt') is now authorized once.` };
  }
  if (parsed.kind === 'pause' || parsed.kind === 'cancel' || parsed.kind === 'abort') {
    let clean = true;
    if (parsed.kind === 'cancel') { try { clean = (await listDirtyPaths(ws)).every((d) => d.status === '!'); } catch { clean = true; } }
    const ev: RunEvent = parsed.kind === 'pause' ? pauseEventFor(run.state, 'HUMAN_PAUSE') : { type: parsed.kind };
    const tr = applyFsmTransition(store, run.runId, ev, clean, parsed.kind === 'pause' ? { reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE' } : {});
    if (!tr.ok) return fail(tr.code, tr.reason);
    if (parsed.kind === 'pause') deps.state.pauseReasons.set(run.runId, 'HUMAN_PAUSE'); else { deps.state.clearSessionRun(rootSessionId); for (const [sid, b] of [...deps.state.sessionToRun]) if (b.runId === run.runId) deps.state.clearSessionRun(sid); }
    if (parsed.kind === 'cancel') await deps.hooks?.onCancel?.({ runId: run.runId, sessionId: rootSessionId, ...agentOpt });
    if (parsed.kind === 'abort') await deps.hooks?.onAbort?.({ runId: run.runId, sessionId: rootSessionId, ...agentOpt });
    return { ok: true, text: `Transitioned run ${run.runId}: ${tr.from} -> ${tr.to}${tr.outcome ? ` (${tr.outcome})` : ''}.` };
  }
  if (parsed.kind === 'assess') {
    return { ok: true, text: deps.hooks?.onAssess ? await deps.hooks.onAssess({ runId: run.runId, workspaceRoot: ws, sessionId: rootSessionId, ...agentOpt }) : `Run ${run.runId} (${run.state}, T${run.tier}) is ready for A5 foreground assessment.` };
  }
  return fail('INVALID_TRANSITION', USAGE_HELP);
}

type CommandExecArg = Parameters<Parameters<DshCommandsService['register']>[0]['execute']>[0];
export function registerBerryCommands(ctx: DshContext, service: BerrycodeServiceImpl, state: BerrycodeRuntimeState, config?: DshPluginConfig, hooks?: CommandHostHooks): () => void {
  const disposers: (() => void)[] = [];
  if (typeof ctx.inject === 'function') {
    const uninject = ctx.inject(['commands'], (cmdCtx) => {
      const commands = cmdCtx.get?.('commands') ?? cmdCtx.commands;
      if (!commands?.register) return;
      const runWith = (prefix: string) => async (execCtx: CommandExecArg, args: string): Promise<string> => {
        const sessionId = execCtx.sessionId ?? execCtx.agent?.sessionId ?? 'default';
        const workspaceRoot = execCtx.workspaceRoot ?? execCtx.agent?.workspaceRoot ?? execCtx.agent?.cwd ?? process.cwd();
        const raw = (args || execCtx.args || '').trim();
        const res = await executeBerryCommand(raw.startsWith('/') ? raw : raw ? `${prefix} ${raw}` : prefix, { sessionId, workspaceRoot, ...(execCtx.agent ? { agent: execCtx.agent } : {}) }, { state, service, ...(config ? { config } : {}), ...(hooks ? { hooks } : {}) });
        if (execCtx.reply) await execCtx.reply(res.text);
        return res.text;
      };
      const handlerFor = (prefix: string) => async (inv: Record<string, unknown>) => {
        const session = inv.session as { id?: string; cwd?: string; header?: { cwd?: string } } | undefined;
        const agent = (typeof inv.agent === 'object' && inv.agent !== null ? inv.agent : undefined) as DshAgent | undefined;
        const sessionId = (typeof inv.sessionId === 'string' ? inv.sessionId : session?.id ?? agent?.sessionId ?? agent?.session?.id) ?? 'default';
        const liveSess = agent?.session ?? session;
        const wdCwd = liveSess ? cmdCtx.get?.('workingDirectory')?.get?.(liveSess) : undefined;
        const workspaceRoot = (typeof inv.cwd === 'string' ? inv.cwd : wdCwd ?? session?.cwd ?? session?.header?.cwd ?? agent?.workspaceRoot ?? agent?.cwd ?? agent?.session?.cwd ?? agent?.session?.header?.cwd) ?? process.cwd();
        const raw = (typeof inv.rawInput === 'string' ? inv.rawInput : typeof inv.input === 'string' ? inv.input : typeof inv.args === 'string' ? inv.args : '').trim();
        const fullCmd = raw.startsWith('/') ? raw : raw ? `${prefix} ${raw}` : prefix;
        const res = await executeBerryCommand(fullCmd, { sessionId, workspaceRoot, ...(agent ? { agent } : {}) }, { state, service, ...(config ? { config } : {}), ...(hooks ? { hooks } : {}) });
        if (res.ok && agent?.session && typeof agent.followup === 'function' && parseBerryCommand(fullCmd).kind === 'start') {
          await agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: `${res.text}\nBegin immediately: use berry_plan(lock_plan) then berry_step(claim_unit / submit_unit / close).` }], source: { kind: 'user' } });
        }
        return { kind: res.ok ? 'success' : 'error', text: res.text || (res.ok ? 'OK' : 'BerryCode command failed'), ok: res.ok };
      };
      for (const def of [
        { definitionId: 'dsh-berrycode:berry', name: 'berry', description: 'BerryCode Deep-Track & UltraCode commands', usage: USAGE_HELP, input: { hint: '[<objective>|ultracode|status|amend|assess|pause|resume|export|selftest]', attachments: false }, handler: handlerFor('/berry'), execute: runWith('/berry') },
        { definitionId: 'dsh-berrycode:ultracode', name: 'ultracode', description: 'Start BerryCode T3 UltraCode autonomous run', usage: '/ultracode <objective> [--budget <usd>] [--hours <n>]', input: { hint: '<objective> [--budget <usd>] [--hours <n>]', attachments: false }, handler: handlerFor('/ultracode'), execute: runWith('/ultracode') },
      ]) { const d = commands.register(def); if (d) disposers.push(() => disposeDsh(d)); }
    });
    if (uninject) disposers.push(() => disposeDsh(uninject));
  }
  let disposed = false;
  return () => { if (!disposed) { disposed = true; while (disposers.length > 0) disposers.pop()?.(); } };
}
