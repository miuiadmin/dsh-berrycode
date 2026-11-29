#!/usr/bin/env node
/**
 * check-docs.mjs —— Curia 2.7 文档自检（纯 node 标准库、零依赖、Node ≥ 18、不联网、不读 git、不执行文档内代码）。
 * 权威：Curia 2.7 规范「配套脚本规格」与「豁免清单」——编码预检 + 3 组检查（报告组号 0 至 3）、退出码 0/1/2、
 * 目录级与组级豁免、诚实条款（空集必红、根锚点缺失必红、只证明机械子集、不读 git、异常非零）。用法：
 *   node .agents/tools/check-docs.mjs [--strict] [--health] [--links-to <文件>] [--exclude <路径或 glob>]… [路径…]
 *   报告模式列发现不失败（0）；--strict 任一发现即 1；
 *   2 = 无法完成检查：扫描面为空、路径不存在、根锚点缺失、跨子包错根调用、内部错误——任何模式都不得返回 0。
 *   只读工具模式：--health 体检上游载荷、桥、AGENTS.md 体积与占位符、生命周期腐烂与影子目录；
 *   --links-to <文件> 列出全扫描面内指向目标的入链与目标自身出链；
 *   两者只读、不写文件、--strict 无效，正常一律退出 0（根锚点缺失/跨子包错根/用法或内部错误才 2）。
 * 锚点：工作区根 = 调用时的工作目录，该目录须自身含 `.agents/` 或 `docs/` 目录——两者皆无时默认调用退出码 2，
 *   不自脚本位置、不向父目录上溯；当脚本位于当前目录子包下的 `.agents/tools/check-docs.mjs` 时默认调用必报错（防 monorepo 错扫外层根）。
 *   结构判定以根下 `.agents/` 目录为锚；显式路径的面内无 `.agents/` 子树时结构组不执行（传目录时 stderr 注明，传纯文件时仅汇总行标注）；
 *   结构锚下五个家一个都没有时同样标注。只有 `docs/` 时走 docs-only 模式：不跑 `.agents/` 结构组，仍跑编码预检、docs 标准头块与链接组。
 * 扫描面：未给路径时取默认两根 `.agents/` 与 `docs/`（两者存在才扫，至少一个存在即合法根），
 *   默认两根与 --exclude 的相对值以调用目录（即工作区根）为基准；只收 `.md`（大小写不敏感），`.mdx`/`.markdown` 不进面。
 * 仅 POSIX 实测：Windows 未实测、路径大小写不做归一（绝对 --exclude 按逐字前缀比较）。
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 工作区根：调用时的工作目录，须自身含 `.agents/` 或 `docs/` 目录；否则 null（默认调用下即根锚点缺失）。不做上溯——上溯会命中 `~/.agents` 一类无关祖先。 */
const ROOT = (() => {
  const cwd = process.cwd();
  for (const name of ['.agents', 'docs']) {
    try { if (statSync(join(cwd, name)).isDirectory()) return cwd; } catch {}
  }
  return null;
})();
const realOr = (p) => { try { return realpathSync(p); } catch { return p; } };
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

/** 相对链接逃逸边界：若工作区根位于 monorepo 子包内（祖先目录含 `.git`），以最内层 `.git` 所在仓根为界（允许子包链回同仓根配置/文档，拦截跨仓爬升）；无 `.git` 时回退到工作区根本身。 */
function boundaryRoot(root) {
  const rootReal = realOr(root);
  for (let cur = rootReal; ;) {
    if (existsSync(join(cur, '.git'))) return cur;
    const up = dirname(cur);
    if (up === cur) return rootReal;
    cur = up;
  }
}

/** 类型枚举（机器读的一份；人读权威在规范「文档类型」表）：类型 → 家 → 允许状态（null = 无 Status）。保留全部 10 类向后兼容。 */
const TYPES = {
  proposal: { home: 'plans', statuses: ['draft', 'active', 'done', 'superseded'] },
  spec: { home: 'plans', statuses: ['draft', 'active', 'done', 'superseded'] },
  plan: { home: 'plans', statuses: ['draft', 'active', 'done', 'superseded'] },
  survey: { home: 'research', statuses: ['current', 'historical', 'superseded'] },
  evidence: { home: 'research', statuses: ['current', 'historical', 'superseded'] },
  postmortem: { home: 'research', statuses: ['current', 'historical'] },
  reference: { home: 'research', statuses: ['current', 'historical', 'superseded'] },
  runbook: { home: 'skills', statuses: ['current', 'superseded'] },
  skill: { home: 'skills', statuses: null },
  standard: { home: 'docs', statuses: ['current', 'historical', 'superseded'] },
};

/** 取代链合法终点态集：`plan`/`proposal`/`spec` 的 `done` 均合法（替代计划圆满做完是正常终态）；`research` 与 `standard` 仍须 `current`。 */
const CHAIN_END = {
  proposal: ['draft', 'active', 'done'], spec: ['draft', 'active', 'done'], plan: ['draft', 'active', 'done'],
  survey: ['current'], evidence: ['current'], postmortem: ['current'], reference: ['current'], runbook: ['current'],
  standard: ['current'],
};

/** 现行依据态集（组 3「引用已被取代文档」仅对仍在进行/现行的引用方触发，豁免已完结 `done` 与 `historical` 历史文档）。 */
const ACTIVE_REFERRER_STATUS = new Set(['draft', 'active', 'current']);

const GROUP_NAMES = { 0: '编码', 1: '头块与生命周期', 2: '家与命名', 3: '链接' };
const SKIP_DIR_NAMES = new Set(['.git', 'node_modules']);
const SKIP_SHADOW_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'build', 'out', 'vendor', 'coverage', 'tmp', '__pycache__']);
const TYPED_HOMES = new Set(['plans', 'research', 'skills']);
const HOMES = ['plans', 'research', 'notes', 'skills', 'archive'];
const KNOWN_AGENTS_DIRS = new Set([...HOMES, 'tools']);
const NOTE_STATUSES = new Set(['proposed', 'implemented', 'rejected']);
const INDEX_NAMES = new Set(['README.md', 'AGENTS.md']);

