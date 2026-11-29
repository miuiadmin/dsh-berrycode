import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgJson = JSON.parse(readFileSync(resolve(pkgRoot, 'package.json'), 'utf8'));

for (const [dep, spec] of Object.entries(pkgJson.dependencies ?? {})) {
  if (typeof spec === 'string' && spec.startsWith('workspace:')) {
    throw new Error(`Runtime dependency ${dep} must not use workspace:* (${spec})`);
  }
}

const outDir = resolve(pkgRoot, 'lib');
const stageDir = resolve(pkgRoot, `.lib-stage-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
mkdirSync(stageDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

try {
  await build({
    entryPoints: { bin: resolve(pkgRoot, 'src/bin.ts') },
    outdir: stageDir,
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    sourcemap: true,
    banner: { js: '#!/usr/bin/env node' },
    external: ['node:*'],
  });
  chmodSync(resolve(stageDir, 'bin.js'), 0o755);

  const staged = readdirSync(stageDir);
  const keep = new Set(staged);
  for (const name of staged) {
    renameSync(resolve(stageDir, name), resolve(outDir, name));
  }
  for (const existing of readdirSync(outDir)) {
    if (!keep.has(existing)) {
      rmSync(resolve(outDir, existing), { recursive: true, force: true });
    }
  }
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}

console.error('Built packages/cli/lib/bin.js');
