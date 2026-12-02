/**
 * Permanent Wave-109 guard for the domain-demo contract gate
 * (`examples/lib/domain-harness.mjs#verifyDomainContract`).
 *
 * Why this exists: the 8 domain demos all route through that harness, and the
 * Wave 104 slim-down deleted their per-demo scaffolding on the promise that the
 * shared harness really enforces what a demo declares.  The highest-risk
 * failure mode of a slim-down is a *vacuous* gate: the harness keeps printing a
 * green contract line while the declaration it "verified" was empty, or matched
 * a path that is not a directory, or was tracked only in the index.
 *
 * This suite pins the five fail-closed properties that were found by mutation
 * (each one stayed green before the Wave-109 fix):
 *   1. an EMPTY declaration (`services: []` et al.) must fail, because an empty
 *      set makes every membership loop vacuous (`services=0/0` used to pass);
 *   2. a service must be a DIRECTORY — a tracked regular file such as
 *      `README.md` must not satisfy a service declaration;
 *   3. an oracle file must be tracked AND present as a non-empty regular file
 *      in the worktree, not merely staged in the index;
 *   4. tiers are checked in BOTH directions — a declared tier must have run, and
 *      a tier that ran must be declared;
 *   5. declarations are distinct ACROSS demos.  The harness verifies each
 *      declaration against its own seeded repo, so a renamed copy of a demo
 *      (`slug`/`domain` changed, everything else byte-identical) would still
 *      print a green contract line.  A declaration is what a demo proves, so
 *      two demos may not declare the same (services, languages, oracleFiles,
 *      tierLadder) tuple; that is a copy, not an independent proof.
 *
 * Properties 1-4 are proven against a real temp git repo; property 5 is a
 * source-only audit of `examples/run-*.mjs` (same family as
 * `demo-eval-marker-parity.test.ts`).  The whole suite runs in well under a
 * second.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyDomainContract } from '../examples/lib/domain-harness.mjs';

const ORACLE = 'tests/calc.test.mjs';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Domain Contract Test',
  GIT_AUTHOR_EMAIL: 'domain-contract@example.invalid',
  GIT_COMMITTER_NAME: 'Domain Contract Test',
  GIT_COMMITTER_EMAIL: 'domain-contract@example.invalid',
};

// ---------------------------------------------------------------------------
// Static half: a demo's declaration is its identity (cross-file uniqueness)
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(import.meta.dirname, '..');
const EXAMPLES_DIR = join(REPO_ROOT, 'examples');
const DEMO_FILE = /^run-.*\.mjs$/;
const DOMAIN_DEMO_CALL = /runDomainDemo\s*\(\s*\{/g;
/** The declaration fields are declared before the scenario's own body. */
const DECLARATION_HEAD_END = /^\s*(?:createSandbox|run|onCleanup)\s*[:(]/m;

interface DomainDemoDeclaration {
  readonly file: string;
  readonly slug: string;
  readonly services: readonly string[];
  readonly languages: readonly string[];
  readonly oracleFiles: readonly string[];
  readonly tierLadder: readonly number[];
}

/** Split a literal list on its top-level commas; reject anything unparseable. */
function splitLiteralItems(raw: string): string[] | null {
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const ch of raw) {
    if (quote !== null) {
      if (ch === '\\') return null;
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      items.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  items.push(current);
  return items.map((item) => item.trim()).filter((item) => item.length > 0);
}

/** Only plain, unescaped string literals are declarations we can compare. */
function parseStringElement(raw: string): string | null {
  const match = /^(['"])([^'"\\]*)\1$/.exec(raw.trim());
  return match?.[2] ?? null;
}

function parseDeclarationBlock(
  file: string,
  block: string,
  problems: string[],
): DomainDemoDeclaration | null {
  const slugMatch = /^\s*slug\s*:\s*(['"])([^'"\\]*)\1\s*,?\s*$/m.exec(block);
  const arrayField = (name: string): string[] | null => {
    const match = new RegExp(String.raw`^\s*${name}\s*:\s*\[([\s\S]*?)\]\s*,?\s*$`, 'm').exec(block);
    return match === null ? null : splitLiteralItems(match[1]!);
  };
  const services = arrayField('services');
  const languages = arrayField('languages');
  const oracleFiles = arrayField('oracleFiles');
  const tierRaw = arrayField('tierLadder');

  if (
    slugMatch === null ||
    services === null ||
    languages === null ||
    oracleFiles === null ||
    tierRaw === null
  ) {
    problems.push(
      `${file}: could not parse the runDomainDemo declaration (slug/services/languages/oracleFiles/tierLadder must be literal values at the top of the call, before createSandbox/run/onCleanup)`,
    );
    return null;
  }

  const serviceValues = services.map(parseStringElement);
  const languageValues = languages.map(parseStringElement);
  const oracleValues = oracleFiles.map(parseStringElement);
  const tierValues = tierRaw.map((raw) => (/^\d+$/.test(raw) ? Number(raw) : null));

  if (
    serviceValues.some((value) => value === null) ||
    languageValues.some((value) => value === null) ||
    oracleValues.some((value) => value === null) ||
    tierValues.some((value) => value === null)
  ) {
    problems.push(`${file}: declaration literals must be plain strings/numbers (no expressions, escapes or spreads)`);
    return null;
  }

  return {
    file,
    slug: slugMatch[2]!,
    services: serviceValues as string[],
    languages: languageValues as string[],
    oracleFiles: oracleValues as string[],
    tierLadder: tierValues as number[],
  };
}

function collectDomainDemoDeclarations(): {
  readonly declarations: readonly DomainDemoDeclaration[];
  readonly problems: readonly string[];
  readonly callFiles: readonly string[];
} {
  const declarations: DomainDemoDeclaration[] = [];
  const problems: string[] = [];
  const callFiles: string[] = [];
  const files = readdirSync(EXAMPLES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && DEMO_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  for (const name of files) {
    const file = `examples/${name}`;
    const source = readFileSync(join(EXAMPLES_DIR, name), 'utf8');
    const calls = [...source.matchAll(new RegExp(DOMAIN_DEMO_CALL.source, 'g'))];
    if (calls.length === 0) continue;
    callFiles.push(file);
    if (calls.length > 1) {
      problems.push(`${file}: calls runDomainDemo ${calls.length} times, so its declaration is ambiguous`);
      continue;
    }
    const call = calls[0]!;
    const head = source.slice((call.index ?? 0) + call[0].length);
    const end = DECLARATION_HEAD_END.exec(head);
    const declaration = parseDeclarationBlock(
      file,
      end === null ? head : head.slice(0, end.index),
      problems,
    );
    if (declaration !== null) declarations.push(declaration);
  }

  return { declarations, problems, callFiles };
}

/** Order-insensitive identity of the contract a demo declares. */
function declarationKey(declaration: DomainDemoDeclaration): string {
  return JSON.stringify({
    services: [...declaration.services].sort(),
    languages: [...declaration.languages].sort(),
    oracleFiles: [...declaration.oracleFiles].sort(),
    tierLadder: [...declaration.tierLadder].sort((a, b) => a - b),
  });
}

let root = '';
let repo = '';
let emptyRepo = '';

function git(cwd: string, args: readonly string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT_ENV, stdio: 'pipe' });
}

/** A valid declaration; tests override exactly one slot to probe one vacuity. */
function contract(overrides: Record<string, unknown> = {}) {
  return verifyDomainContract({
    repo,
    services: ['src'],
    languages: ['javascript'],
    oracleFiles: [ORACLE],
    tierLadder: [2],
    seenTiers: new Set([2]),
    ...overrides,
  });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-domain-contract-'));
  repo = join(root, 'repo');
  emptyRepo = join(root, 'empty-repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'tests'), { recursive: true });
  writeFileSync(join(repo, 'src/calc.mjs'), 'export const ledgerRate = 0.06;\n');
  writeFileSync(join(repo, ORACLE), "import test from 'node:test';\n");
  writeFileSync(join(repo, 'README.md'), '# domain contract fixture\n');
  git(repo, ['init', '-b', 'main']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'seed']);

  mkdirSync(emptyRepo, { recursive: true });
  git(emptyRepo, ['init', '-b', 'main']);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('domain contract gate is fail-closed (Wave 109)', () => {
  it('accepts a declaration that is true of the seeded repo', () => {
    const verified = contract();
    expect(verified.services).toBe('1/1');
    expect(verified.languages).toBe('javascript');
    expect(verified.oracles).toBe('1/1');
    expect(verified.tiers).toBe('T2');
    expect(Number(verified.trackedFiles)).toBeGreaterThan(0);
  });

  it('rejects every empty declaration slot instead of reporting a vacuous 0/0 pass', () => {
    for (const [slot, declaration] of [
      ['services', 'services'],
      ['languages', 'languages'],
      ['oracleFiles', 'oracleFiles'],
      ['tierLadder', 'tierLadder'],
    ] as const) {
      expect(
        () => contract({ [slot]: [] }),
        `${declaration}: [] must fail — an empty set makes the whole check vacuous`,
      ).toThrow(new RegExp(`${slot} declaration is empty`));
    }
  });

  it('rejects a repo whose index tracks no files at all', () => {
    expect(() => contract({ repo: emptyRepo })).toThrow(/tracks no files/);
  });

  it('rejects a service that is not a tracked directory', () => {
    // Missing directory.
    expect(() => contract({ services: ['ghost'] })).toThrow(/service "ghost" has no tracked path under ghost\//);
    // A tracked *file* is not a service directory.
    expect(() => contract({ services: ['README.md'] })).toThrow(/service "README.md" has no tracked path under README\.md\//);
    // Absolute / parent-escaping / empty-segment paths are not service directories.
    expect(() => contract({ services: ['/src'] })).toThrow(/must be a non-empty relative directory path/);
    expect(() => contract({ services: ['src/../src'] })).toThrow(/must be a non-empty relative directory path/);
    expect(() => contract({ services: ['src//tests'] })).toThrow(/must be a non-empty relative directory path/);
  });

  it('rejects a language extension that no seeded file has', () => {
    expect(() => contract({ languages: ['javascript', 'rust'] })).toThrow(/language "rust" has no tracked file/);
    expect(() => contract({ languages: ['cobol'] })).toThrow(/unknown language "cobol"/);
  });

  it('rejects an oracle file that is not tracked', () => {
    expect(() => contract({ oracleFiles: [ORACLE, 'tests/ghost.test.mjs'] })).toThrow(
      /oracle file "tests\/ghost\.test\.mjs" is not tracked/,
    );
  });

  it('rejects a tracked oracle file that was deleted from the worktree', () => {
    try {
      rmSync(join(repo, ORACLE), { force: true });
      // Still in the index, so a tracked-only check would keep passing.
      expect(() => contract()).toThrow(/tracked but missing from the worktree/);
    } finally {
      writeFileSync(join(repo, ORACLE), "import test from 'node:test';\n");
    }
  });

  it('rejects a tracked oracle file that is empty', () => {
    try {
      writeFileSync(join(repo, ORACLE), '');
      expect(() => contract()).toThrow(/must be a non-empty regular file/);
    } finally {
      writeFileSync(join(repo, ORACLE), "import test from 'node:test';\n");
    }
  });

  it('rejects a declared tier that never ran', () => {
    expect(() => contract({ tierLadder: [2, 3] })).toThrow(/declared tier T3 was never exercised/);
  });

  it('rejects a tier that ran without being declared', () => {
    expect(() => contract({ tierLadder: [], seenTiers: new Set([2, 3]) })).toThrow(/tierLadder declaration is empty/);
    expect(() => contract({ seenTiers: new Set([2, 3]) })).toThrow(/exercised tier T3 is not declared in tierLadder/);
  });
});

describe('domain demo declarations are distinct across the family (Wave 109)', () => {
  it('no two demos declare the same slug or the same contract tuple', () => {
    const { declarations, problems, callFiles } = collectDomainDemoDeclarations();
    const detail = problems.length === 0 ? '' : `\n  - ${problems.join('\n  - ')}`;

    // Non-vacuity floors: with no call sites (or with every call site skipped)
    // the duplicate search below would assert nothing and stay green.
    expect(
      callFiles.length,
      'no examples/run-*.mjs calls runDomainDemo; the cross-demo declaration gate would be vacuous',
    ).toBeGreaterThan(0);
    expect(
      declarations.length,
      `Expected one parsed declaration per domain demo (${callFiles.length} call site${callFiles.length === 1 ? '' : 's'}); got ${declarations.length}${detail}`,
    ).toBe(callFiles.length);

    const bySlug = new Map<string, string>();
    const byDeclaration = new Map<string, string>();
    const duplicates: string[] = [];
    for (const declaration of declarations) {
      const priorSlugFile = bySlug.get(declaration.slug);
      if (priorSlugFile !== undefined) {
        duplicates.push(
          `${declaration.file} reuses slug "${declaration.slug}" already declared by ${priorSlugFile}`,
        );
      } else {
        bySlug.set(declaration.slug, declaration.file);
      }

      const key = declarationKey(declaration);
      const priorFile = byDeclaration.get(key);
      if (priorFile !== undefined) {
        duplicates.push(
          `${declaration.file} declares the same contract as ${priorFile} ` +
            `(services=[${declaration.services.join(', ')}], languages=[${declaration.languages.join(', ')}], ` +
            `oracleFiles=[${declaration.oracleFiles.join(', ')}], tierLadder=[${declaration.tierLadder.join(', ')}]); ` +
            'a demo with an identical declaration is a renamed copy, not an independent proof — ' +
            'differentiate the scenario or fold it into the original',
        );
      } else {
        byDeclaration.set(key, declaration.file);
      }
    }

    expect(problems, `Domain demo declaration audit could not read the whole family:${detail}`).toEqual([]);
    expect(
      duplicates,
      `Domain demo declarations are not distinct:${duplicates.length === 0 ? '' : `\n  - ${duplicates.join('\n  - ')}`}`,
    ).toEqual([]);
  });
});
