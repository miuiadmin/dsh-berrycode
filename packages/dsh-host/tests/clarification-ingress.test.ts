import { describe, expect, it, vi } from 'vitest';
import { attachSessionEventMeter, type TrustedClarificationReceipt } from '../src/capabilities.js';
import {
  attachPreStepGateBridge,
  parseBerryClarificationReply,
  type TextClarificationReply,
} from '../src/bridges/pre-step-gate.js';
import type { DshAgent, DshContext, DshPreStepDecision, DshPreStepPayload, DshUserMessage } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';

const nativeTool = 'ask_user_question';
const session = { id: 'raw-session' };
const siblingSession = { id: 'raw-sibling' };
const questions = [{
  id: 'Q1', question: 'Keep database compatibility?', header: 'Compatibility', multi_select: false,
  options: [{ label: 'Keep (Recommended)', description: 'Existing databases remain readable.' }, { label: 'Break' }],
}, {
  id: 'Q2', question: 'Support export too?', options: [{ label: 'Yes' }, { label: 'No' }],
}];
const [firstQuestion, secondQuestion] = questions;
const replyQuestions = [{
  id: firstQuestion!.id, question: firstQuestion!.question, header: firstQuestion!.header,
  options: firstQuestion!.options, multiSelect: false,
}, secondQuestion];
const answers = [{ id: 'Q1', selected: ['Keep (Recommended)'] }, { id: 'Q2', selected: ['No'] }];
const textBlock = (value: unknown) => ({ type: 'text', text: JSON.stringify(value) });
const toolCall = (callId: string, name = nativeTool, batch: unknown = questions) => ({
  type: 'tool/call', seq: 10, data: { turn: 2, step: 1, callId, name, arguments: JSON.stringify({ questions: batch }) },
});
const toolResult = (callId: string, outcome: unknown = { answers }, isError = false) => ({
  type: 'tool/result', seq: 11, surfaceOp: 'append', sourceEventSeqs: [10], data: {
    turn: 2, step: 1,
    message: {
      role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError,
      content: [textBlock(outcome)],
    },
  },
});
const timedReply = (callId: string, batch: unknown = replyQuestions, sourceCallId = callId) => ({
  type: 'user/message', data: {
    role: 'user', source: { kind: 'user-question-reply', callId: sourceCallId, outcome: 'answered' },
    content: [textBlock({ kind: 'answer_to_pending_question', tool: nativeTool, callId, questions: batch, answers })],
  },
});
const pending = (callId: string) => toolResult(callId, { pending: true, callId, message: 'Answer later' });

function contextFixture() {
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const ctx = {
    on(name: string, listener: (...args: never[]) => unknown) {
      listeners.set(name, listener);
      return () => listeners.delete(name);
    },
    get: () => undefined,
  } as unknown as DshContext;
  return { ctx, listeners };
}

function meterFixture(approved?: ReadonlySet<string>) {
  const { ctx, listeners } = contextFixture();
  const receipts: TrustedClarificationReceipt[] = [];
  const onClarificationResolved = vi.fn();
  const meter = attachSessionEventMeter(ctx, {
    resolveRunId: (id) => id === session.id || id === siblingSession.id ? 'run' : null,
    onTrustedClarificationResolved: (receipt) => receipts.push(receipt),
    ...(approved ? { trustedClarificationTools: approved } : {}),
    onClarificationResolved,
  });
  const emit = (...args: unknown[]) => (listeners.get('session/event') as (...args: unknown[]) => void)(...args);
  return { receipts, emit, listeners, meter, onClarificationResolved };
}

const receiptAnswers = answers.map(({ id, selected }) => ({ questionId: id, selected }));

