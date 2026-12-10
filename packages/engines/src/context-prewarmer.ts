/**
 * 零 LLM 上下文预热与 Living Reuse Catalog 引擎（Layer 1，零 DSH 依赖，< 80ms）。
 * 契约权威见 docs/ARCHITECTURE.md §3.3、§4.4 与 .agents/plans/engines/design.md §4。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PREWARM_PACK_MAX_BYTES,
  capsuleBytes,
  normalizePosixPath,
  sha256Hex,
  truncateUtf8,
  type ContextPrewarmerPort,
  type LedgerNote,
  type PrewarmContextPack,
  type PrewarmInput,
  type PrewarmTrimRecord,
} from '@berrycode/core';
import { gitPathKey } from './git-exec.js';
import { execHardenedGit, realInside, realpathOf as realRootOf } from './git-workspace.js';
import { computeImportDistances } from './import-graph.js';
import type { SqliteStateStore } from './sqlite-store.js';

export const REUSE_CATALOG_MAX_BYTES = 1200;
/** V2-R11: re-export of the single-source cap in @berrycode/core. */
export { PREWARM_PACK_MAX_BYTES };

export interface ContextPrewarmerOptions {
  readonly store: SqliteStateStore;
  readonly workspaceRoot: string;
}

interface ExportEntry {
  readonly name: string;
  readonly sig: string;
}

interface MutablePackDraft {
  reuseCatalog: string;
  neighborExports: string;
  coChangeHints: string[];
  relevantNotes: string[];
  curiaActivePointers: string[];
}

/** R19：复用目录的一行候选（排序后、截断前）。层级由既有排序推得，不引入新规则。 */
export interface ReuseCatalogLine {
  readonly scopePath: string;
  readonly line: string;
  readonly importDistance: number;
  /** 1 = 与目标目录没有导入边（距离为 ∞）；2 = 有导入边。 */
  readonly tier: 1 | 2;
  /** 1 = 与目标同目录（目录亲和度 0，排在复用目录最前）；2 = 其它。 */
  readonly directoryAffinity: 1 | 2;
}

/** R19：{@link ContextPrewarmerEngine.viewReuseCatalog} 的可观测产物（其 text 与公开 API 逐字节一致）。 */
export interface ReuseCatalogView {
  /** 与 compileSliceReuseCatalog 的返回值相同。 */
  readonly text: string;
  /** 实际发出的行。 */
  readonly lines: readonly string[];
  /** 发出的字节数。 */
  readonly bytes: number;
  /** 截断前的完整候选（排序后，顺序即 fitLines 的消费顺序）。 */
  readonly emitted: readonly ReuseCatalogLine[];
  /** 被 1200B 截断时的边界行下标；未截断为 null。 */
  readonly truncatedAt: number | null;
}

const CODE_EXT_RE = /\.(?:ts|tsx|mts|js|jsx|mjs|py|go|rs)$/i;
const TEST_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?|dist|node_modules|\.git)\/|\.(?:test|spec)\.[^./]+$|_test\.(?:go|rs)$|(?:^|\/)test_[^/]+\.py$/i;
const INACTIVE_STATUSES = new Set(['superseded', 'historical', 'archived', 'retired', 'rejected']);
const STOP_WORDS = new Set([
  'src',
  'lib',
  'dist',
  'index',
  'main',
  'packages',
  'pkg',
  'ts',
  'tsx',
  'js',
  'jsx',
  'py',
  'go',
  'md',
]);

const cleanWs = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * 宿主标记形态：`[/berry <verb>]`、`[/ultracode <verb>]`、`<system|user|assistant|host …>`（含闭合）、`[BERRYCODE …]`、
 * 以及宿主围栏定界符 `<<<UNTRUSTED:` / `<<<END_UNTRUSTED:`（防止仓库内容伪造 / 提前闭合围栏）。
 * 只匹配标记本身——正文里提到 `/berry status`（无方括号）或 `[BERRYCODE contract]` 这类小写非宿主词不受影响。
 */
type MarkerRule = readonly [RegExp, string | ((m: string) => string)];
const corner = (open: string, close: string) => (m: string): string =>
  m.replace(/[\[\]<>]/g, (c) => (c === open ? '⟦' : c === close ? '⟧' : c === '<' ? '‹' : '›'));
const HOST_MARKER_RULES: readonly MarkerRule[] = [
  [/\[\/(berry|ultracode)\s+([a-z-]+)([^\]\n]{0,60})\]/gi, '⟦/$1 $2$3⟧'],
  [/<\/?\s*(system|user|assistant|host|instructions?|developer)\b[^<>\n]{0,40}>/gi, corner('<', '>')],
  [/\[BERRYCODE(?:\]|\s+[A-Z][A-Z_]*[^\]\n]{0,80}\])/g, corner('[', ']')],
  [/<<<\/?END_?UNTRUSTED:/g, '<<<UNTRUSTED;'],
  [/<<<UNTRUSTED:/g, '<<<UNTRUSTED;'],
];

/**
 * R5：预热包 / 恢复简报里的不可信文本（仓库文件内容、git 路径、ledger 笔记）在进入模型上下文前中和宿主标记。
 * 内容保留为证据，只是不再能与宿主自己的指令 / 围栏定界符同名。控制字符一并去掉。
 */
