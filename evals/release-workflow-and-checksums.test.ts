import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { PUBLIC_STRIP_PATHS } from '../scripts/public-mirror.mjs';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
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

    // (i) publish must depend on verify, and verify must be unconditional (no if / no continue-on-error).
    const releaseLines = releaseRaw.split(/\r?\n/);
    const needsLine = releaseLines.find((l) => /^\s+needs:\s*\[?\s*verify/.test(l));
    expect(needsLine, 'release job must declare `needs: [verify]` so a red verify leg blocks publishing').toBeTruthy();
    expect(
      // job 级 if 的缩进与 needs: 相同（4 空格）；步骤级 if 更深，属合法用法（reuse 判定）。
      /^ {4}if:/m.test(releaseRaw.slice(0, releaseRaw.indexOf('needs: [verify]'))),
      'the verify job must not carry a job-level if; a skipped verify leg would publish untested code',
    ).toBe(false);
    expect(releaseRaw, 'no job may set continue-on-error, which would let a red leg pass').not.toMatch(/^\s*continue-on-error:\s*true/m);
    expect(releaseRaw, 'verify must not use fail-fast, so one shard failure cannot mask another').toMatch(/fail-fast:\s*false/);

    // (ii) matrix completeness: parse the include: entries, so dropping a shard cannot hide behind a
    // stray mention of its name elsewhere in the file (this assertion is what makes a dropped shard RED).
    const matrixTiers = [...releaseRaw.matchAll(/^\s*-\s*tier:\s*([a-z-]+)\s*$/gm)].map((m) => m[1]!);
    expect(
      [...matrixTiers].sort(),
      'release.yml verify matrix must be exactly the three tiers; dropping a shard would leave it untested',
    ).toEqual(['fast', 'heavy-a', 'heavy-b']);
    // 反向：CI 的三个 job 也必须都在（job 定义行，而非注释里的字样）。
    const ciJobs = [...ciRaw.matchAll(/^ {2}([a-z][a-z0-9-]*):\s*$/gm)].map((m) => m[1]!);
    for (const job of ['fast', 'heavy-a', 'heavy-b']) {
      expect(ciJobs, `ci.yml must define a job named ${job}`).toContain(job);
    }

    // (iii) fork policy: fast gets 4, heavy shards must NOT get a fork override (Wave 108 cost +100s on CI).
    const ciTierSteps = [...ciRaw.matchAll(/BERRY_TEST_TIER:\s*([a-z-]+)[\s\S]{0,400}?BERRY_TEST_FORKS:\s*'?(\d+)'?/g)].map(
      (m) => ({ tier: m[1]!, forks: m[2]! }),
    );
    expect(ciTierSteps.length, 'ci.yml must bind BERRY_TEST_FORKS next to a tier').toBeGreaterThan(0);
    expect(
      ciTierSteps.filter((s) => s.tier.startsWith('heavy')),
      'heavy shards must not override forks; the Wave 108 measurement showed 3 forks costs +100s',
    ).toEqual([]);
    expect(
      ciTierSteps.find((s) => s.tier === 'fast')?.forks,
      'the fast leg must keep the 4-fork override, which CI measured as a genuine win',
    ).toBe('4');

    // (iv) ablation placement: it must be reachable from the fast tier only.
    const ablationGuards = [...ciRaw.matchAll(/([\s\S]{0,600}?)run:\s*pnpm run test:ablation/g)].map((m) => m[1] ?? '');
    expect(ablationGuards.length, 'ci.yml must run the ablation suite').toBeGreaterThan(0);
    for (const guard of ablationGuards) {
      // 该步骤必须与 fast 层同处一个 job：要么同 job 的测试步骤注入 tier=fast，要么显式条件限定 fast。
      const stepIndex = ciRaw.indexOf('run: pnpm run test:ablation');
      const jobStart = ciRaw.lastIndexOf('\n  fast:', stepIndex) > ciRaw.lastIndexOf('\n  heavy-a:', stepIndex) ? 'fast' : 'other';
      expect(
        jobStart === 'fast' || /matrix\.tier == 'fast'/.test(guard),
        'the ablation step must live in the fast job, or be explicitly gated to the fast tier',
      ).toBe(true);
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
    if (existsSync(join(REPO_ROOT, '.agents'))) {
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
});