describe('trusted native clarification event ingress', () => {
  it('records the original raw session, call, descriptors and exact selected labels once', () => {
    const h = meterFixture();
    h.emit(session, toolCall('real-id'));
    h.emit(siblingSession, toolResult('real-id'));
    h.emit(session, { ...toolResult('real-id'), sessionId: siblingSession.id });
    h.emit(session, { ...toolResult('real-id'), isFinal: false });
    expect(h.receipts).toEqual([]);
    h.emit(session, toolResult('real-id'));
    h.emit(session, toolResult('real-id'));
    h.emit(session, toolCall('real-id'));
    h.emit(session, toolResult('real-id'));
    h.emit(siblingSession, toolCall('real-id'));
    h.emit(siblingSession, toolResult('real-id'));
    expect(h.receipts).toEqual([session, siblingSession].map(({ id }) => ({
      sessionId: id, callId: 'real-id', toolName: nativeTool, questions, answers: receiptAnswers,
    })));
  });

  it('does not trust old hooks, unknown tools, or result-only/payload-only events', () => {
    const h = meterFixture();
    h.emit(session, toolResult('without-call'));
    h.emit(session, toolCall('other-tool', 'mcp__hapi__ask_user_question'));
    h.emit(session, toolResult('other-tool'));
    h.emit({ ...toolCall('single'), sessionId: session.id });
    h.emit(session, toolResult('single'));
    const legacy = { type: 'ask_user/resolved', sessionId: session.id, data: { answers } };
    h.emit(session, legacy);
    const hook = h.listeners.get('tools/post-execute') as (...args: unknown[]) => unknown;
    expect(hook({ name: nativeTool, sessionId: session.id }, { answers }, () => 'continued')).toBe('continued');
    expect(h.onClarificationResolved).toHaveBeenCalled();
    expect(h.receipts).toEqual([]);
  });

  it('permits a separately approved exact name in the same schema', () => {
    const alias = 'review_host_ask';
    const h = meterFixture(new Set([alias]));
    h.emit(session, toolCall('with-approval', alias));
    h.emit(session, toolResult('with-approval'));
    expect(h.receipts[0]?.toolName).toBe(alias);
  });

  it.each([
    ['custom', [{ ...answers[0], custom: 'Keep (Recommended)' }, answers[1]]],
    ['missing id', [{ selected: ['Keep (Recommended)'] }, answers[1]]],
    ['duplicate id', [answers[0], answers[0]]],
    ['unknown or rewritten label', [{ id: 'Q1', selected: ['Keep'] }, answers[1]]],
    ['selected string', [{ id: 'Q1', selected: 'Keep (Recommended)' }, answers[1]]],
    ['modified id alongside a valid selection', [answers[0], { id: 'Q3', selected: ['No'] }]],
    ['multiple selections on a single-select question', [{ id: 'Q1', selected: ['Keep (Recommended)', 'Break'] }, answers[1]]],
  ])('does not produce a strict receipt for %s', (_reason, badAnswers) => {
    const h = meterFixture();
    h.emit(session, toolCall('reject'));
    h.emit(session, toolResult('reject', { answers: badAnswers }));
    h.emit(session, toolResult('reject'));
    expect(h.receipts).toEqual([]);
  });

  it('records only selected answers from a partial final native result and dedupes the call', () => {
    const h = meterFixture();
    const skipped = { id: 'Q2', selected: [] };
    for (const [callId, partial] of [['missing', [answers[0]]], ['skipped', [skipped, answers[0]]]] as const) {
      h.emit(session, toolCall(callId));
      h.emit(session, toolResult(callId, { answers: partial }));
      h.emit(session, toolResult(callId)); // A completed call cannot be overwritten to fill the omission.
    }
    h.emit(session, toolCall('all-skipped'));
    h.emit(session, toolResult('all-skipped', { answers: [{ id: 'Q1', selected: [] }, skipped] }));
    expect(h.receipts).toEqual(['missing', 'skipped'].map((callId) => ({
      sessionId: session.id, callId, toolName: nativeTool, questions, answers: [receiptAnswers[0]],
    })));
  });

  it('rejects tool errors, malformed asks and mismatched canonical result identity', () => {
    const h = meterFixture();
    h.emit(session, toolCall('error'));
    h.emit(session, toolResult('error', { answers }, true));
    h.emit(session, toolCall('duplicate-questions', nativeTool, [firstQuestion, firstQuestion]));
    h.emit(session, toolResult('duplicate-questions'));
    h.emit(session, toolCall('bad-result'));
    const result = toolResult('bad-result');
    h.emit(session, { ...result, data: { ...result.data, turn: 3 } });
    h.emit(session, { ...result, sourceEventSeqs: [9] });
    h.emit(session, { ...result, sourceEventSeqs: undefined });
    h.emit(session, { ...result, data: { ...result.data, message: {
      ...result.data.message, source: { kind: 'tool', callId: 'unrelated' },
    } } });
    expect(h.receipts).toEqual([]);
  });

  it('records a timed answer only from the authentic reply source after observed pending', () => {
    const h = meterFixture();
    h.emit(session, toolCall('timed'));
    h.emit(session, timedReply('timed'));
    h.emit(session, pending('timed'));
    h.emit(siblingSession, timedReply('timed'));
    h.emit(session, timedReply('other', replyQuestions, 'timed'));
    h.emit(session, timedReply('timed', [{ ...replyQuestions[0], question: 'A different decision?' }, secondQuestion]));
    const reply = timedReply('timed');
    h.emit(session, { ...reply, data: { ...reply.data, source: { kind: 'user' } } });
    h.emit(session, toolResult('timed'));
    h.emit(session, timedReply('unobserved'));
    expect(h.receipts).toEqual([]);
    h.emit(session, reply);
    h.emit(session, reply);
    expect(h.receipts).toEqual([{ sessionId: session.id, callId: 'timed', toolName: nativeTool, questions, answers: receiptAnswers }]);
  });

  it('fails closed when timing evidence was lost or invalidated by a run reset', () => {
    const h = meterFixture();
    h.emit(session, toolCall('old'));
    h.emit(session, pending('old'));
    h.meter.resetRun('run');
    h.emit(session, timedReply('old'));
    h.emit(session, pending('after-restart'));
    h.emit(session, timedReply('after-restart'));
    expect(h.receipts).toEqual([]);
  });

  it('uses the actual PTC sub-call and not the parent run_code output', () => {
    const h = meterFixture();
    const data = { rootCallId: 'parent', parentCallId: 'parent', subCallId: 'parent:ptc:1',
      name: nativeTool, arguments: { questions } };
    h.emit(session, { type: 'tool/ptc-dispatch-start', data });
    h.emit(session, toolResult('parent'));
    h.emit(session, { type: 'tool/ptc-dispatch', data: { ...data, parentCallId: 'wrong', isError: false, content: [textBlock({ answers })] } });
    expect(h.receipts).toEqual([]);
    h.emit(session, { type: 'tool/ptc-dispatch', data: { ...data, isError: false, content: [textBlock({ answers })] } });
    expect(h.receipts).toEqual([{ sessionId: session.id, callId: data.subCallId, toolName: nativeTool, questions, answers: receiptAnswers }]);
    h.meter.dispose();
    expect(h.listeners.has('session/event')).toBe(false);
  });
});

