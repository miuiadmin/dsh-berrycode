import { describe, expect, it } from 'vitest';
import {
  answerClarificationRound,
  ClarificationProtocolError,
  closeClarification,
  createClarificationSnapshot,
  getClarificationProgress,
  issueClarificationRound,
  parseClarificationQuestions,
  parseClarificationSnapshot,
} from '../src/clarification-protocol.js';
import type {
  ClarificationDependency,
  ClarificationQuestion,
  ClarificationSnapshot,
} from '../src/clarification-protocol.js';

function question(id: string, dependsOn?: ClarificationDependency): ClarificationQuestion {
  return {
    id,
    header: 'Decision for ' + id,
    question: 'What is required for ' + id + '?',
    options: [
      { id: 'A', label: 'Preserve', description: 'Retain compatibility with the existing interface.' },
      { id: 'B', label: 'Replace', description: 'Require clients to migrate to the new interface.' },
    ],
    recommendedOptionId: 'A',
    ...(dependsOn ? { dependsOn } : {}),
  };
}

function select(questionId: string, optionId = 'A') {
  return { questionId, optionId };
}

function answer(snapshot: ClarificationSnapshot, ...selections: ClarificationDependency[]) {
  const round = snapshot.rounds.at(-1);
  if (!round) throw new Error('Test fixture has no round');
  return answerClarificationRound(snapshot, round.id, selections);
}

function canonicalRoundTrip(snapshot: ClarificationSnapshot) {
  const serialized = JSON.stringify(snapshot);
  const restored = parseClarificationSnapshot(JSON.parse(serialized));
  expect(JSON.stringify(restored)).toBe(serialized);
  return restored;
}

function expectCode(run: () => unknown, code: string) {
  expect(run).toThrow(ClarificationProtocolError);
  expect(run).toThrow(expect.objectContaining({ code }));
}

const guardBudget = (snapshot: ClarificationSnapshot) => {
  expectCode(() => issueClarificationRound(snapshot), 'OVER_BUDGET');
  expectCode(() => closeClarification(snapshot), 'OVER_BUDGET');
  expect(snapshot.status).toBe('open');
  canonicalRoundTrip(snapshot);
};

