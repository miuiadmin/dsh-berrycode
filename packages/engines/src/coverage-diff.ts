/**
 * BerryCode 2.0 diff-scoped Rung 4 coverage aggregator, SourceMap V8 line mapper,
 * full-file AST empty-test detector, and Monotonic Strengthening comparator (Layer 1).
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FileCoverageEntry, OracleExecutionReceipt } from '@berrycode/core';

const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__|tests)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|rs|py)$/i;
const DOC_OR_TYPE_FILE_RE = /\.(?:md|mdx|json|ya?ml|toml|txt|ini|csv|d\.ts)$/i;
const NON_EXEC_LINE_RE =
  /^\s*(?:$|\/\/|\/\*|\*|\*\/|#|import(?!\s*[.(])\b|(?:(?:export|declare)\s+)*(?:interface|type)\b|[{}()[\];,]+\s*$)/;

function safeReal(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return resolve(target);
  }
}

const normPath = (raw: string): string => raw.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');

function isInsideRoot(absPath: string, absRoot: string): boolean {
  const rel = relative(absRoot, absPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isRegularFile(fp: string): boolean {
  try {
    return statSync(fp).isFile();
  } catch {
    return false;
  }
}

export function resolveCrossLangBuildArgv(repoRoot: string): readonly string[] | null {
  const pkgPath = join(repoRoot, 'package.json');
  if (isRegularFile(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      if (parsed.scripts?.build) {
        const pm = existsSync(join(repoRoot, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(repoRoot, 'yarn.lock')) ? 'yarn' : 'npm';
        return [pm, 'run', 'build'];
      }
    } catch {
      // fall through to non-JS markers
    }
  }
  if (isRegularFile(join(repoRoot, 'go.mod'))) return ['go', 'build', './...'];
  if (isRegularFile(join(repoRoot, 'Cargo.toml'))) return ['cargo', 'check', '--tests'];
  return null;
}

/** LCOV is trusted only when it sits inside the per-oracle report dir and was written after the oracle started. */
export function isFreshLcovFile(lcovPath: string, oracleStartMs: number, reportDir: string): boolean {
  try {
    const st = statSync(lcovPath);
    if (!st.isFile() || st.mtimeMs < oracleStartMs) return false;
    const absDir = safeReal(reportDir);
    const absFile = safeReal(lcovPath);
    return absFile !== absDir && isInsideRoot(absFile, absDir);
  } catch {
    return false;
  }
}

const finalizeCoverageAcc = (acc: CoverageAcc): Record<string, FileCoverageEntry> =>
  Object.fromEntries(
    [...acc].map(([path, sets]) => [
      path,
      { coveredLines: [...sets.covered].sort((a, b) => a - b), executableLines: [...sets.executable].sort((a, b) => a - b) },
    ]),
  );

/** Extract per-file covered/executable line numbers from LCOV `DA:` records. */
export function parseLcovFileCoverage(lcovText: string, repoRoot: string): Record<string, FileCoverageEntry> {
  const absRoot = safeReal(repoRoot);
  const acc: CoverageAcc = new Map();
  let current: string | null = null;

  for (const raw of lcovText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      const sf = line.slice(3).trim();
      const abs = safeReal(isAbsolute(sf) ? sf : resolve(absRoot, sf));
      const rel = isInsideRoot(abs, absRoot) ? normPath(relative(absRoot, abs)) : null;
      current = rel && !rel.startsWith('node_modules/') && !rel.startsWith('.git/') ? rel : null;
      if (current) touchSlot(acc, current);
    } else if (line.startsWith('DA:') && current) {
      const [lineNumRaw, hitsRaw] = line.slice(3).split(',');
      const lineNum = Number(lineNumRaw);
      const hits = Number(hitsRaw ?? 0);
      if (Number.isSafeInteger(lineNum) && lineNum > 0) {
        const slot = touchSlot(acc, current);
        slot.executable.add(lineNum);
        if (hits > 0) slot.covered.add(lineNum);
      }
    } else if (line === 'end_of_record') {
      current = null;
    }
  }

  return finalizeCoverageAcc(acc);
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_MAP = new Map<string, number>([...VLQ_CHARS].map((c, i) => [c, i]));

function decodeVlqSegment(seg: string): number[] {
  const values: number[] = [];
  let i = 0;
  while (i < seg.length) {
    let result = 0;
    let shift = 0;
    let cont = true;
    while (cont && i < seg.length) {
      const digit = VLQ_MAP.get(seg[i++]!) ?? 0;
      cont = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    }
    values.push((result & 1) === 1 ? -(result >> 1) : result >> 1);
  }
  return values;
}