const command = 'berry reply r2-1 Q1=A Q2=B';
const user = (text: string, kind = 'user', id = 'original'): DshUserMessage => ({
  id, role: 'user', source: { kind }, content: [{ type: 'text', text }],
});

function textFixture(summary: string | null = 'Berry verified Q1=A, Q2=B.') {
  const { ctx, listeners } = contextFixture();
  const state = new BerrycodeRuntimeState();
  state.sessionToRun.set(session.id, { runId: 'run', tier: 2, workspaceRoot: process.cwd(), latchedTools: [] });
  const onClarificationReply = vi.fn(async (_reply: TextClarificationReply) => summary);
  const notifyHuman = vi.fn();
  attachPreStepGateBridge(ctx, { state, service: new BerrycodeServiceImpl(state), onClarificationReply, notifyHuman });
  const preStep = listeners.get('agent/pre-step') as (
    payload: DshPreStepPayload, next: () => Promise<DshPreStepDecision>,
  ) => Promise<DshPreStepDecision>;
  const agent: DshAgent = { id: 'not-the-session-id', sessionId: session.id };
  const step = (messages: DshUserMessage[], actor = agent, decision: DshPreStepDecision = { kind: 'enter', messages }) =>
    preStep({ agent: actor, messages, turn: 4, step: 1 }, async () => decision);
  return { agent, state, step, onClarificationReply, notifyHuman };
}

