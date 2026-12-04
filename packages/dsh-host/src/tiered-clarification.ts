import { sha256Hex, type RequirementRecord, type RunRecord } from '@berrycode/core';
import type { SqliteStateStore, UpsertRequirementInput } from '@berrycode/engines';
import type { TrustedClarificationReceipt } from './capabilities.js';
import {
  answerClarificationRound,
  closeClarification,
  createClarificationSnapshot,
  getClarificationProgress,
  issueClarificationRound,
  parseClarificationSnapshot,
  type ClarificationAnswer,
  type ClarificationQuestion,
  type ClarificationRound,
  type ClarificationSnapshot,
} from './clarification-protocol.js';

interface ScopedRun {
  readonly store: SqliteStateStore;
  readonly run: RunRecord;
}

type ReviewProof =
  | { readonly kind: 'local'; readonly evidence: readonly string[] }
  | { readonly kind: 'workflow'; readonly workflowId: string };

type AnswerSource =
  | { readonly kind: 'user-text'; readonly sessionId: string; readonly roundId: string }
  | { readonly kind: 'native'; readonly sessionId: string; readonly roundId: string; readonly callId: string };

interface Checkpoint {
  readonly seq: number | null;
  readonly snapshot: ClarificationSnapshot;
  readonly proof: ReviewProof;
}

interface TextReply {
  readonly sessionId: string;
  readonly roundId: string;
  readonly selections: readonly ClarificationAnswer[];
}

interface NativeQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: readonly { readonly label: string; readonly description: string }[];
  readonly multi_select: false;
}

export type ClarificationView = {
  readonly roundsUsed: number;
  readonly questionsShown: number;
} & (
  | { readonly status: 'record' }
  | { readonly status: 'closed'; readonly clarityReqIds: readonly string[] }
  | { readonly status: 'blocked'; readonly reason: string; readonly unresolvedQuestionIds: readonly string[] }
  | {
      readonly status: 'awaiting';
      readonly roundId: string;
      readonly questions: readonly ClarificationQuestion[];
      readonly textReplyExample: string;
      readonly nativeRequest: { readonly questions: readonly NativeQuestion[] };
    }
);

function record(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  throw new Error('Invalid clarification data');
}

function parseProof(raw: unknown, tier: number): ReviewProof {
  const proof = record(raw);
  if (tier === 3 && proof.kind === 'workflow' && typeof proof.workflowId === 'string' && proof.workflowId.trim()) {
    return { kind: 'workflow', workflowId: proof.workflowId };
  }
  if (tier === 2 && proof.kind === 'local' && Array.isArray(proof.evidence) && proof.evidence.length <= 8) {
    const evidence = proof.evidence.filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 300);
    if (evidence.length && evidence.length === proof.evidence.length) return { kind: 'local', evidence };
  }
  throw new Error(tier === 2 ? 'T2 preflight requires one to eight brief evidence references' : 'T3 requires host-owned preflight proof');
}

export function readClarification(rc: ScopedRun): Checkpoint | null {
  const { store, run } = rc;
  const saved = store.getClarificationCheckpoint(run.runId, run.objectiveRevision);
  if (!saved) return null;
  const data = record(JSON.parse(saved.payloadJson));
  const snapshot = parseClarificationSnapshot(data.snapshot);
  if (snapshot.tier !== run.tier || snapshot.revision !== run.objectiveRevision) {
    throw new Error('Clarification checkpoint does not match this run revision');
  }
  return { seq: saved.seq, snapshot, proof: parseProof(data.proof, run.tier) };
}

function tokenFor(rc: ScopedRun, round: ClarificationRound): string {
  return 'C' + sha256Hex(JSON.stringify([rc.run.runId, rc.run.objectiveRevision, round.id])).slice(0, 12);
}

function optLabel(q: ClarificationQuestion, option: ClarificationQuestion['options'][number]): string {
  return option.id + '. ' + option.label + (option.id === q.recommendedOptionId ? ' (Recommended)' : '');
}

function nativeQuestion(q: ClarificationQuestion, token: string): NativeQuestion {
  const ordered = [
    ...q.options.filter((option) => option.id === q.recommendedOptionId),
    ...q.options.filter((option) => option.id !== q.recommendedOptionId),
  ];
  return {
    id: token + '_' + q.id,
    header: q.header,
    question: q.question,
    options: ordered.map((option) => ({ label: optLabel(q, option), description: option.description })),
    multi_select: false,
  };
}

