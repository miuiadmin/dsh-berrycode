#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const RUNTIME_DEP_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'];
const CHECKSUM_FILE = 'SHA256SUMS.txt';
const PROTECTED_REPO_SUBDIRS = [
  '.git',
  '.github',
  '.agents',
  'packages',
  'scripts',
  'evals',
  'docs',
  'examples',
  'node_modules',
];

function fail(message) {
  process.stderr.write(`pack-release error: ${message}\n`);
  process.exit(1);
}

function usage() {
  process.stderr.write(
    'Usage: node scripts/pack-release.mjs --out <dir> [--tag vX.Y.Z] [--ignore-scripts]\n',
  );
}

function parseCliArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        out: { type: 'string' },
        tag: { type: 'string' },
        'ignore-scripts': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (err) {
    usage();
    fail(err instanceof Error ? err.message : String(err));
  }

  if (parsed.values.help) {
    usage();
    return {
      help: true,
      out: '',
      tag: undefined,
      ignoreScripts: false,
    };
  }

  const out = parsed.values.out?.trim();
  if (!out) {
    usage();
    fail('Missing required option: --out <dir>');
  }

  return {
    help: false,
    out,
    tag: parsed.values.tag,
    ignoreScripts: Boolean(parsed.values['ignore-scripts']),
  };
}