interface ParsedSourceMap {
  readonly sources: readonly string[];
  readonly lineMap: ReadonlyMap<number, { readonly srcIdx: number; readonly line: number }>;
}

function loadRawSourceMap(jsFilePath: string, jsText: string): string | null {
  const inline = /\/\/# sourceMappingURL=data:application\/json(?:;charset=[^;]+)?;base64,([A-Za-z0-9+/=]+)/.exec(jsText);
  const urlMatch = !inline ? /\/\/# sourceMappingURL=([^\s]+)/.exec(jsText) : null;
  const mapPath = urlMatch ? resolve(dirname(jsFilePath), urlMatch[1]!) : `${jsFilePath}.map`;
  try {
    if (inline) return Buffer.from(inline[1]!, 'base64').toString('utf8');
    return existsSync(mapPath) ? readFileSync(mapPath, 'utf8') : null;
  } catch {
    return null;
  }
}

function resolveSidecarSourceMap(jsFilePath: string, jsText: string): ParsedSourceMap | null {
  const mapRaw = loadRawSourceMap(jsFilePath, jsText);
  if (!mapRaw) return null;
  try {
    const parsed = JSON.parse(mapRaw) as { sources?: unknown; sourceRoot?: unknown; mappings?: unknown };
    if (!Array.isArray(parsed.sources) || typeof parsed.mappings !== 'string') return null;
    const root = typeof parsed.sourceRoot === 'string' ? parsed.sourceRoot : '';
    const sources = parsed.sources.map((s) => resolve(dirname(jsFilePath), root, String(s)));
    const lineMap = new Map<number, { srcIdx: number; line: number }>();
    let srcIdx = 0;
    let origLine = 0;
    const genLines = parsed.mappings.split(';');
    for (let g = 0; g < genLines.length; g += 1) {
      const segs = genLines[g]!;
      if (!segs) continue;
      for (const seg of segs.split(',')) {
        if (!seg) continue;
        const fields = decodeVlqSegment(seg);
        if (fields.length >= 4) {
          srcIdx += fields[1]!;
          origLine += fields[2]!;
          if (!lineMap.has(g + 1)) lineMap.set(g + 1, { srcIdx, line: origLine + 1 });
        }
      }
    }
    return { sources, lineMap };
  } catch {
    return null;
  }
}

type CoverageAcc = Map<string, { covered: Set<number>; executable: Set<number> }>;

function touchSlot(acc: CoverageAcc, rel: string): { covered: Set<number>; executable: Set<number> } {
  let entry = acc.get(rel);
  if (!entry) {
    entry = { covered: new Set<number>(), executable: new Set<number>() };
    acc.set(rel, entry);
  }
  return entry;
}

function recordScriptRanges(
  acc: CoverageAcc,
  absRoot: string,
  rel: string,
  fp: string,
  functions: readonly unknown[],
): void {
  let text: string;
  try {
    text = readFileSync(fp, 'utf8');
  } catch {
    return;
  }
  const starts = buildLineStarts(text);
  const sm = /\.[cm]?js$/.test(fp) ? resolveSidecarSourceMap(fp, text) : null;
  for (const fn of functions) {
    const ranges = fn && typeof fn === 'object' && Array.isArray((fn as { ranges?: unknown }).ranges)
      ? (fn as { ranges: { startOffset?: number; endOffset?: number; count?: number }[] }).ranges
      : [];
    for (const r of ranges) {
      if (typeof r.startOffset !== 'number' || typeof r.endOffset !== 'number' || typeof r.count !== 'number') continue;
      if (r.endOffset <= r.startOffset) continue;
      const startLine = offsetToLine(starts, r.startOffset);
      const endLine = offsetToLine(starts, Math.max(r.startOffset, r.endOffset - 1));
      for (let ln = startLine; ln <= endLine; ln += 1) {
        recordMappedLine(acc, absRoot, rel, ln, r.count > 0, sm);
      }
    }
  }
}

function recordMappedLine(
  acc: CoverageAcc,
  absRoot: string,
  rel: string,
  line: number,
  hit: boolean,
  sm: ParsedSourceMap | null,
): void {
  const mapped = sm?.lineMap.get(line);
  let target = rel;
  let ln = line;
  if (sm && mapped && sm.sources[mapped.srcIdx]) {
    const origAbs = safeReal(sm.sources[mapped.srcIdx]!);
    const origRel = isInsideRoot(origAbs, absRoot) ? normPath(relative(absRoot, origAbs)) : '';
    if (origRel && !origRel.startsWith('node_modules/')) {
      target = origRel;
      ln = mapped.line;
    }
  }
  const slot = touchSlot(acc, target);
  slot.executable.add(ln);
  if (hit) slot.covered.add(ln);
}