function formatPending(rc: ScopedRun, pending: Extract<ReturnType<typeof getClarificationProgress>, { kind: 'pending' }>) {
  const roundId = tokenFor(rc, pending.round);
  const questions = pending.unansweredQuestions;
  const assignments = questions.map((q) => q.id + '=' + q.recommendedOptionId).join(' ');
  return {
    status: 'awaiting' as const,
    roundId,
    questions,
    textReplyExample: 'berry reply ' + roundId + ' ' + assignments,
    nativeRequest: { questions: questions.map((q) => nativeQuestion(q, roundId)) },
  };
}

function clarificationRequirements(rc: ScopedRun, snapshot: ClarificationSnapshot): UpsertRequirementInput[] {
  const questions = new Map(snapshot.questions.map((q) => [q.id, q]));
  return getClarificationProgress(snapshot).receipts.map(({ questionId, optionId }) => {
    const q = questions.get(questionId);
    const selected = q?.options.find((option) => option.id === optionId);
    if (!q || !selected) throw new Error('Clarification receipt does not reference a current question and option');
    return {
      reqId: ['CLAR', rc.run.runId, snapshot.revision, questionId].join('-'),
      kind: 'CLAR',
      status: 'active',
      statement: q.question + ' — ' + selected.label,
      revisionIntroduced: snapshot.revision,
    };
  });
}

export function clarificationView(rc: ScopedRun, snapshot: ClarificationSnapshot): ClarificationView {
  const p = getClarificationProgress(snapshot);
  const usage = { roundsUsed: p.roundsUsed, questionsShown: p.questionsShown };
  if (p.kind === 'pending') return { ...usage, ...formatPending(rc, p) };
  if (p.kind === 'over_budget') {
    return { ...usage, status: 'blocked', reason: p.reason, unresolvedQuestionIds: p.questions.map((q) => q.id) };
  }
  if (p.kind === 'closed') {
    return { ...usage, status: 'closed', clarityReqIds: clarificationRequirements(rc, snapshot).map((r) => r.reqId) };
  }
  return { ...usage, status: 'record' };
}

function persist(rc: ScopedRun, checkpoint: Checkpoint, snapshot: ClarificationSnapshot, source?: AnswerSource): void {
  const result = rc.store.commitClarificationCheckpoint({
    runId: rc.run.runId,
    objectiveRevision: rc.run.objectiveRevision,
    expectedSeq: checkpoint.seq,
    payloadJson: JSON.stringify({ snapshot, proof: checkpoint.proof, ...(source ? { source } : {}) }),
    ...(snapshot.status === 'closed' ? { finalRequirements: clarificationRequirements(rc, snapshot) } : {}),
  });
  if (!result) throw new Error('Clarification changed or is not in SCOPING; read the current run revision before retrying');
}

function removeWorkflowOnlyFields(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((item) => {
    const { multi_select: multiple, ...question } = record(item);
    if (multiple !== undefined && multiple !== false) throw new Error('Berry clarification uses one choice per question');
    return question;
  });
}

export function openClarification(rc: ScopedRun, rawQuestions: unknown, rawProof: unknown): ClarificationView {
  const existing = readClarification(rc);
  if (existing) return clarificationView(rc, existing.snapshot);
  const proof = parseProof(rawProof, rc.run.tier);
  const tier = proof.kind === 'local' ? 2 : 3;
  const initial = createClarificationSnapshot(tier, rc.run.objectiveRevision, removeWorkflowOnlyFields(rawQuestions));
  const p = getClarificationProgress(initial);
  let next = initial;
  if (p.kind === 'ready') next = issueClarificationRound(initial);
  if (tier === 2 && p.kind === 'resolved') next = closeClarification(initial);
  persist(rc, { seq: null, snapshot: initial, proof }, next);
  return clarificationView(rc, next);
}

export function advanceClarification(rc: ScopedRun): ClarificationView {
  const existing = readClarification(rc);
  if (!existing) throw new Error('Preflight must complete before recording clarification');
  const { snapshot } = existing;
  const p = getClarificationProgress(snapshot);
  let next = snapshot;
  if (p.kind === 'ready') next = issueClarificationRound(snapshot);
  if (p.kind === 'resolved') next = closeClarification(snapshot);
  if (next !== snapshot) persist(rc, existing, next);
  return clarificationView(rc, next);
}

function currentRound(rc: ScopedRun, checkpoint: Checkpoint | null, sessionId: string): ClarificationRound | null {
  if (!checkpoint || checkpoint.snapshot.status !== 'open' || rc.run.state !== 'SCOPING') return null;
  if (rc.run.ownerSessionId !== sessionId || rc.store.ownerSessionOf(rc.run.runId) !== sessionId) return null;
  return checkpoint.snapshot.rounds.at(-1) ?? null;
}