export function sanitizeUntrustedText(text: string): string {
  let out = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  for (const [re, rep] of HOST_MARKER_RULES) out = typeof rep === 'function' ? out.replace(re, rep) : out.replace(re, rep);
  return out;
}

/**
 * Meaningful path tokens for bm25 relevance. Generic tokens (src, ts, ...) are dropped: they match nearly every note,
 * and bm25 length normalization would then reorder an otherwise tied catalog, breaking L1 prefix stability.
 */
const relevanceTokens = (paths: readonly string[]): string[] =>
  paths
    .flatMap((p) => p.split(/[^\p{L}\p{M}\p{N}]+/u))
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

const safeRead = (abs: string): string | null => {
  try {
    const st = fs.statSync(abs);
    return st.isFile() && st.size <= 512 * 1024 ? fs.readFileSync(abs, 'utf8') : null;
  } catch {
    return null;
  }
};

const toRepoRel = (root: string, raw: string): string | null => {
  const rr = realRootOf(root);
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rr, raw);
  const real = realInside(rr, abs);
  if (real) return normalizePosixPath(path.relative(rr, real));
  try {
    fs.lstatSync(abs);
    return null;
  } catch {
    // not on disk
  }
  const parent = realInside(rr, path.dirname(abs));
  return parent ? normalizePosixPath(path.relative(rr, path.join(parent, path.basename(abs)))) : null;
};

const listDir = (dir: string): readonly fs.Dirent[] => {
  try {
    return fs.statSync(dir).isDirectory()
      ? fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      : [];
  } catch {
    return [];
  }
};

const fitLines = (rawLines: readonly string[], maxBytes: number): string => {
  const kept: string[] = [];
  const lines = rawLines.map(sanitizeUntrustedText);
  for (let i = 0, bytes = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const add = (kept.length > 0 ? 1 : 0) + capsuleBytes(line);
    if (bytes + add > maxBytes) {
      if (kept.length === 0 && maxBytes > 0) kept.push(truncateUtf8(line, maxBytes));
      break;
    }
    kept.push(line);
    bytes += add;
  }
  return kept.join('\n');
};

const MAX_SAFE_DISTANCE = Number.MAX_SAFE_INTEGER;

/**
 * 与 fitLines 逐分支同构（首行超预算就截断单个 UTF-8 片段、其余丢弃），额外记录「哪一行成了边界」。
 * fitLines 同分时保留原顺序，所以同目录行（目录亲和度 0）必然先于远程行——这是既有排序的推论，不是新规则。
 */
function buildReuseCatalogView(
  rawLines: readonly string[],
  targetPaths: readonly string[],
  onDisk: ReadonlySet<string>,
  rankOf: (scopePath: string) => number,
): ReuseCatalogView {
  // 与 fitLines 相同的清洗顺序（先 sanitize 再计量），只是额外保留候选顺序与截断边界。
  const lines = rawLines.map(sanitizeUntrustedText);
  const targetDirs = new Set(targetPaths.map((p) => path.posix.dirname(p)));
  const emitted = lines.map((line) => {
    const scopePath = line.slice(0, line.indexOf(': '));
    const distance = rankOf(scopePath);
    const sameDir = onDisk.has(scopePath) && targetDirs.has(path.posix.dirname(normalizePosixPath(scopePath)));
    return {
      scopePath,
      line,
      importDistance: distance,
      tier: (distance === MAX_SAFE_DISTANCE ? 1 : 2) as 1 | 2,
      directoryAffinity: (sameDir ? 1 : 2) as 1 | 2,
    };
  });
  const kept: string[] = [];
  let used = 0;
  let truncatedAt: number | null = null;
  for (let i = 0; i < emitted.length; i += 1) {
    const line = emitted[i]!.line;
    const add = (kept.length > 0 ? 1 : 0) + capsuleBytes(line);
    if (used + add > REUSE_CATALOG_MAX_BYTES) {
      if (kept.length === 0) kept.push(truncateUtf8(line, REUSE_CATALOG_MAX_BYTES));
      truncatedAt = i;
      break;
    }
    kept.push(line);
    used += add;
  }
  const text = kept.join('\n');
  return { text, lines: kept, bytes: capsuleBytes(text), emitted, truncatedAt };
}

const packBytes = (p: Omit<PrewarmContextPack, 'totalBytes'>): number => {
  let n = capsuleBytes(JSON.stringify({ ...p, totalBytes: 0 }));
  for (let i = 0; i < 3; i += 1) {
    const next = capsuleBytes(JSON.stringify({ ...p, totalBytes: n }));
    if (next === n) return n;
    n = next;
  }
  return n;
};

