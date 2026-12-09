import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const directory = mkdtempSync(join(tmpdir(), 'berry-amplification-preflight-'));
const controller = new AbortController();
const abort = () => controller.abort();
process.once('SIGINT', abort);
process.once('SIGTERM', abort);
try {
  const outfile = join(directory, 'preflight.mjs');
  await build({ entryPoints: [fileURLToPath(new URL('../src/context-amplification-preflight-cli.ts', import.meta.url))],
    outfile, bundle: true, format: 'esm', platform: 'node', target: 'node22', external: ['node:*', '@deepseek-ai/*'] });
  const { runAmplificationPreflightCli } = await import(pathToFileURL(outfile).href);
  const result = await runAmplificationPreflightCli(process.argv.slice(2), process.env, controller.signal);
  process.stdout.write(`${result.text}\n`);
  process.exitCode = result.exitCode;
} catch {
  process.stdout.write('{"status":"preflight-unavailable"}\n');
  process.exitCode = 2;
} finally {
  process.removeListener('SIGINT', abort);
  process.removeListener('SIGTERM', abort);
  rmSync(directory, { recursive: true, force: true });
}
