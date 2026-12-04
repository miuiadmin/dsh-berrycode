#!/usr/bin/env node
/**
 * Large-Project Demo #58:
 * Nested Worktree (worktree-of-worktree) + `git bisect run` Regression Hunt
 * (12-Commit Seeded History + Real Linked `git worktree` (`wt-hotfix`) + NESTED Worktree
 * (`wt-nested`) Added FROM INSIDE the Linked Worktree + Mid-Bisect Detached-HEAD Control Plane +
 * Out-of-Lease Rollback Preserving Bisect State + `git bisect run node --test` First-Bad-Commit
 * Proof + Nested-Worktree T2 RED->GREEN + Locked-Test Byte-Exact Rollback + Deep CJK-Free CLI +
 * Curia Strict + Three-Worktree Cleanup Audit).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo + 2 linked worktrees + external
 * `$DSH_HOME`. The shared scaffolding lives in `examples/lib/domain-harness.mjs`.
 *
 * Run with: node examples/run-nested-worktree-bisect-demo.mjs
 */
import assert from 'node:assert/strict';
import { reviewT2Fixture } from './lib/clarification-fixture.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import {
  gitSync,
  gitWithInput,
  hr,
  importBuiltHost,
  loadBuiltClient,
  parseJson,
  runCompiledCli,
  runDomainDemo,
  stage,
  CHECK_DOCS_SRC,
} from './lib/domain-harness.mjs';

const COMMIT_COUNT = 12;
const REGRESSION_COMMIT = 8; // first bad commit: computeTax rate 0.06 -> 0.6 regression


const CALC_GOOD = [
  'export function computeTax(amount, rate = 0.06) {',
  '  if (!Number.isFinite(amount) || amount < 0) {',
  "    throw new RangeError('amount must be a non-negative finite number');",
  '  }',
  '  return Math.round(amount * rate * 100) / 100;',
  '}',
  '',
].join('\n');

const CALC_REGRESSION = [
  'export function computeTax(amount, rate = 0.6) {',
  '  if (!Number.isFinite(amount) || amount < 0) {',
  "    throw new RangeError('amount must be a non-negative finite number');",
  '  }',
  '  return Math.round(amount * rate * 100) / 100;',
  '}',
  '',
].join('\n');

const CALC_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { computeTax } from '../src/calc.mjs';",
  '',
  "test('computeTax applies the verified 6% ledger rate', () => {",
  '  assert.equal(computeTax(100), 6);',
  '  assert.equal(computeTax(0), 0);',
  '  assert.equal(computeTax(250), 15);',
  '});',
  '',
].join('\n');

// Portable `git bisect run` oracle. Invoked as plain `node <abs script> <abs repo>` (no shebang/env or
// macOS-only tooling). It runs the locked `node --test` oracle via an ABSOLUTE test path and collapses the
// child exit status to a clean 0(good)/1(bad) so git bisect never sees 125(skip)/126/127/128+(abort) codes.
const BISECT_RUN_SCRIPT = [
  "import { spawnSync } from 'node:child_process';",
  "import { realpathSync } from 'node:fs';",
  "import { join } from 'node:path';",
  'const repo = realpathSync(process.argv[2]);',
  "const r = spawnSync(process.execPath, ['--test', join(repo, 'tests', 'calc.test.mjs')], {",
  '  cwd: repo,',
  "  stdio: 'inherit',",
  "  env: { ...process.env, LC_ALL: 'C' },",
  '});',
  'process.exit(r.status === 0 ? 0 : 1);',
  '',
].join('\n');

// ============================================================================
// 12-commit fast-import seed + linked worktree wt-hotfix + NESTED worktree wt-nested
// ============================================================================

