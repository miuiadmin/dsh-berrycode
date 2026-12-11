import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { capsuleBytes } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextPrewarmerEngine,
  PREWARM_PACK_MAX_BYTES,
  REUSE_CATALOG_MAX_BYTES,
  extractPublicExports,
  resolveCuriaActivePointers,
} from '../src/context-prewarmer.js';
import { ControlPlaneTamperedError, SqliteStateStore } from '../src/sqlite-store.js';
import { gitPathKey } from '../src/git-exec.js';

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function git(cwd: string, args: readonly string[]): void {
  execFileSync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Berry Test',
      GIT_AUTHOR_EMAIL: 'berry@test.local',
      GIT_COMMITTER_NAME: 'Berry Test',
      GIT_COMMITTER_EMAIL: 'berry@test.local',
    },
    stdio: 'pipe',
  });
}

function openTempStore(dir: string): SqliteStateStore {
  const store = SqliteStateStore.open({ dbPath: join(dir, 'state.db') });
  openStores.push(store);
  return store;
}

afterEach(() => {
  while (openStores.length > 0) {
    try { openStores.pop()?.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('extractPublicExports', () => {
  it('extracts concise TS/JS, Python, and Go public signatures and skips comments/private symbols', () => {
    const tsSource = [
      '// export function commentedOut(): void {}',
      '/* export class InBlockComment {}',
      '   export type AlsoCommented = string; */',
      'function internalHelper() { return 1; }',
      'export function formatIso(d: Date): string { return d.toISOString(); }',
      'export async function loadProfile(id: string): Promise<Profile> {',
      '  return { id };',
      '}',
      'export class TokenBucket {',
      '  consume() {}',
      '}',
      'export interface RatePolicy { readonly rpm: number; }',
      'export type RetryRung = 0 | 1 | 2 | 3;',
      'export const DEFAULT_TTL_MS: number = 30_000;',
    ].join('\n');

    expect(extractPublicExports(tsSource)).toEqual([
      'export function formatIso(d: Date): string',
      'export async function loadProfile(id: string): Promise<Profile>',
      'export class TokenBucket',
      'export interface RatePolicy',
      'export type RetryRung',
      'export const DEFAULT_TTL_MS: number',
    ]);

    const pySource = [
      '# def commented(): pass',
      'def _private_fn(x):',
      '    return x',
      'def compute_score(items: list[str]) -> float:',
      '    return 1.0',
      'async def fetch_batch(limit: int = 10) -> list:',
      '    return []',
      'class LedgerIndex(BaseIndex):',
      '    def indented_method(self):',
      '        pass',
    ].join('\n');

    expect(extractPublicExports(pySource)).toEqual([
      'def compute_score(items: list[str]) -> float',
      'async def fetch_batch(limit: int = 10) -> list',
      'class LedgerIndex(BaseIndex)',
    ]);

    const goSource = [
      'package cache',
      'func localHelper() {}',
      'func NewStore(path string) (*Store, error) {',
      '    return nil, nil',
      '}',
      'func (s *Store) Flush() error {',
      '    return nil',
      '}',
    ].join('\n');

    expect(extractPublicExports(goSource)).toEqual([
      'func NewStore(path string) (*Store, error)',
      'func (s *Store) Flush() error',
    ]);
  });
});

describe('recordGreenExports & compileSliceReuseCatalog', () => {
  it('persists shared_primitive notes from production files and caps catalog strictly <= 1,200 B even with 50 primitives', () => {
    const repo = makeTempDir('berry-prewarm-reuse-');
    const dbDir = makeTempDir('berry-prewarm-db-');
    const store = openTempStore(dbDir);
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });

    // 1. Production file + test file (test file must be ignored)
    writeFile(
      repo,
      'src/crypto.ts',
      [
        'export function hashPayload(input: string): string { return input; }',
        'export class SignerEngine {}',
        'export type DigestHex = string;',
      ].join('\n'),
    );
    writeFile(repo, 'src/crypto.test.ts', 'export function shouldNotBeRecorded(): void {}');

    const recorded = engine.recordGreenExports(repo, ['src/crypto.ts', 'src/crypto.test.ts']);
    expect(recorded).toEqual([
      'export function hashPayload(input: string): string',
      'export class SignerEngine',
      'export type DigestHex',
    ]);

    // Persisted in SQLite ledger_notes(kind='shared_primitive') and searchable via FTS5
    const found = store.searchLedgerNotes('hashPayload');
    expect(found).toHaveLength(1);
    expect(found[0]?.kind).toBe('shared_primitive');
    expect(found[0]?.scopePath).toBe('src/crypto.ts');

    const firstCatalog = engine.compileSliceReuseCatalog('run-1');
    expect(firstCatalog).toContain('src/crypto.ts: hashPayload — export function hashPayload(input: string): string');
    expect(firstCatalog).toContain('src/crypto.ts: SignerEngine — export class SignerEngine');
    expect(firstCatalog).not.toContain('shouldNotBeRecorded');

    // 2. Add 50 more primitives with longer signatures + UTF-8 chars and verify strict <= 1,200 B cap
    const manyFuncs = Array.from(
      { length: 50 },
      (_, idx) => `export function sharedPrimitiveHelper_${String(idx).padStart(2, '0')}(payload: Record<string, unknown>, tag: string): string { return tag; }`,
    ).join('\n');
    writeFile(repo, 'src/primitives.ts', manyFuncs);
    const recorded50 = engine.recordGreenExports(repo, ['src/primitives.ts']);
    expect(recorded50).toHaveLength(50);

    const catalogA = engine.compileSliceReuseCatalog('run-1');
    const catalogB = engine.compileSliceReuseCatalog('run-1');
    expect(catalogA.length).toBeGreaterThan(0);
    expect(capsuleBytes(catalogA)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    expect(Buffer.byteLength(catalogA, 'utf8')).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    // Deterministic L1 prefix
    expect(catalogA).toBe(catalogB);
    // Read-only catalog compilation must never trip RAM integrity sentinel
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
  });
});

describe('resolveCuriaActivePointers', () => {
  it('follows Status: superseded + Superseded-by chains to active endpoints, skips Archived docs, and never returns superseded docs', () => {
    const repo = makeTempDir('berry-prewarm-curia-');

    // Chain: docs/OLD_V1.md -> docs/OLD_V2.md -> docs/CURRENT_STD.md
    writeFile(
      repo,
      'docs/OLD_V1.md',
      [
        '# Old Standard v1',
        '',
        'Type: standard',
        'Status: superseded',
        'Updated: 2026-01-01',
        'Version: 1.0.0',
        'Superseded-by: [OLD_V2.md](./OLD_V2.md)',
      ].join('\n'),
    );
    writeFile(
      repo,
      'docs/OLD_V2.md',
      [
        '# Old Standard v2',
        '',
        'Type: standard',
        'Status: superseded',
        'Updated: 2026-06-01',
        'Version: 1.1.0',
        'Superseded-by: ./CURRENT_STD.md#section-1',
      ].join('\n'),
    );
    writeFile(
      repo,
      'docs/CURRENT_STD.md',
      [
        '# Current Standard',
        '',
        'Type: standard',
        'Status: current',
        'Updated: 2026-11-28',
        'Version: 2.0.0',
      ].join('\n'),
    );
    // Archived doc (must be skipped)
    writeFile(
      repo,
      'docs/ARCHIVED_NOTE.md',
      [
        '# Archived Standard',
        '',
        'Type: standard',
        'Status: historical',
        'Updated: 2025-01-01',
        'Archived: 2026-01-01',
      ].join('\n'),
    );
    // Free-knowledge README without Type header (must be skipped)
    writeFile(repo, 'docs/README.md', '# Docs Index\n\n```md\nType: standard\nStatus: current\n```\n');
    // Plan design doc superseded by a doc outside docs/ (nested active target)
    writeFile(
      repo,
      '.agents/plans/legacy/design.md',
      [
        '# Legacy Plan',
        '',
        'Type: spec',
        'Status: superseded',
        'Updated: 2026-10-01',
        'Version: 1.0.0',
        'Superseded-by: [Active Spec](../modern/design.md)',
      ].join('\n'),
    );
    writeFile(
      repo,
      '.agents/plans/modern/design.md',
      [
        '# Modern Plan',
        '',
        'Type: spec',
        'Status: active',
        'Updated: 2026-11-28',
        'Version: 1.3.0',
      ].join('\n'),
    );
    // Superseded cycle (must terminate safely and return nothing)
    writeFile(
      repo,
      'docs/CYCLE_A.md',
      '# Cycle A\n\nType: standard\nStatus: superseded\nSuperseded-by: ./CYCLE_B.md\n',
    );
    writeFile(
      repo,
      'docs/CYCLE_B.md',
      '# Cycle B\n\nType: standard\nStatus: superseded\nSuperseded-by: ./CYCLE_A.md\n',
    );

    const pointers = resolveCuriaActivePointers(repo);
    expect(pointers).toEqual([
      'docs/CURRENT_STD.md (standard v2.0.0)',
      '.agents/plans/modern/design.md (spec v1.3.0)',
    ]);
    expect(pointers.some((p) => p.includes('OLD_V1') || p.includes('OLD_V2') || p.includes('legacy'))).toBe(false);
    expect(pointers.some((p) => p.includes('ARCHIVED_NOTE') || p.includes('CYCLE_') || p.includes('README'))).toBe(false);

    // Opt-in .berrycode/specs/*.md: silent when absent, included when present
    writeFile(repo, '.berrycode/specs/api-style.md', '# API Style\nKeep handlers pure.\n');
    const withOptIn = resolveCuriaActivePointers(repo);
    expect(withOptIn).toContain('.berrycode/specs/api-style.md (opt-in spec)');
  });

  it('resolves active pointers on the actual dsh-berrycode repository without returning superseded ultracode design', () => {
    const actualRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const pointers = resolveCuriaActivePointers(actualRoot);
    for (const doc of ['docs/ARCHITECTURE.md', 'docs/ULTRACODE_SPEC.md']) {
      const version = /^Version:\s*(\d+\.\d+\.\d+)\s*$/m.exec(readFileSync(join(actualRoot, doc), 'utf8'))?.[1];
      expect(version, `${doc} must declare a Version`).toBeDefined();
      expect(pointers).toContain(`${doc} (standard v${version})`);
    }
    expect(pointers.some((p) => p.includes('plans/ultracode/design.md'))).toBe(false);
  });

  it('CP-01: keeps Type: spec + Status: done active while filtering Status: done for non-spec docs (direct and via Superseded-by)', () => {
    const repo = makeTempDir('berry-prewarm-cp01-');
    writeFile(repo, '.agents/plans/spec-done/design.md', '# Spec Done\n\nType: spec\nStatus: done\nVersion: 1.0.0\n');
    writeFile(repo, '.agents/plans/plan-done/design.md', '# Plan Done\n\nType: plan\nStatus: done\n');
    writeFile(repo, '.agents/plans/prop-done/design.md', '# Proposal Done\n\nType: proposal\nStatus: done\n');
    writeFile(repo, 'docs/DONE_PLAN.md', '# Done Plan\n\nType: plan\nStatus: done\n');
    writeFile(repo, 'docs/SUP_TO_PLAN_DONE.md', '# Sup to Plan Done\n\nType: plan\nStatus: superseded\nSuperseded-by: ./DONE_PLAN.md\n');
    writeFile(repo, 'docs/SUP_TO_SPEC_DONE.md', '# Sup to Spec Done\n\nType: spec\nStatus: superseded\nSuperseded-by: ../.agents/plans/spec-done/design.md\n');

    const pointers = resolveCuriaActivePointers(repo);
    expect(pointers).toEqual(['.agents/plans/spec-done/design.md (spec v1.0.0)']);
  });
});

describe('gitPathKey', () => {
  it('normalizes ./ prefixes, trailing slashes, backslashes and repeated slashes', () => {
    expect(gitPathKey('./x')).toBe('x');
    expect(gitPathKey('.//./x')).toBe('x');
    expect(gitPathKey('x/')).toBe('x');
    expect(gitPathKey('x///')).toBe('x');
    expect(gitPathKey('a\\b')).toBe('a/b');
    expect(gitPathKey('a\\b\\c.ts')).toBe('a/b/c.ts');
    expect(gitPathKey('a//b')).toBe('a/b');
    expect(gitPathKey('./a//b//c.ts/')).toBe('a/b/c.ts');
    expect(gitPathKey('a/./b/../b/c.ts')).toBe('a/b/c.ts');
    expect(gitPathKey('')).toBe('');
    expect(gitPathKey('src/计费/账单.mjs')).toBe('src/计费/账单.mjs');
    // Pure function: no case folding, no filesystem access, stable on repeat calls.
    expect(gitPathKey('Src/A.ts')).toBe('Src/A.ts');
    expect(gitPathKey(gitPathKey('./a//b/'))).toBe('a/b');
  });

  // 边界：键只做拼写归一（比较用），不是路径解析——`..` 只在可折叠时折叠，根 / 空串保持原样。
  it('keeps comparison-key invariants at the edges (a/../b, empty, "/", "..")', () => {
    expect(gitPathKey('a/../b')).toBe('b');
    expect(gitPathKey('./a/../b')).toBe('b');
    expect(gitPathKey('')).toBe('');
    expect(gitPathKey('./')).toBe('');
    expect(gitPathKey('/')).toBe('/');
    expect(gitPathKey('..')).toBe('..');
    // 不可折叠：开头 / 连续 `..` 原样保留（不是 resolve，也不会把 `..` 抹掉）。
    expect(gitPathKey('../a')).toBe('../a');
    expect(gitPathKey('a/../../b')).toBe('../b');
    // 绝对路径保留前导 `/`：键只用于比较，不是仓内相对路径。
    expect(gitPathKey('/a/../b')).toBe('/b');
    // 幂等：再取一次键不变。
    for (const p of ['a/../b', '', '/', '..', '../a']) expect(gitPathKey(gitPathKey(p))).toBe(gitPathKey(p));
  });
});

describe('buildSubagentPack', () => {
  it('builds all 4 channels on a real temp Git repo in < 2000ms with exact totalBytes <= 2,200 B', async () => {
    const repo = makeTempDir('berry-prewarm-git-');
    const dbDir = makeTempDir('berry-prewarm-git-db-');
    const store = openTempStore(dbDir);
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });

    git(repo, ['init']);
    git(repo, ['config', 'user.name', 'Berry Test']);
    git(repo, ['config', 'user.email', 'berry@test.local']);

    // Curia docs: one active standard + one superseded plan pointing to it + one archived doc
    writeFile(repo, 'docs/ARCHITECTURE.md', '# Arch\n\nType: standard\nStatus: current\nUpdated: 2026-11-28\nVersion: 1.2.0\n');
    writeFile(repo, '.agents/plans/old-auth/design.md', '# Old Auth\n\nType: spec\nStatus: superseded\nUpdated: 2026-11-01\nSuperseded-by: [Arch](../../../docs/ARCHITECTURE.md)\n');
    writeFile(repo, 'docs/OLD_ARCHIVED.md', '# Archived\n\nType: standard\nStatus: historical\nArchived: 2026-11-01\n');

    // Source files & real git co-change history
    writeFile(repo, 'src/auth/token.ts', 'export function signToken(sub: string): string { return sub; }\nexport interface AuthClaims { sub: string; }\n');
    writeFile(repo, 'src/auth/session.ts', 'export class SessionManager {}\nexport async function revokeSession(id: string): Promise<void> {}\n');
    writeFile(repo, 'src/audit.ts', 'export function writeAudit(event: string): void {}\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init auth and audit']);

    // Commit 2: token.ts + session.ts co-changed
    writeFile(repo, 'src/auth/token.ts', 'export function signToken(sub: string, ttl: number): string { return `${sub}:${ttl}`; }\nexport interface AuthClaims { sub: string; exp: number; }\n');
    writeFile(repo, 'src/auth/session.ts', 'export class SessionManager { active = true; }\nexport async function revokeSession(id: string): Promise<void> {}\n');
    git(repo, ['add', 'src/auth/token.ts', 'src/auth/session.ts']);
    git(repo, ['commit', '-m', 'add ttl to token and session']);

    // Commit 3: token.ts + session.ts co-changed again (so session.ts has highest frequency)
    writeFile(repo, 'src/auth/token.ts', 'export function signToken(sub: string, ttl = 60): string { return `${sub}:${ttl}`; }\nexport interface AuthClaims { sub: string; exp: number; }\n');
    writeFile(repo, 'src/auth/session.ts', 'export class SessionManager { active = true; count = 0; }\nexport async function revokeSession(id: string): Promise<void> {}\n');
    git(repo, ['add', 'src/auth/token.ts', 'src/auth/session.ts']);
    git(repo, ['commit', '-m', 'default ttl']);

    // Commit 4: unrelated file committed completely independently (never co-changed with token.ts)
    writeFile(repo, 'src/unrelated.ts', 'export const UNRELATED = 1;\n');
    git(repo, ['add', 'src/unrelated.ts']);
    git(repo, ['commit', '-m', 'add unrelated']);

    // Record green exports for Living Reuse Catalog
    engine.recordGreenExports(repo, ['src/audit.ts']);

    // Add FTS5 ledger notes (active decision + retired note that should be ignored)
    store.upsertLedgerNote(repo, {
      noteId: 'dec-auth-1',
      kind: 'decision',
      scopePath: 'src/auth',
      title: 'Token rotation policy',
      summary: 'Rotate auth token signing keys every 24h and never store raw secrets in logs.',
      status: 'active',
    });
    store.upsertLedgerNote(repo, {
      noteId: 'dec-auth-retired',
      kind: 'debt',
      scopePath: 'src/auth',
      title: 'Retired token hack',
      summary: 'Old retired token workaround that must not appear.',
      status: 'retired',
    });

    const t0 = performance.now();
    const pack = await engine.buildSubagentPack({
      repoRoot: repo,
      runId: 'run-m2',
      unitId: 'unit-auth-token',
      targetPaths: ['src/auth/token.ts'],
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(2000);
    // Channel 1: Living Reuse Catalog
    expect(pack.reuseCatalog).toContain('src/audit.ts: writeAudit');
    expect(capsuleBytes(pack.reuseCatalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    // Channel 2: Neighbor exports (target + sibling session.ts)
    expect(pack.neighborExports).toContain('src/auth/token.ts');
    expect(pack.neighborExports).toContain('signToken');
    expect(pack.neighborExports).toContain('src/auth/session.ts');
    expect(pack.neighborExports).toContain('SessionManager');
    // Channel 3: Git co-change hints (session.ts most frequent, unrelated.ts absent)
    expect(pack.coChangeHints[0]).toBe('src/auth/session.ts');
    expect(pack.coChangeHints).not.toContain('src/auth/token.ts');
    expect(pack.coChangeHints).not.toContain('src/unrelated.ts');
    // Channel 4: FTS5 relevant notes + Curia active pointers
    expect(pack.relevantNotes.some((n) => n.includes('Token rotation policy'))).toBe(true);
    expect(pack.relevantNotes.some((n) => n.includes('Retired token hack'))).toBe(false);
    expect(pack.curiaActivePointers).toEqual(['docs/ARCHITECTURE.md (standard v1.2.0)']);
    // Exact byte accounting <= 2,200 B
    expect(pack.totalBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
    expect(pack.totalBytes).toBe(Buffer.byteLength(JSON.stringify(pack), 'utf8'));
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    // Tight maxBytes budget trims deterministically and still reports exact totalBytes
    const tightPack = await engine.buildSubagentPack({
      repoRoot: repo,
      runId: 'run-m2',
      unitId: 'unit-auth-token',
      targetPaths: ['src/auth/token.ts'],
      maxBytes: 420,
    });
    expect(tightPack.totalBytes).toBeLessThanOrEqual(420);
    expect(tightPack.totalBytes).toBe(Buffer.byteLength(JSON.stringify(tightPack), 'utf8'));

    // Requested maxBytes above PREWARM_PACK_MAX_BYTES is clamped to 2,200 B even with heavy 4-channel payload
    const bulkPrimitives = Array.from(
      { length: 40 },
      (_, idx) => `export function bulkAuthPrimitive_${String(idx).padStart(2, '0')}(token: string, scope: string): boolean { return true; }`,
    ).join('\n');
    writeFile(repo, 'src/auth/bulk.ts', bulkPrimitives);
    engine.recordGreenExports(repo, ['src/auth/bulk.ts']);
    for (let i = 0; i < 6; i += 1) {
      store.upsertLedgerNote(repo, {
        noteId: `dec-heavy-${i}`,
        kind: 'decision',
        scopePath: 'src/auth',
        title: `Auth token invariant #${i}`,
        summary: `Ensure auth token validation rule #${i} is enforced consistently across all middleware entrypoints and refresh flows.`,
        status: 'active',
      });
    }
    const clampedPack = await engine.buildSubagentPack({
      repoRoot: repo,
      runId: 'run-m2',
      unitId: 'unit-auth-token',
      targetPaths: ['src/auth/token.ts'],
      maxBytes: 9999,
    });
    expect(clampedPack.totalBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
    expect(clampedPack.totalBytes).toBe(Buffer.byteLength(JSON.stringify(clampedPack), 'utf8'));
    expect(clampedPack.reuseCatalog.length).toBeGreaterThan(0);
    expect(capsuleBytes(clampedPack.reuseCatalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
  });

  it('ENG-19: uses listLedgerNotes (enforcing sentinel & :memory: visibility) and blocks realpath symlink escapes', async () => {
    const repo = makeTempDir('berry-prewarm-sec-');
    const outside = makeTempDir('berry-prewarm-out-');
    writeFile(outside, 'secret.ts', 'export function leakedPrimitive(): void {}\n');
    writeFile(outside, 'OUTSIDE.md', '# Outside\n\nType: standard\nStatus: current\nVersion: 9.9.9\n');
    writeFile(repo, 'src/ok.ts', 'export function safePrimitive(): void {}\n');
    symlinkSync(join(outside, 'secret.ts'), join(repo, 'src/escape.ts'));
    symlinkSync(join(outside, 'OUTSIDE.md'), join(repo, 'docs-escape.md'));
    writeFile(repo, 'docs/SUP.md', '# Sup\n\nType: standard\nStatus: superseded\nSuperseded-by: ../docs-escape.md\n');

    expect(resolveCuriaActivePointers(repo)).toEqual([]);

    // :memory: store reads persisted shared_primitive across fresh engine instances via listLedgerNotes
    const memStore = SqliteStateStore.open({ dbPath: ':memory:' });
    openStores.push(memStore);
    const e1 = new ContextPrewarmerEngine({ store: memStore, workspaceRoot: repo });
    expect(e1.recordGreenExports(repo, ['src/ok.ts', 'src/escape.ts'])).toEqual(['export function safePrimitive(): void']);
    const e2 = new ContextPrewarmerEngine({ store: memStore, workspaceRoot: repo });
    expect(e2.compileSliceReuseCatalog('run-mem')).toContain('src/ok.ts: safePrimitive');
    expect(e2.compileSliceReuseCatalog('run-mem')).not.toContain('leakedPrimitive');

    // Tampering on disk trips integrity sentinel in compileSliceReuseCatalog (no raw DatabaseSync bypass)
    const dbDir = makeTempDir('berry-prewarm-tamper-');
    const dbPath = join(dbDir, 'state.db');
    const fileStore = SqliteStateStore.open({ dbPath });
    openStores.push(fileStore);
    const e3 = new ContextPrewarmerEngine({ store: fileStore, workspaceRoot: repo });
    e3.recordGreenExports(repo, ['src/ok.ts']);
    const raw = new DatabaseSync(dbPath);
    try { raw.prepare("UPDATE ledger_notes SET title='tampered' WHERE kind='shared_primitive'").run(); } finally { raw.close(); }
    expect(() => e3.compileSliceReuseCatalog('run-1')).toThrow(ControlPlaneTamperedError);
  });

  it('preserves raw UTF-8 CJK coChangeHints and filters target under repo-local core.quotepath=true', async () => {
    const repo = makeTempDir('berry-prewarm-cjk-');
    const storeDir = makeTempDir('berry-prewarm-cjk-db-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', '--local', 'core.quotepath', 'true']);
    writeFile(repo, 'src/计费/税率.mjs', 'export function calculateTax(v) { return v * 0.1; }\n');
    writeFile(repo, 'src/计费/账单.mjs', 'export function createInvoice(v) { return v; }\n');
    writeFile(repo, 'src/billing/ledger.mjs', 'export const ledger = [];\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init cjk billing']);
    writeFile(repo, 'src/计费/税率.mjs', 'export function calculateTax(v) { return v * 0.13; }\n');
    writeFile(repo, 'src/计费/账单.mjs', 'export function createInvoice(v) { return v * 1.13; }\n');
    writeFile(repo, 'src/billing/ledger.mjs', 'export const ledger = ["cjk"];\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'update cjk billing']);

    const store = openTempStore(storeDir);
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
    const pack = await engine.buildSubagentPack({
      repoRoot: repo,
      runId: 'run-cjk',
      unitId: 'unit-cjk',
      targetPaths: ['src/计费/税率.mjs'],
    });
    expect(pack.coChangeHints).toContain('src/计费/账单.mjs');
    expect(pack.coChangeHints).toContain('src/billing/ledger.mjs');
    expect(pack.coChangeHints).not.toContain('src/计费/税率.mjs');
    for (const hint of pack.coChangeHints) {
      expect(hint).not.toMatch(/^"|"$|\\[0-7]{3}/);
    }
  });
});

describe('multi-line signatures (M6)', () => {
  it('joins TS, Python and Rust parameter lists that span several lines', () => {
    const ts = [
      'export async function createSession(',
      '  userId: string, // owner',
      '  ttlMs: number,',
      '): Promise<Session> {',
      '  return null as never;',
      '}',
      'export function after(x: number): number { return x; }',
    ].join('\n');
    expect(extractPublicExports(ts)).toEqual([
      'export async function createSession(userId: string, ttlMs: number): Promise<Session>',
      'export function after(x: number): number',
    ]);
    const rs = [
      'pub fn verify_token(',
      '    token: &str,',
      '    now: u64,',
      ') -> bool {',
      '    !token.is_empty()',
      '}',
      'pub struct Claims {',
    ].join('\n');
    expect(extractPublicExports(rs)).toEqual(['pub fn verify_token(token: &str, now: u64)', 'pub struct Claims']);
    const py = ['def compute_score(', '    items: list[str],', '    weight: float = 1.0,', ') -> float:', '    return 1.0'].join('\n');
    expect(extractPublicExports(py)).toEqual(['def compute_score(items: list[str], weight: float = 1.0) -> float']);
  });
});

describe('compileSliceReuseCatalog import-distance ordering (M6)', () => {
  it('ranks primitives by relative-import distance from touched files ahead of alphabetical/directory order', () => {
    const repo = makeTempDir('berry-prewarm-imports-');
    const store = openTempStore(makeTempDir('berry-prewarm-imports-db-'));
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
    writeFile(repo, 'src/feature/handler.ts', "import { midStep } from '../core/mid.js';\nexport function handle(): void { midStep(); }\n");
    writeFile(repo, 'src/core/mid.ts', "import { zetaLeaf } from '../zz/leaf';\nexport function midStep(): void { zetaLeaf(); }\n");
    writeFile(repo, 'src/zz/leaf.ts', 'export function zetaLeaf(): void {}\n');
    writeFile(repo, 'src/aa/unrelated.ts', 'export function alphaUnrelated(): void {}\n');
    writeFile(repo, 'src/feature/sibling.ts', 'export function siblingHelper(): void {}\n');
    writeFile(repo, 'src/app.ts', "import { handle } from './feature/handler';\nexport function bootApp(): void { handle(); }\n");
    engine.recordGreenExports(repo, [
      'src/zz/leaf.ts',
      'src/aa/unrelated.ts',
      'src/core/mid.ts',
      'src/feature/sibling.ts',
      'src/app.ts',
    ]);

    const order = engine
      .compileSliceReuseCatalog('run-1', ['src/feature/handler.ts'])
      .split('\n')
      .map((l) => l.split(':')[0]);
    // distance 1: mid (dependency) and app (dependent); distance 2: leaf; then unreachable by directory affinity
    expect(order).toEqual(['src/app.ts', 'src/core/mid.ts', 'src/zz/leaf.ts', 'src/feature/sibling.ts', 'src/aa/unrelated.ts']);
    expect(Buffer.byteLength(engine.compileSliceReuseCatalog('run-1', ['src/feature/handler.ts']), 'utf8')).toBeLessThanOrEqual(
      REUSE_CATALOG_MAX_BYTES,
    );
  });

  it('breaks equal import-distance ties by FTS5 bm25 relevance before directory affinity and alphabetical order (M6.2)', () => {
    const repo = makeTempDir('berry-prewarm-bm25-');
    const store = openTempStore(makeTempDir('berry-prewarm-bm25-db-'));
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
    writeFile(repo, 'src/billing/invoice.ts', "import { depStep } from '../core/dep.js';\nexport function issue(): void { depStep(); }\n");
    writeFile(repo, 'src/core/dep.ts', 'export function depStep(): void {}\n');
    writeFile(repo, 'src/aa/helper.ts', 'export function alphaHelper(): void {}\n');
    writeFile(repo, 'src/zz/invoice.ts', 'export function zetaTotals(): void {}\n');
    engine.recordGreenExports(repo, ['src/core/dep.ts', 'src/aa/helper.ts', 'src/zz/invoice.ts']);

    const targets = ['src/billing/invoice.ts'];
    const scores = store.rankLedgerNotesByRelevance(targets, repo, 'shared_primitive');
    const scoreOf = (scope: string): number => {
      const note = store.listLedgerNotes(repo, 'shared_primitive').find((n) => n.scopePath === scope);
      return scores.get(note?.noteId ?? '') ?? Number.NaN;
    };
    // zz/invoice shares the extra "invoice" token, so bm25 ranks it more relevant (lower score) than aa/helper.
    expect(scoreOf('src/zz/invoice.ts')).toBeLessThan(scoreOf('src/aa/helper.ts'));

    const order = engine
      .compileSliceReuseCatalog('run-1', targets)
      .split('\n')
      .map((l) => l.split(':')[0]);
    // dep is import distance 1 (wins despite weaker relevance); the two unreachable notes share affinity 2,
    // so bm25 relevance (not alphabetical) decides zz/invoice ahead of aa/helper.
    expect(order).toEqual(['src/core/dep.ts', 'src/zz/invoice.ts', 'src/aa/helper.ts']);
    expect(engine.compileSliceReuseCatalog('run-1', targets)).toBe(engine.compileSliceReuseCatalog('run-1', targets));
    // Overlap on generic tokens only (src, ts) must not reorder: same catalog as the untargeted slice catalog.
    expect(engine.compileSliceReuseCatalog('run-1', ['src/other/thing.ts'])).toBe(engine.compileSliceReuseCatalog('run-1'));
  });
});

describe('coChangeHints with tab/space paths (-z)', () => {
  it('excludes a tab/space target from coChangeHints and still returns other paths (real temp git repo)', async () => {
    const repo = makeTempDir('berry-prewarm-tab-');
    const storeDir = makeTempDir('berry-prewarm-tab-db-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', '--local', 'core.quotepath', 'true']);
    const target = 'src/with\ttab.ts';
    const spaced = 'src/with space.ts';
    writeFile(repo, target, 'export function tabTarget(): void {}\n');
    writeFile(repo, spaced, 'export function spacedSibling(): void {}\n');
    writeFile(repo, 'src/plain.ts', 'export const plain = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init tab paths']);
    writeFile(repo, target, 'export function tabTarget(): void { /* v2 */ }\n');
    writeFile(repo, spaced, 'export function spacedSibling(): void { /* v2 */ }\n');
    writeFile(repo, 'src/plain.ts', 'export const plain = 2;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'update tab paths']);

    const store = openTempStore(storeDir);
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
    const pack = await engine.buildSubagentPack({
      repoRoot: repo,
      runId: 'run-tab',
      unitId: 'unit-tab',
      targetPaths: [target],
    });
    expect(pack.coChangeHints).not.toContain(target);
    expect(pack.coChangeHints).toContain(spaced);
    expect(pack.coChangeHints).toContain('src/plain.ts');
    // Raw bytes survive -z: no quoted/octal-escaped forms and no fragments from line splitting.
    for (const hint of pack.coChangeHints) {
      expect(hint).not.toMatch(/^"|"$|\\[0-7]{3}/);
      expect(hint.startsWith('src/')).toBe(true);
    }

    // The same target spelled with a leading "./" keys to the same path and is excluded too.
    const dotted = await engine.buildSubagentPack({
      repoRoot: repo,
      runId: 'run-tab',
      unitId: 'unit-tab',
      targetPaths: [`./${target}`],
    });
    expect(dotted.coChangeHints).not.toContain(target);
    expect(dotted.coChangeHints).toContain(spaced);
  });
});

/**
 * 共享原语字节预算「不得静默增长」回归。
 *
 * 断言的是**上限常量与实测包字节**而非单一数值：共享原语的预算是 `REUSE_CATALOG_MAX_BYTES`（单一来源在
 * `packages/core/src/budgets.ts`），它必须是这里实际用于截断的那一个；同时实测出的 reuseCatalog 字节必须
 * 既不越过上限、又确实被压到接近上限（证明它是被预算约束住的，而不是碰巧很小）。任何一侧上调——改常量、
 * 或把引擎里的硬编码偷偷改大——都会让本测试或 `evals/r3-cli-and-source.test.ts` 的单一来源守卫失败。
 */
describe('shared-primitive byte budget must not grow silently', () => {
  it('is the @berrycode/core binding, still caps the engine output, and the catalogue actually saturates it', async () => {
    const core = await import('@berrycode/core');
    expect(core.REUSE_CATALOG_MAX_BYTES).toBe(REUSE_CATALOG_MAX_BYTES);
    expect(core.REUSE_CATALOG_MAX_BYTES).toBe(1200);
    // The full four-channel pack cap is a different, larger tier — keep the relationship pinned too.
    expect(PREWARM_PACK_MAX_BYTES).toBeGreaterThan(REUSE_CATALOG_MAX_BYTES);

    const repo = makeTempDir('berry-prewarm-primitive-budget-');
    const store = openTempStore(makeTempDir('berry-prewarm-primitive-budget-db-'));
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });

    // Overflow the cap by >2x, with multi-byte UTF-8 so a byte budget cannot be confused with a char count.
    const shared = Array.from({ length: 48 }, (_, idx) => {
      const tag = String(idx).padStart(2, '0');
      const head = `export function sharedPrimitive_${tag}(payload: Record<string, unknown>, 标签: string): string`;
      return `${head} { return \`共享原语-${tag}-偏移\`; }`;
    }).join('\n');
    writeFile(repo, 'src/primitives.ts', `${shared}\n`);
    expect(engine.recordGreenExports(repo, ['src/primitives.ts'])).toHaveLength(48);

    const rawPrimitiveBytes = capsuleBytes(
      store
        .listLedgerNotes(repo, 'shared_primitive')
        .map((n) => `${n.scopePath}: ${n.title} — ${n.summary}`)
        .join('\n'),
    );
    expect(rawPrimitiveBytes).toBeGreaterThan(REUSE_CATALOG_MAX_BYTES * 2);

    const catalog = engine.compileSliceReuseCatalog('run-budget', ['src/primitives.ts']);
    const measured = capsuleBytes(catalog);
    expect(measured).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    // Saturated: the engine packs the primitive catalogue up to the budget, it does not stop early.
    expect(measured).toBeGreaterThan(REUSE_CATALOG_MAX_BYTES - 400);

    // The full pack never regresses past the primitive cap either, and `reuseCatalog` stays inside it after clamping.
    writeFile(repo, 'src/feature/handler.ts', "export function handle(): void { sharedPrimitive_00({}, ''); }\n");
    const pack = await engine.buildSubagentPack({
      repoRoot: repo,
      runId: 'run-budget',
      unitId: 'u-budget',
      targetPaths: ['src/feature/handler.ts'],
    });
    expect(pack.totalBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
    expect(capsuleBytes(pack.reuseCatalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
  });

  it('pins every @berrycode/core byte budget, so an upstream raise is a deliberate, reviewed edit', async () => {
    const core = await import('@berrycode/core');
    expect(core.RECALL_PREWARM_MAX_BYTES).toBe(1536);
    expect(core.CLAIM_UNIT_PREWARM_MAX_BYTES).toBe(core.RECALL_PREWARM_MAX_BYTES);
    expect(core.RECOVERY_BRIEFING_MAX_BYTES).toBe(core.RECALL_PREWARM_MAX_BYTES);
    expect(core.PREWARM_PACK_MAX_BYTES).toBe(2200);
    expect(core.PREFLIGHT_DISCOVERY_INPUT_MAX_BYTES).toBe(768);
    expect(core.REUSE_CATALOG_MAX_BYTES).toBe(1200);
  });
});
