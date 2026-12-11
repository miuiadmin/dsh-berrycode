/**
 * 极简 `.gitignore` 判定（Layer 1，零 DSH 依赖）：只用于区分「build 产物」与「仓内源码」。
 *
 * 支持：逐行模式、`#` 注释、`!` 取反、目录结尾 `/`、通配 `*` `?` `[]` `**`、锚定 `/` 前缀、
 * 嵌套 `.gitignore`（沿路径逐层读取，越深越优先，同一文件内后者覆盖前者）。
 *
 * 判定方向必须与 `git check-ignore` 一致：漏判「被忽略」会让 build 产物继续失败关闭（安全但错误），
 * 而误判「被忽略」会把仓内源码放行出闭包（放宽防篡改边界）。两者都要避免，
 * 因此本模块以 git 为 oracle 逐条对拍（见 `tests/r21-gitignore-matcher.test.ts`）。
 *
 * 明确不覆盖（调用方无需这些）：`.git/info/exclude`、`core.excludesFile`、大小写不敏感文件系统。
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';

/** 目录级产物名（git 仓库根下也常见）：这些目录下的文件默认视为构建产物。 */
export const BUILD_OUTPUT_RE = /(?:^|\/)(?:dist|build|out|lib|coverage|obj|target)(?:\/|$)/;

interface IgnoreRule {
  readonly re: RegExp;
  readonly negate: boolean;
  readonly dirOnly: boolean;
}

/** 仓根 → 该仓所有已加载规则的缓存键（`loadGitignore` 结果对象即规则列表）。 */
const RULE_ROOT = new WeakMap<readonly IgnoreRule[], string>();

const escapeRegex = (ch: string): string => ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');

/**
 * 把一个 gitignore 模式（已去掉 `!` 与尾部 `/`）编译为正则。
 *
 * 语义要点（对齐 git 的 `wildmatch`）：
 * - 模式含 `/`（非末尾）⇒ 相对 `.gitignore` 所在目录锚定；否则匹配任意深度的同名条目。
 * - `**/` 开头匹配零层及以上目录；`/**` 结尾匹配该目录下全部；`/**​/` 中间等价于任意层。
 * - `*` `?` 不跨 `/`；`[...]` 字符类；`\` 转义下一个字符。
 */
const globToRegex = (glob: string, base: string, leadingSlash: boolean): RegExp => {
  // 含 `/` 的模式相对自身 `.gitignore` 所在目录锚定；不含 `/` 的模式匹配任意深度的同名条目
  const anchored = leadingSlash || glob.includes('/');
  const dirPrefix = base === '' ? '' : `^${base.replace(/[.+^${}()|[\]\\]/g, '\\$&')}/`;
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i] as string;
    if (ch === '\\' && i + 1 < glob.length) {
      re += escapeRegex(glob[i + 1] as string);
      i += 1;
      continue;
    }
    if (ch === '*') {
      const isDouble = glob[i + 1] === '*';
      if (isDouble) {
        const before = i === 0 ? '' : (glob[i - 1] as string);
        const after = glob[i + 2];
        if (before === '' || before === '/') {
          if (after === '/') {
            // `**​/`：零层或多层目录
            re += '(?:.*/)?';
            i += 2;
            continue;
          }
          if (after === undefined) {
            // 末尾 `**`：该目录下全部
            re += '.*';
            i += 1;
            continue;
          }
        }
        // 其它位置的 `**` 退化为 `*`
        re += '[^/]*';
        i += 1;
        continue;
      }
      re += '[^/]*';
      continue;
    }
    if (ch === '?') {
      re += '[^/]';
      continue;
    }
    if (ch === '[') {
      const close = glob.indexOf(']', i + 2);
      if (close !== -1) {
        const body = glob.slice(i + 1, close).replace(/^!/, '^');
        re += `[${body.replace(/\\/g, '\\\\')}]`;
        i = close;
        continue;
      }
    }
    re += escapeRegex(ch);
  }
  // 锚定：必须从 `.gitignore` 所在目录的起点匹配；非锚定：任意深度同名条目
  const prefix = anchored ? `^${dirPrefix}` : `^${dirPrefix}(?:.*/)?`;
  // 目录规则同时匹配目录自身与其下所有条目
  return new RegExp(`${prefix}(?:${re})(?:/.*)?$`);
};

