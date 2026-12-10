import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { PUBLIC_STRIP_PATHS } from '../scripts/public-mirror.mjs';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, test } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
// The public mirror strips `.agents/` (see scripts/public-mirror.mjs) and deletes the private release helpers
// (scripts/release.mjs, scripts/publish-public.mjs — publish-public.mjs step 7), so the release-pipeline helpers
// can only be probed in the private tree. Everything else in this file is public-safe and keeps running in the
// mirror; the private-only cases (5/5c, 5b, 5d — and 5e, which imports publish-public.mjs) register as skipped
// `test.todo` there instead of failing `publish-public.mjs`'s own verification of the published tree.
const HAS_PRIVATE_TREE = existsSync(join(REPO_ROOT, '.agents'));
const itWithPrivateTree = HAS_PRIVATE_TREE ? it : test.todo;
const CI_WORKFLOW_PATH = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const RELEASE_WORKFLOW_PATH = join(REPO_ROOT, '.github', 'workflows', 'release.yml');
const PACK_RELEASE_SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'pack-release.mjs');
const HOST_PKG_PATH = join(REPO_ROOT, 'packages', 'dsh-host', 'package.json');
const CLI_PKG_PATH = join(REPO_ROOT, 'packages', 'cli', 'package.json');
const RELEASE_SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'release.mjs');
const PUBLISH_SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'publish-public.mjs');

/** INFO-block head of release.mjs (imports + helpers, no pipeline side effects); '' where the script is absent. */
interface ReleaseLogModule {
  readonly RELEASE_LOG_DIR: string;
  readonly writeFailureLog: (input: Record<string, unknown>) => string;
  readonly redactLogText: (text: unknown) => string;
  readonly rotateLogDir: (dir: string, options?: { max?: number; exclude?: string }) => { pruned: number; failed: number };
  readonly LOG_DIR_MAX_ENTRIES: number;
  readonly spawnLogged: (cmd: string, argv: string[], options?: { label?: string }) => { status: number | null; stdout: string; error: Error | null };
  readonly runStep: (cmd: string, argv: string[], options?: Record<string, unknown>) => string;
}

/**
 * Load scripts/release.mjs's INFO block (helpers only) as a real, importable module so the failure-log writer,
 * redactor and rotator can be driven in-process instead of guessed from source text. The probe script gets the
 * exact argv a real run has (`node scripts/release.mjs <version>`), because the INFO block parses the version from
 * process.argv; ROOT points at `root` (the harness temp repo, not the real checkout). BERRY_RELEASE_LOG_DIR and HOME
 * must already point into a temp root: LOG_DIR is fixed at module load, and the redactor reads homedir() per call.
 */
async function loadReleaseLogModule(root: string): Promise<ReleaseLogModule> {
  const src = readFileSync(RELEASE_SCRIPT_PATH, 'utf8');
  // The probe is the real file with the pipeline cut off: everything up to "1. 前置检查" is pure declarations plus
  // the INFO block's own doc comments (they describe code, they are not code), so the constants (ROOT, LOG_DIR,
  // CONTRACT_TEST) the helpers reference at call time all stay defined. Anchor the comment id, not the prose: the
  // doc comment quotes it too.
  const preludeStart = src.lastIndexOf('/**', src.indexOf(" * 一键发版（仅私密仓使用"));
  const pipeline = src.indexOf('\n// 1. 前置检查\nstep(`preparing ${tag}`);\n');
  expect(preludeStart, 'release.mjs must keep its version-pinned header inside the INFO block').toBeGreaterThan(-1);
  expect(pipeline, 'release.mjs must keep the pipeline behind its INFO block').toBeGreaterThanOrEqual(0);
  const prelude = `${src.slice(0, pipeline)}\n`;
  mkdirSync(join(root, 'scripts'), { recursive: true });
  const modPath = join(root, 'scripts', 'release.mjs');
  writeFileSync(modPath, `${prelude}\nexport { writeFailureLog, redactLogText, rotateLogDir, LOG_DIR_MAX_ENTRIES, LOG_DIR as RELEASE_LOG_DIR, spawnLogged, run as runStep };\n`);
  process.argv.push('9.9.9');
  return (await import(/* @vite-ignore */ modPath)) as ReleaseLogModule;
}

/** One seed failure log in the harness log root (`stamp-<step>.log`), back-dated with an explicit mtime. */
function seedLog(logDir: string, step: string, mtimeMs: number): string {
  mkdirSync(logDir, { recursive: true });
  const file = join(logDir, `20260101-000000000Z-${step}.log`);
  writeFileSync(file, `seed ${step}\n`);
  utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  return file;
}

/** Sorted entry names of a directory (empty when it does not exist). */
function namesIn(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** A synthetic writeFailureLog() call, the same shape spawnLogged hands the writer after a red child. */
function writeSyntheticLog(mod: ReleaseLogModule, root: string, label: string, stdout: string, stderr = ''): string {
  return mod.writeFailureLog({
    cmd: 'node', argv: ['-e', 'selftest'], label, root, cwd: root, startedAt: new Date(), endedAt: new Date(),
    command: 'node -e selftest', code: 3, signal: null, stdout, stderr,
  });
}
function releaseProbeTemplate(): string {
  if (!existsSync(RELEASE_SCRIPT_PATH)) return '';
  const src = readFileSync(RELEASE_SCRIPT_PATH, 'utf8');
  const from = src.indexOf('import { execFileSync');
  const to = src.indexOf('// 1. 前置检查');
  return from >= 0 && to > from ? `${src.slice(from, to)}\n` : '';
}

interface ExtractedRunBlock {
  readonly line: number;
  readonly script: string;
}

interface ExtractedEnvBinding {
  readonly line: number;
  readonly key: string;
  readonly value: string;
}

interface PackReleaseFileEntry {
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface PackReleaseManifest {
  readonly version: string;
  readonly tag: string;
  readonly files: readonly PackReleaseFileEntry[];
  readonly checksumFile: string;
}

function leadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === ' ') count += 1;
  return count;
}

function extractRunBlocks(yamlText: string): ExtractedRunBlock[] {
  const lines = yamlText.split(/\r?\n/);
  const blocks: ExtractedRunBlock[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = /^(\s*)(-\s+)?run:\s*(.*)$/.exec(line);
    if (!match) continue;

    const baseIndent = match[1]!.length + (match[2]?.length ?? 0);
    const rest = match[3]!.trim();
    const startLine = i + 1;

    if (/^[|>][+-]?\d*(?:\s*#.*)?$/.test(rest)) {
      const bodyLines: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const nextLine = lines[j]!;
        if (nextLine.trim() === '') {
          bodyLines.push('');
          continue;
        }
        if (leadingSpaces(nextLine) <= baseIndent) {
          break;
        }
        bodyLines.push(nextLine);
      }
      blocks.push({ line: startLine, script: bodyLines.join('\n') });
      i = j - 1;
    } else {
      blocks.push({ line: startLine, script: rest });
    }
  }

  return blocks;
}

function extractEnvBindings(yamlText: string): ExtractedEnvBinding[] {
  const lines = yamlText.split(/\r?\n/);
  const bindings: ExtractedEnvBinding[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const envHeader = /^(\s*)(-\s+)?env:\s*(?:#.*)?$/.exec(line);
    if (!envHeader) continue;

    const envIndent = envHeader[1]!.length + (envHeader[2]?.length ?? 0);
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      const nextLine = lines[j]!;
      const trimmed = nextLine.trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      if (leadingSpaces(nextLine) <= envIndent) break;

      const kvMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/.exec(nextLine);
      if (kvMatch) {
        bindings.push({
          line: j + 1,
          key: kvMatch[1]!,
          value: kvMatch[2]!.trim(),
        });
      }
    }
    i = j - 1;
  }

  return bindings;
}

function extractPermissionScopes(yamlText: string): Array<{ readonly scope: string; readonly level: string }> {
  const lines = yamlText.split(/\r?\n/);
  const scopes: Array<{ readonly scope: string; readonly level: string }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const permHeader = /^(\s*)permissions:\s*(.*)$/.exec(line);
    if (!permHeader) continue;

    const inlineVal = permHeader[2]!.trim();
    if (inlineVal && !inlineVal.startsWith('#')) {
      scopes.push({ scope: '*', level: inlineVal });
      continue;
    }

    const permIndent = permHeader[1]!.length;
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      const nextLine = lines[j]!;
      const trimmed = nextLine.trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      if (leadingSpaces(nextLine) <= permIndent) break;

      const scopeMatch = /^\s*([a-z-]+)\s*:\s*(read|write|none)\s*(?:#.*)?$/.exec(nextLine);
      if (scopeMatch) {
        scopes.push({ scope: scopeMatch[1]!, level: scopeMatch[2]! });
      }
    }
    i = j - 1;
  }

  return scopes;
}

