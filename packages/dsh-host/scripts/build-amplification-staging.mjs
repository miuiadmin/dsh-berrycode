import { createHash } from 'node:crypto';
import { linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const [flag, requested, ...rest] = process.argv.slice(2);
const report = (status, exitCode, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ status, ...fields })}\n`);
  process.exitCode = exitCode;
};
if (flag === '--help' && requested === undefined) {
  process.stdout.write('Usage: node packages/dsh-host/scripts/build-amplification-staging.mjs --out /absolute/new-staging-module.mjs\n');
} else if (flag !== '--out' || !requested || !isAbsolute(requested) || !basename(requested).endsWith('.mjs') || rest.length) {
  report('invalid-arguments', 2);
} else {
  let staging;
  try {
    const parent = realpathSync(dirname(requested));
    if (!statSync(parent).isDirectory()) throw new Error('invalid-output-directory');
    const target = join(parent, basename(requested));
    try {
      lstatSync(target);
      throw Object.assign(new Error('staging target already exists'), { code: 'EEXIST' });
    } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    staging = mkdtempSync(join(parent, '.berry-amplification-module-'));
    const outfile = join(staging, 'staging.mjs');
    await build({ entryPoints: [fileURLToPath(new URL('../src/context-amplification-staging-entry.ts', import.meta.url))],
      outfile, bundle: true, format: 'esm', platform: 'node', target: 'node22', external: ['node:*', '@deepseek-ai/*'] });
    const bytes = readFileSync(outfile);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    // Publish the completed output atomically, without replacing a prior artifact.
    linkSync(outfile, target);
    report('staging-module-built', 0, { sha256, bytes: bytes.length });
  } catch (err) {
    report(err?.code === 'EEXIST' ? 'output-exists' : 'staging-build-unavailable', 1);
  } finally { if (staging) rmSync(staging, { recursive: true, force: true }); }
}
