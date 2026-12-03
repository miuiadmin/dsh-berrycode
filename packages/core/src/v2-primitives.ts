/**
 * Pure V2 verification primitives shared by the DSH host and the engines selftest (Layer 0, no I/O).
 * P2 per-head read evidence (V2-R09) and the benign non-recursive `ls $HOME` allowance (V2-R04 workdir fix).
 */

export interface P2RoleFlag {
  readonly name: string;
  readonly requiresReadEvidence: boolean;
}

/**
 * Required reader count: `minReadAgents ?? minAgents`, capped by the number of declared roles that
 * require read evidence (roles with `requiresReadEvidence: false`, e.g. `preflight-synthesizer`, are skipped).
 */
export function requiredP2Readers(minAgents: number, minReadAgents?: number, roles?: readonly P2RoleFlag[]): number {
  const base = minReadAgents ?? minAgents;
  if (!roles || roles.length === 0) return base;
  return Math.min(base, roles.filter((r) => r.requiresReadEvidence).length);
}

export function evaluateP2ReadEvidence(input: {
  readonly minAgents: number;
  readonly minReadAgents?: number;
  readonly roles?: readonly P2RoleFlag[];
  readonly readOnlyToolCalls: number;
  readonly perAgentReadCounts?: readonly number[];
}): { readonly ok: boolean; readonly failure?: string } {
  const minReaders = requiredP2Readers(input.minAgents, input.minReadAgents, input.roles);
  const perAgent = input.perAgentReadCounts;
  const activeReaders = perAgent && perAgent.length > 0 ? perAgent.filter((c) => c >= 1).length : null;
  if (activeReaders !== null && activeReaders < minReaders) {
    return { ok: false, failure: `P2: only ${activeReaders}/${minReaders} auditors executed read-only tools` };
  }
  if (input.readOnlyToolCalls < minReaders) {
    return { ok: false, failure: `P2: readOnlyToolCalls=${input.readOnlyToolCalls} < ${minReaders}` };
  }
  return { ok: true };
}

/** Generic keywords that can never serve as a P4 `evidenceSymbol` (they match almost any window). */
export const EVIDENCE_SYMBOL_KEYWORDS: ReadonlySet<string> = new Set([
  'import', 'export', 'const', 'let', 'var', 'function', 'return', 'class', 'type', 'interface',
  'def', 'pass', 'true', 'false', 'null', 'undefined', 'async', 'await', 'from', 'else',
]);

/** Symbol-only part of the P4 check: present, >= 4 chars after whitespace collapse, not a generic keyword. */
export function normalizeEvidenceSymbol(
  rawSymbol: string | undefined,
  reqId: string,
): { readonly ok: true; readonly symbol: string } | { readonly ok: false; readonly failure: string } {
  if (rawSymbol === undefined || rawSymbol.trim() === '') {
    return { ok: false, failure: `P4: ${reqId} VERIFIED_100 requires a literal evidenceSymbol near its evidenceRef` };
  }
  const symbol = rawSymbol.replace(/\s+/g, ' ').trim();
  if (symbol.length < 4) return { ok: false, failure: `P4: ${reqId} evidenceSymbol "${symbol}" must be >= 4 non-whitespace chars` };
  if (EVIDENCE_SYMBOL_KEYWORDS.has(symbol.toLowerCase())) {
    return { ok: false, failure: `P4: ${reqId} evidenceSymbol "${symbol}" is a generic language keyword` };
  }
  return { ok: true, symbol };
}

/**
 * P4 literal `evidenceSymbol` check (V2-R09), pure core: the symbol must be present, at least 4 chars after
 * whitespace collapse, not a generic keyword, and appear within `[line - 3, line + 3]` of `fileText`.
 * Returns null when the symbol is accepted, else the failure message. File reading stays in the host.
 */
export function checkEvidenceSymbolInText(
  fileText: string,
  line: number,
  rawSymbol: string | undefined,
  reqId: string,
  location: string,
): string | null {
  const norm = normalizeEvidenceSymbol(rawSymbol, reqId);
  if (!norm.ok) return norm.failure;
  const symbol = norm.symbol;
  const lines = fileText.split(/\r?\n/);
  const windowText = lines.slice(Math.max(0, line - 4), Math.min(lines.length, line + 3)).join('\n').replace(/\s+/g, ' ');
  if (windowText.includes(symbol)) return null;
  return `P4: ${reqId} evidenceSymbol "${symbol}" not found near ${location}:${line} (±3 lines)`;
}

