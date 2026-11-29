import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

let builtClient = false;
try {
  await build({
    entryPoints: [resolve(pkgRoot, 'src/index.ts')],
    outfile: resolve(stageDir, 'index.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    sourcemap: true,
    external: ['node:*', '@deepseek-ai/*'],
  });

  const clientEntry = resolve(pkgRoot, '../client/src/index.ts');
  if (existsSync(clientEntry)) {
    await build({
      entryPoints: [clientEntry],
      outfile: resolve(stageDir, 'client.js'),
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
      resolve(stageDir, 'client.js'),
      "export const name = 'dsh-berrycode-client';\nexport function apply() {}\n",
      'utf8',
    );
  }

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

console.error(`Built packages/dsh-host/lib/index.js and lib/client.js (${builtClient ? 'client bundle' : 'minimal stub'})`);