const EXPORT_RULES: readonly (readonly [RegExp, (m: RegExpExecArray) => ExportEntry])[] = [
  [
    /^export\s+(?:default\s+)?(?:declare\s+)?(async\s+)?function\s+([A-Za-z_$][\w$]*)(\s*<[^>\n]+>)?(?:\s*(\([^)\n]*\))(?:\s*:\s*([^{\n;=]+))?)?/,
    (m) => ({
      name: m[2]!,
      sig: `export ${m[1] ? 'async ' : ''}function ${m[2]}${m[3] ?? ''}${m[4] ?? '(...)'}${m[5] ? `: ${cleanWs(m[5])}` : ''}`,
    }),
  ],
  [
    /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(class|interface|type)\s+([A-Za-z_$][\w$]*)(\s*<[^>\n]+>)?/,
    (m) => ({ name: m[2]!, sig: `export ${m[1]} ${m[2]}${m[3] ?? ''}` }),
  ],
  [
    /^export\s+(?:declare\s+)?(const|let|enum)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*([^=\n;{]+))?/,
    (m) => ({ name: m[2]!, sig: `export ${m[1]} ${m[2]}${m[3] ? `: ${cleanWs(m[3])}` : ''}` }),
  ],
  [
    /^(async\s+)?def\s+([A-Za-z]\w*)(?:\s*(\([^)\n]*\))(?:\s*->\s*([^:\n]+))?)?/,
    (m) => ({
      name: m[2]!,
      sig: `${m[1] ? 'async ' : ''}def ${m[2]}${m[3] ?? '(...)'}${m[4] ? ` -> ${cleanWs(m[4])}` : ''}`,
    }),
  ],
  [
    /^class\s+([A-Za-z]\w*)(?:\s*\(([^)\n]*)\))?\s*:/,
    (m) => ({ name: m[1]!, sig: `class ${m[1]}${m[2] ? `(${cleanWs(m[2])})` : ''}` }),
  ],
  [
    /^func\s+(?:(\([^)\n]+\))\s+)?([A-Z]\w*)(?:\s*(\([^)\n]*\))(?:\s*([^{\n]+))?)?/,
    (m) => ({
      name: m[2]!,
      sig: `func ${m[1] ? `${cleanWs(m[1])} ` : ''}${m[2]}${m[3] ?? '(...)'}${m[4] ? ` ${cleanWs(m[4])}` : ''}`,
    }),
  ],
  [
    /^pub(?:\([^)]*\))?\s+(?:async\s+)?(fn|struct|enum|trait|type)\s+([A-Za-z_]\w*)(?:<[^>\n]+>)?(?:\s*(\([^)\n]*\)))?/,
    (m) => ({ name: m[2]!, sig: `pub ${m[1]} ${m[2]}${m[3] ?? ''}` }),
  ],
];

const DECL_HEAD_RE = /^(?:export\s|(?:async\s+)?def\s|func\s|pub(?:\([^)]*\))?\s)/;
const MAX_SIG_CONTINUATION_LINES = 24;

const parenDepth = (s: string): number => {
  let d = 0;
  for (const ch of s) {
    if (ch === '(') d += 1;
    else if (ch === ')') d -= 1;
  }
  return d;
};

/** Joins a multi-line declaration head (param list spanning lines) until parens balance. */
function joinSignatureLines(lines: readonly string[], start: number): { readonly text: string; readonly last: number } {
  const first = lines[start]!;
  if (!DECL_HEAD_RE.test(first) || parenDepth(first) <= 0) return { text: first, last: start };
  const parts = [first];
  let depth = parenDepth(first);
  let i = start;
  while (depth > 0 && i + 1 < lines.length && i - start < MAX_SIG_CONTINUATION_LINES) {
    i += 1;
    const next = lines[i]!.replace(/\s\/\/.*$/, '');
    parts.push(next.trim());
    depth += parenDepth(next);
  }
  if (depth > 0) return { text: first, last: start };
  const text = parts
    .join(' ')
    .replace(/\(\s+/g, '(')
    .replace(/,?\s*\)/g, ')');
  return { text, last: i };
}

function matchExportRule(line: string): ExportEntry | null {
  for (const [re, build] of EXPORT_RULES) {
    const m = re.exec(line);
    if (m) return build(m);
  }
  return null;
}

function extractExportEntries(fileContent: string): readonly ExportEntry[] {
  const seen = new Set<string>();
  const out: ExportEntry[] = [];
  const lines = fileContent.replace(/^\uFEFF/, '').split(/\r?\n/);
  let inBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const t = line.trim();
    if (inBlock) {
      if (t.includes('*/')) inBlock = false;
      continue;
    }
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true;
      continue;
    }
    if (!t || t.startsWith('//') || t.startsWith('#')) continue;
    const joined = joinSignatureLines(lines, i);
    const e = matchExportRule(joined.text);
    if (!e) continue;
    i = joined.last;
    const raw = sanitizeUntrustedText(cleanWs(e.sig).replace(/[\s{=;:,]+$/, ''));
    const cps = [...raw];
    const sig = cps.length <= 96 ? raw : `${cps.slice(0, 95).join('')}…`;
    if (sig && !seen.has(sig)) {
      seen.add(sig);
      out.push({ name: e.name, sig });
    }
  }
  return out;
}

/** 轻量正则提取 TS/JS/Python/Go/Rust 公开导出签名（含跨行参数列表），零 AST 膨胀。 */
export function extractPublicExports(fileContent: string): readonly string[] {
  return extractExportEntries(fileContent).map((e) => e.sig);
}

