import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCompactBaseDiffStat,
  evaluateP2ReadEvidence,
  verifyEvidenceSymbolInWindow,
} from '../src/bridges/v2-assess-helpers.js';
import {
  preflightAttestationThresholds,
  runHostPreflightWorkflow,
  verifyEvidenceRefsOnDisk,
} from '../src/bridges/workflow-assess-gate.js';
import {
  ASSESSMENT_WORKFLOW_SCRIPT,
  PREFLIGHT_ROLE_SPECS,
  PREFLIGHT_WORKFLOW_SCRIPT,
} from '../src/bridges/workflow-templates.js';
import type { DshContext, DshSessionEvent, DshSubagentsService, DshWorkflowEngine } from '../src/dsh-types.js';
import { BerrycodeRuntimeState } from '../src/service.js';

const dirs: string[] = [];
const states: BerrycodeRuntimeState[] = [];

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (states.length > 0) states.pop()?.disposeAllStores();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mockHost() {
  const listeners: Array<(ev: DshSessionEvent) => void> = [];
  const services = new Map<string, unknown>();
  const ctx = {
    get: (n: string) => services.get(n),
    on: (event: string, fn: (ev: DshSessionEvent) => void) => {
      if (event !== 'session/event') return undefined;
      listeners.push(fn);
      return () => listeners.splice(listeners.indexOf(fn), 1);
    },
  } as unknown as DshContext;
  return { ctx, services, emit: (ev: DshSessionEvent) => listeners.forEach((fn) => fn(ev)) };
}

function seedState(repo: string): { state: BerrycodeRuntimeState; runId: string } {
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  states.push(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(repo, store);
  return { state, runId: 'run-pf-1' };
}

const PF_RESULT = { codebaseSummary: 'mapped', candidateRequirements: [], autoResolvedDecisions: [], blockingQuestions: [] };

function preflightEngine(host: { emit: (ev: DshSessionEvent) => void }, agentsStarted: number, readers: number): DshWorkflowEngine {
  return {
    start: async () => {
      for (let i = 0; i < readers; i += 1) {
        host.emit({ type: 'tool/executed', agentId: `pf-discovery-${i}`, toolName: 'read', payload: { callId: `c${i}` } });
      }
      return { id: 'wf-pf', agentsStarted, result: Promise.resolve(PF_RESULT) };
    },
  };
}

describe('P2 requiresReadEvidence role flag (V2-R09)', () => {
  it('declares preflight-synthesizer as the 4th preflight role with requiresReadEvidence=false', () => {
    expect(PREFLIGHT_ROLE_SPECS.map((r) => r.name)).toEqual([
      'codebase-mapper',
      'requirement-decomposer',
      'ambiguity-triager',
      'preflight-synthesizer',
    ]);
    expect(PREFLIGHT_ROLE_SPECS.find((r) => r.name === 'preflight-synthesizer')?.requiresReadEvidence).toBe(false);
    for (const r of PREFLIGHT_ROLE_SPECS) expect(PREFLIGHT_WORKFLOW_SCRIPT).toContain(`'${r.name}'`);
  });

  it('skips roles that do not require read evidence when counting readers', () => {
    const withRoles = evaluateP2ReadEvidence({
      minAgents: 4,
      roles: PREFLIGHT_ROLE_SPECS,
      readOnlyToolCalls: 3,
      perAgentReadCounts: [1, 1, 1, 0],
    });
    expect(withRoles.ok).toBe(true);
    const plain = evaluateP2ReadEvidence({ minAgents: 4, readOnlyToolCalls: 3, perAgentReadCounts: [1, 1, 1, 0] });
    expect(plain.ok).toBe(false);
    const tooFew = evaluateP2ReadEvidence({ minAgents: 4, roles: PREFLIGHT_ROLE_SPECS, readOnlyToolCalls: 2, perAgentReadCounts: [1, 1, 0, 0] });
    expect(tooFew.ok).toBe(false);
  });
});

describe('Preflight unified attestation (V2-R09)', () => {
  it('uses minAgents=4/minReadAgents=3 for workflow and 3/3 for subagent_fallback', () => {
    expect(preflightAttestationThresholds('workflow')).toMatchObject({ minAgents: 4, minReadAgents: 3 });
    expect(preflightAttestationThresholds('subagent_fallback')).toMatchObject({ minAgents: 3, minReadAgents: 3 });
  });

  it('accepts 4 agents with 3 discovery readers and rejects 3 agents or missing read evidence', async () => {
    const repo = tmp('berry-pf-');
    const cases: Array<[number, number, boolean]> = [
      [4, 3, true],
      [3, 3, false],
      [4, 2, false],
      [4, 0, false],
    ];
    for (const [agents, readers, ok] of cases) {
      const { state, runId } = seedState(repo);
      const host = mockHost();
      host.services.set('workflowEngine', preflightEngine(host, agents, readers));
      const out = await runHostPreflightWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, objective: 'x' });
      expect({ agents, readers, ok: out.ok }).toEqual({ agents, readers, ok });
      expect(state.preflightReceipts.has(runId)).toBe(ok);
      if (!out.ok) expect(out.errorCode).toBe('SHELL_WORKFLOW_REJECTED');
    }
  });

  it('subagent_fallback runs the 3 discovery roles and requires 3 readers', async () => {
    const repo = tmp('berry-pf-fb-');
    for (const readsPerRole of [1, 0]) {
      const { state, runId } = seedState(repo);
      const names: string[] = [];
      const host = mockHost();
      const sub: DshSubagentsService = {
        startActivation: async (opts: { readonly name?: string }) => {
          names.push(String(opts.name));
          if (readsPerRole) host.emit({ type: 'tool/executed', agentId: `sub-${opts.name}`, toolName: 'grep' });
          return { agentId: `sub-${opts.name}`, result: PF_RESULT };
        },
      } as DshSubagentsService;
      host.services.set('subagents', sub);
      const out = await runHostPreflightWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, objective: 'x' });
      expect(names.sort()).toEqual(['ambiguity-triager', 'codebase-mapper', 'requirement-decomposer']);
      expect(out.ok).toBe(readsPerRole === 1);
    }
  });
});