describe('strict text clarification ingress', () => {
  it('parses only a whole, unquoted, case-sensitive command with unique explicit IDs', () => {
    expect(parseBerryClarificationReply(command)).toEqual({ roundId: 'r2-1', selections: [
      { questionId: 'Q1', optionId: 'A' }, { questionId: 'Q2', optionId: 'B' },
    ] });
    for (const invalid of [
      'berry reply r2-1', 'berry reply r2-1 Q1=A Q1=B', 'berry reply r2-1 Q1=A,B',
      'berry reply r2-1 Q1=', 'berry reply r2-1 Ｑ１=A', 'berry reply r2-1 Q1=(A)',
      command + '\n', command + '\r\nThanks', command + ' thanks', ' ' + command, command + ' ',
      '> ' + command, '“' + command + '”', 'Explain: ' + command, 'Berry reply r2-1 Q1=A',
      'berry  reply r2-1 Q1=A', 'berry reply r2-1 Q1=A\tQ2=B',
    ]) expect(parseBerryClarificationReply(invalid), invalid).toBeNull();
  });

  it('awaits host validation and substitutes a host-only summary in the same admitted step', async () => {
    const h = textFixture();
    const original = user(command);
    const context = user('runtime context', 'runtime-context', 'context');
    const result = await h.step([original], h.agent, { kind: 'enter', messages: [original, context], startsRequestSeries: true });
    expect(h.onClarificationReply).toHaveBeenCalledExactlyOnceWith({
      sessionId: session.id, roundId: 'r2-1', selections: [{ questionId: 'Q1', optionId: 'A' }, { questionId: 'Q2', optionId: 'B' }],
    });
    expect(result).toEqual({ kind: 'enter', startsRequestSeries: true, messages: [
      user('Berry verified Q1=A, Q2=B.', 'dsh-berrycode'), context,
    ] });
  });

  it('does not call the trusted callback for non-user, delegated, mixed, quoted or discarded messages', async () => {
    const h = textFixture();
    const original = user(command);
    await h.step([user(command, 'dsh-berrycode')]);
    await h.step([user(command, 'tool')]);
    await h.step([user(command, 'user-question-reply')]);
    await h.step([user('> ' + command)]);
    await h.step([user(command + '\nUnrelated question')]);
    await h.step([original, user('unrelated', 'user', 'second')]);
    await h.step([{ ...original, content: [...original.content, { type: 'text', text: 'unrelated' }] }]);
    await h.step([original], { ...h.agent, parentId: 'parent' });
    await h.step([original], { ...h.agent, sessionId: 'absent-session' });
    await h.step([original], h.agent, { kind: 'enter', messages: [user(command, 'user', 'replacement-id')] });
    await h.step([original], h.agent, { kind: 'reject' });
    expect(h.onClarificationReply).not.toHaveBeenCalled();
    expect(h.notifyHuman).toHaveBeenCalled();
  });

  it('leaves a rejected reply unchanged and may notify the human', async () => {
    const h = textFixture(null);
    const original = user(command);
    expect(await h.step([original])).toEqual({ kind: 'enter', messages: [original] });
    expect(h.onClarificationReply).toHaveBeenCalledTimes(1);
    expect(h.notifyHuman).toHaveBeenCalledTimes(1);
  });
});
