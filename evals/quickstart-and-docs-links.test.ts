import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readDemoCatalog } from './helpers/demo-catalog.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const VERIFIED_DOCS = [
  'README.md',
  'README.en.md',
  'examples/README.md',
  'docs/ARCHITECTURE.md',
  'docs/ULTRACODE_SPEC.md',
] as const;

const EXPECTED_CLI_SUBCOMMANDS = [
  'check',
  'status',
  'debt',
  'rollback',
  'selftest',
  'export',
  'migrate',
  'auth-token',
] as const;

interface RelativeMarkdownLink {
  readonly line: number;
  readonly rawTarget: string;
  readonly pathPart: string;
}

/**
 * Mask inline code spans (matching equal-length backtick fences) with spaces of the
 * same length so `[`AGENTS.md`](./AGENTS.md)` remains a valid Markdown link while
 * code-literal examples like `` `[label](target)` `` are ignored.
 */
function maskInlineCode(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let tickLen = 1;
      while (i + tickLen < line.length && line[i + tickLen] === '`') tickLen += 1;
      const closer = '`'.repeat(tickLen);
      const closeIdx = line.indexOf(closer, i + tickLen);
      if (closeIdx !== -1) {
        const spanLen = closeIdx + tickLen - i;
        out += ' '.repeat(spanLen);
        i += spanLen;
        continue;
      }
      out += line.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    out += line[i];
    i += 1;
  }
  return out;
}

function extractRelativeMarkdownLinks(markdownText: string): RelativeMarkdownLink[] {
  const lines = markdownText.split(/\r?\n/);
  const links: RelativeMarkdownLink[] = [];

  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? '';
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1];
      const char = marker[0] as '`' | '~';
      if (activeFenceChar === null) {
        activeFenceChar = char;
        activeFenceLen = marker.length;
        continue;
      }
      if (char === activeFenceChar && marker.length >= activeFenceLen && /^\s*$/.test(line.slice(fenceMatch[0].length))) {
        activeFenceChar = null;
        activeFenceLen = 0;
        continue;
      }
    }
    if (activeFenceChar !== null) continue;

    const masked = maskInlineCode(line);
    if (!masked.includes('](')) continue;

    const linkRe = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
    for (const match of masked.matchAll(linkRe)) {
      let target = (match[1] ?? '').trim();
      if (!target) continue;

      if (target.startsWith('<') && target.endsWith('>')) {
        target = target.slice(1, -1).trim();
      } else {
        // Strip optional CommonMark link title (e.g. `./foo.md "Title"`)
        const spaceIdx = target.search(/\s/);
        if (spaceIdx !== -1) target = target.slice(0, spaceIdx);
      }

      if (
        !target ||
        target.startsWith('#') ||
        target.startsWith('//') ||
        /^https?:\/\//i.test(target) ||
        /^mailto:/i.test(target)
      ) {
        continue;
      }

      const withoutFragment = (target.split('#')[0] ?? '').split('?')[0] ?? '';
      if (!withoutFragment) continue;

      let decodedPath = withoutFragment;
      try {
        decodedPath = decodeURIComponent(withoutFragment);
      } catch {
        // Keep raw path when not valid percent-encoding
      }

      links.push({
        line: idx + 1,
        rawTarget: target,
        pathPart: decodedPath,
      });
    }
  }

  return links;
}

function extractPnpmRunScripts(markdownText: string): string[] {
  const scripts = new Set<string>();
  const re = /\bpnpm\s+run\s+([A-Za-z0-9:_-]+)/g;
  for (const match of markdownText.matchAll(re)) {
    const name = match[1];
    if (name) scripts.add(name);
  }
  return [...scripts].sort();
}

function extractDemoScriptRefs(markdownText: string, requireExamplesPrefix: boolean): string[] {
  const refs = new Set<string>();
  const re = requireExamplesPrefix
    ? /\bexamples\/(run-[a-z0-9-]+\.mjs)\b/g
    : /(?:(?:\.\/)?examples\/|\.\/|\b)(run-[a-z0-9-]+\.mjs)\b/g;
  for (const match of markdownText.matchAll(re)) {
    const fileName = match[1];
    if (fileName) refs.add(`examples/${fileName}`);
  }
  return [...refs].sort();
}