/** 上游规范件（10 项）：升级对拍只看它们；`AGENTS.md` / `docs/README.md` / 可选 `GLOSSARY.md` 属项目自管件，不计入上游缺项。 */
const UPSTREAM_PAYLOAD = [
  '.agents/README.md',
  '.agents/notes/AGENTS.md',
  '.agents/notes/README.md',
  '.agents/plans/README.md',
  '.agents/research/README.md',
  '.agents/skills/README.md',
  '.agents/skills/write-doc/SKILL.md',
  '.agents/skills/write-note/SKILL.md',
  '.agents/archive/README.md',
  '.agents/tools/check-docs.mjs',
];
const AGENTS_SECTIONS = ['通用规则', '桥', '结构速览'];
const MD_RE = /\.[mM][dD]$/, DATE_RE = /^\d{4}-\d{2}-\d{2}$/, DATED_NAME_RE = /^\d{4}-\d{2}-\d{2}-/;
const CJK_DIR_RE = /^[\u4e00-\u9fa5][\u4e00-\u9fa50-9]*$/;
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/, SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/, FIELD_RE = /^\s*([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const NOTE_STATUS_LINE_RE = /^Status:\s*(.*)$/, PLACEHOLDER_RE = /<[^<>\n]+>/;
const SPEC_ANCHOR_RE = /(?:总规格|Curia\s*规范|规范全文)/;
const SUPERSEDED_TEXT_RE = /(?:已被.*取代|已废弃|superseded\s+by)/i;
const EMDASH = '—', INLINE_MARK = '\uE000';
const LINK_RE = /\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g; // m[1]=锚文本, m[2]=链接目标

let STRUCT_ANCHORS = [];
let DOCS_ANCHORS = [];

function relOf(abs) {
  let base = process.cwd(), a = abs;
  try { base = realpathSync(base); } catch {}
  try { a = realpathSync(abs); } catch {}
  const r = relative(base, a).split(sep).join('/');
  return r === '' ? '.' : r;
}

function readLines(abs) {
  const raw = readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
  return { lines: raw.replace(/\r\n?/g, '\n').split('\n'), bad: raw.includes('\uFFFD') || raw.includes('\u0000') };
}

function globToRe(pattern) {
  const re = pattern.replace(/[\\^$.|?+()[\]{}]/g, '\\$&').replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\u0002')
    .replace(/\*/g, '[^/]*').replace(/\u0001/g, '(?:.*/)?').replace(/\u0002/g, '.*');
  return new RegExp(`^${re}$`);
}

function isExcluded(entry, excludes) {
  return excludes.some((e) => {
    if (isAbsolute(e)) {
      const ea = resolve(e);
      return entry.abs === ea || entry.abs.startsWith(ea + sep);
    }
    const norm = e.replace(/^\.\//, '').replace(/\/+$/, '');
    return !!norm && (entry.rel === norm || entry.rel.startsWith(norm + '/') || globToRe(norm).test(entry.rel));
  });
}

const USAGE = [
  '用法：node .agents/tools/check-docs.mjs [--strict] [--health] [--links-to <文件>] [--exclude <路径或 glob>]… [路径…]',
  '  --health              只读体检（载荷、桥、AGENTS.md 体积与占位符、生命周期腐烂与影子目录），不接受路径参数；先 cd 到工作区根。',
  '  --links-to <文件>     只读列出全扫描面内指向该文件的入链与该文件自身出链，不修改文件。',
].join('\n');
class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { strict: false, health: false, linksTo: null, excludes: [], paths: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === '--strict') opts.strict = true;
    else if (a === '--health') opts.health = true;
    else if (a === '--links-to') {
      if (!v || v.startsWith('-')) throw new UsageError(`${a} 缺目标文件路径`);
      opts.linksTo = v; i++;
    } else if (a === '--exclude') {
      if (!v) throw new UsageError(`${a} 缺参数`);
      i++;
      if (!isAbsolute(v) && v.replace(/^\.\//, '').replace(/\/+$/, '') === '') throw new UsageError(`${a} 的值 \`${v}\` 归一后为空，不会排除任何路径`);
      opts.excludes.push(v);
    } else if (a === '--help' || a === '-h') opts.help = true;
    else if (a.startsWith('--')) throw new UsageError(`未知参数：${a}`);
    else opts.paths.push(a);
  }
  return opts;
}

/** Monorepo 跨子包错根守卫：若脚本自身落在当前目录某子包的 `.agents/tools/check-docs.mjs`（如在外层根跑子包脚本），返回子包路径并拦停；否则 null。 */
function detectNestedSubpackageMismatch() {
  const selfReal = realOr(fileURLToPath(import.meta.url));
  const toolsDir = dirname(selfReal);
  const agentsDir = dirname(toolsDir);
  if (basename(toolsDir) !== 'tools' || basename(agentsDir) !== '.agents') return null;
  const pkgReal = dirname(agentsDir);
  const cwdReal = realOr(process.cwd());
  if (pkgReal !== cwdReal && pkgReal.startsWith(cwdReal + sep)) return pkgReal;
  return null;
}

function collect(roots, excludes) {
  const files = [], dirs = [], seen = new Set();
  const rootReals = roots.map((r) => { try { return realpathSync(r); } catch { return null; } }).filter(Boolean);
  const inFace = (real) => rootReals.some((rr) => real === rr || real.startsWith(rr + sep));
  const stack = roots.map((r) => ({ abs: r, rel: relOf(r) }));
  while (stack.length) {
    let cur = stack.pop();
    let st; try { st = statSync(cur.abs); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ELOOP') continue; throw e; }
    let real; try { real = realpathSync(cur.abs); } catch { real = cur.abs; }
    if (!inFace(real) || seen.has(real)) continue;
    seen.add(real);
    if (real !== cur.abs) cur = { abs: real, rel: relOf(real) };
    if (st.isDirectory()) {
      if (SKIP_DIR_NAMES.has(basename(cur.abs)) || existsSync(join(cur.abs, '.agents-raw'))) continue;
      if (isExcluded(cur, excludes)) continue;
      dirs.push(cur);
      for (const ent of readdirSync(cur.abs)) stack.push({ abs: join(cur.abs, ent), rel: cur.rel === '.' ? ent : `${cur.rel}/${ent}` });
    } else if (st.isFile() && MD_RE.test(cur.abs) && !isExcluded(cur, excludes)) files.push(cur);
  }
  return { files, dirs };
}

function maskInline(line) {
  let out = '', i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let j = i;
      while (j < line.length && line[j] === '`') j++;
      const close = line.indexOf('`'.repeat(j - i), j);
      if (close !== -1) { out += INLINE_MARK; i = close + (j - i); continue; }
    }
    out += line[i++];
  }
  return out;
}

function analyze(lines) {
  const n = lines.length, fenced = new Array(n).fill(false), cmask = new Array(n);
  let inFence = false, fenceQuote = false, fenceChar = '', fenceLen = 0, inComment = false;
  for (let i = 0; i < n; i++) {
    const l = lines[i];
    fenced[i] = inFence;
    const fm = inComment ? null : /^\s{0,3}(?:>\s{0,3})*(`{3,}|~{3,})/.exec(l);
    if (fm) {
      fenced[i] = true;
      const q = /^\s{0,3}>/.test(l), ch = fm[1][0], len = fm[1].length;
      if (!inFence) { inFence = true; fenceQuote = q; fenceChar = ch; fenceLen = len; }
      else if ((!q || q === fenceQuote) && ch === fenceChar && len >= fenceLen) inFence = false;
    } else if (inFence) fenced[i] = true;
    if (inFence) { cmask[i] = l; continue; }
    let rest = inComment ? l : maskInline(l), out = '';
    for (;;) {
      const at = inComment ? rest.indexOf('-->') : rest.indexOf('<!--');
      if (at === -1) { if (!inComment) out += rest; break; }
      if (!inComment) out += rest.slice(0, at);
      rest = rest.slice(at + (inComment ? 3 : 4)), inComment = !inComment;
    }
    cmask[i] = out;
  }
  return { fenced, cmask };
}

function parseHeader(lines, fenced) {
  let titleIdx = -1;
  for (let i = 0; i < lines.length; i++) if (!fenced[i] && /^#{1,6}\s/.test(lines[i])) { titleIdx = i; break; }
  const fields = [];
  let i = titleIdx + 1;
  while (titleIdx !== -1 && i < lines.length && lines[i].trim() === '') i++;
  for (; titleIdx !== -1 && i < lines.length; i++) {
    const m = FIELD_RE.exec(lines[i]);
    if (!m) break;
    fields.push({ key: m[1], value: m[2].trim(), idx: i });
  }
  return { titleIdx, fields };
}

function locate(abs, isDirectory = false) {
  let anchor = null;
  for (const a of STRUCT_ANCHORS) {
    if ((abs === a || abs.startsWith(a + sep)) && (anchor === null || a.length > anchor.length)) anchor = a;
  }
  const rel = anchor === null ? null : relative(anchor, abs).split(sep).join('/');
  const after = rel === null || rel === '' ? [] : rel.split('/');
  const home = after.length > (isDirectory ? 0 : 1) ? after[0] : null;
  let docsAnchor = null;
  for (const a of DOCS_ANCHORS) {
    if ((abs === a || abs.startsWith(a + sep)) && (docsAnchor === null || a.length > docsAnchor.length)) docsAnchor = a;
  }
  const docsRel = docsAnchor === null ? null : relative(docsAnchor, abs).split(sep).join('/');
  const inDocs = docsAnchor !== null;
  const inDocsArchive = inDocs && (docsRel === 'archive' || docsRel.startsWith('archive/'));
  return {
    inAgents: anchor !== null, anchor, home, lifecycle: home === 'notes' ? after[1] ?? null : null,
    inArchive: home === 'archive' || (home === 'notes' && after[1] === 'archived') || inDocsArchive,
    inNotesActive: home === 'notes' && NOTE_STATUSES.has(after[1]), inDocs, docsRel, inDocsArchive,
  };
}

function add(out, group, rel, line, msg) { out.push({ group, rel, line, msg }); }

function checkHeaderBlock(rel, hdr, out) {
  const anchor = hdr.titleIdx >= 0 ? hdr.titleIdx + 1 : 1;
  const typeF = hdr.fields.find((f) => f.key === 'Type');
  const statusF = hdr.fields.find((f) => f.key === 'Status');
  const updF = hdr.fields.find((f) => f.key === 'Updated');
  const def = typeF && TYPES[typeF.value];
  if (!typeF) add(out, 1, rel, anchor, '头块缺 `Type:` 行');
  if (!updF) add(out, 1, rel, anchor, '头块缺 `Updated:` 行');
  if (!statusF && !(typeF && typeF.value === 'skill')) add(out, 1, rel, anchor, '头块缺 `Status:` 行');
  if (typeF && statusF && updF && !(typeF.idx < statusF.idx && statusF.idx < updF.idx)) add(out, 1, rel, typeF.idx + 1, '头块三行顺序应为 `Type:`、`Status:`、`Updated:`');
  if (typeF && !def) add(out, 1, rel, typeF.idx + 1, `Type 值 \`${typeF.value}\` 不在受支持类型内`);
  if (statusF && def && def.statuses !== null && !def.statuses.includes(statusF.value)) add(out, 1, rel, statusF.idx + 1, `Status 值 \`${statusF.value}\` 不在 \`${typeF.value}\` 的允许集（${def.statuses.join('/')}）内`);
  if (updF && !DATE_RE.test(updF.value)) add(out, 1, rel, updF.idx + 1, `Updated 值 \`${updF.value}\` 非 yyyy-mm-dd`);
  for (const f of hdr.fields) { const m = PLACEHOLDER_RE.exec(f.value); if (m) add(out, 1, rel, f.idx + 1, `字段值残留占位符 \`${m[0]}\``); }
}

function resolveTargetPath(dir, target) {
  const p = resolve(dir, target);
  if (existsSync(p)) return p;
  try { const q = resolve(dir, decodeURIComponent(target)); return existsSync(q) ? q : null; } catch { return null; }
}

/** 遍历文档中所有非围栏、非注释、非行内代码的相对 Markdown 链接（跳过锚点、协议相对 `//` 与外部 URL）。 */
function eachRelativeLink(lines, a, cb) {
  for (let i = 0; i < lines.length; i++) {
    if (a.fenced[i]) continue;
    const masked = maskInline(a.cmask[i]);
    if (!masked.includes('](')) continue;
    for (const m of masked.matchAll(LINK_RE)) {
      const anchorText = m[1].trim();
      let target = m[2].trim();
      if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim();
      if (!target || target.startsWith('#') || target.startsWith('//') || SCHEME_RE.test(target)) continue;
      const pathPart = target.split('#')[0];
      if (pathPart) cb(i + 1, anchorText, target, pathPart);
    }
  }
}

function supersededTarget(value) {
  const linkRe = new RegExp(LINK_RE.source, '');
  const m = linkRe.exec(value);
  const raw = m ? m[2] : value;
  return raw.split('#')[0].trim();
}

function readTypedHeader(abs) {
  let text; try { text = readFileSync(abs, 'utf8'); } catch { return null; }
  text = text.replace(/^\uFEFF/, '');
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.some((l) => l.includes('\u0000'))) return null;
  const { fenced } = analyze(lines);
  const hdr = parseHeader(lines, fenced);
  const get = (k) => hdr.fields.find((f) => f.key === k);
  const typeF = get('Type'), statusF = get('Status'), supF = get('Superseded-by');
  return {
    type: typeF ? typeF.value : null, status: statusF ? statusF.value : null,
    archived: Boolean(get('Archived')), sup: supF ? supF.value : null,
  };
}

function resolveChainTerminal(abs) {
  let curAbs = resolve(abs); const seen = new Set([curAbs]);
  for (let hop = 0; hop < 16; hop++) {
    const doc = readTypedHeader(curAbs);
    if (!doc) return null;
    if (doc.status !== 'superseded') {
      if (!doc.type || !TYPES[doc.type]) return null;
      if (locate(curAbs).inArchive || doc.archived) return null;
      const allowed = CHAIN_END[doc.type] || [];
      return allowed.includes(doc.status) ? basename(curAbs) : null;
    }
    if (!doc.sup) return null;
    const target = supersededTarget(doc.sup);
    const next = target ? resolveTargetPath(dirname(curAbs), target) : null;
    if (!next || seen.has(next)) return null;
    seen.add(next); curAbs = next;
  }
  return null;
}

function checkSuperseded(rel, abs, hdr, out) {
  const statusF = hdr.fields.find((f) => f.key === 'Status' && f.value === 'superseded');
  if (!statusF) return;
  const supF = hdr.fields.find((f) => f.key === 'Superseded-by');
  if (!supF || supF.value === '') { add(out, 1, rel, statusF.idx + 1, '`Status: superseded` 缺 `Superseded-by:` 行'); return; }
  if (!supF.value.includes('](')) {
    const p = supF.value.split('#')[0].trim();
    if (p && !resolveTargetPath(dirname(abs), p)) { add(out, 1, rel, supF.idx + 1, `Superseded-by 裸路径目标不存在：${supF.value}（建议改写成相对 Markdown 链接）`); return; }
  }
  checkSupersededChain(rel, abs, supF, out);
}

/** 组 1：取代链必须终结在类型化、未再被取代、未归档的合法终点上（2.7 起放行 plan/proposal 的 `done` 终点）。 */
function checkSupersededChain(rel, abs0, supF, out) {
  const chain = [basename(abs0)];
  const seen = new Set([resolve(abs0)]);
  let curDir = dirname(abs0), value = supF.value, hop = 0;
  while (hop++ < 16) {
    const target = supersededTarget(value);
    if (!target) return;
    const abs = resolveTargetPath(curDir, target);
    if (!abs) return;
    const label = basename(abs);
    chain.push(label);
    if (seen.has(abs)) { add(out, 1, rel, supF.idx + 1, `Superseded-by 取代链成环：${chain.join(' → ')}`); return; }
    seen.add(abs);
    const doc = readTypedHeader(abs);
    if (!doc) { add(out, 1, rel, supF.idx + 1, `Superseded-by 取代链第 ${hop} 跳指向无法读取的文件：${target}`); return; }
    if (!doc.type || !TYPES[doc.type]) { add(out, 1, rel, supF.idx + 1, `Superseded-by 取代链未终结在类型化文档：${label} 无 Type 头块——被取代的指导要有类型化的现行或已完结版本`); return; }
    if (locate(abs).inArchive || doc.archived) { add(out, 1, rel, supF.idx + 1, `Superseded-by 取代链终结于归档件 ${label}：归档件是冷历史，不能充当取代链终点`); return; }
    if (doc.status !== 'superseded') {
      const allowed = CHAIN_END[doc.type] || [];
      if (!allowed.includes(doc.status)) add(out, 1, rel, supF.idx + 1, `Superseded-by 取代链终点状态不合法：${label} 的 Status 是 ${doc.status || '（空）'}，合法终点态为 ${allowed.join('/') || '（无）'}`);
      return;
    }
    if (!doc.sup) { add(out, 1, rel, supF.idx + 1, `Superseded-by 取代链在 ${label} 断开：它是 superseded 却缺 Superseded-by:`); return; }
    curDir = dirname(abs); value = doc.sup;
  }
  add(out, 1, rel, supF.idx + 1, `Superseded-by 取代链超过 16 跳仍未终结：${chain.join(' → ')}`);
}

/** 组 1：活动笔记头——在 lifecycle 目录下、标题后第一个非空行是 `Status:`、取值与目录一致、rejected 原因非空；`Status:` 后可选跟 `Superseded-by:` 行。 */
function checkNoteHeader(rel, lines, hdr, loc, out) {
  if (!loc.inNotesActive) { add(out, 1, rel, 1, '笔记不在 lifecycle 目录（proposed / implemented / rejected）下'); return; }
  const titleIdx = hdr.titleIdx;
  if (titleIdx === -1) { add(out, 1, rel, 1, '笔记缺标题行（头块两行：标题与 `Status:`）'); return; }
  let statusIdx = titleIdx, statusRaw = null;
  for (let i = titleIdx + 1; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    const m = NOTE_STATUS_LINE_RE.exec(lines[i].trim());
    statusIdx = i;
    statusRaw = m ? m[1].trim() : null;
    break;
  }
  if (statusRaw === null) { add(out, 1, rel, statusIdx + 1, '笔记头：标题后的第一个非空行不是 `Status:` 行'); return; }
  const parts = statusRaw.split(EMDASH);
  const status = parts[0].trim(), reason = parts.slice(1).join(EMDASH).trim();
  if (status !== loc.lifecycle) add(out, 1, rel, statusIdx + 1, `笔记 Status \`${status || '（空）'}\` 与目录 \`${loc.lifecycle}\` 不一致`);
  if (status === 'rejected' && reason === '') add(out, 1, rel, statusIdx + 1, 'rejected 笔记的 `—` 后原因为空');
}

function checkArchivedHeader(rel, hdr, out) {
  const typeF = hdr.fields.find((f) => f.key === 'Type');
  if (!typeF) return;
  const archF = hdr.fields.find((f) => f.key === 'Archived');
  if (!archF) add(out, 1, rel, typeF.idx + 1, '归档件缺 `Archived: yyyy-mm-dd` 行');
  else if (!DATE_RE.test(archF.value)) add(out, 1, rel, archF.idx + 1, `Archived 值 \`${archF.value}\` 非 yyyy-mm-dd`);
}

function checkModuleDesign(rel, hdr, lines, out) {
  const parts = rel.split('/'), base = parts[parts.length - 1];
  if (base !== 'design.md') return;
  const underAnchor = parts[0] === '.agents' ? parts.slice(1) : parts;
  if (underAnchor.length !== 3 || underAnchor[0] !== 'plans') { add(out, 2, rel, 1, '`design.md` 是模块设计文档的固定名，应放在 `.agents/plans/<模块>/design.md`'); return; }
  const slug = underAnchor[1];
  const typeF = hdr.fields.find((f) => f.key === 'Type');
  const verF = hdr.fields.find((f) => f.key === 'Version');
  const anchor = hdr.titleIdx >= 0 ? hdr.titleIdx + 1 : 1;
  if (!typeF || typeF.value !== 'spec') add(out, 1, rel, anchor, '模块设计文档的 `Type:` 应为 `spec`');
  if (!verF) add(out, 1, rel, anchor, '模块设计文档缺 `Version:` 行（形如 1.4.2，记这份设计自己的版本）');
  else if (!SEMVER_RE.test(verF.value)) add(out, 1, rel, verF.idx + 1, `Version 值 \`${verF.value}\` 非 MAJOR.MINOR.PATCH`);
  const title = hdr.titleIdx >= 0 ? lines[hdr.titleIdx] : '';
  if (!title.includes(slug)) add(out, 1, rel, hdr.titleIdx >= 0 ? hdr.titleIdx + 1 : 1, `标题应含模块标识 \`${slug}\`——模块设计文档的名字就是这个模块`);
}

function checkStandard(rel, hdr, out) {
  const typeF = hdr.fields.find((f) => f.key === 'Type');
  if (!typeF || typeF.value !== 'standard') return;
  const verF = hdr.fields.find((f) => f.key === 'Version');
  const anchor = hdr.titleIdx >= 0 ? hdr.titleIdx + 1 : 1;
  if (!verF) add(out, 1, rel, anchor, '标准缺 `Version:` 行（形如 1.2.0，记这份标准自己的契约版本）');
  else if (!SEMVER_RE.test(verF.value)) add(out, 1, rel, verF.idx + 1, `Version 值 \`${verF.value}\` 非 MAJOR.MINOR.PATCH`);
  else {
    const m = /v(\d+(?:\.\d+){0,2})/i.exec(basename(rel));
    if (m && !(verF.value === m[1] || verF.value.startsWith(`${m[1]}.`))) {
      add(out, 1, rel, verF.idx + 1, `文件名版本 \`v${m[1]}\` 与头块 Version \`${verF.value}\` 不一致`);
    }
  }
}

function checkHomeName(rel, hdr, loc, base, isIndex, out, exemptDated = false) {
  const typeF = hdr.fields.find((f) => f.key === 'Type');
  const def = typeF && TYPES[typeF.value];
  if (def && !isIndex) {
    if (loc.inAgents) {
      if (def.home === 'docs') add(out, 2, rel, typeF.idx + 1, `类型 \`${typeF.value}\` 应住 \`docs/\`，实际在 \`.agents/${loc.home ?? '（不在任何家）'}\``);
      else if (loc.home !== def.home) add(out, 2, rel, typeF.idx + 1, `类型 \`${typeF.value}\` 应住 \`${def.home}/\`，实际在 \`${loc.home ?? '（不在任何家）'}\``);
    } else if (loc.inDocs && def.home !== 'docs') {
      add(out, 2, rel, typeF.idx + 1, `类型 \`${typeF.value}\` 应住 \`.agents/${def.home}/\`，实际在 \`docs/\``);
    } else if (!loc.inAgents && !loc.inDocs && STRUCT_ANCHORS.length) {
      const expected = def.home === 'docs' ? '`docs/`' : `\`.agents/${def.home}/\``;
      add(out, 2, rel, typeF.idx + 1, `类型 \`${typeF.value}\` 的文档住在受管根之外（应住 ${expected}）`);
    }
  }
  const dated = loc.home === 'plans' || loc.home === 'research' || loc.inNotesActive;
  if (dated && !isIndex && !exemptDated && !DATED_NAME_RE.test(base)) add(out, 2, rel, 1, '日期型文档文件名应以 `yyyy-mm-dd-` 开头');
}

/** 组 3：相对链接存在性、工作区越界守卫（防跨仓爬升假绿）、总规格锚文本错指子目录 README 守卫、以及活跃现行依据引用已取代文档检查（2.7 起豁免 `done`/`historical` 历史文档）。 */
function checkLinks(rel, abs, lines, a, out, hdr, loc) {
  const dir = dirname(abs);
  const rootReal = ROOT ? boundaryRoot(ROOT) : null;
  const typeF = hdr ? hdr.fields.find((f) => f.key === 'Type') : null;
  const statusF = hdr ? hdr.fields.find((f) => f.key === 'Status') : null;
  const isActiveReferrer = !statusF || ACTIVE_REFERRER_STATUS.has(statusF.value);
  const referrerCurrent = Boolean(typeF) && isActiveReferrer && Boolean(loc) && !loc.inArchive && !loc.inNotesActive
    && (loc.home === 'plans' || loc.home === 'skills'
      || (loc.inDocs && typeF.value === 'standard' && statusF && statusF.value === 'current'));
  eachRelativeLink(lines, a, (lineNo, anchorText, target, pathPart) => {
    const tAbs = resolveTargetPath(dir, pathPart);
    if (!tAbs) { add(out, 3, rel, lineNo, `相对链接目标不存在：${target}`); return; }
    const tReal = realOr(tAbs);
    if (rootReal && tReal !== rootReal && !tReal.startsWith(rootReal + sep)) {
      add(out, 3, rel, lineNo, `相对链接逃出工作区根：${target}（跨仓引用请改用行内代码或外部 URL）`);
      return;
    }
    if (SPEC_ANCHOR_RE.test(anchorText) && basename(tReal) === 'README.md') {
      const tLoc = locate(tReal);
      if (tLoc.inAgents && tLoc.anchor && tReal !== realOr(join(tLoc.anchor, 'README.md'))) {
        add(out, 3, rel, lineNo, `锚文本「${anchorText}」指代总规格，但实际解析到 ${relOf(tReal)}（疑似少写一层 ../）`);
      }
    }
    if (!referrerCurrent || !MD_RE.test(pathPart)) return;
    const tDoc = readTypedHeader(tAbs);
    if (tDoc && tDoc.status === 'superseded') {
      const term = resolveChainTerminal(tAbs);
      add(out, 3, rel, lineNo, `引用了已被取代的文档 ${basename(tAbs)}${term ? `，现行版本是 ${term}` : '，且取代链未解析到现行版本'}——现行依据应指向取代者，历史说明写进笔记`);
    }
  });
}

function checkDoc(f, out) {
  const { lines, bad } = readLines(f.abs);
  const a = analyze(lines);
  const hdr = parseHeader(lines, a.fenced);
  const loc = locate(f.abs);
  const base = basename(f.abs);
  const isIndex = INDEX_NAMES.has(base) || base === 'SKILL.md';
  if (bad) add(out, 0, f.rel, 1, '文件含无法按 UTF-8 解码的字节或 NUL 字节（疑似非 UTF-8 文本），其余判据不可信');
  if (loc.inArchive) {
    if (!isIndex) checkArchivedHeader(f.rel, hdr, out);
  } else if (loc.home === 'notes') {
    if (!isIndex) checkNoteHeader(f.rel, lines, hdr, loc, out);
  } else if (TYPED_HOMES.has(loc.home) && !isIndex) {
    checkHeaderBlock(f.rel, hdr, out);
    checkSuperseded(f.rel, f.abs, hdr, out);
    checkModuleDesign(f.rel, hdr, lines, out);
  } else if (loc.inDocs && hdr.fields.some((x) => x.key === 'Type') && !isIndex) {
    checkHeaderBlock(f.rel, hdr, out);
    checkSuperseded(f.rel, f.abs, hdr, out);
    checkStandard(f.rel, hdr, out);
    checkModuleDesign(f.rel, hdr, lines, out);
  }
  const relParts = f.rel.split('/'), underAnchorLen = relParts[0] === '.agents' ? relParts.length - 1 : relParts.length;
  const moduleDesign = base === 'design.md' && underAnchorLen === 3 && relParts.includes('plans');
  if (!loc.inArchive) checkHomeName(f.rel, hdr, loc, base, isIndex, out, moduleDesign);
  checkLinks(f.rel, f.abs, lines, a, out, hdr, loc);
}

function checkDirNames(dirs, out) {
  for (const d of dirs) {
    const loc = locate(d.abs, true);
    if (!loc.inAgents || loc.home === null || loc.inArchive) continue;
    const name = basename(d.abs);
    if (!KEBAB_RE.test(name) && !CJK_DIR_RE.test(name)) add(out, 2, d.rel, 0, '目录名应为 kebab-case（小写字母、数字、连字符）或纯中文名（中文开头，可续数字，不含空格与标点）');
  }
}

function reportRootAnchorMissing() {
  console.error(`根锚点缺失：调用目录 ${process.cwd()} 自身既不含 \`.agents/\` 也不含 \`docs/\` 目录；默认调用与诊断模式一律退出码 2，不静默降级、不向父目录上溯（先 cd 到工作区根，或显式传路径只跑编码预检与链接组）`);
  return 2;
}

function reportNestedSubpackage(pkgReal) {
  console.error(`跨子包错根调用：当前目录 ${process.cwd()} 是脚本所属子包 ${pkgReal} 的外层目录，默认调用会错扫外层根；请先 cd ${pkgReal} 再运行`);
  return 2;
}

function selfInfo() {
  const self = fileURLToPath(import.meta.url);
  let buf; try { buf = readFileSync(self); } catch { return 'Curia ？，sha256 ？，？ 行'; }
  const text = buf.toString('utf8').replace(/\r\n?/g, '\n');
  const m = /Curia\s+(\d+\.\d+)/.exec(text.split('\n').slice(0, 10).join('\n'));
  const hash = createHash('sha256').update(buf).digest('hex').slice(0, 8);
  const lines = text.split('\n');
  const count = text.endsWith('\n') ? lines.length - 1 : lines.length;
  return `${m ? `Curia ${m[1]}` : 'Curia ？'}，sha256 ${hash}，${count} 行`;
}

function bridgeState(rel, kind) {
  const abs = join(ROOT, rel);
  let st; try { st = lstatSync(abs); } catch { return 'missing'; }
  if (st.isSymbolicLink()) {
    let target; try { target = readlinkSync(abs); } catch { return 'symlink-broken'; }
    const resolved = resolve(dirname(abs), target);
    if (!existsSync(resolved)) return 'symlink-broken';
    const expected = kind === 'claude-md' ? join(ROOT, 'AGENTS.md') : join(ROOT, '.agents', 'skills');
    if (!existsSync(expected)) return 'symlink-other';
    try {
      if (realpathSync(resolved) === realpathSync(expected) && (kind === 'skills' ? isDir(resolved) : !isDir(resolved))) return 'symlink-ok';
    } catch {}
    return 'symlink-other';
  }
  if (kind === 'claude-md') {
    if (!st.isFile()) return 'other';
    const { lines } = readLines(abs);
    return lines.slice(0, 20).join('\n').includes('AGENTS.md') ? 'real-file-pointer' : 'real-file';
  }
  return st.isDirectory() ? 'real-dir' : 'other';
}

function payloadReport() {
  const missing = [], notes = [];
  const self = fileURLToPath(import.meta.url);
  for (const p of UPSTREAM_PAYLOAD) {
    if (existsSync(join(ROOT, p))) continue;
    if (p === '.agents/tools/check-docs.mjs' && existsSync(self)) {
      notes.push(`检查器在 ${relative(ROOT, self).split(sep).join('/')} 运行（位置不限），.agents/tools/ 下无副本`);
      continue;
    }
    missing.push(p);
  }
  const present = UPSTREAM_PAYLOAD.length - missing.length;
  const base = missing.length ? `上游载荷：${present}/${UPSTREAM_PAYLOAD.length}；缺：${missing.join('、')}` : `上游载荷：${present}/${UPSTREAM_PAYLOAD.length} 齐全`;
  return notes.length ? `${base}；注：${notes.join('；')}` : base;
}

/** 根 AGENTS.md 诊断：合并态（merged / linked / partial / not-merged）+ 上下文体积（KB 与最长单行）+ 模板占位符检测。 */
function inspectAgentsMd() {
  const abs = join(ROOT, 'AGENTS.md');
  if (!existsSync(abs)) return { summary: 'not-merged（AGENTS.md 不存在）', placeholders: [] };
  let buf, lines;
  try { buf = readFileSync(abs); ({ lines } = readLines(abs)); } catch { return { summary: 'not-merged（无法读取）', placeholders: [] }; }
  const kb = (buf.length / 1024).toFixed(1);
  const maxLine = lines.reduce((acc, l) => Math.max(acc, l.length), 0);
  const text = lines.join('\n');
  const placeholders = [];
  if (text.includes('<你的项目>')) placeholders.push('AGENTS.md 残留 `<你的项目>`');

  const hasRule = text.includes('一事实一归属');
  const hasSpecLink = text.includes('.agents/README.md');
  const { fenced } = analyze(lines);
  const h2 = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    const m2 = /^##(?!#)\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (m2) h2.add(m2[1].trim());
  }
  const hit = (name) => [...h2].some((h) => h === name || h.startsWith(`${name} `) || h.startsWith(`${name}（`) || h.startsWith(`${name}(`));
  const missingSec = AGENTS_SECTIONS.filter((s) => !hit(s));

  let state;
  if (hasRule && !missingSec.length) state = 'merged（规则与三节齐全）';
  else if (hasSpecLink) state = 'linked（已指向 .agents/README.md）';
  else if (hasRule) state = `partial（缺：${missingSec.join('；')}）`;
  else state = 'not-merged（未指向 .agents/README.md 且未含「一事实一归属」）';

  const bloat = [];
  if (buf.length > 20 * 1024) bloat.push('偏大 >20 KB');
  if (maxLine > 1500) bloat.push('含超长单行 >1500 字');
  const sizeNote = `${kb} KB，最长单行 ${maxLine} 字${bloat.length ? `；提醒：${bloat.join('、')}` : ''}`;
  return { summary: `${state}；体量 ${sizeNote}`, placeholders };
}

function daysSince(dateStr) {
  if (!DATE_RE.test(dateStr)) return null;
  const t = Date.parse(`${dateStr}T00:00:00Z`);
  return Number.isNaN(t) ? null : Math.floor((Date.now() - t) / 86400000);
}

/** --health 生命周期脉搏：统计 plans/ 各状态、超期滞留、3 类零误报矛盾，以及 notes/proposed/ 滞留。 */
function inspectLifecycle(excludes) {
  const counts = { draft: 0, active: 0, done: 0, superseded: 0, other: 0 };
  let totalPlans = 0, stalePlans = 0, totalProposed = 0, staleProposed = 0;
  const contradictions = [];
  const plansDir = join(ROOT, '.agents', 'plans');
  if (isDir(plansDir)) {
    const { files } = collect([plansDir], excludes);
    for (const f of files) {
      if (INDEX_NAMES.has(basename(f.abs))) continue;
      const { lines, bad } = readLines(f.abs);
      if (bad) continue;
      const { fenced } = analyze(lines);
      const hdr = parseHeader(lines, fenced);
      const typeF = hdr.fields.find((x) => x.key === 'Type');
      const statusF = hdr.fields.find((x) => x.key === 'Status');
      const updF = hdr.fields.find((x) => x.key === 'Updated');
      if (!typeF || !statusF) continue;
      totalPlans++;
      const st = statusF.value;
      if (Object.hasOwn(counts, st)) counts[st]++; else counts.other++;
      if (st === 'draft' || st === 'active') {
        const age = updF ? daysSince(updF.value) : null;
        if (age !== null && age > 30) stalePlans++;
        let checked = 0, unchecked = 0;
        for (let i = 0; i < lines.length; i++) {
          if (fenced[i]) continue;
          const cm = /^\s*-\s+\[( |x|X)\]/.exec(lines[i]);
          if (cm) { if (cm[1] === ' ') unchecked++; else checked++; }
        }
        const headText = lines.slice(0, 15).filter((_, idx) => !fenced[idx]).join('\n');
        if (st === 'draft' && checked > 0) contradictions.push(`${f.rel}（Status=draft 但已勾 ${checked} 项 [x]）`);
        else if (st === 'active' && checked > 0 && unchecked === 0) contradictions.push(`${f.rel}（Status=active 但 ${checked}/${checked} 项已全勾）`);
        else if (SUPERSEDED_TEXT_RE.test(headText)) contradictions.push(`${f.rel}（首段自述已被取代但 Status=${st}）`);
      }
    }
  }
  const propDir = join(ROOT, '.agents', 'notes', 'proposed');
  if (isDir(propDir)) {
    const { files } = collect([propDir], excludes);
    for (const f of files) {
      if (INDEX_NAMES.has(basename(f.abs))) continue;
      totalProposed++;
      const m = /^(\d{4}-\d{2}-\d{2})-/.exec(basename(f.abs));
      if (m) { const age = daysSince(m[1]); if (age !== null && age > 14) staleProposed++; }
    }
  }
  return { totalPlans, counts, stalePlans, totalProposed, staleProposed, contradictions };
}

/** --health 影子文档轮廓：扫描两根之外的一级非隐藏目录（跳过构建/依赖目录），统计含 ≥3 篇 `.md` 的目录，并抽查根 `README.md` 体量。 */
function inspectShadowDocs() {
  let rootReadmeNote = null;
  const rootReadme = join(ROOT, 'README.md');
  if (existsSync(rootReadme)) {
    try {
      const buf = readFileSync(rootReadme);
      const { lines } = readLines(rootReadme);
      const text = lines.join('\n');
      const agentLinks = (text.match(/\]\([^)]*\.agents\//g) || []).length;
      const maxLine = lines.reduce((acc, l) => Math.max(acc, l.length), 0);
      if (buf.length > 20 * 1024 || agentLinks > 30 || maxLine > 2000) {
        rootReadmeNote = `${(buf.length / 1024).toFixed(1)} KB、指向 .agents/ 链接 ${agentLinks} 条、最长单行 ${maxLine} 字（防退化为手工索引或巨行）`;
      }
    } catch {}
  }
  const dirCounts = [];
  let ents = [];
  try { ents = readdirSync(ROOT, { withFileTypes: true }); } catch {}
  for (const ent of ents) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'docs' || SKIP_SHADOW_DIRS.has(ent.name)) continue;
    let count = 0;
    const stack = [join(ROOT, ent.name)];
    while (stack.length && count < 200) {
      const d = stack.pop();
      let sub; try { sub = readdirSync(d, { withFileTypes: true }); } catch { continue; }
      for (const s of sub) {
        if (s.isDirectory()) {
          if (!s.name.startsWith('.') && !SKIP_SHADOW_DIRS.has(s.name)) stack.push(join(d, s.name));
        } else if (s.isFile() && MD_RE.test(s.name)) count++;
      }
    }
    if (count >= 3) dirCounts.push([ent.name, count >= 200 ? '200+' : String(count)]);
  }
  dirCounts.sort((a, b) => parseInt(b[1], 10) - parseInt(a[1], 10));
  return { rootReadmeNote, shadowDirs: dirCounts.slice(0, 8) };
}