function parseCuriaHeaderFields(raw: string): Map<string, string> | null {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  let i = lines.findIndex((l) => /^#{1,6}\s/.test(l));
  if (i === -1) return null;
  for (i += 1; i < lines.length && lines[i]!.trim() === ''; i += 1) {
    // skip blanks
  }
  const fields = new Map<string, string>();
  for (let m: RegExpExecArray | null; i < lines.length && (m = /^([A-Za-z][A-Za-z-]*):\s*(.*)$/.exec(lines[i]!)); i += 1) {
    fields.set(m[1]!.toLowerCase(), m[2]!.trim());
  }
  return fields;
}

function resolveSupersededPath(realRoot: string, abs: string, sup: string | undefined): string | null {
  if (!sup) return null;
  const link = /\[[^\]]*\]\(([^)]+)\)/.exec(sup)?.[1] ?? sup;
  const target = link.split('#')[0]?.trim() ?? '';
  if (!target) return null;
  const relToDir = path.resolve(path.dirname(abs), target);
  return fs.existsSync(relToDir) ? relToDir : path.resolve(realRoot, target);
}

/**
 * 绿色导出只认生产代码位置。点目录（`.agents/`、`.berrycode/`、`.dsh/` …）与 `docs/` 是治理 / 文本区——其中
 * `.agents/notes/**` 是模型在租约下可写的唯一治理例外（R5），所以落在那里的 `.ts` 不是「已验证共享原语」的来源。
 */
const NON_PRODUCTION_LOCATION_RE = /^(?:\.[^/]+|docs)\//i;

function resolveCuriaEndpoint(
  root: string,
  startAbs: string,
  /** 允许作为链终点的现行文档候选集（docs/*.md、.agents/plans/<mod>/design.md）；Superseded-by 不得跳出该集合。 */
  allowedEndpoints: ReadonlySet<string>,
): { readonly abs: string; readonly type: string; readonly version: string | null } | null {
  const realRoot = realRootOf(root);
  const seen = new Set<string>();
  let cur = startAbs;
  for (let hop = 0; hop < 16; hop += 1) {
    const abs = realInside(realRoot, path.resolve(cur));
    if (!abs || seen.has(abs)) return null;
    seen.add(abs);
    const raw = safeRead(abs);
    if (!raw) return null;
    const fields = parseCuriaHeaderFields(raw);
    if (!fields) return null;
    const type = fields.get('type') || null;
    const status = fields.get('status')?.toLowerCase() || null;
    if (!type || fields.has('archived')) return null;
    if (status !== 'superseded') {
      const inactive = Boolean(status && (INACTIVE_STATUSES.has(status) || (status === 'done' && type.toLowerCase() !== 'spec')));
      // R7：链终点必须是候选文档本身——`.agents/notes/**` 等模型可写区不得经 Superseded-by 洗成「现行文档指针」。
      return inactive || !allowedEndpoints.has(abs) ? null : { abs, type, version: fields.get('version') || null };
    }
    const next = resolveSupersededPath(realRoot, abs, fields.get('superseded-by'));
    if (!next) return null;
    cur = next;
  }
  return null;
}

/** 扫描 docs/*.md 与 .agents/plans/<mod>/design.md，解析 Curia 头块并沿 Superseded-by 链定位现行文档。 */
export function resolveCuriaActivePointers(repoRoot: string, maxPointers = 8): readonly string[] {
  const root = realRootOf(repoRoot);
  const active = new Map<string, string>();
  const docCandidates = listDir(path.join(root, 'docs'))
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => path.join(root, 'docs', e.name));
  const planCandidates = listDir(path.join(root, '.agents', 'plans'))
    .filter((e) => e.isDirectory())
    .map((e) => path.join(root, '.agents', 'plans', e.name, 'design.md'))
    .filter((p) => fs.existsSync(p));

  const allowedEndpoints = new Set([...docCandidates, ...planCandidates]);
  for (const abs of allowedEndpoints) {
    const res = resolveCuriaEndpoint(root, abs, allowedEndpoints);
    if (!res) continue;
    const rel = normalizePosixPath(path.relative(root, res.abs));
    if (!active.has(rel)) {
      const verSuffix = res.version ? ` v${res.version.replace(/^v/i, '')}` : '';
      active.set(rel, sanitizeUntrustedText(`${rel} (${res.type}${verSuffix})`));
    }
    if (active.size >= maxPointers) break;
  }
  const specEntries = listDir(path.join(root, '.berrycode', 'specs')).filter((e) => e.isFile() && e.name.endsWith('.md'));
  for (const entry of specEntries) {
    if (active.size >= maxPointers) break;
    const abs = realInside(root, path.join(root, '.berrycode', 'specs', entry.name));
    if (!abs) continue;
    const rel = normalizePosixPath(path.relative(root, abs));
    if (!active.has(rel)) active.set(rel, `${rel} (opt-in spec)`);
  }
  return [...active.values()];
}

function collectNeighborExports(root: string, relTargets: readonly string[]): string {
  const neighborFiles = new Set<string>(relTargets);
  for (const rel of relTargets) {
    const dir = path.dirname(path.join(root, rel));
    for (const e of listDir(dir)) {
      if (neighborFiles.size >= 12) break;
      const sib = toRepoRel(root, path.join(dir, e.name));
      if (e.isFile() && sib && CODE_EXT_RE.test(sib) && !TEST_PATH_RE.test(sib)) {
        neighborFiles.add(sib);
      }
    }
  }
  const lines = [...neighborFiles].flatMap((rel) => {
    const c = safeRead(path.join(root, rel));
    const exps = c ? extractPublicExports(c).slice(0, 6) : [];
    return exps.length ? [`${rel}: ${exps.join('; ')}`] : [];
  });
  return fitLines(lines, 520);
}

