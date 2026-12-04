import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { harnessBudget } from '../examples/perf-budget.mjs';

// Run explicitly with installed hapi 0.36.7 and dsh 0.2.2-rc.5:
// BERRY_TEST_HAPI_LIVE=1 pnpm exec vitest run evals/clarification-hapi-live.test.ts
// Both processes use freshly isolated config, credentials and a loopback-only Hub.
const APP = 'berry-hapi-clarification-acp';
const PLUGIN = fileURLToPath(new URL('../packages/dsh-host/lib/index.js', import.meta.url));
const LF = String.fromCharCode(10);
const ms = (value: number) => Math.round(harnessBudget(value));
const MODEL = String.raw`import { appendFileSync } from 'node:fs';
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

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  if (!address || typeof address === 'string') throw new Error('Could not allocate isolated loopback port');
  return address.port;
}

function prepare(root: string, port: number) {
  const home = join(root, 'dsh');
  const hapi = join(root, 'hapi');
  const cwd = join(root, 'repo');
  for (const directory of [home, hapi, cwd]) mkdirSync(directory);
  const token = randomBytes(32).toString('hex');
  const url = 'http://127.0.0.1:' + port;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: root, USERPROFILE: root, TMPDIR: root, GIT_CONFIG_NOSYSTEM: '1',
    DSH_HOME: home, HAPI_HOME: hapi, DB_PATH: join(hapi, 'test.db'), CLI_API_TOKEN: token,
    HAPI_API_URL: url, HAPI_PUBLIC_URL: url, HAPI_LISTEN_HOST: '127.0.0.1', HAPI_LISTEN_PORT: String(port),
    HAPI_PUSH_RELAY_URL: url + '/disabled-test-relay', BERRY_ACP_TEST_LOG: join(root, 'model-input.jsonl'),
    HAPI_DSH_ACP_ARGS_JSON: JSON.stringify(['--profile', APP]),
  };
  const run = (exe: string, args: string[]) => execFileSync(exe, args, { cwd, env, encoding: 'utf8', timeout: ms(10_000), stdio: 'pipe' }).trim();
  const dsh = run('which', ['dsh']);
  env.HAPI_DSH_ACP_COMMAND = dsh;
  expect(run('hapi', ['--version'])).toBe('hapi version: 0.36.7');
  expect(run(dsh, ['--version'])).toBe('0.2.2-rc.5');
  run('git', ['init']);
  writeFileSync(join(cwd, 'README.md'), ['# Mode', '', 'Verbose mode usage', ''].join(LF));
  writeFileSync(join(cwd, 'readme.test.mjs'), [
    "import {readFileSync} from 'node:fs';", "import {test} from 'node:test';", "import assert from 'node:assert/strict';",
    "test('documentation explains verbose usage', () => assert.match(readFileSync('README.md','utf8'), /Verbose mode usage/));", '',
  ].join(LF));
  run('git', ['add', 'README.md', 'readme.test.mjs']);
  run('git', ['-c', 'user.name=Berry Test', '-c', 'user.email=berry@example.invalid', 'commit', '-m', 'test fixture']);
  run(dsh, ['--profile', APP, '--from-default-profile', 'acp', '--dump-config']);
  const modelPath = join(root, 'fake.mjs');
  writeFileSync(modelPath, MODEL);
  writeFileSync(join(home, 'profiles', APP, 'cordis.patch.yml'), [
    '- id: acp', '  config:', '    provider: berry-acp-local', '    model: mock', '- insert:',
    '    - id: berry-test-model', '      name: ' + JSON.stringify(modelPath),
    '    - id: dsh-berrycode', '      name: ' + JSON.stringify(PLUGIN), '',
  ].join(LF));
  return { home, cwd, env, token, url };
}

type Setup = ReturnType<typeof prepare>;
function launch(command: 'hub' | 'dsh', fixture: Setup) {
  const child = spawn('hapi', [command], { cwd: fixture.cwd, env: fixture.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let output = '';
  const append = (chunk: string) => { output = (output + chunk).replaceAll(fixture.token, '[redacted]').slice(-12_000); };
  child.stdout.setEncoding('utf8').on('data', append);
  child.stderr.setEncoding('utf8').on('data', append);
  child.on('error', (e) => append(e.message));
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  function kill(signal: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  return {
    log: () => output,
    async stop() {
      kill('SIGTERM');
      await Promise.race([closed, delay(700)]);
      kill('SIGKILL');
      await closed;
    },
  };
}

async function until<T>(label: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const end = Date.now() + ms(10_000);
  let error: unknown;
  while (Date.now() < end) {
    try { const value = await read(); if (value !== undefined) return value; }
    catch (e) { error = e; }
    await delay(100);
  }
  throw new Error(label + (error ? ': ' + String(error) : ' (timed out)'));
}

function hapiApi(fixture: Setup) {
  let jwt = '';
  async function request<T>(endpoint: string, body?: unknown): Promise<T> {
    const response = await fetch(fixture.url + endpoint, {
      headers: { ...(jwt ? { authorization: 'Bearer ' + jwt } : {}), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(1_500), redirect: 'error',
    });
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + endpoint);
    return await response.json() as T;
  }
  return {
    request,
    async authenticate() {
      ({ token: jwt } = await request<{ token: string }>('/api/auth', { accessToken: fixture.token }));
      if (!jwt) throw new Error('No JWT from isolated Hub');
    },
  };
}

function readLedger(home: string) {
  const dirs = join(home, 'berrycode', 'repos');
  const path = existsSync(dirs) ? readdirSync(dirs).map((dir) => join(dirs, dir, 'state.db')).find(existsSync) : undefined;
  if (!path) return undefined;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const events = db.prepare('SELECT payload_json FROM events ORDER BY seq').all()
      .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
    return {
      events,
      clarifications: events.filter((e) => e.phase === 'tiered_clarification').map((event) => JSON.parse(String(event.payloadJson)) as unknown),
      requirements: db.prepare("SELECT kind, statement FROM requirements WHERE kind='CLAR'").all(),
    };
  } finally { db.close(); }
}

describe.runIf(process.platform !== 'win32' && process.env.BERRY_TEST_HAPI_LIVE === '1')('isolated Hapi Hub → hapi dsh → DSH ACP', () => {
  it('refuses mixed reply text and accepts a standalone retry through the real Hub API', async () => {
    expect(existsSync(PLUGIN), 'Build packages/dsh-host first').toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'berry-hapi-live-'));
    let hub: ReturnType<typeof launch> | undefined;
    let cli: ReturnType<typeof launch> | undefined;
    try {
      const fixture = prepare(root, await freePort());
      const api = hapiApi(fixture);
      hub = launch('hub', fixture);
      // Do not send even the synthetic token unless our own process bound its port.
      await until('isolated Hapi Hub did not start', () => hub!.log().includes('HAPI Hub is ready!') ? true : undefined);
      await api.request('/health');
      await api.authenticate();
      cli = launch('dsh', fixture);
      const sid = await until('Hapi DSH session not registered', async () => {
        const response = await api.request<{ sessions: { id: string; active: boolean }[] }>('/api/sessions');
        return response.sessions.find((session) => session.active)?.id;
      });
      const route = '/api/sessions/' + sid + '/messages';
      const send = (text: string) => api.request(route, { text, localId: randomUUID() });
      const transcript = async () => JSON.stringify(await api.request(route));
      await send('Plan a documentation change after asking me about the output mode.');
      const command = await until('Hapi transcript did not deliver the fallback question', async () => (await transcript()).match(/berry reply C[0-9a-f]+ Q1=A/)?.[0]);
      const original = readLedger(fixture.home)?.clarifications;
      expect(original).toMatchObject([{ snapshot: { rounds: [{ status: 'issued', answers: [] }] } }]);
      // This is one mixed Hapi REST body, not a claim that two separate POSTs always batch.
      await send(command + LF + 'This is a second line.');
      await until('Hapi transcript did not deliver the premature lock refusal', async () =>
        (await transcript()).includes('Complete the current revision clarification before lock_plan') ? true : undefined);
      expect(readLedger(fixture.home)?.clarifications).toEqual(original);
      await send(command.replace('Q1=A', 'Q1=B'));
      const saved = await until('re-sent choice did not produce a locked plan', () => {
        const ledger = readLedger(fixture.home);
        return ledger?.events.some((event) => event.event === 'plan_locked' && event.to === 'EXECUTING') ? ledger : undefined;
      });
      expect(saved.clarifications).toHaveLength(3);
      expect(saved.clarifications[1]).toMatchObject({
        source: { kind: 'user-text', roundId: command.split(' ')[2] },
        snapshot: { rounds: [{ status: 'answered', answers: [{ questionId: 'Q1', optionId: 'B' }] }] },
      });
      expect(saved.clarifications[2]).toMatchObject({ snapshot: { status: 'closed' } });
      expect(saved.requirements).toEqual([{ kind: 'CLAR', statement: 'Which output mode must be documented? — Verbose' }]);
    } catch (error) {
      throw new Error(String(error) + LF + 'Isolated hub: ' + (hub?.log() ?? '') + LF + 'Isolated CLI: ' + (cli?.log() ?? ''), { cause: error });
    } finally {
      try { await cli?.stop(); } finally {
        try { await hub?.stop(); } finally { rmSync(root, { recursive: true, force: true }); }
      }
    }
  }, ms(50_000));
});
