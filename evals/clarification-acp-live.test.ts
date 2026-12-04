import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { harnessBudget } from '../examples/perf-budget.mjs';

const PLUGIN = fileURLToPath(new URL('../packages/dsh-host/lib/index.js', import.meta.url));
const NAME = 'berry-clarification-acp-test';
const budget = (ms: number) => Math.round(harnessBudget(ms));
const version = (() => {
  try { return execFileSync('dsh', ['--version'], { encoding: 'utf8', timeout: budget(8_000), stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return ''; }
})();

// Only the LLM is scripted. ACP, tool admission, BerryCode gates and SQLite writes
// all use the real DSH profile and compiled product. No network provider is used.
const FAKE_MODEL = String.raw`import { appendFileSync } from 'node:fs';
export const name = 'berry-acp-test-model';
export const inject = ['llm'];
const selection = (provider, id) => ({ provider, id, name: id });
const preflight = {
  action: 'preflight', evidence: ['README.md does not specify which mode is normative'],
  blockingQuestions: [{ id: 'Q1', header: 'Output mode', question: 'Which output mode must be documented?',
    recommendedOptionId: 'A', options: [
      { id: 'A', label: 'Compact', description: 'Use a compact default' },
      { id: 'B', label: 'Verbose', description: 'Include verbose usage details' },
    ] }],
};
function* textChunks(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}
function* callChunks(id, payload) {
  const name = 'berry_plan', args = JSON.stringify(payload);
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}
function logUser(options) {
  const messages = (options.messages ?? []).filter((item) => item.role === 'user');
  appendFileSync(process.env.BERRY_ACP_TEST_LOG, JSON.stringify(messages.flatMap((message) => message.content)) + '\n');
}
function lockPlan(reqId) {
  return { action: 'lock_plan',
    units: [
      { unitId: 'S-1', kind: 'slice', seq: 1, reqIds: [reqId] },
      { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: [reqId], allowedWriteGlobs: ['README.md'] },
    ],
    oracles: [{ oracleId: 'O-1', kind: 'unit', reqIds: [reqId], argv: ['node', '--test', 'readme.test.mjs'], lockedTestPaths: ['readme.test.mjs'] }],
  };
}
export function apply(ctx) {
  let step = 0, sentPremature = false, recorded = false, locked = false;
  ctx.llm.registerAdapter(['berry-acp-local'], {
    providerInfo: (id) => ({id, name: id}),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    listModels: async () => [selection('berry-acp-local', 'mock')],
    resolveModel: async (provider, id) => selection(provider, id),
    prepareCall(provider, id) { return Promise.resolve({ model: selection(provider, id), stream: this.stream.bind(this) }); },
    async *stream(options) {
      logUser(options);
      const wire = JSON.stringify(options.messages ?? []);
      const current = ++step;
      if (current === 1) return yield* callChunks('berry_start', { action: 'start', tier: 2, objective: 'Document the selected output mode' });
      if (current === 2) return yield* callChunks('berry_preflight', preflight);
      const example = /berry reply C[0-9a-f]+ Q1=A/.exec(wire)?.[0];
      if (current === 3) return yield* textChunks('Which output mode must be documented? Reply using ' + example);
      if (!sentPremature && wire.includes('This is a second line.')) {
        sentPremature = true;
        return yield* callChunks('berry_premature_lock', { action: 'lock_plan' });
      }
      if (!recorded && wire.includes('The host recorded an authenticated clarification reply')) {
        recorded = true;
        return yield* callChunks('berry_record', { action: 'record_clarification' });
      }
      const reqId = /CLAR-run-[a-z0-9]+-1-Q1/.exec(wire)?.[0];
      if (!locked && reqId) {
        locked = true;
        return yield* callChunks('berry_lock', lockPlan(reqId));
      }
      yield* textChunks('Scripted planner ended this turn.');
    },
  });
}
`;

interface ToolBody {
  readonly ok: boolean;
  readonly action?: string;
  readonly runId?: string;
  readonly state?: string;
  readonly canAskUser?: boolean;
  readonly clarification?: { readonly status: string; readonly roundId: string; readonly textReplyExample: string };
  readonly code?: string;
  readonly detail?: string;
}

interface WireMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: { readonly update?: {
    readonly sessionUpdate?: string;
    readonly toolCallId?: string;
    readonly content?: ReadonlyArray<{ readonly type: string; readonly content?: { readonly type: string; readonly text?: string } }>;
  } };
  readonly result?: unknown;
  readonly error?: unknown;
}

function setup(root: string): { home: string; workspace: string; modelInputLog: string; env: NodeJS.ProcessEnv } {
  const home = join(root, 'dsh');
  const workspace = join(root, 'repo');
  const modelInputLog = join(root, 'model-input.jsonl');
  mkdirSync(home);
  mkdirSync(workspace);
  // Do not admit user-home configuration, user Git hooks or model credentials.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: root, USERPROFILE: root, TMPDIR: root,
    DSH_HOME: home, BERRY_ACP_TEST_LOG: modelInputLog, GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, env, stdio: 'pipe' });
  git('init');
  writeFileSync(join(workspace, 'README.md'), '# Output mode\n\nVerbose mode usage: include reasons.\n');
  writeFileSync(join(workspace, 'readme.test.mjs'), "import {readFileSync} from 'node:fs';\nimport {test} from 'node:test';\nimport assert from 'node:assert/strict';\ntest('documentation explains verbose usage', () => assert.match(readFileSync('README.md','utf8'), /Verbose mode usage/));\n");
  git('add', 'README.md', 'readme.test.mjs');
  git('-c', 'user.name=Berry Test', '-c', 'user.email=berry@example.invalid', 'commit', '-m', 'test fixture');
  execFileSync('dsh', ['--profile', NAME, '--from-default-profile', 'acp', '--dump-config'], { cwd: workspace, env, timeout: budget(12_000), stdio: 'pipe' });
  const modelPath = join(root, 'fake.mjs');
  writeFileSync(modelPath, FAKE_MODEL);
  writeFileSync(join(home, 'profiles', NAME, 'cordis.patch.yml'), [
    '- id: acp', '  config:', '    provider: berry-acp-local', '    model: mock', '- insert:',
    '    - id: berry-test-model', '      name: ' + JSON.stringify(modelPath),
    '    - id: dsh-berrycode', '      name: ' + JSON.stringify(PLUGIN), '',
  ].join('\n'));
  return { home, workspace, modelInputLog, env };
}

