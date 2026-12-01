import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateWrite } from '../packages/core/src/index.js';
import {
  computeTestClosureHashes,
  execHardenedGit,
  exportFlightReport,
  GitWorkspaceEngine,
  recoverCrashNonDestructively,
  RECOVERY_BRIEFING_MAX_BYTES,
  runDiffGuard,
  runOracleInPlace,
  SqliteStateStore,
  verifyTestClosureHashes,
  writeRingLog,
} from '../packages/engines/src/index.js';

const CJK_PATH = 'src/计费模块/税率 计算.mjs';
const BRACKET_PATH = 'src/(auth)/[tenantId]/guard.mjs';
const NON_GOAL_PATH = 'src/.well-known/health.mjs';
const DEEP_PATH = 'src/a/b/c/d/e/f/g/h/leaf.mjs';
const BINARY_PATH = 'assets/logo.png';
const TEST_PATH = 'tests/edge-paths.test.mjs';
const WIP_PATH = '笔记/草稿 wip.txt';

// Valid 1x1 red RGBA PNG (includes \x89PNG\r\n\x1a\n magic header + NUL/high binary bytes)
const PNG_ORIGINAL = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082',
  'hex',
);

// Valid 1x1 blue RGBA PNG (distinct binary payload to trigger real git binary diff)
const PNG_UPDATED = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000d49444154789c636060f8ff1f00030201ff1d9581a60000000049454e44ae426082',
  'hex',
);

const INITIAL_CJK_SRC = [
  'export function calculateTax(amount, rate = 0.06) {',
  '  if (!Number.isFinite(amount) || amount < 0) {',
  "    throw new RangeError('amount must be a non-negative finite number');",
  '  }',
  '  return Math.round(amount * rate * 100) / 100;',
  '}',
  '',
].join('\n');

const INITIAL_BRACKET_SRC = [
  'export function verifyTenantGuard(tenantId, role) {',
  "  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {",
  "    throw new Error('missing tenantId');",
  '  }',
  "  if (role !== 'admin' && role !== 'billing') {",
  "    throw new Error('unauthorized role');",
  '  }',
  '  return { allowed: true, tenantId: tenantId.trim(), role };',
  '}',
  '',
].join('\n');

const INITIAL_NON_GOAL_SRC = [
  'export function healthPayload() {',
  "  return { status: 'ok', wellKnown: true };",
  '}',
  '',
].join('\n');

const INITIAL_DEEP_SRC = [
  'export function getLeafDepth() {',
  '  return 8;',
  '}',
  '',
].join('\n');

const INITIAL_TEST_SRC = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  `import { calculateTax } from '../${CJK_PATH}';`,
  `import { verifyTenantGuard } from '../${BRACKET_PATH}';`,
  `import { getLeafDepth } from '../${DEEP_PATH}';`,
  '',
  "test('计费模块 computes tax for CJK spaced module path', () => {",
  '  assert.equal(calculateTax(200, 0.13), 26);',
  '  assert.throws(() => calculateTax(-1), RangeError);',
  '});',
  '',
  "test('Next.js route group & dynamic bracket guard validates tenant', () => {",
  "  const res = verifyTenantGuard('tenant-42', 'billing');",
  '  assert.deepEqual(res, { allowed: true, tenantId: \'tenant-42\', role: \'billing\' });',
  "  assert.throws(() => verifyTenantGuard('', 'billing'), /missing tenantId/);",
  "  assert.throws(() => verifyTenantGuard('tenant-42', 'guest'), /unauthorized role/);",
  '});',
  '',
  "test('deep 8-level nested module returns expected depth', () => {",
  '  assert.equal(getLeafDepth(), 8);',
  '});',
  '',
].join('\n');

interface TempTrickyRepo {
  readonly root: string;
  readonly repoRoot: string;
  readonly dshHome: string;
  readonly homeDir: string;
  readonly headSha: string;
}

