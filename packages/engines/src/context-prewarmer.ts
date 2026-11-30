/**
 * 零 LLM 上下文预热与 Living Reuse Catalog 引擎（Layer 1，零 DSH 依赖，< 80ms）。
 * 契约权威见 docs/ARCHITECTURE.md §3.3、§4.4 与 .agents/plans/engines/design.md §4。
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { capsuleBytes, normalizePosixPath, truncateUtf8, type ContextPrewarmerPort, type LedgerNote, type PrewarmContextPack, type PrewarmInput } from '@berrycode/core';
import { execHardenedGit } from './git-workspace.js';
import type { SqliteStateStore } from './sqlite-store.js';

export const REUSE_CATALOG_MAX_BYTES = 1200;
export const PREWARM_PACK_MAX_BYTES = 2200;
export interface ContextPrewarmerOptions { readonly store: SqliteStateStore; readonly workspaceRoot: string; }
interface ExportEntry { readonly name: string; readonly sig: string; }
const CODE_EXT_RE = /\.(?:ts|tsx|mts|js|jsx|mjs|py|go)$/i;
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?|dist|node_modules|\.git)\/|\.(?:test|spec)\.[^./]+$|_test\.go$|(?:^|\/)test_[^/]+\.py$/i;
const INACTIVE_STATUSES = new Set(['superseded', 'historical', 'archived', 'retired', 'rejected']);
const STOP_WORDS = new Set(['src', 'lib', 'dist', 'index', 'main', 'packages', 'pkg', 'ts', 'tsx', 'js', 'jsx', 'py', 'go', 'md']);
const cleanWs = (s: string): string => s.replace(/\s+/g, ' ').trim();
const safeRead = (abs: string): string | null => { try { const st = fs.statSync(abs); return st.isFile() && st.size <= 512 * 1024 ? fs.readFileSync(abs, 'utf8') : null; } catch { return null; } };
const realRootOf = (root: string): string => { try { return fs.realpathSync(path.resolve(root)); } catch { return path.resolve(root); } };
const realInside = (rr: string, target: string): string | null => { try { const r = fs.realpathSync(target); return r === rr || r.startsWith(`${rr}${path.sep}`) ? r : null; } catch { return null; } };
const toRepoRel = (root: string, raw: string): string | null => {
  const rr = realRootOf(root), abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rr, raw), real = realInside(rr, abs);
  if (real) return normalizePosixPath(path.relative(rr, real));
  try { fs.lstatSync(abs); return null; } catch { /* not on disk */ }
  const parent = realInside(rr, path.dirname(abs));
  return parent ? normalizePosixPath(path.relative(rr, path.join(parent, path.basename(abs)))) : null;
};
const listDir = (dir: string): readonly fs.Dirent[] => { try { return fs.statSync(dir).isDirectory() ? fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) : []; } catch { return []; } };
const fitLines = (lines: readonly string[], maxBytes: number): string => {
  const kept: string[] = [];
  for (let i = 0, bytes = 0; i < lines.length; i += 1) {
    const line = lines[i]!, add = (kept.length > 0 ? 1 : 0) + capsuleBytes(line);
    if (bytes + add > maxBytes) { if (kept.length === 0 && maxBytes > 0) kept.push(truncateUtf8(line, maxBytes)); break; }
    kept.push(line); bytes += add;
  }
  return kept.join('\n');
};
const packBytes = (p: Omit<PrewarmContextPack, 'totalBytes'>): number => {
  let n = capsuleBytes(JSON.stringify({ ...p, totalBytes: 0 }));
  for (let i = 0; i < 3; i += 1) { const next = capsuleBytes(JSON.stringify({ ...p, totalBytes: n })); if (next === n) return n; n = next; }
  return n;
};
const EXPORT_RULES: readonly (readonly [RegExp, (m: RegExpExecArray) => ExportEntry])[] = [
  [/^export\s+(?:default\s+)?(?:declare\s+)?(async\s+)?function\s+([A-Za-z_$][\w$]*)(\s*<[^>\n]+>)?(?:\s*(\([^)\n]*\))(?:\s*:\s*([^{\n;=]+))?)?/, (m) => ({ name: m[2]!, sig: `export ${m[1] ? 'async ' : ''}function ${m[2]}${m[3] ?? ''}${m[4] ?? '(...)'}${m[5] ? `: ${cleanWs(m[5])}` : ''}` })],
  [/^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(class|interface|type)\s+([A-Za-z_$][\w$]*)(\s*<[^>\n]+>)?/, (m) => ({ name: m[2]!, sig: `export ${m[1]} ${m[2]}${m[3] ?? ''}` })],
  [/^export\s+(?:declare\s+)?(const|let|enum)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*([^=\n;{]+))?/, (m) => ({ name: m[2]!, sig: `export ${m[1]} ${m[2]}${m[3] ? `: ${cleanWs(m[3])}` : ''}` })],
  [/^(async\s+)?def\s+([A-Za-z]\w*)(?:\s*(\([^)\n]*\))(?:\s*->\s*([^:\n]+))?)?/, (m) => ({ name: m[2]!, sig: `${m[1] ? 'async ' : ''}def ${m[2]}${m[3] ?? '(...)'}${m[4] ? ` -> ${cleanWs(m[4])}` : ''}` })],
  [/^class\s+([A-Za-z]\w*)(?:\s*\(([^)\n]*)\))?\s*:/, (m) => ({ name: m[1]!, sig: `class ${m[1]}${m[2] ? `(${cleanWs(m[2])})` : ''}` })],
  [/^func\s+(?:(\([^)\n]+\))\s+)?([A-Z]\w*)(?:\s*(\([^)\n]*\))(?:\s*([^{\n]+))?)?/, (m) => ({ name: m[2]!, sig: `func ${m[1] ? `${cleanWs(m[1])} ` : ''}${m[2]}${m[3] ?? '(...)'}${m[4] ? ` ${cleanWs(m[4])}` : ''}` })],
];