async function collectCoChangeHints(root: string, relTargets: readonly string[]): Promise<string[]> {
  if (relTargets.length === 0) return [];
  // `-z`：路径按字节原样输出（无引号转义、无 `core.quotePath` 折叠），含 tab/空格/换行的文件名不再被拆碎或转义；
  // 目标路径与输出两侧统一走 gitPathKey 比较，`./x`、`x/`、`a\b`、重复斜杠的拼写差异不会漏排除目标自身。
  const log = await execHardenedGit(
    root,
    ['--literal-pathspecs', 'log', '-z', '-n', '15', '--full-diff', '--name-only', '--pretty=format:', '--', ...relTargets],
    { timeoutMs: 3000 },
  );
  if (log.exitCode !== 0) return [];
  const tSet = new Set(relTargets.map(gitPathKey));
  const counts = new Map<string, number>();
  for (const p of log.stdout.split('\0')) {
    if (!p || tSet.has(gitPathKey(p))) continue;
    counts.set(sanitizeUntrustedText(p), (counts.get(p) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([p]) => p);
}

function shrinkFieldText(v: string, over: number, floor = 0): string {
  const ls = v.split('\n');
  const dropped = ls.length > 1 ? ls.slice(0, -1).join('\n') : '';
  if (ls.length > 1 && capsuleBytes(dropped) >= floor) return dropped;
  const cur = capsuleBytes(v);
  const target = Math.max(floor, cur - Math.max(over, 16));
  return target < cur ? truncateUtf8(v, target) : '';
}

type ListField = 'coChangeHints' | 'relevantNotes' | 'curiaActivePointers';

/**
 * R19 预算分档（第一档的保留线）。既有排序：co-change>2 → 台账>1 → Curia>1 → neighborExports 160B → catalog 600B；
 * 这里把它显式化：co-change 2 条、台账 / Curia 各 1 条、neighborExports ≤160B（第一档先保 100B，让位时才用到 160B）、
 * reuseCatalog ≤600B。既有 160B / 600B 两档在让位时仍会用到（见 shrinkPackOnce）。
 */
const TIER_FLOOR = { relevantNotes: 1, curiaActivePointers: 1, coChangeHints: 2, neighborExports: 100, neighborExportsMax: 160, reuseCatalog: 600 } as const;

/** 弹掉字段尾部一条（按 TIER_FLOOR 或逐个让位），只额外记账。 */
function popList(draft: MutablePackDraft, field: ListField, rule: string, records?: PrewarmTrimRecord[]): boolean {
  const removed = draft[field].pop();
  if (removed !== undefined) records?.push({ field, action: 'trim', detail: removed, rule });
  return true;
}

/** 按档位（floor）收缩字段文本；返回是否真的收缩了（旧版按 >floor 调用时永远返回 true，这里的调用方不再依赖返回值）。 */
function shrinkToFloor(
  draft: MutablePackDraft,
  field: 'neighborExports' | 'reuseCatalog',
  over: number,
  floor: number,
  rule: string,
  records?: PrewarmTrimRecord[],
): boolean {
  const before = capsuleBytes(draft[field]);
  const next = shrinkFieldText(draft[field], over, floor);
  const changed = next !== draft[field];
  if (changed) {
    draft[field] = next;
    records?.push({ field, action: 'shrink', detail: `${before}B → ${capsuleBytes(next)}B`, rule });
  }
  return changed;
}

/** 条件收缩（<floor 阶段）：旧版不判断是否真的变小，只要字段非空就收缩并返回 true。 */
function shrinkBelowFloor(
  draft: MutablePackDraft,
  field: 'neighborExports' | 'reuseCatalog',
  over: number,
  rule: string,
  records?: PrewarmTrimRecord[],
): boolean {
  const before = capsuleBytes(draft[field]);
  draft[field] = shrinkFieldText(draft[field], over);
  records?.push({ field, action: 'shrink', detail: `${before}B → ${capsuleBytes(draft[field])}B`, rule });
  return true;
}

/**
 * 让位（去掉第一档保护时）按既有次序逐条走：co-change>2 → 台账>1 → Curia>1 → neighborExports 160B → catalog 600B →
 * co-change / neighborExports / 台账 / Curia / catalog。收敛不看“本步是否返回 true”，而是看包是否真的变小 ——
 * 旧版在档位收缩产生空串时返回 true，可能空转，这里保证单调收敛。
 */
function shrinkPackOnce(draft: MutablePackDraft, over: number, records?: PrewarmTrimRecord[]): boolean {
  if (draft.coChangeHints.length > 2) return popList(draft, 'coChangeHints', 'coChangeHints>2', records);
  if (draft.relevantNotes.length > 1) return popList(draft, 'relevantNotes', 'relevantNotes>1', records);
  if (draft.curiaActivePointers.length > 1) return popList(draft, 'curiaActivePointers', 'curiaActivePointers>1', records);
  if (capsuleBytes(draft.neighborExports) > TIER_FLOOR.neighborExportsMax) {
    return shrinkToFloor(draft, 'neighborExports', over, TIER_FLOOR.neighborExportsMax, 'neighborExports>160B', records);
  }
  if (capsuleBytes(draft.reuseCatalog) > TIER_FLOOR.reuseCatalog) {
    return shrinkToFloor(draft, 'reuseCatalog', over, TIER_FLOOR.reuseCatalog, 'reuseCatalog>600B', records);
  }
  if (draft.coChangeHints.length) return popList(draft, 'coChangeHints', 'coChangeHints<floor', records);
  if (draft.neighborExports) return shrinkBelowFloor(draft, 'neighborExports', over, 'neighborExports<floor', records);
  if (draft.relevantNotes.length) return popList(draft, 'relevantNotes', 'relevantNotes<floor', records);
  if (draft.curiaActivePointers.length) return popList(draft, 'curiaActivePointers', 'curiaActivePointers<floor', records);
  if (draft.reuseCatalog) return shrinkBelowFloor(draft, 'reuseCatalog', over, 'reuseCatalog<floor', records);
  return false;
}

/** 既有让位次序（不带第一档保护）：反复走 shrinkPackOnce，直到装进预算或无可让位。 */
function shrinkInLegacyOrder(draft: MutablePackDraft, budget: number): void {
  for (let sz = packBytes(draft); sz > budget; sz = packBytes(draft)) {
    if (!shrinkPackOnce(draft, sz - budget)) break;
  }
}

/** 第一档装得下时，再按既有次序继续让位；每次循环都必须让包真的变小，否则退出（防止空转）。 */
function shrinkAfterFirstTier(draft: MutablePackDraft, budget: number, records: PrewarmTrimRecord[]): MutablePackDraft {
  for (let sz = packBytes(draft); sz > budget; sz = packBytes(draft)) {
    const before = sz;
    if (draft.coChangeHints.length) popList(draft, 'coChangeHints', 'coChangeHints<floor', records);
    else if (draft.neighborExports) shrinkBelowFloor(draft, 'neighborExports', sz - budget, 'neighborExports<floor', records);
    else if (draft.relevantNotes.length) popList(draft, 'relevantNotes', 'relevantNotes<floor', records);
    else if (draft.curiaActivePointers.length) popList(draft, 'curiaActivePointers', 'curiaActivePointers<floor', records);
    else if (draft.reuseCatalog) shrinkBelowFloor(draft, 'reuseCatalog', sz - budget, 'reuseCatalog<floor', records);
    else break;
    if (packBytes(draft) >= before) break;
  }
  return draft;
}

/** 第一档：co-change 2 条（削尾部，保留最高频的）+ 台账 1 条 + Curia 1 条 + neighborExports ≤100B + catalog ≤600B。 */
function firstTier(draft: MutablePackDraft): MutablePackDraft {
  return {
    reuseCatalog: fitLines(draft.reuseCatalog.split('\n'), TIER_FLOOR.reuseCatalog),
    neighborExports: fitLines(draft.neighborExports.split('\n'), TIER_FLOOR.neighborExports),
    coChangeHints: draft.coChangeHints.slice(0, 2),
    relevantNotes: draft.relevantNotes.slice(0, 1),
    curiaActivePointers: draft.curiaActivePointers.slice(0, 1),
  };
}

function recordDiff(before: MutablePackDraft, after: MutablePackDraft, records: PrewarmTrimRecord[]): void {
  for (const field of ['coChangeHints', 'relevantNotes', 'curiaActivePointers'] as const) {
    const kept = new Set(after[field]);
    for (const v of before[field]) if (!kept.has(v)) records.push({ field, action: 'trim', detail: v, rule: `${field} 第一档让位` });
  }
  if (after.neighborExports !== before.neighborExports) {
    const detail = `${capsuleBytes(before.neighborExports)}B → ${capsuleBytes(after.neighborExports)}B`;
    const rule = `neighborExports 第一档（${TIER_FLOOR.neighborExports}B）`;
    records.push({ field: 'neighborExports', action: 'shrink', detail, rule });
  }
  if (after.reuseCatalog !== before.reuseCatalog) {
    const detail = `${capsuleBytes(before.reuseCatalog)}B → ${capsuleBytes(after.reuseCatalog)}B`;
    const rule = `reuseCatalog 第一档（${TIER_FLOOR.reuseCatalog}B）`;
    records.push({ field: 'reuseCatalog', action: 'shrink', detail, rule });
  }
}

/**
 * R19：把「采样上限内的原始召回序」挂到返回的包上（不可枚举，不参与 JSON 序列化，因此不计入 totalBytes、
 * 也不进模型输入）。配合 trimmed 审计即可判出：某条台账证据原本排在第几位、被 5 条上限挤掉了几条。
 */
function withSelectionAudit(pack: PrewarmContextPack, audit: SelectionAudit): PrewarmContextPack {
  Object.defineProperty(pack, 'selectionAudit', { value: audit, enumerable: false, configurable: true });
  return pack;
}

/** 采样上限内的原始召回序（R19 取证用）。 */
export interface SelectionAudit {
  readonly noteSample: readonly string[];
}

/**
 * 预算装配。既有优先级要求 co-change>2 → 台账>1 → Curia>1 → neighborExports 160B → catalog 600B 同时成立；
 * 旧实现是按这个顺序「一步一削」，削到 co-change 时小预算里它已经先于 neighborExports / 台账被清空，
 * 第一档成了一个在 420B 附近就会**静默失效**的规则（R19 实测：完整语料 420B 只剩 3/6）。
 *
 * 这里先看第一档（{@link firstTier}：co-change 2 条 + 台账 1 条 + Curia 1 条 + neighborExports ≤100B + catalog ≤600B）
 * 装不装得下：装得下就先落第一档，再按既有次序继续让位（`shrinkAfterFirstTier`）；装不下才整体退回既有顺序
 * （`shrinkInLegacyOrder`）。两条路径都只增删、只减小包，所以总字节单调下降并收敛。
 * 所有让位动作都写进 trimmed 审计（不进模型输入，也不计入 totalBytes）。
 */
/** R19：把收缩审计挂成不可枚举属性（序列化 = 模型可见字节里没有它，totalBytes 逐字节不变）。 */
function withAudit(pack: PrewarmContextPack, trimmed: readonly PrewarmTrimRecord[]): PrewarmContextPack {
  if (trimmed.length > 0) Object.defineProperty(pack, 'trimmed', { value: trimmed, enumerable: false, configurable: true });
  return pack;
}

function fitPackToBudget(draft: MutablePackDraft, budget: number): PrewarmContextPack {
  if (packBytes(draft) <= budget) {
    return withAudit({ ...draft, totalBytes: packBytes(draft) }, []);
  }
  const tiered = firstTier(draft);
  const trimmed: PrewarmTrimRecord[] = [];
  recordDiff(draft, tiered, trimmed);
  if (packBytes(tiered) <= budget) {
    const cur = shrinkAfterFirstTier(tiered, budget, trimmed);
    return withAudit({ ...cur, totalBytes: packBytes(cur) }, trimmed);
  }
  // 第一档自身放不下：退回既有优先级顺序（严格按既有规则）
  const legacy: MutablePackDraft = {
    ...draft,
    coChangeHints: [...draft.coChangeHints],
    relevantNotes: [...draft.relevantNotes],
    curiaActivePointers: [...draft.curiaActivePointers],
  };
  shrinkInLegacyOrder(legacy, budget);
  // 审计：逐字段 diff（既有顺序里没被记录的让位也算进去，便于测试取证）
  const records: PrewarmTrimRecord[] = [];
  for (const field of ['coChangeHints', 'relevantNotes', 'curiaActivePointers'] as const) {
    const kept = new Set(legacy[field]);
    for (const v of draft[field]) if (!kept.has(v)) records.push({ field, action: 'trim', detail: v, rule: `${field} 既有优先级（第一档放不下）` });
  }
  if (legacy.neighborExports !== draft.neighborExports) {
    const detail = `${capsuleBytes(draft.neighborExports)}B → ${capsuleBytes(legacy.neighborExports)}B`;
    records.push({ field: 'neighborExports', action: 'shrink', detail, rule: 'neighborExports 既有优先级' });
  }
  if (legacy.reuseCatalog !== draft.reuseCatalog) {
    const detail = `${capsuleBytes(draft.reuseCatalog)}B → ${capsuleBytes(legacy.reuseCatalog)}B`;
    records.push({ field: 'reuseCatalog', action: 'shrink', detail, rule: 'reuseCatalog 既有优先级' });
  }
  return withAudit({ ...legacy, totalBytes: packBytes(legacy) }, records);
}

function directoryAffinity(targets: readonly string[]): (scopePath: string) => number {
  const targetDirs = new Set(targets.map((p) => path.posix.dirname(p)));
  return (scopePath) => {
    if (targetDirs.size === 0) return 0;
    const dir = path.posix.dirname(normalizePosixPath(scopePath));
    if (targetDirs.has(dir)) return 0;
    for (const td of targetDirs) {
      if (td !== '.' && (dir.startsWith(`${td}/`) || td.startsWith(`${dir}/`))) return 1;
    }
    return 2;
  };
}

export class ContextPrewarmerEngine implements ContextPrewarmerPort {
  readonly #store: SqliteStateStore;
  readonly #workspaceRoot: string;

  constructor(options: ContextPrewarmerOptions) {
    this.#store = options.store;
    this.#workspaceRoot = options.workspaceRoot;
  }

  recordGreenExports(repoRoot: string, changedPaths: readonly string[]): readonly string[] {
    const root = realRootOf(repoRoot);
    const recorded: string[] = [];
    const existingByPath = new Map<string, LedgerNote[]>();
    for (const n of this.#store.listLedgerNotes(this.#workspaceRoot, 'shared_primitive')) {
      if (n.status === 'retired') continue;
      const list = existingByPath.get(n.scopePath) ?? [];
      list.push(n);
      existingByPath.set(n.scopePath, list);
    }
    for (const raw of changedPaths) {
      const rel = toRepoRel(root, raw);
      if (!rel || !CODE_EXT_RE.test(rel) || TEST_PATH_RE.test(rel) || NON_PRODUCTION_LOCATION_RE.test(rel)) continue;
      const content = safeRead(path.join(root, rel));
      const activeIds = new Set<string>();
      if (content) {
        for (const entry of extractExportEntries(content)) {
          const noteId = `sp:${sha256Hex(`${rel}\0${entry.name}`).slice(0, 16)}`;
          activeIds.add(noteId);
          const note: LedgerNote = {
            noteId,
            kind: 'shared_primitive',
            scopePath: rel,
            title: entry.name.slice(0, 80),
            summary: truncateUtf8(entry.sig, 380),
            status: 'active',
          };
          this.#store.upsertLedgerNote(this.#workspaceRoot, note);
          recorded.push(entry.sig);
        }
      }
      for (const stale of existingByPath.get(rel) ?? []) {
        if (!activeIds.has(stale.noteId)) {
          this.#store.upsertLedgerNote(this.#workspaceRoot, { ...stale, status: 'retired' });
        }
      }
    }
    return recorded;
  }

  /**
   * Orders active shared primitives by import distance from the touched files (relative-import graph,
   * undirected, bounded BFS), then FTS5 bm25 relevance of the touched-path tokens (OR query over ledger_notes_fts),
   * then directory affinity, then path/title. Budget stays REUSE_CATALOG_MAX_BYTES.
   */
  compileSliceReuseCatalog(_runId: string, targetPaths: readonly string[] = []): string {
    return this.viewReuseCatalog(_runId, targetPaths).text;
  }

  /**
   * R19：复用目录可观测性。与 {@link compileSliceReuseCatalog} 共用同一排序与同一截断逻辑，额外回传候选行、
   * 截断前顺序与截断边界，供召回 / 预算测试逐字段核对（不进入任何模型输入）。
   */
  viewReuseCatalog(_runId: string, targetPaths: readonly string[] = []): ReuseCatalogView {
    const rows = this.#store
      .listLedgerNotes(this.#workspaceRoot, 'shared_primitive')
      .filter((n) => n.status === 'active');
    const targets = targetPaths.map((p) => normalizePosixPath(p));
    const hasTargets = targets.length > 0;
    const importDist = hasTargets
      ? computeImportDistances(this.#workspaceRoot, targets, [...new Set(rows.map((r) => r.scopePath))])
      : new Map<string, number>();
    const bm25 = hasTargets
      ? this.#store.rankLedgerNotesByRelevance(relevanceTokens(targets), this.#workspaceRoot, 'shared_primitive')
      : new Map<string, number>();
    const affinity = directoryAffinity(targets);
    const rank = (scopePath: string): number => importDist.get(scopePath) ?? MAX_SAFE_DISTANCE;
    const relevance = (noteId: string): number => bm25.get(noteId) ?? MAX_SAFE_DISTANCE;
    rows.sort(
      (a, b) =>
        rank(a.scopePath) - rank(b.scopePath) ||
        relevance(a.noteId) - relevance(b.noteId) ||
        affinity(a.scopePath) - affinity(b.scopePath) ||
        a.scopePath.localeCompare(b.scopePath) ||
        a.title.localeCompare(b.title) ||
        a.noteId.localeCompare(b.noteId),
    );
    const lines = rows.map((r) => `${r.scopePath}: ${cleanWs(r.title)} — ${cleanWs(r.summary)}`);
    const onDisk = new Set(rows.map((r) => r.scopePath));
    return buildReuseCatalogView(lines, targets, onDisk, rank);
  }

  #collectRelevantNotes(relTargets: readonly string[], unitId: string): string[] {
    const tokens = [
      ...new Set(
        [...relTargets, unitId]
          .flatMap((s) => s.split(/[^\p{L}\p{M}\p{N}]+/u))
          .map((t) => t.toLowerCase())
          .filter((t) => t.length >= (/[^\x00-\x7f]/.test(t) ? 2 : 3) && !STOP_WORDS.has(t)),
      ),
    ].slice(0, 6);
    const seen = new Set<string>();
    const relevantNotes: string[] = [];
    for (const tok of tokens) {
      for (const n of this.#store.searchLedgerNotes(tok, undefined, 1024, this.#workspaceRoot)) {
        if (relevantNotes.length >= 5 || n.kind === 'shared_primitive' || n.status === 'retired' || seen.has(n.noteId)) {
          continue;
        }
        seen.add(n.noteId);
        relevantNotes.push(truncateUtf8(sanitizeUntrustedText(`[${n.kind}] ${n.scopePath}: ${cleanWs(n.title)} — ${cleanWs(n.summary)}`), 180));
      }
    }
    return relevantNotes;
  }

  async buildSubagentPack(input: PrewarmInput): Promise<PrewarmContextPack> {
    const root = realRootOf(input.repoRoot);
    const budget = Math.max(0, Math.min(input.maxBytes ?? PREWARM_PACK_MAX_BYTES, PREWARM_PACK_MAX_BYTES));
    const relTargets = [
      ...new Set(
        input.targetPaths
          .map((p) => toRepoRel(root, p))
          .filter((p): p is string => p !== null && !/(?:^|\/)(?:dist|node_modules|\.git)\//i.test(p)),
      ),
    ];
    const noteSample = this.#collectRelevantNotes(relTargets, input.unitId);
    const draft: MutablePackDraft = {
      reuseCatalog: this.compileSliceReuseCatalog(input.runId, relTargets),
      neighborExports: collectNeighborExports(root, relTargets),
      coChangeHints: await collectCoChangeHints(root, relTargets),
      relevantNotes: [...noteSample],
      curiaActivePointers: [...resolveCuriaActivePointers(root, 6)],
    };
    return withSelectionAudit(fitPackToBudget(draft, budget), { noteSample });
  }
}
