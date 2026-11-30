#!/usr/bin/env node
/**
 * 巨型 E2E 演示运行器（每晚定时 / 手动触发，见 .github/workflows/mega-demos.yml）。
 *
 * 为什么需要它：本仓的演示按规模分档，20,000–90,000 文件那批在 2 vCPU 的 GitHub runner 上
 * 会跑成一小时级的作业。把它们塞进主 CI 只会让每次 push 都超时；把它们删掉又会让规模退化
 * 直到发版才发现。折中：主 CI 跑中小规模（快反馈），本脚本承担巨型规模，每晚跑一次。
 *
 * 用法：
 *   node scripts/run-mega-demos.mjs --min-files 50000
 *   node scripts/run-mega-demos.mjs --min-files 20000 --max-files 60000 --only run-global-cdn
 *
 * 判定：任一演示非 0 退出即整体失败；末尾输出汇总表（通过/失败/耗时）。
 * 性能断言走 `examples/perf-budget.mjs` 的机器预算，CI 侧用环境变量放大（只放大不缩小）。
 */
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLES_DIR = join(REPO_ROOT, 'examples');

function parseArgs(argv) {
  const opts = { minFiles: 50000, maxFiles: Number.POSITIVE_INFINITY, only: null, timeoutMs: 1800_000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--min-files') opts.minFiles = Number(argv[++i]);
    else if (arg === '--max-files') opts.maxFiles = Number(argv[++i]);
    else if (arg === '--only') opts.only = String(argv[++i]);
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isFinite(opts.minFiles) || opts.minFiles < 0) throw new Error('--min-files must be a non-negative number');
  return opts;
}

/** 演示源码里声明的规模（`Large-Project Demo #NN` 的跟踪文件数由演示自己打印；此处用静态声明近似）。 */
function declaredScale(src) {
  const matches = [...src.matchAll(/(\d{4,6})\s*-?\s*[Ff]ile/g)].map((m) => Number(m[1]));
  const demoTitle = /Large-Project Demo #\d+[^\n]*?([\d,]{4,7})[-\s]*[Ff]ile/.exec(src);
  const explicit = demoTitle ? Number(demoTitle[1].replace(/,/g, '')) : 0;
  return Math.max(explicit, ...matches, 0);
}

function listDemos() {
  return readdirSync(EXAMPLES_DIR)
    .filter((name) => /^run-.*\.mjs$/.test(name))
    .map((name) => {
      const abs = join(EXAMPLES_DIR, name);
      return { name, file: abs, scale: declaredScale(readFileSync(abs, 'utf8')) };
    });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const demos = listDemos()
    .filter((d) => d.scale >= opts.minFiles && d.scale <= opts.maxFiles)
    .filter((d) => (opts.only ? d.name.includes(opts.only) : true))
    .sort((a, b) => a.scale - b.scale || a.name.localeCompare(b.name));

  if (demos.length === 0) {
    console.log(`[mega-demos] 没有规模在 ${opts.minFiles}..${opts.maxFiles} 文件之间的演示；跳过。`);
    return 0;
  }

  console.log(`[mega-demos] 待跑 ${demos.length} 个巨型演示（>= ${opts.minFiles} 文件）：`);
  for (const d of demos) console.log(`  - ${d.name} (~${d.scale || '动态'} files)`);

  const results = [];
  for (const demo of demos) {
    const started = Date.now();
    try {
      await execFileAsync(process.execPath, [demo.file], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: opts.timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
      });
      results.push({ name: demo.name, ok: true, ms: Date.now() - started });
      console.log(`[mega-demos] PASS ${demo.name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    } catch (err) {
      const stderrTail = String(err?.stderr ?? '').split('\n').filter(Boolean).slice(-5).join('\n');
      results.push({ name: demo.name, ok: false, ms: Date.now() - started, detail: stderrTail || String(err?.message ?? err) });
      console.error(`[mega-demos] FAIL ${demo.name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
      if (stderrTail) console.error(stderrTail);
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n[mega-demos] 汇总');
  console.log(`  通过 ${results.length - failed.length}/${results.length}，总耗时 ${(results.reduce((a, r) => a + r.ms, 0) / 1000).toFixed(1)}s`);
  for (const r of failed) console.log(`  ✗ ${r.name}`);
  return failed.length === 0 ? 0 : 1;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error('[mega-demos] 运行器自身失败：', err);
  process.exit(1);
});
