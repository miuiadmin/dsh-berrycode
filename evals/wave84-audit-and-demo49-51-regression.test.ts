import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTestClosureHashes,
  ContextPrewarmerEngine,
  GitWorkspaceEngine,
  runDiffGuard,
  runNativeAnalyzers,
  SqliteStateStore,
  verifyTestClosureHashes,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REAL_TS_PKG_DIR = realpathSync(resolve(REPO_ROOT, 'node_modules/typescript'));
const REAL_TS_BIN = join(REAL_TS_PKG_DIR, 'bin', 'tsc');
const REAL_TS_NODE_MODULES = dirname(REAL_TS_PKG_DIR);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wave84 Test',
      GIT_AUTHOR_EMAIL: 'wave84@example.test',
      GIT_COMMITTER_NAME: 'Wave84 Test',
      GIT_COMMITTER_EMAIL: 'wave84@example.test',
    },
    encoding: 'utf8',
  }).trim();
}

function initGitRepo(root: string): string {
  git(root, ['init', '-b', 'main']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'init']);
  return git(root, ['rev-parse', 'HEAD']);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 84 Audit Findings (W84-01..07) Targeted Regressions', () => {
  it('W84-01: TS_VFS_BUILD_SCRIPT loads typescript via pnpm-style shell shim (target path & NODE_PATH) outside monorepo', async () => {
    for (const mode of ['target-path', 'node-path'] as const) {
      const repo = makeTempDir(`w84-01-${mode}-`);
      writeFiles(repo, {
        'package.json': JSON.stringify({ name: `w84-01-${mode}`, private: true }, null, 2),
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './packages/core' }, { path: './packages/app' }],
        }, null, 2),
        'packages/core/tsconfig.json': JSON.stringify({
          compilerOptions: { composite: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, skipLibCheck: true, declaration: true, rootDir: 'src', outDir: 'dist' },
          include: ['src/**/*.ts'],
        }, null, 2),
        'packages/app/tsconfig.json': JSON.stringify({
          compilerOptions: { composite: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, skipLibCheck: true, declaration: true, rootDir: 'src', outDir: 'dist' },
          include: ['src/**/*.ts'],
          references: [{ path: '../core' }],
        }, null, 2),
        'packages/core/src/index.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
        'packages/app/src/index.ts': "import { add } from '../../core/src/index';\nexport const total: number = add(2, 3);\n",
      });

      const shimPath = join(repo, 'node_modules', '.bin', 'tsc');
      mkdirSync(dirname(shimPath), { recursive: true });
      const shimBody = mode === 'target-path'
        ? `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec node "${REAL_TS_BIN}" "$@"\n`
        : `#!/bin/sh\nNODE_PATH="${REAL_TS_NODE_MODULES}:$NODE_PATH"\nexport NODE_PATH\nexec node -e "require('typescript/bin/tsc')" "$@"\n`;
      writeFileSync(shimPath, shimBody, 'utf8');
      chmodSync(shimPath, 0o755);

      const cleanRep = await runNativeAnalyzers(repo, ['packages/app/src/index.ts']);
      const tscFindings = cleanRep.findings.filter((f) => f.analyzer === 'tsc');
      expect(tscFindings, `${mode} clean build should pass without MODULE_NOT_FOUND`).toEqual([]);
      expect(cleanRep.ok).toBe(true);
      expect(existsSync(join(repo, 'packages/core/dist'))).toBe(false);
      expect(existsSync(join(repo, 'packages/app/dist'))).toBe(false);

      // Inject cross-reference type error and verify VFS SolutionBuilder catches TS2322
      writeFileSync(
        join(repo, 'packages/app/src/index.ts'),
        "import { add } from '../../core/src/index';\nexport const total: string = add(2, 3);\n",
        'utf8',
      );
      const errRep = await runNativeAnalyzers(repo, ['packages/app/src/index.ts']);
      expect(errRep.ok).toBe(false);
      expect(errRep.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322'))).toBe(true);
      expect(existsSync(join(repo, 'packages/core/dist'))).toBe(false);
    }
  });

  it('W84-02: TS_VFS_BUILD_SCRIPT canonicalizes symlinked workspace ancestors and sys.realpath so clean-dist workspace refs resolve in VFS', async () => {
    const repo = makeTempDir('w84-02-ws-symlink-');
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'w84-02-ws', private: true }, null, 2),
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './packages/core' }, { path: './packages/app' }],
      }, null, 2),
      'packages/core/package.json': JSON.stringify({
        name: '@scope/core',
        version: '1.0.0',
        type: 'module',
        types: './dist/index.d.ts',
        exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
      }, null, 2),
      'packages/core/tsconfig.json': JSON.stringify({
        compilerOptions: { composite: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, skipLibCheck: true, declaration: true, rootDir: 'src', outDir: 'dist' },
        include: ['src/**/*.ts'],
      }, null, 2),
      'packages/core/src/index.ts': 'export function formatAmount(cents: number): string { return `${cents}`; }\n',
      'packages/app/package.json': JSON.stringify({
        name: '@scope/app',
        version: '1.0.0',
        type: 'module',
        dependencies: { '@scope/core': 'workspace:*' },
      }, null, 2),
      'packages/app/tsconfig.json': JSON.stringify({
        compilerOptions: { composite: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, skipLibCheck: true, declaration: true, rootDir: 'src', outDir: 'dist' },
        include: ['src/**/*.ts'],
        references: [{ path: '../core' }],
      }, null, 2),
      'packages/app/src/index.ts': "import { formatAmount } from '@scope/core';\nexport const label: string = formatAmount(42);\n",
    });

    // Wire .bin/tsc and workspace symlink packages/app/node_modules/@scope/core -> ../../../core (with NO dist/ on disk!)
    mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
    symlinkSync(REAL_TS_BIN, join(repo, 'node_modules', '.bin', 'tsc'));
    mkdirSync(join(repo, 'packages/app/node_modules/@scope'), { recursive: true });
    symlinkSync('../../../core', join(repo, 'packages/app/node_modules/@scope/core'));

    const cleanRep = await runNativeAnalyzers(repo, ['packages/app/src/index.ts']);
    expect(cleanRep.ok, `Unexpected TS2307/diagnostics: ${JSON.stringify(cleanRep.findings)}`).toBe(true);
    expect(cleanRep.findings.filter((f) => f.analyzer === 'tsc')).toEqual([]);
    expect(existsSync(join(repo, 'packages/core/dist'))).toBe(false);

    // Mutate downstream call to mismatch upstream type and confirm TS2345 is caught through symlinked workspace package
    writeFileSync(
      join(repo, 'packages/app/src/index.ts'),
      "import { formatAmount } from '@scope/core';\nexport const label: string = formatAmount('not-a-number');\n",
      'utf8',
    );
    const badRep = await runNativeAnalyzers(repo, ['packages/app/src/index.ts']);
    expect(badRep.ok).toBe(false);
    expect(badRep.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2345'))).toBe(true);
    expect(existsSync(join(repo, 'packages/core/dist'))).toBe(false);
  });

  it('W84-03: reconcilePostDispatch rolls back orphan destination on two-step git mv (orig -> prevDest pre-staged, prevDest -> allowed dest in dispatch)', async () => {
    const repo = makeTempDir('w84-03-twostep-mv-');
    const dshHome = makeTempDir('w84-03-dsh-');
    writeFiles(repo, {
      'locked/orig.ts': 'export const secret = 1;\n',
      'allowed/keep.ts': 'export const ok = true;\n',
    });
    initGitRepo(repo);

    // Step 1 (pre-dispatch human WIP): git mv locked/orig.ts locked/prev-dest.ts
    git(repo, ['mv', 'locked/orig.ts', 'locked/prev-dest.ts']);

    const engine = new GitWorkspaceEngine({ dshHome });
    const snap = await engine.capturePreDispatchSnapshot(repo, []);

    // Step 2 (unauthorized dispatch): git mv locked/prev-dest.ts allowed/orphan-dest.ts
    git(repo, ['mv', 'locked/prev-dest.ts', 'allowed/orphan-dest.ts']);

    const rec = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      allowedWriteGlobs: ['allowed/**'],
      lockedPaths: [],
      forbiddenGlobs: [],
    });

    expect(rec.ok).toBe(false);
    expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
    expect(rec.detail).toContain('R2_RENAME_DEST(locked/prev-dest.ts -> allowed/orphan-dest.ts)');
    expect(rec.rolledBackPaths).toContain('locked/prev-dest.ts');
    expect(rec.rolledBackPaths).toContain('allowed/orphan-dest.ts');

    // Disk & index must be restored to pre-dispatch state: prev-dest present, orphan-dest deleted, orig absent
    expect(existsSync(join(repo, 'locked/prev-dest.ts'))).toBe(true);
    expect(readFileSync(join(repo, 'locked/prev-dest.ts'), 'utf8')).toBe('export const secret = 1;\n');
    expect(existsSync(join(repo, 'allowed/orphan-dest.ts'))).toBe(false);
    expect(existsSync(join(repo, 'locked/orig.ts'))).toBe(false);

    const status = git(repo, ['status', '--porcelain']);
    expect(status).toContain('R  locked/orig.ts -> locked/prev-dest.ts');
    expect(status).not.toContain('allowed/orphan-dest.ts');
  });

  it('W84-04: followTs hashes non-relative workspace & in-repo node_modules tsconfig extends (direct, .json, exports, tsconfig, main) and catches tampering', () => {
    const repo = makeTempDir('w84-04-ts-pkg-extends-');
    writeFiles(repo, {
      'packages/tsconfig/package.json': JSON.stringify({
        name: '@org/tsconfig',
        exports: { '.': './bare-entry.json', './strict': { default: './configs/strict.json' } },
      }, null, 2),
      'packages/tsconfig/base.json': JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
      'packages/tsconfig/bare-entry.json': JSON.stringify({ extends: './base.json' }, null, 2),
      'packages/tsconfig/configs/strict.json': JSON.stringify({ compilerOptions: { noImplicitAny: true } }, null, 2),
      'node_modules/@tsconfig/node22/tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022' } }, null, 2),
      'node_modules/legacy-cfg/package.json': JSON.stringify({ name: 'legacy-cfg', tsconfig: './custom.json' }, null, 2),
      'node_modules/legacy-cfg/custom.json': JSON.stringify({ compilerOptions: { isolatedModules: true } }, null, 2),
      'packages/app/tsconfig.json': JSON.stringify({
        extends: ['@org/tsconfig', '@org/tsconfig/strict', '@tsconfig/node22/tsconfig.json', 'legacy-cfg'],
      }, null, 2),
      'packages/app/app.test.ts': 'export const ok = true;\n',
    });

    mkdirSync(join(repo, 'node_modules/@org'), { recursive: true });
    symlinkSync('../../packages/tsconfig', join(repo, 'node_modules/@org/tsconfig'));

    const hashes = computeTestClosureHashes(repo, ['packages/app/app.test.ts']);
    expect(hashes['packages/tsconfig/bare-entry.json']).toBeTruthy();
    expect(hashes['packages/tsconfig/base.json']).toBeTruthy();
    expect(hashes['packages/tsconfig/configs/strict.json']).toBeTruthy();
    expect(hashes['node_modules/@tsconfig/node22/tsconfig.json']).toBeTruthy();
    expect(hashes['node_modules/legacy-cfg/custom.json']).toBeTruthy();
    expect(Object.values(hashes)).not.toContain('SYMLINK_ESCAPE');

    expect(verifyTestClosureHashes(repo, hashes).ok).toBe(true);

    // Tamper with workspace extended config -> verifyTestClosureHashes MUST catch it
    writeFileSync(join(repo, 'packages/tsconfig/base.json'), JSON.stringify({ compilerOptions: { strict: false } }), 'utf8');
    const tampered = verifyTestClosureHashes(repo, hashes);
    expect(tampered.ok).toBe(false);
    expect(tampered.tamperedPaths).toContain('packages/tsconfig/base.json');
  });

  it('W84-05: followTs resolves in-repo symlinked directory extends cleanly without false SYMLINK_ESCAPE, while failing closed on escaping dir symlinks', () => {
    const outer = makeTempDir('w84-05-outer-');
    const repo = join(outer, 'repo');
    const outsideCfg = join(outer, 'outside-cfg');
    mkdirSync(repo, { recursive: true });
    writeFiles(outsideCfg, { 'tsconfig.json': '{"compilerOptions":{"strict":false}}\n' });
    writeFiles(repo, {
      'shared-cfg/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
      'packages/app/tsconfig.json': JSON.stringify({ extends: './cfg' }, null, 2),
      'packages/app/app.test.ts': 'export const ok = true;\n',
    });

    // Legitimate in-repo directory symlink: packages/app/cfg -> ../../shared-cfg
    symlinkSync('../../shared-cfg', join(repo, 'packages/app/cfg'));

    const hashes = computeTestClosureHashes(repo, ['packages/app/app.test.ts']);
    expect(hashes['shared-cfg/tsconfig.json']).toBeTruthy();
    expect(hashes['packages/app/cfg']).toBeUndefined();
    expect(Object.values(hashes)).not.toContain('SYMLINK_ESCAPE');
    expect(verifyTestClosureHashes(repo, hashes).ok).toBe(true);

    // Tamper with shared-cfg/tsconfig.json -> caught!
    writeFileSync(join(repo, 'shared-cfg/tsconfig.json'), '{"compilerOptions":{"strict":false}}\n', 'utf8');
    expect(verifyTestClosureHashes(repo, hashes).ok).toBe(false);

    // Escaping directory symlink must still fail closed with SYMLINK_ESCAPE
    const escapeRepo = makeTempDir('w84-05-escape-');
    writeFiles(escapeRepo, {
      'tsconfig.json': JSON.stringify({ extends: './evil-cfg' }, null, 2),
      'app.test.ts': 'export const ok = true;\n',
    });
    symlinkSync(outsideCfg, join(escapeRepo, 'evil-cfg'));

    const escapeHashes = computeTestClosureHashes(escapeRepo, ['app.test.ts']);
    expect(escapeHashes['evil-cfg']).toBe('SYMLINK_ESCAPE');
    expect(verifyTestClosureHashes(escapeRepo, escapeHashes).ok).toBe(false);
  });

  it('W84-06: ContextPrewarmerEngine preserves Unicode combining marks (Devanagari & macOS NFD) in FTS5 token search', async () => {
    const repo = makeTempDir('w84-06-unicode-marks-');
    const dshHome = makeTempDir('w84-06-dsh-');
    const nfdDir = 'src/re\u0301sume\u0301';
    const nfdFile = `${nfdDir}/nai\u0308ve.ts`;
    const indicFile = 'src/हिंदी/विद्यार्थी.ts';

    writeFiles(repo, {
      [indicFile]: 'export function score(): number { return 100; }\n',
      [nfdFile]: 'export function parse(): string { return "ok"; }\n',
    });
    initGitRepo(repo);

    const dbPath = join(dshHome, 'state.db');
    const store = SqliteStateStore.open({ dbPath });
    try {
      store.upsertLedgerNote(repo, {
        noteId: 'note-indic-1',
        kind: 'ruling_precedent',
        scopePath: 'src/हिंदी',
        title: 'हिंदी विद्यार्थी grading contract',
        summary: 'Preserve matras and viramas when indexing Devanagari modules.',
        status: 'active',
      });
      store.upsertLedgerNote(repo, {
        noteId: 'note-nfd-1',
        kind: 'ruling_precedent',
        scopePath: nfdDir,
        title: 're\u0301sume\u0301 parser',
        summary: 'Handle macOS NFD decomposed filenames for nai\u0308ve tokenizer.',
        status: 'active',
      });

      const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
      const indicPack = await prewarmer.buildSubagentPack({
        repoRoot: repo,
        runId: 'run-w84-06',
        unitId: 'u-विद्यार्थी',
        targetPaths: [indicFile],
      });
      expect(indicPack.relevantNotes.some((n) => n.includes('हिंदी') || n.includes('विद्यार्थी'))).toBe(true);

      const nfdPack = await prewarmer.buildSubagentPack({
        repoRoot: repo,
        runId: 'run-w84-06',
        unitId: 'u-nfd',
        targetPaths: [nfdFile],
      });
      expect(nfdPack.relevantNotes.some((n) => n.includes('nai\u0308ve') || n.includes('re\u0301sume\u0301'))).toBe(true);
    } finally {
      store.close();
    }
  });

  it('W84-07: parseUnifiedDiff resets current on unmatched diff --git (--no-prefix / custom prefix) so rename from never poisons previous file', () => {
    const noPrefixNoFpDiff = [
      'diff --git src/ui.ts src/ui.ts',
      '--- src/ui.ts',
      '+++ src/ui.ts',
      '@@ -1,2 +1,2 @@',
      '-if (!ready) throw new Error("wait");',
      '+if (ready) return render();',
      'diff --git src/auth/guard.ts src/util/moved.ts',
      'similarity index 90%',
      'rename from src/auth/guard.ts',
      'rename to src/util/moved.ts',
      '--- src/auth/guard.ts',
      '+++ src/util/moved.ts',
      '@@ -1,2 +1,2 @@',
      '-export const version = 1;',
      '+export const version = 2;',
    ].join('\n');

    const cleanRep = runDiffGuard({ diffText: noPrefixNoFpDiff });
    expect(cleanRep.findings.filter((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toEqual([]);
    expect(cleanRep.ok).toBe(true);

    // Custom prefix diff where the renamed security file ITSELF strips a guard MUST still be caught via pendingOld
    const customPrefixTruePosDiff = [
      'diff --git i/src/ui.ts w/src/ui.ts',
      '--- i/src/ui.ts',
      '+++ w/src/ui.ts',
      '@@ -1,1 +1,1 @@',
      '-if (!flag) throw new Error("ui");',
      '+return null;',
      'diff --git i/src/auth/token.ts w/src/helpers/plain.ts',
      'similarity index 80%',
      'rename from src/auth/token.ts',
      'rename to src/helpers/plain.ts',
      '--- i/src/auth/token.ts',
      '+++ w/src/helpers/plain.ts',
      '@@ -1,2 +1,2 @@',
      '-if (!verifyToken(req)) throw new Error("denied");',
      '+return true;',
    ].join('\n');

    const caughtRep = runDiffGuard({ diffText: customPrefixTruePosDiff });
    const secFindings = caughtRep.findings.filter((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION');
    expect(secFindings).toHaveLength(1);
    expect(secFindings[0]!.path).toBe('w/src/helpers/plain.ts');
    expect(secFindings.some((f) => f.path.includes('ui.ts'))).toBe(false);
  });
});
