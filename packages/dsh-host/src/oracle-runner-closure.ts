/**
 * Oracle runner closure: resolve the binary an oracle argv runs (node_modules/.bin/<bin>, a pnpm/npx/yarn/bunx
 * wrapper target, or `node node_modules/<pkg>/...`) to repo-relative paths for the shim and the owning package
 * directory, so writes to the test runner are rejected like writes to locked tests.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { normalizePosixPath } from '@berrycode/core';

const RUNNER_WRAPPERS = new Set(['npx', 'bunx', 'pnpx']);
const PM_EXEC = new Set(['pnpm', 'yarn', 'npm', 'bun']);
const PM_EXEC_SUBCMDS = new Set(['exec', 'dlx', 'x']);

/** The bin name an argv invokes, after peeling npx / pnpm exec / yarn / bun x wrappers and their flags. */
function runnerBinName(argv: readonly string[]): string | null {
  let i = 0;
  const base = (k: number): string => (argv[k] ?? '').replace(/^.*\//, '');
  while (i < argv.length) {
    const b = base(i);
    if (RUNNER_WRAPPERS.has(b)) i += 1;
    else if (PM_EXEC.has(b) && PM_EXEC_SUBCMDS.has(argv[i + 1] ?? '')) i += 2;
    else if (b === 'yarn' && argv[i + 1] && !argv[i + 1]!.startsWith('-')) i += 1;
    else break;
    while ((argv[i] ?? '').startsWith('-')) i += 1;
  }
  const head = argv[i];
  if (!head) return null;
  if (base(i) === 'node' && argv[i + 1]) return argv[i + 1]!;
  return head;
}

function repoRel(realRoot: string, abs: string): string | null {
  const rel = path.relative(realRoot, abs).replace(/\\/g, '/');
  return rel && !rel.startsWith('../') && rel !== '..' && !path.isAbsolute(rel) ? normalizePosixPath(rel) : null;
}

/** cmd-shim scripts point at the real entry via a trailing `# cmd-shim-target=` line or `$basedir/<rel>`. */
function shimTarget(shimAbs: string): string | null {
  let text: string;
  try {
    if (lstatSync(shimAbs).size > 64 * 1024) return null;
    text = readFileSync(shimAbs, 'utf8');
  } catch {
    return null;
  }
  const tagged = /# cmd-shim-target=(.+)$/m.exec(text)?.[1]?.trim();
  if (tagged) return tagged;
  const rel = /"\$basedir\/([^"]+)"/.exec(text)?.[1];
  return rel ? path.resolve(path.dirname(shimAbs), rel) : null;
}

function owningPackageDir(fromAbs: string, stopAt: string): string | null {
  let dir = path.dirname(fromAbs);
  while (dir.startsWith(stopAt) && dir !== stopAt) {
    if (existsSync(path.join(dir, 'package.json'))) return dir;
    dir = path.dirname(dir);
  }
  return null;
}

function addPackage(out: Set<string>, realRoot: string, entryAbs: string): void {
  const pkg = owningPackageDir(entryAbs, realRoot);
  if (!pkg) return;
  const rel = repoRel(realRoot, pkg);
  if (rel) out.add(rel);
  try {
    const real = repoRel(realRoot, realpathSync(pkg));
    if (real) out.add(real);
  } catch {
    // absent
  }
}

/** Repo-relative shim + package dirs for the runner of one oracle argv; empty when nothing resolves inside the repo. */
export function resolveOracleRunnerClosure(repoRoot: string, argv: readonly string[]): string[] {
  const bin = runnerBinName(argv);
  if (!bin) return [];
  let realRoot: string;
  try {
    realRoot = realpathSync(repoRoot);
  } catch {
    return [];
  }
  const out = new Set<string>();
  const shimAbs = bin.includes('/') ? path.resolve(realRoot, bin) : path.join(realRoot, 'node_modules', '.bin', bin);
  if (!existsSync(shimAbs)) return [];
  const shimRel = repoRel(realRoot, shimAbs);
  if (shimRel) out.add(shimRel);
  if (!shimRel?.split('/').includes('node_modules')) return [];
  const isLink = lstatSync(shimAbs).isSymbolicLink();
  const target = isLink ? realpathSync(shimAbs) : (shimTarget(shimAbs) ?? shimAbs);
  addPackage(out, realRoot, target);
  return [...out];
}
