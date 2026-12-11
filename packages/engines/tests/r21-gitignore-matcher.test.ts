import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isIgnored, loadGitignore } from '../src/judge-closure-gitignore.js';

// ---------------------------------------------------------------------------------------------------------------------
/**
 * R21: `judge-closure-gitignore.ts` vs the real `git check-ignore` oracle.
 *
 * The matcher claims to support line patterns, `#` comments, `!` negation, trailing-`/` directory rules, `*` `?` `**`
 * globs and leading-`/` anchoring. Only its caller contract matters here: it is consulted by `judge-closure-relock.ts`
 * (`isBuildOutputSpec`) to decide whether a specifier path is a gitignored build output. A false "not ignored" keeps a
 * built artifact blocked; a false "ignored" white-lists a source path out of the closure, so the two must agree with
 * git on the rules that appear in real repos.
 *
 * Every case below builds a real temporary git repository, writes real `.gitignore` files, asks the implementation
 * (`loadGitignore` + `isIgnored`) and asks git (`git check-ignore --no-index -q`), and asserts they agree. `git` is the
 * oracle; the implementation is never patched here.
 */

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r21-gitignore-'));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(root: string, relPath: string, content = ''): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** A repository whose root `.gitignore` is `rootGitignore` (plus optional nested files). */
function makeRepo(gitignore: string, extraIgnoreFiles: Record<string, string> = {}): string {
  const root = makeTempRepo();
  writeRepoFile(root, '.gitignore', gitignore);
  for (const [rel, body] of Object.entries(extraIgnoreFiles)) writeRepoFile(root, rel, body);
  const res = spawnSync('git', ['init', '-q', '.'], { cwd: root, encoding: 'utf8' });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`git init failed (${res.status}): ${res.stderr}`);
  return root;
}

/** git as oracle: `--no-index` asks git for the ignore verdict regardless of what is tracked. */
function gitCheckIgnore(root: string, rel: string): boolean {
  const res = spawnSync('git', ['check-ignore', '--no-index', '-q', '--', rel], { cwd: root, encoding: 'utf8' });
  if (res.error) throw res.error;
  // 0 = ignored, 1 = not ignored; anything else is an oracle failure, not a verdict.
  if (res.status !== 0 && res.status !== 1) {
    throw new Error(`git check-ignore failed (${res.status}) for ${rel}: ${res.stderr}`);
  }
  return res.status === 0;
}

function implIgnored(root: string, rel: string): boolean {
  return isIgnored(loadGitignore(root), rel);
}

/**
 * One implementation-vs-git comparison; the message names the concrete path when they disagree. Both sides are
 * booleans so the failure diff is readable (`ignored` vs `git`) without attaching a custom reporter.
 */
function expectParity(root: string, rel: string): void {
  expect(implIgnored(root, rel), rel).toBe(gitCheckIgnore(root, rel));
}

/** Compares a whole case table against git and returns the disagreeing rows (empty when fully in parity). */
function parityTable(root: string, rows: readonly (readonly [rel: string, desc: string])[]): string[] {
  return rows
    .filter(([rel]) => implIgnored(root, rel) !== gitCheckIgnore(root, rel))
    .map(
      ([rel]) =>
        `${desc} (${rel}): impl=${implIgnored(root, rel) ? 'ignored' : 'not-ignored'} git=${gitCheckIgnore(root, rel) ? 'ignored' : 'not-ignored'}`,
    );
}