const RECURSIVE_OR_SCRIPT_RE =
  /\b(?:grep|rg|find|tar|zip|cp|rsync|scp|du|tree|python3?|node|bun|deno|perl|ruby|sqlite3)\b/i;

export function expandPathTokens(raw: string, homeDir: string, dshHome: string): string {
  const expanded = raw
    .replace(/\$\{DSH_HOME\}|\$DSH_HOME\b/g, dshHome)
    .replace(/\$\{HOME\}|\$HOME\b/g, homeDir);
  if (expanded === '~') return homeDir;
  if (expanded.startsWith('~/')) return `${homeDir.replace(/\/+$/, '')}/${expanded.slice(2)}`;
  return expanded;
}

/**
 * Allow benign non-recursive `ls $HOME` / `ls ~` without weakening recursive/script R1 protection (RT-03).
 */
export function isBenignNonRecursiveHomeList(scriptOrCmd: string): boolean {
  if (RECURSIVE_OR_SCRIPT_RE.test(scriptOrCmd)) return false;
  const trimmed = scriptOrCmd.trim();
  const lsMatch = /^(?:ls|echo|pwd)(?:\s+(?:-[aAlFh1]+))*\s+(?:~|\$HOME|\$\{HOME\})\/?\s*$/.test(trimmed);
  return lsMatch && !/\s-(?:[a-zA-Z]*[rR]|-recursive)\b/.test(trimmed);
}

/* ------------------------------------------------------------------------------------------------
 * V2-R7: behavioural-oracle argv shape rules (pure, lexical; NO AST, NO filesystem).
 * The host (`parseOracles` at `lock_plan` / `refine_sketch`) injects filesystem facts; the engines selftest
 * (leg 13) exercises the same rules with an in-memory resolver, so the release self-check covers lock_plan argv.
 * ---------------------------------------------------------------------------------------------- */

