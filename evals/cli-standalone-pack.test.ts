import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_PKG_DIR = join(REPO_ROOT, 'packages', 'cli');

interface PackedCliPackageJson {
  readonly name?: string;
  readonly version?: string;
  readonly license?: string;
  readonly engines?: Readonly<Record<string, string>>;
  readonly bin?: Readonly<Record<string, string>>;
  readonly files?: readonly string[];
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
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

function extractRelativeModuleSpecifiers(sourceText: string, fileName: string): {
  readonly staticSpecs: readonly string[];
  readonly dynamicSpecs: readonly string[];
} {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const staticSpecs = new Set<string>();
  const dynamicSpecs = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith('./') || spec.startsWith('../')) staticSpecs.add(spec);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith('./') || spec.startsWith('../')) staticSpecs.add(spec);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg) && (arg.text.startsWith('./') || arg.text.startsWith('../'))) {
        dynamicSpecs.add(arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return {
    staticSpecs: [...staticSpecs].sort(),
    dynamicSpecs: [...dynamicSpecs].sort(),
  };
}

function initFreshGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  const git = (args: readonly string[]): void => {
    execFileSync('git', [...args], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: Math.round(harnessBudget(15000)),
    });
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Standalone Test']);
  git(['config', 'user.email', 'standalone@berrycode.local']);
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'src', 'index.ts'), 'export const add = (a: number, b: number): number => a + b;\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'initial commit']);
}