describe('Developer Quickstart, Script References & Docs Link Integrity', () => {
  it('1. Relative Markdown Link Integrity: 100% of relative [label](target) links across all 4 docs resolve on disk', () => {
    const brokenLinks: string[] = [];
    let totalChecked = 0;

    for (const relDoc of VERIFIED_DOCS) {
      const absDoc = join(REPO_ROOT, relDoc);
      expect(existsSync(absDoc), `Document must exist: ${relDoc}`).toBe(true);

      const content = readFileSync(absDoc, 'utf8');
      const links = extractRelativeMarkdownLinks(content);
      expect(links.length, `${relDoc} must contain at least one relative Markdown link`).toBeGreaterThan(0);

      const docDir = dirname(absDoc);
      for (const link of links) {
        totalChecked += 1;
        const resolved = resolve(docDir, link.pathPart);
        if (!existsSync(resolved)) {
          brokenLinks.push(`${relDoc}:${link.line} -> (${link.rawTarget}) resolved to missing path ${resolved}`);
        }
      }
    }

    expect(totalChecked).toBeGreaterThanOrEqual(40);
    expect(brokenLinks, `Broken relative Markdown links found:\n${brokenLinks.join('\n')}`).toEqual([]);
  });

  it('2. Documented pnpm run <script> Command Parity: every referenced script exists in root package.json', () => {
    const pkgPath = join(REPO_ROOT, 'package.json');
    const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const rootScripts = pkgJson.scripts ?? {};
    expect(Object.keys(rootScripts).length).toBeGreaterThan(0);

    const entryDocs = ['README.md', 'examples/README.md'] as const;
    const missingScripts: string[] = [];
    const discoveredByDoc = new Map<string, string[]>();

    for (const relDoc of entryDocs) {
      const content = readFileSync(join(REPO_ROOT, relDoc), 'utf8');
      const referenced = extractPnpmRunScripts(content);
      expect(referenced.length, `${relDoc} must reference at least one pnpm run <script>`).toBeGreaterThan(0);
      discoveredByDoc.set(relDoc, referenced);

      for (const scriptName of referenced) {
        if (!Object.prototype.hasOwnProperty.call(rootScripts, scriptName) || !rootScripts[scriptName]?.trim()) {
          missingScripts.push(`${relDoc}: pnpm run ${scriptName}`);
        }
      }
    }

    expect(missingScripts, `Undefined pnpm run scripts in docs:\n${missingScripts.join('\n')}`).toEqual([]);
    expect(discoveredByDoc.get('README.md')).toEqual(expect.arrayContaining(['build', 'verify', 'demo:all']));
    expect(discoveredByDoc.get('examples/README.md')).toEqual(expect.arrayContaining(['build', 'demo:all']));
  });

  it('3. Documented examples/run-*.mjs Catalog Parity: README.md and examples/README.md cover 100% of the on-disk scripts with zero omissions or stale names', () => {
    const report = readDemoCatalog();
    expect(report.violations, `Demo catalog is not self-consistent:\n${report.violations.join('\n')}`).toEqual([]);
    const diskDemos = [...report.diskDemos];
    expect(diskDemos.length, 'Expected at least one examples/run-*.mjs script on disk').toBeGreaterThan(0);

    const readmeText = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
    const readmeEnText = readFileSync(join(REPO_ROOT, 'README.en.md'), 'utf8');
    const examplesReadmeText = readFileSync(join(REPO_ROOT, 'examples/README.md'), 'utf8');

    const readmeAllDemos = extractDemoScriptRefs(readmeText, false);
    const examplesReadmeDemos = extractDemoScriptRefs(examplesReadmeText, false);

    // Root README.md & README.en.md must link to examples/README.md (single source of truth for the full catalog)
    // and any explicitly cited demo script must exist on disk with zero stale names.
    expect(readmeText).toContain('examples/README.md');
    expect(readmeEnText).toContain('examples/README.md');
    for (const ref of readmeAllDemos) expect(diskDemos).toContain(ref);

    // README.md 与 examples/README.md 的并集必须覆盖磁盘上全部演示脚本，零遗漏、零过期名称
    expect([...new Set([...examplesReadmeDemos, ...readmeAllDemos])].sort()).toEqual(diskDemos);

    // Cross-check root package.json scripts["demo:all"] parity with the same on-disk files
    const pkgJson = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const demoAllScript = pkgJson.scripts?.['demo:all'] ?? '';
    const demoAllRefs = extractDemoScriptRefs(demoAllScript, true);
    expect(demoAllRefs).toEqual(diskDemos);
  });
  it('4. Strict Curia Check Across All Public Entry Docs: check-docs.mjs --strict passes with exit 0 and 告警 0 条', () => {
    const publicCheck = spawnSync(
      process.execPath,
      ['evals/fixtures/check-docs.mjs', '--strict', 'README.md', 'README.en.md', 'examples/README.md'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    expect(publicCheck.error).toBeUndefined();
    expect(publicCheck.status, `check-docs.mjs failed:\nstdout:\n${publicCheck.stdout}\nstderr:\n${publicCheck.stderr}`).toBe(0);
    expect(publicCheck.stdout).toContain('检查 3 篇');
    expect(publicCheck.stdout).toContain('告警 0 条');

    const allDocsCheck = spawnSync(
      process.execPath,
      ['evals/fixtures/check-docs.mjs', '--strict', ...VERIFIED_DOCS],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    expect(allDocsCheck.error).toBeUndefined();
    expect(allDocsCheck.status, `check-docs.mjs on verified docs failed:\nstdout:\n${allDocsCheck.stdout}\nstderr:\n${allDocsCheck.stderr}`).toBe(0);
    expect(allDocsCheck.stdout).toContain('检查 5 篇');
    expect(allDocsCheck.stdout).toContain('告警 0 条');
  });

  it('5. CLI --help & All 6 Documented Subcommands Parity: bin.js --help matches README.md and docs/ARCHITECTURE.md', () => {
    const cliBinPath = join(REPO_ROOT, 'packages/cli/lib/bin.js');
    expect(existsSync(cliBinPath), 'Compiled CLI entry packages/cli/lib/bin.js must exist').toBe(true);

    const helpRun = spawnSync(
      process.execPath,
      ['--no-warnings', 'packages/cli/lib/bin.js', '--help'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    expect(helpRun.error).toBeUndefined();
    expect(helpRun.status, `CLI --help failed:\nstdout:\n${helpRun.stdout}\nstderr:\n${helpRun.stderr}`).toBe(0);
    expect(helpRun.stderr.trim()).toBe('');
    expect(helpRun.stdout).toContain('Usage: berrycode');

    const helpSubcommands: string[] = [];
    for (const match of helpRun.stdout.matchAll(/^\s{2}([a-z][a-z0-9-]*)(?:\s|$)/gm)) {
      const cmd = match[1];
      if (cmd) helpSubcommands.push(cmd);
    }

    expect(helpSubcommands).toEqual([...EXPECTED_CLI_SUBCOMMANDS]);

    // Verify README.md documents the exact same CLI subcommands
    const readmeText = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
    const readmeCliMatch = /packages\/cli[^\n]*?`([a-z][a-z0-9-]*(?:\s*\/\s*[a-z][a-z0-9-]*)+)`/.exec(readmeText);
    expect(readmeCliMatch?.[1], 'README.md must document packages/cli subcommand list').toBeTruthy();
    const readmeSubcommands = (readmeCliMatch?.[1] ?? '').split('/').map((s) => s.trim());
    expect(readmeSubcommands).toEqual([...EXPECTED_CLI_SUBCOMMANDS]);

    // Verify docs/ARCHITECTURE.md documents the exact same CLI subcommands
    const archText = readFileSync(join(REPO_ROOT, 'docs/ARCHITECTURE.md'), 'utf8');
    const archCliMatch = /cli\/[^\n]*?([a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*){2,})/.exec(archText);
    expect(archCliMatch?.[1], 'docs/ARCHITECTURE.md must document packages/cli subcommand list').toBeTruthy();
    const archSubcommands = (archCliMatch?.[1] ?? '').split('/').map((s) => s.trim());
    expect(archSubcommands).toEqual([...EXPECTED_CLI_SUBCOMMANDS]);
  });
});