function extractExportEntries(fileContent: string): readonly ExportEntry[] {
  const seen = new Set<string>(), out: ExportEntry[] = [];
  let inBlock = false;
  for (const line of fileContent.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const t = line.trim();
    if (inBlock) { if (t.includes('*/')) inBlock = false; continue; }
    if (t.startsWith('/*')) { if (!t.includes('*/')) inBlock = true; continue; }
    if (!t || t.startsWith('//') || t.startsWith('#')) continue;
    for (const [re, build] of EXPORT_RULES) {
      const m = re.exec(line);
      if (!m) continue;
      const e = build(m), raw = cleanWs(e.sig).replace(/[\s{=;:,]+$/, ''), cps = [...raw], sig = cps.length <= 96 ? raw : `${cps.slice(0, 95).join('')}…`;
      if (sig && !seen.has(sig)) { seen.add(sig); out.push({ name: e.name, sig }); }
      break;
    }
  }
  return out;
}

/** 轻量正则提取 TS/JS/Python/Go 公开导出签名，零 AST 膨胀。 */
export function extractPublicExports(fileContent: string): readonly string[] { return extractExportEntries(fileContent).map((e) => e.sig); }

function resolveCuriaEndpoint(root: string, startAbs: string): { readonly abs: string; readonly type: string; readonly version: string | null } | null {
  const realRoot = realRootOf(root), seen = new Set<string>();
  let cur = startAbs;
  for (let hop = 0; hop < 16; hop += 1) {
    const abs = realInside(realRoot, path.resolve(cur));
    if (!abs || seen.has(abs)) return null;
    seen.add(abs);
    const raw = safeRead(abs);
    if (!raw) return null;
    const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
    let i = lines.findIndex((l) => /^#{1,6}\s/.test(l));
    if (i === -1) return null;
    for (i += 1; i < lines.length && lines[i]!.trim() === ''; i += 1) { /* skip blanks */ }
    const f = new Map<string, string>();
    for (let m: RegExpExecArray | null; i < lines.length && (m = /^([A-Za-z][A-Za-z-]*):\s*(.*)$/.exec(lines[i]!)); i += 1) f.set(m[1]!.toLowerCase(), m[2]!.trim());
    const type = f.get('type') || null, status = f.get('status')?.toLowerCase() || null;
    if (!type || f.has('archived')) return null;
    if (status !== 'superseded') return status && (INACTIVE_STATUSES.has(status) || (status === 'done' && type.toLowerCase() !== 'spec')) ? null : { abs, type, version: f.get('version') || null };
    const sup = f.get('superseded-by'), target = sup ? (/\[[^\]]*\]\(([^)]+)\)/.exec(sup)?.[1] ?? sup).split('#')[0]?.trim() ?? '' : '';
    if (!target) return null;
    cur = fs.existsSync(path.resolve(path.dirname(abs), target)) ? path.resolve(path.dirname(abs), target) : path.resolve(realRoot, target);
  }
  return null;
}