/** Collect per-file line-level coverage from NODE_V8_COVERAGE JSON with optional `.js.map` SourceMap resolution. */
export function collectV8FileCoverage(v8Dir: string, repoRoot: string): Record<string, FileCoverageEntry> {
  if (!existsSync(v8Dir)) return {};
  const absRoot = safeReal(repoRoot);
  const acc: CoverageAcc = new Map();

  for (const name of readdirSync(v8Dir).filter((n) => n.endsWith('.json'))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(v8Dir, name), 'utf8'));
    } catch {
      continue;
    }
    const scripts = (parsed as { result?: unknown })?.result;
    if (!Array.isArray(scripts)) continue;
    for (const sc of scripts) {
      if (!sc || typeof sc !== 'object') continue;
      const { url, functions } = sc as { url?: unknown; functions?: unknown };
      if (typeof url !== 'string' || !url.startsWith('file://') || !Array.isArray(functions)) continue;
      let fp: string;
      try {
        fp = safeReal(fileURLToPath(url));
      } catch {
        continue;
      }
      if (!isInsideRoot(fp, absRoot)) continue;
      const rel = normPath(relative(absRoot, fp));
      if (!rel || rel.startsWith('node_modules/') || rel.startsWith('.git/')) continue;
      recordScriptRanges(acc, absRoot, rel, fp, functions);
    }
  }

  return finalizeCoverageAcc(acc);
}

export function collectOracleCoverageSummary(input: {
  readonly v8Dir: string | null;
  /** LCOV file name, resolved relative to `reportDir`; absolute paths must still lie inside `reportDir`. */
  readonly lcovPath: string | undefined;
  /** Per-oracle mkdtemp report dir; the only place LCOV may be read from. */
  readonly reportDir: string;
  readonly repoRoot: string;
  readonly oracleStartMs: number;
  readonly collectV8: (v8Dir: string, repoRoot: string) => { readonly coveredPaths: readonly string[]; readonly lineRate: number | null };
  readonly parseLcov: (text: string, repoRoot: string) => { readonly coveredPaths: readonly string[]; readonly lineRate: number | null };
}): {
  readonly coveredPaths: readonly string[];
  readonly lineRate: number | null;
  readonly fileCoverage?: Readonly<Record<string, FileCoverageEntry>>;
  readonly degradedReason?: string;
} {
  if (input.v8Dir) {
    return {
      ...input.collectV8(input.v8Dir, input.repoRoot),
      fileCoverage: collectV8FileCoverage(input.v8Dir, input.repoRoot),
    };
  }
  if (!input.lcovPath) return { coveredPaths: [], lineRate: null, degradedReason: 'coverage_source_unavailable' };
  const lcovFile = resolve(input.reportDir, input.lcovPath);
  if (!isFreshLcovFile(lcovFile, input.oracleStartMs, input.reportDir)) {
    return { coveredPaths: [], lineRate: null, degradedReason: 'lcov_stale_or_outside_report_dir' };
  }
  const txt = readFileSync(lcovFile, 'utf8');
  return {
    ...input.parseLcov(txt, input.repoRoot),
    fileCoverage: parseLcovFileCoverage(txt, input.repoRoot),
  };
}

function findBalancedStr(s: string, openIdx: number): number {
  let d = 0;
  for (let i = openIdx; i < s.length; i += 1) {
    if (s[i] === '{') d += 1;
    else if (s[i] === '}' && --d === 0) return i;
  }
  return -1;
}

const TYPE_LIT_PREFIX_RE =
  /(?:(?::|(?<![.\w$])(?:as|satisfies)|[<|&]|<[^;>{}]*,|\binterface\s+[A-Za-z_$][\w$]*(?:\s*<[^>{}]*>)?(?:\s+extends\s+[^{;]+)?|(?:^|[;{}])\s*(?:(?:export|declare)\s+)*type\s+[A-Za-z_$][\w$]*(?:\s*<[^>{}]*>)?\s*=)\s*)$/;
const CASE_LABEL_PREFIX_RE = /(?:\bdefault|\bcase\b[^:;]*):\s*$/;
const NON_TYPE_BODY_RE = /(?<![=!<>])=(?![=>])|\b(?:return|throw|const|let|var|if|for|while|switch|try|await)\b|\)\s*\{|=>\s*\{/;

function blankInlineTypeLiterals(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '{' && TYPE_LIT_PREFIX_RE.test(out) && !CASE_LABEL_PREFIX_RE.test(out)) {
      const end = findBalancedStr(s, i);
      const close = end < 0 ? s.length : end + 1;
      if (!NON_TYPE_BODY_RE.test(s.slice(i + 1, end < 0 ? s.length : end))) {
        out += ' T ';
        i = close - 1;
        continue;
      }
    }
    out += s[i]!;
  }
  return out;
}