const parseRule = (raw: string, base: string): IgnoreRule | null => {
  // git 只把行尾的 `\r` 去掉，行内空白是有意义的
  const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (line.trim() === '' || line.startsWith('#')) return null;
  const negate = line.startsWith('!');
  let body = negate ? line.slice(1) : line;
  const dirOnly = body.endsWith('/');
  if (dirOnly) body = body.slice(0, -1);
  const leadingSlash = body.startsWith('/');
  if (leadingSlash) body = body.slice(1);
  if (body === '') return null;
  return { re: globToRegex(body, base, leadingSlash), negate, dirOnly };
};

/** 读取仓根 `.gitignore` 的规则（缺失/不可读时为空）。 */
export function loadGitignore(repoRoot: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  // 先加载仓根规则；嵌套 `.gitignore` 在 `isIgnored` 里按被判定路径逐层补读（越深越优先）
  const readInto = (dirRel: string): void => {
    let text = '';
    try {
      text = readFileSync(join(repoRoot, dirRel, '.gitignore'), 'utf8');
    } catch {
      return;
    }
    for (const line of text.split('\n')) {
      const rule = parseRule(line, dirRel);
      if (rule) rules.push(rule);
    }
  };
  readInto('');
  RULE_ROOT.set(rules, repoRoot);
  return rules;
};

/** 某目录的嵌套规则是否已加载（按 `base` 记录，避免重复读盘）。 */
const LOADED_BASES = new WeakMap<IgnoreRule[], Set<string>>();

/**
 * 把 `rel` 路径上各层目录的 `.gitignore` 规则补进 `rules`（浅层在前、深层在后，天然满足「越深越优先」）。
 * 目录不存在时跳过，不报错。
 */
const ensureNestedRules = (rules: IgnoreRule[], root: string, rel: string): void => {
  let loaded = LOADED_BASES.get(rules);
  if (!loaded) {
    loaded = new Set(['']);
    LOADED_BASES.set(rules, loaded);
  }
  const segments = rel.split('/');
  segments.pop();
  let dirRel = '';
  for (const segment of segments) {
    dirRel = dirRel === '' ? segment : `${dirRel}/${segment}`;
    if (loaded.has(dirRel)) continue;
    loaded.add(dirRel);
    let text = '';
    try {
      text = readFileSync(join(root, dirRel, '.gitignore'), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const rule = parseRule(line, dirRel);
      if (rule) rules.push(rule);
    }
  }
};

/** 仓内相对路径是否被 `.gitignore` 忽略（后者规则优先；未匹配即不忽略）。 */
export function isIgnored(rules: readonly IgnoreRule[], rel: string): boolean {
  const posix = rel.split(sep).join('/');
  if (posix === '' || posix.startsWith('../') || isAbsolute(posix)) return false;
  const root = RULE_ROOT.get(rules);
  if (root === undefined) return false;
  ensureNestedRules(rules as IgnoreRule[], root, posix);
  // 目录规则没有「不作用于子路径」的选项：任一祖先目录被目录规则忽略后，其下条目不能再被 `!` 重新包含
  // （git 根本不会进入被忽略的目录，因此 `logs/` + `!logs/keep.log` 仍然忽略 `logs/keep.log`）。
  const segments = posix.split('/');
  for (let depth = 1; depth < segments.length; depth += 1) {
    const ancestor = segments.slice(0, depth).join('/');
    for (const rule of rules) {
      if (!rule.dirOnly || rule.negate) continue;
      if (rule.re.test(ancestor)) return true;
    }
  }
  let ignored = false;
  for (const rule of rules) {
    if (!rule.re.test(posix)) continue;
    ignored = !rule.negate;
  }
  return ignored;
}
