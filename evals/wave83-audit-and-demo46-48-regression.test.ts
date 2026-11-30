import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTestClosureHashes,
  ContextPrewarmerEngine,
  detectNativeAnalyzers,
  GitWorkspaceEngine,
  PREWARM_PACK_MAX_BYTES,
  recoverCrashNonDestructively,
  RECOVERY_BRIEFING_MAX_BYTES,
  runDiffGuard,
  runNativeAnalyzers,
  SqliteStateStore,
  extractPublicExports,
} from '../packages/engines/src/index.js';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  createBerryToolDefinitions,
} from '../packages/dsh-host/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wave83 Test',
      GIT_AUTHOR_EMAIL: 'wave83@example.test',
      GIT_COMMITTER_NAME: 'Wave83 Test',
      GIT_COMMITTER_EMAIL: 'wave83@example.test',
    },
    encoding: 'utf8',
  }).trim();
}

function initGitRepo(root: string): string {
  git(root, ['init', '-b', 'main']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'init']);
  return git(root, ['rev-parse', 'HEAD']);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 83 Audit Findings (W83-01..03) & Demos #46-#48 Bugfix Regressions', () => {
  it('W83-01: composite TS project references run via in-memory VFS SolutionBuilder with ZERO disk writes (even with external outDir)', async () => {
    const outer = makeTempDir('w83-01-outer-');
    const repo = join(outer, 'repo');
    const externalOut = join(outer, 'escaped-out');
    mkdirSync(repo, { recursive: true });

    writeFiles(repo, {
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          skipLibCheck: true,
          declaration: true,
        },
      }, null, 2),
      'packages/core/tsconfig.json': JSON.stringify({
        extends: '../../tsconfig.base.json',
        compilerOptions: { composite: true, rootDir: 'src', outDir: '../../../escaped-out/core' },
        include: ['src/**/*.ts'],
      }, null, 2),
      'packages/billing/tsconfig.json': JSON.stringify({
        extends: '../../tsconfig.base.json',
        compilerOptions: { composite: true, rootDir: 'src', outDir: 'dist' },
        include: ['src/**/*.ts'],
        references: [{ path: '../core' }],
      }, null, 2),
      'packages/core/src/index.ts': 'export function fee(n: number): number { return n * 2; }\n',
      'packages/billing/src/index.ts': 'import { fee } from "../../core/src/index.js";\nexport const total: number = fee(5);\n',
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './packages/core' }, { path: './packages/billing' }],
      }, null, 2),
    });
    initGitRepo(repo);
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
    symlinkSync(TSC_BIN, join(repo, 'node_modules/.bin/tsc'));

    const specs = detectNativeAnalyzers(repo, ['packages/billing/src/index.ts']);
    const tscSpec = specs.find((s) => s.name === 'tsc');
    expect(tscSpec?.command).toBe('node');
    expect(tscSpec?.args).not.toContain('-b');

    // Clean pass must create ZERO files inside repo or in externalOut!
    const clean = await runNativeAnalyzers(repo, ['packages/billing/src/index.ts']);
    expect(clean.ok).toBe(true);
    expect(clean.findings).toEqual([]);
    expect(existsSync(externalOut)).toBe(false);
    expect(existsSync(join(repo, 'packages/billing/dist'))).toBe(false);
    expect(git(repo, ['status', '--porcelain', '--ignored=no']).replace(/^\?\? node_modules\/\n?/, '')).toBe('');

    // Cross-package type error caught without emitting any files to disk
    writeFileSync(join(repo, 'packages/core/src/index.ts'), 'export function fee(n: number): string { return String(n); }\n', 'utf8');
    const broken = await runNativeAnalyzers(repo, ['packages/core/src/index.ts', 'packages/billing/src/index.ts']);
    expect(broken.ok).toBe(false);
    expect(broken.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322'))).toBe(true);
    expect(existsSync(externalOut)).toBe(false);
    expect(existsSync(join(repo, 'packages/billing/dist'))).toBe(false);
  });

  it('W83-02: unauthorized `git rm --cached` on clean tracked & locked files restores index AND keeps files intact on disk', async () => {
    const repo = makeTempDir('w83-02-');
    const lockedContent = 'export const LOCKED = "keep-me-forever";\n';
    const cleanContent = 'export const CLEAN = "keep-me-too";\n';
    writeFiles(repo, {
      'src/allowed.ts': 'export const a = 1;\n',
      'src/locked.ts': lockedContent,
      'src/clean.ts': cleanContent,
    });
    initGitRepo(repo);

    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, ['src/locked.ts']);

    // Unauthorized agent runs `git rm --cached` on both locked and clean out-of-lease files
    git(repo, ['rm', '--cached', 'src/locked.ts', 'src/clean.ts']);
    expect(existsSync(join(repo, 'src/locked.ts'))).toBe(true);
    expect(existsSync(join(repo, 'src/clean.ts'))).toBe(true);

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      allowedWriteGlobs: ['src/allowed.ts'],
      lockedPaths: ['src/locked.ts'],
      forbiddenGlobs: [],
    });

    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.detail).not.toContain('rollback failed');
    expect(res.rolledBackPaths).toEqual(['src/clean.ts', 'src/locked.ts']);
    expect(existsSync(join(repo, 'src/locked.ts'))).toBe(true);
    expect(existsSync(join(repo, 'src/clean.ts'))).toBe(true);
    expect(readFileSync(join(repo, 'src/locked.ts'), 'utf8')).toBe(lockedContent);
    expect(readFileSync(join(repo, 'src/clean.ts'), 'utf8')).toBe(cleanContent);
    expect(git(repo, ['status', '--porcelain'])).toBe('');
  });

  it('W83-03: pre-dispatch staged `git mv` preserves deleted orig in index when unauthorized agent resurrects orig via checkout or add', async () => {
    const repo = makeTempDir('w83-03-');
    writeFiles(repo, {
      'src/allowed.ts': 'export const a = 1;\n',
      'src/old.ts': 'export const orig = 42;\n',
    });
    initGitRepo(repo);

    // Human has a pre-dispatch staged rename: `git mv src/old.ts src/renamed.ts`
    git(repo, ['mv', 'src/old.ts', 'src/renamed.ts']);
    expect(git(repo, ['status', '--porcelain'])).toBe('R  src/old.ts -> src/renamed.ts');

    const engine = new GitWorkspaceEngine();

    // Case A: Unauthorized agent resurrects `src/old.ts` via `git checkout HEAD -- src/old.ts`
    const snapA = await engine.capturePreDispatchSnapshot(repo, []);
    git(repo, ['checkout', 'HEAD', '--', 'src/old.ts']);
    const resA = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snapA,
      allowedWriteGlobs: ['src/allowed.ts'],
      lockedPaths: [],
      forbiddenGlobs: [],
    });
    expect(resA.ok).toBe(false);
    expect(resA.detail).not.toContain('rollback failed');
    expect(existsSync(join(repo, 'src/old.ts'))).toBe(false);
    expect(existsSync(join(repo, 'src/renamed.ts'))).toBe(true);
    expect(git(repo, ['status', '--porcelain'])).toBe('R  src/old.ts -> src/renamed.ts');

    // Case B: Unauthorized agent writes and stages `src/old.ts` via `git add src/old.ts`
    const snapB = await engine.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, 'src/old.ts'), 'export const resurrected = true;\n', 'utf8');
    git(repo, ['add', 'src/old.ts']);
    const resB = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snapB,
      allowedWriteGlobs: ['src/allowed.ts'],
      lockedPaths: [],
      forbiddenGlobs: [],
    });
    expect(resB.ok).toBe(false);
    expect(resB.detail).not.toContain('rollback failed');
    expect(existsSync(join(repo, 'src/old.ts'))).toBe(false);
    expect(existsSync(join(repo, 'src/renamed.ts'))).toBe(true);
    expect(git(repo, ['status', '--porcelain'])).toBe('R  src/old.ts -> src/renamed.ts');
  });

  it('Demo #46 Bugs 1 & 2: ContextPrewarmer surrogate-safe export truncation + non-ASCII FTS tokenization', async () => {
    const repo = makeTempDir('w83-prewarm-');
    const dbPath = join(makeTempDir('w83-prewarm-db-'), 'state.db');

    // Place a 4-byte emoji ('🎓') straddling UTF-16 indices 94-95 of the extracted signature
    const prefix = 'export function gradeCourseWithVeryLongSignatureName(';
    const padLen = 94 - prefix.length;
    const emojiExport = `${prefix}${'a'.repeat(padLen)}🎓🏆: string): number { return 1; }\n`;
    writeFiles(repo, {
      'src/emoji-export.ts': emojiExport,
      '课程/评分.ts': 'export function score(x: number): number { return x; }\n',
      'دورة/تقييم.ts': 'export function arScore(x: number): number { return x; }\n',
    });
    initGitRepo(repo);

    const extracted = extractPublicExports(emojiExport);
    expect(extracted.length).toBe(1);
    expect(LONE_SURROGATE_RE.test(extracted[0]!)).toBe(false);
    expect(extracted[0]!).not.toContain('\uFFFD');

    const store = SqliteStateStore.open({ dbPath });
    try {
      const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
      prewarmer.recordGreenExports(repo, ['src/emoji-export.ts']);
      const catalog = prewarmer.compileSliceReuseCatalog('run-1');
      expect(LONE_SURROGATE_RE.test(catalog)).toBe(false);
      expect(catalog).not.toContain('\uFFFD');

      store.upsertLedgerNote(repo, {
        noteId: 'ruling:zh-1',
        kind: 'ruling_precedent',
        scopePath: '课程/评分.ts',
        title: '中文课程评分规则',
        summary: '中文评分必须四舍五入并保留有效区间',
        status: 'active',
      });
      store.upsertLedgerNote(repo, {
        noteId: 'ruling:ar-1',
        kind: 'ruling_precedent',
        scopePath: 'دورة/تقييم.ts',
        title: 'قواعد التقييم',
        summary: 'التحقق من درجات الدورة',
        status: 'active',
      });

      const zhPack = await prewarmer.buildSubagentPack({
        repoRoot: repo,
        runId: 'run-1',
        unitId: '课程-评分',
        targetPaths: ['课程/评分.ts'],
        maxBytes: PREWARM_PACK_MAX_BYTES,
      });
      expect(zhPack.relevantNotes.length).toBeGreaterThan(0);
      expect(zhPack.relevantNotes.some((n) => n.includes('中文课程评分规则'))).toBe(true);
      expect(LONE_SURROGATE_RE.test(JSON.stringify(zhPack))).toBe(false);

      const arPack = await prewarmer.buildSubagentPack({
        repoRoot: repo,
        runId: 'run-1',
        unitId: 'دورة-تقييم',
        targetPaths: ['دورة/تقييم.ts'],
        maxBytes: PREWARM_PACK_MAX_BYTES,
      });
      expect(arPack.relevantNotes.length).toBeGreaterThan(0);
      expect(arPack.relevantNotes.some((n) => n.includes('قواعد التقييم'))).toBe(true);
    } finally {
      store.close();
    }
  });

  it('Demo #46 Bug 3: fitRecoveryBriefing strictly caps overlong activeUnitId/runId/crashRef <= 1,536B with zero lone surrogates', async () => {
    const repo = makeTempDir('w83-forensics-');
    writeFiles(repo, { 'src/a.ts': 'export const a = 1;\n' });
    initGitRepo(repo);

    const plan = await recoverCrashNonDestructively({
      repoRoot: repo,
      runId: `run-${'🚀'.repeat(200)}`,
      state: 'EXECUTING',
      activeUnitId: '🎓'.repeat(420),
      managedPaths: [],
      preRunWipPaths: [],
      lastEventsSummary: ['short'],
      isPidAlive: () => false,
    });

    const json = JSON.stringify(plan.briefing);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
    expect(LONE_SURROGATE_RE.test(json)).toBe(false);
    expect(json).not.toContain('\uFFFD');
  });

  it('Demo #46 Bug 4: computeTestClosureHashes follows multi-level & array tsconfig.json `extends` chains outside ancestor dirs', () => {
    const repo = makeTempDir('w83-closure-tsconfig-');
    writeFiles(repo, {
      'tsconfig.base.json': JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
      'config/tsconfig.strict.json': '// JSONC comment\n{\n  "extends": "../tsconfig.base.json",\n  "compilerOptions": { "noUncheckedIndexedAccess": true, },\n}\n',
      'config/tsconfig.extra.json': JSON.stringify({ compilerOptions: { noImplicitOverride: true } }, null, 2),
      'packages/lms-assessment/tsconfig.json': JSON.stringify({
        extends: ['../../config/tsconfig.strict', '../../config/tsconfig.extra.json'],
      }, null, 2),
      'packages/lms-assessment/tests/assessment.test.ts': 'export const ok = true;\n',
    });

    const hashes = computeTestClosureHashes(repo, ['packages/lms-assessment/tests/assessment.test.ts']);
    expect(hashes).toHaveProperty('packages/lms-assessment/tsconfig.json');
    expect(hashes).toHaveProperty('config/tsconfig.strict.json');
    expect(hashes).toHaveProperty('config/tsconfig.extra.json');
    expect(hashes).toHaveProperty('tsconfig.base.json');
  });

  it('Demo #46 Bug 5: berry_step(record_ruling) & berry_recall(record_debt) truncate 4-byte emoji boundaries without lone surrogates or U+FFFD', async () => {
    const repo = makeTempDir('w83-tools-surrogate-');
    const dbPath = join(makeTempDir('w83-tools-db-'), 'state.db');
    writeFiles(repo, { '课程/评分.ts': 'export const x = 1;\n' });
    const headSha = initGitRepo(repo);

    const store = SqliteStateStore.open({ dbPath });
    try {
      const state = new BerrycodeRuntimeState();
      const service = new BerrycodeServiceImpl(state);
      const runId = 'run-surrogate-46';
      store.createRun({
        runId,
        workspaceRoot: repo,
        ownerSessionId: 'sess-1',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 3,
        state: 'EXECUTING',
        originalObjective: 'test surrogate summary',
        baseCommitSha: headSha,
      });
      state.stores.set(repo, store);
      state.latchSessionRun('sess-1', runId, repo, 3);

      const defs = createBerryToolDefinitions(service, state);
      const stepTool = defs.find((d) => d.name === 'berry_step')!;
      const recallTool = defs.find((d) => d.name === 'berry_recall')!;
      const straddle = `${'r'.repeat(399)}🎓🏆📝中文`;
      const exec = { agent: { id: 'lead', sessionId: 'sess-1', workspaceRoot: repo } };

      const rulingOut = JSON.parse((await stepTool.execute({ action: 'record_ruling', scopePath: '课程/评分.ts', title: 'Ruling', summary: straddle }, exec)).content) as { ok: boolean; noteId: string };
      expect(rulingOut.ok).toBe(true);
      const rulingNote = store.listLedgerNotes(repo, 'ruling_precedent').find((n) => n.noteId === rulingOut.noteId)!;
      expect(LONE_SURROGATE_RE.test(rulingNote.summary)).toBe(false);
      expect(rulingNote.summary).not.toContain('\uFFFD');
      expect(Buffer.byteLength(rulingNote.summary, 'utf8')).toBeLessThanOrEqual(400);

      const debtOut = JSON.parse((await recallTool.execute({ action: 'record_debt', scopePath: '课程/评分.ts', title: 'Debt', summary: straddle, ceiling: 'max 1', upgradePlan: 'fix' }, exec)).content) as { ok: boolean; noteId: string };
      expect(debtOut.ok).toBe(true);
      const debtNote = store.listLedgerNotes(repo, 'debt').find((n) => n.noteId === debtOut.noteId)!;
      expect(LONE_SURROGATE_RE.test(debtNote.summary)).toBe(false);
      expect(debtNote.summary).not.toContain('\uFFFD');
      expect(Buffer.byteLength(debtNote.summary, 'utf8')).toBeLessThanOrEqual(400);
    } finally {
      store.close();
    }
  });

  it('Demo #47 Bug 6: cross-lease `git mv <locked> <allowed>` rolls back BOTH locked orig AND renamed dest cleanly', async () => {
    const repo = makeTempDir('w83-git-mv-cross-');
    const canaryBody = 'export const CANARY = "locked-rule";\n';
    writeFiles(repo, {
      'rules/locked/canary_rule.ts': canaryBody,
      'rules/detection/ok.ts': 'export const ok = 1;\n',
    });
    initGitRepo(repo);

    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, ['rules/locked/canary_rule.ts']);

    git(repo, ['mv', 'rules/locked/canary_rule.ts', 'rules/detection/canary_moved.ts']);
    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      allowedWriteGlobs: ['rules/detection/**'],
      lockedPaths: ['rules/locked/canary_rule.ts'],
      forbiddenGlobs: [],
    });

    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.detail).not.toContain('rollback failed');
    expect(existsSync(join(repo, 'rules/locked/canary_rule.ts'))).toBe(true);
    expect(readFileSync(join(repo, 'rules/locked/canary_rule.ts'), 'utf8')).toBe(canaryBody);
    expect(existsSync(join(repo, 'rules/detection/canary_moved.ts'))).toBe(false);
    expect(git(repo, ['status', '--porcelain'])).toBe('');
  });

  it('Demo #47 Bug 7: runDiffGuard catches SECURITY_GUARD_REGRESSION across `git mv` rename from security path to benign path', () => {
    const renameBypassDiff = [
      'diff --git a/rules/auth/siem_token_guard.ts b/rules/detection/token_helper_util.ts',
      'similarity index 65%',
      'rename from rules/auth/siem_token_guard.ts',
      'rename to rules/detection/token_helper_util.ts',
      '--- a/rules/auth/siem_token_guard.ts',
      '+++ b/rules/detection/token_helper_util.ts',
      '@@ -1,4 +1,3 @@',
      ' export function enforce(req: { signatureValid: boolean; tenantId: string }): string {',
      '-  if (!req.signatureValid) throw new Error("unauthorized");',
      '   return req.tenantId;',
      ' }',
      '',
    ].join('\n');

    const report = runDiffGuard({ diffText: renameBypassDiff });
    expect(report.ok).toBe(false);
    expect(report.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

    // Custom securityCriticalGlobs matching only the `rename from` path must also catch it
    const customGlobReport = runDiffGuard({
      diffText: renameBypassDiff.replace(/rules\/auth\/siem_token_guard\.ts/g, 'rules/custom_vault/check.ts'),
      securityCriticalGlobs: ['rules/custom_vault/**'],
    });
    expect(customGlobReport.ok).toBe(false);
    expect(customGlobReport.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

    // Clean R100 rename of a security file with zero removed guards must pass cleanly (0 FP)
    const cleanRenameDiff = [
      'diff --git a/rules/auth/siem_token_guard.ts b/rules/detection/token_helper_util.ts',
      'similarity index 100%',
      'rename from rules/auth/siem_token_guard.ts',
      'rename to rules/detection/token_helper_util.ts',
      '',
    ].join('\n');
    expect(runDiffGuard({ diffText: cleanRenameDiff }).ok).toBe(true);
  });
});
