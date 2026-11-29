import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
const lockDir = resolve(pkgRoot, '.lib-publish.lock');
let lockHeld = false;

function releasePublishLock() {
  if (!lockHeld) return;
  lockHeld = false;
  try {
    rmSync(lockDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

function cleanupTempArtifacts() {
  releasePublishLock();
  try {
    rmSync(stageDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

async function acquirePublishLock(timeoutMs = 10_000, staleMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let delayMs = 10;
  while (true) {
    try {
      mkdirSync(lockDir);
      lockHeld = true;
      return;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const ageMs = Date.now() - statSync(lockDir).mtimeMs;
        if (ageMs > staleMs) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') continue;
        throw statErr;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for publish lock: ${lockDir}`);
      }
      const jitter = Math.floor(Math.random() * 10);
      await new Promise((r) => setTimeout(r, delayMs + jitter));
      delayMs = Math.min(100, delayMs * 2);
    }
  }
}

const onSigint = () => {
  cleanupTempArtifacts();
  process.exit(130);
};
const onSigterm = () => {
  cleanupTempArtifacts();
  process.exit(143);
};
process.once('SIGINT', onSigint);
process.once('SIGTERM', onSigterm);

let builtClient = false;
try {
  mkdirSync(outDir, { recursive: true });
  mkdirSync(stageDir, { recursive: true });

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

  await acquirePublishLock();
  try {
    const staged = readdirSync(stageDir).sort((a, b) => (
      a.endsWith('.js') && !b.endsWith('.js') ? 1
        : !a.endsWith('.js') && b.endsWith('.js') ? -1
          : a.localeCompare(b)
    ));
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
    releasePublishLock();
  }
} finally {
  process.off('SIGINT', onSigint);
  process.off('SIGTERM', onSigterm);
  cleanupTempArtifacts();
}

console.error(`Built packages/dsh-host/lib/index.js and lib/client.js (${builtClient ? 'client bundle' : 'minimal stub'})`);
