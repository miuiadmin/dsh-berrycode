import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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
let lockOwnerFile = null;
let lockCandidateDir = null;

function releasePublishLock() {
  const ownerFile = lockOwnerFile;
  if (!ownerFile) return;
  lockOwnerFile = null;
  try {
    unlinkSync(resolve(lockDir, ownerFile));
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      // best-effort cleanup
    }
  }
  try {
    rmdirSync(lockDir);
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTEMPTY' && err?.code !== 'EEXIST') {
      // best-effort cleanup
    }
  }
}

function cleanupTempArtifacts() {
  releasePublishLock();
  if (lockCandidateDir) {
    const candidate = lockCandidateDir;
    lockCandidateDir = null;
    try {
      rmSync(candidate, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
  try {
    rmSync(stageDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

async function acquirePublishLock(timeoutMs = 10_000, staleMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  const ownerFile = `owner-${token}`;
  const candidateDir = resolve(pkgRoot, `.lib-stage-lock-${token}`);
  const candidateOwnerPath = resolve(candidateDir, ownerFile);
  const isWin32Transient = (e) =>
    process.platform === 'win32'
    && (e?.code === 'EBUSY' || e?.code === 'EPERM' || e?.code === 'EACCES');
  let delayMs = 10;

  lockCandidateDir = candidateDir;
  try {
    mkdirSync(candidateDir);
    writeFileSync(candidateOwnerPath, `${process.pid}\n`, 'utf8');

    while (true) {
      try {
        renameSync(candidateDir, lockDir);
        lockOwnerFile = ownerFile;
        lockCandidateDir = null;
        return;
      } catch (err) {
        const isContention =
          err?.code === 'ENOTEMPTY'
          || err?.code === 'EEXIST'
          || isWin32Transient(err);
        if (!isContention) throw err;
        try {
          const entries = readdirSync(lockDir);
          let removedStale = false;
          for (const entry of entries) {
            if (!entry.startsWith('owner-')) continue;
            const entryPath = resolve(lockDir, entry);
            try {
              const ageMs = Date.now() - statSync(entryPath).mtimeMs;
              if (ageMs > staleMs) {
                unlinkSync(entryPath);
                removedStale = true;
              }
            } catch (entryErr) {
              if (entryErr?.code === 'ENOENT') {
                removedStale = true;
                continue;
              }
              if (isWin32Transient(entryErr)) {
                continue;
              }
              throw entryErr;
            }
          }
          if (removedStale || entries.length === 0) {
            try {
              rmdirSync(lockDir);
            } catch (rmdirErr) {
              const isRmdirIgnorable =
                rmdirErr?.code === 'ENOENT'
                || rmdirErr?.code === 'ENOTEMPTY'
                || rmdirErr?.code === 'EEXIST'
                || isWin32Transient(rmdirErr);
              if (!isRmdirIgnorable) {
                throw rmdirErr;
              }
            }
          }
        } catch (inspectErr) {
          if (inspectErr?.code !== 'ENOENT' && !isWin32Transient(inspectErr)) {
            throw inspectErr;
          }
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for publish lock: ${lockDir}`);
        }
        const jitter = Math.floor(Math.random() * 10);
        await new Promise((r) => setTimeout(r, delayMs + jitter));
        writeFileSync(candidateOwnerPath, `${process.pid}\n`, 'utf8');
        delayMs = Math.min(100, delayMs * 2);
      }
    }
  } catch (err) {
    if (lockCandidateDir === candidateDir) {
      lockCandidateDir = null;
      try {
        rmSync(candidateDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    throw err;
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
    absWorkingDir: pkgRoot,
    entryPoints: [resolve(pkgRoot, 'src/index.ts')],
    outfile: resolve(stageDir, 'index.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    // Shrink generated expressions without collapsing source lines or renaming symbols.
    minifySyntax: true,
    sourcemap: true,
    external: ['node:*', '@deepseek-ai/*'],
  });

  // The pilot is opt-in: build it separately, never import from index.ts.
  await build({
    absWorkingDir: pkgRoot,
    entryPoints: [resolve(pkgRoot, 'src/context-amplification-staging-entry.ts')],
    outfile: resolve(stageDir, 'ultracode-staging.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: ['node:*', '@deepseek-ai/*'],
  });

  const clientEntry = resolve(pkgRoot, '../client/src/index.ts');
  const clientBanner = `window.__ModuleLoader__.load({id:${JSON.stringify(pkgJson.name)},factory:function(require){var module={exports:{}};var exports=module.exports;`;
  const clientFooter = 'return module.exports;}});';
  if (existsSync(clientEntry)) {
    await build({
      absWorkingDir: pkgRoot,
      entryPoints: [clientEntry],
      outfile: resolve(stageDir, 'client.js'),
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: 'es2022',
      sourcemap: true,
      external: ['@deepseek-ai/*', 'react', 'react-dom'],
      banner: { js: clientBanner },
      footer: { js: clientFooter },
    });
    builtClient = true;
  } else {
    writeFileSync(
      resolve(stageDir, 'client.js'),
      `${clientBanner}\nexports.name='dsh-berrycode-client';exports.apply=function(){};\n${clientFooter}\n`,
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