describe('clarification protocol', () => {
  it.each([2, 3] as const)('T%i distinguishes no questions from an explicit, round-free close', (tier) => {
    const initial = canonicalRoundTrip(createClarificationSnapshot(tier, 0, []));
    expect(getClarificationProgress(initial)).toEqual({
      kind: 'resolved', reason: 'no_questions', roundsUsed: 0, questionsShown: 0, receipts: [], excluded: [],
    });
    expectCode(() => issueClarificationRound(initial), 'NO_QUESTIONS');
    expectCode(() => answerClarificationRound(initial, 'r0-1', []), 'STALE_ROUND');
    expect(initial.status).toBe('open');

    const closed = canonicalRoundTrip(closeClarification(initial));
    expect(getClarificationProgress(closed)).toMatchObject({ kind: 'closed', receipts: [], questionsShown: 0 });
    expect(closed.rounds).toEqual([]);
    expect(closeClarification(closed)).toBe(closed);
    expectCode(() => issueClarificationRound(closed), 'ALREADY_CLOSED');
  });

  it('puts independent questions together and retains partial explicit receipts without advancing', () => {
    const api = question('API');
    const data = question('Data');
    const telemetry = question('Telemetry', select('API', 'B'));
    const initial = createClarificationSnapshot(3, 18, [telemetry, api, data]);
    expect(getClarificationProgress(initial)).toMatchObject({ kind: 'ready', questions: [api, data] });
    expectCode(() => closeClarification(initial), 'UNRESOLVED');
    const issued = canonicalRoundTrip(issueClarificationRound(initial));
    expect(issued.rounds).toEqual([{ id: 'r18-1', status: 'issued', questions: [api, data], answers: [] }]);
    const partial = canonicalRoundTrip(answer(issued, select('API', 'B')));
    expect(getClarificationProgress(partial)).toMatchObject({
      kind: 'pending', round: { id: 'r18-1', status: 'issued' }, unansweredQuestions: [data],
      questionsShown: 2, roundsUsed: 1, receipts: [select('API', 'B')],
    });
    expect(answer(partial, select('API', 'B'))).toBe(partial);
    expectCode(() => answer(partial, select('API')), 'CONFLICTING_ANSWER');
    expectCode(() => answer(partial, select('Telemetry')), 'INVALID_ANSWER');
    expectCode(() => issueClarificationRound(partial), 'ROUND_PENDING');
    expectCode(() => closeClarification(partial), 'UNRESOLVED');
    expect(issued.rounds[0]?.answers).toEqual([]);

    const firstAnswered = canonicalRoundTrip(answer(partial, select('Data')));
    expect(firstAnswered.rounds[0]?.status).toBe('answered');
    expect(getClarificationProgress(firstAnswered)).toMatchObject({
      kind: 'ready', questions: [telemetry], receipts: [select('API', 'B'), select('Data')],
    });
    expectCode(() => closeClarification(firstAnswered), 'UNRESOLVED');

    const second = canonicalRoundTrip(issueClarificationRound(firstAnswered));
    expect(second.rounds[1]).toMatchObject({ id: 'r18-2', status: 'issued', questions: [telemetry] });
    expectCode(() => answerClarificationRound(second, 'r18-1', [select('API', 'B')]), 'STALE_ROUND');
    expectCode(() => answerClarificationRound(second, 'r17-2', [select('Telemetry')]), 'STALE_ROUND');
    const answered = answer(second, select('Telemetry', 'B'));
    expect(getClarificationProgress(answered)).toMatchObject({
      kind: 'resolved', reason: 'answered', receipts: [select('API', 'B'), select('Data'), select('Telemetry', 'B')],
    });
    expect(answered.status).toBe('open');
    const closed = canonicalRoundTrip(closeClarification(answered));
    expect(closed.rounds.map((round) => round.status)).toEqual(['closed', 'closed']);
    expect(answer(closed, select('Telemetry', 'B'))).toBe(closed);
    expectCode(() => answer(closed, select('Telemetry')), 'CONFLICTING_ANSWER');
  });

  it('omits unselected branches and their descendants without charging their budget', () => {
    const migration = question('Migration');
    const retained = question('Retained', select('Migration'));
    const rewritten = question('Rewritten', select('Migration', 'B'));
    const followup = question('Followup', select('Rewritten'));
    const graph = [followup, retained, migration, rewritten];
    const first = issueClarificationRound(createClarificationSnapshot(3, 5, graph));
    const selected = answer(first, select('Migration'));
    expect(getClarificationProgress(selected)).toMatchObject({
      kind: 'ready', questions: [retained], questionsShown: 1,
      excluded: [
        { questionId: 'Rewritten', dependsOn: select('Migration', 'B'), reason: 'option_not_selected', selectedOptionId: 'A' },
        { questionId: 'Followup', dependsOn: select('Rewritten'), reason: 'dependency_excluded' },
      ],
    });
    const second = issueClarificationRound(selected);
    expectCode(() => answer(second, select('Rewritten')), 'INVALID_ANSWER');
    const closed = closeClarification(answer(second, select('Retained')));
    expect(getClarificationProgress(closed)).toMatchObject({ kind: 'closed', questionsShown: 2, roundsUsed: 2 });

    const alternate = issueClarificationRound(answer(first, select('Migration', 'B')));
    expect(alternate.rounds[1]?.questions).toEqual([rewritten]);
    const third = issueClarificationRound(answer(alternate, select('Rewritten')));
    expect(third.rounds[2]?.questions).toEqual([followup]);
    expect(getClarificationProgress(closeClarification(answer(third, select('Followup'))))).toMatchObject({
      kind: 'closed', questionsShown: 3, roundsUsed: 3,
    });
  });

  it('rejects skipped, guessed, mislabeled, duplicate and mixed-validity submissions atomically', () => {
    const issued = issueClarificationRound(createClarificationSnapshot(2, 1, [question('Usage'), question('API')]));
    const invalid: unknown[] = [
      [], undefined, null, { answers: [select('Usage')] },
      [{ questionId: 'Usage' }], [{ questionId: 'Usage', optionId: null }],
      [{ questionId: 'Usage', optionId: 'A', skipped: true }],
      [{ questionId: 'Usage', answer: 'A' }],
      [select('Usage', 'Preserve')], [select('Usage', 'a')], [select('Usage', 'C')], [select('Unknown')],
      [select('Usage'), select('Usage')], [select('Usage'), select('API', 'NoSuchOption')],
    ];
    for (const reply of invalid) {
      expectCode(() => answerClarificationRound(issued, 'r1-1', reply), 'INVALID_ANSWER');
      expect(getClarificationProgress(issued)).toMatchObject({ kind: 'pending', receipts: [] });
    }
    const complete = answer(issued, select('Usage', 'B'), select('API'));
    expect(getClarificationProgress(complete)).toMatchObject({ kind: 'resolved', reason: 'answered' });
    expect(getClarificationProgress(closeClarification(complete))).toMatchObject({
      kind: 'closed', roundsUsed: 1, questionsShown: 2,
    });
  });

  it('validates required graph fields, stable IDs, recommendations and exact dependencies', () => {
    const api = question('API');
    expect(parseClarificationQuestions([api])).toEqual([api]);
    const malformed: unknown[] = [
      undefined, null, {}, [null], [{ ...api, id: ' Q1' }], [{ ...api, id: 'Q.1' }],
      [{ ...api, id: 'A'.repeat(65) }], [{ ...api, header: ' ' }], [{ ...api, question: false }],
      [{ ...api, multi_select: false }], [{ ...api, options: [] }],
      [{ ...api, options: [{ id: 'A', label: 'Preserve' }] }],
      [{ ...api, options: [{ id: 'A', label: '', description: 'Save it' }] }],
      [{ ...api, options: [api.options[0], api.options[0]] }],
      [{ ...api, recommendedOptionId: 'Preserve' }], [{ ...api, recommendedOptionId: undefined }],
    ];
    for (const bad of malformed) expectCode(() => parseClarificationQuestions(bad), 'INVALID_INPUT');
    for (const graph of [
      [api, api], [question('Q1', select('Other'))], [api, question('Q1', select('API', 'Unknown'))],
      [question('Q1', select('Q1'))], [question('Q1', select('Q2')), question('Q2', select('Q1')), api],
      [{ ...api, dependsOn: { questionId: 'Q1' } }],
    ]) {
      expectCode(() => parseClarificationQuestions(graph), 'INVALID_GRAPH');
    }
    expectCode(() => createClarificationSnapshot(2, 1, [api, question('Q1', select('API'))]), 'INVALID_GRAPH');
    expectCode(() => createClarificationSnapshot(2, -1, []), 'INVALID_INPUT');
    expectCode(() => createClarificationSnapshot(3, Infinity, []), 'INVALID_INPUT');
  });

  it('retains all over-budget independent questions instead of truncating to fill a round', () => {
    const tooManyT2 = [question('Q1'), question('Q2'), question('Q3')];
    const t2 = createClarificationSnapshot(2, 0, tooManyT2);
    expect(getClarificationProgress(t2)).toMatchObject({
      kind: 'over_budget', reason: 'question_limit', questionsShown: 0, roundsUsed: 0, questions: tooManyT2,
    });
    guardBudget(t2);

    const roots = Array.from({ length: 5 }, (_, index) => question('Root-' + index));
    const children = Array.from({ length: 4 }, (_, index) => question('Child-' + index, select('Root-0')));
    const t3 = answer(issueClarificationRound(createClarificationSnapshot(3, 1, [...roots, ...children])),
      ...roots.map((question) => select(question.id)));
    expect(getClarificationProgress(t3)).toMatchObject({
      kind: 'over_budget', reason: 'question_limit', questionsShown: 5, roundsUsed: 1, questions: children,
    });
    guardBudget(t3);
  });

  it('allows more than eight candidates when excluded branches leave only eight shown', () => {
    const parent = question('Parent');
    const active = Array.from({ length: 7 }, (_, index) => question('Active-' + index, select('Parent')));
    const other = Array.from({ length: 7 }, (_, index) => question('Exclude-' + index, select('Parent', 'B')));
    const initial = createClarificationSnapshot(3, 1, [parent, ...active, ...other]);
    const second = issueClarificationRound(answer(issueClarificationRound(initial), select('Parent')));
    expect(second.rounds[1]?.questions).toEqual(active);
    const closed = canonicalRoundTrip(closeClarification(answer(second, ...active.map((question) => select(question.id)))));
    expect(getClarificationProgress(closed)).toMatchObject({
      kind: 'closed', roundsUsed: 2, questionsShown: 8, excluded: other.map((question) => expect.objectContaining({
        questionId: question.id, reason: 'option_not_selected', selectedOptionId: 'A',
      })),
    });
  });

  it('leaves a newly unlocked blocker after the maximum of three rounds', () => {
    let snapshot = createClarificationSnapshot(3, 1, [
      question('Q1'), question('Q2', select('Q1')), question('Q3', select('Q2')), question('Q4', select('Q3')),
    ]);
    for (const id of ['Q1', 'Q2', 'Q3']) snapshot = answer(issueClarificationRound(snapshot), select(id));
    expect(getClarificationProgress(snapshot)).toMatchObject({
      kind: 'over_budget', reason: 'round_limit', questions: [question('Q4', select('Q3'))], roundsUsed: 3, questionsShown: 3,
    });
    guardBudget(snapshot);
  });

  it('emits the same stable JSON regardless of valid reply order', () => {
    const issued = issueClarificationRound(createClarificationSnapshot(2, 0, [question('First'), question('Second')]));
    const batch = answer(issued, select('First', 'B'), select('Second'));
    const outOfOrder = answer(answer(issued, select('Second')), select('Second'), select('First', 'B'));
    expect(JSON.stringify(batch)).toBe(JSON.stringify(outOfOrder));
    const rebuilt = parseClarificationSnapshot({
      ...batch, rounds: batch.rounds.map((round) => ({ ...round, answers: [...round.answers].reverse() })),
    });
    expect(JSON.stringify(rebuilt)).toBe(JSON.stringify(batch));
  });

  it('rejects fake closures, tampered disclosures, skipped rounds, and invalid persisted decisions', () => {
    const root = question('Root');
    const branch = question('Branch', select('Root'));
    const initial = createClarificationSnapshot(3, 2, [root, branch]);
    const issued = issueClarificationRound(initial);
    const complete = issueClarificationRound(answer(issued, select('Root')));
    const first = complete.rounds[0];
    const second = complete.rounds[1];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    for (const tampered of [
      {}, [], { ...initial, version: 2 }, { ...initial, rounds: undefined },
      { ...initial, status: 'closed' }, { ...issued, status: 'closed' },
      { ...issued, rounds: [{ ...first, status: 'closed' }] },
      { ...issued, rounds: [{ ...first, status: 'issued', questions: [] }] },
      { ...issued, rounds: [{ ...first, status: 'issued', questions: [branch] }] },
      { ...issued, rounds: [{ ...first, status: 'issued', questions: [{ ...root, header: 'Modified' }] }] },
      { ...issued, rounds: [{ ...first, id: 'r3-1' }] },
      { ...complete, rounds: [{ ...first, answers: [], status: 'issued' }, second] },
      { ...complete, rounds: [{ ...first, answers: [select('Root', 'B')] }, second] },
      { ...complete, rounds: [{ ...first, answers: [select('Root', 'C')] }, second] },
      { ...complete, rounds: [first, { ...second, status: 'answered' }] },
    ]) expectCode(() => parseClarificationSnapshot(tampered), 'INVALID_SNAPSHOT');
  });
});
