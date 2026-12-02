import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  executeBerryCommand,
  recordRunWipBaseline,
  type StartRunHookArgs,
} from '../src/index.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function initRepo(): { repo: string; dshHome: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-start-hooks-'));
  temps.push(dir);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'T']);
  git(['config', 'user.email', 't@x.local']);
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return { repo, dshHome: join(dir, 'dsh') };
}

describe('V2-R03 StartRunHooks', () => {
  it('runs the shared start hook for a T2 /berry start and records the WIP baseline', async () => {
    const { repo, dshHome } = initRepo();
    writeFileSync(join(repo, 'a.ts'), 'export const a = 2; // pre-existing WIP\n');
    const state = new BerrycodeRuntimeState();
    const service = new BerrycodeServiceImpl(state);
    const calls: StartRunHookArgs[] = [];
    const ultra: string[] = [];
    const res = await executeBerryCommand(
      '/berry build feature',
      { sessionId: 's-t2', workspaceRoot: repo },
      {
        state,
        service,
        config: { dshHome },
        hooks: {
          onStartRun: async (args) => {
            calls.push(args);
            await recordRunWipBaseline(state, args.runId, args.sessionId);
          },
          onStartUltracode: ({ runId }) => {
            ultra.push(runId);
          },
        },
      },
    );
    expect(res.ok).toBe(true);
    const binding = state.sessionToRun.get('s-t2')!;
    expect(calls).toEqual([expect.objectContaining({ runId: binding.runId, tier: 2, sessionId: 's-t2' })]);
    expect(ultra).toEqual([]);
    expect(state.runWipBaselines.get(binding.runId)).toEqual(['a.ts']);
    state.stores.get(binding.workspaceRoot)?.close();
  });
});
