import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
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
const outfile = resolve(outDir, 'bin.js');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: { bin: resolve(pkgRoot, 'src/bin.ts') },
  outdir: outDir,
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  banner: { js: '#!/usr/bin/env node' },
  external: ['node:*'],
});

chmodSync(outfile, 0o755);
console.log('Built packages/cli/lib/bin.js');