function countAddedLineStmts(code: string): number {
  if (/^\s*#/.test(code)) return 0;
  const mask = buildCodeMask(code);
  const masked = [...code].map((c, i) => (mask[i] ? c : ' ')).join('');
  const noFor = masked.replace(/\bfor\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, (m) => m.replace(/;/g, ' '));
  return blankInlineTypeLiterals(noFor).split(';').filter((s) => !NON_EXEC_LINE_RE.test(s)).length;
}

const TYPE_BLOCK_OPEN_RE = /^\s*(?:export\s+)?(?:declare\s+)?(?:interface\b|type\s+[A-Za-z_$][\w$]*\s*(?:<[^>]*>)?\s*=)/;

function braceDelta(code: string): number {
  return (code.match(/\{/g)?.length ?? 0) - (code.match(/\}/g)?.length ?? 0);
}

function parseDiffTargetPath(line: string, scopedProdPaths: ReadonlySet<string>): string | null {
  const raw = line.slice(4).trim();
  const clean = raw === '/dev/null' ? '' : normPath(raw.replace(/^"+|"+$/g, '').replace(/^b\//, ''));
  return clean && scopedProdPaths.has(clean) ? clean : null;
}

/**
 * Count added executable production statements from a unified diff for the `< 10` exemption (V2-R13 / P-10).
 * Each file's added lines count on their own: removed lines never offset additions, in the same file or
 * another one, so a rewrite of N lines counts N. Semicolon-separated statements on a `+` line count individually.
 */
export function countAddedExecutableLines(diffText: string, scopedProdPaths: ReadonlySet<string>): number {
  let currentPath: string | null = null;
  let typeDepth = 0;
  let total = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ ')) {
      currentPath = parseDiffTargetPath(line, scopedProdPaths);
      typeDepth = 0;
      continue;
    }
    if (!currentPath || !line.startsWith('+')) continue;
    const code = line.slice(1);
    const inType = typeDepth > 0 || TYPE_BLOCK_OPEN_RE.test(code);
    if (inType) typeDepth = Math.max(0, typeDepth + braceDelta(code));
    if (inType) continue;
    total += countAddedLineStmts(code);
  }
  return total;
}

/**
 * Net executable lines with interface/type-alias bodies treated as non-executable.
 * Used only for the Wave 0 exemption: Wave 0 is exempt only when this is 0 (pure types/interfaces).
 */
export function countNetExecutableLinesTypeAware(diffText: string, scopedProdPaths: ReadonlySet<string>): number {
  let currentPath: string | null = null;
  let net = 0;
  const depth = { '+': 0, '-': 0 };
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ ')) {
      currentPath = parseDiffTargetPath(line, scopedProdPaths);
      depth['+'] = 0;
      depth['-'] = 0;
      continue;
    }
    if (!currentPath || line.startsWith('---') || line.startsWith('@@')) continue;
    const sign = line[0];
    if (sign !== '+' && sign !== '-') continue;
    const code = line.slice(1);
    const inType = depth[sign] > 0 || TYPE_BLOCK_OPEN_RE.test(code);
    if (inType) depth[sign] = Math.max(0, depth[sign] + braceDelta(code));
    if (inType || NON_EXEC_LINE_RE.test(code)) continue;
    net += sign === '+' ? 1 : -1;
  }
  return Math.max(0, net);
}

export interface AggregatedCoverageInput {
  readonly receipts: readonly OracleExecutionReceipt[];
  readonly changedProdPaths: readonly string[];
  readonly newProdPaths: ReadonlySet<string>;
  readonly diffText: string;
  readonly wave: number;
  readonly minDiffCoverage: number;
  readonly enforcement: 'strict' | 'warn' | 'off';
}

export interface AggregatedCoverageDecision {
  readonly ok: boolean;
  readonly enforcement: 'strict' | 'warn' | 'off';
  readonly exempted: boolean;
  readonly degradedReason?: string;
  readonly detail?: string;
}

function mergeReceiptCoverage(receipts: readonly OracleExecutionReceipt[]): {
  readonly unionByFile: CoverageAcc;
  readonly coveredPathSet: ReadonlySet<string>;
  readonly anyCoverageSignal: boolean;
} {
  const unionByFile: CoverageAcc = new Map();
  const coveredPathSet = new Set<string>();
  let anyCoverageSignal = false;
  for (const r of receipts) {
    if (!r.ok) continue;
    for (const cp of r.coveredPaths) coveredPathSet.add(normPath(cp));
    if (r.v8DiffCoverage !== null || (r.fileCoverage && Object.keys(r.fileCoverage).length > 0)) {
      anyCoverageSignal = true;
    }
    if (!r.fileCoverage) continue;
    for (const [file, entry] of Object.entries(r.fileCoverage)) {
      const slot = touchSlot(unionByFile, normPath(file));
      for (const ln of entry.coveredLines) slot.covered.add(ln);
      for (const ln of entry.executableLines) slot.executable.add(ln);
    }
  }
  return { unionByFile, coveredPathSet, anyCoverageSignal };
}

