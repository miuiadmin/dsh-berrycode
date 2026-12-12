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
  containsAuthToken,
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
  type DshServiceMap,
  type DshUserMessage,
} from '../dsh-types.js';
import { resolveAgentService } from '../capabilities.js';
import { recordRootAgentBinding } from './firewall-helpers.js';
import type { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../service.js';

/**
 * PAUSED diagnostic budget under DSH 0.2.x 1-based step numbering (see `isFirstPreStep`):
 * step 1 runs with read-only tools, step 2 runs with every tool denied so the model writes its summary,
 * and any step > 2 is rejected. That is exactly two model steps.
 */
export const MAX_PAUSED_DIAG_STEPS = 2;

interface ParsedClarificationReply {
  readonly roundId: string;
  readonly selections: readonly { readonly questionId: string; readonly optionId: string }[];
}

export interface TextClarificationReply extends ParsedClarificationReply {
  readonly sessionId: string;
}

export interface PreStepGateDeps {
  readonly state: BerrycodeRuntimeState;
  readonly service: BerrycodeServiceImpl;
  readonly config?: DshPluginConfig;
  readonly getCommandHooks?: () => CommandHostHooks | undefined;
  readonly pendingBoots?: Map<string, Promise<unknown>>;
  /** Verify and persist against the live round; return a host-authored summary, or null to reject. */
  readonly onClarificationReply?: (reply: TextClarificationReply) => string | null | Promise<string | null>;
  /** Delivers control-command results to the human without adding them to the model context. */
  readonly notifyHuman?: (ctx: DshContext, agent: DshAgent, sid: string, text: string) => Promise<void> | void;
}

const REPLY_ID = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const REPLY_SYNTAX = new RegExp('^berry reply ' + REPLY_ID + '(?: ' + REPLY_ID + '=' + REPLY_ID + ')+(?![\\s\\S])');

/** Parse exactly one complete command. No trimming, quoting, multiline replies, or inferred IDs. */
export function parseBerryClarificationReply(text: string): ParsedClarificationReply | null {
  if (!REPLY_SYNTAX.test(text)) return null;
  const [, , roundId, ...assignments] = text.split(' ');
  if (!roundId) return null;
  const selections: { questionId: string; optionId: string }[] = [];
  const seen = new Set<string>();
  for (const assignment of assignments) {
    const [questionId, optionId] = assignment.split('=');
    if (!questionId || !optionId || seen.has(questionId)) return null;
    seen.add(questionId);
    selections.push({ questionId, optionId });
  }
  return { roundId, selections };
}

function singleHumanText(message: DshUserMessage): string | undefined {
  const block = message.content?.length === 1 ? message.content[0] : undefined;
  return message.source?.kind === 'user' && message.role === 'user' &&
    block?.type === 'text' && typeof block.text === 'string' ? block.text : undefined;
}

async function applyClarificationReply(
  ctx: DshContext,
  deps: PreStepGateDeps,
  payload: DshPreStepPayload,
  decision: Extract<DshPreStepDecision, { kind: 'enter' }>,
  sessionId: string,
): Promise<Extract<DshPreStepDecision, { kind: 'enter' }>> {
  if (!deps.onClarificationReply || payload.signal?.aborted) return decision;
  const original = payload.messages.length === 1 ? payload.messages[0] : undefined;
  const text = original && singleHumanText(original);
  const reply = text === undefined ? null : parseBerryClarificationReply(text);
  if (!original || !reply) {
    const appearsToBeMixedReply = payload.messages.some((message) => message.source?.kind === 'user' &&
      message.content?.some((block) => block.type === 'text' && /^berry[ \t]+reply(?:\s|$)/.test(block.text)));
    if (appearsToBeMixedReply) {
      await (deps.notifyHuman ?? deliverHostNotice)(ctx, payload.agent, sessionId,
        'Berry clarification reply ignored. Send one standalone message: berry reply <roundId> Q1=A Q2=B');
    }
    return decision;
  }
  // Do not settle a discarded/replaced user message. DSH may append runtime context in next().
  const admitted = decision.messages.filter((message) => message.source?.kind === 'user');
  const message = admitted.length === 1 ? admitted[0] : undefined;
  if (!message || message.id !== original.id || singleHumanText(message) !== text) return decision;
  const summary = await deps.onClarificationReply({ sessionId, ...reply });
  if (summary === null) {
    await (deps.notifyHuman ?? deliverHostNotice)(ctx, payload.agent, sessionId,
      'Berry clarification reply was not accepted. Check the active round and its exact question and option IDs.');
    return decision;
  }
  const replacement: DshUserMessage = {
    id: original.id,
    role: 'user',
    source: { kind: 'dsh-berrycode' },
    content: [{ type: 'text', text: summary }],
  };
  return { ...decision, messages: decision.messages.map((item) => item === message ? replacement : item) };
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
  const wdSvc = resolveAgentService<DshServiceMap['workingDirectory']>(ctx, 'workingDirectory', agent);
  const wd = agent.session ? wdSvc?.get?.(agent.session) : undefined;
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
  // V2-R3 A3: without a session binding there is no target run to check the token against, and the command would
  // fall through to whatever `getActiveRun` returns. Fail closed; the token is left unconsumed for the right session.
  const binding = deps.state.sessionToRun.get(deps.state.resolveRootSession(sid));
  if (!binding) {
    return (
      `[BERRYCODE AUTH-TOKEN REJECTED] No BerryCode run is bound to this session, so the token cannot be matched to a run. ` +
      'Send the token from the session that owns the run, or run `berrycode auth-token <runId> <action>` from that repo ' +
      'and paste the token into that session.'
    );
  }
  const repoHash = await computeRepoHash(ws);
  const consumed = consumeOutOfBandAuthToken({
    token,
    repoHash,
    ...(deps.config?.dshHome ? { dshHome: deps.config.dshHome } : {}),
    expectedRunId: binding.runId,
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
  if (pauseReason === 'CONTROL_PLANE_TAMPERED') throw tamperedHaltError(binding.runId);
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

const BERRY_CMD_RE = /^\/(?:berry|ultracode|superctx)(?:\s|$)/i;
const TOKEN_REDACT_RE = /\bberry_auth_v1_[A-Za-z0-9_-]{8,}\b/g;
export const BERRYCODE_NOTICE_RECORD_TYPE = 'plugin:dsh-berrycode/notice' as const;

/** Host notice for the human (session record, never a model message); auth tokens are always redacted. */
export async function deliverHostNotice(ctx: DshContext, agent: DshAgent, sid: string, text: string): Promise<void> {
  const safe = text.replace(TOKEN_REDACT_RE, 'berry_auth_v1_[REDACTED]');
  const svc = ctx.get?.('sessionProjections') ?? ctx.sessionProjections;
  if (!svc?.appendPluginRecord) return;
  try {
    await svc.appendPluginRecord(agent.session ?? sid, BERRYCODE_NOTICE_RECORD_TYPE, {
      source: { kind: 'dsh-berrycode' },
      text: safe,
    });
  } catch {
    /* notice delivery is best-effort */
  }
}

/** V2-R15 ②: under CONTROL_PLANE_TAMPERED only `/berry status|abort` may pass; other commands get the sanitized throw. */
function assertTamperEscapeOnly(userText: string, rootSid: string, deps: PreStepGateDeps): void {
  if (!BERRY_CMD_RE.test(userText)) return;
  const kind = parseBerryCommand(userText).kind;
  if (kind === 'status' || kind === 'abort') return;
  const binding = deps.state.sessionToRun.get(rootSid);
  if (!binding || binding.tier < 2) return;
  const { pauseReason } = readPreStepRunState(deps, binding);
  if (pauseReason === 'CONTROL_PLANE_TAMPERED') throw tamperedHaltError(binding.runId);
}

function tamperedHaltError(runId: string): Error {
  return new Error(
    `[CONTROL_PLANE_TAMPERED] Run ${runId} halted (0-Token). Run \`berrycode status\` / \`berrycode rollback\` offline or send \`/berry abort\` in session.`,
  );
}

export const AUTH_TOKEN_EMBEDDED_REJECTION =
  '[BERRYCODE AUTH-TOKEN REJECTED] An auth token is only accepted when the whole message is exactly the token ' +
  '(no other text). Nothing was consumed; re-send the token by itself.';

/** Returns the human-facing result text when the input was a handled control command / token, else null. */
async function tryHandleHumanControlInput(
  userText: string,
  sid: string,
  ws: string,
  agent: DshAgent,
  deps: PreStepGateDeps,
): Promise<string | null> {
  const authToken = userText ? extractAuthTokenFromText(userText) : null;
  if (authToken) {
    return handleHumanOutOfBandToken(authToken, sid, ws, agent, deps);
  }
  // V2-R3 S3: a token embedded in prose is never an authorisation. Fail closed with a clear notice instead of
  // silently handing the (still valid) token to the model context.
  if (userText && containsAuthToken(userText)) return AUTH_TOKEN_EMBEDDED_REJECTION;
  if (!userText || !BERRY_CMD_RE.test(userText)) return null;
  const parsed = parseBerryCommand(userText);
  if (parsed.kind === 'start' || parsed.kind === 'resume') return null;
  const res = await executeBerryCommand(
    userText,
    { sessionId: sid, workspaceRoot: ws, agent },
    {
      state: deps.state,
      service: deps.service,
      ...(deps.config ? { config: deps.config } : {}),
      ...(deps.getCommandHooks?.() ? { hooks: deps.getCommandHooks()! } : {}),
    },
  );
  return res.text || (res.ok ? 'OK' : 'BerryCode command failed');
}

function isControlBearing(m: DshUserMessage): boolean {
  if (m.source?.kind !== 'user') return false;
  const text = extractUserText([m]);
  return containsAuthToken(text) || BERRY_CMD_RE.test(text);
}

/**
 * Plan §4.1: the first pre-step of a turn closes a pure control command with `enter []` (0-Token).
 * Mid-turn (steered) control input is handled the same way but the step continues without the control message.
 *
 * DSH 0.2.x numbers pre-steps from 1: dsh-agent-loop keeps `phase.step` at 0 before the first step and
 * dispatches `agent/pre-step` with `step = phase.step + 1`; `enter` with zero messages while
 * `phase.step === 0` ends the turn as completed with no LLM call. So the first step is `step === 1`.
 * `step === 0` stays accepted for older hosts, and the per-turn tracker covers hosts with other numbering.
 */
function isFirstPreStep(step: number, firstStepOfTurn: boolean): boolean {
  return step <= 1 || firstStepOfTurn;
}

async function closeControlStep(
  payload: DshPreStepPayload,
  next: () => Promise<DshPreStepDecision>,
  firstStep: boolean,
): Promise<DshPreStepDecision> {
  if (isFirstPreStep(payload.step, firstStep)) return { kind: 'enter', messages: [] };
  const decision = await next();
  if (decision.kind !== 'enter') return decision;
  return { ...decision, messages: decision.messages.filter((m) => !isControlBearing(m)) };
}

export function attachPreStepGateBridge(ctx: DshContext, deps: PreStepGateDeps): () => void {
  const disposers: DshDisposable[] = [];
  if (deps.config?.enablePreStepGate === false) return () => {};

  const pausedDiagStepBySession = new Map<string, number>();
  const lastTurnBySession = new Map<string, number>();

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
      if (!/^\/(?:berry|ultracode|superctx)(?:\s|$)/i.test(text)) return;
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
      )
        .then(() => {
          recordRootAgentBinding(deps.state, agent, sid);
        })
        .finally(() => {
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
        recordRootAgentBinding(deps.state, agent, sid);

        const firstStep = lastTurnBySession.get(rootSid) !== payload.turn;
        lastTurnBySession.set(rootSid, payload.turn);
        const userText = extractUserText(payload.messages);
        const ws = resolveWorkspaceRoot(ctx, agent, deps.state, sid);
        assertTamperEscapeOnly(userText, rootSid, deps);
        const handled = await tryHandleHumanControlInput(userText, sid, ws, agent, deps);
        if (handled !== null) {
          await (deps.notifyHuman ?? deliverHostNotice)(ctx, agent, sid, handled);
          return closeControlStep(payload, next, firstStep);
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
          // V2-R03: automatic pauses notify synchronously; the goal release must finish before the next step runs.
          await deps.state.awaitPauseSettled(binding.runId);
          return handlePausedPreStep(payload, next, binding, pauseReason, rootSid, deps, pausedDiagStepBySession);
        }

        pausedDiagStepBySession.delete(rootSid);
        deps.state.pausedTurns.set(binding.runId, { turn: payload.turn, step: payload.step });
        let decision = await next();
        if (decision.kind !== 'enter') return decision;
        if (sid === rootSid && dshAgentSessionId(agent) === sid) {
          decision = await applyClarificationReply(ctx, deps, payload, decision, sid);
        }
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
    lastTurnBySession.clear();
    for (const d of disposers.splice(0)) disposeDsh(d);
  };
}