function launchAcp(cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn('dsh', ['--profile', NAME], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const updates: NonNullable<NonNullable<WireMessage['params']>['update']>[] = [];
  const requests = new Map<number, { resolve: (data: unknown) => void; reject: (error: Error) => void }>();
  const logs: string[] = [];
  let nextId = 0;
  const write = (value: unknown) => child.stdin.write(JSON.stringify(value) + '\n');
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => logs.push(chunk));
  const fail = (why: string) => {
    for (const p of requests.values()) p.reject(new Error(why + '\n' + logs.join('').slice(-4_000)));
    requests.clear();
  };
  createInterface({ input: child.stdout }).on('line', (line: string) => {
    let msg: WireMessage;
    try { msg = JSON.parse(line) as WireMessage; }
    catch { fail('Unexpected ACP stdout: ' + line); return; }
    if (msg.method) {
      if (msg.params?.update) updates.push(msg.params.update);
      if (msg.id !== undefined) {
        // The scripted planner does not need permissions or any client callback.
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unexpected ACP client request' } });
        fail('Unexpected ACP client request: ' + msg.method);
      }
      return;
    }
    if (msg.id === undefined) return;
    const pending = requests.get(msg.id);
    requests.delete(msg.id);
    if (msg.error) pending?.reject(new Error(JSON.stringify(msg.error) + '\n' + logs.join('').slice(-4_000)));
    else pending?.resolve(msg.result);
  });
  child.on('error', (error) => fail(error.message));
  child.stdin.on('error', (error) => fail(error.message));
  child.on('close', (code) => fail('ACP process closed: ' + String(code)));
  const deadline = setTimeout(() => { fail('ACP process deadline'); child.kill('SIGKILL'); }, budget(20_000));
  const close = once(child, 'close').catch(() => undefined);
  return {
    updates,
    request<T>(method: string, params: unknown): Promise<T> {
      const id = ++nextId;
      return new Promise<T>((resolve, reject) => {
        requests.set(id, { resolve: (data) => resolve(data as T), reject });
        write({ jsonrpc: '2.0', id, method, params });
      });
    },
    async stop() {
      child.stdin.end();
      try { await close; } finally { clearTimeout(deadline); }
    },
  };
}

function toolOutput(acp: ReturnType<typeof launchAcp>, call: string): ToolBody {
  const result = acp.updates.findLast((v) => v.toolCallId === call && v.sessionUpdate === 'tool_call_update');
  const text = result?.content?.find((v) => v.type === 'content' && v.content?.type === 'text')?.content?.text;
  if (!text) throw new Error('No ACP tool result for ' + call + ': ' + JSON.stringify(acp.updates));
  return JSON.parse(text) as ToolBody;
}