function readPackageJson(pkgPath) {
  if (!existsSync(pkgPath)) {
    fail(`Package manifest not found: ${pkgPath}`);
  }
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    fail(`Failed to parse ${pkgPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function assertValidSemver(version, label) {
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    fail(`Invalid semver version in ${label}: ${JSON.stringify(version)}`);
  }
}

function assertNoWorkspaceRuntimeDeps(pkg, label) {
  for (const field of RUNTIME_DEP_FIELDS) {
    const deps = pkg[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [depName, spec] of Object.entries(deps)) {
      if (typeof spec === 'string' && spec.trim().startsWith('workspace:')) {
        fail(`${label} contains forbidden runtime workspace dependency in ${field}: "${depName}": "${spec}"`);
      }
    }
  }
}

function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cursor = resolved;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  try {
    return path.join(realpathSync(cursor), ...tail);
  } catch {
    return resolved;
  }
}

function isSameOrAncestor(candidate, protectedTarget) {
  return candidate === protectedTarget || protectedTarget.startsWith(`${candidate}${path.sep}`);
}

function isSameOrDescendant(candidate, protectedDir) {
  return candidate === protectedDir || candidate.startsWith(`${protectedDir}${path.sep}`);
}

function prepareSafeOutDir(rawOut, repoRoot) {
  const outDir = path.resolve(process.cwd(), rawOut);
  const realOutDir = canonicalizePath(outDir);
  const realRepoRoot = canonicalizePath(repoRoot);
  const cwd = path.resolve(process.cwd());
  const realCwd = canonicalizePath(cwd);
  const homeDir = os.homedir() ? path.resolve(os.homedir()) : null;
  const realHomeDir = homeDir ? canonicalizePath(homeDir) : null;
  const tmpDir = os.tmpdir() ? path.resolve(os.tmpdir()) : null;
  const realTmpDir = tmpDir ? canonicalizePath(tmpDir) : null;

  const protectedRoots = new Set(
    [repoRoot, realRepoRoot, cwd, realCwd, homeDir, realHomeDir, tmpDir, realTmpDir].filter(Boolean),
  );
  const protectedSubdirs = new Set();
  for (const root of new Set([repoRoot, realRepoRoot])) {
    for (const subdir of PROTECTED_REPO_SUBDIRS) {
      protectedSubdirs.add(path.join(root, subdir));
    }
  }

  for (const candidate of new Set([outDir, realOutDir])) {
    const fsRoot = path.parse(candidate).root;
    if (candidate === fsRoot) {
      fail(`Refusing to clean unsafe --out directory: ${outDir}`);
    }
    for (const protectedRoot of protectedRoots) {
      if (isSameOrAncestor(candidate, protectedRoot)) {
        fail(`Refusing to clean unsafe --out directory: ${outDir}`);
      }
    }
    for (const protectedSubdir of protectedSubdirs) {
      if (isSameOrDescendant(candidate, protectedSubdir)) {
        fail(`Refusing to clean unsafe --out directory: ${outDir}`);
      }
    }
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  return outDir;
}

function parseNpmPackOutput(stdout, pkgLabel) {
  const trimmed = stdout.trim();
  const candidates = [trimmed];
  const lastNewlineArray = trimmed.lastIndexOf('\n[');
  if (lastNewlineArray !== -1) {
    candidates.push(trimmed.slice(lastNewlineArray + 1));
  }
  const firstBracket = trimmed.indexOf('[');
  if (firstBracket > 0) {
    candidates.push(trimmed.slice(firstBracket));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0]?.filename === 'string') {
        return parsed[0];
      }
    } catch {
      // Try next JSON slice candidate.
    }
  }

  fail(`Unable to parse JSON output from npm pack for ${pkgLabel}`);
}

function packPackage({ pkgDir, pkgLabel, targetFilename, outDir, ignoreScripts }) {
  const packArgs = [
    'pack',
    '--json',
    '--pack-destination',
    outDir,
    ...(ignoreScripts ? ['--ignore-scripts'] : []),
  ];

  let stdout;
  try {
    stdout = execFileSync('npm', packArgs, {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr ?? '').trim() : '';
    const detail = stderr || (err instanceof Error ? err.message : String(err));
    fail(`npm pack failed for ${pkgLabel}: ${detail}`);
  }

  const entry = parseNpmPackOutput(stdout, pkgLabel);
  const packedName = path.basename(entry.filename);
  const packedPath = path.join(outDir, packedName);
  if (!existsSync(packedPath)) {
    fail(`Expected tarball not found after npm pack for ${pkgLabel}: ${packedPath}`);
  }

  const targetPath = path.join(outDir, targetFilename);
  if (packedPath !== targetPath) {
    renameSync(packedPath, targetPath);
  }

  const content = readFileSync(targetPath);
  const sha256 = createHash('sha256').update(content).digest('hex');
  const bytes = statSync(targetPath).size;

  return {
    name: targetFilename,
    sha256,
    bytes,
  };
}

function main() {
  const { help, out, tag: inputTag, ignoreScripts } = parseCliArgs(process.argv.slice(2));
  if (help) return;
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');

  const hostDir = path.join(repoRoot, 'packages', 'dsh-host');
  const cliDir = path.join(repoRoot, 'packages', 'cli');
  const hostPkgPath = path.join(hostDir, 'package.json');
  const cliPkgPath = path.join(cliDir, 'package.json');

  const hostPkg = readPackageJson(hostPkgPath);
  const cliPkg = readPackageJson(cliPkgPath);

  assertValidSemver(hostPkg.version, 'packages/dsh-host/package.json');
  assertValidSemver(cliPkg.version, 'packages/cli/package.json');

  if (hostPkg.version !== cliPkg.version) {
    fail(
      `Version mismatch between packages/dsh-host/package.json (${hostPkg.version}) and packages/cli/package.json (${cliPkg.version})`,
    );
  }

  assertNoWorkspaceRuntimeDeps(hostPkg, 'packages/dsh-host/package.json');
  assertNoWorkspaceRuntimeDeps(cliPkg, 'packages/cli/package.json');

  const version = hostPkg.version;
  const expectedTag = `v${version}`;
  if (inputTag !== undefined && inputTag !== expectedTag) {
    fail(
      `Tag/version mismatch: --tag "${inputTag}" does not match version "${version}" (expected "${expectedTag}")`,
    );
  }
  const tag = inputTag ?? expectedTag;

  const outDir = prepareSafeOutDir(out, repoRoot);

  const targets = [
    {
      pkgDir: hostDir,
      pkgLabel: 'packages/dsh-host',
      targetFilename: `dsh-berrycode-${version}.tgz`,
    },
    {
      pkgDir: cliDir,
      pkgLabel: 'packages/cli',
      targetFilename: `berrycode-cli-${version}.tgz`,
    },
  ];

  const files = targets
    .map((target) => packPackage({ ...target, outDir, ignoreScripts }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const checksumLines = files.map((file) => `${file.sha256}  ${file.name}\n`).join('');
  writeFileSync(path.join(outDir, CHECKSUM_FILE), checksumLines, 'utf8');

  const manifest = {
    version,
    tag,
    files,
    checksumFile: CHECKSUM_FILE,
  };
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

main();