/** 扫描 docs/*.md 与 .agents/plans/<mod>/design.md，解析 Curia 头块并沿 Superseded-by 链定位现行文档。 */
export function resolveCuriaActivePointers(repoRoot: string, maxPointers = 8): readonly string[] {
  const root = realRootOf(repoRoot), active = new Map<string, string>();
  const candidates = [
    ...listDir(path.join(root, 'docs')).filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => path.join(root, 'docs', e.name)),
    ...listDir(path.join(root, '.agents', 'plans')).filter((e) => e.isDirectory()).map((e) => path.join(root, '.agents', 'plans', e.name, 'design.md')).filter((p) => fs.existsSync(p)),
  ];
  for (const abs of candidates) {
    const res = resolveCuriaEndpoint(root, abs); if (!res) continue;
    const rel = normalizePosixPath(path.relative(root, res.abs));
    if (!active.has(rel)) active.set(rel, `${rel} (${res.type}${res.version ? ` v${res.version.replace(/^v/i, '')}` : ''})`);
    if (active.size >= maxPointers) break;
  }
  for (const entry of listDir(path.join(root, '.berrycode', 'specs')).filter((e) => e.isFile() && e.name.endsWith('.md'))) {
    if (active.size >= maxPointers) break;
    const abs = realInside(root, path.join(root, '.berrycode', 'specs', entry.name)); if (!abs) continue;
    const rel = normalizePosixPath(path.relative(root, abs));
    if (!active.has(rel)) active.set(rel, `${rel} (opt-in spec)`);
  }
  return [...active.values()];
}

