/**
 * 极简 `.gitignore` 判定（Layer 1，零 DSH 依赖）：只用于区分「build 产物」与「仓内源码」。
 *
 * 支持：逐行模式、`#` 注释、`!` 取反、目录结尾 `/`、通配 `*` `?` `**`、锚定 `/` 前缀。
 * 不追求 git 全量语义（`.git/info/exclude`、嵌套 `.gitignore`），够用即可：调用方只在
 * 「放行 build 产物」这一处用它，误判的方向是**更保守**（宁可当源码、继续失败关闭）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 目录级产物名（git 仓库根下也常见）：这些目录下的文件默认视为构建产物。 */
export const BUILD_OUTPUT_RE = /(?:^|\/)(?:dist|build|out|lib|coverage|obj|target)(?:\/|$)/;

interface IgnoreRule {
  readonly re: RegExp;
  readonly negate: boolean;
  readonly dirOnly: boolean;
}

const globToRegex = (glob: string): RegExp => {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i] as string;
    if (ch === '*' && glob[i + 1] === '*') {
      re += '.*';
      i += 1;
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}(?:/.*)?$`);
};

const parseRule = (raw: string): IgnoreRule | null => {
  const line = raw.trim();
  if (line === '' || line.startsWith('#')) return null;
  const negate = line.startsWith('!');
  let body = negate ? line.slice(1) : line;
  const dirOnly = body.endsWith('/');
  if (dirOnly) body = body.slice(0, -1);
  const anchored = body.startsWith('/');
  if (anchored) body = body.slice(1);
  if (body === '') return null;
  return { re: globToRegex(anchored ? body : body), negate, dirOnly };
};

/** 读取仓根 `.gitignore` 的规则（缺失/不可读时为空）。 */
export function loadGitignore(repoRoot: string): IgnoreRule[] {
  let text = '';
  try {
    text = readFileSync(join(repoRoot, '.gitignore'), 'utf8');
  } catch {
    return [];
  }
  const rules: IgnoreRule[] = [];
  for (const line of text.split('\n')) {
    const rule = parseRule(line);
    if (rule) rules.push(rule);
  }
  return rules;
}

/** 仓内相对路径是否被 `.gitignore` 忽略（后者规则优先；未匹配即不忽略）。 */
export function isIgnored(rules: readonly IgnoreRule[], rel: string): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.re.test(rel)) {
      if (rule.dirOnly && !rel.includes('/')) continue;
      ignored = !rule.negate;
    }
  }
  return ignored;
}
