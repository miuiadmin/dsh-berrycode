import { defineConfig } from 'vitest/config';
import {
  BASE_TEST_INCLUDE,
  fastExcludes,
  heavyIncludes,
  heavyShard,
  type HeavyShardName,
} from './evals/helpers/test-tiers.js';

/**
 * Test tiers (Wave 105; two-way heavy split since Wave 111). The single source
 * of truth for tier membership is `evals/helpers/test-tiers.ts`; this file only
 * maps the env var onto vitest.
 *
 *   BERRY_TEST_TIER unset / "all" -> full current suite (unchanged behaviour)
 *   BERRY_TEST_TIER=fast          -> full suite minus HEAVY_TEST_FILES
 *   BERRY_TEST_TIER=heavy         -> ONLY HEAVY_TEST_FILES (full heavy tier)
 *   BERRY_TEST_TIER=heavy-a       -> heavyShard('a') only (half of heavy)
 *   BERRY_TEST_TIER=heavy-b       -> heavyShard('b') only (the other half)
 *
 * `heavy-a` and `heavy-b` are a derived partition of `heavy`: run as two
 * parallel CI jobs with 2 forks each, they cover the full heavy tier with no
 * coverage change. The two shards are NOT perfectly balanced — see the
 * measured-balance note on `heavyShard`; the slower shard contains the 100k
 * single-file demo, which is that shard's floor. `heavy` itself is untouched so
 * `test:heavy` keeps its original behaviour.
 *
 * Local Wave 111 measurement (this host, 2 forks): 489s full heavy -> 253s on the
 * slower shard (a) and 142s on b.
 *
 * The ablation suite is orthogonal: it stays excluded in every tier unless
 * `BERRY_INCLUDE_ABLATION=1` (its own explicit gate, as before).
 *
 * NOTE: `pnpm test` intentionally means the FAST tier now. CI must call
 * `pnpm run test:all` (or run fast + heavy-a + heavy-b as parallel jobs, which
 * is what .github/workflows/ci.yml does), never bare `pnpm test`, if it wants the
 * full suite. `pnpm run verify` was updated accordingly.
 */
const ABLATION_EXCLUDE = 'evals/ablation-suite/**/*.test.ts';
const VALID_TIERS = new Set(['all', 'fast', 'heavy', 'heavy-a', 'heavy-b']);

type TestTier = 'all' | 'fast' | 'heavy' | 'heavy-a' | 'heavy-b';

function resolveTier(): TestTier {
  const raw = process.env.BERRY_TEST_TIER;
  const tier = (raw ?? '').trim().toLowerCase() || 'all';
  if (!VALID_TIERS.has(tier)) {
    throw new Error(
      `BERRY_TEST_TIER must be one of "fast", "heavy", "heavy-a", "heavy-b", "all" (or unset), ` +
        `got ${JSON.stringify(raw)}`,
    );
  }
  return tier as TestTier;
}

/** Map a heavy-split tier onto its shard, leaving the other tiers alone. */
function shardForTier(tier: TestTier): HeavyShardName | undefined {
  if (tier === 'heavy-a') return 'a';
  if (tier === 'heavy-b') return 'b';
  return undefined;
}

const tier = resolveTier();
const shard = shardForTier(tier);
const includeAblation = process.env.BERRY_INCLUDE_ABLATION === '1';

export default defineConfig({
  test: {
    include: shard
      ? [...heavyShard(shard)]
      : tier === 'heavy'
        ? heavyIncludes()
        : [...BASE_TEST_INCLUDE],
    exclude: [...(tier === 'fast' ? fastExcludes() : []), ...(includeAblation ? [] : [ABLATION_EXCLUDE])],
    environment: 'node',
    globals: false,
    testTimeout: 15_000,
    // 打磨：本套件含 36 个分钟级真实大型项目集成 Demo（fast-import + gc + tsc，5k–100k 文件），
    // 在负载/AV 扫描高的主机上并发执行偶发墙钟超时。单次重试只兜底这类瞬时资源争用超时——
    // 真实断言/安全回归会两次都失败，不会被掩盖。
    retry: 1,
    poolOptions: {
      forks: {
        // 未设置 BERRY_TEST_FORKS 时默认 2（本机常开多个并行 agent 会话，避免互相抢核）。
        // CI 按层在测试 step 上显式设置（fast=4 用满 4 vCPU runner；heavy=2 即本默认值，因为 100k
        // 演示各自在 tmp 物化大仓，多 fork 在 4 vCPU/16GB runner 上只增加争用；公开 CI 实测 3 forks 更慢），
        // 不是无条件取 runner 核数。
        maxForks: Math.max(1, Number(process.env.BERRY_TEST_FORKS) || 2),
      },
    },
  },
});
