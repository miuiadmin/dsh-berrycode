/**
 * 导入说明符提取与依赖分类（Layer 1，零 DSH 依赖）：供 `judge-closure.ts` 计算传递式闭包使用。
 *
 * 依赖三态：
 * - `file`：解析到仓内文件（交给调用方记录哈希）；
 * - `unresolved`：静态可判但解析不到（相对路径 / tsconfig alias / 裸包 / 仓外绝对路径），必须显式记账，不得静默丢弃；
 * - 动态调用（`import(expr)` / ``import(`a${b}`)`` / `require(expr)`）不可静态判定，只计数，不进入闭包键集。
 */
import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** 区域注释（slash-star … star-slash）与 `//` 行注释：匹配前抹成空格，避免注释里的 import 文本误报。 */
const COMMENT_RE = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const STATIC_SPEC_RE = /(?:^|[^\w$.])(?:import|export)\s+(?:type\s+)?(?:[^'"();]*?\s+from\s+)?(['"])([^'"\n]+)\1/g;
const CALL_TARGET_RE = /(?:^|[^\w$.])(?:import|require)\s*\(/g;
/** 仅声明/仅类型的静态导入（`import type`、`export type { … } from`）：只进闭包，不参与失败关闭。 */
const DECLARED_SPEC_RE = /(?:^|[^\w$.])(?:import|export)\s+type\s+(?:[^'"]*?\s+from\s+)?(['"])([^'"\n]+)\1/g;
const STR_LIT_RE = /'((?:\\.|[^'\\\n])*)'|"((?:\\.|[^"\\\n])*)"|`((?:\\.|[^`\\])*)`/;
const NAMES_SPLIT_RE = [/,\s*/, /\s+/];
const ARG_WINDOW = 512;
const PY_REL_DOTS_RE = /^(\s*from\s+)(\.+)/;

/** python 相对 import 语句的模块层级信息。 */
export interface PyRelativeImport {
  /** 模块点号后的文本（`from .a.b import c` 里的 `a.b`）。 */
  readonly module: string;
  /** 头部点号个数：1 表示当前目录，2 表示父目录…… */
  readonly depth: number;
  /** `from . import a, b` 形式列出的名字。 */
  readonly names: readonly string[];
}

/** JS/TS 依赖的提取结果。 */
export interface ExtractedJsDeps {
  /** 静态可判、需要尝试解析的说明符（按出现顺序去重）。 */
  readonly specs: readonly string[];
  /** 静态语境内非常量调用的数量（`import(expr)` 等）。 */
  readonly dynamic: number;
  /** 仅类型/仅声明的说明符（运行时不存在，缺文件不构成脱锁）。 */
  readonly declared: readonly string[];
}

/** 单条依赖的解析分类。 */
export type ResolvedDep =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'unresolved'; readonly spec: string };

export const unresolvedKeyOf = (spec: string): string => `UNRESOLVED:${spec}`;

const blankComments = (text: string): string => text.replace(COMMENT_RE, (m) => m.replace(/[^\n]/g, ' '));

const unescapeJsString = (raw: string): string => raw.replace(/\\(.)/g, '$1');

const STAT_ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

/**
 * 路径是否不是普通文件：`true` = 明确不存在（ENOENT/ENOTDIR）；`false` = 存在但不是普通文件（目录等）。
 * 权限、路径过长等解析器自身异常**抛出**——不能降级成「文件缺失」，否则会被误记成 `UNRESOLVED:` 脱锁。
 */
export const isAbsentFile = (p: string): boolean => {
  try {
    const st = statSync(p);
    return !st.isFile();
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && STAT_ABSENT_CODES.has(code)) return true;
    throw err;
  }
};

/** 首个实参在闭合括号前的文本（最多 `max` 字符）；括号嵌套/引号内的右括号不算闭合。 */
export function firstArgument(argText: string, max = 4096): string {
  let quote = '';
  let depth = 0;
  for (let i = 0; i < argText.length && i < max; i += 1) {
    const ch = argText[i] as string;
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' && depth === 0) return argText.slice(0, i);
    else if (ch === ']' || ch === '}' || ch === ')') depth -= 1;
  }
  return argText;
}