function accept(
  rc: ScopedRun,
  checkpoint: Checkpoint,
  round: ClarificationRound,
  selections: readonly ClarificationAnswer[],
  source: AnswerSource,
): ClarificationView {
  const next = answerClarificationRound(checkpoint.snapshot, round.id, selections);
  if (next !== checkpoint.snapshot) persist(rc, checkpoint, next, source);
  return clarificationView(rc, next);
}

export function acceptTextClarification(rc: ScopedRun, reply: TextReply): ClarificationView | null {
  const checkpoint = readClarification(rc);
  const round = currentRound(rc, checkpoint, reply.sessionId);
  if (!checkpoint || !round || tokenFor(rc, round) !== reply.roundId) return null;
  return accept(rc, checkpoint, round, reply.selections, {
    kind: 'user-text', sessionId: reply.sessionId, roundId: reply.roundId,
  });
}

function matchingCard(raw: unknown, expected: NativeQuestion): boolean {
  const given = record(raw);
  if (given.id !== expected.id || given.header !== expected.header || given.question !== expected.question) return false;
  if (given.multi_select !== undefined && given.multi_select !== false) return false;
  if (!Array.isArray(given.options) || given.options.length !== expected.options.length) return false;
  return given.options.every((rawOption: unknown, i: number) => {
    const option = record(rawOption);
    return option.label === expected.options[i]?.label && option.description === expected.options[i]?.description;
  });
}

export function isApprovedClarificationCard(rc: ScopedRun, sessionId: string, input: unknown): boolean {
  const checkpoint = readClarification(rc);
  if (!checkpoint || !currentRound(rc, checkpoint, sessionId)) return false;
  const p = getClarificationProgress(checkpoint.snapshot);
  if (p.kind !== 'pending' || !Array.isArray(input)) return false;
  const questions = formatPending(rc, p).nativeRequest.questions;
  return input.length === questions.length && questions.every((q, i) => matchingCard(input[i], q));
}

function extractNativeChoices(
  round: ClarificationRound,
  roundId: string,
  receipt: TrustedClarificationReceipt,
): ClarificationAnswer[] | null {
  const approved = round.questions.map((q) => ({ q, card: nativeQuestion(q, roundId) }));
  const shown = new Set<string>();
  for (const given of receipt.questions) {
    const match = approved.find(({ card }) => card.id === given.id);
    if (!match || shown.has(given.id) || !matchingCard(given, match.card)) return null;
    shown.add(given.id);
  }
  const choices: ClarificationAnswer[] = [];
  for (const answer of receipt.answers) {
    const item = approved.find(({ card }) => card.id === answer.questionId);
    if (!item || !shown.has(answer.questionId) || answer.selected.length !== 1) return null;
    const option = item.q.options.find((o) => optLabel(item.q, o) === answer.selected[0]);
    if (!option) return null;
    choices.push({ questionId: item.q.id, optionId: option.id });
  }
  return choices.length ? choices : null;
}

export function acceptNativeClarification(rc: ScopedRun, receipt: TrustedClarificationReceipt): ClarificationView | null {
  const checkpoint = readClarification(rc);
  const round = currentRound(rc, checkpoint, receipt.sessionId);
  if (!checkpoint || !round) return null;
  const roundId = tokenFor(rc, round);
  const choices = extractNativeChoices(round, roundId, receipt);
  if (!choices) return null;
  return accept(rc, checkpoint, round, choices, { kind: 'native', sessionId: receipt.sessionId, roundId, callId: receipt.callId });
}

export function awaitsClarification(rc: ScopedRun): boolean {
  if (rc.run.state !== 'SCOPING') return false;
  const checkpoint = readClarification(rc);
  if (!checkpoint) return false;
  const { kind } = getClarificationProgress(checkpoint.snapshot);
  return kind === 'pending' || kind === 'over_budget';
}

export function assertNoClarificationOverrides(
  inputs: readonly UpsertRequirementInput[],
  previous: readonly RequirementRecord[],
): void {
  const existing = new Set(previous.filter((r) => r.kind === 'CLAR').map((r) => r.reqId));
  if (inputs.some((r) => r.kind === 'CLAR' || /^CLAR-/i.test(r.reqId) || existing.has(r.reqId))) {
    throw new Error('Only a verified user clarification can write CLAR; reference its reqId in units and oracles instead');
  }
}
