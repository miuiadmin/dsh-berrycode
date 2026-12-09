import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { PUBLIC_STRIP_PATHS } from '../scripts/public-mirror.mjs';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, test } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
// The public mirror strips `.agents/` (see scripts/public-mirror.mjs) together with scripts/release.mjs
// and scripts/publish-public.mjs, so the release-pipeline helpers can only be probed in the private tree.
// Everything else in this file is public-safe and keeps running in the mirror; the three private-only
// cases below register as skipped `test.todo` there instead of failing `publish-public.mjs` verification.
const HAS_PRIVATE_TREE = existsSync(join(REPO_ROOT, '.agents'));
const itWithPrivateTree = HAS_PRIVATE_TREE ? it : test.todo;
const CI_WORKFLOW_PATH = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const RELEASE_WORKFLOW_PATH = join(REPO_ROOT, '.github', 'workflows', 'release.yml');
const PACK_RELEASE_SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'pack-release.mjs');
const HOST_PKG_PATH = join(REPO_ROOT, 'packages', 'dsh-host', 'package.json');
const CLI_PKG_PATH = join(REPO_ROOT, 'packages', 'cli', 'package.json');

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
    const src = readFileSync(releaseScript, 'utf8');
    const prelude = src.slice(0, src.indexOf('// 1. 前置检查'));
    const marker = 'export { findRun, waitForRun, publishTag, revisionOf, remoteTagCommit, assertTagAvailable };';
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
    const call = (mode: string, ...rest: string[]): ProbeResult => {
      const report = join(root, 'report.json');
      rmSync(report, { force: true });
      const r = spawnSync(process.execPath, [probe, '1.0.0', mode, report, ...rest], {
        cwd: work, encoding: 'utf8', timeout: Math.round(harnessBudget(30000)),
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
    const call = (mode: string, ...rest: string[]): ProbeResult => {
      const report = join(root, 'report.json');
      rmSync(report, { force: true });
      const r = spawnSync(process.execPath, [probe, '1.0.0', mode, report, ...rest], {
        cwd: work, encoding: 'utf8', timeout: Math.round(harnessBudget(30000)),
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
        env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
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
});