const GLOB_CHARS_RE = /[*?{]/;
/** Path-shaped argv token carrying shell syntax: it is not a file path, so path coverage cannot be checked lexically. */
const SHELL_SYNTAX_RE = /\$\(|`|[;|&<>]/;
/**
 * `--root <dir>` / `--rootdir=x` / `--dir d` / `--basetemp d` (R8, pytest): the runner resolves test paths — or its test base
 * directory, which drags rootdir inference along — against another tree than the locked one. Refused outright, value irrelevant.
 */
const REROOT_FLAG_RE = /^--(?:root|rootdir|dir|basetemp)(?:=|$)/i;
/**
 * `--config <file>` / `--config=<file>` / `-c <file>`: a runner config whose `root` / `include` can re-root the run and
 * which is not hash-locked unless it is itself in lockedTestPaths.
 */
const CONFIG_FLAG_RE = /^(?:--config(?:=|$)|-c$)/i;
/** Flags whose value is a name/regex pattern, not a path: `*` / `?` there are legitimate. */
const PATTERN_FLAGS: ReadonlySet<string> = new Set(['-p', '--pattern', '-t', '--testNamePattern', '-n', '--grep', '-k', '-run']);
/** Leading wrappers whose positional tokens are the real command (`env FOO=1 node …`, `nice -n 5 sh -c …`). */
const COMMAND_WRAPPER_RE = /^(?:env|nice|nohup|time|exec|sudo|command)$|^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_BASENAMES: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh']);
/** Inline-script flag clusters per interpreter family: the script text is in argv, so no path can be covered. */
const INLINE_SCRIPT_FLAGS: Readonly<Record<string, RegExp>> = {
  node: /^--?(?:e|p|eval|print)$/i,
  bun: /^--?(?:e|p|eval|print)$/i,
  deno: /^--?(?:e|eval)$/i,
  python: /^(?:-c|--command)$/i,
  perl: /^-[eE]$/,
  ruby: /^-e$/,
  php: /^-r$/,
};
const INTERP_FAMILY_RE = /^(node|bun|deno|python\d(?:\.\d+)?|perl|ruby|php)(?:\.exe)?$/i;

const basenameOf = (p: string): string => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1).toLowerCase();

/** Index of the real command token in argv (skipping `env`/`VAR=…`/`nice`/… wrappers), or -1 when none is left. */
function commandIndexOf(argv: readonly string[]): number {
  let i = 0;
  while (i < argv.length && COMMAND_WRAPPER_RE.test(argv[i]!)) {
    const wrapper = argv[i]!.toLowerCase();
    i += 1;
    // Wrappers take their own options before the command (`nice -n 5`, `sudo -u root`); `env` only VAR=… tokens.
    if (wrapper !== 'env') while (i < argv.length && argv[i]!.startsWith('-')) i += 1;
  }
  return i < argv.length ? i : -1;
}

const isShellCFlag = (tok: string | undefined): boolean => tok !== undefined && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok);

/** `sh -c …` / `bash -lc …` at the command position: the script text comes from argv. */
function shellFormReason(base: string, argv: readonly string[], cmdIdx: number): string | null {
  if (!SHELL_BASENAMES.has(base)) return null;
  return argv.slice(cmdIdx + 1).some(isShellCFlag) ? `${base} -c takes its script from argv, so no test path can be covered` : null;
}

/** `node -e` / `python -c` / `perl -e` … at the command position: the script text comes from argv. */
function inlineScriptReason(base: string, argv: readonly string[], cmdIdx: number): string | null {
  const inlineRe = INLINE_SCRIPT_FLAGS[base.replace(INTERP_FAMILY_RE, '$1').toLowerCase()];
  if (!inlineRe || !argv.slice(cmdIdx + 1).some((t) => inlineRe.test(t))) return null;
  return `${base} inline-script flag takes code from argv, so no test path can be covered`;
}

/** A shell `-c` anywhere else in argv (`npx sh -c …`, `vitest run x && sh -c …`): the tail is opaque. */
function nestedShellReason(argv: readonly string[], cmdIdx: number): string | null {
  for (let i = cmdIdx + 1; i + 1 < argv.length; i += 1) {
    if (SHELL_BASENAMES.has(basenameOf(argv[i]!)) && isShellCFlag(argv[i + 1])) {
      return `shell interpreter "${argv[i]}" with -c inside argv makes the tail opaque`;
    }
  }
  return null;
}

/** Human-readable reason when argv is an inline interpreter/shell form (behavioural oracles only), else null. */
export function describeInlineInterpreterArgv(argv: readonly string[]): string | null {
  const cmdIdx = commandIndexOf(argv);
  if (cmdIdx < 0) return null;
  const base = basenameOf(argv[cmdIdx]!);
  if (base === 'xargs') return 'xargs builds its arguments dynamically, so path coverage cannot be checked';
  return shellFormReason(base, argv, cmdIdx) ?? inlineScriptReason(base, argv, cmdIdx) ?? nestedShellReason(argv, cmdIdx);
}

/** `-p` / `-k` / `-t` … values are name patterns, not paths: `*` and `?` there are legitimate. */
export const isArgvPatternValue = (argv: readonly string[], idx: number): boolean => idx > 0 && PATTERN_FLAGS.has(argv[idx - 1] ?? '');

/** Path part of an argv token and the split point of its `::name` / `:line[:col]` suffix (-1 when none). */
export function splitArgvToken(tok: string): { readonly cand: string; readonly sep: number } {
  const dcol = tok.indexOf('::');
  const sep = dcol >= 0 ? dcol : tok.search(/:\d+(?::\d+)?$/);
  return { cand: sep >= 0 ? tok.slice(0, sep) : tok, sep };
}

const TEST_FILE_SUFFIX_RE = /\.(?:[cm]?[jt]sx?|py|go|rs)$/i;

/** Filesystem facts the pure argv rules need; the host resolves them against the oracle `cwd`, the selftest with a map. */
export interface ArgvPathFacts {
  /** Canonical in-repo rel path of a path token (suffix-stripped), or null when it is not an existing in-repo file. */
  readonly resolveFile: (cand: string) => string | null;
  /**
   * Canonical in-repo rel path (no trailing slash) of a directory token resolved against the oracle cwd; null when it is
   * not an existing in-repo directory or is the repository root. `cwd` is the oracle `cwd` (undefined / '.' = repository root).
   */
  readonly resolveDirectory: (cand: string) => string | null;
  readonly cwd?: string | undefined;
}

/** `[value, consumedIndex]` of a `--config` / `--config=` / `-c` token; consumedIndex is -1 for an inline value. */
function configFlagValue(argv: readonly string[], i: number): [string, number] | null {
  const tok = argv[i]!;
  if (!CONFIG_FLAG_RE.test(tok)) return null;
  const eq = tok.indexOf('=');
  return eq >= 0 ? [tok.slice(eq + 1), -1] : [argv[i + 1] ?? '', i + 1];
}

/** V2-R7: config flags must name a locked closure file (their `root` / `include` can re-root the run and they drift unhashed). */
function configFlagGap(argv: readonly string[], lockedSet: ReadonlySet<string>, facts: ArgvPathFacts, consumed: Set<number>): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const cfg = configFlagValue(argv, i);
    if (!cfg) continue;
    if (cfg[1] >= 0) consumed.add(cfg[1]);
    const canonical = facts.resolveFile(cfg[0]);
    if (canonical && lockedSet.has(canonical)) continue;
    return (
      `argv config flag "${argv[i]}" names "${cfg[0]}" outside lockedTestPaths: a config can re-root (root / include) and drift unhashed, ` +
      'so it is refused for behavioral oracles'
    );
  }
  return null;
}

interface PathTokenScan {
  readonly named: string[];
  readonly uncovered: string[];
  readonly dirs: string[];
}

/**
 * `[kind, key]`: what one path-shaped argv token contributes to coverage direction
 * (key = canonical file / directory, or the token).
 */
type TokenClass = readonly [kind: 'named' | 'uncovered' | 'directory' | 'ignore', key: string];
const IGNORED_TOKEN: TokenClass = ['ignore', ''];

/** A token that is neither a file nor test-suffixed: an existing directory (cwd-relative) counts when a locked file lies under it. */
function classifyDirToken(cand: string, tok: string, locked: readonly string[], facts: ArgvPathFacts): TokenClass {
  // `.` / `./...` are handled by the cwd rule; a non-directory is a subcommand / option value / non-existent path.
  if (TEST_FILE_SUFFIX_RE.test(cand) || /^[./]*$/.test(cand)) return IGNORED_TOKEN;
  const dir = facts.resolveDirectory(cand);
  if (dir === null) return IGNORED_TOKEN;
  return locked.some((l) => l.startsWith(`${dir}/`)) ? ['named', `${dir}/`] : ['directory', tok];
}

/** Classify one path-shaped argv token against the locked set (R6 "named file must be locked" + R7 coverage direction). */
function classifyToken(cand: string, tok: string, locked: readonly string[], lockedSet: ReadonlySet<string>, facts: ArgvPathFacts): TokenClass {
  const canonical = facts.resolveFile(cand);
  if (canonical && lockedSet.has(canonical)) return ['named', canonical];
  // A test-suffixed token that does not exist in-repo can never be covered (R6 rule).
  if (canonical !== null || TEST_FILE_SUFFIX_RE.test(cand)) return ['uncovered', tok];
  return classifyDirToken(cand, tok, locked, facts);
}

/** V2-R7 coverage direction: which path tokens are locked / uncovered / directories; config values and `-p`/`-t` patterns are skipped. */
function scanPathTokens(
  argv: readonly string[],
  locked: readonly string[],
  facts: ArgvPathFacts,
  skip: ReadonlySet<number>,
  cwdDir: string | null,
): PathTokenScan {
  const lockedSet = new Set(locked);
  const scan: PathTokenScan = { named: [], uncovered: [], dirs: [] };
  const cmdIdx = commandIndexOf(argv);
  for (let idx = cmdIdx >= 0 ? cmdIdx + 1 : 1; idx < argv.length; idx += 1) {
    const tok = argv[idx]!;
    if (!tok || tok.startsWith('-') || skip.has(idx) || (isArgvPatternValue(argv, idx) && tok.includes('*'))) continue;
    const [kind, key] = classifyToken(splitArgvToken(tok).cand, tok, locked, lockedSet, facts);
    if (kind === 'named') scan.named.push(key);
    else if (kind === 'uncovered' && scan.uncovered.length === 0) scan.uncovered.push(key);
    else if (kind === 'directory') scan.dirs.push(key);
  }
  // Pathless package runners (`cargo test --quiet` in the package directory): a non-root cwd holding every locked file is
  // the cwd-equivalent of a directory token naming them; the repository root names nothing specific and never counts.
  if (cwdDir !== null && scan.named.length + scan.uncovered.length + scan.dirs.length === 0 && locked.every((l) => l.startsWith(`${cwdDir}/`))) {
    scan.named.push(`${cwdDir}/`);
  }
  return scan;
}

/** Human-readable reason when an argv names no locked test file, or null when it does. */
function coverageGap(scan: PathTokenScan, locked: readonly string[]): string | null {
  // Every existing file the oracle names must be a locked test path (R6 rule, kept in front of the coverage message).
  if (scan.uncovered.length > 0) return `argv test path "${scan.uncovered[0]}" is not covered by lockedTestPaths`;
  if (scan.named.length > 0) return null;
  const example = locked[0] ?? '<locked test file>';
  const hint = `name at least one locked test file explicitly (e.g. "vitest run ${example}"); name-pattern flags (-t / -k / -p) alone do not count`;
  return scan.dirs.length > 0
    ? `argv directory token "${scan.dirs.join('", "')}" contains no locked test file and none is named; ${hint}`
    : `argv does not name any locked test file explicitly; ${hint}`;
}

/**
 * V2-R7: the behavioural-oracle argv gap, or null when the argv is acceptable. Refuses (in order) inline interpreter /
 * shell forms, re-rooting flags, glob / shell tokens, config flags outside lockedTestPaths, and — the R6 residual — an argv
 * that never names a locked test file (no path token outside a non-root cwd holding every locked file, a directory holding
 * no locked file, or name-pattern flags alone).
 */
export function describeBehaviouralArgvGap(
  argv: readonly string[],
  locked: readonly string[],
  facts: ArgvPathFacts,
): string | null {
  const inline = describeInlineInterpreterArgv(argv);
  if (inline) return `argv interpreter/shell form is refused for behavioral oracles: ${inline}`;
  const reroot = argv.find((tok) => REROOT_FLAG_RE.test(tok));
  if (reroot) return `argv flag "${reroot}" re-roots the test run outside lockedTestPaths and is refused`;
  const opaque = argv.find(
    (tok, idx) => !isArgvPatternValue(argv, idx) && tok && !tok.startsWith('-') && (GLOB_CHARS_RE.test(tok) || SHELL_SYNTAX_RE.test(tok)),
  );
  if (opaque) return `argv token "${opaque}" contains glob wildcards or shell syntax and is refused`;
  const consumed = new Set<number>();
  const config = configFlagGap(argv, new Set(locked), facts, consumed);
  if (config) return config;
  const cwd = (facts.cwd ?? '').replace(/^\.\/?/, '').replace(/\/+$/, '');
  return coverageGap(scanPathTokens(argv, locked, facts, consumed, cwd === '' ? null : cwd), locked);
}

/* ------------------------------------------------------------------------------------------------
 * V2-R6 / V2-R7: hollow-test lexical probes (NOT an AST parser). Shared by the host lock-plan guard and the
 * engines selftest (leg 15). Literals and comments are masked (same length, so offsets index the source too).
 * ---------------------------------------------------------------------------------------------- */

const DEAD_CODE_TEST_RE = /\b(?:it|test)(?![\w$])(?:\??\.each\s*\(|\s*\()/g;
const ASSERTION_RE =
  /\b(?:expect|assert(?:\s*\(|\.\w+\s*\()|should|verify[A-Z]\w*|check[A-Z]\w*|t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\()/;
const LITERAL_TOKEN_RE = /^(?:false|0n?|!0n?|!true|!1)$/;

/** Blanks string/template/comment spans so lexical probes never fire inside literals. Length-preserving. */
function maskLiterals(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    const next = src[i + 1];
    let end = -1;
    if (ch === '/' && next === '/') end = src.indexOf('\n', i + 2);
    else if (ch === '/' && next === '*') end = src.indexOf('*/', i + 2) < 0 ? -2 : src.indexOf('*/', i + 2) + 2;
    else if (ch === '"' || ch === "'" || ch === '`') {
      for (let j = i + 1; j < src.length; j += 1) {
        if (src[j] === '\\') j += 1;
        else if (src[j] === ch) {
          end = j + 1;
          break;
        }
      }
      if (end === -1) end = -2;
    }
    if (end === -1) {
      out += ch;
      continue;
    }
    if (end === -2) return out;
    out += src.slice(i, end).replace(/[^\n]/g, ' ');
    i = end - 1;
  }
  return out;
}