/**
 * 常量调用实参：实参首个表达式必须是一个字符串/模板字面量（允许尾逗号或 `, { with: … }` 等后续实参）；
 * 含 `${…}` 的模板、以及以标识符/表达式开头的实参一律视为非常量，返回 null。
 */
export function constantCallSpec(argText: string): string | null {
  const m = STR_LIT_RE.exec(firstArgument(argText));
  if (!m || m.index !== 0) return null;
  const literal = m[1] ?? m[2] ?? m[3];
  if (literal === undefined) return null;
  const isTemplate = m[0].startsWith('`');
  if (isTemplate && literal.includes('${')) return null;
  const rest = argText.slice(m[0].length).trim();
  if (!(rest === '' || rest.startsWith(',') || rest.startsWith(')'))) return null;
  return unescapeJsString(literal);
}

/** 提取 JS/TS 静态说明符（含 `export * from`、`import type`、静态的 `import()` / `require()` 字面量），并统计不可判定调用。 */
export function extractJsDeps(text: string): ExtractedJsDeps {
  const code = blankComments(text);
  const seen = new Set<string>();
  const specs: string[] = [];
  const add = (spec: string): void => {
    if (!spec || seen.has(spec)) return;
    seen.add(spec);
    specs.push(spec);
  };
  for (const m of code.matchAll(STATIC_SPEC_RE)) add(m[2] ?? '');
  const declared = [...new Set([...code.matchAll(DECLARED_SPEC_RE)].map((m) => m[2] ?? '').filter(Boolean))];
  let dynamic = 0;
  for (const m of code.matchAll(CALL_TARGET_RE)) {
    const start = (m.index ?? 0) + m[0].length;
    const spec = constantCallSpec(code.slice(start, start + ARG_WINDOW));
    if (spec === null) dynamic += 1;
    else add(spec);
  }
  return { specs, dynamic, declared };
}

function parsePyImportNames(module: string, rest: string): readonly string[] {
  if (module) return [module];
  const head = rest.split('(')[0] ?? '';
  return head
    .split(NAMES_SPLIT_RE[0] as RegExp)
    .map((s) => s.trim().split(NAMES_SPLIT_RE[1] as RegExp)[0] ?? '')
    .filter((s) => /^[A-Za-z_][\w]*$/.test(s));
}

/** 解析单个 python 相对 import 语句（`from .a import b` / `from .. import c`）；非相对 import 返回 null。 */
export function parsePyRelativeImport(line: string): PyRelativeImport | null {
  const lead = PY_REL_DOTS_RE.exec(line);
  if (!lead) return null;
  const depth = (lead[2] ?? '').length;
  const tail = line.slice(lead[0].length);
  const m = /^([A-Za-z0-9_.]*)\s+import\s+(.*)$/.exec(tail);
  if (!m) return null;
  return { depth, module: m[1] ?? '', names: parsePyImportNames(m[1] ?? '', m[2] ?? '') };
}

/** python 相对 import 的三候选（同目录 `<name>.py` 与包 `<name>/__init__.py`），按序返回路径。 */
export function pyImportCandidates(dir: string, imp: PyRelativeImport, name: string): readonly string[] {
  let anchor = dir;
  for (let i = 1; i < imp.depth; i += 1) anchor = dirname(anchor);
  const t = name.replace(/\./g, '/');
  return [resolve(anchor, `${t}.py`), resolve(anchor, t, '__init__.py')];
}

/** 把 python 相对 import 解析成依赖：命中文件即 file，否则按 `MODULE:m` 记账为 unresolved。 */
export function resolvePyDep(dir: string, imp: PyRelativeImport, name: string): ResolvedDep {
  const hit = pyImportCandidates(dir, imp, name).find((p) => !isAbsentFile(p));
  return hit ? { kind: 'file', path: hit } : { kind: 'unresolved', spec: `PY:${'.'.repeat(imp.depth)}${name}` };
}
