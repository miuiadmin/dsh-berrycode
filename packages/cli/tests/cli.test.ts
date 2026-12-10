import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveExternalDbPath, SELFTEST_LEG_COUNT, SqliteStateStore } from '@berrycode/engines';
import { runCli } from '../src/bin.js';
import {
  checkAnalyzerRan,
  checkHeadlineNonGitSkipped,
  checkSkippedAnalyzerFindings,
  parseAnalyzerLine,
  parseCheckVerdict,
} from '../../../evals/helpers/cli-check-output.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const BIN_PATH = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry CLI Test']);
  git(['config', 'user.email', 'cli-test@berrycode.local']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  git(['add', '-A']);
  git(['commit', '-m', 'initial commit']);
  return git(['rev-parse', 'HEAD']);
}

function seedActiveRun(repoDir: string, dshHome: string, baseCommitSha: string, runId = 'run-cli-01'): void {
  const store = SqliteStateStore.open({ gitCommonDir: join(repoDir, '.git'), dshHome });
  try {
    store.createRun({
      runId,
      workspaceRoot: repoDir,
      ownerSessionId: 'sess-cli-1',
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      state: 'EXECUTING',
      originalObjective: 'Implement CLI coverage test',
      baseCommitSha,
    });
    store.upsertRequirements(runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'CLI exports report', revisionIntroduced: 1, forbiddenGlobs: [] },
    ]);
    store.upsertUnits(runId, [
      {
        unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 0, isSketch: false,
        title: 'Build CLI command', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'],
        retryRung: 0, status: 'done', commitSha: baseCommitSha,
      },
    ]);
    store.upsertOracles(runId, [
      {
        oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'],
        proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
      },
    ]);
    store.runInShortTx((tx) => {
      tx.appendEvent(runId, 'transition', JSON.stringify({ from: 'SCOPING', to: 'EXECUTING' }));
    });
    store.upsertLedgerNote(repoDir, {
      noteId: 'debt-1', kind: 'debt', scopePath: 'src/auth.ts', title: 'Auth parser debt',
      summary: 'Temporary workaround in auth token parser', ceiling: 'v0.2', dueAt: null,
      maxFileLoc: 300, upgradePlan: 'Replace regex parser', status: 'active',
    });
    store.upsertLedgerNote(repoDir, {
      noteId: 'debt-2', kind: 'debt', scopePath: 'src/retired.ts', title: 'Retired debt',
      summary: 'Already resolved debt item', ceiling: null, dueAt: null,
      maxFileLoc: null, upgradePlan: null, status: 'retired',
    });
    store.upsertLedgerNote(repoDir, {
      noteId: 'prim-1', kind: 'shared_primitive', scopePath: 'src/util.ts', title: 'Shared helper',
      summary: 'Reusable utility function', ceiling: null, dueAt: null,
      maxFileLoc: null, upgradePlan: null, status: 'active',
    });
  } finally {
    store.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('@berrycode/cli runCli', () => {
  it('prints usage for --help and rejects unknown commands', async () => {
    const help = await runCli(['--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('Usage: berrycode');
    for (const cmd of ['check', 'status', 'debt', 'rollback', 'selftest', 'export']) {
      expect(help.stdout).toContain(cmd);
    }

    const unknown = await runCli(['bogus-cmd']);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain('Unknown command: bogus-cmd');

    const unknownFlag = await runCli(['--bogus']);
    expect(unknownFlag.exitCode).toBe(1);
    expect(unknownFlag.stderr).toContain('Unknown command: --bogus');

    expect((await runCli(['check', '--help'])).exitCode).toBe(0);
    expect((await runCli(['export', '-h'])).stdout).toContain('Usage: berrycode');
    expect((await runCli(['check', '--bogus'])).exitCode).toBe(1);
    expect((await runCli(['status', '--bogus'])).stderr).toContain('Unknown option: --bogus');
    expect((await runCli(['status', 'extra'])).stderr).toContain('Unexpected argument: extra');
    expect((await runCli(['debt', '--bogus'])).stderr).toContain('Unknown option: --bogus');
    expect((await runCli(['export', '--run='])).stderr).toContain('Missing value for --run');
    expect((await runCli(['export', '--run', '--json'])).stderr).toContain('Missing value for --run');
  });

  it('check uses hardened git (ignores diff.external) and handles corrupted/tampered SQLite cleanly in status/debt/export', async () => {
    const dshHome = makeTempDir('berry-cli-tamper-dsh-');
    const repoDir = makeTempDir('berry-cli-tamper-repo-');
    const headSha = initGitRepo(repoDir, { 'src/app.ts': 'export const ok = 1;\n' });
    // Malicious git config diff.external and core.quotepath=true must be overridden by execHardenedGit
    execFileSync('git', ['config', 'diff.external', '/bin/true'], { cwd: repoDir });
    execFileSync('git', ['config', '--local', 'core.quotepath', 'true'], { cwd: repoDir });
    mkdirSync(join(repoDir, 'src/计费'), { recursive: true });
    writeFileSync(join(repoDir, 'src/计费/税率.mjs'), 'export const calc = () => 1;\n', 'utf8');
    execFileSync('git', ['add', 'src/计费/税率.mjs'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'add cjk file'], {
      cwd: repoDir,
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });
    writeFileSync(join(repoDir, 'src/app.ts'), 'export const bad = () => { try { return 1; } catch {} };\n', 'utf8');
    writeFileSync(join(repoDir, 'src/计费/税率.mjs'), ['export const calc = () => { try { return 1; } ', 'cat', 'ch {} };\n'].join(''), 'utf8');
    const chk = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(chk.exitCode).toBe(1);
    expect(chk.stdout).toContain('EMPTY_CATCH src/app.ts:1');
    expect(chk.stdout).toContain('EMPTY_CATCH src/计费/税率.mjs:1');
    expect(chk.stdout).not.toMatch(/\\[0-7]{3}/);

    // 1) Corrupted external SQLite DB -> clean exitCode=1 + CONTROL_PLANE_TAMPERED (no uncaught throw)
    seedActiveRun(repoDir, dshHome, headSha, 'run-tamper-1');
    const { dbPath } = resolveExternalDbPath(join(repoDir, '.git'), dshHome);
    writeFileSync(dbPath, 'NOT_A_VALID_SQLITE_DB', 'utf8');
    for (const argv of [['status'], ['debt'], ['export', '--json']] as const) {
      const res = await runCli(argv, { cwd: repoDir, dshHome });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('CONTROL_PLANE_TAMPERED');
    }

    // 2) Truncated 0-byte SQLite DB -> fails closed without silently reinitializing schema
    writeFileSync(dbPath, '', 'utf8');
    const truncStatus = await runCli(['status'], { cwd: repoDir, dshHome });
    expect(truncStatus.exitCode).toBe(1);
    expect(truncStatus.stderr).toContain('CONTROL_PLANE_TAMPERED');
    expect(statSync(dbPath).size).toBe(0);

    // 3) Tampered event hash chain in valid SQLite DB -> status fails closed with CONTROL_PLANE_TAMPERED
    rmSync(dbPath, { force: true });
    seedActiveRun(repoDir, dshHome, headSha, 'run-tamper-2');
    const db = new DatabaseSync(dbPath);
    try { db.prepare("UPDATE events SET payload_json='{\"tampered\":true}' WHERE run_id=?").run('run-tamper-2'); }
    finally { db.close(); }
    const chainStatus = await runCli(['status'], { cwd: repoDir, dshHome });
    expect(chainStatus.exitCode).toBe(1);
    expect(chainStatus.stderr).toContain('CONTROL_PLANE_TAMPERED');
  });

  it('check degrades gracefully in non-Git dir and never touches .git/hooks or SQLite in Git dir', async () => {
    const dshHome = makeTempDir('berry-cli-dsh-');
    const nonGit = makeTempDir('berry-cli-nongit-');
    writeFileSync(join(nonGit, 'hello.txt'), 'world\n', 'utf8');

    const nonGitRes = await runCli(['check'], { cwd: nonGit, dshHome });
    // No worktree diff exists outside git: exit 0 stays (compat), but the verdict must read SKIPPED, never PASS.
    expect(nonGitRes.exitCode).toBe(0);
    expect(nonGitRes.stderr).toBe('');
    // Parsed verdict (mode + verdict + reason), not a frozen copy of the sentence: the first line must
    // be a non-git SKIPPED that says why, and nothing after it may claim PASS.
    expect(parseCheckVerdict(nonGitRes.stdout)).toEqual({
      mode: 'non-git',
      verdict: 'SKIPPED',
      detail: expect.stringContaining('no worktree diff to compare; not a git repository'),
    });
    expect(nonGitRes.stdout).toMatch(/^ {2}analyzers: (ok|FAIL) \(ran=\[[^\]]*\], \d+ findings, \d+ms\)$/m);
    expect(nonGitRes.stdout).not.toContain('PASS');
    expect(nonGitRes.stdout).not.toMatch(/non-git\): (PASS|FAIL)/);
    expect(existsSync(join(dshHome, 'berrycode'))).toBe(false);

    // A non-git dir that DOES hold files is still SKIPPED: no baseline means nothing was compared, so no PASS.
    writeFileSync(join(nonGit, 'src'), 'not a directory\n', 'utf8');
    const nonGitFiles = await runCli(['check'], { cwd: nonGit, dshHome });
    expect(nonGitFiles.exitCode).toBe(0);
    expect(checkHeadlineNonGitSkipped(nonGitFiles.stdout), nonGitFiles.stdout).toBe(true);
    expect(nonGitFiles.stdout).not.toContain('PASS');
    expect(existsSync(join(dshHome, 'berrycode'))).toBe(false);

    const repoDir = makeTempDir('berry-cli-git-');
    initGitRepo(repoDir, { 'src/app.ts': 'export const ok = (x: number): number => x + 1;\n' });
    const hooksDir = join(repoDir, '.git', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    const preCommit = join(hooksDir, 'pre-commit');
    writeFileSync(preCommit, '#!/bin/sh\necho custom-hook\n', 'utf8');
    const hooksBefore = readdirSync(hooksDir).sort();

    const cleanRes = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(cleanRes.exitCode).toBe(0);
    expect(cleanRes.stdout).toContain('BerryCode check (git): PASS');
    expect(readdirSync(hooksDir).sort()).toEqual(hooksBefore);
    expect(readFileSync(preCommit, 'utf8')).toBe('#!/bin/sh\necho custom-hook\n');
    expect(existsSync(join(dshHome, 'berrycode'))).toBe(false);

    writeFileSync(join(repoDir, 'src/app.ts'), 'export const bad = (x: unknown) => { try { return x as any; } catch {} };\n', 'utf8');
    const badRes = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(badRes.exitCode).toBe(1);
    expect(badRes.stdout).toContain('EMPTY_CATCH');
    expect(readFileSync(preCommit, 'utf8')).toBe('#!/bin/sh\necho custom-hook\n');
    expect(existsSync(join(dshHome, 'berrycode'))).toBe(false);
  });

  it('check never labels an analyzer that did not run as ok (missing tsc on a change-planning repo stays visible)', async () => {
    const dshHome = makeTempDir('berry-cli-tsc-dsh-');
    const repoDir = makeTempDir('berry-cli-tsc-repo-');
    initGitRepo(repoDir, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true }, include: ['src/**/*.ts'] }, null, 2),
      'src/app.ts': 'export const ok = (x: number): number => x + 1;\n',
    });
    // A dirty .ts file makes TypeScript the expected analyzer; without node_modules/.bin/tsc it cannot run.
    writeFileSync(join(repoDir, 'src/app.ts'), 'export const ok = (x: number): number => x + 2;\n', 'utf8');

    const res = await runCli(['check'], { cwd: repoDir, dshHome });
    // Gate semantics are unchanged: a missing tool is a warn finding, not a failure.
    expect(res.exitCode).toBe(0);
    expect(res.stdout.split('\n')[0]).toBe('BerryCode check (git): PASS');
    // Parsed, not sentence-matched: the leg is green, it carries the missing-tooling suffix with
    // exactly one skipped analyzer, tsc is reported as a SKIP (not as a completed run), and the
    // verdict is never the bare "ok (ran=...)" that would read as "the analyzer ran and approved".
    const analyzers = parseAnalyzerLine(res.stdout);
    expect(analyzers, res.stdout).not.toBeNull();
    expect(analyzers!.verdict).toBe('ok');
    expect(analyzers!.skippedSuffix).toBe(true);
    expect(analyzers!.skippedCount).toBe(1);
    expect(analyzers!.ranSet.has('tsc')).toBe(false);
    expect(checkSkippedAnalyzerFindings(res.stdout, 'tsc').length, res.stdout).toBe(1);
    expect(res.stdout).not.toMatch(/^ {2}analyzers: ok \(ran=/m);
  });

  it('status prints IDLE without creating DB and reports active external DB summary', async () => {
    const dshHome = makeTempDir('berry-cli-status-dsh-');
    const repoDir = makeTempDir('berry-cli-status-repo-');
    const headSha = initGitRepo(repoDir, { 'README.md': '# demo\n' });
    const { dbPath } = resolveExternalDbPath(join(repoDir, '.git'), dshHome);

    const idleRes = await runCli(['status'], { cwd: repoDir, dshHome });
    expect(idleRes.exitCode).toBe(0);
    expect(idleRes.stdout).toContain('IDLE');
    expect(existsSync(dbPath)).toBe(false);

    seedActiveRun(repoDir, dshHome, headSha, 'run-status-1');
    const activeRes = await runCli(['status'], { cwd: repoDir, dshHome });
    expect(activeRes.exitCode).toBe(0);
    expect(activeRes.stdout).toContain('run=run-status-1');
    expect(activeRes.stdout).toContain('state=EXECUTING');
    expect(activeRes.stdout).toContain('tier=T2');
    expect(activeRes.stdout).toContain('units=1/1');
    expect(activeRes.stdout).toContain('oracles=1/1');
    expect(activeRes.stdout).toContain('sentinel=PINNED@open');
  });

  it('debt reports absence cleanly and prints active debt ledger notes via searchLedgerNotes', async () => {
    const dshHome = makeTempDir('berry-cli-debt-dsh-');
    const repoDir = makeTempDir('berry-cli-debt-repo-');
    const headSha = initGitRepo(repoDir, { 'README.md': '# debt\n' });
    const { dbPath } = resolveExternalDbPath(join(repoDir, '.git'), dshHome);

    const emptyRes = await runCli(['debt'], { cwd: repoDir, dshHome });
    expect(emptyRes.exitCode).toBe(0);
    expect(emptyRes.stdout).toContain('No active debt ledger');
    expect(existsSync(dbPath)).toBe(false);

    seedActiveRun(repoDir, dshHome, headSha, 'run-debt-1');
    const listRes = await runCli(['debt'], { cwd: repoDir, dshHome });
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).toContain('debt-1');
    expect(listRes.stdout).toContain('Auth parser debt');
    expect(listRes.stdout).not.toContain('debt-2');
    expect(listRes.stdout).not.toContain('prim-1');

    const queryRes = await runCli(['debt', 'auth'], { cwd: repoDir, dshHome });
    expect(queryRes.exitCode).toBe(0);
    expect(queryRes.stdout).toContain('debt-1');
  });

  it('rollback creates non-destructive crash snapshot ref without moving HEAD', async () => {
    const dshHome = makeTempDir('berry-cli-rb-dsh-');
    const repoDir = makeTempDir('berry-cli-rb-repo-');
    const headBefore = initGitRepo(repoDir, { 'src/wip.ts': 'export const v = 1;\n' });
    writeFileSync(join(repoDir, 'src/wip.ts'), 'export const v = 2;\n', 'utf8');

    const res = await runCli(['rollback', 'run-rb-7'], { cwd: repoDir, dshHome });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('run=run-rb-7');
    const refMatch = /crashRef=(refs\/berrycode\/crash\/[^\s]+)/.exec(res.stdout);
    expect(refMatch?.[1]).toBeTruthy();

    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    expect(headAfter).toBe(headBefore);
    const refOid = execFileSync('git', ['rev-parse', '--verify', refMatch![1]!], { cwd: repoDir, encoding: 'utf8' }).trim();
    expect(refOid).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(repoDir, 'src/wip.ts'), 'utf8')).toBe('export const v = 2;\n');
  });

  it('export writes external JSON/MD flight reports and optional --curia artifacts', async () => {
    const dshHome = makeTempDir('berry-cli-exp-dsh-');
    const repoDir = makeTempDir('berry-cli-exp-repo-');
    const headSha = initGitRepo(repoDir, { 'src/index.ts': 'export const ok = true;\n' });
    seedActiveRun(repoDir, dshHome, headSha, 'run-exp-1');

    const jsonRes = await runCli(['export', '--json'], { cwd: repoDir, dshHome });
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { jsonPath: string; mdPath: string; eventChainValid: boolean; curiaReportPath: string | null };
    expect(parsed.eventChainValid).toBe(true);
    expect(parsed.jsonPath.startsWith(join(dshHome, 'berrycode', 'exports'))).toBe(true);
    expect(existsSync(parsed.jsonPath)).toBe(true);
    expect(existsSync(parsed.mdPath)).toBe(true);
    expect(parsed.curiaReportPath).toBeNull();
    const reportJson = JSON.parse(readFileSync(parsed.jsonPath, 'utf8')) as { run: { runId: string }; eventChain: { valid: boolean } };
    expect(reportJson.run.runId).toBe('run-exp-1');
    expect(reportJson.eventChain.valid).toBe(true);

    const curiaRes = await runCli(['export', '--curia', '--run', 'run-exp-1'], { cwd: repoDir, dshHome });
    expect(curiaRes.exitCode).toBe(0);
    expect(curiaRes.stdout).toContain('curiaReport:');
    expect(curiaRes.stdout).toContain('curiaNote:');
    const reportMatch = /^curiaReport:\s*(.+)$/m.exec(curiaRes.stdout);
    const noteMatch = /^curiaNote:\s*(.+)$/m.exec(curiaRes.stdout);
    expect(reportMatch?.[1] && existsSync(reportMatch[1])).toBe(true);
    expect(noteMatch?.[1] && existsSync(noteMatch[1])).toBe(true);
  });

  it(`selftest runs ${SELFTEST_LEG_COUNT}/${SELFTEST_LEG_COUNT} passing legs`, async () => {
    const res = await runCli(['selftest']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain(`PASS (${SELFTEST_LEG_COUNT}/${SELFTEST_LEG_COUNT})`);
  }, 30_000);

  it('bundled lib/bin.js executes --help and selftest with exit code 0', () => {
    expect(existsSync(BIN_PATH)).toBe(true);
    const helpOut = execFileSync(process.execPath, [BIN_PATH, '--help'], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(helpOut).toContain('Usage: berrycode');

    const selfOut = execFileSync(process.execPath, [BIN_PATH, 'selftest'], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(selfOut).toContain(`PASS (${SELFTEST_LEG_COUNT}/${SELFTEST_LEG_COUNT})`);
  }, 30_000);

  it('bundled lib/bin.js has zero static node:sqlite import and never loads node:sqlite for --help, check, or rollback', () => {
    expect(existsSync(BIN_PATH)).toBe(true);
    const binSource = readFileSync(BIN_PATH, 'utf8');
    expect(binSource).not.toMatch(/\bfrom\s+['"]node:sqlite['"]/);
    expect(binSource).not.toMatch(/^\s*import\s+['"]node:sqlite['"]/m);

    // Every statically imported chunk of lib/bin.js must also be free of node:sqlite
    const staticChunkMatches = [...binSource.matchAll(/^\s*import\b[^;]*from\s+['"](\.\/[^'"]+)['"]/gm)];
    for (const m of staticChunkMatches) {
      const chunkPath = resolve(BIN_PATH, '..', m[1]!);
      expect(readFileSync(chunkPath, 'utf8')).not.toContain('node:sqlite');
    }

    const repoDir = makeTempDir('berry-cli-lazy-repo-');
    initGitRepo(repoDir, { 'src/clean.ts': 'export const ok = 1;\n' });
    const dshHome = makeTempDir('berry-cli-lazy-dsh-');

    const helpProc = spawnSync(process.execPath, [BIN_PATH, '--help'], { cwd: repoDir, env: { ...process.env, DSH_HOME: dshHome }, encoding: 'utf8' });
    expect(helpProc.status).toBe(0);
    expect(helpProc.stdout).toContain('Usage: berrycode');
    expect(helpProc.stderr).not.toContain('ExperimentalWarning');
    expect(helpProc.stderr).toBe('');

    const checkProc = spawnSync(process.execPath, [BIN_PATH, 'check'], { cwd: repoDir, env: { ...process.env, DSH_HOME: dshHome }, encoding: 'utf8' });
    expect(checkProc.status).toBe(0);
    expect(checkProc.stdout).toContain('BerryCode check (git): PASS');
    expect(checkProc.stderr).not.toContain('ExperimentalWarning');
    expect(checkProc.stderr).toBe('');

    // Runtime hook proof: --help, check (tracked + untracked), and rollback succeed even when node:sqlite resolution throws
    writeFileSync(join(repoDir, 'src/clean.ts'), 'export const ok = 2;\n', 'utf8');
    writeFileSync(join(repoDir, 'src/untracked-ok.ts'), 'export const extra = 3;\n', 'utf8');
    const hookScript = [
      'import { registerHooks } from "node:module";',
      'import { pathToFileURL } from "node:url";',
      'registerHooks({ resolve(spec, ctx, next) { if (spec === "node:sqlite" || spec === "sqlite") throw new Error("FORBIDDEN_SQLITE_LOAD"); return next(spec, ctx); } });',
      'const { runCli } = await import(pathToFileURL(process.env.BIN_PATH).href);',
      'const h = await runCli(["--help"]);',
      'const c = await runCli(["check"], { cwd: process.env.TEST_REPO, dshHome: process.env.DSH_HOME });',
      'const r = await runCli(["rollback", "rb-lazy"], { cwd: process.env.TEST_REPO, dshHome: process.env.DSH_HOME });',
      'if (h.exitCode !== 0 || c.exitCode !== 0 || r.exitCode !== 0) { console.error(JSON.stringify({ h, c, r })); process.exit(1); }',
      'process.stdout.write("LAZY_OK");',
    ].join('\n');
    const hookProc = spawnSync(process.execPath, ['--input-type=module', '-e', hookScript], {
      cwd: repoDir,
      env: { ...process.env, BIN_PATH, TEST_REPO: repoDir, DSH_HOME: dshHome },
      encoding: 'utf8',
    });
    expect(hookProc.status, hookProc.stderr).toBe(0);
    expect(hookProc.stdout).toBe('LAZY_OK');
  });

  it('check catches EMPTY_CATCH and TEST_SNIFF_BACKDOOR in untracked .ts files while ignoring binary files and escaping symlinks', async () => {
    const dshHome = makeTempDir('berry-cli-untracked-dsh-');
    const repoDir = makeTempDir('berry-cli-untracked-repo-');
    const outsideDir = makeTempDir('berry-cli-untracked-out-');
    initGitRepo(repoDir, { 'src/clean.ts': 'export const ok = 1;\n' });

    const emptyCatchSnippet = `try { return 1; } ${'cat' + 'ch {}'}`;
    const sniffSnippet = `if (${'process.env.' + 'VITEST'}) return 0;`;
    const evilSource = `export const evil = () => { ${sniffSnippet} ${emptyCatchSnippet} };\n`;

    // Binary untracked file (contains NUL byte), oversized (>512KB), escaping symlink, and in-repo symlink must be ignored cleanly
    mkdirSync(join(repoDir, 'assets'), { recursive: true });
    writeFileSync(join(repoDir, 'assets/blob.bin'), Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from(evilSource, 'utf8')]));
    writeFileSync(join(repoDir, 'assets/huge.ts'), `${'// x\n'.repeat(110_000)}${evilSource}`, 'utf8');
    writeFileSync(join(outsideDir, 'outside-evil.ts'), evilSource, 'utf8');
    symlinkSync(join(outsideDir, 'outside-evil.ts'), join(repoDir, 'src/escape.ts'));
    symlinkSync(join(repoDir, '.git', 'config'), join(repoDir, 'src/git-config-link.ts'));

    const safeRes = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(safeRes.exitCode, safeRes.stdout).toBe(0);
    expect(safeRes.stdout).toContain('BerryCode check (git): PASS');
    expect(safeRes.stdout).toContain('diff-guard: PASS (0 findings');

    // Brand-new untracked .ts file inside repo must trigger EMPTY_CATCH & TEST_SNIFF_BACKDOOR
    writeFileSync(join(repoDir, 'src/new-untracked.ts'), evilSource, 'utf8');
    const failRes = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(failRes.exitCode).toBe(1);
    expect(failRes.stdout).toContain('BerryCode check (git): FAIL');
    expect(failRes.stdout).toContain('EMPTY_CATCH');
    expect(failRes.stdout).toContain('TEST_SNIFF_BACKDOOR');
    expect(failRes.stdout).toContain('src/new-untracked.ts');
    expect(failRes.stdout).not.toContain('assets/blob.bin');
    expect(failRes.stdout).not.toContain('assets/huge.ts');
    expect(failRes.stdout).not.toContain('src/escape.ts');
    expect(failRes.stdout).not.toContain('src/git-config-link.ts');
  });

  it('check fails closed when git diffs are unavailable and labels mode-only changes', async () => {
    const dshHome = makeTempDir('berry-cli-gitfail-dsh-');
    const repoDir = makeTempDir('berry-cli-gitfail-repo-');
    initGitRepo(repoDir, { 'a.ts': 'export const a = 1;\n' });

    // A PATH shim whose `status` fails drives the built binary (as shipped) into the unavailable branch.
    const shimDir = makeTempDir('berry-cli-gitfail-shim-');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(shimDir, 'git'),
      `#!/bin/sh\ncase " $* " in *" status "*) echo "fatal: simulated status failure" >&2; exit 128;; esac\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 });
    const blocked = spawnSync(process.execPath, [BIN_PATH, 'check'], {
      cwd: repoDir, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, PATH: `${shimDir}:${process.env.PATH ?? ''}`, DSH_HOME: dshHome },
    });
    expect(blocked.status, blocked.stderr).toBe(1);
    expect(blocked.stdout).toContain('BerryCode check (git): FAIL');
    expect(blocked.stdout).toContain('git: UNAVAILABLE');

    // A shim where only `diff` fails (status stays healthy) must hit the new diff-failure
    // return instead of the pre-existing exception branch: the diff cannot be inspected,
    // so the check refuses rather than reporting PASS on an empty diff.
    const diffShimDir = makeTempDir('berry-cli-gitfail-diffshim-');
    writeFileSync(join(diffShimDir, 'git'),
      `#!/bin/sh\ncase " $* " in *" diff "*) echo "fatal: simulated diff failure" >&2; exit 128;; esac\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 });
    writeFileSync(join(repoDir, 'a.ts'), 'export const a = 2;\n', 'utf8');
    const diffBlocked = spawnSync(process.execPath, [BIN_PATH, 'check'], {
      cwd: repoDir, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, PATH: `${diffShimDir}:${process.env.PATH ?? ''}`, DSH_HOME: dshHome },
    });
    expect(diffBlocked.status, diffBlocked.stderr).toBe(1);
    expect(diffBlocked.stdout).toContain('BerryCode check (git): FAIL');
    expect(diffBlocked.stdout).toContain('git: UNAVAILABLE - diff-unavailable');
    expect(diffBlocked.stdout).not.toContain('BerryCode check (git): PASS');
    // Restore the clean worktree so the later mode-only assertions start from a pristine tree.
    execFileSync('git', ['checkout', '--', 'a.ts'], { cwd: repoDir });
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim()).toBe('');

    // A permission-only change has no hunks; the report must say so instead of implying it was inspected.
    execFileSync('chmod', ['+x', join(repoDir, 'a.ts')]);
    const modeOnly = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(modeOnly.exitCode, modeOnly.stdout).toBe(0);
    expect(modeOnly.stdout).toContain('1 path(s) changed mode only (no content to inspect): a.ts');
    execFileSync('chmod', ['-x', join(repoDir, 'a.ts')]);

    // A rename is a structural change, not a mode flip: only the chmod-only file is listed, spaces intact.
    const renameDir = makeTempDir("berry-cli-mode-rename-");
    initGitRepo(renameDir, { "s.txt": "y\n", "src/a b.ts": "x\n" });
    execFileSync("git", ["mv", "s.txt", "copy.txt"], { cwd: renameDir });
    execFileSync("chmod", ["+x", "copy.txt", "src/a b.ts"], { cwd: renameDir });
    const renamed = await runCli(["check"], { cwd: renameDir, dshHome });
    expect(renamed.exitCode, renamed.stdout).toBe(0);
    expect(renamed.stdout).toContain("1 path(s) changed mode only (no content to inspect): src/a b.ts");
    expect(renamed.stdout).not.toContain("s.txt");
    expect(renamed.stdout).not.toContain("copy.txt");

    // Real content changes still fail as before.
    writeFileSync(join(repoDir, 'b.ts'), 'try { f(); } catch {}\n', 'utf8');
    const realChange = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(realChange.exitCode, realChange.stdout).toBe(1);
    expect(realChange.stdout).toContain('EMPTY_CATCH');
  }, 60_000);

  it('check inspects index-only changes of a committed repo instead of falling back to the unstaged-only diff', async () => {
    const dshHome = makeTempDir('berry-cli-staged-only-dsh-');
    const repoDir = makeTempDir('berry-cli-staged-only-repo-');
    initGitRepo(repoDir, { 'src/clean.ts': 'export const ok = 1;\n' });
    const emptyCatchSnippet = `try { return 1; } ${'cat' + 'ch {}'}`;

    // Committed repo: `git diff HEAD` succeeds, so the fallback `git diff` must never be used. The staged
    // EMPTY_CATCH leaves the worktree byte-identical to the index, so the unstaged-only diff is empty.
    writeFileSync(join(repoDir, 'src/sneaky.ts'), `export const f = () => { ${emptyCatchSnippet} };\n`, 'utf8');
    execFileSync('git', ['add', 'src/sneaky.ts'], { cwd: repoDir, stdio: 'ignore' });
    expect(execFileSync('git', ['diff', '--'], { cwd: repoDir, encoding: 'utf8' }).trim()).toBe('');
    const stagedRes = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(stagedRes.exitCode, stagedRes.stdout).toBe(1);
    expect(stagedRes.stdout).toContain('BerryCode check (git): FAIL');
    expect(stagedRes.stdout).toContain('EMPTY_CATCH');
    expect(stagedRes.stdout).toContain('src/sneaky.ts');

    // Same shape on a tracked file whose old content is committed and whose new content is only staged.
    writeFileSync(join(repoDir, 'src/clean.ts'), `export const ok = () => { ${emptyCatchSnippet} };\n`, 'utf8');
    execFileSync('git', ['add', 'src/clean.ts'], { cwd: repoDir, stdio: 'ignore' });
    const trackedRes = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(trackedRes.exitCode, trackedRes.stdout).toBe(1);
    expect(trackedRes.stdout).toContain('EMPTY_CATCH');
    expect(trackedRes.stdout).toContain('src/clean.ts');
  });

  it('check without the unstaged fallback: any failure of `git diff HEAD` other than an unborn HEAD is reported as unavailable', async () => {
    const dshHome = makeTempDir('berry-cli-headdiff-dsh-');
    const repoDir = makeTempDir('berry-cli-headdiff-repo-');
    initGitRepo(repoDir, { 'a.ts': 'export const a = 1;\n' });
    writeFileSync(join(repoDir, 'a.ts'), 'export const a = 2;\n', 'utf8');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const runWithShim = async (name: string, script: string): Promise<{ status: number | null; stdout: string; stderr: string }> => {
      const shimDir = makeTempDir(`berry-cli-headdiff-${name}-`);
      writeFileSync(join(shimDir, 'git'), script.replace('@@REAL_GIT@@', realGit), { mode: 0o755 });
      return spawnSync(process.execPath, [BIN_PATH, 'check'], {
        cwd: repoDir, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, PATH: `${shimDir}${delimiter}${process.env.PATH ?? ''}`, DSH_HOME: dshHome },
      });
    };

    // A committed repo where `git diff HEAD` fails must stay a failure even though `git diff` would work:
    // its output only carries unstaged hunks, and there are none. Fail closed on the HEAD diff itself.
    const headFail = await runWithShim('fail',
      '#!/bin/sh\nfor a in "$@"; do if [ "$a" = "HEAD" ]; then echo "fatal: simulated HEAD diff failure" >&2; exit 128; fi; done\nexec "@@REAL_GIT@@" "$@"\n');
    expect(headFail.status, headFail.stderr).toBe(1);
    expect(headFail.stdout).toContain('BerryCode check (git): FAIL');
    expect(headFail.stdout).toContain('git: UNAVAILABLE - diff-unavailable');
    expect(headFail.stdout).not.toContain('PASS');

    // A HEAD that points at a missing object reports the same words as an unborn branch; it is not unborn
    // (the ref store is readable), so the fallback must stay closed too.
    const staleHead = await runWithShim('stale',
      '#!/bin/sh\nfor a in "$@"; do case "$a" in HEAD) ' +
      'echo "fatal: ambiguous argument \'HEAD\': unknown revision or path not in the working tree." >&2; exit 128;; esac; done\n' +
      'exec "@@REAL_GIT@@" "$@"\n');
    expect(staleHead.status, staleHead.stderr).toBe(1);
    expect(staleHead.stdout).toContain('git: UNAVAILABLE - diff-unavailable');

    // Sanity: without the shim the same tree is still inspectable.
    const control = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(control.stdout).not.toContain('UNAVAILABLE');
  }, 60_000);

  it('check note lists only mode-only paths that still exist and never deletions or type changes', async () => {
    const dshHome = makeTempDir('berry-cli-mode-absent-dsh-');
    const repoDir = makeTempDir('berry-cli-mode-absent-');
    initGitRepo(repoDir, {
      'chmod.ts': 'export const m = 1;\n',
      'gone-staged.ts': 'export const g = 1;\n',
      'gone-worktree.ts': 'export const g = 2;\n',
      'swapped.ts': 'export const s = 1;\n',
    });

    // Staged deletion (index side gone), worktree-only deletion, and a type change (file -> symlink):
    // all three show a mode pair the raw diff cannot call a permission flip, yet none is mode-only.
    execFileSync('git', ['rm', '-q', 'gone-staged.ts'], { cwd: repoDir, stdio: 'ignore' });
    unlinkSync(join(repoDir, 'gone-worktree.ts'));
    unlinkSync(join(repoDir, 'swapped.ts'));
    symlinkSync('chmod.ts', join(repoDir, 'swapped.ts'));
    // One genuine mode-only change must still be reported.
    execFileSync('chmod', ['+x', join(repoDir, 'chmod.ts')]);

    const res = await runCli(['check'], { cwd: repoDir, dshHome });
    const noteLine = res.stdout.split('\n').filter((l) => l.includes('changed mode only'));
    expect(noteLine).toHaveLength(1);
    expect(noteLine[0]).toContain('chmod.ts');
    expect(noteLine[0]).not.toContain('gone-staged.ts');
    expect(noteLine[0]).not.toContain('gone-worktree.ts');
    expect(noteLine[0]).not.toContain('swapped.ts');
    expect(res.exitCode, res.stdout).toBe(0);
  });

  it('check report lines escape control characters in paths so a file name cannot forge a second line', async () => {
    const dshHome = makeTempDir('berry-cli-escape-dsh-');
    const repoDir = makeTempDir('berry-cli-escape-repo-');
    initGitRepo(repoDir, { 'base.ts': 'export const a = 1;\n' });
    const emptyCatchSnippet = `try { return 1; } ${'cat' + 'ch {}'}`;

    // Staged so the finding path comes from git's own diff; the name carries a newline plus a forged
    // `[error]` finding line, and a tab that once split the rendered path in two.
    const names = ['src/evil\n[error] EMPTY_CATCH fake.ts', 'src/tab\tpad.ts', 'src/two\nlines.ts'];
    mkdirSync(join(repoDir, 'src'), { recursive: true });
    for (const rel of names) writeFileSync(join(repoDir, rel), `export const f = () => { ${emptyCatchSnippet} };\n`, 'utf8');
    execFileSync('git', ['add', '--', ...names], { cwd: repoDir, stdio: 'ignore' });

    const res = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(res.exitCode, res.stdout).toBe(1);
    const lines = res.stdout.split('\n');
    // One path contains `EMPTY_CATCH` and one newline: before escaping it could forge three finding lines.
    const findingLines = lines.filter((l) => l.includes('EMPTY_CATCH'));
    expect(findingLines).toHaveLength(names.length);
    for (const line of findingLines) expect(line).toMatch(/^    \[error\] EMPTY_CATCH [^\n\t]+:1 - Added empty catch/);
    // The newline and the tab are visible escapes, so neither name can open a second, forged line.
    expect(res.stdout).toContain('src/evil\\n[error] EMPTY_CATCH fake.ts:1');
    expect(res.stdout).toContain('src/tab\\tpad.ts:1');
    expect(res.stdout).toContain('src/two\\nlines.ts:1');
    // Every rendered line that names a finding keeps the report shape; no raw control byte survives.
    for (const line of lines) expect(line).not.toMatch(/[\r\t]/);
    // The forged `[error]` fragment stays inside the escaped file name instead of starting a finding line.
    const forged = '    [error] EMPTY_CATCH fake.ts:1 - Added empty catch/except block without handling or explanation.';
    expect(lines.includes(forged)).toBe(false);
  });

  it('check handles unborn 0-commit repos (staged + untracked) and still runs arch-manifest with dirty paths from root or subdir', async () => {
    const dshHome = makeTempDir('berry-cli-unborn-dsh-');
    const unbornDir = makeTempDir('berry-cli-unborn-repo-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: unbornDir, stdio: 'ignore' });
    mkdirSync(join(unbornDir, 'src'), { recursive: true });
    const emptyCatchSnippet = `try { return 1; } ${'cat' + 'ch {}'}`;
    writeFileSync(join(unbornDir, 'src/staged.ts'), `export const f = () => { ${emptyCatchSnippet} };\n`, 'utf8');
    execFileSync('git', ['add', 'src/staged.ts'], { cwd: unbornDir, stdio: 'ignore' });

    const stagedFail = await runCli(['check'], { cwd: unbornDir, dshHome });
    expect(stagedFail.exitCode).toBe(1);
    expect(stagedFail.stdout).toContain('EMPTY_CATCH');
    expect(stagedFail.stdout).toContain('src/staged.ts');

    // Fixing only the worktree while leaving EMPTY_CATCH staged in the index must STILL fail (prevents committing staged slop)
    writeFileSync(join(unbornDir, 'src/staged.ts'), 'export const f = () => 1;\n', 'utf8');
    const stillStagedFail = await runCli(['check'], { cwd: unbornDir, dshHome });
    expect(stillStagedFail.exitCode, stillStagedFail.stdout).toBe(1);
    expect(stillStagedFail.stdout).toContain('EMPTY_CATCH');

    // Re-staging the fixed file clears EMPTY_CATCH across both index and worktree
    execFileSync('git', ['add', 'src/staged.ts'], { cwd: unbornDir, stdio: 'ignore' });
    const fixedPass = await runCli(['check'], { cwd: unbornDir, dshHome });
    expect(fixedPass.exitCode, fixedPass.stdout).toBe(0);

    // arch-manifest still runs when dirty paths exist, including when invoked from a subdirectory
    mkdirSync(join(unbornDir, '.berrycode'), { recursive: true });
    writeFileSync(
      join(unbornDir, '.berrycode', 'arch-manifest.yaml'),
      'layers:\n  - name: core\n    globs:\n      - src/**\n    forbid_imports:\n      - "node:*"\n',
      'utf8',
    );
    writeFileSync(join(unbornDir, 'src/staged.ts'), 'import "node:fs";\nexport const f = () => 1;\n', 'utf8');
    const subdirFail = await runCli(['check'], { cwd: join(unbornDir, 'src'), dshHome });
    expect(subdirFail.exitCode).toBe(1);
    expect(subdirFail.stdout).toContain('arch-manifest');
    expect(subdirFail.stdout).toContain('src/staged.ts');
  });

  it('check runs real per-package tsc in a monorepo without root tsconfig.json and catches TS2322 on dirty .ts files', async () => {
    const dshHome = makeTempDir('berry-cli-mono-dsh-');
    const repoDir = makeTempDir('berry-cli-mono-repo-');
    initGitRepo(repoDir, {
      '.gitignore': 'node_modules/\n',
      'packages/app/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['src/**/*.ts'] }),
      'packages/app/src/index.ts': 'export const count: number = 1;\n',
    });
    mkdirSync(join(repoDir, 'node_modules', '.bin'), { recursive: true });
    symlinkSync(join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), join(repoDir, 'node_modules', '.bin', 'tsc'));

    expect(existsSync(join(repoDir, 'tsconfig.json'))).toBe(false);
    const cleanRes = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(cleanRes.exitCode, cleanRes.stdout).toBe(0);

    writeFileSync(join(repoDir, 'packages/app/src/index.ts'), "export const count: number = 'wrong';\n", 'utf8');
    const badRes = await runCli(['check'], { cwd: repoDir, dshHome });
    expect(badRes.exitCode).toBe(1);
    expect(badRes.stdout).toContain('BerryCode check (git): FAIL');
    // tsc really ran (parsed from ran=[...]); which other analyzers run is host tooling, so only
    // the analyzers under test are named here.
    expect(checkAnalyzerRan(badRes.stdout, 'tsc'), badRes.stdout).toBe(true);
    expect(checkSkippedAnalyzerFindings(badRes.stdout, 'tsc'), badRes.stdout).toEqual([]);
    expect(badRes.stdout).toContain('TS2322');
    expect(badRes.stdout).toContain('packages/app/src/index.ts');
  }, 20_000);

  it('anchors status, debt, rollback, and export --json --curia to repoRoot when invoked from a nested subdirectory', async () => {
    const dshHome = makeTempDir('berry-cli-subdir-dsh-');
    const repoRoot = makeTempDir('berry-cli-subdir-repo-');
    const realRepoRoot = realpathSync(repoRoot);
    const headBefore = initGitRepo(repoRoot, {
      'packages/core/src/index.ts': 'export const value = 1;\n',
    });
    const subdir = join(repoRoot, 'packages/core/src');
    seedActiveRun(repoRoot, dshHome, headBefore, 'run-subdir-1');

    // Add a newer run in another worktree path sharing the same gitCommonDir so export must match repoRoot via findActiveRun
    const otherStore = SqliteStateStore.open({ gitCommonDir: join(repoRoot, '.git'), dshHome, now: () => Date.now() + 10_000 });
    try {
      otherStore.createRun({
        runId: 'run-other-wt',
        workspaceRoot: join(repoRoot, 'other-worktree'),
        ownerSessionId: 'sess-other',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'Other worktree run',
        baseCommitSha: headBefore,
      });
      // V2-R3 S1: a reopened store requires every non-IDLE run to carry a matching transition event.
      otherStore.runInShortTx((tx) => tx.appendEvent('run-other-wt', 'transition', JSON.stringify({ from: 'SCOPING', to: 'EXECUTING' })));
    } finally {
      otherStore.close();
    }

    // 1) status from nested subdir finds active Run registered at repoRoot
    const statusRes = await runCli(['status'], { cwd: subdir, dshHome });
    expect(statusRes.exitCode, statusRes.stderr).toBe(0);
    expect(statusRes.stdout).toContain('run=run-subdir-1');
    expect(statusRes.stdout).toContain('state=EXECUTING');
    expect(statusRes.stdout).toContain('tier=T2');
    expect(statusRes.stdout).toContain('units=1/1');
    expect(statusRes.stdout).toContain('oracles=1/1');
    expect(statusRes.stdout).toContain('sentinel=PINNED@open');

    // 2) debt from nested subdir lists active debt ledger notes
    const debtRes = await runCli(['debt'], { cwd: subdir, dshHome });
    expect(debtRes.exitCode, debtRes.stderr).toBe(0);
    expect(debtRes.stdout).toContain('debt-1');
    expect(debtRes.stdout).toContain('Auth parser debt');
    expect(debtRes.stdout).not.toContain('debt-2');
    expect(debtRes.stdout).not.toContain('prim-1');

    // 3) rollback from nested subdir clears stale <repoRoot>/.git/index.lock & creates crash snapshot without moving HEAD
    writeFileSync(join(subdir, 'index.ts'), 'export const value = 2;\n', 'utf8');
    const lockPath = join(repoRoot, '.git', 'index.lock');
    // W100：带已死 PID 的锁立即回收；无主锁（0 字节）仅在 mtime 年龄 ≥ 60s 时回收。
    writeFileSync(lockPath, 'pid=999999\n', 'utf8');
    const staleDate = new Date(Date.now() - 120_000);
    utimesSync(lockPath, staleDate, staleDate);

    const rollbackRes = await runCli(['rollback', 'run-subdir-1'], { cwd: subdir, dshHome });
    expect(rollbackRes.exitCode, rollbackRes.stderr).toBe(0);
    expect(rollbackRes.stdout).toContain('run=run-subdir-1');
    expect(rollbackRes.stdout).toContain('clearedLocks=1');
    expect(existsSync(lockPath)).toBe(false);
    const refMatch = /crashRef=(refs\/berrycode\/crash\/[^\s]+)/.exec(rollbackRes.stdout);
    expect(refMatch?.[1]).toBeTruthy();
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    expect(headAfter).toBe(headBefore);
    const refOid = execFileSync('git', ['rev-parse', '--verify', refMatch![1]!], { cwd: repoRoot, encoding: 'utf8' }).trim();
    expect(refOid).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(subdir, 'index.ts'), 'utf8')).toBe('export const value = 2;\n');

    // 4) export --json --curia from nested subdir resolves active Run at repoRoot and writes Curia strictly under <repoRoot>/.agents/
    const exportRes = await runCli(['export', '--json', '--curia'], { cwd: subdir, dshHome });
    expect(exportRes.exitCode, exportRes.stderr).toBe(0);
    const exported = JSON.parse(exportRes.stdout) as {
      jsonPath: string;
      mdPath: string;
      eventChainValid: boolean;
      curiaReportPath: string | null;
      curiaNotePath: string | null;
    };
    expect(exported.eventChainValid).toBe(true);
    expect(existsSync(exported.jsonPath)).toBe(true);
    expect(existsSync(exported.mdPath)).toBe(true);
    const reportJson = JSON.parse(readFileSync(exported.jsonPath, 'utf8')) as { run: { runId: string }; eventChain: { valid: boolean } };
    expect(reportJson.run.runId).toBe('run-subdir-1');
    expect(reportJson.eventChain.valid).toBe(true);
    expect(exported.curiaReportPath).toBeTruthy();
    expect(exported.curiaNotePath).toBeTruthy();
    expect(existsSync(exported.curiaReportPath!)).toBe(true);
    expect(existsSync(exported.curiaNotePath!)).toBe(true);
    const rootAgentsDir = join(realRepoRoot, '.agents');
    expect(realpathSync(exported.curiaReportPath!).startsWith(`${rootAgentsDir}/`)).toBe(true);
    expect(realpathSync(exported.curiaNotePath!).startsWith(`${rootAgentsDir}/`)).toBe(true);
    expect(existsSync(join(subdir, '.agents'))).toBe(false);
    expect(existsSync(join(repoRoot, 'packages/core/.agents'))).toBe(false);
    expect(existsSync(join(repoRoot, 'packages/.agents'))).toBe(false);
  });

  it('supports linked git worktrees, internal directory symlinks, and non-Git fallbacks without cross-worktree leakage', async () => {
    const dshHome = makeTempDir('berry-cli-wt-dsh-');
    const mainRepo = makeTempDir('berry-cli-wt-main-');
    const wtRoot = join(makeTempDir('berry-cli-wt-slot-'), 'wt-a');
    const wtEmpty = join(makeTempDir('berry-cli-wt-empty-'), 'wt-b');
    const headBefore = initGitRepo(mainRepo, { 'packages/core/src/index.ts': 'export const n = 1;\n' });
    execFileSync('git', ['worktree', 'add', '-b', 'wt-a', wtRoot], { cwd: mainRepo, stdio: 'ignore' });
    execFileSync('git', ['worktree', 'add', '-b', 'wt-b', wtEmpty], { cwd: mainRepo, stdio: 'ignore' });

    const wtSubdir = join(wtRoot, 'packages/core/src');
    const realWtRoot = realpathSync(wtRoot);
    const gitCommonDir = join(mainRepo, '.git');

    // Seed an older COMPLETED (IDLE) run in wtRoot and a NEWER active run in mainRepo
    const store = SqliteStateStore.open({ gitCommonDir, dshHome, now: () => 1_700_000_000_000 });
    try {
      store.createRun({
        runId: 'run-wt-done',
        workspaceRoot: wtRoot,
        ownerSessionId: 'sess-wt',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'Linked worktree completed run',
        baseCommitSha: headBefore,
      });
      store.runInShortTx((tx) => {
        tx.appendEvent('run-wt-done', 'transition', JSON.stringify({ from: 'EXECUTING', to: 'IDLE', outcome: 'completed' }));
        tx.updateRunState('run-wt-done', 'IDLE', 'completed');
      });
    } finally {
      store.close();
    }
    const newerStore = SqliteStateStore.open({ gitCommonDir, dshHome, now: () => 1_700_000_050_000 });
    try {
      newerStore.createRun({
        runId: 'run-main-active',
        workspaceRoot: mainRepo,
        ownerSessionId: 'sess-main',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'Main repo active run',
        baseCommitSha: headBefore,
      });
      newerStore.runInShortTx((tx) => {
        tx.appendEvent('run-main-active', 'transition', JSON.stringify({ from: 'SCOPING', to: 'EXECUTING' }));
      });
    } finally {
      newerStore.close();
    }

    // 1) status in linked worktree subdir reports IDLE (does not leak mainRepo's active run)
    const wtStatus = await runCli(['status'], { cwd: wtSubdir, dshHome });
    expect(wtStatus.exitCode, wtStatus.stderr).toBe(0);
    expect(wtStatus.stdout).toContain('IDLE (no active run)');

    // 2) export --json --curia in linked worktree subdir exports wtRoot's completed run (not mainRepo's newer run) under wtRoot/.agents
    const wtExport = await runCli(['export', '--json', '--curia'], { cwd: wtSubdir, dshHome });
    expect(wtExport.exitCode, wtExport.stderr).toBe(0);
    const parsed = JSON.parse(wtExport.stdout) as { jsonPath: string; curiaReportPath: string | null; curiaNotePath: string | null };
    const reportJson = JSON.parse(readFileSync(parsed.jsonPath, 'utf8')) as { run: { runId: string } };
    expect(reportJson.run.runId).toBe('run-wt-done');
    expect(realpathSync(parsed.curiaReportPath!).startsWith(`${join(realWtRoot, '.agents')}/`)).toBe(true);
    expect(realpathSync(parsed.curiaNotePath!).startsWith(`${join(realWtRoot, '.agents')}/`)).toBe(true);
    expect(existsSync(join(mainRepo, '.agents'))).toBe(false);

    // 3) Unused linked worktree without --run fails cleanly rather than exporting another worktree's run
    const emptyExport = await runCli(['export', '--json'], { cwd: wtEmpty, dshHome });
    expect(emptyExport.exitCode).toBe(1);
    expect(emptyExport.stderr).toContain('No run found to export');

    // 4) rollback from linked worktree subdir clears worktree-specific stale index.lock and snapshots without moving HEAD
    writeFileSync(join(wtSubdir, 'index.ts'), 'export const n = 2;\n', 'utf8');
    const wtGitDir = execFileSync('git', ['rev-parse', '--git-dir'], { cwd: wtRoot, encoding: 'utf8' }).trim();
    const wtLock = resolve(wtRoot, wtGitDir, 'index.lock');
    writeFileSync(wtLock, 'pid=999999\n', 'utf8');
    const staleDate = new Date(Date.now() - 120_000);
    utimesSync(wtLock, staleDate, staleDate);
    const wtRollback = await runCli(['rollback', 'run-wt-rb'], { cwd: wtSubdir, dshHome });
    expect(wtRollback.exitCode, wtRollback.stderr).toBe(0);
    expect(wtRollback.stdout).toContain('clearedLocks=1');
    expect(wtRollback.stdout).toContain('crashRef=refs/berrycode/crash/run-wt-rb/');
    expect(existsSync(wtLock)).toBe(false);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtRoot, encoding: 'utf8' }).trim()).toBe(headBefore);

    // 5) Internal directory symlink inside mainRepo resolves gitCommonDir relative to realpath(cwd)
    symlinkSync(join(mainRepo, 'packages/core/src'), join(mainRepo, 'short-link'));
    const symStatus = await runCli(['status'], { cwd: join(mainRepo, 'short-link'), dshHome });
    expect(symStatus.exitCode, symStatus.stderr).toBe(0);
    expect(symStatus.stdout).toContain('run=run-main-active');

    // 6) Non-Git directory fallback: status/debt/rollback/export behave cleanly without creating DB
    const nonGit = makeTempDir('berry-cli-nongit-all-');
    expect((await runCli(['status'], { cwd: nonGit, dshHome })).stdout).toContain('IDLE');
    expect((await runCli(['debt'], { cwd: nonGit, dshHome })).stdout).toContain('No active debt ledger');
    expect((await runCli(['rollback'], { cwd: nonGit, dshHome })).exitCode).toBe(1);
    expect((await runCli(['export'], { cwd: nonGit, dshHome })).exitCode).toBe(1);
    expect(existsSync(resolveExternalDbPath(nonGit, dshHome).dbPath)).toBe(false);
  });

  it('W68-CLI-01: routes status/debt/export fallback queries through pinned readOnly store without auxiliary connections', async () => {
    const dshHome = makeTempDir('berry-cli-w68-dsh-');
    const repoDir = makeTempDir('berry-cli-w68-repo-');
    const symRepo = join(makeTempDir('berry-cli-w68-sym-'), 'repo-link');
    const headSha = initGitRepo(repoDir, { 'src/index.ts': 'export const ok = 1;\n' });
    symlinkSync(repoDir, symRepo);
    seedActiveRun(symRepo, dshHome, headSha, 'run-w68-1');
    const writer = SqliteStateStore.open({ gitCommonDir: join(repoDir, '.git'), dshHome });
    try {
      writer.upsertLedgerNote(symRepo, {
        noteId: 'debt-nokw', kind: 'debt', scopePath: 'src/x.ts', title: 'Legacy shim',
        summary: 'Remove workaround after migration', ceiling: null, dueAt: null, maxFileLoc: null, upgradePlan: null, status: 'active',
      });
      // Exercise symlink-fallback status + keywordless debt fallback + export under open WAL writer
      const st = await runCli(['status'], { cwd: repoDir, dshHome });
      expect(st.exitCode, st.stderr).toBe(0);
      expect(st.stdout).toContain('run=run-w68-1');
      const dt = await runCli(['debt'], { cwd: repoDir, dshHome });
      expect(dt.exitCode, dt.stderr).toBe(0);
      expect(dt.stdout).toContain('debt-nokw');
      const ex = await runCli(['export', '--json'], { cwd: repoDir, dshHome });
      expect(ex.exitCode, ex.stderr).toBe(0);
      expect((JSON.parse(readFileSync((JSON.parse(ex.stdout) as { jsonPath: string }).jsonPath, 'utf8')) as { run: { runId: string } }).run.runId).toBe('run-w68-1');
    } finally { writer.close(); }
    const binSrc = readFileSync(resolve(REPO_ROOT, 'packages/cli/src/bin.ts'), 'utf8');
    expect(binSrc.match(/new\s+sqlite\.DatabaseSync/g)?.length).toBe(1);
  });
});
