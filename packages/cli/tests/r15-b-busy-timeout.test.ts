/**
 * R15-B: keep `busy_timeout` coverage honest — every raw `node:sqlite` connection the CLI and host open must either set
 * `busy_timeout` itself or be opened through `SqliteStateStore` / `runSqliteMigrations` (which do). `node:sqlite`
 * defaults the pragma to 0, so a bare connection would fail fast with SQLITE_BUSY while another writer holds the lock.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = join(import.meta.dirname, '..', '..', '..');

/**
 * Written connections on the CLI/host side that predate R15-B. Removing an entry is always safe; adding one needs a
 * decision (see RD-55 in `.agents/notes/implemented/2026-12-03-v2-r8-final-residual-decisions.md`).
 */
const KNOWN_UNSET: readonly string[] = ['packages/dsh-host/src/service.ts:directSqlitePauseFallback'];

function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), 'utf8');
}

function rawOpenCount(src: string): number {
  return (src.match(/new (?:sqlite\.)?DatabaseSync\(/g) ?? []).length;
}

function busyTimeoutCount(src: string): number {
  return (src.match(/PRAGMA busy_timeout\s*=\s*5000/g) ?? []).length;
}

describe('R15-B busy_timeout coverage of raw CLI/host connections', () => {
  it('R15-B: the CLI opens every raw connection with busy_timeout (bin probe, migrate lease probe, reanchor read + write)', () => {
    for (const rel of ['packages/cli/src/bin.ts', 'packages/cli/src/v2-commands.ts', 'packages/cli/src/reanchor.ts']) {
      const src = read(rel);
      const raw = rawOpenCount(src);
      const busy = busyTimeoutCount(src);
      if (rel.endsWith('v2-commands.ts')) {
        // Three raw opens: two read-only probes that do not wait on the write lock, one that feeds
        // `runSqliteMigrations` (which issues the pragma itself right after opening).
        expect(raw, rel).toBe(3);
        expect(src, rel).toContain('runSqliteMigrations(db, { dbPath })');
        continue;
      }
      expect(raw, rel).toBeGreaterThan(0);
      expect(busy, rel).toBeGreaterThanOrEqual(raw);
    }
  });

  it('the only remaining unset write connection is the documented, decision-tracked one', () => {
    const src = read('packages/dsh-host/src/service.ts');
    const count = rawOpenCount(src);
    expect(count).toBe(1);
    expect(KNOWN_UNSET).toContain('packages/dsh-host/src/service.ts:directSqlitePauseFallback');
    // It is a best-effort fallback: on failure it returns false instead of throwing, so a busy result is already handled.
    expect(src).toContain('function directSqlitePauseFallback(');
    expect(src).toMatch(/if \(changes === 0\) return false;/);
  });

  it('engine open paths keep busy_timeout next to their schema checks', () => {
    const store = read('packages/engines/src/sqlite-store.ts');
    expect(busyTimeoutCount(store)).toBeGreaterThanOrEqual(1);
    expect(store).toContain("db.exec('PRAGMA busy_timeout = 5000;');\n        assertSchemaCurrent(db);");
    const migrations = read('packages/engines/src/sqlite-migrations.ts');
    expect(busyTimeoutCount(migrations)).toBeGreaterThanOrEqual(2);
  });
});