describe('R21 gitignore matcher: parity with git check-ignore', () => {
  // 1) A plain file rule ignores exactly that name, at any depth, and nothing else.
  it('1) file rule `foo.txt` agrees with git', () => {
    const root = makeRepo('foo.txt\n');
    expect(gitCheckIgnore(root, 'foo.txt')).toBe(true);
    expectParity(root, 'foo.txt');
    for (const rel of ['foo.txt.bak', 'bar.txt', 'src/foo.txt', 'src/bar.txt']) {
      expectParity(root, rel);
    }
  });

  // 2) `build/` is a directory-only rule: the directory and everything under it are ignored.
  it('2) directory rule `build/` agrees with git', () => {
    const root = makeRepo('build/\n');
    writeRepoFile(root, 'build/artifacts/x.js');
    expect(gitCheckIgnore(root, 'build/artifacts/x.js')).toBe(true);
    expectParity(root, 'build/');
    expectParity(root, 'build/artifacts/x.js');
    expectParity(root, 'build/artifacts/');
    expectParity(root, 'src/build/artifacts/x.js');
    expectParity(root, 'src/main.js');
  });

  // 3) Unanchored directory names (`dist`, `build`, `out`) match a directory of that name at any depth.
  it('3) unanchored `dist`, `build`, `out` agree with git for their children', () => {
    const root = makeRepo('dist\nbuild\nout\n');
    writeRepoFile(root, 'dist/bundle.js');
    const rows: (readonly [string, string])[] = [
      ['dist/bundle.js', 'dist child'],
      ['build/artifacts/x.js', 'build child'],
      ['out/index.html', 'out child'],
      ['packages/app/dist/bundle.js', 'nested dist child'],
      ['src/build/artifacts/x.js', 'nested build child'],
      ['src/dist.js', 'not a dist directory'],
      ['src/out/index.ts', 'nested out child'],
    ];
    for (const [rel] of rows) expectParity(root, rel);
    expect(parityTable(root, rows)).toEqual([]);
  });

  it('3b) same names with a trailing `/` (`dist/`, `build/`, `out/`) agree with git', () => {
    const root = makeRepo('dist/\nbuild/\nout/\n');
    const rows: (readonly [string, string])[] = [
      ['dist/bundle.js', 'dist/ child'],
      ['build/artifacts/x.js', 'build/ child'],
      ['out/index.html', 'out/ child'],
      ['packages/app/dist/bundle.js', 'nested dist/ child'],
      ['src/dist.js', 'not a dist directory'],
    ];
    for (const [rel] of rows) expectParity(root, rel);
    expect(parityTable(root, rows)).toEqual([]);
  });

  // 4) A leading slash anchors the rule to the repository root.
  it('4) anchored `/root.txt` matches only the repo root', () => {
    const root = makeRepo('/root.txt\n');
    expect(gitCheckIgnore(root, 'root.txt')).toBe(true);
    expectParity(root, 'root.txt');
    for (const rel of ['sub/root.txt', 'a/b/root.txt', 'sub/notroot.txt']) expectParity(root, rel);
  });

  it('4b) anchored `/build/` matches only the root build directory', () => {
    const root = makeRepo('/build/\n');
    expect(gitCheckIgnore(root, 'build/x.js')).toBe(true);
    expectParity(root, 'build/x.js');
    for (const rel of ['packages/app/build/x.js', 'src/build/x.js']) expectParity(root, rel);
  });

  // 5) Nested `.gitignore` files apply only inside their directory.
  it('5) nested `.gitignore` agrees with git', () => {
    const root = makeRepo('*.log\n', { 'sub/.gitignore': 'secret.txt\n*.tmp\n' });
    writeRepoFile(root, 'sub/secret.txt');
    const rows: (readonly [string, string])[] = [
      ['sub/secret.txt', 'nested rule'],
      ['secret.txt', 'root file with nested-only name'],
      ['sub/deep/other.txt', 'nested-dir unrelated file'],
      ['sub/x.tmp', 'nested glob in scope'],
      ['x.tmp', 'nested glob out of scope'],
      ['sub/a.log', 'root rule inside nested dir'],
      ['a.log', 'root rule'],
    ];
    for (const [rel] of rows) expectParity(root, rel);
    expect(parityTable(root, rows)).toEqual([]);
  });

  it('5b) nested `.gitignore` negation re-includes a root-ignored file', () => {
    const root = makeRepo('*.log\n', { 'docs/.gitignore': '!keep.log\n' });
    const rows: (readonly [string, string])[] = [
      ['docs/keep.log', 'nested negation'],
      ['other/keep.log', 'out of nested scope'],
      ['docs/other.log', 'still ignored'],
    ];
    for (const [rel] of rows) expectParity(root, rel);
    expect(parityTable(root, rows)).toEqual([]);
  });

  // 6) Bulk oracle sweep: one mixed repo, every row checked against git.
  it('6) mixed real-world ignore file agrees with git row by row', () => {
    const gitignore = [
      '# deps',
      'node_modules/',
      '.env',
      '*.local',
      '',
      '# build output',
      'dist/',
      'build',
      'out/',
      'coverage',
      '/target',
      '*.tsbuildinfo',
      '',
      '# logs',
      'logs/',
      '!logs/keep.log',
      '',
      '# anchored',
      '/root.txt',
    ].join('\n');
    const root = makeRepo(gitignore, { 'packages/app/.gitignore': 'generated/\n' });
    const rows: (readonly [string, string])[] = [
      ['node_modules/a/index.js', 'node_modules dir'],
      ['packages/app/node_modules/a/index.js', 'nested node_modules'],
      ['.env', 'dotfile'],
      ['src/.env', 'nested dotfile'],
      ['.env.example', 'not the dotfile'],
      ['vite.config.local', '*.local'],
      ['dist/index.js', 'root dist'],
      ['packages/app/dist/index.js', 'nested dist'],
      ['build/artifacts/x.js', 'root build'],
      ['packages/app/build/artifacts/x.js', 'nested build'],
      ['out/index.js', 'root out'],
      ['packages/app/out/index.js', 'nested out'],
      ['coverage/lcov.info', 'coverage dir'],
      ['target/debug/app', 'anchored target'],
      ['packages/app/target/debug/app', 'nested target (git: not ignored)'],
      ['tsconfig.tsbuildinfo', 'glob file'],
      ['logs/app.log', 'logs dir'],
      ['logs/keep.log', 'negated inside ignored dir'],
      ['root.txt', 'anchored file'],
      ['src/root.txt', 'anchored file outside root'],
      ['packages/app/generated/schema.ts', 'nested .gitignore'],
      ['src/generated/schema.ts', 'nested rule out of scope'],
      ['src/main.ts', 'plain source'],
      ['packages/app/src/main.ts', 'plain nested source'],
    ];
    for (const [rel] of rows) expectParity(root, rel);
    expect(parityTable(root, rows)).toEqual([]);
  });

  it('6b) `**` globs agree with git', () => {
    const root = makeRepo('**/gen/*.js\nsrc/**/*.map\n');
    const rows: (readonly [string, string])[] = [
      ['gen/a.js', '**/gen at root'],
      ['pkg/gen/a.js', '**/gen nested'],
      ['pkg/gen/a.ts', '**/gen wrong ext'],
      ['src/a/x.js.map', 'src/**/*.map'],
      ['src/a/b/x.js.map', 'src/**/*.map deep'],
      ['a/b/x.js.map', 'src/**/*.map out of scope'],
    ];
    for (const [rel] of rows) expectParity(root, rel);
    expect(parityTable(root, rows)).toEqual([]);
  });
});
