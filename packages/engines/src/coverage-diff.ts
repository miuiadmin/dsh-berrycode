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
  /^\s*(?:$|\/\/|\/\*|\*|\*\/|#|import\b|export\s+type\b|export\s+(?:interface|type)\b|interface\b|type\s+[A-Za-z_$][\w$]*\s*(?:<[^>]*>)?\s*=|[{}()[\];,]+\s*$)/;

function safeReal(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function normPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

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
        if (existsSync(join(repoRoot, 'pnpm-lock.yaml'))) return ['pnpm', 'run', 'build'];
        if (existsSync(join(repoRoot, 'yarn.lock'))) return ['yarn', 'run', 'build'];
        return ['npm', 'run', 'build'];
      }
    } catch {
      // fall through to non-JS markers
    }
  }
  if (isRegularFile(join(repoRoot, 'go.mod'))) return ['go', 'build', './...'];
  if (isRegularFile(join(repoRoot, 'Cargo.toml'))) return ['cargo', 'check', '--tests'];
  return null;
}

export function isFreshLcovFile(lcovPath: string, oracleStartMs: number): boolean {
  try {
    const st = statSync(lcovPath);
    return st.isFile() && st.mtimeMs >= oracleStartMs - 1_000;
  } catch {
    return false;
  }
}

/** Extract per-file covered/executable line numbers from LCOV `DA:` records. */
export function parseLcovFileCoverage(lcovText: string, repoRoot: string): Record<string, FileCoverageEntry> {
  const absRoot = safeReal(repoRoot);
  const out: Record<string, { covered: Set<number>; executable: Set<number> }> = {};
  let current: string | null = null;

  for (const raw of lcovText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      const sf = line.slice(3).trim();
      const abs = safeReal(isAbsolute(sf) ? sf : resolve(absRoot, sf));
      const rel = isInsideRoot(abs, absRoot) ? normPath(relative(absRoot, abs)) : null;
      current = rel && !rel.startsWith('node_modules/') && !rel.startsWith('.git/') ? rel : null;
      if (current && !out[current]) {
        out[current] = { covered: new Set<number>(), executable: new Set<number>() };
      }
    } else if (line.startsWith('DA:') && current) {
      const [lineNumRaw, hitsRaw] = line.slice(3).split(',');
      const lineNum = Number(lineNumRaw);
      const hits = Number(hitsRaw ?? 0);
      if (Number.isSafeInteger(lineNum) && lineNum > 0) {
        out[current]!.executable.add(lineNum);
        if (hits > 0) out[current]!.covered.add(lineNum);
      }
    } else if (line === 'end_of_record') {
      current = null;
    }
  }

  const result: Record<string, FileCoverageEntry> = {};
  for (const [path, sets] of Object.entries(out)) {
    result[path] = {
      coveredLines: [...sets.covered].sort((a, b) => a - b),
      executableLines: [...sets.executable].sort((a, b) => a - b),
    };
  }
  return result;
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
  if (inline) {
    try {
      return Buffer.from(inline[1]!, 'base64').toString('utf8');
    } catch {
      return null;
    }
  }
  const urlMatch = /\/\/# sourceMappingURL=([^\s]+)/.exec(jsText);
  const mapPath = urlMatch ? resolve(dirname(jsFilePath), urlMatch[1]!) : `${jsFilePath}.map`;
  if (!existsSync(mapPath)) return null;
  try {
    return readFileSync(mapPath, 'utf8');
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
  if (sm && mapped && sm.sources[mapped.srcIdx]) {
    const origAbs = safeReal(sm.sources[mapped.srcIdx]!);
    if (isInsideRoot(origAbs, absRoot)) {
      const origRel = normPath(relative(absRoot, origAbs));
      if (origRel && !origRel.startsWith('node_modules/')) {
        const slot = touchSlot(acc, origRel);
        slot.executable.add(mapped.line);
        if (hit) slot.covered.add(mapped.line);
        return;
      }
    }
  }
  const slot = touchSlot(acc, rel);
  slot.executable.add(line);
  if (hit) slot.covered.add(line);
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

  const out: Record<string, FileCoverageEntry> = {};
  for (const [rel, sets] of acc) {
    out[rel] = {
      coveredLines: [...sets.covered].sort((a, b) => a - b),
      executableLines: [...sets.executable].sort((a, b) => a - b),
    };
  }
  return out;
}

