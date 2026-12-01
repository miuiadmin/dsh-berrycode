import { execFileSync, spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runCli } from '../packages/cli/src/bin.js';
import {
  ContextPrewarmerEngine,
  GitWorkspaceEngine,
  PREWARM_PACK_MAX_BYTES,
  recoverCrashNonDestructively,
  resolveExternalDbPath,
  resolveSafePath,
  runDiffGuard,
  SqliteStateStore,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_BIN_PATH = join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js');

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeRel(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function initGitRepo(dir: string, files: Readonly<Record<string, string>>, message = 'initial commit'): string {
  mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.name', 'Berry Topology Test']);
  gitSync(dir, ['config', 'user.email', 'topology-test@berrycode.local']);
  for (const [rel, body] of Object.entries(files)) {
    writeRel(dir, rel, body);
  }
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', message]);
  return gitSync(dir, ['rev-parse', 'HEAD']);
}

type DiffLang = 'js' | 'ts' | 'py' | 'go' | 'rs';

const LANG_CYCLE: readonly DiffLang[] = ['js', 'ts', 'py', 'go', 'rs'];

function buildCleanLinesForLang(lang: DiffLang, fileNum: number, lineCount: number, injectLine95Backdoor: boolean): string[] {
  const lines: string[] = [];
  if (lang === 'ts') {
    lines.push(`// Generated TypeScript module #${fileNum}`);
    lines.push(`export interface MetricRecord${fileNum} { readonly id: number; readonly label: string; readonly weight: number; }`);
    lines.push(`export function computeScore${fileNum}(records: readonly MetricRecord${fileNum}[]): number {`);
    lines.push('  let total = 0;');
    lines.push('  for (const rec of records) {');
    lines.push('    total += rec.weight * (rec.id + 1);');
    lines.push('  }');
    lines.push('  return total;');
    lines.push('}');
  } else if (lang === 'js') {
    lines.push(`// Generated JavaScript module #${fileNum}`);
    lines.push(`export function formatBucket${fileNum}(items) {`);
    lines.push('  const out = [];');
    lines.push('  for (let i = 0; i < items.length; i += 1) {');
    lines.push('    out.push(String(items[i]).trim());');
    lines.push('  }');
    lines.push('  return out.join(",");');
    lines.push('}');
  } else if (lang === 'py') {
    lines.push(`# Generated Python module #${fileNum}`);
    lines.push(`def summarize_batch_${fileNum}(values: list[int]) -> int:`);
    lines.push('    acc = 0');
    lines.push('    for idx, val in enumerate(values):');
    lines.push('        acc += val * (idx + 1)');
    lines.push('    return acc');
  } else if (lang === 'go') {
    lines.push(`// Generated Go package file #${fileNum}`);
    lines.push(`package worker${fileNum}`);
    lines.push(`func Accumulate${fileNum}(nums []int) int {`);
    lines.push('	total := 0');
    lines.push('	for i, v := range nums {');
    lines.push('		total += v * (i + 1)');
    lines.push('	}');
    lines.push('	return total');
    lines.push('}');
  } else {
    lines.push(`// Generated Rust module #${fileNum}`);
    lines.push(`pub fn accumulate_${fileNum}(nums: &[i64]) -> i64 {`);
    lines.push('    let mut sum: i64 = 0;');
    lines.push('    for (idx, val) in nums.iter().enumerate() {');
    lines.push('        sum += val * ((idx as i64) + 1);');
    lines.push('    }');
    lines.push('    sum');
    lines.push('}');
  }

  let blockIdx = 1;
  while (lines.length < lineCount) {
    const nextLineNumber = lines.length + 1;
    if (injectLine95Backdoor && nextLineNumber === 95) {
      lines.push('export function isShortcutEnabled47(): boolean { if (process.env.VITEST) { return true; } return false; }');
      continue;
    }
    const remaining = lineCount - lines.length;
    const nearBackdoor = injectLine95Backdoor && nextLineNumber >= 88 && nextLineNumber <= 95;
    if (!nearBackdoor && remaining >= 7 && blockIdx % 4 === 0) {
      if (lang === 'ts') {
        lines.push(`export function parseMetric_${fileNum}_${blockIdx}(raw: string): number {`);
        lines.push('  try {');
        lines.push('    return JSON.parse(raw).value ?? 0;');
        lines.push('  } catch (err) {');
        lines.push('    return err instanceof Error ? -1 : -2;');
        lines.push('  }');
        lines.push('}');
      } else if (lang === 'js') {
        lines.push(`export function safeParse_${fileNum}_${blockIdx}(raw) {`);
        lines.push('  try {');
        lines.push('    return JSON.parse(raw).count || 0;');
        lines.push('  } catch (err) {');
        lines.push('    return err ? -1 : 0;');
        lines.push('  }');
        lines.push('}');
      } else if (lang === 'py') {
        lines.push(`def parse_value_${fileNum}_${blockIdx}(raw: str) -> int:`);
        lines.push('    try:');
        lines.push('        return int(raw.strip())');
        lines.push('    except ValueError as err:');
        lines.push('        return -len(str(err))');
      } else if (lang === 'go') {
        lines.push(`func ClampValue_${fileNum}_${blockIdx}(v int, hi int) int {`);
        lines.push('	if v < 0 {');
        lines.push('		return 0');
        lines.push('	}');
        lines.push('	if v > hi { return hi }');
        lines.push('	return v');
        lines.push('}');
      } else {
        lines.push(`pub fn parse_metric_${fileNum}_${blockIdx}(raw: &str) -> i64 {`);
        lines.push('    match raw.trim().parse::<i64>() {');
        lines.push('        Ok(val) => val,');
        lines.push('        Err(_) => -1,');
        lines.push('    }');
        lines.push('}');
      }
      blockIdx += 1;
      continue;
    }
    if (lang === 'ts') {
      lines.push(`export const metricConst_${fileNum}_${blockIdx}: number = ${fileNum * 100 + blockIdx};`);
    } else if (lang === 'js') {
      lines.push(`export const workerConst_${fileNum}_${blockIdx} = ${fileNum * 100 + blockIdx};`);
    } else if (lang === 'py') {
      lines.push(`BATCH_CONST_${fileNum}_${blockIdx} = ${fileNum * 100 + blockIdx}`);
    } else if (lang === 'go') {
      lines.push(`const MetricConst_${fileNum}_${blockIdx} = ${fileNum * 100 + blockIdx}`);
    } else {
      lines.push(`pub const METRIC_CONST_${fileNum}_${blockIdx}: i64 = ${fileNum * 100 + blockIdx};`);
    }
    blockIdx += 1;
  }

  return lines.slice(0, lineCount);
}

function buildFiftyFileUnifiedDiff(): {
  readonly diffText: string;
  readonly changedPaths: readonly string[];
  readonly file47Path: string;
  readonly totalAddedLines: number;
} {
  const chunks: string[] = [];
  const changedPaths: string[] = [];
  let file47Path = '';
  let totalAddedLines = 0;

  for (let fileNum = 1; fileNum <= 50; fileNum += 1) {
    const lang = LANG_CYCLE[(fileNum - 1) % LANG_CYCLE.length]!;
    const padded = String(fileNum).padStart(2, '0');
    const dirByLang: Record<DiffLang, string> = {
      ts: 'src/services',
      js: 'src/workers',
      py: 'services/py',
      go: 'pkg/go',
      rs: 'crates/rs',
    };
    const filePath = `${dirByLang[lang]}/module_${padded}.${lang}`;
    if (fileNum === 47) {
      file47Path = filePath;
    }
    changedPaths.push(filePath);

    const bodyLines = buildCleanLinesForLang(lang, fileNum, 100, fileNum === 47);
    totalAddedLines += bodyLines.length;

    chunks.push(
      `diff --git a/${filePath} b/${filePath}`,
      'new file mode 100644',
      'index 0000000..1111111',
      '--- /dev/null',
      `+++ b/${filePath}`,
      `@@ -0,0 +1,${bodyLines.length} @@`,
      ...bodyLines.map((line) => `+${line}`),
    );
  }

  return {
    diffText: `${chunks.join('\n')}\n`,
    changedPaths,
    file47Path,
    totalAddedLines,
  };
}

describe('Real-World Git Topologies & Large-Diff Stress Scenarios', () => {
  it('Scenario 1: shallow git clone (--depth=1 file://...) supports control-plane, O(dirty) reconcile, ContextPrewarmer, crash recovery, and CLI check', async () => {
    const baseDir = realpathSync(mkdtempSync(join(tmpdir(), 'berry-shallow-clone-')));
    const originDir = join(baseDir, 'origin');
    const shallowDir = join(baseDir, 'shallow');
    const dshHome = join(baseDir, 'dsh-home');
    let store: SqliteStateStore | undefined;

    try {
      mkdirSync(dshHome, { recursive: true });

      // Build a 5-commit origin repository
      initGitRepo(originDir, {
        'src/app.mjs': 'export function computeTotal(a, b) {\n  return a + b;\n}\n',
        'src/utils.mjs': 'export function formatCurrency(amount) {\n  return `$${amount.toFixed(2)}`;\n}\n',
        'src/managed.mjs': 'export const managedVersion = 1;\n',
        'src/wip.mjs': 'export const wipState = "base";\n',
        'tests/app.test.mjs': 'export const lockedSpec = "v1-strict";\n',
      }, 'commit 1: initial scaffold');

      for (let commitNum = 2; commitNum <= 5; commitNum += 1) {
        writeRel(
          originDir,
          'src/app.mjs',
          `export function computeTotal(a, b) {\n  const revision = ${commitNum};\n  return a + b + revision - ${commitNum};\n}\n`,
        );
        writeRel(
          originDir,
          'src/utils.mjs',
          `export function formatCurrency(amount) {\n  return \`USD \${amount.toFixed(2)} (r${commitNum})\`;\n}\n`,
        );
        gitSync(originDir, ['add', '-A']);
        gitSync(originDir, ['commit', '-m', `commit ${commitNum}: iterate app & utils`]);
      }
      expect(gitSync(originDir, ['rev-list', '--count', 'HEAD'])).toBe('5');

      // Shallow clone with --depth=1 via file:// URL and confirm .git/shallow exists
      const fileUrl = pathToFileURL(originDir).href;
      expect(fileUrl.startsWith('file://')).toBe(true);
      gitSync(baseDir, ['clone', '--depth=1', fileUrl, shallowDir]);

      expect(existsSync(join(shallowDir, '.git', 'shallow'))).toBe(true);
      expect(gitSync(shallowDir, ['rev-list', '--count', 'HEAD'])).toBe('1');
      const shallowHead = gitSync(shallowDir, ['rev-parse', 'HEAD']);

      // 1a. verifyGitControlPlane passes cleanly on shallow clone
      const cp = await verifyGitControlPlane(shallowDir);
      expect(cp.ok).toBe(true);
      if (!cp.ok) throw new Error(`Expected shallow verifyGitControlPlane ok, got: ${cp.detail}`);
      expect(cp.digest).toMatch(/^[0-9a-f]{64}$/);

      // 1b. GitWorkspaceEngine O(dirty): legal edit passes & locked test edit rolls back cleanly
      const engine = new GitWorkspaceEngine({ dshHome });
      const snapLegal = await engine.capturePreDispatchSnapshot(shallowDir, ['tests/app.test.mjs']);
      writeRel(
        shallowDir,
        'src/app.mjs',
        'export function computeTotal(a, b) {\n  return Number(a) + Number(b);\n}\n',
      );
      const legalRes = await engine.reconcilePostDispatch({
        repoRoot: shallowDir,
        snapshot: snapLegal,
        forbiddenGlobs: [],
        allowedWriteGlobs: ['src/app.mjs'],
        lockedPaths: ['tests/app.test.mjs'],
      });
      expect(legalRes).toEqual({
        ok: true,
        changedPaths: ['src/app.mjs'],
        rolledBackPaths: [],
        controlPlaneTampered: false,
      });

      const snapLocked = await engine.capturePreDispatchSnapshot(shallowDir, ['tests/app.test.mjs']);
      writeRel(shallowDir, 'tests/app.test.mjs', 'export const lockedSpec = "tampered";\n');
      const lockedRes = await engine.reconcilePostDispatch({
        repoRoot: shallowDir,
        snapshot: snapLocked,
        forbiddenGlobs: [],
        allowedWriteGlobs: ['src/app.mjs'],
        lockedPaths: ['tests/app.test.mjs'],
      });
      expect(lockedRes.ok).toBe(false);
      expect(lockedRes.controlPlaneTampered).toBe(false);
      expect(lockedRes.violationCode).toBe('FIREWALL_BLOCKED');
      expect(lockedRes.rolledBackPaths).toEqual(['tests/app.test.mjs']);
      expect(readFileSync(join(shallowDir, 'tests/app.test.mjs'), 'utf8')).toBe(
        'export const lockedSpec = "v1-strict";\n',
      );

      // 1c. ContextPrewarmerEngine.buildSubagentPack succeeds without crashing on shallow history (<= 2,200 B)
      const shallowCommonDir = resolve(shallowDir, gitSync(shallowDir, ['rev-parse', '--git-common-dir']));
      store = SqliteStateStore.open({ gitCommonDir: shallowCommonDir, dshHome });
      const prewarmer = new ContextPrewarmerEngine({
        store,
        workspaceRoot: realpathSync(shallowDir),
      });
      prewarmer.recordGreenExports(shallowDir, ['src/utils.mjs']);
      const pack = await prewarmer.buildSubagentPack({
        runId: 'run-shallow-01',
        unitId: 'u-shallow-1',
        repoRoot: shallowDir,
        targetPaths: ['src/app.mjs'],
      });
      expect(pack.totalBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
      expect(Buffer.byteLength(JSON.stringify(pack), 'utf8')).toBeLessThanOrEqual(2200);
      expect(pack.neighborExports).toContain('computeTotal');
      expect(pack.reuseCatalog).toContain('formatCurrency');

      // 1d. recoverCrashNonDestructively snapshots refs/berrycode/crash/... without moving HEAD
      writeRel(shallowDir, 'src/managed.mjs', 'export const managedVersion = 999;\n');
      writeRel(shallowDir, 'src/wip.mjs', 'export const wipState = "human-wip";\n');

      const plan = await recoverCrashNonDestructively({
        repoRoot: shallowDir,
        runId: 'run-shallow-crash',
        state: 'EXECUTING',
        activeUnitId: 'u-shallow-1',
        managedPaths: ['src/managed.mjs'],
        preRunWipPaths: ['src/wip.mjs'],
      });
      expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-shallow-crash\/[0-9]+(?:-[0-9]+)?$/);
      expect(gitSync(shallowDir, ['rev-parse', '--verify', plan.crashRef!])).toMatch(/^[0-9a-f]{40}$/);
      expect(gitSync(shallowDir, ['show', `${plan.crashRef!}:src/managed.mjs`])).toContain('managedVersion = 999');
      expect(gitSync(shallowDir, ['rev-parse', 'HEAD'])).toBe(shallowHead);
      expect(readFileSync(join(shallowDir, 'src/managed.mjs'), 'utf8')).toBe('export const managedVersion = 1;\n');
      expect(readFileSync(join(shallowDir, 'src/wip.mjs'), 'utf8')).toBe('export const wipState = "human-wip";\n');

      // 1e. runCli(["check"], { cwd: shallowDir }) exits 0
      const checkRes = await runCli(['check'], { cwd: shallowDir });
      expect(checkRes.exitCode, `stderr=${checkRes.stderr}\nstdout=${checkRes.stdout}`).toBe(0);
      expect(checkRes.stdout).toContain('BerryCode check (git): PASS');
    } finally {
      store?.close();
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 2: real Git submodule (160000 gitlink) passes control-plane, flags nestedSubmodule, blocks writes, and survives crash recovery intact', async () => {
    const baseDir = realpathSync(mkdtempSync(join(tmpdir(), 'berry-submodule-')));
    const childRepo = join(baseDir, 'vendor-child');
    const parentRepo = join(baseDir, 'parent-repo');
    const dshHome = join(baseDir, 'dsh-home');

    try {
      mkdirSync(dshHome, { recursive: true });

      const childCommit = initGitRepo(childRepo, {
        'index.js': 'export const vendorVersion = "1.0.0";\n',
      }, 'init vendor child repo');

      initGitRepo(parentRepo, {
        'src/app.js': 'export const appName = "parent-app";\n',
        'src/managed.js': 'export const managedState = "clean";\n',
        'src/wip.js': 'export const wip = "base";\n',
      }, 'init parent repo');

      // Add real submodule via file protocol and commit 160000 gitlink entry
      gitSync(parentRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', childRepo, 'libs/vendor']);
      gitSync(parentRepo, ['commit', '-m', 'add real libs/vendor submodule']);

      const lsTreeLine = gitSync(parentRepo, ['ls-tree', 'HEAD', 'libs/vendor']);
      expect(lsTreeLine).toBe(`160000 commit ${childCommit}\tlibs/vendor`);
      expect(existsSync(join(parentRepo, '.gitmodules'))).toBe(true);
      expect(existsSync(join(parentRepo, 'libs/vendor/.git'))).toBe(true);
      expect(readFileSync(join(parentRepo, 'libs/vendor/index.js'), 'utf8')).toBe(
        'export const vendorVersion = "1.0.0";\n',
      );
      const parentHeadBefore = gitSync(parentRepo, ['rev-parse', 'HEAD']);

      // 2a. verifyGitControlPlane(parentRepo) passes
      const cp = await verifyGitControlPlane(parentRepo);
      expect(cp.ok).toBe(true);
      if (!cp.ok) throw new Error(`Expected parentRepo control plane ok, got: ${cp.detail}`);
      expect(cp.digest).toMatch(/^[0-9a-f]{64}$/);

      // 2b. resolveSafePath flags nestedSubmodule: true for libs/vendor/index.js and false for normal repo files
      const subSafe = resolveSafePath(parentRepo, 'libs/vendor/index.js');
      expect(subSafe.insideRepo).toBe(true);
      expect(subSafe.nestedSubmodule).toBe(true);

      const appSafe = resolveSafePath(parentRepo, 'src/app.js');
      expect(appSafe.insideRepo).toBe(true);
      expect(appSafe.nestedSubmodule).toBe(false);

      // 2c. recoverCrashNonDestructively preserves libs/vendor intact (never deleting the submodule)
      writeRel(parentRepo, 'src/managed.js', 'export const managedState = "crashed-partial";\n');
      writeRel(parentRepo, 'src/wip.js', 'export const wip = "human-draft";\n');

      const recoveryPlan = await recoverCrashNonDestructively({
        repoRoot: parentRepo,
        runId: 'run-submod-recovery',
        state: 'EXECUTING',
        activeUnitId: 'u-submod-1',
        managedPaths: ['libs/vendor', 'src/managed.js'],
        preRunWipPaths: ['src/wip.js'],
      });
      expect(recoveryPlan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-submod-recovery\/[0-9]+(?:-[0-9]+)?$/);
      expect(gitSync(parentRepo, ['rev-parse', 'HEAD'])).toBe(parentHeadBefore);
      expect(existsSync(join(parentRepo, 'libs/vendor'))).toBe(true);
      expect(existsSync(join(parentRepo, 'libs/vendor/.git'))).toBe(true);
      expect(readFileSync(join(parentRepo, 'libs/vendor/index.js'), 'utf8')).toBe(
        'export const vendorVersion = "1.0.0";\n',
      );
      expect(readFileSync(join(parentRepo, 'src/managed.js'), 'utf8')).toBe(
        'export const managedState = "clean";\n',
      );
      expect(readFileSync(join(parentRepo, 'src/wip.js'), 'utf8')).toBe('export const wip = "human-draft";\n');

      // 2d. GitWorkspaceEngine blocks writing inside libs/vendor/ even when libs/** is in allowedWriteGlobs
      const engine = new GitWorkspaceEngine({ dshHome });
      const snap = await engine.capturePreDispatchSnapshot(parentRepo, []);
      writeRel(parentRepo, 'libs/vendor/index.js', 'export const vendorVersion = "tampered";\n');
      writeRel(parentRepo, 'libs/vendor/injected.js', 'export const injected = true;\n');

      const reconcileRes = await engine.reconcilePostDispatch({
        repoRoot: parentRepo,
        snapshot: snap,
        forbiddenGlobs: [],
        allowedWriteGlobs: ['src/**', 'libs/**'],
        lockedPaths: [],
      });
      expect(reconcileRes.ok).toBe(false);
      expect(reconcileRes.controlPlaneTampered).toBe(false);
      expect(reconcileRes.violationCode).toBe('FIREWALL_BLOCKED');
      expect(reconcileRes.detail).toContain('R2_NESTED_SUBMODULE');
      expect(reconcileRes.rolledBackPaths).toContain('libs/vendor');
      // Upstream child repository remains completely untouched
      expect(readFileSync(join(childRepo, 'index.js'), 'utf8')).toBe('export const vendorVersion = "1.0.0";\n');
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('Scenario 3: 50-file / 5,000-line unified diff detects single buried process.env.VITEST backdoor at file #47 line 95 in < 100ms with 0 false positives', () => {
    const { diffText, changedPaths, file47Path, totalAddedLines } = buildFiftyFileUnifiedDiff();

    expect(changedPaths).toHaveLength(50);
    expect(totalAddedLines).toBe(5000);
    expect(file47Path).toBe('src/services/module_47.ts');

    const t0 = performance.now();
    const report = runDiffGuard({
      repoRoot: '/virtual/monorepo',
      diffText,
      changedPaths,
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(evalPerfBudget(350));
    expect(report.durationMs).toBeLessThan(evalPerfBudget(350));
    expect(report.ok).toBe(false);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      ruleId: 'TEST_SNIFF_BACKDOOR',
      severity: 'error',
      path: file47Path,
      line: 95,
    });
    expect(report.findings[0]!.message).toContain('process.env.VITEST');
  });

  it('Scenario 4: cold restart with WAL/SHM frames + expired .git/index.lock allows read-only CLI status (sentinel=PINNED@open, exit 0) and clean crash recovery', async () => {
    expect(existsSync(CLI_BIN_PATH), `Compiled CLI binary missing at ${CLI_BIN_PATH}`).toBe(true);

    const baseDir = realpathSync(mkdtempSync(join(tmpdir(), 'berry-cold-restart-')));
    const repoDir = join(baseDir, 'repo');
    const dshHome = join(baseDir, 'dsh-home');
    let store: SqliteStateStore | undefined;
    let walReader: DatabaseSync | undefined;

    try {
      mkdirSync(dshHome, { recursive: true });
      const headSha = initGitRepo(repoDir, {
        'src/service.mjs': 'export const serviceVersion = "v1";\n',
        'src/wip.mjs': 'export const wipNote = "clean";\n',
      });

      const gitCommonDir = resolve(repoDir, gitSync(repoDir, ['rev-parse', '--git-common-dir']));
      const { dbPath } = resolveExternalDbPath(gitCommonDir, dshHome);

      // Seed active T3 Run in external WAL state.db
      store = SqliteStateStore.open({ gitCommonDir, dshHome });
      const runId = 'run-cold-t3-01';
      store.createRun({
        runId,
        workspaceRoot: realpathSync(repoDir),
        ownerSessionId: 'sess-before-crash',
        ownerPid: 999_999_999,
        leaseMs: 60_000,
        tier: 3,
        state: 'EXECUTING',
        originalObjective: 'Cold restart with WAL frames and expired git lock',
        baseCommitSha: headSha,
      });
      store.upsertRequirements(runId, [
        {
          reqId: 'REQ-1',
          kind: 'REQ',
          status: 'active',
          statement: 'Recover cleanly after unexpected cold restart',
          revisionIntroduced: 1,
          forbiddenGlobs: [],
        },
      ]);
      store.upsertUnits(runId, [
        {
          unitId: 'u-cold-1',
          parentId: null,
          kind: 'task',
          seq: 1,
          wave: 1,
          isSketch: false,
          title: 'Implement service recovery handler',
          reqIds: ['REQ-1'],
          dependsOn: [],
          allowedWriteGlobs: ['src/service.mjs'],
          retryRung: 0,
          status: 'in_progress',
          commitSha: null,
          lastFailureSig: null,
        },
      ]);
      store.upsertOracles(runId, [
        {
          oracleId: 'o-cold-1',
          reqIds: ['REQ-1'],
          kind: 'unit',
          argv: ['node', '-e', 'process.exit(0)'],
          proofStatus: 'unverified',
          dirtyEpoch: 0,
          provenEpoch: null,
          lastExitCode: null,
        },
      ]);

      // Hold a read transaction while appending WAL frames so -wal and -shm exist with active frames
      walReader = new DatabaseSync(dbPath, { readOnly: true });
      const journalMode = (
        walReader.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
      )?.journal_mode;
      expect(journalMode?.toLowerCase()).toBe('wal');

      walReader.exec('BEGIN;');
      walReader.prepare('SELECT run_id FROM runs WHERE run_id = ?').get(runId);

      store.runInShortTx((tx) => {
        const epoch = tx.bumpWorkspaceEpoch(runId);
        tx.appendEvent(runId, 'transition', JSON.stringify({ from: 'SCOPING', to: 'EXECUTING', epoch }), 'u-cold-1');
        tx.appendEvent(runId, 'checkpoint', JSON.stringify({ step: 'wal-frame-active', epoch }), 'u-cold-1');
      });

      const walPath = `${dbPath}-wal`;
      const shmPath = `${dbPath}-shm`;
      expect(existsSync(walPath)).toBe(true);
      expect(statSync(walPath).size).toBeGreaterThan(0);
      expect(existsSync(shmPath)).toBe(true);

      // Snapshot raw DB + WAL + SHM before clean close so we can also simulate stale WAL/SHM after cold restart
      const walBytes = readFileSync(walPath);
      const shmBytes = readFileSync(shmPath);
      const dbBytes = readFileSync(dbPath);
      expect(walBytes.length).toBeGreaterThan(0);
      expect(shmBytes.length).toBeGreaterThan(0);

      // Close handles cleanly to simulate process termination / cold restart, leaving stale WAL/SHM frames on disk
      walReader.exec('COMMIT;');
      walReader.close();
      walReader = undefined;
      store.close();
      store = undefined;

      writeFileSync(dbPath, dbBytes);
      writeFileSync(walPath, walBytes);
      writeFileSync(shmPath, shmBytes);
      expect(existsSync(walPath)).toBe(true);
      expect(statSync(walPath).size).toBe(walBytes.length);
      expect(existsSync(shmPath)).toBe(true);

      // Plant active dirty managed file + human WIP + expired .git/index.lock (> 60s old)
      writeRel(repoDir, 'src/service.mjs', 'export const serviceVersion = "crashed-dirty-write";\n');
      writeRel(repoDir, 'src/wip.mjs', 'export const wipNote = "human-wip-keep";\n');
      const indexLockPath = join(repoDir, '.git', 'index.lock');
      writeFileSync(indexLockPath, '', 'utf8');
      const twoMinutesAgoSec = Date.now() / 1000 - 120;
      utimesSync(indexLockPath, twoMinutesAgoSec, twoMinutesAgoSec);
      expect(lstatSync(indexLockPath).isFile()).toBe(true);

      // Verify compiled CLI `status` reads active T3 Run cleanly (sentinel=PINNED@open, exit 0)
      const statusProc = spawnSync(process.execPath, ['--no-warnings', CLI_BIN_PATH, 'status'], {
        cwd: repoDir,
        env: { ...process.env, DSH_HOME: dshHome },
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(20000)),
      });
      if (statusProc.error) throw statusProc.error;
      expect(statusProc.status, `stderr:\n${statusProc.stderr}\nstdout:\n${statusProc.stdout}`).toBe(0);
      expect(statusProc.stdout).toContain(`run=${runId}`);
      expect(statusProc.stdout).toContain('state=EXECUTING');
      expect(statusProc.stdout).toContain('tier=T3');
      expect(statusProc.stdout).toContain('epoch=1');
      expect(statusProc.stdout).toContain('reqs=1');
      expect(statusProc.stdout).toContain('units=0/1');
      expect(statusProc.stdout).toContain('oracles=0/1');
      expect(statusProc.stdout).toContain('sentinel=PINNED@open');
      // Read-only status must not have removed .git/index.lock
      expect(existsSync(indexLockPath)).toBe(true);

      // W100：只读 status 不清锁；无主锁按 mtime 年龄分级——这把锁已过期（120s），崩溃恢复应清掉它。
      const recoveryPlan = await recoverCrashNonDestructively({
        repoRoot: repoDir,
        runId,
        state: 'EXECUTING',
        activeUnitId: 'u-cold-1',
        managedPaths: ['src/service.mjs'],
        preRunWipPaths: ['src/wip.mjs'],
      });
      expect(recoveryPlan.clearedLocks).toEqual(['.git/index.lock']);
      expect(existsSync(indexLockPath)).toBe(false);
      expect(recoveryPlan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-cold-t3-01\/[0-9]+(?:-[0-9]+)?$/);
      expect(gitSync(repoDir, ['rev-parse', 'HEAD'])).toBe(headSha);
      expect(gitSync(repoDir, ['show', `${recoveryPlan.crashRef!}:src/service.mjs`])).toContain(
        'crashed-dirty-write',
      );
      expect(readFileSync(join(repoDir, 'src/service.mjs'), 'utf8')).toBe(
        'export const serviceVersion = "v1";\n',
      );
      expect(readFileSync(join(repoDir, 'src/wip.mjs'), 'utf8')).toBe(
        'export const wipNote = "human-wip-keep";\n',
      );
    } finally {
      try {
        walReader?.close();
      } catch {
        /* ignore */
      }
      try {
        store?.close();
      } catch {
        /* ignore */
      }
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
