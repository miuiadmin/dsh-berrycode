/**
 * The private -> public mirror boundary, in a form that SURVIVES publication.
 *
 * `scripts/publish-public.mjs` itself is stripped from the public mirror, so it
 * cannot be the source of truth for the publication-blindness guard in
 * `evals/release-workflow-and-checksums.test.ts` (fast tier: it runs in the
 * public CI as well as `pnpm run verify`). That guard used to regex the array
 * out of the publisher, which made it throw ENOENT on every public run instead
 * of checking anything. The list therefore lives here: this module is NOT on
 * the strip list, so the public tree validates its own `run:` blocks against
 * the very boundary the publisher applies.
 *
 * INVARIANT: this is the only copy of the boundary. `scripts/publish-public.mjs`
 * must import it, never redeclare it — the guard asserts that in the private
 * tree. A second copy would let the guard validate a boundary that is not the
 * one being enforced, which is the same blindness in a different shape.
 *
 * Entries are repo-relative and removed before the public commit is built.
 *
 * 注意边界的两层含义：本列表只列「路径」类剥离项。发布脚本自身（scripts/publish-public.mjs、
 * scripts/release.mjs、scripts/release-markets.mjs）不在本列表里，而是由 publish-public.mjs 在复制公开树后
 * 显式删除——所以它们同样不进入公开镜像。公开树里任何依赖这些发布脚本的断言都必须走私有树判定
 * （private-tree gate）并在公开镜像里跳过，不能假设它们存在。
 */
export const PUBLIC_STRIP_PATHS = Object.freeze([
  '.agents',
  'AGENTS.md',
  'CLAUDE.md',
  '.claude',
  '.codex',
  'docs/README.md',
]);
