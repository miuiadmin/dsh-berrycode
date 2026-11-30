import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DSH_HOST_DIR = join(REPO_ROOT, 'packages', 'dsh-host');
const CLI_DIR = join(REPO_ROOT, 'packages', 'cli');

const EXPECTED_SKILLS = ['berry-debug', 'berry-execute', 'berry-review', 'berry-scope'] as const;
const SECRET_SCAN_ROOTS = ['packages/', 'extensions/', 'docs/', 'examples/', '.agents/'] as const;

interface NpmPackFileEntry {
  readonly path: string;
  readonly size: number;
  readonly mode: number;
}

interface NpmPackEntry {
  readonly id?: string;
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly files: readonly NpmPackFileEntry[];
  readonly entryCount: number;
}

interface SecretFinding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly snippet: string;
}

function listTrackedGitFiles(): string[] {
  const raw = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Math.round(harnessBudget(15000)),
  });
  return raw.split('\0').filter((p) => p.length > 0);
}

function countPhysicalLines(text: string): number {
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function listLeftoverStageOrLockEntries(pkgDir: string): string[] {
  return readdirSync(pkgDir)
    .filter((entry) => entry.startsWith('.lib-stage-') || entry === '.lib-publish.lock')
    .sort();
}

function runNpmPackDryRun(pkgDir: string): {
  readonly entry: NpmPackEntry;
  readonly rawStdout: string;
  readonly rawStderr: string;
} {
  // Intentionally omit --ignore-scripts so real prepack executes and proves stdout remains strictly valid JSON.
  const proc = spawnSync('npm', ['pack', '--json', '--dry-run'], {
    cwd: pkgDir,
    encoding: 'utf8',
    timeout: Math.round(harnessBudget(30000)),
  });

  expect(proc.error, `npm pack failed to spawn in ${pkgDir}: ${String(proc.error)}`).toBeUndefined();
  expect(proc.signal, `npm pack terminated by signal in ${pkgDir}`).toBeNull();
  expect(proc.status, `npm pack exited non-zero in ${pkgDir}:\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`).toBe(0);

  let parsed: unknown;
  expect(() => {
    parsed = JSON.parse(proc.stdout);
  }, `npm pack --json --dry-run stdout in ${pkgDir} must be strictly valid JSON:\n${proc.stdout}`).not.toThrow();

  expect(Array.isArray(parsed), `npm pack --json output in ${pkgDir} must be a JSON array`).toBe(true);
  const arr = parsed as NpmPackEntry[];
  expect(arr).toHaveLength(1);
  const entry = arr[0]!;
  expect(Array.isArray(entry.files)).toBe(true);
  expect(entry.files.length).toBe(entry.entryCount);
  expect(entry.files.length).toBeGreaterThan(0);

  return { entry, rawStdout: proc.stdout, rawStderr: proc.stderr };
}

function findForbiddenTarballPaths(paths: readonly string[]): string[] {
  const forbiddenPatterns: readonly RegExp[] = [
    /(?:^|\/)src(?:\/|$)/,
    /(?:^|\/)tests(?:\/|$)/,
    /(?:^|\/)scripts(?:\/|$)/,
    /(?:^|\/)\.lib-stage-/,
    /(?:^|\/)\.lib-publish\.lock(?:\/|$)/,
  ];
  return paths.filter((p) => forbiddenPatterns.some((re) => re.test(p)));
}

function parseYamlScalar(raw: string, lineNum: number): string | number | boolean | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('"')) {
    if (trimmed.length < 2 || !trimmed.endsWith('"')) {
      throw new Error(`Invalid YAML at line ${lineNum}: unclosed double-quoted string`);
    }
    return JSON.parse(trimmed) as string;
  }
  if (trimmed.startsWith("'")) {
    if (trimmed.length < 2 || !trimmed.endsWith("'")) {
      throw new Error(`Invalid YAML at line ${lineNum}: unclosed single-quoted string`);
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[\[{]/.test(trimmed)) {
    throw new Error(`Invalid or unsupported flow syntax in YAML at line ${lineNum}: ${trimmed}`);
  }
  return trimmed;
}

/**
 * Strict block-YAML parser supporting sequences, nested mappings, and scalars
 * (rejects tab indentation, malformed lines, unclosed quotes, and duplicate mapping keys).
 */
function parseStrictBlockYaml(source: string): unknown {
  const rawLines = source.replace(/\r\n/g, '\n').split('\n');
  const lines: { readonly indent: number; readonly text: string; readonly lineNum: number }[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    const lineNum = i + 1;
    if (/^\s*$/.test(raw) || /^\s*#/.test(raw)) continue;
    const indentMatch = /^( *)/.exec(raw)!;
    const indent = indentMatch[1]!.length;
    if (raw.slice(indent).startsWith('\t')) {
      throw new Error(`Invalid YAML at line ${lineNum}: tab indentation is forbidden`);
    }
    lines.push({ indent, text: raw.slice(indent), lineNum });
  }

  if (lines.length === 0) {
    throw new Error('YAML document is empty');
  }

  let cursor = 0;

  const parseNode = (expectedIndent: number): unknown => {
    const head = lines[cursor];
    if (!head || head.indent !== expectedIndent) {
      throw new Error(`Invalid YAML indentation at line ${head?.lineNum ?? 'EOF'}`);
    }
    if (head.text === '-' || head.text.startsWith('- ')) {
      return parseSequence(expectedIndent);
    }
    return parseMapping(expectedIndent);
  };

  const parseMappingEntry = (
    text: string,
    lineNum: number,
    entryIndent: number,
    target: Record<string, unknown>,
  ): void => {
    const m = /^([A-Za-z0-9_.-]+)\s*:(?:\s+(.*))?$/.exec(text);
    if (!m) {
      throw new Error(`Invalid YAML mapping entry at line ${lineNum}: ${text}`);
    }
    const key = m[1]!;
    if (Object.prototype.hasOwnProperty.call(target, key)) {
      throw new Error(`Duplicate YAML mapping key "${key}" at line ${lineNum}`);
    }
    const rest = m[2];
    if (rest !== undefined && rest.trim().length > 0) {
      target[key] = parseYamlScalar(rest, lineNum);
    } else {
      const next = lines[cursor];
      if (!next || next.indent <= entryIndent) {
        target[key] = null;
      } else {
        target[key] = parseNode(next.indent);
      }
    }
  };

  const parseMapping = (baseIndent: number): Record<string, unknown> => {
    const obj: Record<string, unknown> = {};
    while (cursor < lines.length && lines[cursor]!.indent === baseIndent) {
      const cur = lines[cursor]!;
      if (cur.text === '-' || cur.text.startsWith('- ')) {
        throw new Error(`Unexpected sequence item inside mapping at line ${cur.lineNum}`);
      }
      cursor++;
      parseMappingEntry(cur.text, cur.lineNum, baseIndent, obj);
    }
    return obj;
  };

  const parseSequence = (baseIndent: number): unknown[] => {
    const arr: unknown[] = [];
    while (cursor < lines.length && lines[cursor]!.indent === baseIndent) {
      const cur = lines[cursor]!;
      if (cur.text !== '-' && !cur.text.startsWith('- ')) {
        throw new Error(`Expected sequence item "-" at line ${cur.lineNum}`);
      }
      cursor++;
      const rest = cur.text === '-' ? '' : cur.text.slice(2).trim();
      if (rest.length === 0) {
        const next = lines[cursor];
        if (!next || next.indent <= baseIndent) {
          arr.push(null);
        } else {
          arr.push(parseNode(next.indent));
        }
      } else if (/^[A-Za-z0-9_.-]+\s*:/.test(rest)) {
        const itemIndent = baseIndent + 2;
        const itemObj: Record<string, unknown> = {};
        parseMappingEntry(rest, cur.lineNum, itemIndent, itemObj);
        while (cursor < lines.length && lines[cursor]!.indent === itemIndent) {
          const sibling = lines[cursor]!;
          if (sibling.text === '-' || sibling.text.startsWith('- ')) {
            throw new Error(`Unexpected sequence item inside mapping item at line ${sibling.lineNum}`);
          }
          cursor++;
          parseMappingEntry(sibling.text, sibling.lineNum, itemIndent, itemObj);
        }
        arr.push(itemObj);
      } else {
        arr.push(parseYamlScalar(rest, cur.lineNum));
      }
    }
    return arr;
  };

  const root = parseNode(lines[0]!.indent);
  if (cursor !== lines.length) {
    throw new Error(`Unexpected trailing YAML content at line ${lines[cursor]!.lineNum}`);
  }
  return root;
}

function parseSkillFrontmatter(source: string, fileLabel: string): {
  readonly fields: Record<string, unknown>;
  readonly body: string;
  readonly lineCount: number;
} {
  const normalized = source.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  expect(lines[0], `${fileLabel} must start with YAML frontmatter "---"`).toBe('---');

  const closeIdx = lines.indexOf('---', 1);
  expect(closeIdx, `${fileLabel} must close YAML frontmatter with "---"`).toBeGreaterThan(1);

  const fmText = lines.slice(1, closeIdx).join('\n');
  const parsed = parseStrictBlockYaml(fmText);
  expect(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), `${fileLabel} frontmatter must be a YAML mapping`).toBe(true);

  const body = lines.slice(closeIdx + 1).join('\n').trim();
  return {
    fields: parsed as Record<string, unknown>,
    body,
    lineCount: countPhysicalLines(source),
  };
}

const TEST_FILE_RE = /(?:^|\/)(?:tests|__tests__)\/|\.(?:test|spec)\.[^/]+$/i;
const PRIVATE_KEY_HEADER_RE = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/;
const REAL_PEM_BODY_RE = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----\r?\n(?:[A-Za-z0-9+/]{60,}=*\r?\n){2,}/;
const AWS_ACCESS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const GITHUB_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g;
const GITLAB_PAT_RE = /\bglpat-[0-9A-Za-z_-]{20,}\b/g;
const OPENAI_KEY_RE = /\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{20,}\b/g;

function isSyntheticDemoOrSelftestFixture(relPath: string, lineText: string, fullContent: string): boolean {
  if (relPath === 'packages/engines/src/selftest.ts' && lineText.includes('SECRET_EXPOSURE')) {
    return true;
  }
  if (relPath.startsWith('examples/')) {
    if (/(?:DEMO|Demo|FUZZ|fuzz|t1-secret-blocked|\$\{)/.test(lineText)) {
      return true;
    }
    if (lineText.includes('DEMO_PEM') || (fullContent.includes('DEMO_PEM_BLOCK') && /DemoCrashRecoverySecretPayload/.test(fullContent))) {
      return true;
    }
  }
  return false;
}

function scanTextForLiveSecrets(relPath: string, content: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const isTestFile = TEST_FILE_RE.test(relPath);

  // 1. Multi-line real PEM private key body: zero tolerance across every file (including tests & examples).
  const realPemMatch = REAL_PEM_BODY_RE.exec(content);
  if (realPemMatch) {
    const line = content.slice(0, realPemMatch.index).split('\n').length;
    findings.push({
      file: relPath,
      line,
      rule: 'REAL_PEM_PRIVATE_KEY_BODY',
      snippet: realPemMatch[0].split('\n')[0]!,
    });
  }

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i]!;
    const lineNum = i + 1;

    // 2. Private key headers outside test files, redaction regexes, and recognized synthetic selftest/demo fixtures.
    if (!isTestFile && PRIVATE_KEY_HEADER_RE.test(lineText)) {
      const isRegexLiteral = /\/[^\n]*-----BEGIN [^\n]*PRIVATE KEY-----[^\n]*\/[gimsuvy]*/.test(lineText);
      const isAssertionOnly = /\bassert\.[A-Za-z]+\(/.test(lineText) || /\bexpect\(/.test(lineText);
      if (!isRegexLiteral && !isAssertionOnly && !isSyntheticDemoOrSelftestFixture(relPath, lineText, content)) {
        findings.push({
          file: relPath,
          line: lineNum,
          rule: 'PRIVATE_KEY_HEADER',
          snippet: lineText.trim().slice(0, 120),
        });
      }
    }

    // 3. AWS access key IDs: forbidden outside tests; even inside tests only the AWS doc example is permitted.
    for (const m of lineText.matchAll(AWS_ACCESS_KEY_RE)) {
      const token = m[0];
      if (!isTestFile || token !== 'AKIAIOSFODNN7EXAMPLE') {
        findings.push({
          file: relPath,
          line: lineNum,
          rule: 'AWS_ACCESS_KEY_ID',
          snippet: token,
        });
      }
    }

    // 4. GitHub tokens outside test files.
    if (!isTestFile) {
      for (const m of lineText.matchAll(GITHUB_TOKEN_RE)) {
        findings.push({
          file: relPath,
          line: lineNum,
          rule: 'GITHUB_TOKEN',
          snippet: m[0].slice(0, 12) + '...',
        });
      }
    }

    // 5. High-confidence cloud/SaaS tokens (Google API, Slack, GitLab): zero tolerance everywhere.
    for (const [re, rule] of [
      [GOOGLE_API_KEY_RE, 'GOOGLE_API_KEY'],
      [SLACK_TOKEN_RE, 'SLACK_TOKEN'],
      [GITLAB_PAT_RE, 'GITLAB_PAT'],
    ] as const) {
      for (const m of lineText.matchAll(re)) {
        findings.push({
          file: relPath,
          line: lineNum,
          rule,
          snippet: m[0].slice(0, 12) + '...',
        });
      }
    }

    // 6. Live sk- API keys outside test files and recognized synthetic demo fixtures / CSS class names.
    if (!isTestFile) {
      for (const m of lineText.matchAll(OPENAI_KEY_RE)) {
        const token = m[0];
        if (token.startsWith('sk-skeleton-')) continue;
        if (isSyntheticDemoOrSelftestFixture(relPath, lineText, content)) continue;
        findings.push({
          file: relPath,
          line: lineNum,
          rule: 'OPENAI_STYLE_SECRET_KEY',
          snippet: token.slice(0, 10) + '...',
        });
      }
    }
  }

  return findings;
}

describe('Repository Hygiene, Dual Tarball Publishability & Secret Audit', () => {
  it('1. Tracked Git Tree Hygiene: zero build artifacts, staging/lock dirs, local DBs, or credential files; MIT LICENSE present', () => {
    const trackedFiles = listTrackedGitFiles();
    expect(trackedFiles.length).toBeGreaterThan(0);

    const buildArtifacts = trackedFiles.filter((p) => /^packages\/[^/]+\/lib(?:\/|$)/.test(p));
    expect(buildArtifacts, `Tracked build artifacts under packages/*/lib/: ${buildArtifacts.join(', ')}`).toEqual([]);

    const stageOrLockDirs = trackedFiles.filter(
      (p) =>
        /^packages\/[^/]+\/\.lib-stage-/.test(p) ||
        /^packages\/[^/]+\/\.lib-publish\.lock(?:\/|$)/.test(p),
    );
    expect(stageOrLockDirs, `Tracked staging/lock paths: ${stageOrLockDirs.join(', ')}`).toEqual([]);

    const localDatabases = trackedFiles.filter((p) => /\.db(?:-wal|-shm)?$/i.test(p));
    expect(localDatabases, `Tracked local database files: ${localDatabases.join(', ')}`).toEqual([]);

    const credentialFiles = trackedFiles.filter((p) => {
      const base = basename(p);
      return (
        base === '.env' ||
        base.startsWith('.env.') ||
        base === 'USER-TOKEN.txt' ||
        base.endsWith('.pem') ||
        base === 'id_rsa' ||
        base === 'id_ed25519'
      );
    });
    expect(credentialFiles, `Tracked credential files: ${credentialFiles.join(', ')}`).toEqual([]);

    expect(trackedFiles).toContain('LICENSE');
    const licensePath = join(REPO_ROOT, 'LICENSE');
    expect(existsSync(licensePath)).toBe(true);
    const licenseText = readFileSync(licensePath, 'utf8');
    expect(licenseText).toContain('MIT License');
  });

  it(
    '2. Dual npm pack --json --dry-run: real prepack preserves strict JSON stdout and tarball allowlist purity for packages/dsh-host and packages/cli',
    () => {
      // A) packages/dsh-host (dsh-berrycode)
      const hostPack = runNpmPackDryRun(DSH_HOST_DIR);
      expect(hostPack.entry.name).toBe('dsh-berrycode');
      expect(hostPack.rawStderr).toContain('prepack');

      const hostPaths = hostPack.entry.files.map((f) => f.path);
      const hostPathSet = new Set(hostPaths);

      for (const required of [
        'package.json',
        'cordis.patch.yml',
        'screenshots.json',
        'lib/index.js',
        'lib/client.js',
        ...EXPECTED_SKILLS.map((skill) => `skills/${skill}/SKILL.md`),
      ]) {
        expect(hostPathSet.has(required), `dsh-berrycode tarball missing required file: ${required}`).toBe(true);
      }

      expect(
        findForbiddenTarballPaths(hostPaths),
        `dsh-berrycode tarball leaked forbidden paths: ${findForbiddenTarballPaths(hostPaths).join(', ')}`,
      ).toEqual([]);

      const unexpectedHostPaths = hostPaths.filter(
        (p) =>
          p !== 'package.json' &&
          p !== 'cordis.patch.yml' &&
          p !== 'screenshots.json' &&
          !p.startsWith('lib/') &&
          !p.startsWith('skills/'),
      );
      expect(unexpectedHostPaths, `dsh-berrycode tarball contains non-allowlisted paths: ${unexpectedHostPaths.join(', ')}`).toEqual([]);
      // B) packages/cli (@berrycode/cli)
      const cliPack = runNpmPackDryRun(CLI_DIR);
      expect(cliPack.entry.name).toBe('@berrycode/cli');
      expect(cliPack.rawStderr).toContain('prepack');

      const cliPaths = cliPack.entry.files.map((f) => f.path);
      const cliPathSet = new Set(cliPaths);

      expect(cliPathSet.has('package.json'), '@berrycode/cli tarball missing package.json').toBe(true);
      expect(cliPathSet.has('lib/bin.js'), '@berrycode/cli tarball missing lib/bin.js').toBe(true);

      const cliLazyChunks = cliPaths.filter((p) => p.startsWith('lib/') && p.endsWith('.js') && p !== 'lib/bin.js');
      expect(cliLazyChunks.length, '@berrycode/cli tarball must contain lazy JS chunks under lib/').toBeGreaterThan(0);

      // Confirm at least one packed lazy chunk is dynamically imported from lib/bin.js
      const cliBinSource = readFileSync(join(CLI_DIR, 'lib', 'bin.js'), 'utf8');
      const referencedChunks = cliLazyChunks.filter((chunkPath) => {
        const chunkFile = basename(chunkPath);
        return cliBinSource.includes(`./${chunkFile}`);
      });
      expect(referencedChunks.length, 'lib/bin.js must reference at least one packed lazy chunk').toBeGreaterThan(0);

      expect(
        findForbiddenTarballPaths(cliPaths),
        `@berrycode/cli tarball leaked forbidden paths: ${findForbiddenTarballPaths(cliPaths).join(', ')}`,
      ).toEqual([]);

      const unexpectedCliPaths = cliPaths.filter((p) => p !== 'package.json' && !p.startsWith('lib/'));
      expect(unexpectedCliPaths, `@berrycode/cli tarball contains non-allowlisted paths: ${unexpectedCliPaths.join(', ')}`).toEqual([]);
  }, Math.round(harnessBudget(30000)));

  it('3. Cordis Patch & 4-Skill Tarball Parity: valid cordis.patch.yml registration and 4 SKILL.md frontmatter/line budgets', () => {
    const patchPath = join(DSH_HOST_DIR, 'cordis.patch.yml');
    expect(existsSync(patchPath)).toBe(true);
    const patchRaw = readFileSync(patchPath, 'utf8');

    let parsedPatch: unknown;
    expect(() => {
      parsedPatch = parseStrictBlockYaml(patchRaw);
    }, `packages/dsh-host/cordis.patch.yml must be valid YAML:\n${patchRaw}`).not.toThrow();

    expect(Array.isArray(parsedPatch)).toBe(true);
    const patchOps = parsedPatch as { readonly insert?: readonly { readonly id?: unknown; readonly name?: unknown }[] }[];
    expect(patchOps.length).toBeGreaterThan(0);

    const registeredPlugins = patchOps.flatMap((op) => (Array.isArray(op.insert) ? op.insert : []));
    expect(registeredPlugins).toContainEqual({ id: 'dsh-berrycode', name: 'dsh-berrycode' });

    // Confirm manifest wiring for cordis.patch.yml & skills/
    const hostPkg = JSON.parse(readFileSync(join(DSH_HOST_DIR, 'package.json'), 'utf8')) as {
      readonly files?: readonly string[];
      readonly dsh?: { readonly bundle?: { readonly patch?: string } };
    };
    expect(hostPkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml');
    expect(hostPkg.files ?? []).toContain('cordis.patch.yml');
    expect((hostPkg.files ?? []).some((f) => f === 'skills' || f === 'skills/')).toBe(true);

    // Confirm exact 4 skills on disk, tracked in git, valid YAML frontmatter, and <= 120 lines each
    const skillsRoot = join(DSH_HOST_DIR, 'skills');
    const skillDirs = readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(skillDirs).toEqual([...EXPECTED_SKILLS]);

    const trackedSet = new Set(listTrackedGitFiles());
    expect(trackedSet.has('packages/dsh-host/cordis.patch.yml')).toBe(true);

    for (const skillName of EXPECTED_SKILLS) {
      const relSkillPath = `packages/dsh-host/skills/${skillName}/SKILL.md`;
      expect(trackedSet.has(relSkillPath), `${relSkillPath} must be tracked in git`).toBe(true);

      const absSkillPath = join(REPO_ROOT, relSkillPath);
      expect(existsSync(absSkillPath)).toBe(true);
      const raw = readFileSync(absSkillPath, 'utf8');
      const { fields, body, lineCount } = parseSkillFrontmatter(raw, relSkillPath);

      expect(typeof fields.name, `${relSkillPath} frontmatter.name must be a string`).toBe('string');
      expect((fields.name as string).trim()).toBe(skillName);

      expect(typeof fields.description, `${relSkillPath} frontmatter.description must be a string`).toBe('string');
      expect((fields.description as string).trim().length, `${relSkillPath} frontmatter.description must be non-empty`).toBeGreaterThan(0);

      expect(body.length, `${relSkillPath} markdown body must be non-empty`).toBeGreaterThan(0);
      expect(lineCount, `${relSkillPath} must be > 0 lines`).toBeGreaterThan(0);
      expect(lineCount, `${relSkillPath} (${lineCount} lines) exceeded 120-line budget`).toBeLessThanOrEqual(120);
    }
  });

  it('4. Secret Scan Across All Tracked Source & Doc Files: zero leaked live credentials across packages/, extensions/, docs/, examples/, and .agents/', () => {
    // Self-check: prove the scanner actually detects real leaked patterns while ignoring redaction regexes.
    const synthPemHeader = `const leaked = "-----BEGIN RSA ${'PRIVATE KEY-----'}";`;
    const synthAwsKey = `const awsKey = "${'AKIA'}REALLEAKEDKEY123";`;
    const synthGithubToken = `const gh = "${'ghp_'}AbCdEfGhIjKlMnOpQrSt1234";`;
    const redactionRegexLine = `const re = /-----BEGIN [A-Z0-9 ]*${'PRIVATE KEY-----'}/g;`;

    expect(scanTextForLiveSecrets('packages/core/src/leaked.ts', synthPemHeader).map((f) => f.rule)).toContain('PRIVATE_KEY_HEADER');
    expect(scanTextForLiveSecrets('packages/core/src/leaked.ts', synthAwsKey).map((f) => f.rule)).toContain('AWS_ACCESS_KEY_ID');
    expect(scanTextForLiveSecrets('docs/leaked.md', synthGithubToken).map((f) => f.rule)).toContain('GITHUB_TOKEN');
    expect(scanTextForLiveSecrets('packages/engines/src/forensics.ts', redactionRegexLine)).toEqual([]);

    const trackedFiles = listTrackedGitFiles();
    const activeScanRoots = SECRET_SCAN_ROOTS.filter((root) => root !== '.agents/' || existsSync(join(REPO_ROOT, '.agents')));
    const targetFiles = trackedFiles.filter((p) => activeScanRoots.some((root) => p.startsWith(root)));

    for (const root of activeScanRoots) {
      const count = targetFiles.filter((p) => p.startsWith(root)).length;
      expect(count, `Expected tracked files under ${root} to be scanned`).toBeGreaterThan(0);
    }

    const findings: SecretFinding[] = [];
    for (const relPath of targetFiles) {
      const absPath = join(REPO_ROOT, relPath);
      if (!existsSync(absPath)) continue;
      // Skip symlinks (e.g. .claude/skills) — only scan regular tracked files.
      if (!lstatSync(absPath).isFile()) continue;
      const buf = readFileSync(absPath);
      if (buf.includes(0)) continue;
      const text = buf.toString('utf8');
      findings.push(...scanTextForLiveSecrets(relPath, text));
    }

    expect(
      findings,
      `Detected potential leaked live secrets:\n${findings.map((f) => `${f.file}:${f.line} [${f.rule}] ${f.snippet}`).join('\n')}`,
    ).toEqual([]);
  });
});
