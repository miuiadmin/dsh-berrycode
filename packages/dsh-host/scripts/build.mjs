import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [resolve(pkgRoot, 'src/index.ts')],
  outfile: resolve(outDir, 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  external: ['node:*', '@deepseek-ai/*'],
});

const clientEntry = resolve(pkgRoot, '../client/src/index.ts');
let builtClient = false;
if (existsSync(clientEntry)) {
  await build({
    entryPoints: [clientEntry],
    outfile: resolve(outDir, 'client.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    sourcemap: true,
    external: ['@deepseek-ai/*', 'react', 'react-dom'],
  });
  builtClient = true;
} else {
  writeFileSync(
    resolve(outDir, 'client.js'),
    "export const name = 'dsh-berrycode-client';\nexport function apply() {}\n",
    'utf8',
  );
}

console.error(`Built packages/dsh-host/lib/index.js and lib/client.js (${builtClient ? 'client bundle' : 'minimal stub'})`);