describe('P4 VERIFIED_100 requires evidenceSymbol (V2-R09)', () => {
  it('rejects a fake file:1 VERIFIED_100 with no evidenceSymbol', () => {
    const repo = tmp('berry-p4-');
    writeFileSync(join(repo, 'x.ts'), 'export const value = 1;\n', 'utf8');
    const fake = verifyEvidenceRefsOnDisk(repo, [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'x.ts:1', gap: '' }]);
    expect(fake.ok).toBe(false);
    expect(fake.failures.join(' ')).toContain('requires a literal evidenceSymbol');
    expect(verifyEvidenceSymbolInWindow(join(repo, 'x.ts'), 1, '   ', 'REQ-1')).toContain('requires');
    const real = verifyEvidenceRefsOnDisk(repo, [
      { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'x.ts:1', evidenceSymbol: 'value', gap: '' },
    ]);
    expect(real.ok).toBe(true);
    const partial = verifyEvidenceRefsOnDisk(repo, [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: '', gap: 'todo' }]);
    expect(partial.ok).toBe(true);
  });

  it('assessment schema requires evidenceSymbol and the prompt says VERIFIED_100 without it is rejected', () => {
    expect(ASSESSMENT_WORKFLOW_SCRIPT).toContain("required: ['reqId', 'status', 'evidenceRef', 'evidenceSymbol', 'gap']");
    expect(ASSESSMENT_WORKFLOW_SCRIPT).toContain('VERIFIED_100 without it is rejected');
  });
});

describe('compact BASE..HEAD change context (V2-R09)', () => {
  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  }

  it('lists committed, uncommitted and untracked changed files plus shortstat, within 600 B', async () => {
    const repo = tmp('berry-diff-');
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 't@t');
    git(repo, 'config', 'user.name', 't');
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src/a.ts'), 'export const a = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    const base = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(repo, 'src/b.ts'), 'export const b = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'next');
    writeFileSync(join(repo, 'src/a.ts'), 'export const a = 2;\n');
    writeFileSync(join(repo, 'src/new.ts'), 'export const n = 1;\n');

    const out = await buildCompactBaseDiffStat(repo, base);
    const lines = out.split('\n');
    expect(lines[0]).toMatch(/2 files changed/);
    expect(lines[0]).toContain('1 untracked');
    expect(lines).toContain('src/a.ts');
    expect(lines).toContain('src/b.ts');
    expect(lines).toContain('src/new.ts (untracked)');
    expect(out).not.toContain('|');

    for (let i = 0; i < 80; i += 1) writeFileSync(join(repo, `src/gen-${i}.ts`), `export const g${i} = ${i};\n`);
    const big = await buildCompactBaseDiffStat(repo, base);
    expect(Buffer.byteLength(big, 'utf8')).toBeLessThanOrEqual(600);
    expect(await buildCompactBaseDiffStat(repo, '')).toBe('');
  });
});