export class ContextPrewarmerEngine implements ContextPrewarmerPort {
  readonly #store: SqliteStateStore; readonly #workspaceRoot: string;
  constructor(options: ContextPrewarmerOptions) { this.#store = options.store; this.#workspaceRoot = options.workspaceRoot; }

  recordGreenExports(repoRoot: string, changedPaths: readonly string[]): readonly string[] {
    const root = realRootOf(repoRoot), recorded: string[] = [];
    for (const raw of changedPaths) {
      const rel = toRepoRel(root, raw), content = rel && CODE_EXT_RE.test(rel) && !TEST_PATH_RE.test(rel) ? safeRead(path.join(root, rel)) : null;
      if (!rel || !content) continue;
      for (const entry of extractExportEntries(content)) {
        const note: LedgerNote = { noteId: `sp:${createHash('sha256').update(`${rel}\0${entry.name}`).digest('hex').slice(0, 16)}`, kind: 'shared_primitive', scopePath: rel, title: entry.name.slice(0, 80), summary: truncateUtf8(entry.sig, 380), status: 'active' };
        this.#store.upsertLedgerNote(this.#workspaceRoot, note); recorded.push(entry.sig);
      }
    }
    return recorded;
  }

  compileSliceReuseCatalog(_runId: string): string {
    const rows = this.#store.listLedgerNotes(this.#workspaceRoot, 'shared_primitive').filter((n) => n.status === 'active').sort((a, b) => a.scopePath.localeCompare(b.scopePath) || a.title.localeCompare(b.title) || a.noteId.localeCompare(b.noteId));
    return fitLines(rows.map((r) => `${r.scopePath}: ${cleanWs(r.title)} — ${cleanWs(r.summary)}`), REUSE_CATALOG_MAX_BYTES);
  }

  async buildSubagentPack(input: PrewarmInput): Promise<PrewarmContextPack> {
    const root = realRootOf(input.repoRoot), budget = Math.max(0, Math.min(input.maxBytes ?? PREWARM_PACK_MAX_BYTES, PREWARM_PACK_MAX_BYTES));
    const relTargets = [...new Set(input.targetPaths.map((p) => toRepoRel(root, p)).filter((p): p is string => p !== null && !/(?:^|\/)(?:dist|node_modules|\.git)\//i.test(p)))];
    let reuseCatalog = this.compileSliceReuseCatalog(input.runId);
    const neighborFiles = new Set<string>(relTargets);
    for (const rel of relTargets) for (const e of listDir(path.dirname(path.join(root, rel)))) {
      if (neighborFiles.size >= 12) break;
      const sib = toRepoRel(root, path.join(path.dirname(path.join(root, rel)), e.name));
      if (e.isFile() && sib && CODE_EXT_RE.test(sib) && !TEST_PATH_RE.test(sib)) neighborFiles.add(sib);
    }
    let neighborExports = fitLines([...neighborFiles].flatMap((rel) => { const c = safeRead(path.join(root, rel)), exps = c ? extractPublicExports(c).slice(0, 6) : []; return exps.length ? [`${rel}: ${exps.join('; ')}`] : []; }), 520);
    const coChangeHints: string[] = [];
    if (relTargets.length > 0) {
      const log = await execHardenedGit(root, ['--literal-pathspecs', 'log', '-n', '15', '--full-diff', '--name-only', '--pretty=format:', '--', ...relTargets], { timeoutMs: 3000 });
      if (log.exitCode === 0) {
        const tSet = new Set(relTargets), counts = new Map<string, number>();
        for (const raw of log.stdout.split(/\r?\n/)) { const p = normalizePosixPath(raw.trim()); if (p && !tSet.has(p)) counts.set(p, (counts.get(p) ?? 0) + 1); }
        coChangeHints.push(...[...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6).map(([p]) => p));
      }
    }
    const tokens = [...new Set([...relTargets, input.unitId].flatMap((s) => s.split(/[^\p{L}\p{M}\p{N}]+/u)).map((t) => t.toLowerCase()).filter((t) => t.length >= (/[^\x00-\x7f]/.test(t) ? 2 : 3) && !STOP_WORDS.has(t)))].slice(0, 6);
    const seen = new Set<string>(), relevantNotes: string[] = [];
    for (const tok of tokens) for (const n of this.#store.searchLedgerNotes(tok, undefined, 1024, this.#workspaceRoot)) {
      if (relevantNotes.length >= 5 || n.kind === 'shared_primitive' || n.status === 'retired' || seen.has(n.noteId)) continue;
      seen.add(n.noteId); relevantNotes.push(truncateUtf8(`[${n.kind}] ${n.scopePath}: ${cleanWs(n.title)} — ${cleanWs(n.summary)}`, 180));
    }
    const curiaActivePointers = [...resolveCuriaActivePointers(root, 6)];
    const draft = () => ({ reuseCatalog, neighborExports, coChangeHints, relevantNotes, curiaActivePointers });
    const shrink = (v: string, over: number, floor = 0): string => {
      const ls = v.split('\n'), dropped = ls.length > 1 ? ls.slice(0, -1).join('\n') : '';
      if (ls.length > 1 && capsuleBytes(dropped) >= floor) return dropped;
      const cur = capsuleBytes(v), target = Math.max(floor, cur - Math.max(over, 16));
      return target < cur ? truncateUtf8(v, target) : '';
    };
    for (let sz = packBytes(draft()); sz > budget; sz = packBytes(draft())) {
      if (coChangeHints.length > 2) coChangeHints.pop(); else if (relevantNotes.length > 1) relevantNotes.pop();
      else if (curiaActivePointers.length > 1) curiaActivePointers.pop(); else if (capsuleBytes(neighborExports) > 160) neighborExports = shrink(neighborExports, sz - budget, 160);
      else if (capsuleBytes(reuseCatalog) > 600) reuseCatalog = shrink(reuseCatalog, sz - budget, 600); else if (coChangeHints.length) coChangeHints.pop();
      else if (neighborExports) neighborExports = shrink(neighborExports, sz - budget); else if (relevantNotes.length) relevantNotes.pop();
      else if (curiaActivePointers.length) curiaActivePointers.pop(); else if (reuseCatalog) reuseCatalog = shrink(reuseCatalog, sz - budget);
      else break;
    }
    return { ...draft(), totalBytes: packBytes(draft()) };
  }
}
