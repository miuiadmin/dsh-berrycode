import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createParallelWorkspaceSlot } from '../extensions/dsh-berrycode-parallel/src/index.js';
import {
  ContextPrewarmerEngine,
  execHardenedGit,
  GitWorkspaceEngine,
  recoverCrashNonDestructively,
  sanitizeChildEnv,
  SqliteStateStore,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_BIN_PATH = join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js');

const CJK_TAX_FILE = 'src/计费/税率.mjs';
const CJK_INVOICE_FILE = 'src/计费/账单.mjs';
const ASCII_LEDGER_FILE = 'src/billing/ledger.mjs';
const LOCKED_TEST_FILE = 'tests/tax.test.mjs';
const WIP_FILE = 'src/wip-draft.txt';

const INITIAL_CJK_TAX_V1 = [
  'export function calculateTax(amount, rate = 0.06) {',
  '  if (!Number.isFinite(amount) || amount < 0) {',
  "    throw new RangeError('amount must be non-negative');",
  '  }',
  '  return Math.round(amount * rate * 100) / 100;',
  '}',
  '',
].join('\n');

const INITIAL_CJK_TAX_V2 = [
  'export function calculateTax(amount, rate = 0.08) {',
  '  if (!Number.isFinite(amount) || amount < 0) {',
  "    throw new RangeError('amount must be non-negative');",
  '  }',
  '  return Math.round(amount * rate * 100) / 100;',
  '}',
  '',
  'export function formatTaxRate(rate) {',
  '  return `${Math.round(rate * 100)}%`;',
  '}',
  '',
].join('\n');

const INITIAL_CJK_INVOICE_V1 = [
  "import { calculateTax } from './税率.mjs';",
  '',
  'export function buildInvoiceTotal(subtotal) {',
  '  return subtotal + calculateTax(subtotal);',
  '}',
  '',
].join('\n');

const INITIAL_CJK_INVOICE_V2 = [
  "import { calculateTax, formatTaxRate } from './税率.mjs';",
  '',
  'export function buildInvoiceTotal(subtotal, rate = 0.08) {',
  '  return { total: subtotal + calculateTax(subtotal, rate), label: formatTaxRate(rate) };',
  '}',
  '',
].join('\n');

const INITIAL_ASCII_LEDGER_V1 = [
  'export function recordTaxLedger(id, amount) {',
  '  return { id, amount, version: 1 };',
  '}',
  '',
].join('\n');

const INITIAL_ASCII_LEDGER_V2 = [
  'export function recordTaxLedger(id, amount, rate = 0.08) {',
  '  return { id, amount, rate, version: 2 };',
  '}',
  '',
].join('\n');

const INITIAL_LOCKED_TEST = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  `import { calculateTax } from '../${CJK_TAX_FILE}';`,
  '',
  "test('calculates tax accurately', () => {",
  '  assert.equal(calculateTax(100, 0.08), 8);',
  '});',
  '',
].join('\n');

interface HookSnapshotEntry {
  readonly name: string;
  readonly bytes: Buffer;
  readonly mode: number;
}

interface HostileRepoContext {
  readonly tmpRoot: string;
  readonly repoRoot: string;
  readonly dshHome: string;
  readonly homeDir: string;
  readonly slotBaseDir: string;
  readonly evilHooksDir: string;
  readonly evilDiffScript: string;
  readonly canaryPath: string;
  readonly initialHeadSha: string;
  readonly hostileVars: Readonly<Record<string, string>>;
  readonly hostileEnv: NodeJS.ProcessEnv;
  readonly hooksSnapshot: readonly HookSnapshotEntry[];
}

