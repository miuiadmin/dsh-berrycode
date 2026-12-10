import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, test } from 'vitest';
import { harnessBudget, machineBudget } from '../examples/perf-budget.mjs';

/**
 * (C) The tag is gated on CI: a red or missing CI run must not leave a tag behind.
 *
 * Three independent proofs:
 *  1. Static order — in scripts/release.mjs the public mirror is pushed, then `tagRelease` (which waits for
 *     `ci.yml` at the public SHA) runs, then `release.yml` is awaited; the pipeline never calls `publishTag`.
 *  2. Behavioural, gate only — the shipped `tagRelease` runs with a fake CI and a recording `publish`: a red run, a
 *     dispatch that comes back red, and a run that never appears each end with NO publish call at all (so no tag),
 *     while a green run publishes exactly once.
 *  3. Behavioural, real refs — the real `publishTag` is wired in against a temp repo + bare origin: red CI leaves
 *     neither a local nor a remote tag, green CI creates exactly one, and a finished re-run is idempotent.
 *
 * The script is private-only (publish-public strips it); in the public mirror the cases register as todo.
 */
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RELEASE_SCRIPT = join(REPO_ROOT, 'scripts', 'release.mjs');
const HAS_PRIVATE_TREE = existsSync(join(REPO_ROOT, '.agents'));
const itWithPrivateTree = HAS_PRIVATE_TREE ? it : test.todo;

/**
 * (iv) baseline: `tryRun` runs under a real budget of 2 × 5s = 10s, and the fake run lookup returns at once, so the
 * reported `waitedMs` must stay well under that: below 9_000ms. A `waitedMs` floored at the budget
 * (`Math.max(10_000, elapsed)`) can never clear this line, on any machine.
 */
const TRY_RUN_WALL_CLOCK_MAX_MS = 9_000;
/** The line above, routed through the machine-adaptive budget: 1x locally, widened only on CI. */
const TRY_RUN_BUDGET_MACHINE_MS = machineBudget(TRY_RUN_WALL_CLOCK_MAX_MS);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'rel',
  GIT_AUTHOR_EMAIL: 'rel@t',
  GIT_COMMITTER_NAME: 'rel',
  GIT_COMMITTER_EMAIL: 'rel@t',
};