const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/i;
function fileLangFamily(filePath: string): string {
  if (JS_TS_EXT_RE.test(filePath)) return 'js_ts';
  const dot = filePath.lastIndexOf('.');
  return dot >= 0 ? filePath.slice(dot + 1).toLowerCase() : 'other';
}

const TS_SOURCE_RE = /\.(?:[cm]?ts|tsx)$/i;
const COMPILED_JS_RE = /\.[cm]?js$/i;
const EXCLUDED_COMPILED_RE = /(?:^|\/)(?:__tests__|tests|fixtures)\/|\.(?:test|spec)\.[^/]+$/i;
const OUT_DIR_RE = /(^|\/)(?:dist|lib|build|out)\//;
const stripExt = (p: string): string => p.replace(/\.[^.]+$/, '');

function isCompiledCounterpart(
  candidate: string,
  fileStem: string,
  changedProdSet: ReadonlySet<string>,
): boolean {
  if (!COMPILED_JS_RE.test(candidate) || EXCLUDED_COMPILED_RE.test(candidate)) return false;
  const cStem = stripExt(candidate);
  if (cStem === fileStem) return !changedProdSet.has(candidate) || OUT_DIR_RE.test(candidate);
  if (cStem.replace(OUT_DIR_RE, '$1') === fileStem) return true;
  return cStem.replace(OUT_DIR_RE, '$1src/') === fileStem;
}

/** True when a TS source has no coverage of its own but a matching-path compiled JS file was covered (unmapped V8 output). */
function isSourceMapMiss(
  file: string,
  unionByFile: CoverageAcc,
  coveredPathSet: ReadonlySet<string>,
  changedProdSet: ReadonlySet<string>,
): boolean {
  if (!TS_SOURCE_RE.test(file)) return false;
  const fileStem = stripExt(file);
  const covered = [...coveredPathSet, ...[...unionByFile].filter(([, s]) => s.covered.size > 0).map(([f]) => f)];
  return covered.some((c) => isCompiledCounterpart(c, fileStem, changedProdSet));
}

interface FileCoverageCheck {
  readonly failures: string[];
  readonly mapMisses: string[];
}

function checkFileCoverageFailures(
  prodFiles: readonly string[],
  newProdPaths: ReadonlySet<string>,
  unionByFile: CoverageAcc,
  coveredPathSet: ReadonlySet<string>,
  minDiffCoverage: number,
): FileCoverageCheck {
  const activeFamilies = new Set([...coveredPathSet, ...unionByFile.keys()].map(fileLangFamily));
  const changedProdSet = new Set(prodFiles);
  const failures: string[] = [];
  const mapMisses: string[] = [];
  for (const file of prodFiles) {
    if (!activeFamilies.has(fileLangFamily(file))) continue;
    const slot = unionByFile.get(file);
    if (newProdPaths.has(file)) {
      if (!slot || slot.executable.size === 0) {
        if (coveredPathSet.has(file)) continue;
        if (isSourceMapMiss(file, unionByFile, coveredPathSet, changedProdSet)) mapMisses.push(file);
        else failures.push(`${file}: 0.0% < ${(minDiffCoverage * 100).toFixed(0)}% (new prod file unexecuted)`);
        continue;
      }
      const rate = slot.covered.size / slot.executable.size;
      if (rate < minDiffCoverage) {
        failures.push(`${file}: ${(rate * 100).toFixed(1)}% < ${(minDiffCoverage * 100).toFixed(0)}%`);
      }
    } else if (!coveredPathSet.has(file) && (!slot || slot.covered.size === 0)) {
      if ((!slot || slot.executable.size === 0) && isSourceMapMiss(file, unionByFile, coveredPathSet, changedProdSet)) {
        mapMisses.push(file);
      } else {
        failures.push(`${file}: 0 executed lines on modified prod file`);
      }
    }
  }
  return { failures, mapMisses };
}

