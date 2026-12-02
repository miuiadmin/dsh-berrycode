import { describe, expect, it } from 'vitest';
import { BerrycodeRuntimeState, recordContextPressureHandoff } from '../src/index.js';

describe('context pressure handoff latch', () => {
  it('writes one checkpoint per run per compaction epoch', () => {
    const state = new BerrycodeRuntimeState();
    const events: string[] = [];
    const store = {
      runInShortTx: <T>(fn: (tx: { appendEvent: (r: string, k: string, p: string) => string }) => T): T =>
        fn({ appendEvent: (_r, k) => (events.push(k), 'h') }) ,
    } as unknown as Parameters<typeof recordContextPressureHandoff>[1];
    expect(recordContextPressureHandoff(state, store, 'r1', 0.8, 0.7)).toBe(true);
    expect(recordContextPressureHandoff(state, store, 'r1', 0.9, 0.7)).toBe(false);
    expect(recordContextPressureHandoff(state, store, 'r1', 0.5, 0.7)).toBe(false);
    expect(events).toEqual(['checkpoint']);
    state.contextPressureLatched.delete('r1'); // what onCompactionEnd does
    expect(recordContextPressureHandoff(state, store, 'r1', 0.8, 0.7)).toBe(true);
    expect(events).toEqual(['checkpoint', 'checkpoint']);
  });
});
