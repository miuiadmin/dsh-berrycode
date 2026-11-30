import { spawn } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DSH_HOST_DIR = join(REPO_ROOT, 'packages', 'dsh-host');
const DSH_HOST_BUILD_SCRIPT = join(DSH_HOST_DIR, 'scripts', 'build.mjs');
const DSH_HOST_INDEX_JS = join(DSH_HOST_DIR, 'lib', 'index.js');
const DSH_HOST_CLIENT_JS = join(DSH_HOST_DIR, 'lib', 'client.js');

const CLI_DIR = join(REPO_ROOT, 'packages', 'cli');
const CLI_BUILD_SCRIPT = join(CLI_DIR, 'scripts', 'build.mjs');
const CLI_BIN_JS = join(CLI_DIR, 'lib', 'bin.js');

interface SpawnResult {
  readonly pid: number | undefined;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function spawnNodeAsync(
  args: readonly string[],
  opts: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<SpawnResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [...args], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: opts.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pid = child.pid;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', rejectPromise);
    child.on('close', (code, signal) => {
      resolvePromise({
        pid,
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function listLeftoverBuildArtifacts(pkgDir: string, ownedPids: readonly (number | undefined)[]): string[] {
  const pidSet = new Set(ownedPids.filter((p): p is number => typeof p === 'number').map(String));
  return readdirSync(pkgDir)
    .filter((entry) => {
      const m = /^\.lib-stage-(?:lock-)?(\d+)-/.exec(entry);
      return m !== null && pidSet.has(m[1]!);
    })
    .sort();
}

function findStaticSqliteImports(sourceText: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const violations: string[] = [];

  const isSqlite = (spec: string): boolean => spec === 'node:sqlite' || spec === 'sqlite';
  const record = (node: ts.Node, kind: string, spec: string): void => {
    if (!isSqlite(spec)) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    violations.push(`${kind}(${spec}) at line ${line}`);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node, 'import', node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node, 'export', node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        record(node, 'require', arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

function plantStalePublishLock(pkgDir: string, ageSeconds = 60): string {
  const lockDir = join(pkgDir, '.lib-publish.lock');
  rmSync(lockDir, { recursive: true, force: true });
  mkdirSync(lockDir);
  const backdated = new Date(Date.now() - ageSeconds * 1_000);
  utimesSync(lockDir, backdated, backdated);
  return lockDir;
}

describe('Concurrent Build Atomic Publish & Stale-Lock Resilience', () => {
  it(
    '1: runs 4 concurrent packages/dsh-host/scripts/build.mjs processes alongside 8 continuous reader imports with zero ENOENT/ERR_MODULE_NOT_FOUND and zero leftover temp artifacts',
    async () => {
      if (!existsSync(DSH_HOST_INDEX_JS) || !existsSync(DSH_HOST_CLIENT_JS)) {
        const warmup = await spawnNodeAsync([DSH_HOST_BUILD_SCRIPT]);
        expect(warmup.code, warmup.stderr).toBe(0);
      }

      const buildPromises = Array.from({ length: 4 }, () => spawnNodeAsync([DSH_HOST_BUILD_SCRIPT]));

      const existenceChecks: boolean[] = [];
      const readErrors: string[] = [];
      const importedNames: string[] = [];

      const readerPromise = (async () => {
        for (let n = 1; n <= 8; n++) {
          if (n > 1) await sleep(15);
          const bothExist = existsSync(DSH_HOST_INDEX_JS) && existsSync(DSH_HOST_CLIENT_JS);
          existenceChecks.push(bothExist);
          try {
            const mod = (await import(`${pathToFileURL(DSH_HOST_INDEX_JS).href}?v=${n}`)) as {
              readonly name?: unknown;
              readonly apply?: unknown;
            };
            expect(mod.name).toBe('dsh-berrycode');
            expect(typeof mod.apply).toBe('function');
            importedNames.push(String(mod.name));
          } catch (err) {
            const errObj = err as NodeJS.ErrnoException;
            readErrors.push(`iter=${n} code=${String(errObj?.code ?? 'UNKNOWN')} msg=${String(errObj?.message ?? err)}`);
          }
        }
      })();

      const [buildResults] = await Promise.all([Promise.all(buildPromises), readerPromise]);

      for (const [idx, res] of buildResults.entries()) {
        expect(res.signal, `dsh-host build #${idx + 1} terminated by signal`).toBeNull();
        expect(res.code, `dsh-host build #${idx + 1} failed:\n${res.stderr}`).toBe(0);
      }

      expect(existenceChecks).toHaveLength(8);
      expect(existenceChecks.every(Boolean)).toBe(true);
      expect(readErrors).toEqual([]);
      expect(readErrors.filter((e) => e.includes('ENOENT') || e.includes('ERR_MODULE_NOT_FOUND'))).toEqual([]);
      expect(importedNames).toHaveLength(8);

      expect(existsSync(DSH_HOST_INDEX_JS)).toBe(true);
      expect(existsSync(DSH_HOST_CLIENT_JS)).toBe(true);
      expect(listLeftoverBuildArtifacts(DSH_HOST_DIR, buildResults.map((r) => r.pid))).toEqual([]);
  }, Math.round(harnessBudget(30000)));

  it(
    '2: runs 4 concurrent packages/cli/scripts/build.mjs processes alongside 6 bin.js --help subprocess reads with zero static node:sqlite and zero leftover temp artifacts',
    async () => {
      if (!existsSync(CLI_BIN_JS)) {
        const warmup = await spawnNodeAsync([CLI_BUILD_SCRIPT]);
        expect(warmup.code, warmup.stderr).toBe(0);
      }

      const tmpDshHome = mkdtempSync(join(tmpdir(), 'berry-cli-build-stress-'));
      try {
        const isolatedEnv: NodeJS.ProcessEnv = {
          ...process.env,
          DSH_HOME: tmpDshHome,
        };

        const buildPromises = Array.from({ length: 4 }, () => spawnNodeAsync([CLI_BUILD_SCRIPT]));

        const cliReadPromises = Array.from({ length: 6 }, async (_, idx) => {
          if (idx > 0) await sleep(idx * 25);
          return spawnNodeAsync(['--no-warnings', CLI_BIN_JS, '--help'], {
            cwd: REPO_ROOT,
            env: isolatedEnv,
          });
        });

        const [buildResults, cliReadResults] = await Promise.all([
          Promise.all(buildPromises),
          Promise.all(cliReadPromises),
        ]);

        for (const [idx, res] of buildResults.entries()) {
          expect(res.signal, `cli build #${idx + 1} terminated by signal`).toBeNull();
          expect(res.code, `cli build #${idx + 1} failed:\n${res.stderr}`).toBe(0);
        }

        expect(cliReadResults).toHaveLength(6);
        for (const [idx, res] of cliReadResults.entries()) {
          expect(res.signal, `cli --help #${idx + 1} terminated by signal`).toBeNull();
          expect(res.code, `cli --help #${idx + 1} failed:\n${res.stderr}`).toBe(0);
          expect(res.stdout).toContain('Usage: berrycode');
          expect(res.stderr).not.toContain('ENOENT');
          expect(res.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
        }

        expect(existsSync(CLI_BIN_JS)).toBe(true);
        const binSource = readFileSync(CLI_BIN_JS, 'utf8');
        expect(findStaticSqliteImports(binSource, 'lib/bin.js')).toEqual([]);
        expect(binSource).not.toMatch(/^\s*import\b[^;\n]*['"]node:sqlite['"]/m);
        expect(listLeftoverBuildArtifacts(CLI_DIR, buildResults.map((r) => r.pid))).toEqual([]);
      } finally {
        rmSync(tmpDshHome, { recursive: true, force: true });
      }
  }, Math.round(harnessBudget(30000)));

  it(
    '3: automatically reclaims and removes stale 60s-old .lib-publish.lock in both packages/dsh-host and packages/cli',
    async () => {
      const dshHostLockDir = join(DSH_HOST_DIR, '.lib-publish.lock');
      const cliLockDir = join(CLI_DIR, '.lib-publish.lock');
      const tmpDshHome = mkdtempSync(join(tmpdir(), 'berry-stale-lock-'));

      try {
        // Part A: stale .lib-publish.lock in packages/dsh-host/
        plantStalePublishLock(DSH_HOST_DIR, 60);
        expect(existsSync(dshHostLockDir)).toBe(true);
        expect(Date.now() - statSync(dshHostLockDir).mtimeMs).toBeGreaterThanOrEqual(55_000);

        const dshBuildRes = await spawnNodeAsync([DSH_HOST_BUILD_SCRIPT]);
        expect(dshBuildRes.signal).toBeNull();
        expect(dshBuildRes.code, dshBuildRes.stderr).toBe(0);
        expect(existsSync(dshHostLockDir)).toBe(false);
        expect(listLeftoverBuildArtifacts(DSH_HOST_DIR, [dshBuildRes.pid])).toEqual([]);
        expect(existsSync(DSH_HOST_INDEX_JS)).toBe(true);
        expect(existsSync(DSH_HOST_CLIENT_JS)).toBe(true);

        const recoveredHostMod = (await import(`${pathToFileURL(DSH_HOST_INDEX_JS).href}?v=stale-recovery`)) as {
          readonly name?: unknown;
          readonly apply?: unknown;
        };
        expect(recoveredHostMod.name).toBe('dsh-berrycode');
        expect(typeof recoveredHostMod.apply).toBe('function');

        // Part B: stale .lib-publish.lock in packages/cli/
        plantStalePublishLock(CLI_DIR, 60);
        expect(existsSync(cliLockDir)).toBe(true);
        expect(Date.now() - statSync(cliLockDir).mtimeMs).toBeGreaterThanOrEqual(55_000);

        const cliBuildRes = await spawnNodeAsync([CLI_BUILD_SCRIPT]);
        expect(cliBuildRes.signal).toBeNull();
        expect(cliBuildRes.code, cliBuildRes.stderr).toBe(0);
        if (existsSync(cliLockDir)) {
          // A sibling Vitest fork running prepack may hold a fresh live lock; confirm our 60s-old stale lock was reclaimed.
          expect(Date.now() - statSync(cliLockDir).mtimeMs).toBeLessThan(15_000);
        }
        expect(listLeftoverBuildArtifacts(CLI_DIR, [cliBuildRes.pid])).toEqual([]);
        expect(existsSync(CLI_BIN_JS)).toBe(true);

        const helpRes = await spawnNodeAsync(['--no-warnings', CLI_BIN_JS, '--help'], {
          cwd: REPO_ROOT,
          env: { ...process.env, DSH_HOME: tmpDshHome },
        });
        expect(helpRes.signal).toBeNull();
        expect(helpRes.code, helpRes.stderr).toBe(0);
        expect(helpRes.stdout).toContain('Usage: berrycode');
        expect(helpRes.stderr).toBe('');
      } finally {
        rmSync(dshHostLockDir, { recursive: true, force: true });
        rmSync(cliLockDir, { recursive: true, force: true });
        rmSync(tmpDshHome, { recursive: true, force: true });
      }
  }, Math.round(harnessBudget(30000)));
});