export function collectOracleCoverageSummary(input: {
  readonly v8Dir: string | null;
  readonly lcovPath: string | undefined;
  readonly repoRoot: string;
  readonly oracleStartMs: number;
  readonly collectV8: (v8Dir: string, repoRoot: string) => { readonly coveredPaths: readonly string[]; readonly lineRate: number | null };
  readonly parseLcov: (text: string, repoRoot: string) => { readonly coveredPaths: readonly string[]; readonly lineRate: number | null };
}): {
  readonly coveredPaths: readonly string[];
  readonly lineRate: number | null;
  readonly fileCoverage?: Readonly<Record<string, FileCoverageEntry>>;
} {
  if (input.v8Dir) {
    return {
      ...input.collectV8(input.v8Dir, input.repoRoot),
      fileCoverage: collectV8FileCoverage(input.v8Dir, input.repoRoot),
    };
  }
  if (input.lcovPath && isFreshLcovFile(input.lcovPath, input.oracleStartMs)) {
    const txt = readFileSync(input.lcovPath, 'utf8');
    return {
      ...input.parseLcov(txt, input.repoRoot),
      fileCoverage: parseLcovFileCoverage(txt, input.repoRoot),
    };
  }
  return { coveredPaths: [], lineRate: null };
}

/** Count net added executable production lines from a unified diff for `< 10` line exemption (V2-R13 / P-10). */
export function countNetAddedExecutableLines(diffText: string, scopedProdPaths: ReadonlySet<string>): number {
  let currentPath: string | null = null;
  let addedExec = 0;
  let removedExec = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ ')) {
      const raw = line.slice(4).trim();
      const clean = raw === '/dev/null' ? '' : normPath(raw.replace(/^"+|"+$/g, '').replace(/^b\//, ''));
      currentPath = clean && scopedProdPaths.has(clean) ? clean : null;
      continue;
    }
    if (!currentPath || line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+') && !NON_EXEC_LINE_RE.test(line.slice(1))) addedExec += 1;
    else if (line.startsWith('-') && !NON_EXEC_LINE_RE.test(line.slice(1))) removedExec += 1;
  }
  return Math.max(0, addedExec - removedExec);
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

function checkFileCoverageFailures(
  prodFiles: readonly string[],
  newProdPaths: ReadonlySet<string>,
  unionByFile: CoverageAcc,
  coveredPathSet: ReadonlySet<string>,
  minDiffCoverage: number,
): string[] {
  const activeFamilies = new Set<string>();
  for (const f of coveredPathSet) activeFamilies.add(fileLangFamily(f));
  for (const f of unionByFile.keys()) activeFamilies.add(fileLangFamily(f));
  const failures: string[] = [];
  for (const file of prodFiles) {
    if (!activeFamilies.has(fileLangFamily(file))) continue;
    const slot = unionByFile.get(file);
    if (newProdPaths.has(file)) {
      if (!slot || slot.executable.size === 0) {
        if (!coveredPathSet.has(file)) {
          failures.push(`${file}: 0.0% < ${(minDiffCoverage * 100).toFixed(0)}% (new prod file unexecuted)`);
        }
        continue;
      }
      const rate = slot.covered.size / slot.executable.size;
      if (rate < minDiffCoverage) {
        failures.push(`${file}: ${(rate * 100).toFixed(1)}% < ${(minDiffCoverage * 100).toFixed(0)}%`);
      }
    } else if (!coveredPathSet.has(file) && (!slot || slot.covered.size === 0)) {
      failures.push(`${file}: 0 executed lines on modified prod file`);
    }
  }
  return failures;
}

/**
 * Evaluate aggregated Rung 4 coverage across all passing unit oracles (V2-R06 / V2-R13 / P-10).
 */
export function evaluateAggregatedUnitCoverage(input: AggregatedCoverageInput): AggregatedCoverageDecision {
  if (input.enforcement === 'off') {
    return { ok: true, enforcement: 'off', exempted: true, degradedReason: 'coverage_enforcement_off' };
  }
  if (input.wave === 0) {
    return { ok: true, enforcement: input.enforcement, exempted: true, degradedReason: 'wave0_contract_exempt' };
  }
  const prodFiles = input.changedProdPaths.filter((p) => !TEST_FILE_RE.test(p) && !DOC_OR_TYPE_FILE_RE.test(p));
  if (prodFiles.length === 0) {
    return { ok: true, enforcement: input.enforcement, exempted: true, degradedReason: 'no_prod_code_changed' };
  }
  if (input.diffText.trim().length > 0 && countNetAddedExecutableLines(input.diffText, new Set(prodFiles)) < 10) {
    return { ok: true, enforcement: input.enforcement, exempted: true, degradedReason: 'small_diff_under_10_exec_lines' };
  }
  const merged = mergeReceiptCoverage(input.receipts);
  if (!merged.anyCoverageSignal) {
    return { ok: true, enforcement: input.enforcement, exempted: true, degradedReason: 'coverage_engine_unavailable' };
  }
  const failures = checkFileCoverageFailures(
    prodFiles,
    input.newProdPaths,
    merged.unionByFile,
    merged.coveredPathSet,
    input.minDiffCoverage,
  );
  if (failures.length === 0) return { ok: true, enforcement: input.enforcement, exempted: false };
  const detail = `Rung 4 diff coverage failed: ${failures.join('; ')}`;
  if (input.enforcement === 'warn') {
    return { ok: true, enforcement: 'warn', exempted: false, degradedReason: 'warn_only', detail };
  }
  return { ok: false, enforcement: 'strict', exempted: false, detail };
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

function findBalancedBraceEnd(sourceText: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < sourceText.length; i += 1) {
    const ch = sourceText[i]!;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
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
      const q = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
    } else {
      mask[i] = 1;
      i += 1;
    }
  }
  return mask;
}

/**
 * Full-file scanner for empty or assertion-less JS/TS/Python test blocks (V2-R06 / RT-10).
 * Skips matches inside string/template literals or comments to eliminate false positives on test fixtures.
 */
export function findEmptyTestBodiesInSource(sourceText: string, filePath: string): EmptyTestBodyFinding[] {
  if (filePath.endsWith('.py')) return findPythonEmptyTestBodies(sourceText);
  const findings: EmptyTestBodyFinding[] = [];
  const codeMask = buildCodeMask(sourceText);
  const testHeadRe =
    /\b(?:it|test)(?:\.each\s*\([^)]*\))?\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*,\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{|\b(?:it|test)\s*\(\s*(['"`])((?:\\.|(?!\3).)*)\3\s*,\s*(?:async\s+)?function\s*\([^)]*\)\s*\{/g;
  const lineStarts = buildLineStarts(sourceText);
  for (const match of sourceText.matchAll(testHeadRe)) {
    const matchStart = match.index ?? 0;
    if (codeMask[matchStart] !== 1) continue;
    const endIdx = findBalancedBraceEnd(sourceText, matchStart + match[0].length - 1);
    if (endIdx < 0) continue;
    const body = sourceText.slice(matchStart + match[0].length, endIdx);
    if (SMOKE_ALLOW_RE.test(body)) continue;
    const stripped = body.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/[;\s]/g, '');
    if (stripped.length === 0 || !ASSERTION_OR_HELPER_RE.test(body)) {
      findings.push({ line: offsetToLine(lineStarts, matchStart), name: match[2] ?? match[4] ?? 'unnamed' });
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
