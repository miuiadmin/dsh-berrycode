import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptNativeClarification,
  acceptTextClarification,
  advanceClarification,
  isApprovedClarificationCard,
  openClarification,
  readClarification,
} from '../src/tiered-clarification.js';

const stores: SqliteStateStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function create(tier: 2 | 3 = 3, runId = 'run-clarification') {
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  stores.push(store);
  const run = store.createRun({
    runId, workspaceRoot: '/example', ownerSessionId: 'root', ownerPid: process.pid, leaseMs: 60_000,
    tier, state: 'SCOPING', originalObjective: 'Change the login boundary', baseCommitSha: '0'.repeat(40),
  });
  return { store, run };
}

const question = {
  id: 'Q1', header: 'Login', question: 'Must callers use SSO?', recommendedOptionId: 'A',
  options: [
    { id: 'A', label: 'Keep both modes', description: 'Preserve compatibility' },
    { id: 'B', label: 'SSO only', description: 'Requires a migration' },
  ],
};

const dependent = {
  ...question, id: 'Q2', question: 'How should old accounts be linked?',
  dependsOn: { questionId: 'Q1', optionId: 'B' },
};

describe('host-owned clarification', () => {
  it('locks a clear T2 check without questions or the UltraCode completion bit', () => {
    const rc = create(2);
    expect(openClarification(rc, [], { kind: 'local', evidence: ['Existing callers specify behavior'] })).toMatchObject({
      status: 'closed', roundsUsed: 0, questionsShown: 0,
    });
    expect(readClarification(rc)?.snapshot.status).toBe('closed');
    expect(rc.store.runInShortTx((tx) => tx.getRun(rc.run.runId))?.ultracodeClarified).toBe(false);
  });

  it('binds text replies to the owned run and to the branch they open', () => {
    const rc = create();
    const other = create(3, 'another-run');
    const proof = { kind: 'workflow', workflowId: 'wf-preflight' } as const;
    const first = openClarification(rc, [question, dependent], proof);
    openClarification(other, [question], proof);
    expect(first.status).toBe('awaiting');
    if (first.status !== 'awaiting') throw new Error('missing first round');
    const reply = { sessionId: 'root', roundId: first.roundId, selections: [{ questionId: 'Q1', optionId: 'B' }] };
    expect(acceptTextClarification(other, reply)).toBeNull();
    expect(acceptTextClarification(rc, { ...reply, sessionId: 'child' })).toBeNull();
    expect(acceptTextClarification(rc, reply)).toMatchObject({ status: 'record' });
    const later = advanceClarification(rc);
    expect(later).toMatchObject({ status: 'awaiting', questions: [{ id: 'Q2' }] });
    expect(acceptTextClarification(rc, reply)).toBeNull();
  });

  it('requires a matching native card and creates CLAR from the actual selection', () => {
    const rc = create();
    const first = openClarification(rc, [question, dependent], { kind: 'workflow', workflowId: 'wf-preflight' });
    if (first.status !== 'awaiting') throw new Error('missing first round');
    const [cardQuestion] = first.nativeRequest.questions;
    if (!cardQuestion) throw new Error('missing first question');
    expect(isApprovedClarificationCard(rc, 'root', [cardQuestion])).toBe(true);
    expect(isApprovedClarificationCard(rc, 'child', [cardQuestion])).toBe(false);
    expect(isApprovedClarificationCard(rc, 'root', [{ ...cardQuestion, question: 'Unrelated?' }])).toBe(false);
    const receipt = {
      sessionId: 'root', callId: 'call-1', toolName: 'ask_user_question', questions: [cardQuestion],
      answers: [{ questionId: cardQuestion.id, selected: [cardQuestion.options[0]!.label] }],
    };
    expect(acceptNativeClarification(rc, { ...receipt, questions: [{ ...cardQuestion, question: 'Unrelated?' }] })).toBeNull();
    expect(acceptNativeClarification(rc, { ...receipt, answers: [] })).toBeNull();
    expect(acceptNativeClarification(rc, receipt)).toMatchObject({ status: 'record' });
    expect(advanceClarification(rc)).toMatchObject({ status: 'closed', questionsShown: 1 });
    const reqs = rc.store.runInShortTx((tx) => tx.listRequirements(rc.run.runId));
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({ kind: 'CLAR', statement: 'Must callers use SSO? — Keep both modes' });
  });
});
