/**
 * V2-R11 单一来源的字节预算常量（Layer 0，零依赖）。全部按 UTF-8 字节计。
 * 任何 Layer 1/2 模块只能从这里导入，禁止再写裸数字（`evals/r3-cli-and-source.test.ts` 静态守卫）。
 */

/** 召回 / 预热 / 恢复简报共用的小包上限：1,536 B。 */
export const RECALL_PREWARM_MAX_BYTES = 1536;

/** `claim_unit` 预热文本（含 `Co-change: ` 前缀与分隔符）的最终上限。 */
export const CLAIM_UNIT_PREWARM_MAX_BYTES = RECALL_PREWARM_MAX_BYTES;

/** 崩溃恢复简报（脱敏后）的最终上限。 */
export const RECOVERY_BRIEFING_MAX_BYTES = RECALL_PREWARM_MAX_BYTES;

/**
 * Fresh Subagent 完整预热包（四通道）的上限：2,200 B。
 *
 * 注意：这里的 2,200 是**完整包**（`capsuleBytes(JSON.stringify(pack))`）的上限，不是共享原语的预算——包的
 * `reuseCatalog` 通道另有 1,200 B 上限（见下一条 `REUSE_CATALOG_MAX_BYTES`），两者是不同层级，不要互相顶替。
 */
export const PREWARM_PACK_MAX_BYTES = 2200;

/**
 * Living Reuse Catalog（`shared_primitive` 共享原语通道：`compileSliceReuseCatalog` 的返回值与包内 `reuseCatalog`）
 * 的单通道上限：1,200 B。V2-R11 单一来源化时漏掉的一条——引擎侧长期裸写 1200，本常量是其唯一来源，
 * `packages/engines/src/context-prewarmer.ts` 只可 import / re-export，不得重新定义（`evals/r3-cli-and-source.test.ts`）。
 */
export const REUSE_CATALOG_MAX_BYTES = 1200;

/**
 * R8 消融：前置调研（preflight）每一路自由文本发现结果喂给汇总器（preflight-synthesizer）时的上限：768 B。
 * 三路合计 2,304 B，已超过Fresh Subagent 四通道预热包的 2,200 B；超出的尾部在宿主脚本内截断，不进模型上下文。
 */
export const PREFLIGHT_DISCOVERY_INPUT_MAX_BYTES = 768;

/** R8 消融：preflight 汇总器返回的发现列表（candidateRequirements / autoResolvedDecisions）各自最多保留的条数。 */
export const PREFLIGHT_DISCOVERY_LIST_MAX_ITEMS = 24;
