/** Pure, per-objective-revision clarification state. The host authenticates replies and persists transitions. */
export type ClarificationTier = 2 | 3;

export interface ClarificationOption {
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

export interface ClarificationDependency {
  readonly questionId: string;
  readonly optionId: string;
}

export interface ClarificationQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: readonly ClarificationOption[];
  readonly recommendedOptionId: string;
  readonly dependsOn?: ClarificationDependency;
}

/** An explicit human-selected option, not the question's recommendation or a label. */
export type ClarificationAnswer = ClarificationDependency;

export interface ClarificationRound {
  readonly id: string;
  readonly status: 'issued' | 'answered' | 'closed';
  readonly questions: readonly ClarificationQuestion[];
  readonly answers: readonly ClarificationAnswer[];
}

export interface ClarificationSnapshot {
  readonly version: 1;
  readonly tier: ClarificationTier;
  readonly revision: number;
  readonly status: 'open' | 'closed';
  readonly questions: readonly ClarificationQuestion[];
  readonly rounds: readonly ClarificationRound[];
}

export type ClarificationExcludedQuestion = {
  readonly questionId: string;
  readonly dependsOn: ClarificationDependency;
} & (
  | { readonly reason: 'option_not_selected'; readonly selectedOptionId: string }
  | { readonly reason: 'dependency_excluded' }
);

export type ClarificationProgress = {
  readonly receipts: readonly ClarificationAnswer[];
  readonly excluded: readonly ClarificationExcludedQuestion[];
  readonly roundsUsed: number;
  readonly questionsShown: number;
} & (
  | { readonly kind: 'ready'; readonly questions: readonly ClarificationQuestion[] }
  | {
      readonly kind: 'pending';
      readonly round: ClarificationRound;
      readonly unansweredQuestions: readonly ClarificationQuestion[];
    }
  | { readonly kind: 'resolved'; readonly reason: 'no_questions' | 'answered' }
  | {
      readonly kind: 'over_budget';
      readonly reason: 'round_limit' | 'question_limit';
      readonly questions: readonly ClarificationQuestion[];
    }
  | { readonly kind: 'closed' }
);

type ProtocolErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_GRAPH'
  | 'INVALID_SNAPSHOT'
  | 'ROUND_PENDING'
  | 'NO_QUESTIONS'
  | 'OVER_BUDGET'
  | 'ALREADY_CLOSED'
  | 'STALE_ROUND'
  | 'INVALID_ANSWER'
  | 'CONFLICTING_ANSWER'
  | 'UNRESOLVED';

export class ClarificationProtocolError extends Error {
  override readonly name = 'ClarificationProtocolError';
  constructor(readonly code: ProtocolErrorCode, message: string) {
    super(message);
  }
}

const budgets = {
  2: { rounds: 1, questions: 2 },
  3: { rounds: 3, questions: 8 },
} as const;

const stableId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function fail(code: ProtocolErrorCode, message: string): never {
  throw new ClarificationProtocolError(code, message);
}

