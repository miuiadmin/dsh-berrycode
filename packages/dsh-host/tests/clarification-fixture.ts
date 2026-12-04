import type { SqliteStateStore } from '@berrycode/engines';
import { advanceClarification, openClarification, readClarification } from '../src/tiered-clarification.js';

/** Prepare a known-clear objective for tests of unrelated plan and oracle gates. */
export function seedClosedClarification(store: SqliteStateStore, runId: string): void {
  const run = store.runInShortTx((tx) => tx.getRun(runId));
  if (!run || run.state !== 'SCOPING' || (run.tier !== 2 && run.tier !== 3)) return;
  const rc = { store, run };
  if (readClarification(rc)) return;
  const proof = run.tier === 2
    ? { kind: 'local', evidence: ['Test fixture specifies every relevant contract'] }
    : { kind: 'workflow', workflowId: 'test-fixture-preflight' };
  const result = openClarification(rc, [], proof);
  if (result.status === 'record') advanceClarification(rc);
}