function decideCoverageOutcome(check: FileCoverageCheck, enforcement: 'strict' | 'warn'): AggregatedCoverageDecision {
  const missReason = check.mapMisses.length > 0 ? `source_map_miss:${check.mapMisses.join(',')}` : undefined;
  if (check.failures.length === 0) {
    if (!missReason) return { ok: true, enforcement, exempted: false };
    const detail = `Rung 4 coverage advisory: no source-mapped coverage for ${check.mapMisses.join(', ')} (compiled output was executed)`;
    return { ok: true, enforcement, exempted: false, degradedReason: missReason, detail };
  }
  const detail = `Rung 4 diff coverage failed: ${check.failures.join('; ')}`;
  if (enforcement === 'warn') return { ok: true, enforcement: 'warn', exempted: false, degradedReason: 'warn_only', detail };
  return { ok: false, enforcement: 'strict', exempted: false, ...(missReason ? { degradedReason: missReason } : {}), detail };
}

/**
 * Evaluate aggregated Rung 4 coverage across all passing unit oracles (V2-R06 / V2-R13 / P-10).
 */
export function evaluateAggregatedUnitCoverage(input: AggregatedCoverageInput): AggregatedCoverageDecision {
  if (input.enforcement === 'off') {
    return { ok: true, enforcement: 'off', exempted: true, degradedReason: 'coverage_enforcement_off' };
  }
  const prodFiles = input.changedProdPaths.filter((p) => !TEST_FILE_RE.test(p) && !DOC_OR_TYPE_FILE_RE.test(p));
  if (prodFiles.length === 0) {
    return { ok: true, enforcement: input.enforcement, exempted: true, degradedReason: 'no_prod_code_changed' };
  }
  const typeOnlyDiff = input.diffText.trim().length > 0 && countNetExecutableLinesTypeAware(input.diffText, new Set(prodFiles)) === 0;
  if (input.wave === 0 && typeOnlyDiff) {
    return { ok: true, enforcement: input.enforcement, exempted: true, degradedReason: 'wave0_contract_exempt' };
  }
  if (input.diffText.trim().length > 0 && countAddedExecutableLines(input.diffText, new Set(prodFiles)) < 10) {
    return { ok: true, enforcement: input.enforcement, exempted: true, degradedReason: 'small_diff_under_10_exec_lines' };
  }
  const merged = mergeReceiptCoverage(input.receipts);
  if (!merged.anyCoverageSignal) {
    return { ok: true, enforcement: input.enforcement, exempted: true, degradedReason: 'coverage_engine_unavailable' };
  }
  const check = checkFileCoverageFailures(
    prodFiles,
    input.newProdPaths,
    merged.unionByFile,
    merged.coveredPathSet,
    input.minDiffCoverage,
  );
  return decideCoverageOutcome(check, input.enforcement);
}

export interface EmptyTestBodyFinding {
  readonly line: number;
  readonly name: string;
}

const ASSERTION_OR_HELPER_RE =
  /\b(?:expect|assert(?:\.\w+|Equal|StrictEqual|DeepEqual|Match|Throws|Rejects|Ok|True|False|NotEqual|Valid\w*|State\w*|[A-Z]\w*)?|should|verify[A-Z]\w*|check[A-Z]\w*|t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)|assert_eq!|assert_ne!|assert!|pytest\.raises|self\.assert\w*)\s*\(/;
const SMOKE_ALLOW_RE = /\/\/\s*reason:\s*smoke-no-throw\b|#\s*reason:\s*smoke-no-throw\b/i;

function findPythonEmptyTestBodies(sourceText: string): EmptyTestBodyFinding[] {
  const findings: EmptyTestBodyFinding[] = [];
  const lines = sourceText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s*)(?:async\s+)?def\s+(test_\w+)\s*\(/.exec(lines[i]!);
    if (!m) continue;
    const baseIndent = m[1]!.length;
    const bodyLines: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const ln = lines[j]!;
      if (ln.trim() === '') continue;
      if ((/^(\s*)/.exec(ln)?.[1]?.length ?? 0) <= baseIndent) break;
      bodyLines.push(ln);
    }
    const body = bodyLines.join('\n');
    const stripped = body.replace(/#.*$/gm, '').replace(/\b(?:pass|\.\.\.)\b/g, '').trim();
    if (!SMOKE_ALLOW_RE.test(body) && (stripped.length === 0 || (!ASSERTION_OR_HELPER_RE.test(body) && !/\bassert\b/.test(body)))) {
      findings.push({ line: i + 1, name: m[2]! });
    }
  }
  return findings;
}

function buildCodeMask(source: string): Uint8Array {
  const mask = new Uint8Array(source.length);
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1] ?? '';
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(source.length, i + 2);
    } else if (ch === '"' || ch === "'" || ch === '`') {
      const end = skipQuoted(source, i);
      i = end < 0 ? source.length : end;
    } else {
      mask[i] = 1;
      i += 1;
    }
  }
  return mask;
}