function sha256File(absPath: string): string {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

function collectFilesRecursive(dirPath: string): string[] {
  if (!existsSync(dirPath)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results.sort();
}

describe('release workflow security & checksum pack contract', () => {
  it('1. enforces CI & Release Workflow Security Contract across .github/workflows/ci.yml and release.yml', () => {
    const workflows = [
      { label: '.github/workflows/ci.yml', path: CI_WORKFLOW_PATH },
      { label: '.github/workflows/release.yml', path: RELEASE_WORKFLOW_PATH },
    ] as const;

    const unsafeRunExprPatterns: readonly { readonly name: string; readonly re: RegExp }[] = [
      { name: 'github.event.*', re: /\$\{\{[^}]*\bgithub\.event\b/ },
      { name: 'github.ref_name', re: /\$\{\{[^}]*\bgithub\.ref_name\b/ },
      { name: 'github.head_ref', re: /\$\{\{[^}]*\bgithub\.head_ref\b/ },
      { name: 'github.ref', re: /\$\{\{[^}]*\bgithub\.ref\b/ },
    ];

    for (const wf of workflows) {
      expect(existsSync(wf.path), `Missing workflow file: ${wf.label}`).toBe(true);
      const raw = readFileSync(wf.path, 'utf8');
      expect(raw.trim().length, `${wf.label} must not be empty`).toBeGreaterThan(0);

      // Explicit least-privilege permissions block
      expect(raw, `${wf.label} must declare explicit permissions:`).toMatch(/^\s*permissions:/m);
      const permScopes = extractPermissionScopes(raw);
      expect(permScopes.length, `${wf.label} permissions block must declare at least one explicit scope`).toBeGreaterThan(0);

      // Explicit positive integer timeout-minutes
      const timeoutMatches = [...raw.matchAll(/^\s+timeout-minutes:\s*(\d+)\s*(?:#.*)?$/gm)];
      expect(timeoutMatches.length, `${wf.label} must declare timeout-minutes:`).toBeGreaterThan(0);
      for (const m of timeoutMatches) {
        const minutes = Number(m[1]);
        expect(Number.isInteger(minutes) && minutes > 0 && minutes <= 60, `${wf.label} timeout-minutes must be in 1..60`).toBe(
          true,
        );
      }

      // Full git history checkout for diff/tag integrity
      expect(raw, `${wf.label} must set fetch-depth: 0`).toMatch(/^\s+fetch-depth:\s*0\s*(?:#.*)?$/m);

      // Pinned Node 22 toolchain
      expect(raw, `${wf.label} must pin node-version: '22'`).toMatch(/^\s+node-version:\s*'22'\s*(?:#.*)?$/m);

      // Frozen lockfile install in an actual run: step
      const runBlocks = extractRunBlocks(raw);
      expect(runBlocks.length, `${wf.label} must contain run: steps`).toBeGreaterThan(0);
      expect(
        runBlocks.some((b) => /\bpnpm\s+install\s+--frozen-lockfile\b/.test(b.script)),
        `${wf.label} must execute pnpm install --frozen-lockfile in a run: step`,
      ).toBe(true);

      // Defense-in-depth: forbid ANY ${{ ... }} direct interpolation in any run: script (always bind via env:)
      for (const block of runBlocks) {
        expect(
          block.script,
          `${wf.label} line ${block.line} must not directly interpolate \${{ ... }} inside run: (always bind via env:)`,
        ).not.toMatch(/\$\{\{/);
        for (const pattern of unsafeRunExprPatterns) {
          expect(
            block.script,
            `${wf.label} line ${block.line} must not interpolate \${{ ${pattern.name} }} directly in run:`,
          ).not.toMatch(pattern.re);
        }
      }
    }

    // Release-workflow specific hardening: env: binding for ref/tag values + pack-release + checksum verification
    const releaseRaw = readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');
    const releaseRunBlocks = extractRunBlocks(releaseRaw);
    const releaseEnvBindings = extractEnvBindings(releaseRaw);

    expect(releaseRaw, '.github/workflows/release.yml must trigger on v*.*.* tags').toMatch(
      /^\s*-\s*['"]?v\*\.\*\.\*['"]?\s*(?:#.*)?$/m,
    );

    expect(
      releaseEnvBindings.some((binding) => /\$\{\{[^}]*\bgithub\.ref_name\b/.test(binding.value)),
      '.github/workflows/release.yml must bind github.ref_name via env: instead of interpolating it inside run:',
    ).toBe(true);

    expect(
      releaseEnvBindings.some((binding) => /\$\{\{[^}]*\bgithub\.ref_type\b/.test(binding.value)),
      '.github/workflows/release.yml must bind github.ref_type via env: instead of interpolating it inside run:',
    ).toBe(true);

    expect(
      releaseRunBlocks.some((b) => /\bscripts\/pack-release\.mjs\b/.test(b.script)),
      '.github/workflows/release.yml must invoke scripts/pack-release.mjs',
    ).toBe(true);

    expect(
      releaseRunBlocks.some((b) => /\bsha256sum\s+-c\s+SHA256SUMS\.txt\b/.test(b.script)),
      '.github/workflows/release.yml must verify SHA256SUMS.txt via sha256sum -c',
    ).toBe(true);
  });

  // W112：补齐 Wave 111 审计指出的 9 个未覆盖点。此前「删掉 heavy-b 分片」或「把 4 forks 塞回 heavy」
  // 都能让门禁保持绿色——那正是 Wave 108 真实回归的形状。以下断言全部为结构性、可失败。
  it('4. enforces the three-job tier matrix: publish is gated on all shards, forks are fast-only, ablation rides the fast leg', () => {
    const ciRaw = readFileSync(CI_WORKFLOW_PATH, 'utf8');
    const releaseRaw = readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');

    // Release either reuses a green push for the exact SHA or calls this same CI workflow.
    // Check the actual job bodies: a condition in a comment or an unrelated job is not a gate.
    const jobBody = (yaml: string, id: string): string => {
      const jobs = yaml.split('\njobs:\n')[1] ?? '';
      const block = jobs.split(/^  (?=[\w-]+:$)/m).find((entry) => entry.startsWith(`${id}:\n`));
      expect(block, `missing job: ${id}`).toBeDefined();
      return block!.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');
    };
    const verify = jobBody(releaseRaw, 'verify');
    const fallback = jobBody(releaseRaw, 'fallback');
    const publish = jobBody(releaseRaw, 'release');
    // Reuse only the main-branch push CI run for this exact SHA (matched client-side: --commit can lag).
    expect(verify).toContain('--workflow ci.yml --event push --branch main');
    expect(verify).toContain('select(.headSha == \\"$GITHUB_SHA\\")');
    expect(verify).toContain('gh run watch "$id" --repo "$GITHUB_REPOSITORY" --exit-status');
    expect(fallback).toMatch(/^    needs: verify$/m);
    expect(fallback).toMatch(/^    if: needs\.verify\.outputs\.reused == 'false'$/m);
    expect(fallback).toMatch(/^    uses: \.\/\.github\/workflows\/ci\.yml$/m);
    expect(publish).toMatch(/^    needs: \[verify, fallback\]$/m);
    expect(publish).toContain(`if: >-
      !cancelled() && needs.verify.result == 'success' &&
      ((needs.verify.outputs.reused == 'true' && needs.fallback.result == 'skipped') ||
       (needs.verify.outputs.reused == 'false' && needs.fallback.result == 'success'))`);
    for (const workflow of [ciRaw, releaseRaw]) expect(workflow).not.toMatch(/^\s*continue-on-error:/m);
    expect(ciRaw).toMatch(/^  workflow_call:$/m);
    for (const tier of ['fast', 'heavy-a', 'heavy-b']) {
      const body = jobBody(ciRaw, tier);
      expect(body).not.toMatch(/^ +if:/m);
      expect(body).toMatch(new RegExp(`^          BERRY_TEST_TIER: ${tier}$`, 'm'));
      expect(body).toMatch(/^        run: pnpm run test$/m);
      if (tier === 'fast') {
        expect(body).toMatch(/^          BERRY_TEST_FORKS: '4'$/m);
        expect(body).toMatch(/^      - run: pnpm run test:ablation$/m);
      } else {
        expect(body).not.toContain('BERRY_TEST_FORKS:');
        expect(body).not.toContain('pnpm run test:ablation');
      }
    }

    // (v) PUBLICATION-BLINDNESS GUARD (W113): every `run:` block must be executable in the PUBLIC
    // mirror, where the publisher removes PUBLIC_STRIP_PATHS (.agents/, AGENTS.md, ...). The boundary is
    // imported from `scripts/public-mirror.mjs`, a PUBLISHED module, because `scripts/publish-public.mjs`
    // itself is stripped: reading the publisher here threw ENOENT on every public fast-tier run, i.e. the
    // guard was blind in exactly the tree it existed to protect. A step referencing a stripped path passes
    // locally and fails on the very first public CI run — which is exactly how the Wave-111
    // `check-docs --health` step broke run 46817561341.
    const stripPaths: readonly string[] = PUBLIC_STRIP_PATHS;
    expect(
      stripPaths.length,
      'the published mirror boundary must not be empty, or this guard becomes vacuous',
    ).toBeGreaterThan(0);
    // 非空哨兵：`.agents` 是私有工作区根。若它从边界里消失，整个 Curia 产物都会被发布出去，
    // 因此必须显式变红，而不是让守卫无声地缩小检查范围。
    expect(stripPaths, 'the mirror boundary must still strip the private workspace root (.agents)').toContain('.agents');
    for (const stripped of stripPaths) {
      expect(stripped, `mirror boundary entry '${stripped}' must be repo-relative`).not.toMatch(/^(?:\/|[A-Za-z]:\\|\.\.)/);
    }
    for (const [name, raw] of [['ci.yml', ciRaw], ['release.yml', releaseRaw]] as const) {
      for (const block of extractRunBlocks(raw)) {
        for (const stripped of stripPaths) {
          const escaped = stripped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          expect(
            new RegExp(`(?:^|[\\s\"'=/])${escaped}(?:[/\\s\"']|$)`).test(block.script),
            `${name} run: block references '${stripped}', which the public mirror strips; ` +
              'this step would fail on the first public CI run. Keep it local-only.',
          ).toBe(false);
        }
      }
    }

    // (vi) SINGLE-SOURCE-OF-TRUTH GUARD: the publisher must consume the published boundary instead of
    // keeping a private copy. A copy would let this test validate a boundary that is not the one being
    // enforced — the same blindness in another shape. Private workspace only: the mirror deliberately has
    // no publisher (that absence IS the reason the boundary was published), so gate on `.agents`, which
    // exists exactly in the private tree.
    if (HAS_PRIVATE_TREE) {
      const publisherPath = join(REPO_ROOT, 'scripts', 'publish-public.mjs');
      expect(existsSync(publisherPath), 'the private tree must keep scripts/publish-public.mjs').toBe(true);
      const publisherRaw = readFileSync(publisherPath, 'utf8');
      expect(
        publisherRaw,
        'publish-public.mjs must import PUBLIC_STRIP_PATHS from ./public-mirror.mjs (published single source of truth)',
      ).toMatch(/import\s*\{[^}]*\bPUBLIC_STRIP_PATHS\b[^}]*\}\s*from\s*'\.\/public-mirror\.mjs'/);
      const publisherCode = publisherRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      expect(
        publisherCode,
        'publish-public.mjs must not redeclare STRIP_PATHS; a private copy silently blinds the guard',
      ).not.toMatch(/\b(?:const|let|var)\s+STRIP_PATHS\b/);
      expect(
        publisherCode,
        'publish-public.mjs must not inline a duplicate of the boundary contents',
      ).not.toMatch(/['"]\.agents['"]\s*,\s*['"]AGENTS\.md['"]/);
    }

    // (vii) a tier value that the config does not know must fail closed rather than run zero tests.
    const configRaw = readFileSync(join(REPO_ROOT, 'vitest.config.ts'), 'utf8');
    expect(configRaw, 'vitest.config.ts must reject unknown tier values').toMatch(/throw new Error/);
    expect(configRaw, 'the accepted tier list must include the shards').toMatch(/heavy-a/);
  });

  it(
    '2. executes scripts/pack-release.mjs live and verifies byte-for-byte SHA-256 parity with SHA256SUMS.txt',
    () => {
      expect(existsSync(PACK_RELEASE_SCRIPT_PATH), 'scripts/pack-release.mjs must exist').toBe(true);

      const hostPkg = JSON.parse(readFileSync(HOST_PKG_PATH, 'utf8')) as { version: string };
      const cliPkg = JSON.parse(readFileSync(CLI_PKG_PATH, 'utf8')) as { version: string };
      expect(hostPkg.version).toBe(cliPkg.version);
      const expectedVersion = hostPkg.version;
      const expectedTag = `v${expectedVersion}`;

      const tmpRoot = mkdtempSync(join(tmpdir(), 'berry-pack-release-'));
      const outDir = join(tmpRoot, 'release-dist');

      try {
        const proc = spawnSync(
          process.execPath,
          [PACK_RELEASE_SCRIPT_PATH, '--out', outDir, '--tag', expectedTag, '--ignore-scripts'],
          {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            timeout: Math.round(harnessBudget(60000)),
          },
        );

        expect(proc.error, `pack-release.mjs failed to spawn: ${String(proc.error)}`).toBeUndefined();
        expect(proc.signal, 'pack-release.mjs terminated by signal').toBeNull();
        expect(
          proc.status,
          `pack-release.mjs exited non-zero:\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`,
        ).toBe(0);

        let manifest: PackReleaseManifest | undefined;
        expect(() => {
          manifest = JSON.parse(proc.stdout) as PackReleaseManifest;
        }, `pack-release.mjs stdout must be strictly valid JSON:\n${proc.stdout}`).not.toThrow();

        expect(manifest).toBeDefined();
        expect(manifest!.version).toBe(expectedVersion);
        expect(manifest!.tag).toBe(expectedTag);
        expect(manifest!.checksumFile).toBe('SHA256SUMS.txt');
        expect(Array.isArray(manifest!.files)).toBe(true);

        const requiredTarballs = [
          `dsh-berrycode-${expectedVersion}.tgz`,
          `berrycode-cli-${expectedVersion}.tgz`,
        ] as const;
        for (const filename of requiredTarballs) {
          const fullPath = join(outDir, filename);
          expect(existsSync(fullPath), `Expected tarball missing: ${filename}`).toBe(true);
          expect(statSync(fullPath).size, `Tarball must be non-empty: ${filename}`).toBeGreaterThan(0);
        }

        const checksumPath = join(outDir, 'SHA256SUMS.txt');
        expect(existsSync(checksumPath), 'SHA256SUMS.txt must exist in --out directory').toBe(true);
        const checksumRaw = readFileSync(checksumPath, 'utf8');
        expect(checksumRaw.trim().length, 'SHA256SUMS.txt must not be empty').toBeGreaterThan(0);

        const tgzOnDisk = readdirSync(outDir)
          .filter((name) => name.endsWith('.tgz'))
          .sort();
        expect(tgzOnDisk).toEqual(expect.arrayContaining([...requiredTarballs]));

        // Recompute SHA-256 for every .tgz on disk via node:crypto
        const computedByFile = new Map<string, { readonly sha256: string; readonly bytes: number }>();
        for (const tgzName of tgzOnDisk) {
          const absPath = join(outDir, tgzName);
          computedByFile.set(tgzName, {
            sha256: sha256File(absPath),
            bytes: statSync(absPath).size,
          });
        }

        // Parse SHA256SUMS.txt and verify 100% byte-for-byte parity
        const checksumLines = checksumRaw.replace(/\r?\n$/, '').split(/\r?\n/);
        expect(checksumLines).toHaveLength(tgzOnDisk.length);

        const parsedChecksums = new Map<string, string>();
        for (const line of checksumLines) {
          const lineMatch = /^([0-9a-f]{64})  ([^\s/\\]+)$/.exec(line);
          expect(lineMatch, `Malformed SHA256SUMS.txt line: ${JSON.stringify(line)}`).not.toBeNull();
          const digest = lineMatch![1]!;
          const filename = lineMatch![2]!;
          expect(parsedChecksums.has(filename), `Duplicate filename in SHA256SUMS.txt: ${filename}`).toBe(false);
          parsedChecksums.set(filename, digest);
        }

        expect([...parsedChecksums.keys()].sort()).toEqual(tgzOnDisk);

        for (const tgzName of tgzOnDisk) {
          const expectedDigest = computedByFile.get(tgzName)!.sha256;
          expect(parsedChecksums.get(tgzName), `SHA-256 mismatch in SHA256SUMS.txt for ${tgzName}`).toBe(expectedDigest);
        }

        const expectedChecksumFileBody = `${tgzOnDisk.map((name) => `${computedByFile.get(name)!.sha256}  ${name}`).join('\n')}\n`;
        expect(checksumRaw).toBe(expectedChecksumFileBody);

        // Verify stdout JSON manifest entries match disk and SHA256SUMS.txt 100%
        const manifestByFile = new Map(manifest!.files.map((entry) => [entry.name, entry]));
        expect([...manifestByFile.keys()].sort()).toEqual(tgzOnDisk);
        for (const tgzName of tgzOnDisk) {
          const actual = computedByFile.get(tgzName)!;
          const reported = manifestByFile.get(tgzName)!;
          expect(reported.sha256).toBe(actual.sha256);
          expect(reported.bytes).toBe(actual.bytes);
        }
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true });
      }
  }, Math.round(harnessBudget(60000)));

  it(
    '3. fails closed on tag / version drift (--tag v9.9.9 and bare version without v prefix) with zero tarballs created',
    () => {
      expect(existsSync(PACK_RELEASE_SCRIPT_PATH), 'scripts/pack-release.mjs must exist').toBe(true);

      const hostPkg = JSON.parse(readFileSync(HOST_PKG_PATH, 'utf8')) as { version: string };
      const invalidTags = ['v9.9.9', hostPkg.version];

      for (const badTag of invalidTags) {
        const tmpRoot = mkdtempSync(join(tmpdir(), 'berry-pack-drift-'));
        const outDir = join(tmpRoot, 'release-dist');

        try {
          const proc = spawnSync(
            process.execPath,
            [PACK_RELEASE_SCRIPT_PATH, '--out', outDir, '--tag', badTag, '--ignore-scripts'],
            {
              cwd: REPO_ROOT,
              encoding: 'utf8',
              timeout: Math.round(harnessBudget(30000)),
            },
          );

          expect(proc.error, `pack-release.mjs failed to spawn: ${String(proc.error)}`).toBeUndefined();
          expect(proc.signal, 'pack-release.mjs terminated by signal').toBeNull();
          expect(proc.status, `pack-release.mjs must exit non-zero for invalid --tag ${badTag}`).not.toBe(0);
          expect(proc.status).toBeGreaterThan(0);

          expect(proc.stdout.trim(), 'pack-release.mjs must not emit a manifest on tag/version drift').toBe('');
          expect(proc.stderr).toContain(badTag);
          expect(proc.stderr).toMatch(/mismatch|version/i);

          const createdFiles = collectFilesRecursive(tmpRoot);
          const createdTarballs = createdFiles.filter((filePath) => filePath.endsWith('.tgz'));
          expect(createdTarballs, 'Zero tarballs must be created when tag/version drift is detected').toEqual([]);
          expect(existsSync(join(outDir, 'SHA256SUMS.txt'))).toBe(false);
        } finally {
          rmSync(tmpRoot, { recursive: true, force: true });
        }
      }
  }, Math.round(harnessBudget(30000)));

  it(
    '4. refuses unsafe --out targets (/, REPO_ROOT, ancestor, $HOME, tmpdir, .git, symlink to REPO_ROOT) fail-closed',
    () => {
      expect(existsSync(PACK_RELEASE_SCRIPT_PATH), 'scripts/pack-release.mjs must exist').toBe(true);

      const hostPkg = JSON.parse(readFileSync(HOST_PKG_PATH, 'utf8')) as { version: string };
      const validTag = `v${hostPkg.version}`;
      const tmpRoot = mkdtempSync(join(tmpdir(), 'berry-pack-unsafe-out-'));
      const repoSymlink = join(tmpRoot, 'repo-link');
      symlinkSync(REPO_ROOT, repoSymlink);

      const unsafeTargets = [
        '/',
        REPO_ROOT,
        dirname(REPO_ROOT),
        homedir(),
        tmpdir(),
        join(REPO_ROOT, '.git'),
        join(REPO_ROOT, 'packages'),
        repoSymlink,
      ];

      try {
        for (const unsafeOut of unsafeTargets) {
          const proc = spawnSync(
            process.execPath,
            [PACK_RELEASE_SCRIPT_PATH, '--out', unsafeOut, '--tag', validTag, '--ignore-scripts'],
            {
              cwd: REPO_ROOT,
              encoding: 'utf8',
              timeout: Math.round(harnessBudget(30000)),
            },
          );

          expect(proc.error, `pack-release.mjs failed to spawn for --out ${unsafeOut}`).toBeUndefined();
          expect(proc.signal, `pack-release.mjs terminated by signal for --out ${unsafeOut}`).toBeNull();
          expect(proc.status, `pack-release.mjs must refuse unsafe --out ${unsafeOut}`).toBeGreaterThan(0);
          expect(proc.stdout.trim(), `pack-release.mjs must emit empty stdout for unsafe --out ${unsafeOut}`).toBe('');
          expect(proc.stderr, `pack-release.mjs stderr must explain unsafe --out ${unsafeOut}`).toMatch(
            /unsafe --out/i,
          );
        }

        // Verify critical repo paths are completely untouched
        expect(existsSync(join(REPO_ROOT, 'package.json'))).toBe(true);
        expect(existsSync(join(REPO_ROOT, '.git'))).toBe(true);
        expect(existsSync(HOST_PKG_PATH)).toBe(true);
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true });
      }
  }, Math.round(harnessBudget(30000)));

  // scripts/release.mjs is private-only (publish-public strips it), so these run behind the same `.agents`
  // gate the publisher guard above uses. The helpers are exercised as-is, in a child process: node refuses
  // to import modules through data: URLs, and publishTag/waitForRun mutate cwd/PATH.
  const releaseScript = join(REPO_ROOT, 'scripts', 'release.mjs');

  /** INFO-block head of release.mjs (helpers only, no pipeline side effects) plus a JSON harness. */
  function releaseProbeSource(root: string): string {
    const src = readFileSync(RELEASE_SCRIPT_PATH, 'utf8');
    const prelude = src.slice(0, src.indexOf('// 1. 前置检查'));
    const marker = 'export { findRun, waitForRun, tryRun, publishTag, tagRelease, revisionOf, remoteTagCommit, assertTagAvailable };';
    expect(prelude.includes(marker), 'scripts/release.mjs must export its tag/run helpers for this contract test').toBe(true);
    const harness = [
      // argv[2] is the version the release INFO block insists on (it sets the tag under test);
      // the result goes to a file because the release helpers also log progress to stdout.
      "const mode = process.argv[3]; const report = (v) => writeFileSync(process.argv[4], JSON.stringify(v));",
      'try {',
      "  if (mode === 'findRun') report(await findRun(process.argv[5], process.argv[6]));",
      "  else if (mode === 'waitForRun') report(await waitForRun(process.argv[5], process.argv[6], 'CI'));",
      "  else if (mode === 'publishTag') { publishTag(process.argv[5]); report({ ok: true }); }",
      "  else if (mode === 'remoteTagCommit') report({ commit: remoteTagCommit(process.argv[5]) });",
      "  else if (mode === 'assertTagAvailable') report(assertTagAvailable(process.argv[5], process.argv[6]));",
      "  else throw new Error(`unknown mode ${mode}`);",
      '} catch (err) {',
      "  report({ error: err instanceof Error ? err.message : String(err) });",
      '  process.exitCode = 1;',
      '}',
      '',
    ].join('\n');
    // ROOT is only cwd + file paths derived from the script's location; the probe points it at the temp repo
    // (the release pipeline itself is never reached: every mode below calls a helper directly).
    return `const ROOT = ${JSON.stringify(root)};\n` +
      prelude.replace(/^#!.*\n/, '').replace(/^const ROOT = .*\n/m, '').replace(/^export \{.*$/m, '') + harness;
  }

  interface ProbeResult {
    readonly status: number | null;
    readonly json: Record<string, unknown> | null;
    readonly stderr: string;
  }

  function gitIn(cwd: string, argv: string[]): string {
    const r = spawnSync('git', argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    // `rev-parse <rev>` echoes an unresolved name instead of failing; report that as "absent".
    return r.status === 0 ? r.stdout.trim() : '';
  }

  itWithPrivateTree('3. release.mjs: a re-run is idempotent but a published tag on another commit is never rewritten', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    expect(existsSync(releaseScript), 'scripts/release.mjs must exist').toBe(true);
    const source = readFileSync(releaseScript, 'utf8');
    // The old behaviour force-moved a published tag; no code path may do that any more.
    expect(source, 'release.mjs must not force-move tags').not.toMatch(/'tag',\s*'-f?a'/);
    expect(source, 'release.mjs must not force-push tags').not.toMatch(/'push',\s*'--force'/);
    expect(source, 'release.mjs must not scan a fixed window of recent runs').not.toMatch(/'--limit',\s*'20'/);
    expect(source, 'release.mjs must query runs by commit SHA').toMatch(/'--commit',\s*sha/);

    // Bare `origin` holds v1.0.0 -> first commit; pushing again moves main -> second commit.
    const root = mkdtempSync(join(tmpdir(), 'berry-release-tag-'));
    const origin = join(root, 'origin.git');
    const work = join(root, 'work');
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'rel', GIT_AUTHOR_EMAIL: 'rel@t', GIT_COMMITTER_NAME: 'rel', GIT_COMMITTER_EMAIL: 'rel@t',
    };
    const git = (cwd: string, argv: string[]): void => {
      execFileSync('git', argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    };
    const commit = (file: string): void => {
      writeFileSync(join(work, file), 'x\n');
      git(work, ['add', file]);
      git(work, ['commit', '-qm', file]);
    };
    // The probe must live inside the worktree: release.mjs pins every child process to cwd = ROOT, which is
    // `<dir of the script>/..` — so "the repo" is wherever the probe module itself sits.
    const probe = join(work, 'probe.mjs');
    // Temp failure-log root: the release helpers now log real failures (the tag probe here is an expected one),
    // and no test may write into the operator's real ~/.dsh.
    const logDir = join(root, 'logs');
    const call = (mode: string, ...rest: string[]): ProbeResult => {
      const report = join(root, 'report.json');
      rmSync(report, { force: true });
      const r = spawnSync(process.execPath, [probe, '1.0.0', mode, report, ...rest], {
        cwd: work, encoding: 'utf8', timeout: Math.round(harnessBudget(30000)),
        env: { ...process.env, BERRY_RELEASE_LOG_DIR: logDir },
      });
      const json = existsSync(report) ? (JSON.parse(readFileSync(report, 'utf8')) as Record<string, unknown>) : null;
      return { status: r.status, json, stderr: r.stderr };
    };
    try {
      execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', origin]);
      execFileSync('git', ['init', '-q', '--initial-branch=main', work]);
      writeFileSync(probe, releaseProbeSource(work));
      // The probe is test scaffolding, not release content: keep it out of every commit below.
      writeFileSync(join(work, '.git', 'info', 'exclude'), 'probe.mjs\n');
      commit('a.txt');
      const first = gitIn(work, ['rev-parse', 'HEAD']);
      git(work, ['tag', 'v1.0.0']);
      git(work, ['remote', 'add', 'origin', origin]);
      git(work, ['push', '-q', 'origin', 'main', '--tags']);
      commit('b.txt');
      git(work, ['push', '-q', 'origin', 'main']);
      const second = gitIn(work, ['rev-parse', 'HEAD']);
      expect(second).not.toBe(first);
      // Peel (^{commit}): `publishTag` annotates tags, and an annotated ref name resolves to a tag object.
      const remoteTag = (): string => gitIn(origin, ['rev-parse', 'refs/tags/v1.0.0^{commit}']);
      const localTag = (): string => gitIn(work, ['rev-parse', 'refs/tags/v1.0.0^{commit}']);

      // (i) remote tag on another commit -> hard error; nothing rewritten locally or on the remote.
      expect(call('remoteTagCommit', 'v1.0.0').json?.commit).toBe(first);
      const refused = call('publishTag', second);
      expect(refused.status, 'publishing a different commit under a published tag must exit non-zero').not.toBe(0);
      expect(String(refused.json?.error)).toMatch(/already exists and points at/);
      expect(String(refused.json?.error)).toMatch(/Refusing to rewrite a published tag/);
      expect(remoteTag(), 'the remote tag must keep pointing at the published commit').toBe(first);
      expect(localTag()).toBe(first);

      // (ii) idempotent re-run: the published tag already points at the release target -> allowed, no rewrite.
      const same = call('publishTag', first);
      expect(same.status, JSON.stringify(same)).toBe(0);
      expect(same.json?.ok).toBe(true);
      expect(remoteTag()).toBe(first);

      // (iii) a tag that exists only locally (the remote has none) is safe to move, then it is pushed.
      git(work, ['push', '-q', 'origin', ':refs/tags/v1.0.0']);
      git(work, ['tag', '-f', 'v1.0.0', first]);
      expect(remoteTag()).toBe('');
      const moved = call('publishTag', second);
      expect(moved.status, JSON.stringify(moved)).toBe(0);
      expect(localTag()).toBe(second);
      expect(remoteTag(), 'a local-only tag must be pushed to the release target').toBe(second);

      // (iv) no tag local or remote -> created and pushed.
      git(work, ['tag', '-d', 'v1.0.0']);
      git(work, ['push', '-q', 'origin', ':refs/tags/v1.0.0']);
      expect(localTag()).toBe('');
      const fresh = call('publishTag', second);
      expect(fresh.status, JSON.stringify(fresh)).toBe(0);
      expect(localTag()).toBe(second);
      expect(remoteTag()).toBe(second);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(60000)));

  // (B): the pre-push tag probe. `publishTag` runs AFTER private/main and the public mirror were pushed, so a
  // taken tag discovered there is already a half-release. The probe must decide before anything is pushed.
  itWithPrivateTree('3b. release.mjs assertTagAvailable: a published tag on another commit blocks the release before any push', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    expect(existsSync(releaseScript), 'scripts/release.mjs must exist').toBe(true);
    const source = readFileSync(releaseScript, 'utf8');
    // Wiring: the probe is called on the non-dry-run path, and before the first push.
    const pushPrivate = source.indexOf("run('git', ['push', 'private',");
    const pushPublic = source.indexOf("run('node', ['scripts/publish-public.mjs'");
    const probeAt = source.indexOf('assertTagAvailable(tag, capture(');
    expect(probeAt, 'release.mjs must call assertTagAvailable before publishing').toBeGreaterThan(-1);
    expect(pushPrivate, 'release.mjs must push private/main').toBeGreaterThan(-1);
    expect(pushPublic, 'release.mjs must publish the public mirror').toBeGreaterThan(-1);
    expect(probeAt, 'the tag probe must run before pushing private/main').toBeLessThan(pushPrivate);
    expect(probeAt, 'the tag probe must run before publishing the public mirror').toBeLessThan(pushPublic);

    const root = mkdtempSync(join(tmpdir(), 'berry-release-tag-probe-'));
    const origin = join(root, 'origin.git');
    const work = join(root, 'work');
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'rel', GIT_AUTHOR_EMAIL: 'rel@t', GIT_COMMITTER_NAME: 'rel', GIT_COMMITTER_EMAIL: 'rel@t',
    };
    const git = (cwd: string, argv: string[]): void => {
      execFileSync('git', argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    };
    const commit = (file: string): void => {
      writeFileSync(join(work, file), 'x\n');
      git(work, ['add', file]);
      git(work, ['commit', '-qm', file]);
    };
    const probe = join(work, 'probe.mjs');
    // Temp failure-log root: the release helpers now log real failures (the tag probe here is an expected one),
    // and no test may write into the operator's real ~/.dsh.
    const logDir = join(root, 'logs');
    const call = (mode: string, ...rest: string[]): ProbeResult => {
      const report = join(root, 'report.json');
      rmSync(report, { force: true });
      const r = spawnSync(process.execPath, [probe, '1.0.0', mode, report, ...rest], {
        cwd: work, encoding: 'utf8', timeout: Math.round(harnessBudget(30000)),
        env: { ...process.env, BERRY_RELEASE_LOG_DIR: logDir },
      });
      const json = existsSync(report) ? (JSON.parse(readFileSync(report, 'utf8')) as Record<string, unknown>) : null;
      return { status: r.status, json, stderr: r.stderr };
    };
    try {
      execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', origin]);
      execFileSync('git', ['init', '-q', '--initial-branch=main', work]);
      writeFileSync(probe, releaseProbeSource(work));
      writeFileSync(join(work, '.git', 'info', 'exclude'), 'probe.mjs\n');
      commit('a.txt');
      const first = gitIn(work, ['rev-parse', 'HEAD']);
      git(work, ['tag', 'v1.0.0']);
      git(work, ['remote', 'add', 'origin', origin]);
      git(work, ['push', '-q', 'origin', 'main', '--tags']);
      commit('b.txt');
      git(work, ['push', '-q', 'origin', 'main']);
      const second = gitIn(work, ['rev-parse', 'HEAD']);
      expect(second).not.toBe(first);
      const remoteTag = (): string => gitIn(origin, ['rev-parse', 'refs/tags/v1.0.0^{commit}']);

      // (i) v1.0.0 is published on the first commit; releasing the second one must be refused up front.
      const refused = call('assertTagAvailable', 'v1.0.0', second);
      expect(refused.status, 'a taken tag must fail the release before it pushes anything').not.toBe(0);
      expect(String(refused.json?.error)).toMatch(/Remote tag v1\.0\.0 already exists and points at/);
      expect(String(refused.json?.error)).toMatch(/nothing was pushed/);
      expect(remoteTag(), 'the published tag must not move').toBe(first);
      expect(gitIn(origin, ['rev-parse', 'refs/heads/main']), 'main must not move either').toBe(second);

      // (ii) re-running the release that is already tagged is idempotent: no error, and publishTag will skip.
      const same = call('assertTagAvailable', 'v1.0.0', first);
      expect(same.status, JSON.stringify(same)).toBe(0);
      expect(same.json).toEqual({ state: 'published', commit: first });

      // (iii) an unknown tag is free to publish.
      const free = call('assertTagAvailable', 'v1.0.1', second);
      expect(free.status, JSON.stringify(free)).toBe(0);
      expect(free.json).toEqual({ state: 'free', commit: '' });
      expect(remoteTag()).toBe(first);

      // (iv) a probe without a target commit cannot vouch for the tag.
      const missing = call('assertTagAvailable', 'v1.0.0', '');
      expect(missing.status).not.toBe(0);
      expect(String(missing.json?.error)).toMatch(/needs the commit this release will tag/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(60000)));

  // (A): --dry-run must stop before the version bump. After the bump the worktree is dirty, so check:docs
  // (which treats modified tracked files as findings) can only fail — and the dirty bump would be left behind.
  itWithPrivateTree('3c. release.mjs --dry-run stops before modifying files and never runs the post-bump local gates', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const source = readFileSync(releaseScript, 'utf8');
    const dryExit = source.indexOf('process.exit(0)');
    expect(dryExit, 'release.mjs must exit early for --dry-run').toBeGreaterThan(-1);
    const bump = source.indexOf('// 2. 版本号、README 安装链接、发版契约');
    const gates = source.indexOf("step('local gates: docs, typecheck, build, release contract')");
    expect(bump, 'release.mjs must keep the version bump section').toBeGreaterThan(-1);
    expect(gates).toBeGreaterThan(bump);
    // The early exit sits between the preflight (section 1) and the first write (section 2).
    const preflight = source.indexOf('// 1. 前置检查');
    expect(dryExit).toBeGreaterThan(preflight);
    expect(source.slice(preflight, dryExit), '--dry-run must exit before the version bump').not.toContain('writeFileSync');
    expect(source.slice(preflight, dryExit)).toContain('dry-run: preflight passed');
    // Non-dry-run: gates run on the bumped worktree and must leave a recovery hint instead of rolling back.
    expect(source).toContain('GATE_RECOVERY');
    expect(source).toMatch(/git checkout -- packages\/dsh-host\/package\.json/);
    expect(source, 'gates must not auto-revert user changes').not.toMatch(/git',\s*\['checkout'/);
  });

  itWithPrivateTree('4. release.mjs waitForRun: exact-SHA lookup separates absent, failed and passing runs', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'berry-fake-gh-'));
    const probe = join(root, 'probe.mjs');
    writeFileSync(probe, releaseProbeSource(root));
    const sha = 'a'.repeat(40);
    const other = 'b'.repeat(40);
    type Row = { id: number; sha: string; status: string; conclusion: string | null; attempt?: number };
    /**
     * Fake `gh` on PATH for one call: `run list` replays `rows`, `run watch` succeeds, anything else exits 9
     * so an unanticipated command fails loudly instead of reaching the network.
     */
    const call = (rows: Row[], mode: 'findRun' | 'waitForRun', target = sha): { json: Record<string, unknown> | null; calls: string; status: number | null } => {
      const bin = mkdtempSync(join(root, 'gh-'));
      const payload = rows.map((r) => ({
        databaseId: r.id, headSha: r.sha, status: r.status, conclusion: r.conclusion, attempt: r.attempt ?? 1,
        url: `https://example.invalid/runs/${r.id}`, createdAt: `2026-01-0${Math.min(r.id, 9)}T00:00:00Z`,
      }));
      writeFileSync(join(bin, 'rows.json'), JSON.stringify(payload));
      writeFileSync(
        join(bin, 'gh'),
        [
          '#!/usr/bin/env node',
          "const fs = require('node:fs'); const path = require('node:path');",
          "const argv = process.argv.slice(2); const here = __dirname;",
          "fs.appendFileSync(path.join(here, 'calls.log'), argv.join(' ') + '\\n');",
          "if (argv[0] === 'run' && argv[1] === 'list') { process.stdout.write(fs.readFileSync(path.join(here, 'rows.json'), 'utf8')); process.exit(0); }",
          "if (argv[0] === 'run' && argv[1] === 'watch') process.exit(0);",
          "process.stderr.write('unexpected gh call: ' + argv.join(' ')); process.exit(9);",
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const report = join(bin, 'report.json');
      const r = spawnSync(process.execPath, [probe, '1.0.0', mode, report, 'ci.yml', target], {
        cwd: root, encoding: 'utf8', timeout: Math.round(harnessBudget(20000)),
        // A dead run is an expected failure here; its log must land in this temp root, never in ~/.dsh.
        env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, BERRY_RELEASE_LOG_DIR: join(root, 'logs') },
      });
      const callsPath = join(bin, 'calls.log');
      const calls = existsSync(callsPath) ? readFileSync(callsPath, 'utf8') : '';
      const json = existsSync(report) ? (JSON.parse(readFileSync(report, 'utf8')) as Record<string, unknown>) : null;
      rmSync(bin, { recursive: true, force: true });
      return { json, calls, status: r.status };
    };
    try {
      // (i) a red run for our SHA is FAILED (not "absent", not reused); runs for other SHAs are invisible.
      const failed = call([{ id: 11, sha, status: 'completed', conclusion: 'failure' }, { id: 12, sha: other, status: 'in_progress', conclusion: null }], 'findRun');
      expect(failed.json?.state, 'a red run for the exact SHA must be classified failed').toBe('failed');
      expect(failed.json?.id).toBe('11');
      expect(call([{ id: 11, sha, status: 'completed', conclusion: 'failure' }], 'findRun', 'c'.repeat(40)).json?.state).toBe('absent');
      // The query is SHA-scoped, not "the newest 20 runs".
      expect(failed.calls).toContain(`--commit ${sha}`);
      expect(failed.calls).toContain('--workflow ci.yml');
      expect(failed.calls).not.toMatch(/--limit 20\b/);

      // (ii) queued/in-flight -> pending; a green sibling is not hidden by a newer red attempt at the same SHA.
      expect(call([{ id: 21, sha, status: 'queued', conclusion: null }], 'findRun').json?.state).toBe('pending');
      const mixed = call([
        { id: 22, sha, status: 'completed', conclusion: 'success', attempt: 1 },
        { id: 23, sha, status: 'completed', conclusion: 'failure', attempt: 2 },
      ], 'findRun');
      expect(mixed.json?.state, 'a newer failed attempt must not mask a passing run for the same SHA').toBe('passed');

      // (iii) waitForRun fails closed on a dead run instead of waiting out the timeout or passing silently.
      const dead = call([{ id: 31, sha, status: 'completed', conclusion: 'cancelled' }], 'waitForRun');
      expect(dead.status, 'waitForRun must exit non-zero for a failed run').not.toBe(0);
      expect(String(dead.json?.error)).toMatch(/run 31 for aaaaaaa finished as cancelled/);
      expect(String(dead.json?.error)).toMatch(/refusing to reuse a failed run/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(60000)));

  // The failure-log contract: "the preflight/gate went red, a re-run passed, and there is no output to look at".
  // A non-zero child must leave `<stamp>-<step>.log` under $BERRY_RELEASE_LOG_DIR with the exact command, exit
  // code, time, HEAD sha and full stdout/stderr, and the thrown error must name that file. A green child leaves
  // no log. Both scripts are driven for real (a temporary log root, a disposable git repo for HEAD);
  // publish-public.mjs is importable without running the publisher, so it is driven directly.
  // It is itself stripped from the public mirror, so cases 5 and 5c ride the same private-tree gate as 5b/5d:
  // in the public tree they are skipped instead of asserting on a script that is not there by design.
  interface FailureLogHarness {
    readonly logDir: string;
    /** Spawn `probe` in its own repo with BERRY_RELEASE_LOG_DIR = the temp root (never the real ~/.dsh). */
    readonly spawnProbe: (probe: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
    /** Same, but with the probe on stdin and no arguments — for `node --input-type=module` entry points. */
    readonly spawnScript: (script: string) => { status: number | null; stdout: string; stderr: string };
    readonly readLogs: () => { name: string; text: string }[];
  }

  function makeFailureLogHarness(): FailureLogHarness {
    const logDir = mkdtempSync(join(tmpdir(), 'berry-release-logs-'));
    const readLogs = (): { name: string; text: string }[] =>
      readdirSync(logDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.log'))
        .map((e) => ({ name: e.name, text: readFileSync(join(logDir, e.name), 'utf8') }));
    return {
      logDir,
      readLogs,
      spawnProbe: (probe, args) => {
        const r = spawnSync(process.execPath, [probe, ...args], {
          cwd: probe,
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(30000)),
          env: { ...process.env, BERRY_RELEASE_LOG_DIR: logDir },
        });
        return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
      },
      spawnScript: (script) => {
        // `1 2.0.0`: an argv below `slice(2)`. The release INFO block parses the version into `tag` from
        // process.argv, so a bare harness would fail closed on `slice(2)[0] === undefined` — on a real run this is
        // the version being released.
        const r = spawnSync(process.execPath, ['--input-type=module', '-', '1', '2.0.0'], {
          cwd: REPO_ROOT,
          input: script,
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(30000)),
          env: { ...process.env, BERRY_RELEASE_LOG_DIR: logDir },
        });
        return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
      },
    };
  }


  /** A one-commit git repo: HEAD is stable and known, so the log's `head sha` line can be asserted exactly. */
  function makeRepoWithHead(root: string): string {
    execFileSync('git', ['init', '-q', '--initial-branch=main', root]);
    writeFileSync(join(root, 'a.txt'), 'x\n');
    const env = { ...process.env, GIT_AUTHOR_NAME: 'rel', GIT_AUTHOR_EMAIL: 'rel@t', GIT_COMMITTER_NAME: 'rel', GIT_COMMITTER_EMAIL: 'rel@t' };
    execFileSync('git', ['add', 'a.txt'], { cwd: root, env });
    execFileSync('git', ['commit', '-qm', 'a'], { cwd: root, env });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  }

  itWithPrivateTree('5. publish-public.mjs: a failing child writes a log with the command, exit code, time and HEAD sha; a passing child writes none', async () => {
    expect(HAS_PRIVATE_TREE, 'publish-public.mjs is private-only (the public mirror deletes it); run this in the private tree').toBe(true);
    expect(existsSync(PUBLISH_SCRIPT_PATH), 'scripts/publish-public.mjs must exist').toBe(true);
    expect(readFileSync(PUBLISH_SCRIPT_PATH, 'utf8'), 'HEAD must come from the script checkout itself').toContain(
      "headShaOf(root) || '(not a git checkout)'",
    );
    const harness = makeFailureLogHarness();
    const repo = join(harness.logDir, 'repo');
    const head = makeRepoWithHead(repo);
    // REPO_ROOT = parent of the copy's script dir, so copying the script one level down puts it exactly there.
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    const modPath = join(repo, 'scripts', 'publish-public.mjs');
    copyFileSync(PUBLISH_SCRIPT_PATH, modPath);
    copyFileSync(join(REPO_ROOT, 'scripts', 'public-mirror.mjs'), join(repo, 'scripts', 'public-mirror.mjs'));
    const before = Date.now();
    const saved = process.env.BERRY_RELEASE_LOG_DIR;
    // The log root is fixed at module load (like every other script constant), so it is set before the import.
    // Importing with it in place must not run the publisher — main() is entry-only — or this would rebuild the mirror.
    process.env.BERRY_RELEASE_LOG_DIR = harness.logDir;
    try {
      const mod: typeof import('../scripts/publish-public.mjs') = await import(/* @vite-ignore */ modPath);
      expect(typeof mod.run).toBe('function');
      expect(mod.RELEASE_LOG_DIR, 'the temp root must win — never the real ~/.dsh').toBe(harness.logDir);
      // A real non-zero child. `--version` + exit 3: deterministic on every platform, no network, no build.
      // The env value `undefined` removes an unrelated variable, proving `extraEnv` is still merged per-run.
      const cmd = 'node';
      const args = ['-e', 'console.log("gate stdout marker"); console.error("gate stderr marker"); process.exit(3)'];
      expect(() => mod.run(cmd, args, repo, { BERRY_TEST_UNUSED_FLAG: undefined }, { label: 'public gate' })).toThrow(
        /exit 3[\s\S]*Full output: .*public-gate\.log/,
      );
      const logs = harness.readLogs();
      expect(logs, 'exactly one failure log for one failing step').toHaveLength(1);
      // <UTC yyyymmdd>-<hhmmssmmm>Z-<step>.log
      expect(logs[0].name).toMatch(/^\d{8}-(?:[01]\d|2[0-3])[0-5]\d[0-5]\d\d{3}Z-public-gate\.log$/);
      const text = logs[0].text;
      const expectedCommand = `${cmd} -e 'console.log("gate stdout marker"); console.error("gate stderr marker"); process.exit(3)'`;
      expect(text, 'the log must name the failing command, quoted so it can be re-run').toContain(`command   : ${expectedCommand}`);
      expect(text).toMatch(/^exit code : 3$/m);
      expect(text).toMatch(/^signal    : \(none\)$/m);
      const logged = Date.parse(/^time      : (\S+)/m.exec(text)?.[1] ?? '');
      expect(Number.isFinite(logged), 'the log must carry an ISO timestamp').toBe(true);
      expect(logged, 'the log timestamp must be this run, not a stale value').toBeGreaterThanOrEqual(before - 1000);
      expect(text).toMatch(/^head sha  : [0-9a-f]{40}$/m);
      // Both scripts pin HEAD of their own checkout (ROOT = `<dir of scripts>/..`): a temp copy of the script
      // parent is where "the repo" lives, so HEAD comes from there and the real checkout's history stays untouched.
      expect(text, 'the log must record the sha of the tree it ran against').toContain(`head sha  : ${head}`);
      expect(text, 'the complete captured stdout must be in the log').toContain('gate stdout marker');
      expect(text, 'the complete captured stderr must be in the log').toContain('gate stderr marker');
      // A green child returns its stdout and leaves no log behind.
      expect(mod.run('node', ['-e', 'process.stdout.write("ok")'], repo)).toBe('ok');
      expect(harness.readLogs().filter((l) => l.text.includes('process.stdout.write'))).toHaveLength(0);
      expect(harness.readLogs(), 'a passing step must not add a log').toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.BERRY_RELEASE_LOG_DIR;
      else process.env.BERRY_RELEASE_LOG_DIR = saved;
      rmSync(harness.logDir, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));

  // Windows cannot import an extensionless ESM file at all, and this contract must not be a per-platform gap
  // that the public-mirror verification silently skips: drive the probe on stdin everywhere it can run.
  const HAS_RELEASE_PROBE = HAS_PRIVATE_TREE && releaseProbeTemplate().length > 0;
  const itWithReleaseProbe = HAS_RELEASE_PROBE ? it : it.skip;

  itWithReleaseProbe('5b. release.mjs: a failing gate step writes the log and GATE_RECOVERY points at it; a passing step leaves none', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    expect(existsSync(releaseScript), 'scripts/release.mjs must exist').toBe(true);
    const harness = makeFailureLogHarness();
    const repo = join(harness.logDir, 'repo');
    const head = makeRepoWithHead(repo);
    expect(readFileSync(RELEASE_SCRIPT_PATH, 'utf8'), 'failure logs must be selectable by an env var').toMatch(/BERRY_RELEASE_LOG_DIR/);
    // The pipeline body is replaced by the mode switch; the INFO block (helpers only) is the real source.
    const probe = (mode: 'ok' | 'gate'): string => [
      // ROOT comes from the release INFO block itself (the parent dir of scripts/); only its value is pointed at
      // the temp repo, so the probe exercises the shipped ROOT handling rather than a substitute.
      releaseProbeTemplate()
        .replace(/^#!.*\n/, '')
        .replace(/^const ROOT = .*$/m, `const ROOT = ${JSON.stringify(repo)};`),
      `const mode = ${JSON.stringify(mode)};`,
      "if (mode === 'ok') run('echo', ['fine']);",
      // The child's source is generated twice (probe string -> eval'd line); plain console calls keep it readable.
      "else if (mode === 'gate') runGate('typecheck', 'node', ['-e', 'console.log(\"TS2322 broken\"); console.error(\"tsc stderr detail\"); process.exit(2)']);",
      'else throw new Error(`unknown mode ${mode}`);',
      '',
    ].join('\n');
    try {
      const ok = harness.spawnScript(probe('ok'));
      expect(ok.status, `a green step must exit 0:\n${ok.stderr}`).toBe(0);
      expect(harness.readLogs(), 'a green step must not write a log').toHaveLength(0);

      const gate = harness.spawnScript(probe('gate'));
      expect(gate.status, 'a red gate must exit non-zero').toBe(1);
      const logs = harness.readLogs();
      expect(logs, 'the red gate must leave exactly one log').toHaveLength(1);
      expect(logs[0].name).toMatch(/-typecheck\.log$/);
      const text = logs[0].text;
      // Traceability: the log's FIRST line is the startup line — script commit, target (private/main) commit, argv —
      // and the script sha is a real `git rev-parse --short` answer for the tree this run started from (the temp repo).
      const headShort = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      expect(headShort, 'the temp repo must report a short sha').toMatch(/^[0-9a-f]{7,}$/);
      const trace = text.split('\n')[0];
      // The hashes are [0-9a-f]{4,}: git widens the abbreviation past 7 only for a large object set, and a repo whose
      // commits are all created in the same second can see that already in a two-commit temp repo.
      expect(trace, `the failure log must start with the [release] script@… line, got ${JSON.stringify(trace)}`).toMatch(
        /^\[release\] script@(?:[0-9a-f]{4,}|unknown) target=(?:[0-9a-f]{4,}|unknown) argv=/,
      );
      expect(trace, 'the script sha must be the short sha of the commit the release started from (and contains a sha)').toContain(`script@${headShort}`);
      // No private/main in the temp repo → the target renders as unknown, never a made-up sha.
      expect(trace, 'an absent private/main must not invent a target sha').toContain('target=unknown ');
      // Quoted so it can be pasted back into a shell: the failing command is the gate command, not a summary.
      expect(text).toContain(`command   : node -e 'console.log("TS2322 broken"); console.error("tsc stderr detail"); process.exit(2)'`);
      expect(text).toMatch(/^exit code : 2$/m);
      expect(text).toMatch(/^time      : \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \(local /m);
      expect(text).toMatch(/^head sha  : [0-9a-f]{40}$/m);
      expect(text, 'the log must record the sha of the tree it ran against').toContain(`head sha  : ${head}`);
      expect(text).toContain('TS2322 broken');
      expect(text).toContain('tsc stderr detail');
      // The one-line failure the operator sees must carry the same path and keep the (unchanged) recovery hint.
      const logPath = join(harness.logDir, logs[0].name);
      expect(gate.stderr).toContain(`Full output: ${logPath}`);
      expect(gate.stderr).toMatch(/typecheck failed \(typecheck: exit 2 \(node -e /);
      expect(gate.stderr).toContain('Local gate failed');
      expect(gate.stderr).toContain('was NOT reverted');
    } finally {
      rmSync(harness.logDir, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));

  // "A gate went red and nobody has the output any more": the public-mirror verifier has the same contract, and
  // it goes through a real spawned step, so the mid-pipeline shape is covered on every platform.
  itWithPrivateTree('5c. publish-public.mjs: a failing step writes its log the moment the child exits and the error names it', async () => {
    expect(HAS_PRIVATE_TREE, 'publish-public.mjs is private-only (the public mirror deletes it); run this in the private tree').toBe(true);
    expect(existsSync(PUBLISH_SCRIPT_PATH), 'scripts/publish-public.mjs must exist').toBe(true);
    const repo = mkdtempSync(join(tmpdir(), 'berry-publish-probe-'));
    const head = makeRepoWithHead(repo);
    // Same shape as test 5: the script copy sits in <repo>/scripts, so the log's HEAD is the disposable repo's.
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    const modPath = join(repo, 'scripts', 'publish-public.mjs');
    copyFileSync(PUBLISH_SCRIPT_PATH, modPath);
    copyFileSync(join(REPO_ROOT, 'scripts', 'public-mirror.mjs'), join(repo, 'scripts', 'public-mirror.mjs'));
    const saved = process.env.BERRY_RELEASE_LOG_DIR;
    const logDir = mkdtempSync(join(tmpdir(), 'berry-publish-logs-'));
    process.env.BERRY_RELEASE_LOG_DIR = logDir;
    const logs = (): string[] => readdirSync(logDir).filter((n) => n.endsWith('.log')).map((n) => readFileSync(join(logDir, n), 'utf8'));
    try {
      const mod: typeof import('../scripts/publish-public.mjs') = await import(/* @vite-ignore */ modPath);
      expect(mod.RELEASE_LOG_DIR, 'the temp log root must win over the real ~/.dsh').toBe(logDir);
      const script = join(repo, 'strict-verify.mjs');
      writeFileSync(script, [
        "if (process.env.BERRY_TEST_SCENARIO !== 'red') { console.log('green'); process.exit(0); }",
        "console.log('verified 3 of 4 fixtures'); console.error('fixture 4 drifted'); process.exit(4);",
        '',
      ].join('\n'));
      expect(mod.spawnStep('node', [script], repo, { label: 'verify', env: { BERRY_TEST_SCENARIO: 'green' } })).toBe('green\n');
      expect(logs(), 'a green step must not write a log').toHaveLength(0);
      let thrown: Error | null = null;
      try {
        mod.spawnStep('node', [script], repo, { label: 'verify', env: { BERRY_TEST_SCENARIO: 'red' } });
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown, 'a red step must throw').not.toBeNull();
      const names = readdirSync(logDir).filter((n) => n.endsWith('.log'));
      expect(names, 'the red step must leave exactly one log').toHaveLength(1);
      const logPath = join(logDir, names[0]);
      expect(thrown?.message, 'the error must point at the log').toContain(`Full output: ${logPath}`);
      expect((thrown as Error & { releaseLog?: string }).releaseLog).toBe(logPath);
      const text = logs()[0];
      expect(text).toContain(`command   : node ${script}`);
      expect(text).toMatch(/^exit code : 4$/m);
      expect(text).toMatch(/^head sha  : [0-9a-f]{40}$/m);
      expect(text).toContain(`head sha  : ${head}`);
      expect(text).toContain('verified 3 of 4 fixtures');
      expect(text).toContain('fixture 4 drifted');
    } finally {
      if (saved === undefined) delete process.env.BERRY_RELEASE_LOG_DIR;
      else process.env.BERRY_RELEASE_LOG_DIR = saved;
      rmSync(repo, { recursive: true, force: true });
      rmSync(logDir, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));

  // Regression: publish-public.mjs pipes `git archive` bytes into `tar -xf -`. spawnStep used to pin stdio to
  // ['ignore', 'pipe', 'pipe'], which throws the input away, so tar saw an empty stdin and "succeeded" with an
  // empty tree — the export then silently lost .agents/ and the failure surfaced only much later. Driven for
  // real: a disposable commit holding .agents/tools/check-docs.mjs is archived and fed to tar through spawnStep.
  // It imports publish-public.mjs, which the public mirror deletes, so it rides the same private-tree gate as 5/5c.
  itWithPrivateTree('5e. publish-public.mjs: spawnStep feeds input on stdin (git archive | tar extracts a real tree) and keeps stdin ignored without input', async () => {
    expect(HAS_PRIVATE_TREE, 'publish-public.mjs is private-only (the public mirror deletes it); run this in the private tree').toBe(true);
    expect(existsSync(PUBLISH_SCRIPT_PATH), 'scripts/publish-public.mjs must exist').toBe(true);
    const repo = mkdtempSync(join(tmpdir(), 'berry-publish-stdin-'));
    const stage = join(repo, 'stage');
    mkdirSync(stage, { recursive: true });
    const saved = process.env.BERRY_RELEASE_LOG_DIR;
    const logDir = mkdtempSync(join(tmpdir(), 'berry-publish-stdin-logs-'));
    process.env.BERRY_RELEASE_LOG_DIR = logDir;
    try {
      execFileSync('git', ['init', '-q', '--initial-branch=main', repo]);
      mkdirSync(join(repo, '.agents', 'tools'), { recursive: true });
      writeFileSync(join(repo, '.agents', 'tools', 'check-docs.mjs'), '// fixed-prefix check-docs probe\n');
      const env = { ...process.env, GIT_AUTHOR_NAME: 'pub', GIT_AUTHOR_EMAIL: 'pub@t', GIT_COMMITTER_NAME: 'pub', GIT_COMMITTER_EMAIL: 'pub@t' };
      execFileSync('git', ['add', '-A'], { cwd: repo, env });
      execFileSync('git', ['commit', '-qm', 'archive probe'], { cwd: repo, env });
      const archive = execFileSync('git', ['archive', '--format=tar', 'HEAD'], { cwd: repo, maxBuffer: 50 * 1024 * 1024 });
      expect(archive.length, 'the archive must carry the file').toBeGreaterThan(0);

      // Same shape as test 5: the script copy sits in <repo>/scripts so its module load is side-effect free.
      mkdirSync(join(repo, 'scripts'), { recursive: true });
      const modPath = join(repo, 'scripts', 'publish-public.mjs');
      copyFileSync(PUBLISH_SCRIPT_PATH, modPath);
      copyFileSync(join(REPO_ROOT, 'scripts', 'public-mirror.mjs'), join(repo, 'scripts', 'public-mirror.mjs'));
      const mod: typeof import('../scripts/publish-public.mjs') = await import(/* @vite-ignore */ modPath);

      mod.spawnStep('tar', ['-xf', '-', '-C', stage], repo, { label: 'tar extract', input: archive });
      const extracted = join(stage, '.agents', 'tools', 'check-docs.mjs');
      expect(existsSync(extracted), 'tar must receive the archive bytes on stdin').toBe(true);
      expect(readFileSync(extracted, 'utf8')).toContain('fixed-prefix check-docs probe');
      expect(readdirSync(stage).length, 'the extracted tree must not be empty').toBeGreaterThan(0);

      // Without input stdin stays 'ignore': a child reading stdin sees EOF, never a TTY/hang.
      expect(mod.spawnStep(process.execPath, ['-e', 'process.stdin.on("data", () => {}); process.stdin.on("end", () => process.stdout.write("eof")); setTimeout(() => {}, 0)'], repo)).toBe('eof');
      // The source keeps the conditional (a pinned 'ignore' brings the empty-tree bug back).
      expect(readFileSync(PUBLISH_SCRIPT_PATH, 'utf8')).toMatch(/stdio: \[input === undefined \? 'ignore' : 'pipe', 'pipe', 'pipe'\]/);
      expect(readdirSync(logDir), 'both green steps must leave no failure log').toHaveLength(0);
    } finally {
      if (saved === undefined) delete process.env.BERRY_RELEASE_LOG_DIR;
      else process.env.BERRY_RELEASE_LOG_DIR = saved;
      rmSync(repo, { recursive: true, force: true });
      rmSync(logDir, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));

  // Every child process in both scripts goes through the logged runner; a raw piped spawn that skipped it would
  // bring the "no output survives a failure" bug back for that one step.
  itWithPrivateTree('5d. release.mjs/publish-public.mjs: no pipeline step bypasses the failure-logging runner', () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const releaseSrc = readFileSync(RELEASE_SCRIPT_PATH, 'utf8');
    const publishSrc = readFileSync(PUBLISH_SCRIPT_PATH, 'utf8');
    const releasePipeline = releaseSrc.slice(releaseSrc.indexOf('// 1. 前置检查'));
    const publishPipeline = publishSrc.slice(publishSrc.indexOf('function main() {'));
    for (const [label, pipeline] of [['release.mjs', releasePipeline], ['publish-public.mjs', publishPipeline]] as const) {
      expect(pipeline, `${label} must not hand a step an uncaptured stdio`).not.toMatch(/stdio:\s*\['ignore',\s*'ignore',\s*'inherit'\]|stdio:\s*'ignore'/);
    }
    // Steps (mutating or gate) go through `run`/`spawnStep`. The only raw children publish-public.mjs may keep are
    // one-line read-only git queries whose options are inlined: anything with its options in a variable could
    // quietly inherit `stdio: 'inherit'`, so it has to go through spawnStep (which also logs a failure).
    expect(releasePipeline, 'release.mjs must not run a pipeline step outside run()').not.toMatch(/execFileSync\(/);
    const rawCalls = [...publishPipeline.matchAll(/execFileSync\(.*$/gm)].map((m) => m[0]);
    expect(rawCalls.length, 'the read-only queries are the only raw children').toBeGreaterThan(0);
    for (const call of rawCalls) {
      expect(call, 'publish-public.mjs may only pipe-capture read-only queries').toMatch(/stdio: \['ignore', ['"]pipe['"], ['"]pipe['"]\]/);
      expect(call, 'a step must not be spawned here').not.toMatch(/\['(add|commit|fetch|reset|push|archive|init)'/);
    }
    expect(publishPipeline, 'publish-public.mjs probes such as `git archive` must fail through the log').toMatch(/if \(archive\.status !== 0\) \{\s*throw failStep\(/);
    // release.mjs: the log is written inside the runner, from the synchronous spawn result, before the throw.
    const runner = releaseSrc.slice(releaseSrc.indexOf('function spawnLogged('), releaseSrc.indexOf('const run = ('));
    expect(runner.indexOf('writeFailureLog({'), 'the log must come from the sync spawn result').toBeGreaterThan(runner.indexOf('spawnSync('));
    expect(runner, 'the log must carry the command, exit code and signal').toMatch(/command: display,[\s\S]*code, signal,/);
    const writer = releaseSrc.slice(releaseSrc.indexOf('function writeFailureLog('), releaseSrc.indexOf('/** Failure message'));
    expect(writer).toContain('head sha  : ${headShaOf(root)');
    expect(writer).toContain('endedAt.toISOString()');
    expect(writer, 'the log path is <stamp>-<step>.log under the log root').toContain('join(LOG_DIR, `${base}.log`)');
    expect(releaseSrc).toMatch(/const LOG_DIR = process\.env\.BERRY_RELEASE_LOG_DIR\?\.trim\(\) \|\| join\(homedir\(\), '\.dsh', 'berrycode-release-logs'\);/);
  });

  // 审计 9 项的中风险日志加固：6a/7/8/9 各带一条反向断言（删掉实现必须变红）。
  itWithPrivateTree('6a. release.mjs failure log (1): >50 entries are pruned to the newest 50 by mtime, and the log dir is created quietly', async () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const src = readFileSync(RELEASE_SCRIPT_PATH, 'utf8');
    const writer = src.slice(src.indexOf('function writeFailureLog('), src.indexOf('/** Failure message'));
    expect(writer, 'the writer must prune the log directory before writing').toContain('rotateLogDir(LOG_DIR, { exclude: basename(file) })');
    expect(src, 'the cap is 50').toMatch(/const LOG_DIR_MAX_ENTRIES = 50;/);

    const root = mkdtempSync(join(tmpdir(), 'berry-log-rotate-'));
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    // Four levels deep and absent: the first write must create it quietly (no throw, no placeholder file).
    const logDir = join(root, 'deep', 'nested', 'logs', 'berry');
    const savedLog = process.env.BERRY_RELEASE_LOG_DIR;
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    process.env.BERRY_RELEASE_LOG_DIR = logDir;
    process.env.HOME = home;
    try {
      const mod = await loadReleaseLogModule(root);
      expect(mod.RELEASE_LOG_DIR, 'the temp log root must win over the real ~/.dsh').toBe(logDir);
      expect(mod.LOG_DIR_MAX_ENTRIES, 'the rotation cap is 50').toBe(50);
      expect(existsSync(logDir), 'loading the module must not create the log directory').toBe(false);

      expect(mod.rotateLogDir(logDir), 'rotating an absent directory creates it quietly').toEqual({ pruned: 0, failed: 0 });
      expect(existsSync(logDir), 'the directory exists after a quiet rotation').toBe(true);
      rmSync(logDir, { recursive: true, force: true });

      const base = Date.now() - 3_600_000;
      for (let i = 0; i < 55; i += 1) seedLog(logDir, `old-${String(i).padStart(2, '0')}`, base + i * 1000);
      const before = readdirSync(logDir).sort();
      expect(before).toHaveLength(55);
      const written = writeSyntheticLog(mod, root, 'after-rotation', 'rotation probe output');
      expect(written).toBeTruthy();
      const after = readdirSync(logDir).sort();
      expect(after, 'a write must leave at most 50 entries').toHaveLength(50);
      expect(after).toContain(basename(written));
      expect(readFileSync(written, 'utf8')).toContain('rotation probe output');
      // mtime order, not name order: six entries must go (55 on disk + 1 incoming − 50 kept) and they are old-00..05.
      // The incoming file also claims a slot, so the oldest five alone are not enough.
      for (const gone of before.slice(0, 6)) expect(after, `the oldest entry ${gone} must be pruned`).not.toContain(gone);
      for (const kept of before.slice(6)) expect(after, `the newer entry ${kept} must survive`).toContain(kept);

      // The exclude slot: with 50 logs already on disk, the incoming log takes the oldest slot; never exceeds the cap.
      const exact = join(root, 'exact');
      for (let i = 0; i < 50; i += 1) seedLog(exact, `e-${String(i).padStart(2, '0')}`, base + i * 1000);
      expect(namesIn(exact)).toHaveLength(50);
      expect(mod.rotateLogDir(exact, { exclude: 'incoming.log' }), 'the incoming file reserves one slot').toEqual({ pruned: 1, failed: 0 });
      expect(namesIn(exact), 'the reserved slot is the oldest log').not.toContain('20260101-000000000Z-e-00.log');
      expect(namesIn(exact)).toHaveLength(49);
      expect(mod.rotateLogDir(exact, { exclude: 'incoming.log' }), 'the directory is already inside the cap').toEqual({ pruned: 0, failed: 0 });
    } finally {
      if (savedLog === undefined) delete process.env.BERRY_RELEASE_LOG_DIR; else process.env.BERRY_RELEASE_LOG_DIR = savedLog;
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
      rmSync(root, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));

  itWithPrivateTree('7. release.mjs failure log (2): spawnLogged puts no timeout on long silent children (`gh run watch` is never killed)', async () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const src = readFileSync(RELEASE_SCRIPT_PATH, 'utf8');
    const runner = src.slice(src.indexOf('function spawnLogged('), src.indexOf('const run = ('));
    expect(runner, 'spawnLogged must keep spawning through the logged runner').toContain('spawnSync(cmd, argv, {');
    expect(runner, 'spawnLogged must not pass any timeout: a silent CI watch would be SIGTERMed mid-release').not.toMatch(/\btimeout\s*:/);
    expect(src, 'the no-timeout decision must be documented at the call site').toMatch(/没有 timeout，而且\*\*不要加\*\*/);
    expect(src, 'the only timeout left belongs to the local HEAD probe')
      .toMatch(/spawnSync\('git', \['rev-parse', 'HEAD'\][\s\S]{0,120}timeout: 10_000/);

    const root = mkdtempSync(join(tmpdir(), 'berry-log-timeout-'));
    const savedLog = process.env.BERRY_RELEASE_LOG_DIR;
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    process.env.BERRY_RELEASE_LOG_DIR = join(root, 'logs');
    process.env.HOME = join(root, 'home');
    mkdirSync(process.env.HOME, { recursive: true });
    try {
      const mod = await loadReleaseLogModule(root);
      // A child that stays silent for 3s and then exits 0 stands in for `gh run watch`: a timeout would kill it.
      const quiet = mod.spawnLogged('node', ['-e', 'setTimeout(() => process.stdout.write("watched"), 3000)'], { label: 'gh run watch' });
      // spawnLogged returns `error: null` for a green child (the field exists, it is just not an Error).
      expect(quiet.error ?? undefined, 'a silent long-running child must not fail').toBeUndefined();
      expect(quiet.status, 'the watch must run to completion').toBe(0);
      expect(quiet.stdout).toBe('watched');
      expect(existsSync(join(root, 'logs')), 'a successful watch leaves no failure log').toBe(false);
    } finally {
      if (savedLog === undefined) delete process.env.BERRY_RELEASE_LOG_DIR; else process.env.BERRY_RELEASE_LOG_DIR = savedLog;
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
      rmSync(root, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));

  itWithPrivateTree('8. release.mjs failure log (3): the written log replaces the home prefix with ~ and masks Authorization/Bearer/token values', async () => {
    expect(HAS_PRIVATE_TREE, 'release.mjs is private-only; run this in the private tree').toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'berry-log-redact-'));
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const logDir = join(root, 'logs');
    const savedLog = process.env.BERRY_RELEASE_LOG_DIR;
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    process.env.BERRY_RELEASE_LOG_DIR = logDir;
    process.env.HOME = home;
    try {
      const mod = await loadReleaseLogModule(root);
      const token = `ghp_${'Q'.repeat(30)}`;
      const stdout = [
        `trace ${home}/Documents/code/secret-project/main.ts:12`,
        'curl -H "Authorization: Bearer BEA-RER-VALUE-123" https://api.example.invalid/runs',
        'x-access-token: SECRET-XACCESS-999',
        'NPM_TOKEN=NPM-SECRET-777',
        'remote https://bob:PASS-WORD-42@github.com/miuiadmin/dsh-berrycode',
        token,
      ].join('\n');
      const stderr = `stderr at ${home}/x/err.log\nAuthorization: token STDERR-TOK-1`;
      const written = writeSyntheticLog(mod, root, 'redacted-step', stdout, stderr);
      expect(written).toBeTruthy();
      const text = readFileSync(written, 'utf8');
      for (const secret of [home, 'BEA-RER-VALUE-123', 'SECRET-XACCESS-999', 'NPM-SECRET-777', 'PASS-WORD-42', token, 'STDERR-TOK-1']) {
        expect(text, `the log must not contain ${secret}`).not.toContain(secret);
      }
      expect(text).toContain('trace ~/Documents/code/secret-project/main.ts:12');
      // Readability is part of the contract: the command, the exit code and the step name survive.
      expect(text).toMatch(/^command   : node -e selftest$/m);
      expect(text).toMatch(/^exit code : 3$/m);
      expect(text).toContain('# berrycode release failure log — step "redacted-step"');
      expect(text).toContain('Bearer ***');
      // The redactor itself: the same rules, callable without touching disk; the token VALUE is masked, the word stays.
      expect(mod.redactLogText(`${home}/a ${home}/b`)).toBe('~/a ~/b');
      expect(mod.redactLogText('Authorization: Bearer abc')).toContain('Bearer ***');
      expect(mod.redactLogText('token=abc123')).toContain('token=***');
    } finally {
      if (savedLog === undefined) delete process.env.BERRY_RELEASE_LOG_DIR; else process.env.BERRY_RELEASE_LOG_DIR = savedLog;
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
      rmSync(root, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));

  itWithPrivateTree('9. publish-public.mjs (4): the stripped release scripts are explained where they are defined, and public-tree assertions go through the private-tree gate', () => {
    expect(HAS_PRIVATE_TREE, 'publish-public.mjs is private-only; run this in the private tree').toBe(true);
    const publisher = readFileSync(PUBLISH_SCRIPT_PATH, 'utf8');
    const boundary = readFileSync(join(REPO_ROOT, 'scripts', 'public-mirror.mjs'), 'utf8');
    // [\s\S] instead of [^\n]: this engine's [^\n] does not reliably cross a line break in a multi-line block.
    const explain = /发布脚本自身[\s\S]*?不进入公开镜像[\s\S]*?私有树判定/;
    // One sentence at the script head, one at the boundary definition: the two places a reader lands first.
    const headerEnd = publisher.indexOf(' * Usage:');
    expect(headerEnd, 'the publisher must keep its top header block').toBeGreaterThan(0);
    expect(publisher.slice(0, headerEnd), 'the publisher header must explain why stripping the script is not a contradiction').toMatch(explain);
    expect(publisher, 'step 7 is what actually removes the scripts').toMatch(/for \(const helper of \['publish-public\.mjs', 'release\.mjs', 'release-markets\.mjs'\]\)/);
    // The clarification sits in the doc comment right above the definition, so it is asserted over the whole module.
    expect(boundary, 'the PUBLISHED boundary must carry the same clarification').toMatch(explain);
    expect(PUBLIC_STRIP_PATHS, 'the release scripts are removed by step 7, not listed as strip paths').not.toContain('scripts/release.mjs');
    // The guard itself obeys it: every case that leans on the release helpers rides the private-tree gate.
    const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    expect(testSrc, 'public-tree cases must not assert on release.mjs with a bare it()').not.toMatch(/^\s*it\('.*release\.mjs/m);
    expect(testSrc, 'private-tree cases register as todo in the public mirror').toContain('HAS_PRIVATE_TREE ? it : test.todo');
  });

});