describe('@berrycode/cli standalone tarball pack & execution outside monorepo', () => {
  it('packs self-contained tarball and executes --help, status, check, and selftest outside monorepo with zero node_modules', () => {
    const builtBinPath = join(CLI_PKG_DIR, 'lib', 'bin.js');
    if (!existsSync(builtBinPath)) {
      execFileSync('pnpm', ['--filter', '@berrycode/cli', 'run', 'build'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: Math.round(harnessBudget(30000)),
      });
    }
    expect(existsSync(builtBinPath)).toBe(true);

    const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-cli-standalone-')));
    try {
      expect(tmpRoot.startsWith(REPO_ROOT)).toBe(false);

      const tmpPackDir = join(tmpRoot, 'pack');
      const tmpExtractDir = join(tmpRoot, 'unpacked');
      const tmpRepoDir = join(tmpRoot, 'git-repo');
      const tmpDshHome = join(tmpRoot, 'dsh-home');
      mkdirSync(tmpPackDir, { recursive: true });
      mkdirSync(tmpExtractDir, { recursive: true });
      mkdirSync(tmpDshHome, { recursive: true });

      // 1) Pack @berrycode/cli into isolated temp destination
      execFileSync('npm', ['pack', '--pack-destination', tmpPackDir], {
        cwd: CLI_PKG_DIR,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: Math.round(harnessBudget(30000)),
      });

      const tarballs = readdirSync(tmpPackDir).filter((name) => name.endsWith('.tgz'));
      expect(tarballs).toHaveLength(1);
      const tgzPath = join(tmpPackDir, tarballs[0]!);

      // 2) Extract tarball completely outside the monorepo (zero node_modules)
      execFileSync('tar', ['-xzf', tgzPath, '-C', tmpExtractDir], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: Math.round(harnessBudget(30000)),
      });

      const unpackedPkgDir = join(tmpExtractDir, 'package');
      const unpackedLibDir = join(unpackedPkgDir, 'lib');
      const unpackedBinPath = join(unpackedLibDir, 'bin.js');
      const unpackedPkgJsonPath = join(unpackedPkgDir, 'package.json');

      expect(existsSync(unpackedPkgDir)).toBe(true);
      expect(existsSync(unpackedBinPath)).toBe(true);
      expect(existsSync(join(unpackedPkgDir, 'node_modules'))).toBe(false);
      expect(existsSync(join(tmpExtractDir, 'node_modules'))).toBe(false);
      expect(existsSync(join(unpackedPkgDir, 'src'))).toBe(false);
      expect(existsSync(join(unpackedPkgDir, 'tests'))).toBe(false);

      // 3) Verify unpacked package.json has zero runtime workspace:* dependencies & proper metadata
      const unpackedPkg = JSON.parse(readFileSync(unpackedPkgJsonPath, 'utf8')) as PackedCliPackageJson;
      expect(unpackedPkg.name).toBe('@berrycode/cli');
      expect(unpackedPkg.license).toBe('MIT');
      expect(unpackedPkg.engines?.node).toBe('>=22.19.0');
      expect(unpackedPkg.files).toContain('lib');
      expect(unpackedPkg.bin?.berrycode).toBe('./lib/bin.js');

      const runtimeWorkspaceDeps = Object.entries(unpackedPkg.dependencies ?? {}).filter(([, spec]) =>
        spec.startsWith('workspace:'),
      );
      expect(runtimeWorkspaceDeps).toEqual([]);
      expect(Object.keys(unpackedPkg.dependencies ?? {})).toEqual([]);

      // 4) Verify unpacked lib/bin.js has ZERO static node:sqlite import and all chunks exist cleanly
      const binSource = readFileSync(unpackedBinPath, 'utf8');
      expect(findStaticSqliteImports(binSource, 'lib/bin.js')).toEqual([]);
      expect(binSource).not.toMatch(/^\s*import\b[^;\n]*['"]node:sqlite['"]/m);

      const binRefs = extractRelativeModuleSpecifiers(binSource, 'lib/bin.js');
      expect(binRefs.dynamicSpecs.length).toBeGreaterThan(0);

      for (const staticSpec of binRefs.staticSpecs) {
        const absChunk = resolve(dirname(unpackedBinPath), staticSpec);
        expect(existsSync(absChunk), `Missing statically imported chunk: ${staticSpec}`).toBe(true);
        expect(findStaticSqliteImports(readFileSync(absChunk, 'utf8'), staticSpec)).toEqual([]);
      }

      // Traverse full chunk graph (static + dynamic) from bin.js: every referenced chunk must exist,
      // and zero stale/unreferenced .js files should be present in unpacked lib/
      const reachable = new Set<string>([unpackedBinPath]);
      const queue: string[] = [unpackedBinPath];
      while (queue.length > 0) {
        const current = queue.shift()!;
        const refs = extractRelativeModuleSpecifiers(readFileSync(current, 'utf8'), current);
        for (const spec of [...refs.staticSpecs, ...refs.dynamicSpecs]) {
          const target = resolve(dirname(current), spec);
          expect(existsSync(target), `Missing referenced chunk ${spec} from ${current}`).toBe(true);
          if (!reachable.has(target)) {
            reachable.add(target);
            queue.push(target);
          }
        }
      }

      const diskJsFiles = readdirSync(unpackedLibDir)
        .filter((name) => name.endsWith('.js'))
        .map((name) => join(unpackedLibDir, name))
        .sort();
      expect([...reachable].sort()).toEqual(diskJsFiles);

      const isolatedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        DSH_HOME: tmpDshHome,
      };

      // 5) Execute unpacked standalone CLI: --help
      const helpProc = spawnSync(process.execPath, ['--no-warnings', unpackedBinPath, '--help'], {
        cwd: tmpExtractDir,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(15000)),
      });
      expect(helpProc.status, helpProc.stderr).toBe(0);
      expect(helpProc.stdout).toContain('Usage: berrycode');
      expect(helpProc.stderr).toBe('');

      // 6) Execute unpacked standalone CLI: status & check on a fresh temp Git repo (zero DB created)
      initFreshGitRepo(tmpRepoDir);

      const statusProc = spawnSync(process.execPath, ['--no-warnings', unpackedBinPath, 'status'], {
        cwd: tmpRepoDir,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(15000)),
      });
      expect(statusProc.status, statusProc.stderr).toBe(0);
      expect(statusProc.stdout).toContain('IDLE');
      expect(existsSync(join(tmpDshHome, 'berrycode'))).toBe(false);

      const checkProc = spawnSync(process.execPath, ['--no-warnings', unpackedBinPath, 'check'], {
        cwd: tmpRepoDir,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(15000)),
      });
      expect(checkProc.status, checkProc.stderr).toBe(0);
      expect(checkProc.stdout).toContain('PASS');
      expect(existsSync(join(tmpDshHome, 'berrycode'))).toBe(false);

      // 7) Execute unpacked standalone CLI: selftest (12/12 PASS completely outside monorepo)
      // Leg 12 validates Curia export against .agents/tools/check-docs.mjs in the target workspace cwd.
      const tmpCuriaCwd = join(tmpRoot, 'curia-workspace');
      const curiaCheckDocsDst = join(tmpCuriaCwd, '.agents', 'tools', 'check-docs.mjs');
      mkdirSync(dirname(curiaCheckDocsDst), { recursive: true });
      copyFileSync(join(REPO_ROOT, 'evals', 'fixtures', 'check-docs.mjs'), curiaCheckDocsDst);

      const selftestProc = spawnSync(process.execPath, ['--no-warnings', unpackedBinPath, 'selftest'], {
        cwd: tmpCuriaCwd,
        env: isolatedEnv,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(25000)),
      });
      expect(selftestProc.status, `${selftestProc.stdout}\n${selftestProc.stderr}`).toBe(0);
      expect(selftestProc.stdout).toContain('PASS (12/12)');
    } finally {
      if (existsSync(tmpRoot)) {
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    }
  }, Math.round(harnessBudget(30000)));
});