interface ScanSrc {
  readonly text: string;
  readonly mask: Uint8Array;
}

function skipWs(text: string, idx: number): number {
  let i = idx;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  return i;
}

/** Index of the bracket closing `text[openIdx]`, counting only code (not strings/comments); -1 if unbalanced. */
function findCodeBalancedEnd(src: ScanSrc, openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < src.text.length; i += 1) {
    if (src.mask[i] !== 1) continue;
    const ch = src.text[i]!;
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Index just past the closing quote of the literal opening at `idx`; -1 when unterminated. */
function skipQuoted(text: string, idx: number): number {
  const q = text[idx]!;
  for (let i = idx + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === q) return i + 1;
  }
  return -1;
}

/** Skips an optional `.each(table)` or `.each\`table\`` suffix; returns -1 on malformed input. */
function skipEachSuffix(src: ScanSrc, idx: number): number {
  const i = skipWs(src.text, idx);
  if (!src.text.startsWith('.each', i)) return idx;
  const j = skipWs(src.text, i + 5);
  if (src.text[j] === '`') return skipQuoted(src.text, j);
  if (src.text[j] !== '(') return -1;
  const end = findCodeBalancedEnd(src, j, '(', ')');
  return end < 0 ? -1 : end + 1;
}

const TYPE_DELIM: Readonly<Record<string, readonly [number, number]>> = {
  '(': [0, 1],
  ')': [0, -1],
  '[': [1, 1],
  ']': [1, -1],
  '<': [2, 1],
};