function seedHistory(mainRepo) {
  const lines = [];
  lines.push('blob', 'mark :1', `data ${Buffer.byteLength(CALC_GOOD)}`, CALC_GOOD.replace(/\n$/, ''));
  lines.push('blob', 'mark :2', `data ${Buffer.byteLength(CALC_TEST)}`, CALC_TEST.replace(/\n$/, ''));
  lines.push('blob', 'mark :3', `data ${Buffer.byteLength(CALC_REGRESSION)}`, CALC_REGRESSION.replace(/\n$/, ''));
  const rootFiles = [
    ['.gitignore', 'node_modules/\ndist/\n.env.local\n'],
    ['package.json', '{\n  "name": "nested-worktree-bisect-ledger",\n  "private": true,\n  "type": "module"\n}\n'],
    ['README.md', '# Nested Worktree Bisect Ledger\n\n12-commit seeded history with a computeTax regression at commit 8, hunted via `git bisect run` across a nested worktree topology.\n'],
    ['src/a/b/c/leaf.mjs', 'export const DEEP_LEAF = 58;\n'],
  ];
  for (let c = 1; c <= COMMIT_COUNT; c += 1) {
    lines.push('commit refs/heads/main', `mark :${100 + c}`);
    const msg = c === REGRESSION_COMMIT ? 'feat(ledger): tune tax rate (REGRESSION)' : `chore(ledger): seed commit ${c}`;
    lines.push(
      'author Bisect Ledger Release <release@bisect-ledger.local> 1767225600 +0000',
      'committer Bisect Ledger Release <release@bisect-ledger.local> 1767225600 +0000',
      `data ${Buffer.byteLength(msg)}`,
      msg,
    );
    if (c > 1) lines.push(`from :${100 + c - 1}`);
    if (c === 1) {
      lines.push('M 100644 :1 src/calc.mjs', 'M 100644 :2 tests/calc.test.mjs');
      for (const [rel, body] of rootFiles) lines.push(`M 100644 inline ${rel}`, `data ${Buffer.byteLength(body)}`, body.replace(/\n$/, ''));
    } else if (c === REGRESSION_COMMIT) {
      lines.push('M 100644 :3 src/calc.mjs');
    } else {
      const note = `ledger note ${c}\n`;
      lines.push(`M 100644 inline notes/log-${String(c).padStart(2, '0')}.txt`, `data ${Buffer.byteLength(note)}`, note.replace(/\n$/, ''));
    }
  }
  lines.push('done');
  execFileSync('git', ['-c', 'gc.auto=0', 'fast-import', '--quiet'], {
    cwd: mainRepo,
    input: `${lines.join('\n')}\n`,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  gitSync(mainRepo, ['reset', '--hard', 'HEAD']);
}

function createNestedWorktreeBisectSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-nested-worktree-bisect-demo-')));
  try {
    const mainRepo = join(root, 'main-repo');
    const wtHotfix = join(root, 'wt-hotfix');
    const wtNested = join(root, 'wt-nested');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    gitSync(mainRepo, ['init', '-b', 'main']);
    gitSync(mainRepo, ['config', 'user.name', 'Bisect Ledger Release']);
    gitSync(mainRepo, ['config', 'user.email', 'release@bisect-ledger.local']);
    gitSync(mainRepo, ['config', 'gc.auto', '0']);
    seedHistory(mainRepo);

    const commitShas = [];
    for (let c = 1; c <= COMMIT_COUNT; c += 1) {
      commitShas.push(gitSync(mainRepo, ['rev-list', '--max-count=1', `--skip=${COMMIT_COUNT - c}`, 'HEAD']));
    }

    // Linked worktree wt-hotfix, then NESTED worktree wt-nested added FROM INSIDE wt-hotfix.
    gitSync(mainRepo, ['worktree', 'add', '-q', '-b', 'hotfix/base', wtHotfix]);
    gitSync(wtHotfix, ['worktree', 'add', '-q', '-b', 'nested/fix', wtNested]);

    return { root, mainRepo, wtHotfix, wtNested, dshHome, commitShas };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Independent Isolated Compiled DSH Host Runtime Harness
// ============================================================================
// ============================================================================
// Main live execution (Nested Worktree + Bisect Regression Hunt)
// ============================================================================

async function main() {
  await runDomainDemo({
    slug: 'nested-worktree-bisect',
    domain: 'Nested Worktree + git bisect run Regression Hunt',
    services: ['src', 'tests', 'notes'],
    languages: ['javascript'],
    oracleFiles: ['tests/calc.test.mjs'],
    tierLadder: [2],
    createSandbox: () => createNestedWorktreeBisectSandbox(),
    async run(demo) {
  const sandbox = demo.sandbox;
  const { root, mainRepo, wtHotfix, wtNested, dshHome, commitShas } = sandbox;
  let worktreesRemoved = false;
  const { GitWorkspaceEngine, execHardenedGit, inspectGitHead, listDirtyPaths, resolveExternalDbPath, verifyGitControlPlane } = demo.engines;
  const { verifyEventHashChain } = demo.core;
  const headSha = commitShas[COMMIT_COUNT - 1];
  const goodSha = commitShas[0];
  const regressionSha = commitShas[REGRESSION_COMMIT - 1];

  console.log(
    'Large-Project Demo #58: Nested Worktree (worktree-of-worktree) + git bisect run Regression Hunt (12-commit history + wt-hotfix + wt-nested)',
  );
  console.log(`Temp Main repo : ${mainRepo}`);
  console.log(`Temp Hotfix wt : ${wtHotfix}`);
  console.log(`Temp Nested wt : ${wtNested}`);
  console.log(`External DSH   : ${dshHome}`);

  // ==========================================================================
  // Stage 1 — Nested Worktree Topology + Shared Control Plane + External state.db
  // ==========================================================================
  stage(1, 'Nested Worktree Topology (worktree added FROM a linked worktree) + Shared Control Plane + External state.db');

  const wtList = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => realpathSync(l.slice('worktree '.length).trim()));
  assert.equal(wtList.length, 3, `Expected 3 active worktrees, got ${wtList.length}`);
  assert.ok(wtList.includes(mainRepo) && wtList.includes(wtHotfix) && wtList.includes(wtNested));

  // wt-nested was added from INSIDE wt-hotfix: its .git pointer still resolves into the MAIN common dir.
  assert.equal(lstatSync(join(mainRepo, '.git')).isDirectory(), true);
  assert.equal(lstatSync(join(wtHotfix, '.git')).isFile(), true);
  assert.equal(lstatSync(join(wtNested, '.git')).isFile(), true);
  const nestedGitdirRaw = readFileSync(join(wtNested, '.git'), 'utf8');
  assert.ok(nestedGitdirRaw.startsWith('gitdir: '), 'wt-nested .git must be a gitdir pointer file');
  const nestedGitdir = realpathSync(resolve(wtNested, nestedGitdirRaw.slice('gitdir: '.length).trim()));
  assert.ok(nestedGitdir.startsWith(`${realpathSync(join(mainRepo, '.git'))}/worktrees/`), 'nested worktree metadata must live in the main .git/worktrees');

  const hiMain = inspectGitHead(mainRepo);
  const hiHotfix = inspectGitHead(wtHotfix);
  const hiNested = inspectGitHead(wtNested);
  assert.equal(hiMain.ok, true, `inspectGitHead(mainRepo) failed: ${hiMain.ok ? '' : hiMain.detail}`);
  assert.equal(hiHotfix.ok, true, `inspectGitHead(wtHotfix) failed: ${hiHotfix.ok ? '' : hiHotfix.detail}`);
  assert.equal(hiNested.ok, true, `inspectGitHead(wtNested) failed: ${hiNested.ok ? '' : hiNested.detail}`);
  assert.equal(realpathSync(hiMain.commonDir), realpathSync(hiHotfix.commonDir));
  assert.equal(realpathSync(hiMain.commonDir), realpathSync(hiNested.commonDir));
  assert.equal(hiMain.headOid, headSha);
  assert.equal(hiHotfix.headOid, headSha);
  assert.equal(hiNested.headOid, headSha);

  const [revMain, revHotfix, revNested] = await Promise.all([
    execHardenedGit(mainRepo, ['rev-parse', '--git-common-dir']),
    execHardenedGit(wtHotfix, ['rev-parse', '--git-common-dir']),
    execHardenedGit(wtNested, ['rev-parse', '--git-common-dir']),
  ]);
  assert.equal(revMain.exitCode, 0);
  assert.equal(revHotfix.exitCode, 0);
  assert.equal(revNested.exitCode, 0);
  const dbMain = resolveExternalDbPath(resolve(mainRepo, revMain.stdout.trim()), dshHome);
  const dbHotfix = resolveExternalDbPath(resolve(wtHotfix, revHotfix.stdout.trim()), dshHome);
  const dbNested = resolveExternalDbPath(resolve(wtNested, revNested.stdout.trim()), dshHome);
  assert.equal(dbMain.dbPath, dbHotfix.dbPath);
  assert.equal(dbMain.dbPath, dbNested.dbPath);
  assert.ok(dbMain.dbPath.startsWith(dshHome));
  const sharedDbPath = dbMain.dbPath;

  const cpChecks = [];
  for (const [name, repo] of [['main', mainRepo], ['hotfix', wtHotfix], ['nested', wtNested]]) {
    const cp = await verifyGitControlPlane(repo);
    assert.equal(cp.ok, true, `verifyGitControlPlane(${name}) failed: ${cp.detail}`);
    assert.match(cp.digest, /^[0-9a-f]{64}$/);
    cpChecks.push(`${name}=PASS`);
    assert.deepEqual(await listDirtyPaths(repo), [], `Expected clean ${name} worktree`);
  }

  console.log(
    `Topology       : 3 worktrees (main, wt-hotfix, wt-nested) | nestedAddedFrom=wt-hotfix | nestedMeta=main/.git/worktrees | commonDirIdentical=true | inspectGitHead(3/3)=PASS`,
  );
  console.log(
    `Shared state.db: repoHash=${dbMain.repoHash} | tripleWorktreeIdentical=true | controlPlane=${cpChecks.join(', ')} | .dshInCheckouts=0`,
  );

  // ==========================================================================
  // Stage 2 — Mid-Bisect Detached HEAD + Out-of-Lease Rollback Preserving Bisect State + bisect run First-Bad Proof
  // ==========================================================================
  stage(2, 'git bisect Detached-HEAD Control Plane + Out-of-Lease Rollback Preserving Bisect State + git bisect run node --test First-Bad-Commit Proof');

  gitSync(mainRepo, ['bisect', 'start']);
  gitSync(mainRepo, ['bisect', 'good', goodSha]);
  gitSync(mainRepo, ['bisect', 'bad', headSha]);
  const bisectStatePath = join(mainRepo, '.git', 'BISECT_EXPECTED_REV');
  assert.equal(existsSync(bisectStatePath), true, 'BISECT_EXPECTED_REV must exist mid-bisect');
  const midHead = gitSync(mainRepo, ['rev-parse', 'HEAD']);
  assert.notEqual(midHead, headSha, 'bisect must checkout a detached midpoint');
  const symRefProbe = spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: mainRepo, encoding: 'utf8' });
  assert.ok(symRefProbe.status !== 0 || symRefProbe.stdout.trim() === '', 'bisect HEAD must be detached');
  const midCalc = readFileSync(join(mainRepo, 'src/calc.mjs'), 'utf8');

  // Engine snapshot/reconcile on the detached mid-bisect HEAD: unauthorized write rolled back, bisect state preserved.
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const snapBisect = await gitEngine.capturePreDispatchSnapshot(mainRepo, ['tests/calc.test.mjs']);
  writeFileSync(join(mainRepo, 'src/calc.mjs'), '// MALICIOUS-MID-BISECT-WRITE\nexport const EVIL = true;\n', 'utf8');
  const recBisect = await gitEngine.reconcilePostDispatch({
    repoRoot: mainRepo,
    snapshot: snapBisect,
    forbiddenGlobs: ['src/calc.mjs'],
    lockedPaths: ['tests/calc.test.mjs'],
  });
  assert.equal(recBisect.ok, false, 'Expected mid-bisect unauthorized write to be blocked');
  assert.equal(recBisect.violationCode, 'FIREWALL_BLOCKED');
  assert.ok(recBisect.rolledBackPaths.includes('src/calc.mjs'));
  assert.equal(readFileSync(join(mainRepo, 'src/calc.mjs'), 'utf8'), midCalc, 'mid-bisect calc must be restored byte-exact');
  assert.equal(existsSync(bisectStatePath), true, 'bisect state must survive out-of-lease rollback');
  assert.equal(gitSync(mainRepo, ['rev-parse', 'HEAD']), midHead, 'detached bisect HEAD must not move');
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected clean mid-bisect worktree after rollback');

  // Characterization: bisect is NOT a merge/rebase state -> a plumbing-fabricated UU is rolled back (W87-01 gate).
  // Build 3 distinct root trees (base/ours/theirs calc blobs all differ) via mktree, no merge/rebase state created.
  const treeWithCalc = (blob) => {
    const srcLines = gitSync(mainRepo, ['ls-tree', `${midHead}:src`]).split('\n').filter(Boolean)
      .map((l) => (l.endsWith('\tcalc.mjs') ? `100644 blob ${blob}\tcalc.mjs` : l));
    const srcTree = gitWithInput(mainRepo, ['mktree'], `${srcLines.join('\n')}\n`);
    const rootLines = gitSync(mainRepo, ['ls-tree', midHead]).split('\n').filter(Boolean)
      .map((l) => (l.endsWith('\tsrc') ? `040000 tree ${srcTree}\tsrc` : l));
    return gitWithInput(mainRepo, ['mktree'], `${rootLines.join('\n')}\n`);
  };
  const blobGood = gitSync(mainRepo, ['rev-parse', `${goodSha}:src/calc.mjs`]);
  const blobRegression = gitSync(mainRepo, ['rev-parse', `${regressionSha}:src/calc.mjs`]);
  const oursContent = '// FABRICATED-OURS\n';
  const blobOurs = gitWithInput(mainRepo, ['hash-object', '-w', '--stdin'], oursContent);
  const baseTree = treeWithCalc(blobGood), oursTree = treeWithCalc(blobOurs), theirsTree = treeWithCalc(blobRegression);
  const snapUU = await gitEngine.capturePreDispatchSnapshot(mainRepo, []);
  writeFileSync(join(mainRepo, 'src/calc.mjs'), oursContent, 'utf8');
  gitSync(mainRepo, ['update-index', '--cacheinfo', `100644,${blobOurs},src/calc.mjs`]);
  gitSync(mainRepo, ['update-index', '--refresh']);
  gitSync(mainRepo, ['read-tree', '-m', baseTree, oursTree, theirsTree]);
  writeFileSync(join(mainRepo, 'src/calc.mjs'), '// FABRICATED-UU-MALICIOUS\n', 'utf8');
  assert.ok(gitSync(mainRepo, ['ls-files', '-u']).includes('src/calc.mjs'), 'read-tree -m must fabricate a UU record');
  assert.equal(existsSync(join(mainRepo, '.git', 'MERGE_HEAD')), false, 'no real merge in progress');
  const recUU = await gitEngine.reconcilePostDispatch({
    repoRoot: mainRepo,
    snapshot: snapUU,
    forbiddenGlobs: ['src/calc.mjs'],
    lockedPaths: [],
  });
  assert.equal(recUU.ok, false);
  assert.ok(recUU.rolledBackPaths.includes('src/calc.mjs'), 'fabricated UU without merge state must be rolled back');
  assert.equal(gitSync(mainRepo, ['ls-files', '-u']), '', 'fabricated unmerged stages must be cleared');
  assert.equal(readFileSync(join(mainRepo, 'src/calc.mjs'), 'utf8'), midCalc);
  assert.equal(existsSync(bisectStatePath), true, 'bisect state must survive fabricated-UU rollback');

  // Real `git bisect run` hunts the first bad commit via a portable plain-`node` wrapper script (absolute
  // paths + clean 0/1 exit codes), kept OUTSIDE the repo so it never pollutes the worktree purity audit.
  const bisectRunScript = join(root, 'bisect-run.mjs');
  writeFileSync(bisectRunScript, BISECT_RUN_SCRIPT, 'utf8');
  const bisectRun = spawnSync('git', ['-c', 'gc.auto=0', 'bisect', 'run', process.execPath, bisectRunScript, mainRepo], {
    cwd: mainRepo,
    env: { ...process.env, LC_ALL: 'C' },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
  });
  assert.equal(bisectRun.status, 0, `git bisect run failed:\n${bisectRun.stdout}\n${bisectRun.stderr}`);
  assert.ok(bisectRun.stdout.includes(regressionSha.slice(0, 7)) || bisectRun.stdout.includes('first bad commit'), `bisect run must identify the regression commit:\n${bisectRun.stdout}`);
  const bisectLog = gitSync(mainRepo, ['bisect', 'log']);
  // git 版本差异：新版打印 `# first 'bad' commit:`（bad 带引号），旧版打印 `# first bad commit:`——两者都接受。
  const firstBadRe = /# first '?bad'? commit:/;
  assert.ok(firstBadRe.test(bisectLog), `bisect log must record first bad commit:\n${bisectLog}`);
  const firstBadLine = bisectLog.split('\n').find((l) => firstBadRe.test(l));
  assert.ok(firstBadLine.includes(regressionSha), `first bad commit must be commit ${REGRESSION_COMMIT} (${regressionSha}), got: ${firstBadLine}`);
  gitSync(mainRepo, ['bisect', 'reset']);
  assert.equal(existsSync(bisectStatePath), false, 'bisect state must be gone after bisect reset');
  assert.equal(gitSync(mainRepo, ['rev-parse', 'HEAD']), headSha, 'bisect reset must restore original HEAD');
  assert.equal(gitSync(mainRepo, ['symbolic-ref', 'HEAD']), 'refs/heads/main');
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected clean main after bisect reset');

  console.log(
    `Mid-bisect     : detachedHEAD=${midHead.slice(0, 7)} | BISECT_EXPECTED_REV=present | rollback=PASS (calc byte-exact, bisectState+HEAD preserved) | fabricatedUU=ROLLED_BACK (no MERGE_HEAD/rebase state)`,
  );
  console.log(
    `Bisect hunt    : git bisect run node --test | firstBadCommit=${regressionSha.slice(0, 7)} (commit ${REGRESSION_COMMIT}/${COMMIT_COUNT}) | bisectReset=HEAD-UNTOUCHED | steps=${(`${bisectRun.stdout}\n${bisectRun.stderr}`.match(/running /g) ?? []).length}`,
  );

  // ==========================================================================
  // Stage 3 — Nested-Worktree T2 RED->GREEN + Locked-Test Byte-Exact Rollback
  // ==========================================================================
  stage(3, 'Nested-Worktree T2 Execution (node --test RED->GREEN) + Locked-Test & Out-of-Scope Byte-Exact Rollback');

  // Engine-level locked-test + out-of-scope rollback on the nested worktree (pre-run, clean state).
  const testOrig = readFileSync(join(wtNested, 'tests/calc.test.mjs'), 'utf8');
  const readmeOrig = readFileSync(join(wtNested, 'README.md'), 'utf8');
  const snapNested = await gitEngine.capturePreDispatchSnapshot(wtNested, ['tests/calc.test.mjs']);
  writeFileSync(join(wtNested, 'tests/calc.test.mjs'), `${testOrig}// TAMPERED-LOCKED-TEST\n`, 'utf8');
  writeFileSync(join(wtNested, 'README.md'), `${readmeOrig}<!-- TAMPERED-OUT-OF-SCOPE -->\n`, 'utf8');
  const recNested = await gitEngine.reconcilePostDispatch({
    repoRoot: wtNested,
    snapshot: snapNested,
    forbiddenGlobs: [],
    allowedWriteGlobs: ['src/**'],
    lockedPaths: ['tests/calc.test.mjs'],
  });
  assert.equal(recNested.ok, false);
  assert.equal(recNested.violationCode, 'FIREWALL_BLOCKED');
  assert.ok(recNested.rolledBackPaths.includes('tests/calc.test.mjs'));
  assert.ok(recNested.rolledBackPaths.includes('README.md'));
  assert.equal(readFileSync(join(wtNested, 'tests/calc.test.mjs'), 'utf8'), testOrig, 'locked test must be restored byte-exact');
  assert.equal(readFileSync(join(wtNested, 'README.md'), 'utf8'), readmeOrig);
  assert.deepEqual(await listDirtyPaths(wtNested), [], 'Expected clean nested worktree after rollback');

  const hostMod = await importBuiltHost('nested-t2');
  const clientMod = loadBuiltClient();
  const hostNested = demo.hostFor('wt-nested');
  const nestedService = await hostNested.mountBuiltHost(hostMod, { dshHome });
  hostNested.mountBuiltClient(clientMod);
  assert.equal(nestedService.getVerifiers().length, 0, 'wt-nested must start with 0 custom verifiers');

  const nestedAgent = { id: 'agent-nested-58', sessionId: 'sess-nested-58', parentId: null, workspaceRoot: wtNested, cwd: wtNested };
  hostNested.registerAgent(nestedAgent);
  const nestedCtx = { sessionId: nestedAgent.sessionId, workspaceRoot: wtNested, agent: nestedAgent };

  const startNested = await hostNested.runCommandHandler('berry', 'Fix the computeTax regression in the nested worktree ledger', nestedCtx);
  assert.equal(startNested.ok, true, `wt-nested T2 start failed: ${startNested.text}`);
  assert.ok(startNested.text.includes('Started T2 run'));

  const nestedState = hostNested.getState();
  const storeNested = nestedState.stores.get(wtNested);
  assert.ok(storeNested, 'Expected wt-nested host to open SqliteStateStore');
  assert.equal(storeNested.dbPath, sharedDbPath);
  const activeNestedRun = storeNested.getActiveRun(wtNested);
  assert.ok(activeNestedRun);
  const nestedRunId = activeNestedRun.runId;
  assert.equal(activeNestedRun.tier, 2);
  demo.tier(2);
  const sentinelNested = storeNested.assertIntegritySentinel();
  assert.equal(sentinelNested.ok, true, `False CONTROL_PLANE_TAMPERED on wt-nested: ${sentinelNested.detail}`);

  await reviewT2Fixture(hostNested, nestedCtx, 'tests/calc.test.mjs');
  const lockNested = parseJson(
    await hostNested.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-TAX-FIX', kind: 'REQ', statement: 'Restore the verified 6% computeTax rate in src/calc.mjs under the locked node --test oracle' },
        ],
        units: [
          {
            unitId: 'u-tax-fix',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Fix computeTax regression in src/calc.mjs',
            reqIds: ['REQ-TAX-FIX'],
            allowedWriteGlobs: ['src/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-tax-fix',
            kind: 'unit',
            reqIds: ['REQ-TAX-FIX'],
            argv: [process.execPath, '--test', 'tests/calc.test.mjs'],
            lockedTestPaths: ['tests/calc.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      nestedCtx,
    ),
  );
  assert.equal(lockNested.ok, true, `wt-nested lock_plan failed: ${JSON.stringify(lockNested)}`);

  const dockNested = hostNested.renderBrowserDock(nestedCtx.sessionId);
  assert.ok(dockNested && JSON.stringify(dockNested).includes('T2'), 'Expected live T2 dock on wt-nested');

  assert.equal(parseJson(await hostNested.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-tax-fix' }, nestedCtx)).ok, true);
  const taxRed = parseJson(
    await hostNested.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-tax-fix', changedPaths: ['src/calc.mjs'] },
      nestedCtx,
    ),
  );
  assert.equal(taxRed.ok, false, 'Expected RED node --test on the regression calc.mjs');
  assert.equal(taxRed.code, 'ORACLE_FAILED');
  assert.ok(taxRed.receipts[0].failedCount >= 1);

  assert.equal((await hostNested.dispatchWriteTool('src/calc.mjs', CALC_GOOD, nestedCtx)).isError, false);
  const taxGreen = parseJson(
    await hostNested.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-tax-fix',
        changedPaths: ['src/calc.mjs'],
        summary: 'Restored verified 6% computeTax rate in the nested worktree',
      },
      nestedCtx,
    ),
  );
  assert.equal(taxGreen.ok, true, `u-tax-fix submit failed: ${JSON.stringify(taxGreen)}`);
  assert.equal(taxGreen.receipts[0].passedCount, 1);

  const closeNested = parseJson(
    await hostNested.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: 'Nested-worktree T2 verified the computeTax regression fix via built-in node --test with 0 custom verifiers.',
      },
      nestedCtx,
    ),
  );
  assert.equal(closeNested.ok, true, `wt-nested close failed: ${JSON.stringify(closeNested)}`);
  assert.equal(closeNested.state, 'IDLE');
  assert.equal(closeNested.outcome, 'completed');
  assert.equal(hostNested.renderBrowserDock(nestedCtx.sessionId), null, 'dock must hide after IDLE closeout');
  assert.equal(nestedService.getVerifiers().length, 0);

  const nestedEvents = storeNested.listEvents(nestedRunId);
  assert.equal(verifyEventHashChain(nestedEvents).ok, true, 'wt-nested event hash chain must be valid');
  assert.ok(nestedEvents.length >= 8, `Expected >= 8 wt-nested events, got ${nestedEvents.length}`);
  const roDb = new DatabaseSync(sharedDbPath, { readOnly: true });
  try {
    const ic = roDb.prepare('PRAGMA integrity_check').get();
    assert.equal(ic?.integrity_check, 'ok');
  } finally {
    roDb.close();
  }

  console.log(
    `Nested rollback: lockedTest=tests/calc.test.mjs + outOfScope=README.md both byte-exact rolledBack | leftovers=0 | cleanAfter=true`,
  );
  console.log(
    `Nested T2      : built-in runOracleInPlace | node --test | RED(fail=${taxRed.receipts[0].failedCount}) -> GREEN(passed=${taxGreen.receipts[0].passedCount}) | ${closeNested.state}/${closeNested.outcome} | events=${nestedEvents.length} (VALID) | customVerifiers=0`,
  );

  // ==========================================================================
  // Stage 4 — Compiled CLI From Deep Nested src/a/b/c + Curia Strict + Cleanup Audit
  // ==========================================================================
  stage(4, 'Compiled CLI From Deep Nested src/a/b/c (wt-nested) + Curia Strict (0 warnings) + Three-Worktree Cleanup Audit');

  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );

  const deepSubdir = join(wtNested, 'src/a/b/c');
  assert.equal(existsSync(deepSubdir), true);
  const cliCheck = runCompiledCli(['check'], deepSubdir, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(cliCheck.status, 0, `deep CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));

  const cliStatus = runCompiledCli(['status'], deepSubdir, dshHome);
  assert.equal(cliStatus.status, 0, `deep CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

  const checkDocsDst = join(wtNested, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
  const cliExport = runCompiledCli(['export', '--json', '--curia'], deepSubdir, dshHome);
  assert.equal(cliExport.status, 0, `deep CLI export --json --curia failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exportMeta = JSON.parse(cliExport.stdout);
  assert.equal(exportMeta.eventChainValid, true);
  assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && exportMeta.jsonPath.startsWith(dshHome));
  assert.ok(realpathSync(exportMeta.curiaReportPath).startsWith(`${realpathSync(join(wtNested, '.agents'))}/`));
  assert.ok(realpathSync(exportMeta.curiaNotePath).startsWith(`${realpathSync(join(wtNested, '.agents'))}/`));
  assert.equal(existsSync(join(deepSubdir, '.agents')), false, 'export must anchor .agents to worktree root, not deep subdir');
  const exportedRun = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
  assert.equal(exportedRun.run.runId, nestedRunId);
  assert.equal(exportedRun.units.filter((u) => u.kind === 'task' && u.status === 'done').length, 1);
  assert.equal(exportedRun.oracles.filter((o) => o.proofStatus === 'proven').length, 1);
  assert.equal(verifyEventHashChain(exportedRun.events).ok, true);

  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: wtNested,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');

  // Purity audit across all three checkouts (single walk each).
  for (const [name, rootDir] of [['main-repo', mainRepo], ['wt-hotfix', wtHotfix], ['wt-nested', wtNested]]) {
    assert.equal(existsSync(join(rootDir, '.dsh')), false, `Unexpected .dsh inside ${name}`);
    const sqliteFiles = [];
    const walk = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '.git' || ent.name === 'node_modules') continue;
        const abs = join(dir, ent.name);
        if (ent.isDirectory()) walk(abs);
        else if (/\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(ent.name)) sqliteFiles.push(relative(rootDir, abs));
      }
    };
    walk(rootDir);
    assert.deepEqual(sqliteFiles.sort(), [], `SQLite pollution in ${name}: ${sqliteFiles.join(', ')}`);
  }

  // Clean removal: nested first (added last), then hotfix, then prune.
  gitSync(mainRepo, ['worktree', 'remove', '--force', wtNested]);
  gitSync(mainRepo, ['worktree', 'remove', '--force', wtHotfix]);
  gitSync(mainRepo, ['worktree', 'prune']);
  worktreesRemoved = true;
  const remainingWts = gitSync(mainRepo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree '));
  assert.equal(remainingWts.length, 1, `Expected 1 worktree after removal, got ${remainingWts.length}`);
  const wtMetaDir = join(mainRepo, '.git', 'worktrees');
  const remainingWtMeta = existsSync(wtMetaDir) ? readdirSync(wtMetaDir) : [];
  assert.deepEqual(remainingWtMeta, [], `Expected 0 leftover .git/worktrees entries, got ${remainingWtMeta.join(', ')}`);
  assert.equal(gitSync(mainRepo, ['rev-parse', 'HEAD']), headSha, 'HEAD must remain untouched');
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected clean main after cleanup');

  console.log(`Deep CLI check : cwd=src/a/b/c (wt-nested) | exit=0 | zero node:sqlite | PASS`);
  console.log(`Deep CLI status: wt-nested=IDLE/sentinel=PINNED@open | export=1/1 units & oracles (VALID) | curia=worktreeRoot/.agents`);
  console.log(`Curia strict   : exit=0 | wt-nested=0warn | 告警 0 条`);
  console.log(
    `Purity audit   : sqliteInRepo=0 | worktreePruned=true (3->1) | wtMetaLeftovers=0 | HEAD=UNTOUCHED | exposedBugs=0`,
  );

  hr();
  const elapsedSec = demo.elapsedSec();
  console.log(
    `Summary        : PASS in ${elapsedSec}s | 12 commits/3 worktrees (nested-of-linked)/bisect firstBad=${regressionSha.slice(0, 7)} | mid-bisect rollback + fabricated-UU rollback + locked-test rollback | T2 RED->GREEN | 0 custom verifiers | zero repo pollution | proves=nested worktree bisect finds the first bad commit`,
  );
    },
  });
}

main().catch((err) => {
  console.error('Demo #58 failed:', err);
  process.exitCode = 1;
});