function git(cwd: string, argv: string[]): string {
  const r = spawnSync('git', argv, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) throw new Error(`git ${argv.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** Temp repo + bare origin, both on `main`, one pushed commit. */
function seedRepo(root: string): { work: string; origin: string; sha: string } {
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  git(root, ['init', '-q', '--bare', '--initial-branch=main', origin]);
  git(root, ['init', '-q', '--initial-branch=main', work]);
  writeFileSync(join(work, 'a.txt'), 'x\n');
  git(work, ['add', 'a.txt']);
  git(work, ['commit', '-qm', 'a']);
  git(work, ['remote', 'add', 'origin', origin]);
  git(work, ['push', '-q', 'origin', 'main']);
  return { work, origin, sha: git(work, ['rev-parse', 'HEAD']) };
}

/**
 * Write a probe that loads the shipped INFO block of release.mjs (helpers only, pipeline cut off, ROOT pointed at
 * `work`) and runs `body` (an async function body) with `sha` as argv[3]; the probe prints one `__REPORT__` line
 * with `err` (message or null) and the resolved body value.
 */
function writeProbe(work: string, body: string): string {
  const src = readFileSync(RELEASE_SCRIPT, 'utf8');
  const prelude = src.slice(0, src.indexOf('// 1. 前置检查')).replace(/^#!.*\n/, '');
  const probe = [
    `const ROOT = ${JSON.stringify(work)};`,
    prelude.replace(/^const ROOT = .*$/m, '').replace(/^export \{.*$/gm, ''),
    'const sha = process.argv[3];',
    'let err = null;',
    'let out = null;',
    `try { out = await (async () => { ${body} })(); }`,
    'catch (e) { err = e instanceof Error ? e.message : String(e); }',
    "console.log('__REPORT__' + JSON.stringify({ err, out }));",
  ].join('\n');
  const probePath = join(work, 'probe.mjs');
  writeFileSync(probePath, probe);
  writeFileSync(join(work, '.git', 'info', 'exclude'), 'probe.mjs\n');
  return probePath;
}

interface ProbeReport {
  readonly err: string | null;
  readonly out: unknown;
}

function runProbe(root: string, probePath: string, sha: string): ProbeReport {
  const r = spawnSync(process.execPath, [probePath, '1.0.0', sha], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, BERRY_RELEASE_LOG_DIR: join(root, 'logs') },
  });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('__REPORT__'));
  expect(line, `probe produced no report:\n${r.stdout}\n${r.stderr}`).toBeTruthy();
  return JSON.parse(line!.slice('__REPORT__'.length)) as ProbeReport;
}

const localTag = (work: string): string =>
  spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/tags/v1.0.0^{commit}'], { cwd: work, encoding: 'utf8' }).stdout.trim();

describe('(B/C) release.mjs tags only after CI on the public commit went green', () => {
  itWithPrivateTree('1. static order: public mirror push → CI gate → tag → release.yml wait', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    expect(existsSync(RELEASE_SCRIPT), 'scripts/release.mjs must exist').toBe(true);
    const src = readFileSync(RELEASE_SCRIPT, 'utf8');
    const at = (needle: string): number => {
      const i = src.indexOf(needle);
      expect(i, `release.mjs must contain ${needle}`).toBeGreaterThan(-1);
      return i;
    };
    const pushPrivate = at("run('git', ['push', 'private', 'HEAD:refs/heads/main'])");
    const pushPublic = at("run('node', ['scripts/publish-public.mjs'");
    const ciGate = at('await tagRelease(publicSha)');
    const tagged = at('step(`tagged ${tag} -> ${publicSha.slice(0, 7)}`)');
    const releaseWait = at("await waitForRun('release.yml', publicSha, 'Release')");
    expect(pushPublic).toBeGreaterThan(pushPrivate);
    expect(ciGate, 'the tag must wait for the CI gate').toBeGreaterThan(pushPublic);
    expect(tagged).toBeGreaterThan(ciGate);
    expect(releaseWait, 'Release is awaited after the tag was pushed').toBeGreaterThan(tagged);

    // The pipeline never calls publishTag directly: the one tag path is tagRelease's green branch.
    const pipeline = src.slice(src.indexOf('// 1. 前置检查'));
    expect(pipeline, 'the pipeline must not call publishTag outside tagRelease').not.toMatch(/^\s*publishTag\(/m);
    // The signature line, then up to the column-0 `}` that closes `tagRelease` — never a fixed window, which
    // would silently cut the green branch off as soon as the red branch grows.
    const signature = /^async function tagRelease\([^\n]*\n/m.exec(src)!;
    const rest = src.slice(signature.index + signature[0].length);
    const close = rest.search(/^\}/m);
    const body = signature[0] + (close === -1 ? rest : rest.slice(0, close + 1));
    // The gate receives the wait budget; the budget being passed on is what keeps the timeout message finite.
    const gate = body.search(/awaitGate\('ci\.yml', publicSha, 'CI gate'[^)]*\)/);
    const live = body.indexOf("if (ci?.state === 'passed') return publish(publicSha, { additive: true });");
    expect(gate, 'the CI gate must run first').toBeGreaterThan(-1);
    expect(body.slice(gate, gate + 80), 'the gate gets its wait budget').toMatch(/budget/);
    expect(live).toBeGreaterThan(-1);
    expect(live).toBeGreaterThan(gate);
    // Nothing after the green branch may publish: the red branch only throws.
    const redBranch = body.slice(live);
    expect(redBranch, 'the red branch must end in the refusal').toMatch(/Refusing to tag/);
    expect(redBranch, 'the red branch must not reach a tag publisher').not.toMatch(/\.(?:publish|publishTag)\(/);
    // The header documents the new order and the no-dangling-tag guarantee.
    const header = src.slice(0, src.indexOf('import '));
    expect(header).toMatch(/CI 门禁/);
    expect(header).toMatch(/CI 失败不留悬空标签/);
    expect(header).toMatch(/publish-public 清洗同步[^\n]*不打 tag/);
  });

  itWithPrivateTree('2. behavioural: a red, dispatched-red or never-appearing CI run never reaches the tag publisher', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'berry-ci-tag-gate-'));
    try {
      const { work, sha } = seedRepo(root);
      const probePath = writeProbe(
        work,
        [
          "const scenario = JSON.parse(process.argv[4]);",
          'const events = [];',
          "const fakeGate = async (wf, s) => { events.push(`gate:${wf}:${s === sha}`); return scenario.first; };",
          "const fakeDispatch = async (wf, s) => { events.push(`dispatch:${wf}:${s === sha}`); return scenario.after; };",
          "const fakePublish = (s, opts = {}) => { events.push(`publish:${opts.dry ? 'dry' : 'live'}:${s === sha}`); return { state: 'ok' }; };",
          "try { await tagRelease(sha, { awaitRun: fakeGate, dispatchCi: fakeDispatch, publish: fakePublish }); }",
          'catch (err) { return { error: err instanceof Error ? err.message : String(err), events }; }',
          'return { error: null, events };',
        ].join('\n'),
      );
      const run = (scenario: Record<string, unknown>): { error: string | null; events: string[] } => {
        const r = spawnSync(process.execPath, [probePath, '1.0.0', sha, JSON.stringify(scenario)], {
          cwd: work,
          encoding: 'utf8',
          env: { ...process.env, BERRY_RELEASE_LOG_DIR: join(root, 'logs') },
        });
        const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('__REPORT__'));
        expect(line, `probe produced no report:\n${r.stdout}\n${r.stderr}`).toBeTruthy();
        return (JSON.parse(line!.slice('__REPORT__'.length)) as { out: { error: string | null; events: string[] } }).out;
      };

      // (i) CI red at the public SHA: the gate ran for exactly our SHA, and NOTHING was published.
      const red = run({ first: { state: 'failed', id: '77', url: 'https://example.invalid/runs/77', conclusion: 'failure' } });
      expect(red.events).toEqual([`gate:ci.yml:true`]);
      expect(red.error).toMatch(/ci\.yml run 77 .* finished as failure/);
      expect(red.error).toMatch(/Refusing to tag v1\.0\.0/);
      expect(red.error).toMatch(/Nothing was tagged/);
      expect(localTag(work), 'no local tag').toBe('');

      // (ii) No run at all and the dispatch comes back red: still nothing published.
      const afterDispatchRed = run({ first: { state: 'absent' }, after: { state: 'failed', id: '78', conclusion: 'failure' } });
      expect(afterDispatchRed.events.filter((e) => e.startsWith('publish:'))).toEqual([]);
      expect(afterDispatchRed.error).toMatch(/run 78/);
      expect(localTag(work)).toBe('');

      // (iii) No run and no usable run after the dispatch (bounded wait expired): nothing published.
      const absent = run({ first: { state: 'absent' }, after: { state: 'absent' } });
      expect(absent.events.filter((e) => e.startsWith('publish:'))).toEqual([]);
      expect(absent.error).toMatch(/no ci\.yml run for/);
      expect(localTag(work)).toBe('');

      // (iv) CI green: exactly one publish, and the gate ran for our SHA before it.
      const green = run({ first: { state: 'passed', id: '79' } });
      expect(green.events).toEqual(['gate:ci.yml:true', 'publish:live:true']);
      expect(green.error).toBeNull();

      // (v) A missing / malformed sha is refused before any gate or publish runs.
      for (const bogus of ['', 'not-a-sha']) {
        const r = spawnSync(process.execPath, [probePath, '1.0.0', bogus, JSON.stringify({ first: { state: 'passed' } })], {
          cwd: work, encoding: 'utf8', env: { ...process.env, BERRY_RELEASE_LOG_DIR: join(root, 'logs') },
        });
        const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('__REPORT__'));
        expect(line, `probe produced no report for ${JSON.stringify(bogus)}`).toBeTruthy();
        const out = (JSON.parse(line!.slice('__REPORT__'.length)) as { out: { error: string | null; events: string[] } }).out;
        expect(out.events, 'no gate/publish for an unusable sha').toEqual([]);
        expect(out.error).toMatch(/needs the public commit sha/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  itWithPrivateTree('3. behavioural with real refs: red CI leaves no local/remote tag; green CI creates exactly one; a re-run is idempotent', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'berry-ci-tag-real-'));
    try {
      const { work, origin, sha } = seedRepo(root);
      const probePath = writeProbe(
        work,
        [
          'const ci = JSON.parse(process.argv[4]);',
          'const fakeGate = async () => ci;',
          "const fakeDispatch = async () => { throw new Error('dispatch must not be needed when a run is reported'); };",
          'try { await tagRelease(sha, { awaitRun: fakeGate, dispatchCi: fakeDispatch }); }',
          'catch (err) { return { error: err instanceof Error ? err.message : String(err) }; }',
          'return { error: null };',
        ].join('\n'),
      );
      const run = (ci: Record<string, unknown>): { error: string | null } => {
        const r = spawnSync(process.execPath, [probePath, '1.0.0', sha, JSON.stringify(ci)], {
          cwd: work,
          encoding: 'utf8',
          env: { ...process.env, BERRY_RELEASE_LOG_DIR: join(root, 'logs') },
        });
        const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('__REPORT__'));
        expect(line, `probe produced no report:\n${r.stdout}\n${r.stderr}`).toBeTruthy();
        return (JSON.parse(line!.slice('__REPORT__'.length)) as { out: { error: string | null } }).out;
      };

      const red = run({ state: 'failed', id: '5', conclusion: 'failure', url: 'https://example.invalid/5' });
      expect(red.error).toMatch(/Refusing to tag/);
      expect(localTag(work), 'a red CI run must not create a local tag').toBe('');
      expect(git(origin, ['tag', '--list']), 'a red CI run must not push a tag').toBe('');

      const green = run({ state: 'passed', id: '6' });
      expect(green.error, 'a green CI run must let the tag through').toBeNull();
      expect(localTag(work)).toBe(sha);
      expect(git(origin, ['rev-parse', 'refs/tags/v1.0.0^{commit}'])).toBe(sha);

      // Idempotent: a re-run after the tag is published keeps it where it is.
      const again = run({ state: 'passed', id: '6' });
      expect(again.error).toBeNull();
      expect(git(origin, ['rev-parse', 'refs/tags/v1.0.0^{commit}'])).toBe(sha);

      // Additive path (fresh repo, a local-only tag on ANOTHER commit): refused, never re-pointed — the probe
      // carries the second commit as argv[5], standing in for a public mirror that advanced past the first tag.
      const root2 = mkdtempSync(join(tmpdir(), 'berry-ci-tag-additive-'));
      try {
        const fresh = seedRepo(root2);
        const first2 = fresh.sha;
        git(fresh.work, ['commit', '-q', '--allow-empty', '-m', 'next']);
        const second2 = git(fresh.work, ['rev-parse', 'HEAD']);
        git(fresh.work, ['tag', 'v1.0.0', first2]);
        const additiveProbe = writeProbe(
          fresh.work,
          [
            'const ci = JSON.parse(process.argv[4]);',
            "const fakeGate = async () => ci;",
            "const fakeDispatch = async () => ({ state: 'absent' });",
            'try { await tagRelease(process.argv[5], { awaitRun: fakeGate, dispatchCi: fakeDispatch }); }',
            'catch (err) { return { error: err instanceof Error ? err.message : String(err) }; }',
            'return { error: null };',
          ].join('\n'),
        );
        const r2 = spawnSync(process.execPath, [additiveProbe, '1.0.0', first2, JSON.stringify({ state: 'passed', id: '7' }), second2], {
          cwd: fresh.work, encoding: 'utf8', env: { ...process.env, BERRY_RELEASE_LOG_DIR: join(root2, 'logs') },
        });
        const line2 = (r2.stdout ?? '').split('\n').find((l) => l.startsWith('__REPORT__'));
        expect(line2, `additive probe produced no report:\n${r2.stdout}\n${r2.stderr}`).toBeTruthy();
        const moved = (JSON.parse(line2!.slice('__REPORT__'.length)) as { out: { error: string | null } }).out;
        expect(moved.error, 'a local-only tag elsewhere must be refused, not rewritten').toMatch(/Refusing to move a local tag/);
        expect(localTag(fresh.work), 'the local-only tag must not move').toBe(first2);
        expect(git(fresh.origin, ['tag', '--list']), 'a refused additive publish pushes nothing').toBe('');
      } finally {
        rmSync(root2, { recursive: true, force: true });
      }
      expect(git(origin, ['rev-parse', 'refs/tags/v1.0.0^{commit}']), 'the pushed tag must not move').toBe(sha);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

/**
 * (D) The CI-gate timeout message is readable and never interpolates `undefined`/`NaN`.
 *
 * A release once aborted with `no ci.yml run appeared for <sha> within NaNs …`: the waiter rendered a wait budget
 * that was missing — `Math.round(undefined / 1000)` → `NaN` — instead of the bound in force. These cases drive the
 * shipped `tryRun` / `awaitRun` / `tagRelease` (real budget helpers, the shipped `BERRY_RELEASE_CI_WATCH_ATTEMPTS`
 * parse) with the run lookup faked to "no run", and pin: no `NaN`/`undefined`, the human bound (`7.5min` = 90 × 5s)
 * present, a gate that also dispatched reporting both bounds, a wall-clock `waitedMs`, and the env fallback rules.
 */
describe('(D) release.mjs CI-gate timeout message: readable duration, never NaN', () => {
  interface WaitingReport {
    readonly err: string | null;
    readonly format: Record<string, string>;
    readonly watchAttempts: number;
    readonly steps: string[];
  }

  /**
   * Probe that loads the shipped wait budget and waiters from scripts/release.mjs (its own INFO block, cut off before
   * the pipeline), with `findRun` / `run` / `gh` replaced by fakes: every SHA has "no run", so a real wait would only
   * poll 90 × 5s for nothing. argv: `[probe, version, sha, mode, attempts, pollMs]` — `version` first, because the
   * release prelude parses `process.argv[2]` as the version.
   */
  function writeWaitingProbe(work: string): string {
    const src = readFileSync(RELEASE_SCRIPT, 'utf8');
    const prelude = src.slice(0, src.indexOf('// 1. 前置检查')).replace(/^#!.*\n/, '');
    const probe = [
      `const ROOT = ${JSON.stringify(work)};`,
      // `steps` collects every stage line (the shipped `step` is kept, its console output silenced); the env-fallback
      // case reads the warning back from here.
      prelude
        .replace(/^const ROOT = .*$/m, '')
        .replace(/^export \{.*$/gm, '')
        .replace('const step = (msg) => console.log(`\\n[release ${elapsed()}] ${msg}`);', 'const steps = []; const step = (msg) => steps.push(String(msg));')
        // The shipped fakes the probe must never run: the SHA-exact run lookup, `gh`, and every child process.
        // (An arrow, not a `function`: a hoisted function declared inside this probe's async body would shadow the
        // stub itself, and the real lookup would run once that body had started.)
        .replace('function findRun(workflow, sha) {', 'const findRun = () => ({ state: "absent" }); function findRunUnused(workflow, sha) {')
        .replace(`const gh = (argv, opts) => capture('gh', argv, opts);`, 'const gh = () => "[]";')
        // No real waiting: every poll is instant, so a 90 × 5s budget costs milliseconds, not 7.5 minutes.
        .replace('const sleep = (ms) => new Promise((done) => setTimeout(done, ms));', 'const sleep = async () => {};')
        .replace('const run = (cmd, argv, opts = {}) => {', 'const run = () => ""; const runUnused = (cmd, argv, opts = {}) => {')
        .replace('function spawnLogged(cmd, argv, { cwd = ROOT, env, label, logStdout = true, timeout }) {', 'function spawnLogged() { return {}; } function spawnLoggedUnused(cmd, argv, { cwd = ROOT, env, label, logStdout = true, timeout }) {')
        .replace('async function dispatchWorkflow(workflow, sha, label, { attempts = POLL_ATTEMPTS, pollMs = POLL_MS } = {}) {', 'const dispatchWorkflow = async () => ({ state: "absent" }); async function dispatchWorkflowUnused(workflow, sha, label, { attempts = POLL_ATTEMPTS, pollMs = POLL_MS } = {}) {'),
      'const sha = process.argv[4];',
      'const mode = process.argv[3];',
      'const opts = { attempts: Number(process.argv[5]), pollMs: Number(process.argv[6]) };',
      'let err = null;',
      'const failed = (e) => (e instanceof Error ? e.message : String(e));',
      "if (mode === 'awaitRun') err = await awaitRun('ci.yml', sha, 'CI gate', opts).then(() => null, failed);",
      "else if (mode === 'tagRelease') err = await tagRelease(sha, opts).then(() => null, failed);",
      "else if (mode === 'tagReleaseSeam') err = await tagRelease(sha, { ...opts, awaitRun: async () => ({ state: 'absent' }) }).then(() => null, failed);",
      "else if (mode !== 'budget') throw new Error(`unknown mode ${mode}`);",
      'const format = { s: formatDuration(45_000), min: formatDuration(450_000), nan: formatDuration(Number.NaN) };',
      // What the shipped env parse really resolved to, plus the stage/log lines of this probe.
      "console.log('__REPORT__' + JSON.stringify({ err, format, watchAttempts, steps }));",
    ].join('\n');
    const probePath = join(work, 'waiting-probe.mjs');
    writeFileSync(probePath, probe);
    writeFileSync(join(work, '.git', 'info', 'exclude'), 'waiting-probe.mjs\n');
    return probePath;
  }

  itWithPrivateTree('4. the timeout message prints the bound in force (7.5min) and never NaN; dispatch totals add up', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    expect(existsSync(RELEASE_SCRIPT), 'scripts/release.mjs must exist').toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'berry-ci-timeout-'));
    try {
      const { work, sha } = seedRepo(root);
      const probePath = writeWaitingProbe(work);
      const call = (mode: string, attempts: number, pollMs: number, watchEnv?: string): WaitingReport => {
        const env: NodeJS.ProcessEnv = { ...process.env, BERRY_RELEASE_LOG_DIR: join(root, 'logs') };
        // An explicit `watchEnv` (even an empty string) is the value under test; otherwise the operator's env is off.
        if (watchEnv === undefined) delete env.BERRY_RELEASE_CI_WATCH_ATTEMPTS;
        else env.BERRY_RELEASE_CI_WATCH_ATTEMPTS = watchEnv;
        const r = spawnSync(process.execPath, [probePath, '1.0.0', mode, sha, String(attempts), String(pollMs)], {
          cwd: work,
          encoding: 'utf8',
          timeout: 60_000,
          env,
        });
        const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('__REPORT__'));
        expect(line, `probe produced no report:\n${r.stdout}\n${r.stderr}`).toBeTruthy();
        return JSON.parse(line!.slice('__REPORT__'.length)) as WaitingReport;
      };

      // (i) Default budget (90 × 5s, no second spent polling): the operator still sees the bound, 7.5min.
      const fallback = call('awaitRun', 90, 5000);
      expect(fallback.err).toBeTruthy();
      expect(fallback.err).toMatch(/CI gate: no ci\.yml run appeared for/);
      expect(fallback.err).toMatch(/\bwithin 7\.5min\b/);
      expect(fallback.err).not.toMatch(/NaN/);
      expect(fallback.err).not.toMatch(/undefined/);
      expect(fallback.format.min).toBe('7.5min');
      expect(fallback.format.s).toBe('45s');
      expect(fallback.format.nan, 'a non-finite budget must render as 0s, never NaN').toBe('0s');

      // (ii) A shrunk budget prints that budget (2 × 5s = 10s), still without NaN/undefined.
      const small = call('awaitRun', 2, 5000);
      expect(small.err).toMatch(/\bwithin 10s\b/);
      expect(small.err).not.toMatch(/NaN|undefined/);

      // (iii) tagRelease: the gate came back absent (its seam reports no `waitedMs`) and the dispatch produced no run
      //       either → the bound in force, and the honest total of both bounds instead of "gave up after 7.5min".
      const gated = call('tagReleaseSeam', 90, 5000);
      expect(gated.err).toMatch(/no ci\.yml run for/);
      expect(gated.err).toMatch(/\bwithin 7\.5min\b/);
      expect(gated.err).toMatch(/15min in total/);
      expect(gated.err).not.toMatch(/NaN|undefined/);
      expect(gated.err).toMatch(/Refusing to tag v1\.0\.0/);

      // (iv) Behavioural, the real waiter: `tryRun` on a SHA with no run spends its budget and reports a finite
      //      `waitedMs` — the field the message renders (and the one whose absence used to become `NaN`).
      // A REAL budget (2 x 5s) with the run lookup faked: the call returns at once, so its `waitedMs` is a few
      // milliseconds — not the 10s budget. (The message may print the budget; the reported wait is the clock.)
      const tryProbe = writeProbe(work, 'const out = await tryRun("ci.yml", sha, "CI gate", { attempts: 2, pollMs: 5000 }); return out;');
      const absent = runProbe(work, tryProbe, sha).out as { state: string; waitedMs: number };
      expect(absent.state).toBe('absent');
      expect(Number.isFinite(absent.waitedMs), `waitedMs must be finite, got ${absent.waitedMs}`).toBe(true);
      expect(absent.waitedMs).toBeGreaterThanOrEqual(0);
      // The real query is slow (a few seconds here), so the bar is only "well under the 10s budget": a budget-floored
      // `waitedMs` (`Math.max(10_000, elapsed)`) can never be. The sub-budget baseline goes through the machine-adaptive
      // budget (1x locally, widened only on CI) — and note what it wraps: the baseline ceiling, NOT `absent.waitedMs`,
      // so the wall-clock reading is still compared as-is against a widened allowance.
      expect(
        absent.waitedMs,
        'waitedMs is wall clock only — the 10s budget is not added on top of it',
      ).toBeLessThan(TRY_RUN_BUDGET_MACHINE_MS);

      // (v) BERRY_RELEASE_CI_WATCH_ATTEMPTS: a finite number ≥ 1 is floored (540.9 → 540), everything else falls
      //     back to 540 and warns. `NaN`, `0`, `-3` and `Infinity` used to slip through a `Number(raw) > 0` check or
      //     silently disable the watch; an operator must see the fallback instead.
      for (const [raw, want] of [['12.9', 12], ['7', 7], ['540', 540]] as const) {
        const ok = call('budget', 1, 0, raw);
        expect(ok.watchAttempts, `BERRY_RELEASE_CI_WATCH_ATTEMPTS=${raw} floors to ${want}`).toBe(want);
        // A fractional value says it was floored; a whole one is taken silently.
        const floored = ok.steps.filter((m) => m.includes('BERRY_RELEASE_CI_WATCH_ATTEMPTS'));
        expect(floored.length, `${raw}: ${floored.length} line(s) about the override`).toBe(raw.includes('.') ? 1 : 0);
        if (raw.includes('.')) expect(floored[0]).toMatch(new RegExp(`floored to ${want}\\b`));
      }
      for (const raw of ['abc', '0', '-3', 'Infinity', 'NaN']) {
        const bad = call('budget', 1, 0, raw);
        expect(bad.watchAttempts, `BERRY_RELEASE_CI_WATCH_ATTEMPTS=${JSON.stringify(raw)} falls back to 540`).toBe(540);
        const warned = bad.steps.some((m) => m.includes('BERRY_RELEASE_CI_WATCH_ATTEMPTS') && m.includes('not an integer >= 1'));
        expect(warned, `BERRY_RELEASE_CI_WATCH_ATTEMPTS=${JSON.stringify(raw)} warns about the fallback`).toBe(true);
      }
      // Unset and empty mean "default", with nothing to warn about.
      for (const raw of [undefined, '']) {
        const dflt = call('budget', 1, 0, raw);
        expect(dflt.watchAttempts, `BERRY_RELEASE_CI_WATCH_ATTEMPTS=${JSON.stringify(raw)} is the default`).toBe(540);
        expect(dflt.steps.filter((m) => m.includes('BERRY_RELEASE_CI_WATCH_ATTEMPTS')), 'no warning for the default').toEqual([]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

/**
 * (E) A watched run that finished green must END the gate as `passed`, not as "no run appeared".
 *
 * Field failure: `gh run watch <id> --exit-status` exited 0, the log printed `CI gate: passed (run <id>)`, and the
 * very same `awaitRun` call then threw `no ci.yml run appeared for <sha> within 7.5min` (thrown from `awaitRun`,
 * called by `tagRelease`) — the release aborted with a green CI. Root cause: `tryRun` counted the "no run yet" polls
 * and the watch iterations in one `for (i < attempts)` counter, so a run that appeared after the budget was spent
 * was watched (green) by a loop that had no iteration left, and the green result was dropped.
 *
 * (F) The bounded wait itself, as the audit found it: every `tryRun` owns its own watch budget (the gate and the
 * post-dispatch wait never share a deadline), a `gh run watch` that exits before its run finished is not an answer
 * (the run keeps being watched until the deadline), and a dispatched run that goes green publishes exactly once.
 *
 * Both sections drive the shipped `tryRun` / `awaitRun` / `tagRelease` (real `findRun`, real `run`, real `publishTag`
 * guards) against a fake `gh` on PATH, so "absent first, then queued, watch green, completed/success" and the empty
 * run list are replayed as an operator would hit them.
 */
describe('(E/F) release.mjs CI gate: watched runs, bounded per call', () => {
  /**
   * Fake `gh`: `run list` replays `plan[number of prior run list calls]` (the last entry repeats) and `run watch`
   * logs its run id. Every call is appended to `calls.log` (the "published exactly once" evidence) and `grep -c`
   * counts the prior `run list` calls, so no shared state can drift. `FAKE_GH_WATCH_EXIT` is the exit status of
   * every watch (default 0): a non-zero exit while the run is still in flight is what a transient gh failure looks
   * like. Anything else exits 9.
   */
  const FAKE_GH = String.raw`const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const argv = process.argv.slice(2);
const dir = path.dirname(__filename);
const log = path.join(dir, 'calls.log');
fs.appendFileSync(log, 'gh ' + argv.join(' ') + '\n');
if (argv[0] === 'run' && argv[1] === 'list') {
  const prior = Number(execSync('grep -c "gh run list" ' + JSON.stringify(log) + ' || true', { encoding: 'utf8', shell: '/bin/sh' }).trim());
  const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
  process.stdout.write(JSON.stringify(plan[Math.min(prior - 1, plan.length - 1)]));
  process.exit(0);
}
if (argv[0] === 'run' && argv[1] === 'watch') {
  fs.writeFileSync(path.join(dir, 'watched'), argv[2]);
  fs.appendFileSync(path.join(dir, 'watches.log'), argv[2] + '\n');
  process.exit(Number(process.env.FAKE_GH_WATCH_EXIT ?? 0));
}
process.stderr.write('unexpected gh call: ' + argv.join(' '));
process.exit(9);
`;

  interface FakeCi {
    readonly bin: string;
    readonly watched: () => string;
    readonly calls: () => string[];
    /** One entry per `gh run watch` call: the watched run id. */
    readonly watches: () => string[];
  }

  /**
   * Write the fake `gh` (and a fake `git` that exits 1, which `captureOr` reads as "no such ref") into `root/bin`.
   * Both entries are `sh` launchers around this very node binary, so they work from any cwd.
   */
  function writeFakeCi(root: string, plan: readonly (readonly Record<string, unknown>[])[]): FakeCi {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'plan.json'), JSON.stringify(plan));
    writeFileSync(join(bin, 'gh.js'), FAKE_GH);
    writeFileSync(join(bin, 'git.js'), 'process.exit(1);\n');
    for (const name of ['gh', 'git']) {
      writeFileSync(join(bin, name), ['#!/bin/sh', `exec "${process.execPath}" "$0.js" "$@"`, ''].join('\n'), { mode: 0o755 });
    }
    return {
      bin,
      watched: () => (existsSync(join(bin, 'watched')) ? readFileSync(join(bin, 'watched'), 'utf8') : ''),
      calls: () => (existsSync(join(bin, 'calls.log')) ? readFileSync(join(bin, 'calls.log'), 'utf8').split('\n').filter(Boolean) : []),
      watches: () => (existsSync(join(bin, 'watches.log')) ? readFileSync(join(bin, 'watches.log'), 'utf8').split('\n').filter(Boolean) : []),
    };
  }

  /** One `gh run list` answer: a single run of `sha` in `status` (with `conclusion`), attempt 1. */
  const ROW = (sha: string, id: number, status: string, conclusion: string | null): Record<string, unknown>[] => [
    { databaseId: id, headSha: sha, status, conclusion, attempt: 1, url: `https://example.invalid/runs/${id}`, createdAt: '2026-01-01T00:00:00Z' },
  ];

  /**
   * The field timeline as consecutive `gh run list` answers (the last one repeats): no run yet (`[]`), then the same
   * run queued — found by discovery / the first watch lap — and, once the watch has exited 0, completed/success.
   */
  const ABSENT_THEN_GREEN = (sha: string): (readonly Record<string, unknown>[])[] => [
    [],
    ROW(sha, 4242, 'queued', null),
    ROW(sha, 4242, 'completed', 'success'),
  ];

  /**
   * A probe that loads the shipped INFO block with ROOT at `work` and runs `body`; argv: version, sha, scenario,
   * attempts, pollMs. The real `findRun` / `run` run here; `gh` on the probe's PATH is the fake CI written by
   * `writeFakeCi`, so a real wait would be milliseconds (every plan answer is instant) and a real `gh run watch`
   * exits with `FAKE_GH_WATCH_EXIT`. argv: version, sha, scenario, attempts, pollMs.
   */
  function writeGateProbe(work: string, body: string, name: string): string {
    const src = readFileSync(RELEASE_SCRIPT, 'utf8');
    const prelude = src.slice(0, src.indexOf('// 1. 前置检查')).replace(/^#!.*\n/, '');
    const probe = [
      `const ROOT = ${JSON.stringify(work)};`,
      prelude.replace(/^const ROOT = .*$/m, '').replace(/^export \{.*$/gm, ''),
      'const sha = process.argv[3];',
      'const scenario = JSON.parse(process.argv[4] || "{}");',
      // Wait budget for this probe: argv[5] = attempts, argv[6] = pollMs. An argv that is absent (or not a number)
      // takes the default — a literal `0` is a real value (instant polls), never "use the default".
      'const numArg = (raw, fallback) => (raw === undefined || raw === "" || Number.isNaN(Number(raw)) ? fallback : Number(raw));',
      'const opts = { attempts: numArg(process.argv[5], 90), pollMs: numArg(process.argv[6], 0) };',
      'let err = null;',
      'let out = null;',
      `try { out = await (async () => { ${body} })(); }`,
      'catch (e) { err = e instanceof Error ? e.message : String(e); }',
      "console.log('__REPORT__' + JSON.stringify({ err, out }));",
    ].join('\n');
    const probePath = join(work, name);
    writeFileSync(probePath, probe);
    writeFileSync(join(work, '.git', 'info', 'exclude'), `${name}\n`);
    return probePath;
  }

  function runGateProbe(
    root: string,
    probePath: string,
    sha: string,
    fake: FakeCi,
    scenario: Record<string, unknown> = {},
    extraEnv: Record<string, string> = {},
    opts: { attempts?: number; pollMs?: number } = {},
  ): { err: string | null; out: unknown; stdout: string; calls: string[] } {
    const r = spawnSync(process.execPath, [probePath, '1.0.0', sha, JSON.stringify(scenario), String(opts.attempts ?? 90), String(opts.pollMs ?? 0)], {
      cwd: root,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(30_000)),
      env: { ...process.env, PATH: `${fake.bin}${delimiter}${process.env.PATH ?? ''}`, BERRY_RELEASE_LOG_DIR: join(root, 'logs'), ...extraEnv },
    });
    const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('__REPORT__'));
    expect(line, `probe produced no report:\n${r.stdout}\n${r.stderr}`).toBeTruthy();
    const report = JSON.parse(line!.slice('__REPORT__'.length)) as { err: string | null; out: unknown };
    return { ...report, stdout: r.stdout ?? '', calls: fake.calls() };
  }

  itWithPrivateTree('5. e2e: absent → queued → watch exits 0 → completed/success is passed, and tagRelease publishes exactly once', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'berry-ci-watch-green-'));
    try {
      const { work, sha } = seedRepo(root);
      // Issue #1: the waiter hands back `passed` with id and url — not `absent` after a green watch.
      const waiter = writeGateProbe(
        work,
        'const out = await tryRun("ci.yml", sha, "CI gate", { attempts: 2, pollMs: 0, watchAttempts: 1 }); return out;',
        'waiter.mjs',
      );
      // Issue #2: the real gate over the real waiter (no `awaitRun` seam), counting publish calls.
      const gate = writeGateProbe(
        work,
        [
          'const published = [];',
          'const fakeDispatch = async () => { published.push("dispatch"); return { state: "absent" }; };',
          'const counting = (s) => { published.push(`publish:${s === sha}`); return { state: "ok" }; };',
          // The default gate is now `tryRun` (it answers `absent` instead of throwing), so the probe must pass the
          // instant wait budget too — otherwise the real 90 × 5s budget would run.
          'try { out = await tagRelease(sha, { ...opts, dispatchCi: fakeDispatch, publish: counting }); }',
          'catch (e) { return { error: e instanceof Error ? e.message : String(e), published }; }',
          'return { error: null, published };',
        ].join('\n'),
        'gate.mjs',
      );

      const watching = writeFakeCi(root, ABSENT_THEN_GREEN(sha));
      const waited = runGateProbe(root, waiter, sha, watching);
      expect(waited.err, `a watched green run must not be reported as absent:\n${waited.stdout}`).toBeNull();
      const out = waited.out as { state?: string; id?: string; url?: string };
      expect(out.state, `tryRun must return passed, got ${JSON.stringify(out)}\n${waited.stdout}`).toBe('passed');
      expect(out.id).toBe('4242');
      expect(out.url).toBe('https://example.invalid/runs/4242');
      expect(waited.calls.some((c) => c.startsWith('gh run watch 4242 ')), 'the run must be watched by id').toBe(true);
      expect(watching.watched(), 'gh run watch must have run before the green answer').toBe('4242');
      expect(waited.stdout, 'the green path logs "passed (run 4242)" before returning').toMatch(/passed \(run 4242\)/);
      // The only "no ci.yml run" text allowed here is the progress line of a poll that found no run yet.
      expect(waited.stdout).toMatch(/no ci\.yml run for .* yet/);
      expect(waited.stdout).not.toMatch(/no ci\.yml run (?:appeared )?for \w+ within/);

      const fake = writeFakeCi(root, ABSENT_THEN_GREEN(sha));
      const published = runGateProbe(root, gate, sha, fake);
      const res = published.out as { error: string | null; published: string[] };
      expect(res.error, `tagRelease must not throw on a watched green run:\n${published.stdout}`).toBeNull();
      expect(res.published, 'a watched green run publishes exactly once and never dispatches').toEqual(['publish:true']);
      expect(published.calls.filter((c) => c.startsWith('gh run watch 4242 ')), 'one watch of the one run').toHaveLength(1);
      expect(published.calls.some((c) => c.startsWith('gh workflow run')), 'no dispatch may be issued').toBe(false);
      expect(published.stdout).not.toMatch(/no ci\.yml run (?:appeared )?for \w+ within/);
      expect(localTag(work), 'the publish is a seam here; the gate creates no ref').toBe('');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30_000)));

  itWithPrivateTree('6. e2e: an empty run list is absent and never publishes; an in-flight run times out naming its id', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'berry-ci-watch-absent-'));
    try {
      const { work, sha } = seedRepo(root);
      const waiter = writeGateProbe(
        work,
        'const out = await awaitRun("ci.yml", sha, "CI gate", { attempts: 2, pollMs: 0 }); return out;',
        'waiter-absent.mjs',
      );
      const gate = writeGateProbe(
        work,
        [
          'const published = [];',
          'const fakeDispatch = async (wf, s) => tryRun(wf, s, "CI gate", { attempts: 2, pollMs: 0, watchAttempts: 1 });',
          'const counting = (s) => { published.push(`publish:${s === sha}`); return { state: "ok" }; };',
          'try { out = await tagRelease(sha, { dispatchCi: fakeDispatch, publish: counting, attempts: 2, pollMs: 0 }); return { error: null, published }; }',
          'catch (e) { return { error: e instanceof Error ? e.message : String(e), published }; }',
          'return { error: null, published };',
        ].join('\n'),
        'gate-absent.mjs',
      );

      // (i) No run was ever listed: the waiter answers `absent` itself (the gate words the refusal), nothing is
      //     watched, and the publisher is never reached.
      const empty = writeFakeCi(root, [[]]);
      const absent = runGateProbe(root, waiter, sha, empty);
      expect(absent.out).toBeNull();
      expect(absent.err).toMatch(/^CI gate: no ci\.yml run appeared for /);
      expect(absent.err).toMatch(/within 0s/);
      expect(absent.calls.filter((c) => c.startsWith('gh run watch')), 'nothing to watch').toEqual([]);

      const gated = runGateProbe(root, gate, sha, writeFakeCi(root, [[]]), {}, { BERRY_RELEASE_CI_WATCH_ATTEMPTS: '1' }, { attempts: 2, pollMs: 0 });
      const res = gated.out as { error: string | null; published: string[] };
      expect(res.published, 'an empty run list must never reach the publisher').toEqual([]);
      // The gate (`tryRun`) answers `absent`, `tagRelease` dispatches once, and the dispatched wait is absent too.
      expect(res.error).toMatch(/^CI gate: no ci\.yml run for /);
      expect(res.error).toMatch(/after dispatching a run/);
      expect(res.error).toMatch(/Refusing to tag v1\.0\.0/);
      expect(localTag(work)).toBe('');

      // (ii) The run exists and stays queued for the whole budget: the message names it and says it is still queued —
      //      it is NOT "no run appeared" (the run did appear).
      // The gate watches ONE run (`watchAttempts: 1` on the dispatch wait above): the run is found queued immediately
      // and never finishes, so the gate names it instead of claiming "no run appeared".
      const stillRunning = runGateProbe(root, gate, sha, writeFakeCi(root, [ROW(sha, 5555, 'queued', null)]), {}, { BERRY_RELEASE_CI_WATCH_ATTEMPTS: '1' }, { attempts: 2, pollMs: 0 });
      const slow = stillRunning.out as { error: string | null; published: string[] };
      expect(slow.published).toEqual([]);
      expect(slow.error).toMatch(/run 5555/);
      expect(slow.error).toMatch(/still queued/);
      expect(slow.error).not.toMatch(/no ci\.yml run (?:appeared )?for/);
      expect(slow.error).toMatch(/was still queued/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30_000)));

  itWithPrivateTree('7. e2e: each wait owns its budget — absent for all attempts → dispatch → absent for its own budget, never publishes; dispatch → green publishes once', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'berry-ci-watch-budget-'));
    try {
      const { work, sha } = seedRepo(root);
      // The real gate over the real waiters: wait 1 is the shipped `tryRun` (the default gate) with `attempts: 2,
      // pollMs: 0`; wait 2 is the dispatched run's own `tryRun` with `attempts: 2, pollMs: 0, watchAttempts: 3`.
      // With `pollMs: 0` discovery is 2 `gh run list` polls and the watch is one lap per watch attempt, so the totals
      // below are exact and no wall clock is measured.
      const gate = writeGateProbe(
        work,
        [
          'const published = [];',
          'const fakeDispatch = async (wf, s) => { published.push(`dispatch:${s === sha}`); return tryRun(wf, s, "CI gate", { attempts: opts.attempts, pollMs: opts.pollMs, watchAttempts: 3 }); };',
          'const counting = (s) => { published.push(`publish:${s === sha}`); return { state: "ok" }; };',
          // Only the dispatch seam and the publisher are faked: the gate is the shipped default (`tryRun`), so this
          // case really drives "gate absent → dispatch → the dispatched wait owns its own budget".
          'try { await tagRelease(sha, { ...opts, dispatchCi: fakeDispatch, publish: counting }); return { error: null, published }; }',
          'catch (e) { return { error: e instanceof Error ? e.message : String(e), published }; }',
        ].join('\n'),
        'gate-budget.mjs',
      );

      // (i) The run list is empty for EVERY poll: the gate spends its own 2 discovery polls and answers `absent`;
      //     `tagRelease` dispatches and the dispatched wait spends ITS OWN 2 discovery polls (no run ever appears, so
      //     there is nothing to watch) — 2 + 2 = 4 `gh run list` calls. A deadline leaked from the first wait would end
      //     the second one early (fewer calls) or end the release before the dispatch.
      const empty = writeFakeCi(root, [[]]);
      const absent = runGateProbe(root, gate, sha, empty, {}, {}, { attempts: 2, pollMs: 0 });


      const res = absent.out as { error: string | null; published: string[] };
      expect(res.published, 'an absent CI run must dispatch, and only dispatch').toEqual(['dispatch:true']);
      expect(res.error, 'the gate reports "no run" for our SHA').toMatch(/^CI gate: no ci\.yml run for /);
      expect(res.error).toMatch(/after dispatching a run/);
      expect(absent.calls.filter((c) => c.startsWith('gh run list')), 'both waits spent their own budgets').toHaveLength(4);
      expect(empty.watches(), 'nothing to watch while no run exists').toEqual([]);
      expect(localTag(work), 'nothing was tagged').toBe('');

      // (ii) Dispatch → the run appears queued, `gh run watch` exits 0 early while the run is still queued, and the
      //      run is green only after the second watch: the early exit costs one lap, not the release. Publishes once.
      // Call order (measured): the gate's 2 polls see no run (→ dispatch); the dispatched wait's discovery then sees
      // the run queued/in progress (its 2 polls + the loop's re-checks); `gh run watch` exits 0 early while the run is
      // still in flight, the re-check after it is still in flight, and the re-check after the SECOND watch is green.
      const queueThenGreen = (): (readonly Record<string, unknown>[])[] => [
        [],
        [],
        ROW(sha, 4243, 'queued', null),
        ROW(sha, 4243, 'queued', null),
        ROW(sha, 4243, 'queued', null),
        ROW(sha, 4243, 'in_progress', null),
        ROW(sha, 4243, 'in_progress', null),
        ROW(sha, 4243, 'completed', 'success'),
      ];
      const late = writeFakeCi(root, queueThenGreen());
      const green = runGateProbe(root, gate, sha, late, {}, { FAKE_GH_WATCH_EXIT: '0' });


      const gres = green.out as { error: string | null; published: string[] };
      expect(gres.error, `a dispatched run that goes green must let the tag through:\n${green.stdout}`).toBeNull();
      expect(gres.published, 'the dispatched run publishes exactly once').toEqual(['publish:true']);
      expect(green.calls.some((c) => c.startsWith('gh run list')), 'the gate and the dispatch both looked').toBe(true);
      // `gh run watch` exits 0 early while the run is still in flight, so the RUN STATE after each watch decides and
      // the loop re-checks and watches the same run again — it does not give up after the first early exit.
      expect(late.watches().length, 'each early watch exit is followed by another watch of the same run').toBeGreaterThanOrEqual(2);
      expect(new Set(late.watches()), 'every watch is of the dispatched run').toEqual(new Set(['4243']));
      expect(green.stdout).toMatch(/watch on run 4243 exited without a conclusion/);
      expect(green.stdout).toMatch(/passed \(run 4243\)/);

      // (iii) Same timeline, but every watch exits non-zero (a dead gh) while the run is still in flight: a dead watch
      //       is a back-off, not the answer — the run keeps being re-checked and re-watched, and the RUN STATE decides
      //       the outcome (here it goes green, so the tag is published, and only once).
      const dying = writeFakeCi(root, queueThenGreen());
      const stuck = runGateProbe(root, gate, sha, dying, {}, { FAKE_GH_WATCH_EXIT: '1' });
      const sres = stuck.out as { error: string | null; published: string[] };
      expect(sres.error, `a run that goes green after dead watches must still tag:\n${stuck.stdout}`).toBeNull();
      expect(sres.published, 'published exactly once, despite the dead watches').toEqual(['publish:true']);
      expect(dying.watches().length, 'a failed watch is retried until the deadline').toBeGreaterThanOrEqual(2);
      expect(sres.published.filter((e) => e.startsWith('publish:'))).toHaveLength(1);

      // (iv) Wall clock, not a shared clock: wait 1 watches a REAL 120ms budget on a queued run (its deadline is
      //      really set and spent), then the dispatch's wait gets a full budget of its own (10 x 40ms). A module-level
      //      deadline would make wait 2 inherit wait 1's expired clock and give up after ~1 poll instead of 10.
      const timedGate = writeGateProbe(
        work,
        [
          'const published = [];',
          'const fakeDispatch = async (wf, s) => { published.push(`dispatch:${s === sha}`); return tryRun(wf, s, "CI gate", { attempts: 10, pollMs: 40, watchAttempts: 1 }); };',
          'const counting = (s) => { published.push(`publish:${s === sha}`); return { state: "ok" }; };',
          'const first = await tryRun("ci.yml", sha, "CI gate", { attempts: 1, pollMs: 40, watchAttempts: 1 });',
          'if (first.state !== "pending") return { error: `first wait saw ${first.state}`, published, first };',
          'try { await tagRelease(sha, { attempts: 3, pollMs: 40, awaitRun: () => ({ state: "absent" }), dispatchCi: fakeDispatch, publish: counting }); return { error: null, published, first }; }',
          'catch (e) { return { error: e instanceof Error ? e.message : String(e), published, first }; }',
        ].join('\n'),
        'gate-timed.mjs',
      );
      const timed = writeFakeCi(root, [ROW(sha, 7777, 'queued', null)]);
      const realClock = runGateProbe(root, timedGate, sha, timed, {}, {}, { attempts: 3, pollMs: 40 });
      const tres = realClock.out as { error: string | null; published: string[]; first: { state: string } };
      expect(tres.first.state, 'wait 1 really watched a queued run to its deadline').toBe('pending');
      expect(tres.published, 'the timed gate dispatches and never publishes').toEqual(['dispatch:true']);
      // wait 1: 1 discovery poll + 3 watch laps; wait 2: its own 10 discovery polls — a shared, spent deadline would
      // leave wait 2 a single poll (and no dispatch at all).
      expect(timed.watches().length, 'wait 1 watched its run').toBeGreaterThanOrEqual(1);
      expect(tres.error, 'the gate names the still-running run it waited on').toMatch(/was still queued|no ci\.yml run for/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30_000)));
});
