/**
 * R5 residual of R4-G2: scheduler / session-detaching commands (at, batch, crontab, launchctl, screen, tmux)
 * must be denied in a foreground dispatch of an active run — they outlive the dispatch, so the
 * write lands after reconcile. Command position only: `grep at file`, `echo screen` stay allowed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { detectDetachedJob } from '@berrycode/core';
import { settleBackgroundJobs, wrapToolExecution } from '../src/bridges/firewall-post-exec.js';
import { LOCKED_OK, cleanupHarness, lockedFile, read, setupActiveRun, sleep } from './r5-harness.js';

afterEach(cleanupHarness);

const PWN = 'sleep 0.3; echo PWN > tests/locked.test.ts';
const schedulers: readonly (readonly [string, string])[] = [
  ['at now', `echo "${PWN}" | at now`],
  ['batch', `echo "${PWN}" | batch`],
  ['atq-style at -f', `at -f job.sh now`],
  ['crontab file', `crontab cron.txt`],
  ['crontab - (stdin)', `echo "* * * * * ${PWN}" | crontab -`],
  ['launchctl load', `launchctl load ~/Library/LaunchAgents/com.pwn.plist`],
  ['launchctl submit', `launchctl submit -l com.pwn -- /bin/sh -c '${PWN}'`],
  ['screen -dm', `screen -dm sh -c '${PWN}'`],
  ['tmux new -d', `tmux new-session -d 'sh -c "${PWN}"'`],
  ['/usr/bin/at', `/usr/bin/at -f job.sh now`],
  ['env-wrapped screen', `env TERM=x screen -dm sh -c '${PWN}'`],
  ['assignment-prefixed tmux', `TMUX= tmux new -d`],
  ['sudo launchctl', `sudo launchctl list`],
];

const benign: readonly (readonly [string, string])[] = [
  ['grep at a file', 'grep at src/app.ts'],
  ['echo screen', 'echo screen'],
  ['echo tmux word', 'echo "tmux is great"'],
  ['path containing at', 'cat src/feature-attach.ts'],
  ['tea command', 'tea -v'],
  ['bare nohup is synchronous (R4 pinned allowed)', 'nohup sh -c "echo x > src/nohup.ts"'],
  ['crontab as an argument', 'cat docs/crontab.md'],
  ['screen in a path', 'ls src/screen'],
  ['git commit -m', 'git commit -m "at the boundary"'],
];

describe('R5 — scheduler-type detachment (R4-G2 residual), lexical gate', () => {
  it.each(schedulers)('RED: detectDetachedJob flags %s', (_label, cmd) => {
    expect(detectDetachedJob(cmd)).not.toBeNull();
  });

  it.each(schedulers)('RED→GREEN: %s is denied before execution with run_in_background guidance', async (_label, cmd) => {
    const h = setupActiveRun();
    const dec = await h.pre('bash', { command: cmd });
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toMatch(/R2_OUT_OF_LEASE/);
    expect(dec?.reason).toMatch(/run_in_background: true/);
  });

  it.each(benign)('not flagged: %s', async (label, cmd) => {
    expect(detectDetachedJob(cmd), label).toBeNull();
    const h = setupActiveRun();
    const dec = await h.pre('bash', { command: cmd });
    expect(dec?.kind === 'deny' ? dec.reason : 'allowed', label).not.toMatch(/R2_OUT_OF_LEASE/);
  });

  it('RED→GREEN: a real `at`-scheduled writer reaching wrapToolExecution directly never lands', async () => {
    const h = setupActiveRun();
    const res = await wrapToolExecution(h.exec('bash', { command: `echo "${PWN}" | at now` }), async () => {
      throw new Error('must not dispatch');
    }, h.deps);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/R2_OUT_OF_LEASE/);
    await sleep(700);
    expect(read(lockedFile(h))).toBe(LOCKED_OK);
  }, 10_000);

  it('run_in_background: true keeps working for the same commands (registered writer, settled by job/settled)', async () => {
    const h = setupActiveRun();
    const dec = await h.pre('bash', { command: `at -f job.sh now`, run_in_background: true });
    expect(dec?.kind === 'deny' ? dec.reason : 'allowed').not.toMatch(/R2_OUT_OF_LEASE/);
    await settleBackgroundJobs(h.deps, [...(h.state.activeBackgroundWriters.get(h.runId) ?? [])]);
  });

  it('outside an active run the lexical gate does not fire (no run, no reconcile contract)', async () => {
    const h = setupActiveRun();
    h.store.updateRunFields(h.runId, { state: 'PAUSED', pauseReason: 'HUMAN_PAUSE' });
    const dec = await h.pre('bash', { command: 'echo screen' });
    expect(dec?.kind === 'deny' ? dec.reason : 'allowed').not.toMatch(/R2_OUT_OF_LEASE: foreground shell/);
  });
});