/** Matching-index of the brace at `open`, or -1. */
function matchBrace(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '{') depth += 1;
    else if (ch === '}' && (depth -= 1) === 0) return i;
  }
  return -1;
}

/** Matching-index of the parenthesis at `open`, or -1. */
function matchParen(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && (depth -= 1) === 0) return i;
  }
  return -1;
}

/** One operand of a literal comparison: its source span (mask preserves length) and its class (`string` / `number` / `word`). */
interface LiteralOperand {
  readonly value: string;
  readonly kind: 'string' | 'number' | 'word';
}

const STRING_LITERAL_RE = /^(["'`])(?:\\.|(?!\1)[^\\])*\1$/s;
const NUMBER_LITERAL_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?n?$/i;

function literalOperand(src: string): LiteralOperand | null {
  const t = src.trim();
  if (STRING_LITERAL_RE.test(t)) return { value: t.slice(1, -1).replace(/\\(.)/g, '$1'), kind: 'string' };
  if (NUMBER_LITERAL_RE.test(t)) return { value: String(Number(t.replace(/n$/, ''))), kind: 'number' };
  if (/^(?:true|false|null|undefined)$/.test(t)) return { value: t, kind: 'word' };
  return null;
}

/** Both operands of a literal comparison; anything containing operators or parentheses is not a literal (⇒ 'other'). */
const LITERAL_COMPARE_RE = /^([^()=!<>*+\-\/%&|^]*?)\s*(===|==|!==|!=)\s*([^()=!<>*+\-\/%&|^]*)$/;

/**
 * Lexical verdict on a masked condition (with the source text at `off`): 'false' / 'true' when it is a literal or a literal
 * comparison that always evaluates that way (`false`, `0`, `!0`, `1 === 2`, `'a' === 'b'`, `1 !== 1`), else 'other'.
 */
function constantCondition(maskedCond: string, source: string, off: number): 'false' | 'true' | 'other' {
  const t = maskedCond.trim();
  // Bare literals are read from the masked text (a literal cannot appear inside a masked string); a literal comparison
  // is split on the real source, because masking blanks the very literals being compared.
  if (LITERAL_TOKEN_RE.test(t)) return 'false';
  if (/^(?:true|1n?|!false)$/.test(t)) return 'true';
  const src = source.slice(off, off + maskedCond.length).trim();
  const m = LITERAL_COMPARE_RE.exec(src);
  if (!m) return 'other';
  const lhs = literalOperand(m[1]!);
  const rhs = literalOperand(m[3]!);
  if (!lhs || !rhs || lhs.kind !== rhs.kind) return 'other';
  const equal = lhs.value === rhs.value;
  return m[2] === '===' || m[2] === '==' ? (equal ? 'true' : 'false') : equal ? 'false' : 'true';
}

/** `[start, end)` ranges of lexically dead code: constant-false `if` / `while` guards and `while (true) { break; … }`. */
function deadRanges(masked: string, source: string): { readonly start: number; readonly end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  for (const m of masked.matchAll(/\b(if|while)\s*\(/g)) {
    const open = m.index! + m[0].length - 1;
    const close = matchParen(masked, open);
    if (close < 0) continue;
    const verdict = constantCondition(masked.slice(open + 1, close), source, open + 1);
    if (verdict === 'other') continue;
    const blockForm = /^\s*\{/.test(masked.slice(close + 1, close + 200));
    if (blockForm) {
      const brace = close + 1 + /^\s*/.exec(masked.slice(close + 1))![0].length;
      const end = matchBrace(masked, brace);
      if (end < 0) continue;
      // `while (true) {` is only dead when `break;` is its first statement; `if (true) {…}` is never dead.
      if (verdict === 'true' && !(m[1] === 'while' && /^\s*break\s*;/.test(masked.slice(brace + 1, end)))) continue;
      ranges.push({ start: m.index!, end: end + 1 });
    } else if (verdict === 'false') {
      const semi = masked.indexOf(';', close + 1);
      const nl = masked.indexOf('\n', close + 1);
      const stop = semi >= 0 ? semi + 1 : nl >= 0 ? nl : close + 1;
      ranges.push({ start: m.index!, end: stop });
    }
  }
  return ranges;
}

/** Removes lexically dead guards (blocks and single statements) from a masked test body (`source` = the same span of the real text). */
function stripDeadCode(maskedBody: string, source: string): string {
  const ranges = deadRanges(maskedBody, source).sort((a, b) => b.start - a.start);
  let out = maskedBody;
  for (const r of ranges) out = `${out.slice(0, r.start)}${' '.repeat(r.end - r.start)}${out.slice(r.end)}`;
  return out;
}

type ConditionalRegion = { readonly open: number; readonly close: number; readonly verdict: 'false' | 'other' };

/** The `if (…)` whose `)` ends right before `brace`, as `[parenOpen, parenClose)`, or null when the block belongs to something else. */
function ifHeaderBefore(masked: string, brace: number): number {
  const win = Math.max(0, brace - 1000);
  const before = masked.slice(win, brace).replace(/\s+$/, '');
  if (!before.endsWith(')')) return -1;
  let depth = 0;
  for (let j = before.length - 1; j >= 0; j -= 1) {
    if (before[j] === ')') depth += 1;
    else if (before[j] === '(' && (depth -= 1) === 0) return /\bif\s*$/.test(before.slice(0, j)) ? win + j : -1;
  }
  return -1;
}

/** `{…}` blocks entered through `if (<non-constant>)` / `else`. */
function ifBlockRegions(masked: string, source: string): ConditionalRegion[] {
  const out: ConditionalRegion[] = [];
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] !== '{') continue;
    const close = matchBrace(masked, i);
    if (close < 0) continue;
    const win = Math.max(0, i - 1000);
    const before = masked.slice(win, i).replace(/\s+$/, '');
    if (before === '' || /[{};>]$/.test(before)) continue;
    if (/\belse$/.test(before)) {
      out.push({ open: i, close, verdict: 'other' });
      continue;
    }
    const parenOpen = ifHeaderBefore(masked, i);
    if (parenOpen < 0) continue;
    const condEnd = win + before.length - 1; // the `)` of `if (…)`: the condition is the half-open span between the parentheses
    const verdict = constantCondition(masked.slice(parenOpen + 1, condEnd), source, parenOpen + 1);
    if (verdict !== 'true') out.push({ open: i, close, verdict });
  }
  return out;
}

/** End of a braceless controlled statement: the next `;` or end of line, whichever comes first. */
function bracelessEnd(masked: string, at: number): number {
  const semi = masked.indexOf(';', at);
  const nl = masked.indexOf('\n', at);
  return semi >= 0 ? (nl >= 0 ? Math.min(semi, nl) : semi) : nl >= 0 ? nl : at;
}

/** Braceless forms: `if (x) it(…)` / `else it(…)` control the single statement up to the next `;` or end of line. */
function bracelessRegions(masked: string, source: string): ConditionalRegion[] {
  const out: ConditionalRegion[] = [];
  for (const m of masked.matchAll(/\b(if|else)\b/g)) {
    let at = m.index! + m[0].length;
    while (at < masked.length && /\s/.test(masked[at]!)) at += 1;
    let verdict: 'false' | 'other' = 'other';
    if (m[1] === 'if') {
      if (masked[at] !== '(') continue;
      const close = matchParen(masked, at);
      if (close < 0 || /^\s*\{/.test(masked.slice(close + 1, close + 200))) continue;
      const v = constantCondition(masked.slice(at + 1, close), source, at + 1);
      if (v === 'true') continue;
      verdict = v;
      at = close + 1;
    } else if (masked[at] === '{' || /^if\b/.test(masked.slice(at, at + 3))) continue;
    const end = bracelessEnd(masked, at);
    if (end > at) out.push({ open: at, close: end, verdict });
  }
  return out;
}

/** Regions entered through a non-constant `if (…)` / `else` or a constant-false `if (…)` — `{…}` blocks and braceless single statements. */
function conditionalBlocks(masked: string, source: string): ConditionalRegion[] {
  return [...ifBlockRegions(masked, source), ...bracelessRegions(masked, source)];
}

export interface HollowTestFinding {
  readonly line: number;
  readonly name: string;
  readonly reason: string;
}

/**
 * V2-R6 / V2-R7 lexical probe (NOT an AST parser) over JS/TS test sources. Flags `it(…)` / `test(…)` cases that:
 * - only assert inside lexically dead guards (`if (false) {…}`, `if (0) …;`, `if (1 === 2) {…}`, `if ('a' === 'b') {…}`,
 *   `while (true) { break; … }`);
 * - are registered inside a constant-false `if` block (never registered) or inside an `if (<non-literal>)` / `else` block (conditional registration);
 * - use `.each(` with an empty literal table, or `.each(…)` followed by `.skip` / `.todo`.
 * A body with no assertion at all is already EMPTY_TEST_BODY (diff guard).
 */
/** One `it(…)` / `test(…)` registration: the call paren of the body callback and, for `.each`, a hollow finding instead. */
interface TestCall {
  readonly callParen: number;
  readonly hollow: { readonly name: string; readonly reason: string } | null;
}

/** Resolves an `.each(…)(` chain: empty literal table or `.skip` / `.todo` right after the table is hollow. */
function resolveEachCall(masked: string, sourceText: string, tableParen: number): TestCall {
  const tableClose = matchParen(masked, tableParen);
  if (tableClose < 0) return { callParen: -1, hollow: null };
  const table = masked.slice(tableParen + 1, tableClose);
  const after = /^\s*\??\.(skip|todo)\b/.exec(masked.slice(tableClose + 1));
  const reason = after
    ? `is registered through .each(…).${after[1]} and never runs`
    : /^(?:\[\s*\]|\{\s*\}|)$/.test(table)
      ? 'iterates an empty .each(…) table and never runs its body'
      : null;
  if (reason) {
    const name = /(['"])(.*?)\1/.exec(sourceText.slice(tableClose + 1, tableClose + 400))?.[2] ?? 'unnamed';
    return { callParen: -1, hollow: { name, reason } };
  }
  return { callParen: masked.indexOf('(', tableClose + 1), hollow: null };
}

/** True when the call closes before any `{` (expression-bodied arrow): there is no block body to inspect. */
function isExpressionBodied(masked: string, callParen: number, open: number): boolean {
  let depth = 0;
  for (let i = callParen; i < open; i += 1) {
    if (masked[i] === '(') depth += 1;
    else if (masked[i] === ')' && (depth -= 1) === 0) return true;
  }
  return false;
}

/**
 * V2-R6 / V2-R7 lexical probe (NOT an AST parser) over JS/TS test sources. Flags `it(…)` / `test(…)` cases that:
 * - only assert inside lexically dead guards (`if (false) {…}`, `if (0) …;`, `if (1 === 2) {…}`, `if ('a' === 'b') {…}`,
 *   `while (true) { break; … }`);
 * - are registered inside a constant-false `if` block (never registered) or inside an `if (<non-literal>)` / `else` block (conditional registration);
 * - use `.each(` with an empty literal table, or `.each(…)` followed by `.skip` / `.todo`.
 * A body with no assertion at all is already EMPTY_TEST_BODY (diff guard).
 */
export function findDeadCodeOnlyTests(sourceText: string, filePath: string): readonly HollowTestFinding[] {
  if (!/\.[cm]?[jt]sx?$/.test(filePath)) return [];
  const masked = maskLiterals(sourceText);
  const lineStarts = [0];
  for (let i = 0; i < sourceText.length; i += 1) if (sourceText[i] === '\n') lineStarts.push(i + 1);
  const toLine = (off: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const conditions = conditionalBlocks(masked, sourceText);
  const out: HollowTestFinding[] = [];
  for (const m of masked.matchAll(DEAD_CODE_TEST_RE)) {
    const start = m.index ?? 0;
    if (start > 0 && /[\w$.]/.test(masked[start - 1]!)) continue;
    let call: TestCall = { callParen: masked.indexOf('(', start + m[0].length - 1), hollow: null };
    if (m[0].includes('.each')) call = resolveEachCall(masked, sourceText, call.callParen);
    if (call.hollow) {
      out.push({ line: toLine(start), ...call.hollow });
      continue;
    }
    const callParen = call.callParen;
    const open = masked.indexOf('{', callParen);
    if (callParen < 0 || open < 0) continue;
    const name = /(['"])(.*?)\1/.exec(sourceText.slice(callParen + 1, open))?.[2] ?? 'unnamed';
    const line = toLine(start);
    const enclosing = conditions.find((c) => c.open < start && start < c.close);
    if (enclosing) {
      out.push({ line, name, reason: registrationReason(enclosing.verdict) });
      continue;
    }
    if (isExpressionBodied(masked, callParen, open)) continue;
    const close = matchBrace(masked, open);
    if (close < 0) continue;
    const body = masked.slice(open + 1, close);
    if (ASSERTION_RE.test(body) && !ASSERTION_RE.test(stripDeadCode(body, sourceText.slice(open + 1, close)))) {
      out.push({ line, name, reason: 'only asserts inside dead code' });
    }
  }
  return out;
}

function registrationReason(verdict: 'false' | 'other'): string {
  return verdict === 'false'
    ? 'is registered inside a constant-false `if` block and never runs'
    : 'is registered conditionally inside an `if (…)` block whose condition is not a literal';
}