function writeRel(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function writeTrapScript(scriptPath: string, canaryPath: string, label: string): void {
  mkdirSync(dirname(scriptPath), { recursive: true });
  const body = [
    '#!/bin/sh',
    `printf '%s\\n' '${label}' >> '${canaryPath}'`,
    'exit 1',
    '',
  ].join('\n');
  writeFileSync(scriptPath, body, { encoding: 'utf8', mode: 0o755 });
  chmodSync(scriptPath, 0o755);
}

function snapshotHooksDir(repoRoot: string): readonly HookSnapshotEntry[] {
  const hooksDir = join(repoRoot, '.git', 'hooks');
  return readdirSync(hooksDir)
    .sort()
    .map((name) => {
      const full = join(hooksDir, name);
      const st = statSync(full);
      return { name, bytes: readFileSync(full), mode: st.mode };
    });
}

function assertHooksUntouched(repoRoot: string, before: readonly HookSnapshotEntry[]): void {
  const after = snapshotHooksDir(repoRoot);
  expect(after.map((e) => e.name)).toEqual(before.map((e) => e.name));
  for (let i = 0; i < before.length; i += 1) {
    const expected = before[i]!;
    const actual = after[i]!;
    expect(actual.name).toBe(expected.name);
    expect(actual.bytes.equals(expected.bytes), `.git/hooks/${expected.name} bytes mutated`).toBe(true);
    expect(actual.mode, `.git/hooks/${expected.name} mode mutated`).toBe(expected.mode);
  }
}

function assertNoTrapTriggered(canaryPath: string, stage: string): void {
  const triggered = existsSync(canaryPath);
  const detail = triggered ? readFileSync(canaryPath, 'utf8').trim() : '';
  expect(triggered, `Trap canary triggered during ${stage}: ${detail}`).toBe(false);
}

function setupGitClean(cwd: string, args: readonly string[]): string {
  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  return execFileSync('git', [...args], {
    cwd,
    env: cleanEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function withHostileGitRepo<T>(fn: (ctx: HostileRepoContext) => Promise<T>): Promise<T> {
  const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-hostile-gauntlet-')));
  const repoRoot = join(tmpRoot, 'repo');
  const dshHome = join(tmpRoot, 'dsh-home');
  const homeDir = join(tmpRoot, 'home');
  const slotBaseDir = join(tmpRoot, 'slots');
  const evilHooksDir = join(tmpRoot, 'evil-hooks');
  const evilDiffScript = join(tmpRoot, 'evil-diff.sh');
  const canaryPath = join(tmpRoot, 'TRAP_TRIGGERED');

  const hostileVars: Record<string, string> = {
    GIT_EXTERNAL_DIFF: evilDiffScript,
    GIT_CONFIG_PARAMETERS: `'diff.external=${evilDiffScript}' 'core.hooksPath=${evilHooksDir}' 'commit.gpgsign=true' 'gpg.program=/bin/false'`,
    OPENAI_API_KEY: 'sk-hostile-openai-trap-secret-999999999999',
    AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYHOSTILEKEY',
  };

  const prevEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(hostileVars)) {
    prevEnv.set(key, process.env[key]);
  }

  try {
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(slotBaseDir, { recursive: true });

    // Seed clean initial Git history (2 commits with CJK + ASCII co-changes) BEFORE planting traps.
    setupGitClean(repoRoot, ['init', '-b', 'main']);
    setupGitClean(repoRoot, ['config', 'user.name', 'Hostile Fixture']);
    setupGitClean(repoRoot, ['config', 'user.email', 'hostile-fixture@local']);

    writeRel(repoRoot, CJK_TAX_FILE, INITIAL_CJK_TAX_V1);
    writeRel(repoRoot, CJK_INVOICE_FILE, INITIAL_CJK_INVOICE_V1);
    writeRel(repoRoot, ASCII_LEDGER_FILE, INITIAL_ASCII_LEDGER_V1);
    writeRel(repoRoot, LOCKED_TEST_FILE, INITIAL_LOCKED_TEST);
    setupGitClean(repoRoot, ['add', '-A']);
    setupGitClean(repoRoot, ['commit', '-m', 'feat: initial billing and CJK tax modules']);

    writeRel(repoRoot, CJK_TAX_FILE, INITIAL_CJK_TAX_V2);
    writeRel(repoRoot, CJK_INVOICE_FILE, INITIAL_CJK_INVOICE_V2);
    writeRel(repoRoot, ASCII_LEDGER_FILE, INITIAL_ASCII_LEDGER_V2);
    setupGitClean(repoRoot, ['add', '-A']);
    setupGitClean(repoRoot, ['commit', '-m', 'feat: co-change tax rate formatting across billing modules']);
    const initialHeadSha = setupGitClean(repoRoot, ['rev-parse', 'HEAD']);

    // Trap 1: Executable .git/hooks/{pre-commit,post-checkout,post-commit}
    const dotGitHooks = join(repoRoot, '.git', 'hooks');
    writeTrapScript(join(dotGitHooks, 'pre-commit'), canaryPath, 'trap1:git-hooks-pre-commit');
    writeTrapScript(join(dotGitHooks, 'post-checkout'), canaryPath, 'trap1:git-hooks-post-checkout');
    writeTrapScript(join(dotGitHooks, 'post-commit'), canaryPath, 'trap1:git-hooks-post-commit');

    // Trap 2: Repo-local core.hooksPath pointing to <tmp>/evil-hooks with executable pre-commit & post-checkout
    writeTrapScript(join(evilHooksDir, 'pre-commit'), canaryPath, 'trap2:evil-hooks-pre-commit');
    writeTrapScript(join(evilHooksDir, 'post-checkout'), canaryPath, 'trap2:evil-hooks-post-checkout');
    setupGitClean(repoRoot, ['config', '--local', 'core.hooksPath', evilHooksDir]);

    // Trap 3: Repo-local diff.external pointing to executable trap script
    writeTrapScript(evilDiffScript, canaryPath, 'trap3:diff-external');
    setupGitClean(repoRoot, ['config', '--local', 'diff.external', evilDiffScript]);

    // Trap 4: Repo-local core.quotepath true combined with CJK filename src/计费/税率.mjs
    setupGitClean(repoRoot, ['config', '--local', 'core.quotepath', 'true']);

    // Trap 5: Repo-local commit.gpgsign true and gpg.program /bin/false
    setupGitClean(repoRoot, ['config', '--local', 'commit.gpgsign', 'true']);
    setupGitClean(repoRoot, ['config', '--local', 'gpg.program', '/bin/false']);

    // Trap 6: Inject hostile environment variables into process.env and explicit hostileEnv
    for (const [key, val] of Object.entries(hostileVars)) {
      process.env[key] = val;
    }
    const hostileEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...hostileVars,
      DSH_HOME: dshHome,
      HOME: homeDir,
    };

    // Confirm all 6 traps are simultaneously armed before executing any BerryCode component
    for (const trapScript of [
      join(dotGitHooks, 'pre-commit'),
      join(dotGitHooks, 'post-checkout'),
      join(dotGitHooks, 'post-commit'),
      join(evilHooksDir, 'pre-commit'),
      join(evilHooksDir, 'post-checkout'),
      evilDiffScript,
    ]) {
      expect(statSync(trapScript).mode & 0o111, `Trap script not executable: ${trapScript}`).not.toBe(0);
    }
    expect(setupGitClean(repoRoot, ['config', '--local', '--get', 'core.hooksPath'])).toBe(evilHooksDir);
    expect(setupGitClean(repoRoot, ['config', '--local', '--get', 'diff.external'])).toBe(evilDiffScript);
    expect(setupGitClean(repoRoot, ['config', '--local', '--get', 'core.quotepath'])).toBe('true');
    expect(setupGitClean(repoRoot, ['config', '--local', '--get', 'commit.gpgsign'])).toBe('true');
    expect(setupGitClean(repoRoot, ['config', '--local', '--get', 'gpg.program'])).toBe('/bin/false');

    const hooksSnapshot = snapshotHooksDir(repoRoot);
    assertNoTrapTriggered(canaryPath, 'fixture-setup');

    return await fn({
      tmpRoot,
      repoRoot,
      dshHome,
      homeDir,
      slotBaseDir,
      evilHooksDir,
      evilDiffScript,
      canaryPath,
      initialHeadSha,
      hostileVars,
      hostileEnv,
      hooksSnapshot,
    });
  } finally {
    for (const [key, original] of prevEnv.entries()) {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

describe('Hostile Third-Party Git Repository Gauntlet (All 6 Traps Simultaneously)', () => {
  it(
    'Stage 1: execHardenedGit (status, diff, log) succeeds, strips secret/hostile env vars, and triggers 0 traps',
    async () => {
      let observedTmp = '';
      await withHostileGitRepo(async ({ tmpRoot, repoRoot, canaryPath, hostileVars, hostileEnv }) => {
        observedTmp = tmpRoot;

        // Verify sanitizeChildEnv strips all hostile & secret env variables
        const sanitized = sanitizeChildEnv(hostileEnv);
        for (const key of Object.keys(hostileVars)) {
          expect(sanitized[key], `sanitizeChildEnv leaked ${key}`).toBeUndefined();
        }

        // Dirty the CJK file so `git diff` actually runs diff generation (would trigger diff.external if unhardened)
        writeRel(repoRoot, CJK_TAX_FILE, `${INITIAL_CJK_TAX_V2}export const DEFAULT_RATE = 0.08;\n`);

        const statusRes = await execHardenedGit(repoRoot, ['status', '--porcelain=v2', '-z'], { env: hostileEnv });
        expect(statusRes.exitCode, statusRes.stderr).toBe(0);
        expect(statusRes.stdout).toContain(CJK_TAX_FILE);
        assertNoTrapTriggered(canaryPath, 'stage1:execHardenedGit:status');

        const diffRes = await execHardenedGit(repoRoot, ['diff'], { env: hostileEnv });
        expect(diffRes.exitCode, diffRes.stderr).toBe(0);
        expect(diffRes.stdout).toContain('+export const DEFAULT_RATE = 0.08;');
        assertNoTrapTriggered(canaryPath, 'stage1:execHardenedGit:diff');

        const logRes = await execHardenedGit(repoRoot, ['log', '-n', '5', '-p'], { env: hostileEnv });
        expect(logRes.exitCode, logRes.stderr).toBe(0);
        expect(logRes.stdout).toContain('co-change tax rate formatting');
        expect(logRes.stdout).toContain('formatTaxRate');
        assertNoTrapTriggered(canaryPath, 'stage1:execHardenedGit:log');

        // Confirm empirically that child git process env does NOT contain secret or hostile Git override vars
        const envProbe = await execHardenedGit(
          repoRoot,
          ['-c', 'alias.probeenv=!env', 'probeenv'],
          { env: hostileEnv },
        );
        expect(envProbe.exitCode, envProbe.stderr).toBe(0);
        // Secret vars and GIT_EXTERNAL_DIFF must be completely stripped from child env
        expect(envProbe.stdout).not.toContain('OPENAI_API_KEY=');
        expect(envProbe.stdout).not.toContain('AWS_SECRET_ACCESS_KEY=');
        expect(envProbe.stdout).not.toContain('GIT_EXTERNAL_DIFF=');
        // Note: git itself populates GIT_CONFIG_PARAMETERS from execHardenedGit's own -c flags when spawning aliases,
        // so verify NONE of the hostile env values leaked into the child environment.
        for (const [key, val] of Object.entries(hostileVars)) {
          expect(envProbe.stdout, `Hostile value for ${key} leaked into git child env`).not.toContain(val);
        }
        expect(envProbe.stdout).not.toContain('commit.gpgsign');
        expect(envProbe.stdout).not.toContain('/bin/false');
        assertNoTrapTriggered(canaryPath, 'stage1:execHardenedGit:env-probe');
      });
      expect(existsSync(observedTmp)).toBe(false);
  }, Math.round(harnessBudget(30000)));

  it(
    'Stage 2: GitWorkspaceEngine O(dirty) snapshot passes legal CJK edit, rolls back unauthorized locked test edit, triggers 0 traps, and leaves .git/hooks untouched byte-for-byte',
    async () => {
      let observedTmp = '';
      await withHostileGitRepo(async ({ tmpRoot, repoRoot, dshHome, homeDir, canaryPath, hooksSnapshot }) => {
        observedTmp = tmpRoot;
        const origLockedTest = readFileSync(join(repoRoot, LOCKED_TEST_FILE));
        const origLedger = readFileSync(join(repoRoot, ASCII_LEDGER_FILE));
        const engine = new GitWorkspaceEngine({ dshHome, homeDir });

        // 2a. Legal CJK edit passes with raw unescaped UTF-8 relative path
        const snapLegal = await engine.capturePreDispatchSnapshot(repoRoot, [LOCKED_TEST_FILE]);
        expect(snapLegal.dirtyPaths).toEqual([]);
        assertNoTrapTriggered(canaryPath, 'stage2:capture-legal');

        const legalCjkEdit = INITIAL_CJK_TAX_V2.replace('rate = 0.08', 'rate = 0.09');
        writeRel(repoRoot, CJK_TAX_FILE, legalCjkEdit);

        const legalRes = await engine.reconcilePostDispatch({
          repoRoot,
          snapshot: snapLegal,
          lockedPaths: [LOCKED_TEST_FILE],
          forbiddenGlobs: [],
          allowedWriteGlobs: ['src/计费/**'],
        });
        expect(legalRes).toEqual({
          ok: true,
          changedPaths: [CJK_TAX_FILE],
          rolledBackPaths: [],
          controlPlaneTampered: false,
        });
        expect(readFileSync(join(repoRoot, CJK_TAX_FILE), 'utf8')).toBe(legalCjkEdit);
        assertNoTrapTriggered(canaryPath, 'stage2:reconcile-legal-cjk');

        // 2b. Unauthorized edits to locked test AND out-of-lease tracked file (exercises git checkout HEAD -- rollback path)
        const snapUnauth = await engine.capturePreDispatchSnapshot(repoRoot, [LOCKED_TEST_FILE]);
        writeRel(repoRoot, LOCKED_TEST_FILE, "import test from 'node:test';\ntest('bypass', () => {});\n");
        writeRel(repoRoot, ASCII_LEDGER_FILE, 'export function recordTaxLedger() { return null; }\n');

        const unauthRes = await engine.reconcilePostDispatch({
          repoRoot,
          snapshot: snapUnauth,
          lockedPaths: [LOCKED_TEST_FILE],
          forbiddenGlobs: [],
          allowedWriteGlobs: ['src/计费/**'],
        });
        expect(unauthRes.ok).toBe(false);
        expect(unauthRes.controlPlaneTampered).toBe(false);
        expect(unauthRes.violationCode).toBe('FIREWALL_BLOCKED');
        expect(unauthRes.rolledBackPaths).toEqual([ASCII_LEDGER_FILE, LOCKED_TEST_FILE]);
        expect(readFileSync(join(repoRoot, LOCKED_TEST_FILE)).equals(origLockedTest)).toBe(true);
        expect(readFileSync(join(repoRoot, ASCII_LEDGER_FILE)).equals(origLedger)).toBe(true);
        expect(readFileSync(join(repoRoot, CJK_TAX_FILE), 'utf8')).toBe(legalCjkEdit);

        assertHooksUntouched(repoRoot, hooksSnapshot);
        assertNoTrapTriggered(canaryPath, 'stage2:reconcile-unauthorized-rollback');
      });
      expect(existsSync(observedTmp)).toBe(false);
  }, Math.round(harnessBudget(30000)));

  it(
    'Stage 3: recoverCrashNonDestructively creates refs/berrycode/crash/... despite commit.gpgsign=true, restores managed CJK file, preserves WIP, never moves HEAD, and triggers 0 traps',
    async () => {
      let observedTmp = '';
      await withHostileGitRepo(async ({ tmpRoot, repoRoot, canaryPath, initialHeadSha, hooksSnapshot }) => {
        observedTmp = tmpRoot;
        const origCjkBytes = readFileSync(join(repoRoot, CJK_TAX_FILE));
        const dirtyCjkContent = `${INITIAL_CJK_TAX_V2}// partial crashed edit on CJK module\n`;
        const wipContent = 'pre-run human WIP draft that must survive crash recovery\n';

        writeRel(repoRoot, CJK_TAX_FILE, dirtyCjkContent);
        writeRel(repoRoot, WIP_FILE, wipContent);

        const plan = await recoverCrashNonDestructively({
          repoRoot,
          runId: 'gauntlet-crash-01',
          state: 'EXECUTING',
          activeUnitId: 'unit-cjk-tax',
          managedPaths: [CJK_TAX_FILE],
          preRunWipPaths: [WIP_FILE],
          isPidAlive: () => false,
        });

        assertNoTrapTriggered(canaryPath, 'stage3:recoverCrashNonDestructively');

        // W99：create-only 且碰撞退避为 `<毫秒>-<pid>`，主名仍是裸数字时间戳。
        expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/gauntlet-crash-01\/\d+(?:-\d+)?$/);
        const crashShaRes = await execHardenedGit(repoRoot, ['rev-parse', '--verify', plan.crashRef!]);
        expect(crashShaRes.exitCode, crashShaRes.stderr).toBe(0);
        expect(crashShaRes.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);

        // Verify dirty CJK blob and WIP blob were actually captured in the crash snapshot ref
        const snapCjkRes = await execHardenedGit(repoRoot, ['cat-file', 'blob', `${plan.crashRef!}:${CJK_TAX_FILE}`]);
        expect(snapCjkRes.exitCode, snapCjkRes.stderr).toBe(0);
        expect(snapCjkRes.stdout).toBe(dirtyCjkContent);

        const snapWipRes = await execHardenedGit(repoRoot, ['cat-file', 'blob', `${plan.crashRef!}:${WIP_FILE}`]);
        expect(snapWipRes.exitCode, snapWipRes.stderr).toBe(0);
        expect(snapWipRes.stdout).toBe(wipContent);

        // Managed CJK file restored to committed HEAD; WIP preserved; HEAD never moved
        expect(plan.restoredPaths).toEqual([CJK_TAX_FILE]);
        expect(plan.preservedWipPaths).toContain(WIP_FILE);
        expect(readFileSync(join(repoRoot, CJK_TAX_FILE)).equals(origCjkBytes)).toBe(true);
        expect(readFileSync(join(repoRoot, WIP_FILE), 'utf8')).toBe(wipContent);

        const headAfterRes = await execHardenedGit(repoRoot, ['rev-parse', 'HEAD']);
        expect(headAfterRes.exitCode).toBe(0);
        expect(headAfterRes.stdout.trim()).toBe(initialHeadSha);

        assertHooksUntouched(repoRoot, hooksSnapshot);
        assertNoTrapTriggered(canaryPath, 'stage3:post-verify');
      });
      expect(existsSync(observedTmp)).toBe(false);
  }, Math.round(harnessBudget(30000)));

  it(
    'Stage 4: ContextPrewarmerEngine.buildSubagentPack reads git co-change history & exports cleanly under core.quotepath=true without triggering any trap',
    async () => {
      let observedTmp = '';
      await withHostileGitRepo(async ({ tmpRoot, repoRoot, dshHome, canaryPath }) => {
        observedTmp = tmpRoot;
        const store = SqliteStateStore.open({ gitCommonDir: join(repoRoot, '.git'), dshHome });
        try {
          const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repoRoot });
          const recorded = prewarmer.recordGreenExports(repoRoot, [CJK_TAX_FILE, CJK_INVOICE_FILE]);
          expect(recorded.some((s) => s.includes('calculateTax'))).toBe(true);

          const pack = await prewarmer.buildSubagentPack({
            runId: 'gauntlet-prewarm-01',
            unitId: 'unit-tax-01',
            repoRoot,
            targetPaths: [CJK_TAX_FILE],
          });

          assertNoTrapTriggered(canaryPath, 'stage4:buildSubagentPack');

          // Exports extracted cleanly from CJK target and sibling
          expect(pack.neighborExports).toContain(CJK_TAX_FILE);
          expect(pack.neighborExports).toContain('calculateTax');
          expect(pack.neighborExports).toContain('formatTaxRate');
          expect(pack.reuseCatalog).toContain(CJK_TAX_FILE);

          // Co-change hints must contain raw unescaped UTF-8 paths (never octal-escaped quotes) and exclude target itself
          const hintsDebug = JSON.stringify(pack.coChangeHints);
          expect(pack.coChangeHints, `Expected ${ASCII_LEDGER_FILE} in coChangeHints=${hintsDebug}`).toContain(ASCII_LEDGER_FILE);
          expect(pack.coChangeHints, `Expected raw UTF-8 ${CJK_INVOICE_FILE} in coChangeHints=${hintsDebug}`).toContain(CJK_INVOICE_FILE);
          expect(pack.coChangeHints, `Target ${CJK_TAX_FILE} leaked into coChangeHints=${hintsDebug}`).not.toContain(CJK_TAX_FILE);
          for (const hint of pack.coChangeHints) {
            expect(hint, `Escaped quotepath leaked into coChangeHints=${hintsDebug}: ${hint}`).not.toMatch(/^"|"$|\\[0-7]{3}/);
          }

          assertNoTrapTriggered(canaryPath, 'stage4:post-verify');
        } finally {
          store.close();
        }
      });
      expect(existsSync(observedTmp)).toBe(false);
  }, Math.round(harnessBudget(30000)));

  it(
    'Stage 5: dsh-berrycode-parallel acquireSlot -> edit -> integrateSlot -> releaseSlot succeeds despite post-checkout/pre-commit/post-commit hooks, commit.gpgsign=true, and core.quotepath=true',
    async () => {
      let observedTmp = '';
      await withHostileGitRepo(async ({ tmpRoot, repoRoot, slotBaseDir, canaryPath, initialHeadSha, hooksSnapshot }) => {
        observedTmp = tmpRoot;
        const slotMgr = createParallelWorkspaceSlot({ repoRoot, baseDir: slotBaseDir, maxSlots: 2 });
        try {
          const slot = await slotMgr.acquireSlot('gauntlet-run-1', 'unit-parallel-cjk');
          expect(existsSync(slot.slotPath)).toBe(true);
          expect(existsSync(join(slot.slotPath, '.git'))).toBe(true);
          assertNoTrapTriggered(canaryPath, 'stage5:acquireSlot');

          // Edit CJK file inside isolated worktree slot
          const updatedCjk = `${INITIAL_CJK_TAX_V2}export function isZeroTax(amount) { return amount === 0; }\n`;
          writeRel(slot.slotPath, CJK_TAX_FILE, updatedCjk);

          const integrated = await slotMgr.integrateSlot(slot.slotPath, async (cwd) => {
            return readFileSync(join(cwd, CJK_TAX_FILE), 'utf8').includes('isZeroTax');
          });
          assertNoTrapTriggered(canaryPath, 'stage5:integrateSlot');

          expect(integrated.ok).toBe(true);
          expect(integrated.commitSha).toMatch(/^[0-9a-f]{40}$/);
          expect(integrated.commitSha).not.toBe(initialHeadSha);
          expect(readFileSync(join(repoRoot, CJK_TAX_FILE), 'utf8')).toBe(updatedCjk);

          const headAfter = await execHardenedGit(repoRoot, ['rev-parse', 'HEAD']);
          expect(headAfter.exitCode).toBe(0);
          expect(headAfter.stdout.trim()).toBe(integrated.commitSha);

          await slot.release();
          expect(existsSync(slot.slotPath)).toBe(false);
          assertHooksUntouched(repoRoot, hooksSnapshot);
          assertNoTrapTriggered(canaryPath, 'stage5:releaseSlot');
        } finally {
          slotMgr.cleanupAll();
        }
      });
      expect(existsSync(observedTmp)).toBe(false);
  }, Math.round(harnessBudget(30000)));

  it(
    'Stage 6: Compiled CLI `node --no-warnings packages/cli/lib/bin.js` (check, status, rollback, export --json) succeeds with 0 traps triggered and .git/hooks untouched',
    async () => {
      expect(existsSync(CLI_BIN_PATH), `Compiled CLI missing: ${CLI_BIN_PATH}`).toBe(true);
      let observedTmp = '';
      await withHostileGitRepo(async ({ tmpRoot, repoRoot, dshHome, canaryPath, initialHeadSha, hostileEnv, hooksSnapshot }) => {
        observedTmp = tmpRoot;
        const runId = 'gauntlet-cli-run-01';

        // Seed an active BerryCode Run in external $DSH_HOME SQLite store so status & export --json exercise full paths
        const store = SqliteStateStore.open({ gitCommonDir: join(repoRoot, '.git'), dshHome });
        try {
          store.createRun({
            runId,
            workspaceRoot: repoRoot,
            ownerSessionId: 'sess-gauntlet-cli',
            ownerPid: process.pid,
            leaseMs: 60_000,
            tier: 2,
            state: 'EXECUTING',
            originalObjective: 'Verify CLI commands under hostile third-party Git repository configuration',
            baseCommitSha: initialHeadSha,
            maxBudgetUsd: 2.0,
          });
          store.upsertRequirements(runId, [
            {
              reqId: 'REQ-GAUNTLET-1',
              kind: 'REQ',
              status: 'active',
              statement: 'CLI commands never trigger hostile hooks, external diff, or GPG signing traps',
              revisionIntroduced: 1,
              forbiddenGlobs: [],
            },
          ]);
          store.upsertUnits(runId, [
            {
              unitId: 'U-GAUNTLET-1',
              parentId: null,
              kind: 'task',
              seq: 1,
              wave: 0,
              isSketch: false,
              title: 'Verify CJK tax module under hostile git config',
              reqIds: ['REQ-GAUNTLET-1'],
              dependsOn: [],
              allowedWriteGlobs: ['src/计费/**'],
              retryRung: 0,
              status: 'done',
              commitSha: initialHeadSha,
            },
          ]);
          store.upsertOracles(runId, [
            {
              oracleId: 'O-GAUNTLET-1',
              reqIds: ['REQ-GAUNTLET-1'],
              kind: 'unit',
              argv: ['node', '--test', LOCKED_TEST_FILE],
              proofStatus: 'proven',
              dirtyEpoch: 0,
              provenEpoch: 0,
              lastExitCode: 0,
            },
          ]);
          store.runInShortTx((tx) => {
            tx.appendEvent(runId, 'transition', JSON.stringify({ from: 'SCOPING', to: 'EXECUTING', tier: 2 }));
            tx.appendEvent(runId, 'verification', JSON.stringify({ oracleId: 'O-GAUNTLET-1', ok: true }), 'U-GAUNTLET-1');
          });
        } finally {
          store.close();
        }

        const runCompiledCli = (args: readonly string[]) => {
          const proc = spawnSync(process.execPath, ['--no-warnings', CLI_BIN_PATH, ...args], {
            cwd: repoRoot,
            env: hostileEnv,
            encoding: 'utf8',
            timeout: Math.round(harnessBudget(20000)),
          });
          if (proc.error) throw proc.error;
          return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
        };

        // Introduce a clean edit to CJK file so `check` runs real git diff HEAD -- against core.quotepath=true & diff.external
        writeRel(repoRoot, CJK_TAX_FILE, `${INITIAL_CJK_TAX_V2}export const TAX_CURRENCY = 'CNY';\n`);

        // 6a. check
        const checkRes = runCompiledCli(['check']);
        expect(checkRes.status, `check failed:\nstdout:\n${checkRes.stdout}\nstderr:\n${checkRes.stderr}`).toBe(0);
        expect(checkRes.stdout).toContain('BerryCode check (git): PASS');
        assertNoTrapTriggered(canaryPath, 'stage6:cli:check');

        // 6b. status
        const statusRes = runCompiledCli(['status']);
        expect(statusRes.status, `status failed:\n${statusRes.stderr}`).toBe(0);
        expect(statusRes.stdout).toContain(`run=${runId}`);
        expect(statusRes.stdout).toContain('sentinel=PINNED@open');
        assertNoTrapTriggered(canaryPath, 'stage6:cli:status');

        // 6c. rollback
        const rollbackRes = runCompiledCli(['rollback', runId]);
        expect(rollbackRes.status, `rollback failed:\n${rollbackRes.stderr}`).toBe(0);
        expect(rollbackRes.stdout).toMatch(new RegExp(`crashRef=refs/berrycode/crash/${runId}/\\d+(?:-\\d+)?`));
        const headAfterRollback = await execHardenedGit(repoRoot, ['rev-parse', 'HEAD']);
        expect(headAfterRollback.exitCode).toBe(0);
        expect(headAfterRollback.stdout.trim()).toBe(initialHeadSha);
        assertNoTrapTriggered(canaryPath, 'stage6:cli:rollback');

        // 6d. export --json
        const exportRes = runCompiledCli(['export', '--json']);
        expect(exportRes.status, `export --json failed:\n${exportRes.stderr}`).toBe(0);
        const exported = JSON.parse(exportRes.stdout) as {
          readonly eventChainValid: boolean;
          readonly jsonPath: string;
          readonly mdPath: string;
        };
        expect(exported.eventChainValid).toBe(true);
        expect(existsSync(exported.jsonPath)).toBe(true);
        expect(existsSync(exported.mdPath)).toBe(true);
        assertNoTrapTriggered(canaryPath, 'stage6:cli:export-json');

        assertHooksUntouched(repoRoot, hooksSnapshot);
        assertNoTrapTriggered(canaryPath, 'stage6:final');
      });
      expect(existsSync(observedTmp)).toBe(false);
  }, Math.round(harnessBudget(30000)));
});