/** --health：只读体检（上游载荷、桥、AGENTS.md 体积与占位符、生命周期腐烂与影子目录）；正常一律退出 0。 */
function runHealth(opts) {
  const nested = detectNestedSubpackageMismatch();
  if (nested) return reportNestedSubpackage(nested);
  if (ROOT === null) return reportRootAnchorMissing();
  console.log(`工作区健康：${process.cwd()}（只读诊断，不修改文件）`);
  const agentsDir = join(ROOT, '.agents'), docsDir = join(ROOT, 'docs'), readme = join(agentsDir, 'README.md');
  let spec = '未安装';
  if (existsSync(readme)) { try { const first = readLines(readme).lines.find((l) => l.trim() !== ''); if (first) spec = first.trim(); } catch {} }
  console.log(`规范：${spec}`);
  console.log(`检查器：${selfInfo()}`);
  if (!isDir(agentsDir)) {
    console.log('.agents/ 不存在：跳过载荷、桥、AGENTS.md 与生命周期检查');
  } else {
    console.log(payloadReport());
    console.log(`桥：CLAUDE.md=${bridgeState('CLAUDE.md', 'claude-md')}；.claude/skills=${bridgeState('.claude/skills', 'skills')}；.codex/skills=${bridgeState('.codex/skills', 'skills')}`);
    const ag = inspectAgentsMd();
    console.log(`AGENTS.md：${ag.summary}`);
    const placeholders = [...ag.placeholders];
    const glossary = join(agentsDir, 'GLOSSARY.md');
    if (existsSync(glossary)) {
      try {
        const gt = readFileSync(glossary, 'utf8');
        if (gt.includes('你的领域（示例）') || gt.includes('占位术语')) placeholders.push('.agents/GLOSSARY.md 残留模板占位术语');
      } catch {}
    }
    if (placeholders.length) console.log(`占位符残留（疑似模板覆盖）：${placeholders.join('；')}`);
    const lc = inspectLifecycle(opts.excludes);
    console.log(`生命周期脉搏：plans/ 共 ${lc.totalPlans} 篇（draft ${lc.counts.draft}、active ${lc.counts.active}、done ${lc.counts.done}、superseded ${lc.counts.superseded}）；超 30 天未动 draft/active ${lc.stalePlans} 篇；notes/proposed/ ${lc.totalProposed} 篇（超 14 天 ${lc.staleProposed} 篇）`);
    if (lc.contradictions.length) {
      console.log(`状态矛盾（共 ${lc.contradictions.length} 处，建议原地翻态）：`);
      for (const c of lc.contradictions.slice(0, 10)) console.log(`  - ${c}`);
      if (lc.contradictions.length > 10) console.log(`  … 其余 ${lc.contradictions.length - 10} 处略`);
    }
    const wildDirs = readdirSync(agentsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !KNOWN_AGENTS_DIRS.has(e.name)).map((e) => `.agents/${e.name}/`);
    if (wildDirs.length) console.log(`野生目录（不在标准五家内，检查器结构组跳过）：${wildDirs.join('、')}`);
  }
  if (!isDir(docsDir)) console.log('docs/ 不存在：文档 0 篇');
  else {
    const { files } = collect([docsDir], opts.excludes);
    const stds = files.filter((f) => !INDEX_NAMES.has(basename(f.abs)) && readTypedHeader(f.abs)?.type === 'standard').length;
    console.log(`docs/ 概况：共 ${files.length} 篇，其中 Type: standard ${stds} 篇`);
  }
  const shadow = inspectShadowDocs();
  if (shadow.rootReadmeNote) console.log(`根 README.md 提醒：${shadow.rootReadmeNote}`);
  if (shadow.shadowDirs.length) console.log(`两根外 .md 目录轮廓（纯观测）：${shadow.shadowDirs.map(([d, n]) => `${d}/(${n})`).join('、')}`);
  return 0;
}

