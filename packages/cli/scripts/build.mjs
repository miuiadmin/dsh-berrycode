import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(pkgRoot, 'lib/bin.js');

mkdirSync(dirname(outfile), { recursive: true });

await build({
  entryPoints: [resolve(pkgRoot, 'src/bin.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  banner: { js: '#!/usr/bin/env node' },
  external: ['node:*'],
});

chmodSync(outfile, 0o755);
console.log('Built packages/cli/lib/bin.js');