function inspectLedger(home: string, run: string) {
  const base = join(home, 'berrycode', 'repos');
  const [dbPath] = readdirSync(base).map((repo) => join(base, repo, 'state.db')).filter(existsSync);
  if (!dbPath) throw new Error('No BerryCode database in the isolated profile');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const events = db.prepare('SELECT kind, payload_json FROM events WHERE run_id=? ORDER BY seq').all(run)
      .map((x) => ({ kind: x.kind, body: JSON.parse(String(x.payload_json)) as Record<string, unknown> }));
    return {
      events,
      clarifications: events.filter((e) => e.body.phase === 'tiered_clarification').map((e) => JSON.parse(String(e.body.payloadJson)) as unknown),
      requirements: db.prepare("SELECT req_id, statement FROM requirements WHERE run_id=? AND kind='CLAR'").all(run),
    };
  } finally { db.close(); }
}

describe.runIf(version === '0.2.2-rc.5')('real DSH ACP tiered clarification', () => {
  it('rejects a batched answer, consumes an isolated answer, and locks the verified plan', async () => {
    expect(existsSync(PLUGIN), 'Build packages/dsh-host before running the real ACP eval').toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'berry-clarification-acp-'));
    let acp: ReturnType<typeof launchAcp> | undefined;
    try {
      const { home, workspace, modelInputLog, env } = setup(root);
      acp = launchAcp(workspace, env);
      await expect(acp.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: NAME, version: '0.0.0' } }))
        .resolves.toMatchObject({ protocolVersion: 1 });
      const { sessionId } = await acp.request<{ sessionId: string }>('session/new', { cwd: workspace, mcpServers: [] });
      const prompt = (text: string) => acp!.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      await expect(prompt('Plan a documentation change after asking me about the output mode.')).resolves.toMatchObject({ stopReason: 'end_turn' });
      const initial = toolOutput(acp, 'berry_preflight');
      expect(initial).toMatchObject({ ok: true, canAskUser: false, clarification: { status: 'awaiting' } });
      const { runId, clarification } = initial;
      if (!runId || !clarification) throw new Error('Missing initial clarification');
      const { roundId, textReplyExample } = clarification;
      expect(textReplyExample).toBe('berry reply ' + roundId + ' Q1=A');
      expect(JSON.stringify(acp.updates.filter((u) => u.sessionUpdate === 'agent_message_chunk'))).toContain(textReplyExample);
      const before = inspectLedger(home, runId);
      expect(before.clarifications).toMatchObject([{ proof: { kind: 'local' }, snapshot: { rounds: [{ status: 'issued', answers: [] }] } }]);

      await expect(prompt(textReplyExample + '\nThis is a second line.')).resolves.toMatchObject({ stopReason: 'end_turn' });
      expect(toolOutput(acp, 'berry_premature_lock')).toMatchObject({
        ok: false, code: 'GUARD_BLOCKED', detail: 'Complete the current revision clarification before lock_plan',
      });
      expect(inspectLedger(home, runId).clarifications).toEqual(before.clarifications);

      const standalone = 'berry reply ' + roundId + ' Q1=B';
      await expect(prompt(standalone)).resolves.toMatchObject({ stopReason: 'end_turn' });
      expect(toolOutput(acp, 'berry_record')).toMatchObject({ ok: true, clarification: { status: 'closed' } });
      expect(toolOutput(acp, 'berry_lock')).toMatchObject({ ok: true, state: 'EXECUTING' });
      const final = inspectLedger(home, runId);
      expect(final.clarifications).toHaveLength(3);
      expect(final.clarifications[1]).toMatchObject({ source: { kind: 'user-text', sessionId, roundId }, snapshot: { rounds: [{ status: 'answered', answers: [{ questionId: 'Q1', optionId: 'B' }] }] } });
      expect(final.clarifications[2]).toMatchObject({ snapshot: { status: 'closed' } });
      expect(final.events).toContainEqual({ kind: 'transition', body: expect.objectContaining({ event: 'plan_locked', from: 'SCOPING', to: 'EXECUTING' }) });
      expect(final.requirements).toEqual([{ req_id: 'CLAR-' + runId + '-1-Q1', statement: 'Which output mode must be documented? — Verbose' }]);
      const modelInputs = readFileSync(modelInputLog, 'utf8');
      expect(modelInputs).toContain('The host recorded an authenticated clarification reply');
      expect(modelInputs).not.toContain(standalone);
    } finally {
      try { await acp?.stop(); } finally { rmSync(root, { recursive: true, force: true }); }
    }
  }, budget(35_000));
});