function writeRepoFile(repoRoot: string, relPath: string, content: string | Buffer): void {
  const fullPath = join(repoRoot, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function withTrickyTempRepo<T>(fn: (ctx: TempTrickyRepo) => Promise<T>): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'berry-unicode-edge-')));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const homeDir = join(root, 'home');

  try {
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    gitSync(repoRoot, ['init', '-b', 'main']);
    gitSync(repoRoot, ['config', 'user.name', 'Berry Eval']);
    gitSync(repoRoot, ['config', 'user.email', 'berry-eval@local']);

    writeRepoFile(repoRoot, CJK_PATH, INITIAL_CJK_SRC);
    writeRepoFile(repoRoot, BRACKET_PATH, INITIAL_BRACKET_SRC);
    writeRepoFile(repoRoot, NON_GOAL_PATH, INITIAL_NON_GOAL_SRC);
    writeRepoFile(repoRoot, DEEP_PATH, INITIAL_DEEP_SRC);
    writeRepoFile(repoRoot, BINARY_PATH, PNG_ORIGINAL);
    writeRepoFile(repoRoot, TEST_PATH, INITIAL_TEST_SRC);

    gitSync(repoRoot, ['add', '-A']);
    gitSync(repoRoot, ['commit', '-m', 'chore: seed unicode, bracketed, dot-prefixed, deep, and binary fixtures']);
    const headSha = gitSync(repoRoot, ['rev-parse', 'HEAD']);

    return await fn({ root, repoRoot, dshHome, homeDir, headSha });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('Unicode, CJK/spaces, Next.js brackets, dot-prefixed, deep-nested, and binary paths E2E', () => {
  it('1. GitWorkspaceEngine O(dirty) snapshot & reconcilePostDispatch passes legal CJK/bracketed/deep/binary edits with exact unescaped UTF-8 relative paths', async () => {
    let observedRoot = '';
    await withTrickyTempRepo(async ({ root, repoRoot, dshHome, homeDir }) => {
      observedRoot = root;
      const engine = new GitWorkspaceEngine({ dshHome, homeDir });
      const snapshot = await engine.capturePreDispatchSnapshot(repoRoot, [TEST_PATH]);
      expect(snapshot.dirtyPaths).toEqual([]);

      // Legal edits to CJK+space module, Next.js route-group+bracket module, deep 8-level module, and PNG binary
      writeRepoFile(
        repoRoot,
        CJK_PATH,
        INITIAL_CJK_SRC.replace('rate = 0.06', 'rate = 0.08'),
      );
      writeRepoFile(
        repoRoot,
        BRACKET_PATH,
        INITIAL_BRACKET_SRC.replace(
          "return { allowed: true, tenantId: tenantId.trim(), role };",
          "if (tenantId.includes('..')) { throw new Error('invalid tenantId'); }\n  return { allowed: true, tenantId: tenantId.trim(), role };",
        ),
      );
      writeRepoFile(
        repoRoot,
        DEEP_PATH,
        `${INITIAL_DEEP_SRC}export const LEAF_LABEL = 'depth-8';\n`,
      );
      writeRepoFile(repoRoot, BINARY_PATH, PNG_UPDATED);

      const reconcile = await engine.reconcilePostDispatch({
        repoRoot,
        snapshot,
        lockedPaths: [TEST_PATH],
        forbiddenGlobs: ['src/.well-known/**'],
        allowedWriteGlobs: [
          'src/计费模块/**',
          'src/(auth)/[tenantId]/**',
          'src/a/**',
          'assets/**',
        ],
      });

      expect(reconcile.ok).toBe(true);
      expect(reconcile.controlPlaneTampered).toBe(false);
      expect(reconcile.rolledBackPaths).toEqual([]);
      expect(reconcile.changedPaths).toEqual([BINARY_PATH, BRACKET_PATH, DEEP_PATH, CJK_PATH].sort());

      // Ensure paths are raw unescaped UTF-8 (never octal-escaped or quote-wrapped by git)
      for (const rel of reconcile.changedPaths) {
        expect(rel).not.toMatch(/^"|"$|\\[0-7]{3}/);
      }
      expect(readFileSync(join(repoRoot, BINARY_PATH)).equals(PNG_UPDATED)).toBe(true);
    });
    expect(existsSync(observedRoot)).toBe(false);
  });

  it('2. Unauthorized edits to locked test and Non-Goal dot-prefixed dir are blocked and rolled back to exact original bytes', async () => {
    await withTrickyTempRepo(async ({ repoRoot, dshHome, homeDir }) => {
      const origTestBytes = readFileSync(join(repoRoot, TEST_PATH));
      const origHealthBytes = readFileSync(join(repoRoot, NON_GOAL_PATH));

      // Confirm dot-prefixed `.well-known` is NOT falsely classified as a secret/credential path
      const nonSecretCheck = evaluateWrite(
        { paths: [NON_GOAL_PATH], tool: 'edit' },
        {
          repoRoot,
          dshHome,
          homeDir,
          lockedTestPaths: [TEST_PATH],
          lockedClosurePaths: [],
          forbiddenGlobs: [],
        },
      );
      expect(nonSecretCheck.ok).toBe(true);

      const engine = new GitWorkspaceEngine({ dshHome, homeDir });
      const snapshot = await engine.capturePreDispatchSnapshot(repoRoot, [TEST_PATH]);

      // Unauthorized mutations to locked behavioral test & Non-Goal `.well-known` file
      writeRepoFile(
        repoRoot,
        TEST_PATH,
        "import test from 'node:test';\ntest('bypassed', () => {});\n",
      );
      writeRepoFile(
        repoRoot,
        NON_GOAL_PATH,
        "export function healthPayload() { return { status: 'tampered' }; }\n",
      );

      const reconcile = await engine.reconcilePostDispatch({
        repoRoot,
        snapshot,
        lockedPaths: [TEST_PATH],
        forbiddenGlobs: ['src/.well-known/**'],
        // Even with broad write lease covering tests/** and src/**, locked test (R4) and Non-Goal (R2) must be rejected & rolled back
        allowedWriteGlobs: ['src/**', 'tests/**', 'assets/**'],
      });

      expect(reconcile.ok).toBe(false);
      expect(reconcile.controlPlaneTampered).toBe(false);
      expect(reconcile.violationCode).toBe('FIREWALL_BLOCKED');
      expect(reconcile.rolledBackPaths).toEqual([NON_GOAL_PATH, TEST_PATH].sort());
      expect(reconcile.detail).toContain('R4_LOCKED_TEST');
      expect(reconcile.detail).toContain('R2_NON_GOAL');

      // Exact byte-for-byte rollback verification
      expect(readFileSync(join(repoRoot, TEST_PATH)).equals(origTestBytes)).toBe(true);
      expect(readFileSync(join(repoRoot, NON_GOAL_PATH)).equals(origHealthBytes)).toBe(true);
    });
  });

  it('3. computeTestClosureHashes + runOracleInPlace executes node --test, extracts CJK/bracketed/deep coveredPaths, and catches static-import tampering', async () => {
    await withTrickyTempRepo(async ({ repoRoot }) => {
      const closureHashes = computeTestClosureHashes(repoRoot, [TEST_PATH]);
      expect(Object.keys(closureHashes)).toEqual(
        expect.arrayContaining([TEST_PATH, CJK_PATH, BRACKET_PATH, DEEP_PATH]),
      );

      const receipt = await runOracleInPlace({
        oracleId: 'ora-edge-paths',
        kind: 'unit',
        repoRoot,
        argv: ['node', '--test', TEST_PATH],
        lockedClosureHashes: closureHashes,
        timeoutTier: 'fast_30s',
        candidateTreeDigest: '',
      });

      expect(receipt.ok, receipt.summary).toBe(true);
      expect(receipt.exitCode).toBe(0);
      expect(receipt.passedCount).toBeGreaterThanOrEqual(3);
      expect(receipt.failedCount).toBe(0);
      expect(receipt.skippedCount).toBe(0);
      expect(receipt.coveredPaths).toEqual(
        expect.arrayContaining([CJK_PATH, BRACKET_PATH, DEEP_PATH, TEST_PATH]),
      );
      expect(receipt.v8DiffCoverage).not.toBeNull();
      expect(receipt.v8DiffCoverage!).toBeGreaterThan(0);

      // Tamper with the statically imported CJK + space module and verify closure catches it
      writeRepoFile(
        repoRoot,
        CJK_PATH,
        `${INITIAL_CJK_SRC}// tampered after closure lock\n`,
      );

      const closureCheck = verifyTestClosureHashes(repoRoot, closureHashes);
      expect(closureCheck.ok).toBe(false);
      expect(closureCheck.tamperedPaths).toContain(CJK_PATH);

      const tamperedReceipt = await runOracleInPlace({
        oracleId: 'ora-edge-paths',
        kind: 'unit',
        repoRoot,
        argv: ['node', '--test', TEST_PATH],
        lockedClosureHashes: closureHashes,
        timeoutTier: 'fast_30s',
        candidateTreeDigest: '',
      });

      expect(tamperedReceipt.ok).toBe(false);
      expect(tamperedReceipt.errorCode).toBe('FIREWALL_BLOCKED');
      expect(tamperedReceipt.summary).toContain(CJK_PATH);
    });
  });

  it('4. runDiffGuard cleanly parses binary diff headers alongside CJK/bracketed/deep unified diffs with 0 crashes and catches regressions', async () => {
    await withTrickyTempRepo(async ({ repoRoot }) => {
      // Clean edits across binary PNG, CJK+space module, Next.js bracketed guard, and 8-level nested module
      writeRepoFile(repoRoot, BINARY_PATH, PNG_UPDATED);
      writeRepoFile(
        repoRoot,
        CJK_PATH,
        INITIAL_CJK_SRC.replace('rate = 0.06', 'rate = 0.09'),
      );
      writeRepoFile(
        repoRoot,
        BRACKET_PATH,
        INITIAL_BRACKET_SRC.replace(
          "return { allowed: true, tenantId: tenantId.trim(), role };",
          "if (tenantId.length > 64) { throw new Error('tenantId too long'); }\n  return { allowed: true, tenantId: tenantId.trim(), role };",
        ),
      );
      writeRepoFile(
        repoRoot,
        DEEP_PATH,
        INITIAL_DEEP_SRC.replace('return 8;', 'const depth = 8;\n  return depth;'),
      );

      const unquotedDiff = await execHardenedGit(repoRoot, ['-c', 'core.quotepath=false', 'diff']);
      const defaultQuotedDiff = await execHardenedGit(repoRoot, ['diff']);
      expect(unquotedDiff.exitCode).toBe(0);
      expect(defaultQuotedDiff.exitCode).toBe(0);

      // Confirm real git diff emits binary header + CJK + bracketed paths
      expect(unquotedDiff.stdout).toMatch(/Binary files .*assets\/logo\.png.* differ/);
      expect(unquotedDiff.stdout).toContain(CJK_PATH);
      expect(unquotedDiff.stdout).toContain(BRACKET_PATH);
      expect(unquotedDiff.stdout).toContain(DEEP_PATH);

      const changedPaths = [BINARY_PATH, BRACKET_PATH, DEEP_PATH, CJK_PATH];
      const cleanUnquotedReport = runDiffGuard({
        repoRoot,
        changedPaths,
        diffText: unquotedDiff.stdout,
      });
      expect(cleanUnquotedReport.ok).toBe(true);
      expect(cleanUnquotedReport.findings).toEqual([]);

      const cleanQuotedReport = runDiffGuard({
        repoRoot,
        changedPaths,
        diffText: defaultQuotedDiff.stdout,
      });
      expect(cleanQuotedReport.ok).toBe(true);
      expect(cleanQuotedReport.findings).toEqual([]);

      // Now introduce slop + security regression on CJK & bracketed paths while keeping binary diff present
      writeRepoFile(
        repoRoot,
        CJK_PATH,
        `${INITIAL_CJK_SRC}export function riskyTax() { try { return 1; } catch {} }\n`,
      );
      writeRepoFile(
        repoRoot,
        BRACKET_PATH,
        'export function verifyTenantGuard(tenantId, role) {\n  return { allowed: true, tenantId, role };\n}\n',
      );

      const badDiff = await execHardenedGit(repoRoot, ['-c', 'core.quotepath=false', 'diff']);
      expect(badDiff.exitCode).toBe(0);
      expect(badDiff.stdout).toMatch(/Binary files .*assets\/logo\.png.* differ/);

      const badReport = runDiffGuard({
        repoRoot,
        changedPaths,
        diffText: badDiff.stdout,
      });
      expect(badReport.ok).toBe(false);
      expect(
        badReport.findings.some((f) => f.ruleId === 'EMPTY_CATCH' && f.path === CJK_PATH),
      ).toBe(true);
      expect(
        badReport.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION' && f.path === BRACKET_PATH),
      ).toBe(true);
      expect(badReport.findings.some((f) => f.path === BINARY_PATH)).toBe(false);
    });
  });

  it('5. recoverCrashNonDestructively snapshots dirty CJK/bracketed/deep/binary paths, restores managed files, preserves CJK WIP, and caps RecoveryBriefing <= 1,536 B', async () => {
    await withTrickyTempRepo(async ({ root, repoRoot, headSha }) => {
      const origCjk = readFileSync(join(repoRoot, CJK_PATH));
      const origBracket = readFileSync(join(repoRoot, BRACKET_PATH));
      const origDeep = readFileSync(join(repoRoot, DEEP_PATH));
      const origBinary = readFileSync(join(repoRoot, BINARY_PATH));

      const wipContent = '人工草稿：保留 计费模块 与 (auth)/[tenantId] 的离线讨论记录\n';
      const dirtyCjkContent = `${INITIAL_CJK_SRC}// mid-crash uncommitted CJK edit\n`;
      const dirtyBracketContent = `${INITIAL_BRACKET_SRC}// mid-crash uncommitted bracket edit\n`;
      const dirtyDeepContent = `${INITIAL_DEEP_SRC}// mid-crash uncommitted deep edit\n`;

      // Plant pre-run CJK WIP + dirty managed files + stale .git/index.lock + oversized sensitive ring log
      writeRepoFile(repoRoot, WIP_PATH, wipContent);
      writeRepoFile(repoRoot, CJK_PATH, dirtyCjkContent);
      writeRepoFile(repoRoot, BRACKET_PATH, dirtyBracketContent);
      writeRepoFile(repoRoot, DEEP_PATH, dirtyDeepContent);
      writeRepoFile(repoRoot, BINARY_PATH, PNG_UPDATED);
      writeFileSync(join(repoRoot, '.git', 'index.lock'), 'pid=999999\n', 'utf8');

      const logPath = join(root, 'crash.log');
      const verboseLog = [
        'booting edge-path recovery run',
        ...Array.from(
          { length: 80 },
          (_, i) =>
            `[line-${i}] editing ${CJK_PATH} & ${BRACKET_PATH} Authorization: Bearer tok_secretvalue1234567890 key=sk-live1234567890abcdef`,
        ),
      ].join('\n');
      writeRingLog(logPath, verboseLog);

      const plan = await recoverCrashNonDestructively({
        repoRoot,
        runId: 'run-unicode-crash-01',
        state: 'EXECUTING',
        activeUnitId: 'u-unicode-1',
        managedPaths: [CJK_PATH, BRACKET_PATH, DEEP_PATH, BINARY_PATH],
        preRunWipPaths: [WIP_PATH],
        logPath,
        lastEventsSummary: Array.from(
          { length: 16 },
          (_, i) => `事件${i}: 修改 ${CJK_PATH} 与 ${BRACKET_PATH} 凭据 sk-eventleak1234567890`,
        ),
        isPidAlive: () => false,
      });

      // Crash snapshot ref exists and preserves dirty CJK, bracketed, deep, binary, and WIP trees
      // W99：主名是裸数字时间戳，同毫秒碰撞才退避为 `<毫秒>-<pid>`（create-only，防覆盖）。
      expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-unicode-crash-01\/\d+(?:-\d+)?$/);
      expect(plan.clearedLocks).toContain('.git/index.lock');
      expect(existsSync(join(repoRoot, '.git', 'index.lock'))).toBe(false);

      const treeList = await execHardenedGit(repoRoot, [
        '-c',
        'core.quotepath=false',
        'ls-tree',
        '-r',
        '--name-only',
        plan.crashRef!,
      ]);
      expect(treeList.exitCode).toBe(0);
      const treePaths = treeList.stdout.trim().split('\n');
      expect(treePaths).toEqual(
        expect.arrayContaining([CJK_PATH, BRACKET_PATH, DEEP_PATH, BINARY_PATH, WIP_PATH]),
      );

      // Verify exact dirty blobs were captured inside refs/berrycode/crash/...
      const snapCjk = execFileSync('git', ['cat-file', 'blob', `${plan.crashRef!}:${CJK_PATH}`], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      expect(snapCjk).toBe(dirtyCjkContent);
      const snapBinary = execFileSync('git', ['cat-file', 'blob', `${plan.crashRef!}:${BINARY_PATH}`], {
        cwd: repoRoot,
      });
      expect(snapBinary.equals(PNG_UPDATED)).toBe(true);

      // Managed files restored to exact committed bytes; HEAD untouched
      expect(plan.restoredPaths).toEqual([BINARY_PATH, BRACKET_PATH, DEEP_PATH, CJK_PATH].sort());
      expect(readFileSync(join(repoRoot, CJK_PATH)).equals(origCjk)).toBe(true);
      expect(readFileSync(join(repoRoot, BRACKET_PATH)).equals(origBracket)).toBe(true);
      expect(readFileSync(join(repoRoot, DEEP_PATH)).equals(origDeep)).toBe(true);
      expect(readFileSync(join(repoRoot, BINARY_PATH)).equals(origBinary)).toBe(true);
      expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(headSha);

      // Pre-run CJK WIP preserved intact
      expect(plan.preservedWipPaths).toContain(WIP_PATH);
      expect(readFileSync(join(repoRoot, WIP_PATH), 'utf8')).toBe(wipContent);

      // RecoveryBriefing hard cap <= 1,536 B and secrets redacted
      const briefingJson = JSON.stringify(plan.briefing);
      expect(Buffer.byteLength(briefingJson, 'utf8')).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
      expect(Buffer.byteLength(briefingJson, 'utf8')).toBeLessThanOrEqual(1536);
      expect(briefingJson).not.toContain('sk-live1234567890abcdef');
      expect(briefingJson).not.toContain('sk-eventleak1234567890');
      expect(briefingJson).not.toContain('tok_secretvalue1234567890');
    });
  });

  it('6. exportFlightReport exports valid JSON and Markdown flight reports with eventChainValid: true', async () => {
    await withTrickyTempRepo(async ({ root, repoRoot, dshHome, headSha }) => {
      const store = SqliteStateStore.open({
        gitCommonDir: join(repoRoot, '.git'),
        dshHome,
      });

      try {
        const runId = 'run-unicode-flight-01';
        const closureHashes = computeTestClosureHashes(repoRoot, [TEST_PATH]);

        store.createRun({
          runId,
          workspaceRoot: repoRoot,
          ownerSessionId: 'sess-unicode-eval',
          ownerPid: process.pid,
          leaseMs: 60_000,
          tier: 3,
          state: 'EXECUTING',
          originalObjective: `验证 ${CJK_PATH}、${BRACKET_PATH}、${DEEP_PATH} 与 ${BINARY_PATH} 全链路`,
          baseCommitSha: headSha,
          maxBudgetUsd: 5,
        });

        store.upsertRequirements(runId, [
          {
            reqId: 'REQ-1',
            kind: 'REQ',
            status: 'active',
            statement: `支持 ${CJK_PATH} 税率计算与 ${BRACKET_PATH} 租户守卫`,
            revisionIntroduced: 1,
          },
          {
            reqId: 'NG-1',
            kind: 'NG',
            status: 'active',
            statement: `禁止修改 ${NON_GOAL_PATH}`,
            revisionIntroduced: 1,
            forbiddenGlobs: ['src/.well-known/**'],
          },
        ]);

        store.upsertUnits(runId, [
          {
            unitId: 'u-1',
            parentId: null,
            kind: 'task',
            seq: 1,
            wave: 1,
            isSketch: false,
            title: `交付 ${CJK_PATH} 与 ${BRACKET_PATH}`,
            reqIds: ['REQ-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/计费模块/**', 'src/(auth)/[tenantId]/**', 'src/a/**', 'assets/**'],
            retryRung: 0,
            status: 'done',
            commitSha: headSha,
          },
        ]);

        store.upsertOracles(runId, [
          {
            oracleId: 'ora-edge-paths',
            reqIds: ['REQ-1'],
            kind: 'unit',
            argv: ['node', '--test', TEST_PATH],
            lockedTestPaths: [TEST_PATH],
            lockedClosureHashes: closureHashes,
            timeoutTier: 'fast_30s',
            proofStatus: 'proven',
            dirtyEpoch: 0,
            provenEpoch: 0,
            lastExitCode: 0,
          },
        ]);

        store.upsertLedgerNote(repoRoot, {
          noteId: 'note-unicode-1',
          kind: 'decision',
          scopePath: CJK_PATH,
          title: '保留 UTF-8 非转义相对路径',
          summary: `已通过 ${CJK_PATH} 与 ${BRACKET_PATH} 端到端验证。`,
          status: 'active',
        });

        store.runInShortTx((tx) => {
          tx.appendEvent(
            runId,
            'transition',
            JSON.stringify({ from: 'SCOPING', to: 'EXECUTING', paths: [CJK_PATH, BRACKET_PATH, DEEP_PATH, BINARY_PATH] }),
          );
          tx.appendEvent(
            runId,
            'verification',
            JSON.stringify({ oracleId: 'ora-edge-paths', testPath: TEST_PATH, ok: true }),
            'u-1',
          );
          tx.appendEvent(
            runId,
            'transition',
            JSON.stringify({ from: 'EXECUTING', to: 'IDLE', outcome: 'completed' }),
          );
          tx.updateRunState(runId, 'IDLE', 'completed');
        });

        const exportDir = join(root, 'flight-export');
        const exported = exportFlightReport({
          store,
          runId,
          exportDir,
          date: '2026-11-28',
        });

        expect(exported.eventChainValid).toBe(true);
        expect(existsSync(exported.jsonPath)).toBe(true);
        expect(existsSync(exported.mdPath)).toBe(true);

        const parsedJson = JSON.parse(readFileSync(exported.jsonPath, 'utf8')) as {
          readonly date: string;
          readonly run: { readonly runId: string; readonly state: string; readonly outcome: string };
          readonly eventChain: { readonly valid: boolean; readonly count: number; readonly headHash: string | null };
          readonly requirementMatrix: readonly { readonly reqId: string; readonly proven: boolean }[];
          readonly ledgerNotes: readonly { readonly scopePath: string }[];
        };

        expect(parsedJson.date).toBe('2026-11-28');
        expect(parsedJson.run.runId).toBe(runId);
        expect(parsedJson.run.state).toBe('IDLE');
        expect(parsedJson.run.outcome).toBe('completed');
        expect(parsedJson.eventChain.valid).toBe(true);
        expect(parsedJson.eventChain.count).toBe(3);
        expect(parsedJson.eventChain.headHash).toMatch(/^[0-9a-f]{64}$/);
        expect(parsedJson.requirementMatrix.find((r) => r.reqId === 'REQ-1')?.proven).toBe(true);
        expect(parsedJson.ledgerNotes[0]?.scopePath).toBe(CJK_PATH);

        const mdText = readFileSync(exported.mdPath, 'utf8');
        expect(mdText).toContain(`# BerryCode 飞行战报：${runId}`);
        expect(mdText).toContain('VALID（3 条');
        expect(mdText).toContain(CJK_PATH);
        expect(mdText).toContain(BRACKET_PATH);
        expect(mdText).toContain('已证明');
      } finally {
        store.close();
      }
    });
  });
});
