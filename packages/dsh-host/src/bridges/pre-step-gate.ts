/**
 * BerryCode 2.0 M5: `agent/pre-step` & `agent/inbox/inserted` gate (V2-R02 / V2-R14 / V2-R15 / P-01~P-04).
 *
 * - Runs `{ prepend: true }` BEFORE LLM calls and BEFORE `session.append('user/message')`.
 * - Intercepts human (`source.kind === 'user'`) `/berry` commands and `berry_auth_v1_*` tokens:
 *   - Pure control commands close with `{ kind: 'enter', messages: [] }` (0-Token completed closeout).
 *   - Start/resume commands pre-register via `agent/inbox/inserted` so `tools.when` sees latched tools.
 * - CONTROL_PLANE_TAMPERED: throws sanitized Error (0-Token, natively visible on Desktop/ACP/Headless).
 * - PAUSED:
 *   - Same-turn mid-turn pause (`turn === pausedAtTurn && step > pausedAtStep`): immediate 0-Token halt.
 *   - New human diagnostic turn (`turn > pausedAtTurn`): allows `MAX_PAUSED_DIAG_STEPS = 2`
 *     (step 1 read-only tools, step 2 tools blocked so model produces final diagnostic summary, step > 2 halted).
 * - Post-compaction single re-anchor: injects compact state reminder once after `compaction/end`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  consumeOutOfBandAuthToken,
  ControlPlaneTamperedError,
  execHardenedGit,
  extractAuthTokenFromText,
} from '@berrycode/engines';
import { executeBerryCommand, parseBerryCommand, type CommandHostHooks } from '../commands.js';
import {
  disposeDsh,
  dshAgentParentId,
  dshAgentSessionId,
  type DshAgent,
  type DshContext,
  type DshDisposable,
  type DshPluginConfig,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshUserMessage,
} from '../dsh-types.js';
import type { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../service.js';

export const MAX_PAUSED_DIAG_STEPS = 2;

export interface PreStepGateDeps {
  readonly state: BerrycodeRuntimeState;
  readonly service: BerrycodeServiceImpl;
  readonly config?: DshPluginConfig;
  readonly getCommandHooks?: () => CommandHostHooks | undefined;
  readonly pendingBoots?: Map<string, Promise<unknown>>;
}

function extractUserText(messages: readonly DshUserMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.source?.kind !== 'user') continue;
    for (const blk of m.content ?? []) {
      if (blk.type === 'text' && typeof blk.text === 'string') parts.push(blk.text);
    }
  }
  return parts.join('\n').trim();
}

function resolveWorkspaceRoot(ctx: DshContext, agent: DshAgent, state: BerrycodeRuntimeState, sid: string): string {
  const existing = state.sessionToRun.get(state.resolveRootSession(sid));
  if (existing) return existing.workspaceRoot;
  const wd = agent.session ? ctx.get?.('workingDirectory')?.get?.(agent.session) : undefined;
  return wd ?? agent.session?.header?.cwd ?? agent.workspaceRoot ?? agent.cwd ?? process.cwd();
}

async function computeRepoHash(ws: string): Promise<string> {
  const res = await execHardenedGit(ws, ['rev-parse', '--git-common-dir']);
  const common = res.exitCode === 0 && res.stdout.trim() ? resolve(ws, res.stdout.trim()) : resolve(ws);
  let real = common;
  try {
    real = realpathSync(common);
  } catch {
    // keep resolved
  }
  return createHash('sha256').update(real).digest('hex').slice(0, 16);
}

function buildPausedDiagReminder(runId: string, pauseReason: string): DshUserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content: [
      {
        type: 'text',
        text: `[BERRYCODE PAUSED (${pauseReason})] Run ${runId} is paused. Do not call any more tools on this step; summarize the pause reason clearly and guide the human to run /berry resume, /berry resume replan, /berry amend <note>, or /berry abort.`,
      },
    ],
    source: { kind: 'dsh-berrycode' },
  };
}

function buildReanchorMessage(service: BerrycodeServiceImpl, sid: string): DshUserMessage | null {
  const summary = service.getActiveRunSummary(sid);
  if (!summary || summary.state === 'IDLE') return null;
  const text = `[BERRYCODE POST-COMPACTION REANCHOR] run=${summary.runId} tier=T${summary.tier} state=${summary.state} rev=${summary.objectiveRevision} epoch=${summary.workspaceTreeEpoch} activeUnit=${summary.activeUnitId ?? 'none'} reqs=${summary.provenReqs}/${summary.totalReqs} staleOracles=${summary.staleOracles}.`;
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'dsh-berrycode' },
  };
}

async function handleHumanOutOfBandToken(
  token: string,
  sid: string,
  ws: string,
  agent: DshAgent,
  deps: PreStepGateDeps,
): Promise<string> {
  const repoHash = await computeRepoHash(ws);
  const binding = deps.state.sessionToRun.get(deps.state.resolveRootSession(sid));
  const consumed = consumeOutOfBandAuthToken({
    token,
    repoHash,
    ...(deps.config?.dshHome ? { dshHome: deps.config.dshHome } : {}),
    ...(binding ? { expectedRunId: binding.runId } : {}),
  });
  if (!consumed.ok) return `[BERRYCODE AUTH-TOKEN REJECTED] ${consumed.reason}`;
  const { action, note, noteId } = consumed.meta;
  const rawCmd =
    action === 'amend'
      ? `/berry amend ${note ?? ''}`.trim()
      : action === 'retire-debt'
        ? `/berry retire-debt ${noteId ?? ''}`.trim()
        : action === 'replan'
          ? '/berry resume replan'
          : `/berry ${action}`;
  const res = await executeBerryCommand(
    rawCmd,
    { sessionId: sid, workspaceRoot: ws, agent },
    {
      state: deps.state,
      service: deps.service,
      ...(deps.config ? { config: deps.config } : {}),
      ...(deps.getCommandHooks?.() ? { hooks: deps.getCommandHooks()! } : {}),
    },
  );
  return res.text;
}

function readPreStepRunState(
  deps: PreStepGateDeps,
  binding: { readonly runId: string; readonly workspaceRoot: string },
): { readonly state: string; readonly pauseReason: string | null } {
  const store = deps.state.stores.get(binding.workspaceRoot);
  const fallbackReason = deps.state.pauseReasons.get(binding.runId) ?? null;
  if (!store) return { state: 'EXECUTING', pauseReason: fallbackReason };
  try {
    const sentinel = store.assertIntegritySentinel();
    if (!sentinel.ok) return { state: 'PAUSED', pauseReason: 'CONTROL_PLANE_TAMPERED' };
    const r = store.runInShortTx((tx) => tx.getRun(binding.runId));
    if (!r || r.state === 'IDLE') return { state: 'IDLE', pauseReason: null };
    return { state: r.state, pauseReason: r.pauseReason ?? fallbackReason };
  } catch (err) {
    if (err instanceof ControlPlaneTamperedError) return { state: 'PAUSED', pauseReason: 'CONTROL_PLANE_TAMPERED' };
    throw err;
  }
}

async function handlePausedPreStep(
  payload: DshPreStepPayload,
  next: () => Promise<DshPreStepDecision>,
  binding: { readonly runId: string },
  pauseReason: string | null,
  rootSid: string,
  deps: PreStepGateDeps,
  pausedDiagStepBySession: Map<string, number>,
): Promise<DshPreStepDecision> {
  if (pauseReason === 'CONTROL_PLANE_TAMPERED') {
    throw new Error(
      `[CONTROL_PLANE_TAMPERED] Run ${binding.runId} halted (0-Token). Run \`berrycode status\` / \`berrycode rollback\` offline or send \`/berry abort\` in session.`,
    );
  }
  const lastActive = deps.state.pausedTurns.get(binding.runId);
  const sameTurnPause = Boolean(lastActive && payload.turn === lastActive.turn && payload.step > lastActive.step);
  if (sameTurnPause || payload.step > MAX_PAUSED_DIAG_STEPS) {
    pausedDiagStepBySession.delete(rootSid);
    return { kind: 'reject' };
  }
  pausedDiagStepBySession.set(rootSid, payload.step);
  const decision = await next();
  if (decision.kind !== 'enter') return decision;
  if (payload.step >= MAX_PAUSED_DIAG_STEPS) {
    return {
      ...decision,
      messages: [...decision.messages, buildPausedDiagReminder(binding.runId, pauseReason ?? 'HUMAN_PAUSE')],
    };
  }
  return decision;
}

async function tryHandleHumanControlInput(
  userText: string,
  sid: string,
  ws: string,
  agent: DshAgent,
  deps: PreStepGateDeps,
): Promise<boolean> {
  const authToken = userText ? extractAuthTokenFromText(userText) : null;
  if (authToken) {
    await handleHumanOutOfBandToken(authToken, sid, ws, agent, deps);
    return true;
  }
  if (!userText || !/^\/(?:berry|ultracode)(?:\s|$)/i.test(userText)) return false;
  const parsed = parseBerryCommand(userText);
  if (parsed.kind === 'start' || parsed.kind === 'resume') return false;
  await executeBerryCommand(
    userText,
    { sessionId: sid, workspaceRoot: ws, agent },
    {
      state: deps.state,
      service: deps.service,
      ...(deps.config ? { config: deps.config } : {}),
      ...(deps.getCommandHooks?.() ? { hooks: deps.getCommandHooks()! } : {}),
    },
  );
  return true;
}

export function attachPreStepGateBridge(ctx: DshContext, deps: PreStepGateDeps): () => void {
  const disposers: DshDisposable[] = [];
  if (deps.config?.enablePreStepGate === false) return () => {};

  const pausedDiagStepBySession = new Map<string, number>();

  disposers.push(
    ctx.on(
      'tools/pre-execute',
      (exec, next) => {
        if (deps.state.ablated) return next?.();
        const sid = exec.sessionId ?? dshAgentSessionId(exec.agent);
        if (!sid) return next?.();
        const diagStep = pausedDiagStepBySession.get(deps.state.resolveRootSession(sid));
        if (diagStep !== undefined && diagStep >= MAX_PAUSED_DIAG_STEPS) {
          return {
            kind: 'deny' as const,
            reason: 'PAUSED diagnostic turn allows tools on step 1 only; summarize findings and guide the human to /berry resume or /berry abort.',
            info: { name: 'BerrycodePausedDiagLimit', code: 'GUARD_BLOCKED' },
          };
        }
        return next?.();
      },
      { prepend: true },
    ),
  );

  disposers.push(
    ctx.on('agent/inbox/inserted', (raw) => {
      if (deps.state.ablated || !raw || typeof raw !== 'object') return;
      const { agent, message: msg } = raw as { agent?: DshAgent; message?: DshUserMessage };
      const sid = dshAgentSessionId(agent);
      if (!agent || !msg || msg.source?.kind !== 'user' || !sid) return;
      const text = extractUserText([msg]);
      if (!/^\/(?:berry|ultracode)(?:\s|$)/i.test(text)) return;
      const parsed = parseBerryCommand(text);
      if (parsed.kind !== 'start' && parsed.kind !== 'resume') return;
      if (parsed.kind === 'start' && deps.state.sessionToRun.has(deps.state.resolveRootSession(sid))) return;
      const ws = resolveWorkspaceRoot(ctx, agent, deps.state, sid);
      const boot = executeBerryCommand(
        text,
        { sessionId: sid, workspaceRoot: ws, agent },
        {
          state: deps.state,
          service: deps.service,
          ...(deps.config ? { config: deps.config } : {}),
          ...(deps.getCommandHooks?.() ? { hooks: deps.getCommandHooks()! } : {}),
        },
      ).finally(() => {
        deps.pendingBoots?.delete(sid);
      });
      deps.pendingBoots?.set(sid, boot);
    }),
  );

  disposers.push(
    ctx.on(
      'agent/pre-step',
      async (payload: DshPreStepPayload, next: () => Promise<DshPreStepDecision>): Promise<DshPreStepDecision> => {
        if (deps.state.ablated) return next();
        const agent = payload.agent;
        if (dshAgentParentId(agent) || agent.session?.header?.origin === 'subagent') return next();
        const sid = dshAgentSessionId(agent) ?? agent.id;
        const rootSid = deps.state.resolveRootSession(sid);
        const pending = deps.pendingBoots?.get(sid);
        if (pending) await pending.catch(() => undefined);

        const userText = extractUserText(payload.messages);
        const ws = resolveWorkspaceRoot(ctx, agent, deps.state, sid);
        if (await tryHandleHumanControlInput(userText, sid, ws, agent, deps)) {
          return { kind: 'enter', messages: [] };
        }

        const binding = deps.state.sessionToRun.get(rootSid);
        if (!binding || binding.tier < 2) {
          pausedDiagStepBySession.delete(rootSid);
          return next();
        }
        const { state: runState, pauseReason } = readPreStepRunState(deps, binding);
        if (runState === 'IDLE') {
          pausedDiagStepBySession.delete(rootSid);
          return next();
        }
        if (runState === 'PAUSED') {
          return handlePausedPreStep(payload, next, binding, pauseReason, rootSid, deps, pausedDiagStepBySession);
        }

        pausedDiagStepBySession.delete(rootSid);
        deps.state.pausedTurns.set(binding.runId, { turn: payload.turn, step: payload.step });
        const decision = await next();
        if (decision.kind !== 'enter') return decision;
        if (deps.state.compactionReanchorRuns.delete(binding.runId)) {
          const anchor = buildReanchorMessage(deps.service, sid);
          if (anchor) return { ...decision, messages: [...decision.messages, anchor] };
        }
        return decision;
      },
      { prepend: true },
    ),
  );

  return () => {
    pausedDiagStepBySession.clear();
    for (const d of disposers.splice(0)) disposeDsh(d);
  };
}