function record(
  value: unknown,
  fields: readonly string[],
  path: string,
  code: ProtocolErrorCode = 'INVALID_INPUT',
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(code, `${path} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return fail(code, `${path} must be a plain object`);
  }
  const extra = Reflect.ownKeys(value).find((key) => typeof key !== 'string' || !fields.includes(key));
  if (extra !== undefined) return fail(code, `${path} has unknown field: ${String(extra)}`);
  return value as Record<string, unknown>;
}

function readArray(value: unknown, path: string, code: ProtocolErrorCode = 'INVALID_INPUT'): readonly unknown[] {
  if (!Array.isArray(value)) return fail(code, `${path} must be an array`);
  return value;
}

function readId(value: unknown, path: string, code: ProtocolErrorCode = 'INVALID_INPUT'): string {
  if (typeof value !== 'string' || !stableId.test(value)) {
    return fail(code, `${path} must be a stable ID (1–64 ASCII letters, digits, underscores or hyphens, starting with a letter or digit)`);
  }
  return value;
}

function readText(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return fail('INVALID_INPUT', `${path} must be nonempty text`);
  }
  return value.trim();
}

function parseSelection(value: unknown, path: string, code: ProtocolErrorCode): ClarificationAnswer {
  const raw = record(value, ['questionId', 'optionId'], path, code);
  return {
    questionId: readId(raw.questionId, `${path}.questionId`, code),
    optionId: readId(raw.optionId, `${path}.optionId`, code),
  };
}

function parseQuestion(value: unknown, path: string): ClarificationQuestion {
  const raw = record(value, ['id', 'header', 'question', 'options', 'recommendedOptionId', 'dependsOn'], path);
  const optionIds = new Set<string>();
  const options = Array.from(readArray(raw.options, `${path}.options`), (value, index) => {
    const optionPath = `${path}.options[${index}]`;
    const option = record(value, ['id', 'label', 'description'], optionPath);
    const id = readId(option.id, `${optionPath}.id`);
    if (optionIds.has(id)) return fail('INVALID_INPUT', `${path} has duplicate option ID ${id}`);
    optionIds.add(id);
    return {
      id,
      label: readText(option.label, `${optionPath}.label`),
      description: readText(option.description, `${optionPath}.description`),
    };
  });
  const recommendedOptionId = readId(raw.recommendedOptionId, `${path}.recommendedOptionId`);
  if (!optionIds.has(recommendedOptionId)) {
    return fail('INVALID_INPUT', `${path}.recommendedOptionId must reference one of its own options`);
  }
  return {
    id: readId(raw.id, `${path}.id`),
    header: readText(raw.header, `${path}.header`),
    question: readText(raw.question, `${path}.question`),
    options,
    recommendedOptionId,
    ...(Object.hasOwn(raw, 'dependsOn')
      ? { dependsOn: parseSelection(raw.dependsOn, `${path}.dependsOn`, 'INVALID_GRAPH') }
      : {}),
  };
}

/** Parent before child, even when the authored display order is different. */
function topologicalOrder(questions: readonly ClarificationQuestion[]): readonly ClarificationQuestion[] {
  const byId = new Map<string, ClarificationQuestion>();
  for (const q of questions) {
    if (byId.has(q.id)) return fail('INVALID_GRAPH', `Duplicate clarification question ID ${q.id}`);
    byId.set(q.id, q);
  }
  const ordered: ClarificationQuestion[] = [];
  const children = new Map<string, ClarificationQuestion[]>();
  for (const q of questions) {
    if (!q.dependsOn) {
      ordered.push(q);
      continue;
    }
    const { questionId, optionId } = q.dependsOn;
    const parent = byId.get(questionId);
    if (!parent?.options.some((option) => option.id === optionId)) {
      return fail('INVALID_GRAPH', `Question ${q.id} depends on unknown question or option ${questionId}=${optionId}`);
    }
    const siblings = children.get(questionId);
    if (siblings) siblings.push(q);
    else children.set(questionId, [q]);
  }
  // Array iteration also visits the children appended below.
  for (const question of ordered) {
    for (const child of children.get(question.id) ?? []) ordered.push(child);
  }
  if (ordered.length !== questions.length) return fail('INVALID_GRAPH', 'Question dependencies contain a cycle');
  return ordered;
}

export function parseClarificationQuestions(input: unknown): readonly ClarificationQuestion[] {
  const questions = Array.from(readArray(input, 'questions'), (value, i) => parseQuestion(value, `questions[${i}]`));
  topologicalOrder(questions);
  return questions;
}

export function createClarificationSnapshot(
  tier: ClarificationTier,
  revision: number,
  rawQuestions: unknown,
): ClarificationSnapshot {
  if (tier !== 2 && tier !== 3) return fail('INVALID_INPUT', 'Clarification tier must be 2 or 3');
  if (!Number.isSafeInteger(revision) || revision < 0) {
    return fail('INVALID_INPUT', 'Clarification revision must be a nonnegative safe integer');
  }
  const questions = parseClarificationQuestions(rawQuestions);
  if (tier === 2 && questions.some((q) => q.dependsOn)) {
    return fail('INVALID_GRAPH', 'Tier 2 clarification does not support question dependencies');
  }
  return { version: 1, tier, revision: revision === 0 ? 0 : revision, status: 'open', questions, rounds: [] };
}

export function getClarificationProgress(snapshot: ClarificationSnapshot): ClarificationProgress {
  const receipts = snapshot.rounds.flatMap((round) => round.answers);
  const selected = new Map(receipts.map((answer) => [answer.questionId, answer.optionId]));
  const excluded = new Map<string, ClarificationExcludedQuestion>();
  for (const question of topologicalOrder(snapshot.questions)) {
    const dependsOn = question.dependsOn;
    if (!dependsOn) continue;
    const { questionId, optionId } = dependsOn;
    const selectedOptionId = selected.get(questionId);
    if (excluded.has(questionId)) {
      excluded.set(question.id, { questionId: question.id, dependsOn, reason: 'dependency_excluded' });
    } else if (selectedOptionId !== undefined && selectedOptionId !== optionId) {
      excluded.set(question.id, { questionId: question.id, dependsOn, reason: 'option_not_selected', selectedOptionId });
    }
  }
  const status = {
    receipts,
    excluded: [...excluded.values()],
    roundsUsed: snapshot.rounds.length,
    questionsShown: snapshot.rounds.reduce((count, round) => count + round.questions.length, 0),
  };
  if (snapshot.status === 'closed') return { ...status, kind: 'closed' };

  const round = snapshot.rounds.at(-1);
  if (round?.status === 'issued') {
    return { ...status, kind: 'pending', round, unansweredQuestions: round.questions.filter((q) => !selected.has(q.id)) };
  }

  const questions = snapshot.questions.filter((q) =>
    !selected.has(q.id) && !excluded.has(q.id) && (
      !q.dependsOn || selected.get(q.dependsOn.questionId) === q.dependsOn.optionId
    ),
  );
  if (questions.length === 0) {
    return { ...status, kind: 'resolved', reason: snapshot.questions.length === 0 ? 'no_questions' : 'answered' };
  }
  const budget = budgets[snapshot.tier];
  if (status.roundsUsed >= budget.rounds) return { ...status, kind: 'over_budget', reason: 'round_limit', questions };
  if (status.questionsShown + questions.length > budget.questions) {
    return { ...status, kind: 'over_budget', reason: 'question_limit', questions };
  }
  return { ...status, kind: 'ready', questions };
}

/** Reserve every currently eligible blocker together before attempting any dispatch. */
export function issueClarificationRound(snapshot: ClarificationSnapshot): ClarificationSnapshot {
  const progress = getClarificationProgress(snapshot);
  switch (progress.kind) {
    case 'ready': {
      const round: ClarificationRound = {
        id: `r${snapshot.revision}-${progress.roundsUsed + 1}`,
        status: 'issued',
        questions: progress.questions,
        answers: [],
      };
      return { ...snapshot, rounds: [...snapshot.rounds, round] };
    }
    case 'pending': return fail('ROUND_PENDING', 'The current clarification round is still awaiting answers');
    case 'closed': return fail('ALREADY_CLOSED', 'Clarification is already closed');
    case 'resolved': return fail('NO_QUESTIONS', 'There are no blocking questions to issue');
    case 'over_budget': return fail('OVER_BUDGET', `Clarification ${progress.reason} exceeded: ${progress.questions.map((q) => q.id).join(', ')}`);
  }
}

/** Accept only nonempty explicit selections for the latest round; do not infer skipped choices. */
export function answerClarificationRound(
  snapshot: ClarificationSnapshot,
  roundId: string,
  rawAnswers: unknown,
): ClarificationSnapshot {
  const round = snapshot.rounds.at(-1);
  if (!round || round.id !== roundId) return fail('STALE_ROUND', 'The clarification round is not current');
  const replies = readArray(rawAnswers, 'answers', 'INVALID_ANSWER');
  if (replies.length === 0) return fail('INVALID_ANSWER', 'At least one explicit clarification answer is required');
  const shown = new Map(round.questions.map((q) => [q.id, q]));
  const answers = new Map(round.answers.map((answer) => [answer.questionId, answer]));
  const seen = new Set<string>();
  for (const [index, value] of replies.entries()) {
    const answer = parseSelection(value, `answers[${index}]`, 'INVALID_ANSWER');
    const { questionId, optionId } = answer;
    if (seen.has(questionId) || !shown.get(questionId)?.options.some((option) => option.id === optionId)) {
      return fail('INVALID_ANSWER', `Invalid or duplicate selection ${questionId}=${optionId} for round ${roundId}`);
    }
    seen.add(questionId);
    const previous = answers.get(questionId);
    if (previous && previous.optionId !== optionId) {
      return fail('CONFLICTING_ANSWER', `Question ${questionId} already has an explicit answer`);
    }
    if (!previous) answers.set(questionId, answer);
  }
  if (answers.size === round.answers.length) return snapshot;
  if (round.status !== 'issued') return fail('STALE_ROUND', 'The clarification round is no longer awaiting answers');

  const nextRound: ClarificationRound = {
    ...round,
    status: answers.size === round.questions.length ? 'answered' : 'issued',
    answers: round.questions.flatMap(({ id }) => {
      const answer = answers.get(id);
      return answer ? [answer] : [];
    }),
  };
  return { ...snapshot, rounds: [...snapshot.rounds.slice(0, -1), nextRound] };
}

/** Close only a verified resolution. Zero-question revisions close with no manufactured round. */
export function closeClarification(snapshot: ClarificationSnapshot): ClarificationSnapshot {
  const progress = getClarificationProgress(snapshot);
  if (progress.kind === 'closed') return snapshot;
  if (progress.kind === 'over_budget') return fail('OVER_BUDGET', 'Clarification has blockers beyond the revision budget');
  if (progress.kind !== 'resolved') return fail('UNRESOLVED', 'Clarification still has unanswered blocking questions');
  return { ...snapshot, status: 'closed', rounds: snapshot.rounds.map((round) => ({ ...round, status: 'closed' })) };
}

/**
 * Rehydrate a JSON snapshot by replaying its decisions through the same transitions.
 * No declared status can substitute for valid rounds, answers or closure.
 */
export function parseClarificationSnapshot(input: unknown): ClarificationSnapshot {
  try {
    const raw = record(input, ['version', 'tier', 'revision', 'status', 'questions', 'rounds'], 'snapshot');
    if (raw.version !== 1 || (raw.tier !== 2 && raw.tier !== 3) || typeof raw.revision !== 'number' || (
      raw.status !== 'open' && raw.status !== 'closed'
    )) return fail('INVALID_SNAPSHOT', 'Unknown clarification snapshot version, tier, revision, or status');
    let state = createClarificationSnapshot(raw.tier, raw.revision, raw.questions);
    const rawRounds = readArray(raw.rounds, 'rounds');
    if (rawRounds.length > budgets[state.tier].rounds) return fail('INVALID_SNAPSHOT', 'Too many clarification rounds');
    for (const [index, value] of rawRounds.entries()) {
      const path = `rounds[${index}]`;
      const rawRound = record(value, ['id', 'status', 'questions', 'answers'], path);
      state = issueClarificationRound(state);
      const expectedRound = state.rounds.at(-1);
      const questions = Array.from(readArray(rawRound.questions, `${path}.questions`), (q, i) => parseQuestion(q, `${path}.questions[${i}]`));
      if (!expectedRound || rawRound.id !== expectedRound.id || JSON.stringify(questions) !== JSON.stringify(expectedRound.questions)) {
        return fail('INVALID_SNAPSHOT', `${path} does not match the round eligible for this revision`);
      }
      const answers = readArray(rawRound.answers, `${path}.answers`);
      if (answers.length > 0) state = answerClarificationRound(state, expectedRound.id, answers);
      const liveStatus = state.rounds.at(-1)?.status;
      const expectedStatus = raw.status === 'closed' && liveStatus === 'answered' ? 'closed' : liveStatus;
      if (rawRound.status !== expectedStatus) return fail('INVALID_SNAPSHOT', `${path}.status does not match its verified answers`);
    }
    return raw.status === 'closed' ? closeClarification(state) : state;
  } catch (error) {
    if (error instanceof ClarificationProtocolError && error.code !== 'INVALID_SNAPSHOT') {
      return fail('INVALID_SNAPSHOT', error.message);
    }
    throw error;
  }
}
