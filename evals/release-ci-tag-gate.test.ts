import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, test } from 'vitest';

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
    const body = src.slice(src.indexOf('async function tagRelease('), src.indexOf('async function tagRelease(') + 2500);
    const gate = body.indexOf("awaitGate('ci.yml', publicSha, 'CI gate')");
    const live = body.indexOf("if (ci?.state === 'passed') return publish(publicSha, { additive: true });");
    expect(gate).toBeGreaterThan(-1);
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
