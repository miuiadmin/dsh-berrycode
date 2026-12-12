/**
 * 零 LLM 上下文预热与 Living Reuse Catalog 引擎（Layer 1，零 DSH 依赖，< 80ms）。
 * 契约权威见 docs/ARCHITECTURE.md §3.3、§4.4 与 .agents/plans/engines/design.md §4。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PREWARM_PACK_MAX_BYTES,
  REUSE_CATALOG_MAX_BYTES,
  capsuleBytes,
  normalizePosixPath,
  sha256Hex,
  truncateUtf8,
  type ContextPrewarmerPort,
  type LedgerNote,
  type PrewarmContextPack,
  type PrewarmInput,
} from '@berrycode/core';
import { gitPathKey } from './git-exec.js';
import { execHardenedGit, realInside, realpathOf as realRootOf } from './git-workspace.js';
import { computeImportDistances } from './import-graph.js';
import type { SqliteStateStore } from './sqlite-store.js';

/**
 * V2-R11 补齐：共享原语预算与 `PREWARM_PACK_MAX_BYTES` 一样单一来源于 `@berrycode/core`（`packages/core/src/budgets.ts`）。
 * 本文件只做 re-export，不得再写裸数字——`evals/r3-cli-and-source.test.ts` 静态守卫覆盖此项。
 */
export { PREWARM_PACK_MAX_BYTES, REUSE_CATALOG_MAX_BYTES };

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
 * 宿主标记形态：`[/berry <verb>]`、`[/ultracode <verb>]`、`[/superctx <verb>]`、`<system|user|assistant|host …>`（含闭合）、`[BERRYCODE …]`、
 * 以及宿主围栏定界符 `<<<UNTRUSTED:` / `<<<END_UNTRUSTED:`（防止仓库内容伪造 / 提前闭合围栏）。
 * 只匹配标记本身——正文里提到 `/berry status`（无方括号）或 `[BERRYCODE contract]` 这类小写非宿主词不受影响。
 */
type MarkerRule = readonly [RegExp, string | ((m: string) => string)];
const corner = (open: string, close: string) => (m: string): string =>
  m.replace(/[\[\]<>]/g, (c) => (c === open ? '⟦' : c === close ? '⟧' : c === '<' ? '‹' : '›'));
const HOST_MARKER_RULES: readonly MarkerRule[] = [
  [/\[\/(berry|ultracode|superctx)\s+([a-z-]+)([^\]\n]{0,60})\]/gi, '⟦/$1 $2$3⟧'],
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

function shrinkPackOnce(draft: MutablePackDraft, over: number): boolean {
  if (draft.coChangeHints.length > 2) {
    draft.coChangeHints.pop();
    return true;
  }
  if (draft.relevantNotes.length > 1) {
    draft.relevantNotes.pop();
    return true;
  }
  if (draft.curiaActivePointers.length > 1) {
    draft.curiaActivePointers.pop();
    return true;
  }
  if (capsuleBytes(draft.neighborExports) > 160) {
    draft.neighborExports = shrinkFieldText(draft.neighborExports, over, 160);
    return true;
  }
  if (capsuleBytes(draft.reuseCatalog) > 600) {
    draft.reuseCatalog = shrinkFieldText(draft.reuseCatalog, over, 600);
    return true;
  }
  if (draft.coChangeHints.length) {
    draft.coChangeHints.pop();
    return true;
  }
  if (draft.neighborExports) {
    draft.neighborExports = shrinkFieldText(draft.neighborExports, over);
    return true;
  }
  if (draft.relevantNotes.length) {
    draft.relevantNotes.pop();
    return true;
  }
  if (draft.curiaActivePointers.length) {
    draft.curiaActivePointers.pop();
    return true;
  }
  if (draft.reuseCatalog) {
    draft.reuseCatalog = shrinkFieldText(draft.reuseCatalog, over);
    return true;
  }
  return false;
}

function fitPackToBudget(draft: MutablePackDraft, budget: number): PrewarmContextPack {
  for (let sz = packBytes(draft); sz > budget; sz = packBytes(draft)) {
    if (!shrinkPackOnce(draft, sz - budget)) break;
  }
  return { ...draft, totalBytes: packBytes(draft) };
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
    const rank = (scopePath: string): number => importDist.get(scopePath) ?? Number.MAX_SAFE_INTEGER;
    const relevance = (noteId: string): number => bm25.get(noteId) ?? Number.MAX_SAFE_INTEGER;
    rows.sort(
      (a, b) =>
        rank(a.scopePath) - rank(b.scopePath) ||
        relevance(a.noteId) - relevance(b.noteId) ||
        affinity(a.scopePath) - affinity(b.scopePath) ||
        a.scopePath.localeCompare(b.scopePath) ||
        a.title.localeCompare(b.title) ||
        a.noteId.localeCompare(b.noteId),
    );
    return fitLines(
      rows.map((r) => `${r.scopePath}: ${cleanWs(r.title)} — ${cleanWs(r.summary)}`),
      REUSE_CATALOG_MAX_BYTES,
    );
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
    const draft: MutablePackDraft = {
      reuseCatalog: this.compileSliceReuseCatalog(input.runId, relTargets),
      neighborExports: collectNeighborExports(root, relTargets),
      coChangeHints: await collectCoChangeHints(root, relTargets),
      relevantNotes: this.#collectRelevantNotes(relTargets, input.unitId),
      curiaActivePointers: [...resolveCuriaActivePointers(root, 6)],
    };
    return fitPackToBudget(draft, budget);
  }
}