function skipReturnType(src: ScanSrc, idx: number, isFn: boolean): number {
  let i = skipWs(src.text, idx);
  if (src.text[i] !== ':') return i;
  const depths = [0, 0, 0];
  for (i += 1; i < src.text.length; i += 1) {
    if (src.mask[i] !== 1) continue;
    const ch = src.text[i]!;
    const flat = depths[0] === 0 && depths[1] === 0 && depths[2] === 0;
    if (flat && !isFn && src.text.startsWith('=>', i)) return i;
    if (flat && ch === '{') {
      const end = findCodeBalancedEnd(src, i, '{', '}');
      if (end < 0) return -1;
      if (isFn && !/[{|&\[]/.test(src.text[skipWs(src.text, end + 1)] ?? '')) return i;
      i = end;
      continue;
    }
    if (flat && /[),;]/.test(ch)) return -1;
    const d = TYPE_DELIM[ch];
    if (d) depths[d[0]!] = Math.max(0, depths[d[0]!]! + d[1]!);
    else if (ch === '>' && src.text[i - 1] !== '=') depths[2] = Math.max(0, depths[2]! - 1);
  }
  return -1;
}

/** Skips the callback parameter list (`function (..)`, `(..) =>`, `x =>`); returns index of the body start or -1. */
function skipCallbackParams(src: ScanSrc, idx: number): number {
  let i = skipWs(src.text, idx);
  if (/^async\b/.test(src.text.slice(i, i + 6))) i = skipWs(src.text, i + 5);
  const isFn = /^function\b/.test(src.text.slice(i, i + 9));
  if (isFn) i = skipWs(src.text, i + 8);
  if (src.text[i] === '(') {
    const end = findCodeBalancedEnd(src, i, '(', ')');
    if (end < 0) return -1;
    i = end + 1;
  } else {
    const ident = /^[A-Za-z_$][\w$]*/.exec(src.text.slice(i));
    if (!ident || isFn) return -1;
    i += ident[0].length;
  }
  i = skipReturnType(src, i, isFn);
  if (i < 0) return -1;
  if (isFn) return src.text[i] === '{' ? i : -1;
  if (!src.text.startsWith('=>', i)) return -1;
  return skipWs(src.text, i + 2);
}

interface ParsedTestBlock {
  readonly name: string;
  readonly body: string;
  readonly maskedBody: string;
}

const maskBody = (src: ScanSrc, start: number, end: number): string =>
  [...src.text.slice(start, end)].map((c, k) => (src.mask[start + k] === 1 ? c : ' ')).join('');

/** Parses `it|test[.each(...)](name, callback)` starting right after the `it`/`test` identifier. */
function parseTestCall(src: ScanSrc, afterHead: number): ParsedTestBlock | null {
  const afterEach = skipEachSuffix(src, afterHead);
  if (afterEach < 0) return null;
  const callOpen = skipWs(src.text, afterEach);
  if (src.text[callOpen] !== '(') return null;
  const callEnd = findCodeBalancedEnd(src, callOpen, '(', ')');
  const nameStart = skipWs(src.text, callOpen + 1);
  if (callEnd < 0 || !/['"`]/.test(src.text[nameStart] ?? '')) return null;
  const nameEnd = skipQuoted(src.text, nameStart);
  if (nameEnd < 0) return null;
  const comma = skipWs(src.text, nameEnd);
  if (src.text[comma] !== ',') return null;
  const bodyStart = skipCallbackParams(src, comma + 1);
  if (bodyStart < 0 || bodyStart >= callEnd) return null;
  const name = src.text.slice(nameStart + 1, nameEnd - 1);
  if (src.text[bodyStart] !== '{') {
    return { name, body: src.text.slice(bodyStart, callEnd), maskedBody: maskBody(src, bodyStart, callEnd) };
  }
  const blockEnd = findCodeBalancedEnd(src, bodyStart, '{', '}');
  return blockEnd < 0
    ? null
    : { name, body: src.text.slice(bodyStart + 1, blockEnd), maskedBody: maskBody(src, bodyStart + 1, blockEnd) };
}

/**
 * Full-file scanner for empty or assertion-less JS/TS/Python test blocks (V2-R06 / RT-10).
 * Handles `.each` tables (call or tagged template, nested parens) and expression-bodied arrows.
 * Skips matches inside string/template literals or comments to eliminate false positives on test fixtures.
 */
export function findEmptyTestBodiesInSource(sourceText: string, filePath: string): EmptyTestBodyFinding[] {
  if (filePath.endsWith('.py')) return findPythonEmptyTestBodies(sourceText);
  const findings: EmptyTestBodyFinding[] = [];
  const src: ScanSrc = { text: sourceText, mask: buildCodeMask(sourceText) };
  const lineStarts = buildLineStarts(sourceText);
  for (const match of sourceText.matchAll(/\b(?:it|test)\b/g)) {
    const matchStart = match.index ?? 0;
    if (src.mask[matchStart] !== 1 || /[.\w$]/.test(sourceText[matchStart - 1] ?? '')) continue;
    const parsed = parseTestCall(src, matchStart + match[0].length);
    if (!parsed || SMOKE_ALLOW_RE.test(parsed.body)) continue;
    const stripped = parsed.maskedBody.replace(/[;\s]/g, '');
    if (stripped.length === 0 || !ASSERTION_OR_HELPER_RE.test(parsed.maskedBody)) {
      findings.push({ line: offsetToLine(lineStarts, matchStart), name: parsed.name || 'unnamed' });
    }
  }
  return findings;
}

export interface TestMonotonicityCheck {
  readonly ok: boolean;
  readonly reason?: string;
}

const FOCUSED_OR_SKIPPED_RE =
  /\b(?:it|test|describe)\s*\.\s*(?:only|skip|todo)\b|\b(?:fit|fdescribe|xit|xtest|xdescribe)\s*\(/;
const WEAK_MATCHER_RE = /\.\s*(?:toBeDefined|toBeTruthy)\s*\(\s*\)/g;

/**
 * Monotonic Strengthening check for bounded draft-test repair before RED_VERIFIED (V2-R05 / P-07).
 */
export function inspectTestMonotonicity(prevSource: string, nextSource: string, filePath: string): TestMonotonicityCheck {
  if (FOCUSED_OR_SKIPPED_RE.test(nextSource)) {
    return { ok: false, reason: 'Draft test repair introduced forbidden .only/.skip/.todo' };
  }
  const emptyNext = findEmptyTestBodiesInSource(nextSource, filePath);
  if (emptyNext.length > 0) {
    return { ok: false, reason: `Draft test repair left empty/assertion-less test "${emptyNext[0]!.name}"` };
  }
  const countMatches = (s: string, re: RegExp): number => [...s.matchAll(re)].length;
  const testRe = /\b(?:it|test)\s*\(|\bdef\s+test_\w+\s*\(/g;
  const assertRe = new RegExp(ASSERTION_OR_HELPER_RE.source, 'g');
  const prevTests = countMatches(prevSource, testRe);
  const nextTests = countMatches(nextSource, testRe);
  if (nextTests < prevTests) {
    return { ok: false, reason: `Draft test repair reduced test count (${prevTests} -> ${nextTests})` };
  }
  const prevAsserts = countMatches(prevSource, assertRe);
  const nextAsserts = countMatches(nextSource, assertRe);
  if (nextAsserts < prevAsserts) {
    return { ok: false, reason: `Draft test repair reduced assertion count (${prevAsserts} -> ${nextAsserts})` };
  }
  if (countMatches(nextSource, WEAK_MATCHER_RE) > countMatches(prevSource, WEAK_MATCHER_RE) && nextAsserts <= prevAsserts) {
    return { ok: false, reason: 'Draft test repair weakened assertion to toBeDefined()/toBeTruthy()' };
  }
  return { ok: true };
}