/** --links-to <文件>：只读列出全扫描面内指向目标的入链，以及目标自身的相对出链（辅助取代改链与归档，绝不写文件）。 */
function runLinksTo(opts) {
  const nested = detectNestedSubpackageMismatch();
  if (nested) return reportNestedSubpackage(nested);
  if (ROOT === null) return reportRootAnchorMissing();
  const targetAbs = resolve(opts.linksTo);
  if (!existsSync(targetAbs) || isDir(targetAbs)) { console.error(`目标文件不存在或为目录：${opts.linksTo}`); return 2; }
  const targetReal = realOr(targetAbs);
  const roots = [join(ROOT, '.agents'), join(ROOT, 'docs')].filter(isDir);
  const rootReadme = join(ROOT, 'README.md');
  if (existsSync(rootReadme)) roots.push(rootReadme);
  const { files } = collect(roots, opts.excludes);
  const incoming = [], outgoing = [];
  for (const f of files) {
    const { lines } = readLines(f.abs);
    const a = analyze(lines);
    const dir = dirname(f.abs);
    const isTarget = realOr(f.abs) === targetReal;
    eachRelativeLink(lines, a, (lineNo, _anchor, link, pathPart) => {
      const resolved = resolveTargetPath(dir, pathPart);
      if (isTarget) outgoing.push(`L${lineNo}: ${link}${resolved ? ` → ${relOf(resolved)}` : '（目标不存在）'}`);
      if (resolved && realOr(resolved) === targetReal && !isTarget) incoming.push(`${f.rel}:${lineNo} (${link})`);
    });
  }
  console.log(`链接关系（只读）：${relOf(targetReal)}`);
  console.log(`入链（${incoming.length} 处）：`);
  for (const x of incoming) console.log(`  ← ${x}`);
  console.log(`自身出链（${outgoing.length} 处）：`);
  for (const x of outgoing) console.log(`  → ${x}`);
  return 0;
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) {
    if (e instanceof UsageError) { console.error(`用法错误：${e.message}\n${USAGE}`); return 2; }
    throw e;
  }
  if (opts.help) { console.log(USAGE); return 0; }
  if (opts.health && opts.linksTo) { console.error(`用法错误：--health 与 --links-to 请分别调用\n${USAGE}`); return 2; }
  if (opts.health) {
    if (opts.paths.length) { console.error(`用法错误：--health 不接受路径参数；先 cd 到工作区根\n${USAGE}`); return 2; }
    return runHealth(opts);
  }
  if (opts.linksTo) {
    if (opts.paths.length) { console.error(`用法错误：--links-to 不接受额外路径参数；先 cd 到工作区根\n${USAGE}`); return 2; }
    return runLinksTo(opts);
  }
  const explicit = opts.paths.length > 0;
  let roots;
  if (explicit) {
    roots = opts.paths.map((p) => resolve(p));
    for (const [i, r] of roots.entries()) if (!existsSync(r)) { console.error(`路径不存在：${opts.paths[i]}`); return 2; }
  } else {
    const nested = detectNestedSubpackageMismatch();
    if (nested) return reportNestedSubpackage(nested);
    if (ROOT === null) return reportRootAnchorMissing();
    roots = [join(ROOT, '.agents'), join(ROOT, 'docs')].filter(isDir);
  }
  const defaultFace = roots.map((p) => `${basename(p)}/`).join(' + ');
  console.log(`被检树：${process.cwd()}（${explicit ? `显式面 ${roots.length} 个路径` : `默认面 ${defaultFace}`}）`);
  const { files, dirs } = collect(roots, opts.excludes);
  if (!files.length) { console.error(`未检查任何文件：扫描面为空（${roots.map(relOf).join('、')}）`); return 2; }
  let structNote = '';
  const explicitFilesOnly = explicit && roots.every((r) => !isDir(r));
  if (explicit) {
    STRUCT_ANCHORS = dirs.filter((d) => basename(d.abs) === '.agents').map((d) => d.abs);
    DOCS_ANCHORS = dirs.filter((d) => basename(d.abs) === 'docs').map((d) => d.abs);
    if (!STRUCT_ANCHORS.length) {
      structNote = '结构组未执行：扫描面内无 `.agents/` 子树';
      if (!explicitFilesOnly) console.error('注：扫描面内没有 `.agents/` 子树，结构组不执行（只跑编码预检与链接组；扫描面内有 `docs/` 时另跑标准头块）');
    }
  } else {
    STRUCT_ANCHORS = isDir(join(ROOT, '.agents')) ? [realOr(join(ROOT, '.agents'))] : [];
    DOCS_ANCHORS = isDir(join(ROOT, 'docs')) ? [realOr(join(ROOT, 'docs'))] : [];
    if (!STRUCT_ANCHORS.length) {
      structNote = '结构组未执行：仅 docs/ 根（无 `.agents/` 结构锚）';
      console.error(`注：${structNote}——只跑编码预检、docs 标准头块与链接组`);
    }
  }
  if (!structNote && STRUCT_ANCHORS.length && !STRUCT_ANCHORS.some((a) => HOMES.some((h) => existsSync(join(a, h))))) {
    structNote = '结构组无判定对象：`.agents/` 下无任何家目录（plans / research / notes / skills / archive）';
    console.error(`注：${structNote}——只跑编码预检与链接组`);
  }
  const out = [];
  for (const f of files) checkDoc(f, out);
  checkDirNames(dirs, out);
  out.sort((x, y) => (x.rel < y.rel ? -1 : x.rel > y.rel ? 1 : x.line - y.line || x.group - y.group));
  for (const x of out) console.log(`[组 ${x.group} · ${GROUP_NAMES[x.group]}] ${x.line > 0 ? `${x.rel}:${x.line}` : `${x.rel}/`} — ${x.msg}`);
  const groupCounts = [0, 0, 0, 0];
  for (const x of out) groupCounts[x.group]++;
  const summary = out.length
    ? `检查 ${files.length} 篇 / 告警 ${out.length} 条（组 0 ${groupCounts[0]}、组 1 ${groupCounts[1]}、组 2 ${groupCounts[2]}、组 3 ${groupCounts[3]}）`
    : `检查 ${files.length} 篇 / 告警 0 条`;
  console.log(`${summary}${structNote ? `（${structNote}）` : ''}`);
  if (out.length && opts.strict) { console.error(`✗ --strict：${out.length} 条告警`); return 1; }
  return 0;
}

try {
  process.exit(main(process.argv.slice(2)));
} catch (e) {
  console.error(`内部错误：${e && e.stack ? e.stack : e}`);
  process.exit(2);
}
