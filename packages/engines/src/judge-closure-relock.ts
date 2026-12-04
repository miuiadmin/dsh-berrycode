/**
 * build 成功后的「build 产物重锁」入口（Layer 1，零 DSH 依赖）。
 *
 * 锁定时缺失、构建后被补齐的 `dist/` `build/` `out/`… 依赖属于可重锁产物；`src/` `tests/` 的补齐
 * 一律不放行（否则「锁定后往源码目录加文件」就能洗白闭包）。宿主只在 build 成功后调用本入口。
 */
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { realpathOf as safeReal, toPosixPath as normPath } from './git-workspace.js';
import { computeTestClosureHashes, isSpecPresentNow } from './judge-closure.js';
import { BUILD_OUTPUT_RE, isIgnored, loadGitignore } from './judge-closure-gitignore.js';

export const UNRESOLVED_KEY_PREFIX = 'UNRESOLVED:';

/**
 * 说明符是否落在 build 输出目录（`dist/` `build/` `out/`… 且被 `.gitignore` 忽略）：
 * 只有这类「构建补齐」才允许在 build 成功后重锁放行；`src/` `tests/` 里的补齐仍按 `UNRESOLVED` 阻断。
 */
export function isBuildOutputSpec(
  absRoot: string,
  spec: string,
  testKeys: readonly string[],
  rules: ReturnType<typeof loadGitignore>,
): boolean {
  if (spec.startsWith('PY:')) return false;
  const anchors: string[] = [];
  for (const key of testKeys) anchors.push(dirname(safeReal(resolve(absRoot, key))));
  anchors.push(absRoot);
  for (const anchor of anchors) {
    const rel = normPath(relative(absRoot, resolve(anchor, spec)));
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
    if (BUILD_OUTPUT_RE.test(rel) || isIgnored(rules, rel)) return true;
  }
  return false;
}

/**
 * build 成功后由宿主调用：把锁时缺失、此刻已被构建补齐的 **build 输出** 依赖（`dist/` `build/` `out/`…
 * 且被 `.gitignore` 忽略）从 `UNRESOLVED:` 中摘掉，并按当前树重算闭包；`src/` `tests/` 的补齐一律不放行。
 * 没有任何可重锁项时返回 null（调用方沿用原闭包）。
 */
export function relockResolvedUnresolved(
  repoRoot: string,
  lockedClosureHashes: Readonly<Record<string, string>>,
): Record<string, string> | null {
  const absRoot = safeReal(repoRoot);
  const testKeys: string[] = [];
  let unresolvedCount = 0;
  for (const k of Object.keys(lockedClosureHashes)) {
    if (k.startsWith(UNRESOLVED_KEY_PREFIX)) unresolvedCount += 1;
    else testKeys.push(normPath(k));
  }
  const ignoreRules = loadGitignore(repoRoot);
  const remaining: Record<string, string> = {};
  for (const [rel, expected] of Object.entries(lockedClosureHashes)) {
    if (!rel.startsWith(UNRESOLVED_KEY_PREFIX)) continue;
    const spec = rel.slice(UNRESOLVED_KEY_PREFIX.length);
    if (isBuildOutputSpec(absRoot, spec, testKeys, ignoreRules) && isSpecPresentNow(absRoot, spec, testKeys)) continue;
    remaining[rel] = expected;
  }
  if (Object.keys(remaining).length === unresolvedCount) return null;
  return { ...computeTestClosureHashes(repoRoot, testKeys), ...remaining };
}
