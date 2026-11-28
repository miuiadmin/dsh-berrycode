import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outdir = resolve(pkgRoot, 'lib');
const outfile = resolve(outdir, 'bin.js');

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

await build({
  entryPoints: { bin: resolve(pkgRoot, 'src/bin.ts') },
  outdir,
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
