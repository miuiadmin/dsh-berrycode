/**
 * V2 round-3 guard tests (plan-alignment fixes): claim_unit prewarm final-fit, byte-budget single source,
 * host message source guard, C5 positive-only reset, CONTROL_PLANE_TAMPERED escape hatch, model pair
 * validation, and berry_plan(start) hook parity with /berry & /ultracode.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  C5_POSITIVE_FSM_EVENTS,
  CLAIM_UNIT_PREWARM_MAX_BYTES,
  RECALL_PREWARM_MAX_BYTES,
  createC5TrackState,
  resolveModelTarget,
  routeModelForTask,
  type ModelRouteDecision,
  type PrewarmContextPack,
  type PreDispatchSnapshot,
  type RunEventType,
} from '@berrycode/core';
import { SqliteStateStore } from '@berrycode/engines';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLAIM_UNIT_CO_CHANGE_PREFIX,
  attachPreStepGateBridge,
  executeBerryCommand,
  formatClaimUnitPrewarm,
  recordRunWipBaseline,
  type DshAgent,
  type DshContext,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshUserMessage,
} from '../src/index.js';
import { type FirewallBridgeDeps, wrapToolExecution } from '../src/bridges/firewall-post-exec.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions, type ToolHostHooks } from '../src/tools.js';
import { resetC5IfPositiveTransition } from '../src/v2-tool-gates.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const HOST_SRC = path.join(REPO_ROOT, 'packages', 'dsh-host', 'src');
const utf8 = (s: string): number => Buffer.byteLength(s, 'utf8');

const temps: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (temps.length > 0) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function gitIn(repo: string, env: Record<string, string> = {}): (args: string[]) => string {
  return (args: string[]) =>
    execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).toString().trim();
}

function initRepo(prefix: string): { repo: string; dshHome: string } {
  const dir = mkTempDir(prefix);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = gitIn(repo);
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'T']);
  git(['config', 'user.email', 't@x.local']);
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return { repo, dshHome: mkTempDir(`${prefix}-home-`) };
}

const pack = (over: Partial<PrewarmContextPack>): PrewarmContextPack => ({
  reuseCatalog: '',
  neighborExports: '',
  coChangeHints: [],
  relevantNotes: [],
  curiaActivePointers: [],
  totalBytes: 0,
  ...over,
});

describe('V2-R02 claim_unit prewarm fits the FINAL joined string', () => {
  it('keeps the exact legacy join when everything fits (prefix and separators included)', () => {
    const p = pack({ reuseCatalog: 'L1: shared a', neighborExports: 'Exports:\nexport const a', coChangeHints: ['a.ts', 'b.ts'] });
    const out = formatClaimUnitPrewarm(p, CLAIM_UNIT_PREWARM_MAX_BYTES);
    expect(out).toBe(`L1: shared a\nExports:\nexport const a\n${CLAIM_UNIT_CO_CHANGE_PREFIX}a.ts, b.ts`);
    expect(utf8(out!)).toBeLessThanOrEqual(CLAIM_UNIT_PREWARM_MAX_BYTES);
  });

  it('returns null for an empty pack and for a zero budget', () => {
    expect(formatClaimUnitPrewarm(pack({}))).toBeNull();
    expect(formatClaimUnitPrewarm(pack({ reuseCatalog: 'x' }), 0)).toBeNull();
    expect(formatClaimUnitPrewarm(pack({ reuseCatalog: '   ' }))).toBeNull();
  });

  it('is ≤ 1536 UTF-8 bytes for an oversized pack regardless of the pack JSON measure (multibyte included)', () => {
    const p = pack({
      reuseCatalog: '包'.repeat(600),
      neighborExports: 'export const é = 1;\n'.repeat(60),
      coChangeHints: Array.from({ length: 6 }, (_, i) => `路径/文件-${i}.ts`),
    });
    const out = formatClaimUnitPrewarm(p);
    expect(out).not.toBeNull();
    expect(utf8(out!)).toBeLessThanOrEqual(CLAIM_UNIT_PREWARM_MAX_BYTES);
    expect(utf8(out!)).toBeGreaterThanOrEqual(CLAIM_UNIT_PREWARM_MAX_BYTES - 3);
    expect(out!.startsWith('包'.repeat(200))).toBe(true);
    expect(out).not.toContain(CLAIM_UNIT_CO_CHANGE_PREFIX);
    expect(out).not.toContain('\uFFFD');
  });

  it('drops co-change hints tail-first, then the exports section, and only then truncates the L1 catalog', () => {
    const hints = Array.from({ length: 6 }, () => 'h'.repeat(20));
    const p = pack({ reuseCatalog: 'R'.repeat(100), neighborExports: 'E'.repeat(100), coChangeHints: hints });
    const expected = (n: number): string =>
      ['R'.repeat(100), 'E'.repeat(100), n > 0 ? `${CLAIM_UNIT_CO_CHANGE_PREFIX}${hints.slice(0, n).join(', ')}` : ''].filter(Boolean).join('\n');
    const fourHints = formatClaimUnitPrewarm(p, 313)!;
    expect(fourHints).toBe(expected(4));
    expect(utf8(fourHints)).toBeLessThanOrEqual(313);
    expect(utf8(formatClaimUnitPrewarm(p, 250)!)).toBe(233);
    expect(formatClaimUnitPrewarm(p, 250)).toBe(expected(1));
    expect(formatClaimUnitPrewarm(p, 212)).toBe(expected(0));
    expect(formatClaimUnitPrewarm(p, 150)).toBe('R'.repeat(100));
    expect(formatClaimUnitPrewarm(p, 60)).toBe('R'.repeat(60));
    expect(utf8(formatClaimUnitPrewarm(pack({ reuseCatalog: '包'.repeat(100) }), 10)!)).toBe(9);
  });

  it('never splits a multibyte character at the budget boundary', () => {
    const out = formatClaimUnitPrewarm(pack({ reuseCatalog: 'é'.repeat(1000) }), 1535)!;
    expect(utf8(out)).toBeLessThanOrEqual(1535);
    expect(out).toMatch(/^é+$/);
    expect(Buffer.from(out, 'utf8').toString('utf8')).toBe(out);
  });

  it('end-to-end through the real engine: claim_unit text is ≤ 1536 B and keeps the co-change section when hints exist', async () => {
    const { repo } = initRepo('berry-r3-prewarm-');
    const git = gitIn(repo);
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(path.join(repo, 'a.ts'), `export const a = ${i + 2};\n`);
      fs.writeFileSync(path.join(repo, `sibling-${i}.ts`), `export const s${i} = '${'x'.repeat(400)}';\n`);
      git(['add', '-A']);
      git(['commit', '-m', `c${i}`]);
    }
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set(repo, store);
    const { ContextPrewarmerEngine } = await import('@berrycode/engines');
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
    for (const target of [['a.ts'], ['sibling-0.ts', 'sibling-1.ts'], []]) {
      const built = await engine.buildSubagentPack({
        repoRoot: repo,
        runId: 'run-r3',
        unitId: 'U-1',
        targetPaths: target,
        maxBytes: CLAIM_UNIT_PREWARM_MAX_BYTES,
      });
      const out = formatClaimUnitPrewarm(built);
      if (out !== null) expect(utf8(out)).toBeLessThanOrEqual(CLAIM_UNIT_PREWARM_MAX_BYTES);
      if (target.length > 0) expect(out).toContain(CLAIM_UNIT_CO_CHANGE_PREFIX);
    }
    store.close();
  });
});

describe('V2-R11 byte budgets have one source', () => {
  it('core exports the shared caps and the legacy names are aliases of them', async () => {
    const core = await import('@berrycode/core');
    const engines = await import('@berrycode/engines');
    const gates = await import('../src/v2-tool-gates.js');
    const subagent = await import('../src/bridges/goal-subagent.js');
    expect(RECALL_PREWARM_MAX_BYTES).toBe(1536);
    expect(CLAIM_UNIT_PREWARM_MAX_BYTES).toBe(RECALL_PREWARM_MAX_BYTES);
    expect(core.RECOVERY_BRIEFING_MAX_BYTES).toBe(RECALL_PREWARM_MAX_BYTES);
    expect(core.PREWARM_PACK_MAX_BYTES).toBe(2200);
    expect(engines.RECOVERY_BRIEFING_MAX_BYTES).toBe(core.RECOVERY_BRIEFING_MAX_BYTES);
    expect(engines.PREWARM_PACK_MAX_BYTES).toBe(core.PREWARM_PACK_MAX_BYTES);
    expect(subagent.SUBAGENT_PREWARM_MAX_BYTES).toBe(core.PREWARM_PACK_MAX_BYTES);
    expect(gates.RECALL_CAP_BYTES).toBe(RECALL_PREWARM_MAX_BYTES);
  });
});

describe('V2-R03 every host-sent message carries source { kind: "dsh-berrycode" }', () => {
  const SEND_METHODS = new Set(['send', 'sendMessage', 'sendFollowup', 'steer', 'inject', 'followup']);
  const BERRY_SOURCE_RE = /kind:\s*['"]dsh-berrycode['"]/;

  function listSrcFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? listSrcFiles(full) : e.name.endsWith('.ts') ? [full] : [];
    });
  }

  type Verdict = 'ok' | 'fallback' | 'violation';
  interface SendSite {
    readonly file: string;
    readonly line: number;
    readonly call: string;
    readonly verdict: Verdict;
    readonly detail: string;
  }
  interface Scan {
    readonly sites: SendSite[];
    readonly userKindLiterals: number[];
    readonly unsourcedUserRoles: number[];
  }

  function scan(text: string, fileName: string, typed?: { source: ts.SourceFile; checker: ts.TypeChecker }): Scan {
    const sf = typed?.source ?? ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    function isModelTransport(member: ts.PropertyAccessExpression): boolean {
      if (member.name.text !== 'send') return false;
      const declarations = typed?.checker.getSymbolAtLocation(member.name)?.declarations;
      // The exact protocol member transports a counted model request, not a DSH session message.
      if (declarations?.length !== 1) return false;
      const [decl] = declarations;
      return ts.isPropertySignature(decl) && ts.isInterfaceDeclaration(decl.parent) &&
        decl.parent.name.text === 'AmplificationAdapter' &&
        path.resolve(decl.getSourceFile().fileName) === path.resolve(HOST_SRC, 'context-amplification-budget.ts');
    }
    const sites: SendSite[] = [];
    const userKindLiterals: number[] = [];
    const unsourcedUserRoles: number[] = [];
    const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const keyOf = (p: ts.ObjectLiteralElementLike): string => (p.name ? p.name.getText(sf).replace(/['"]/g, '') : '');
    const isString = (n: ts.Expression | undefined): n is ts.StringLiteralLike | ts.TemplateExpression =>
      Boolean(n && (ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)));
    /** Strip `( … )`, `as const`, `satisfies`, `!` wrappers so the underlying object literal is inspected. */
    const unwrap = (n: ts.Node | undefined): ts.Node | undefined => {
      let cur = n;
      const wrapper = (c: ts.Node): boolean =>
        ts.isParenthesizedExpression(c) || ts.isAsExpression(c) || ts.isNonNullExpression(c) || ts.isSatisfiesExpression(c) || ts.isTypeAssertionExpression(c);
      while (cur && wrapper(cur)) cur = cur.expression;
      return cur;
    };
    const sourceProp = (n: ts.Node | undefined): ts.PropertyAssignment | undefined =>
      n && ts.isObjectLiteralExpression(n)
        ? n.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && keyOf(p) === 'source')
        : undefined;
    const isBerryObject = (n: ts.Node | undefined): boolean => {
      const prop = sourceProp(unwrap(n));
      return Boolean(prop && BERRY_SOURCE_RE.test(prop.getText(sf)));
    };
    const findInitializer = (name: string): ts.Expression | undefined => {
      let found: ts.Expression | undefined;
      const visit = (n: ts.Node): void => {
        if (found) return;
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name) found = n.initializer;
        ts.forEachChild(n, visit);
      };
      visit(sf);
      return found;
    };

    const visit = (n: ts.Node): void => {
      const literalText = (p: ts.PropertyAssignment): string | undefined =>
        isString(p.initializer) && ts.isStringLiteralLike(p.initializer) ? p.initializer.text : undefined;
      if (ts.isPropertyAssignment(n) && keyOf(n) === 'kind' && literalText(n) === 'user') {
        userKindLiterals.push(lineOf(n));
      }
      const isUserObject =
        ts.isObjectLiteralExpression(n) &&
        n.properties.some((p) => ts.isPropertyAssignment(p) && keyOf(p) === 'role' && literalText(p) === 'user');
      if (isUserObject && !isBerryObject(n)) unsourcedUserRoles.push(lineOf(n));
      const isSend = ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && SEND_METHODS.has(n.expression.name.text);
      const arg = ts.isCallExpression(n) ? n.arguments[0] : undefined;
      const isCordisInject = isSend && n.expression.name.text === 'inject' && Boolean(arg && ts.isArrayLiteralExpression(arg));
      if (isSend && arg && !isCordisInject && !isModelTransport(n.expression)) {
        const call = n.getText(sf).replace(/\s+/g, ' ').trim();
        let verdict: Verdict = 'violation';
        let detail = 'message carries no source { kind: "dsh-berrycode" }';
        if (isBerryObject(arg)) {
          verdict = 'ok';
          detail = 'inline object with dsh-berrycode source';
        } else if (ts.isIdentifier(arg)) {
          const init = unwrap(findInitializer(arg.text));
          if (isBerryObject(init)) {
            verdict = 'ok';
            detail = `initializer of ${arg.text} carries dsh-berrycode source`;
          } else if (!init) {
            verdict = 'fallback';
            detail = `${arg.text} is an opaque parameter (bare string fallback)`;
          } else if (ts.isConditionalExpression(init) && [init.whenTrue, init.whenFalse].some((b) => isBerryObject(b))) {
            verdict = 'fallback';
            detail = `${arg.text} falls back to a bare string when agent.session is absent`;
          } else {
            detail = `initializer of ${arg.text} carries no dsh-berrycode source`;
          }
        } else if (isString(arg)) {
          verdict = 'fallback';
          detail = 'bare string literal';
        } else if (ts.isConditionalExpression(arg) && [arg.whenTrue, arg.whenFalse].some((b) => isBerryObject(b))) {
          verdict = 'fallback';
          detail = 'inline conditional falls back to a bare string';
        } else if (ts.isObjectLiteralExpression(arg)) {
          detail = 'inline object without dsh-berrycode source';
        }
        sites.push({ file: fileName, line: lineOf(n), call, verdict, detail });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return { sites, userKindLiterals, unsourcedUserRoles };
  }

  /**
   * Allowed exceptions (V2-R03 known fallbacks, deliberately unchanged): a bare string is sent only when
   * `agent.session` is absent (stop-gate.ts deliverStopNotice, goal-subagent.ts followup driver).
   * Keyed by file + exact call text; every entry must still exist so a removed site also fails the test.
   */
  const ALLOWED_FALLBACKS: ReadonlyMap<string, readonly string[]> = new Map([
    ['stop-gate.ts', ['agent.inject(text)', 'agent.steer?.(text)']],
    ['goal-subagent.ts', ['agent.followup(msg)']],
  ]);

  it('the scanner flags bare strings, kind:"user" sources, unsourced role:"user" objects and opaque parameters', () => {
    const fixture = [
      "const good = { id: '1', role: 'user', content: [], source: { kind: 'dsh-berrycode' } };",
      "const bad = { id: '1', role: 'user', content: [], source: { kind: 'user' } };",
      "const anon = { id: '1', role: 'user', content: [] };",
      'agent.steer(good);',
      'agent.steer(bad);',
      'agent.steer(anon);',
      "agent.inject('bare');",
      'agent.sendFollowup(msg);',
      'agent.sendMessage({ text: "x" });',
      "agent.steer(agent.session ? ({ id: '3', role: 'user', content: [], source: { kind: 'dsh-berrycode' } } as const) : 'bare');",
      "ctx.inject(['commands'], (c) => c);",
      "agent.session.send({ id: '2', role: 'user', content: [], source: { kind: 'dsh-berrycode' } });",
    ].join('\n');
    const r = scan(fixture, 'fixture.ts');
    expect(r.sites.map((s) => [s.call, s.verdict])).toEqual([
      ['agent.steer(good)', 'ok'],
      ['agent.steer(bad)', 'violation'],
      ['agent.steer(anon)', 'violation'],
      ["agent.inject('bare')", 'fallback'],
      ['agent.sendFollowup(msg)', 'fallback'],
      ['agent.sendMessage({ text: "x" })', 'violation'],
      ["agent.steer(agent.session ? ({ id: '3', role: 'user', content: [], source: { kind: 'dsh-berrycode' } } as const) : 'bare')", 'fallback'],
      ['agent.session.send({ id: \'2\', role: \'user\', content: [], source: { kind: \'dsh-berrycode\' } })', 'ok'],
    ]);
    expect(r.userKindLiterals).toHaveLength(1);
    expect(r.unsourcedUserRoles).toHaveLength(2);
  });

  it('packages/dsh-host/src has zero `kind: "user"` literals and zero role:"user" objects without the berry source', () => {
    const files = listSrcFiles(HOST_SRC);
    expect(files.length).toBeGreaterThan(10);
    const offenders: string[] = [];
    for (const f of files) {
      const rel = path.relative(HOST_SRC, f);
      const r = scan(fs.readFileSync(f, 'utf8'), path.basename(f));
      for (const ln of r.userKindLiterals) offenders.push(`${rel}:${ln} kind: 'user'`);
      for (const ln of r.unsourcedUserRoles) offenders.push(`${rel}:${ln} role: 'user' without source { kind: 'dsh-berrycode' }`);
    }
    expect(offenders).toEqual([]);
  });

  it('every send/steer/inject/followup call site is sourced; bare-string fallbacks are exactly the enumerated ones', () => {
    const files = listSrcFiles(HOST_SRC);
    const program = ts.createProgram(files, { module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022 });
    const checker = program.getTypeChecker();
    const violations: string[] = [];
    const seen = new Map<string, Set<string>>();
    let okCount = 0;
    for (const f of files) {
      const base = path.basename(f);
      const rel = path.relative(HOST_SRC, f);
      const source = program.getSourceFile(f);
      expect(source, rel).toBeDefined();
      for (const s of scan(source!.text, base, { source: source!, checker }).sites) {
        if (s.verdict === 'ok') {
          okCount += 1;
          continue;
        }
        const allowed = ALLOWED_FALLBACKS.get(base) ?? [];
        if (s.verdict === 'fallback' && allowed.includes(s.call)) {
          const set = seen.get(base) ?? new Set<string>();
          set.add(s.call);
          seen.set(base, set);
          continue;
        }
        violations.push(`${rel}:${s.line} ${s.call} -> ${s.detail}`);
      }
    }
    expect(violations).toEqual([]);
    expect(okCount).toBeGreaterThanOrEqual(3);
    for (const [base, allowed] of ALLOWED_FALLBACKS) {
      expect([...(seen.get(base) ?? [])].sort(), `enumerated fallback in ${base} no longer exists; prune ALLOWED_FALLBACKS`).toEqual([...allowed].sort());
    }
  });
});

describe('V2-R07 / R15 guard tests (source owned by other workers; behaviour pinned here)', () => {
  const ALL_EVENTS: readonly RunEventType[] = [
    'start_run',
    'cancel',
    'pause_scoping',
    'plan_locked',
    'amend_or_refine',
    'unit_ready',
    'pause_or_stop',
    'retry_or_advance',
    'refine_next_slice',
    'breaker_or_redline',
    'all_invariants_closed',
    'resume_exec',
    'resume_replan',
    'abort',
  ];
  const MODES = [undefined, 'retry', 'advance'] as const;
  const WINDOW = [{ key: 'k1' }, { key: 'k2' }, { key: 'k3' }];
  const seed = (state: BerrycodeRuntimeState, runId: string): void => {
    state.c5Tracks.set(runId, { ...createC5TrackState(0), firewallWindow: WINDOW, noProgressCounts: { 'np:1': 2 } });
  };

  it('unit_ready and retry_or_advance(retry) never reset the C5 window; only the positive set (and advance) does', () => {
    expect(C5_POSITIVE_FSM_EVENTS.has('unit_ready')).toBe(false);
    expect(C5_POSITIVE_FSM_EVENTS.has('retry_or_advance')).toBe(false);
    const unexpected: string[] = [];
    const missed: string[] = [];
    const positives: string[] = [];
    for (const event of ALL_EVENTS) {
      for (const mode of MODES) {
        const state = new BerrycodeRuntimeState();
        seed(state, 'run-c5');
        const before = JSON.stringify(state.c5Tracks.get('run-c5'));
        resetC5IfPositiveTransition(state, 'run-c5', event, mode, 7);
        const after = state.c5Tracks.get('run-c5')!;
        const reset = after.firewallWindow.length === 0 && Object.keys(after.noProgressCounts).length === 0;
        const expected = C5_POSITIVE_FSM_EVENTS.has(event) || (event === 'retry_or_advance' && mode === 'advance');
        const label = `${event}${mode ? `(${mode})` : ''}`;
        if (reset) positives.push(label);
        if (reset && !expected) unexpected.push(label);
        if (!reset && expected) missed.push(label);
        if (!reset) expect(JSON.stringify(after), label).toBe(before);
        else expect(after.lastEpoch, label).toBe(7);
      }
    }
    expect(unexpected.sort()).toEqual([]);
    expect(missed.sort()).toEqual([]);
    expect(positives.sort()).toEqual(
      [...C5_POSITIVE_FSM_EVENTS].flatMap((e) => MODES.map((m) => `${e}${m ? `(${m})` : ''}`)).concat('retry_or_advance(advance)').sort(),
    );
  });

  it('a read-only tool call (success or error) leaves the seeded C5 window untouched, while a real write resets it', async () => {
    const base = mkTempDir('berry-r3-c5-');
    const repoRoot = path.join(base, 'repo');
    const dshHome = path.join(base, 'dsh-home');
    const homeDir = path.join(base, 'user-home');
    for (const d of ['src', '.agents/tools']) fs.mkdirSync(path.join(repoRoot, d), { recursive: true });
    fs.mkdirSync(dshHome, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(repoRoot, '.agents', 'tools', 'check-docs.mjs'), 'export {};\n');
    const git = gitIn(repoRoot, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@l', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@l' });
    git(['init', '-b', 'main']);
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
    state.stores.set(repoRoot, store);
    const runId = 'run-r3-c5';
    const sessionId = 'sess-r3-c5';
    store.createRun({
      runId,
      workspaceRoot: repoRoot,
      ownerSessionId: sessionId,
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      state: 'EXECUTING',
      originalObjective: 'c5',
      baseCommitSha: git(['rev-parse', 'HEAD']),
    });
    store.upsertUnits(runId, [{
      unitId: 'U-1',
      parentId: null,
      kind: 'task',
      seq: 1,
      wave: 1,
      isSketch: false,
      title: 'Edit',
      reqIds: [],
      dependsOn: [],
      allowedWriteGlobs: ['src/**'],
      retryRung: 0,
      status: 'in_progress',
      commitSha: null,
    }]);
    store.updateRunFields(runId, { activeUnitId: 'U-1' });
    state.latchSessionRun(sessionId, runId, repoRoot, 2);
    const { GitWorkspaceEngine } = await import('@berrycode/engines');
    const deps: FirewallBridgeDeps = {
      state,
      service,
      gitEngine: new GitWorkspaceEngine({ dshHome, homeDir }),
      dshHome,
      homeDir,
      dispatchedSnapshots: new Map<string, PreDispatchSnapshot>(),
    };
    const exec = (token: string, name: string, args: Record<string, unknown>) => ({ token, name, arguments: args, sessionId, cwd: repoRoot });
    seed(state, runId);
    const before = JSON.stringify(state.c5Tracks.get(runId));
    await wrapToolExecution(exec('ro-ok', 'read', { file_path: 'src/app.ts' }), async () => ({ isError: false, content: 'export const v = 1;' }), deps);
    expect(JSON.stringify(state.c5Tracks.get(runId))).toBe(before);
    await wrapToolExecution(exec('ro-err', 'grep', { pattern: 'zzz' }), async () => ({ isError: true, content: 'no matches' }), deps);
    const afterErr = state.c5Tracks.get(runId)!;
    expect(afterErr.firewallWindow).toHaveLength(3);
    expect(afterErr.noProgressCounts['np:1']).toBe(2);
    await wrapToolExecution(exec('write', 'edit', { file_path: 'src/app.ts' }), async () => {
      fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 2;\n');
      return { isError: false, content: 'ok' };
    }, deps);
    expect(state.c5Tracks.get(runId)?.firewallWindow ?? []).toHaveLength(0);
    store.close();
  });

  it('the TAMPERED halt source text names both offline commands and both in-session escapes', () => {
    const src = fs.readFileSync(path.join(HOST_SRC, 'bridges', 'pre-step-gate.ts'), 'utf8');
    expect(src).toMatch(/berrycode status.*berrycode rollback/);
    expect(src).toMatch(/CONTROL_PLANE_TAMPERED\] Run \$\{runId\} halted \(0-Token\)/);
    expect(src).toMatch(/send \\`\/berry abort\\` in session/);
    expect(src).toMatch(/if \(kind === 'status' \|\| kind === 'abort'\) return;/);
  });

  it('/berry abort and /berry status pass under CONTROL_PLANE_TAMPERED; every other /berry command throws the sanitized halt', async () => {
    const { repo, dshHome } = initRepo('berry-r3-tamper-');
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const ctxArg = { sessionId: 's-r3', workspaceRoot: repo };
    const deps = { state, service, config: { dshHome } };
    expect((await executeBerryCommand('/berry build feature', ctxArg, deps)).ok).toBe(true);
    const binding = state.sessionToRun.get('s-r3')!;
    const store = state.stores.get(binding.workspaceRoot)!;
    expect((await executeBerryCommand('/berry pause', ctxArg, deps)).ok).toBe(true);
    store.updateRunFields(binding.runId, { pauseReason: 'CONTROL_PLANE_TAMPERED' });
    const listeners = new Map<string, ((...a: unknown[]) => unknown)[]>();
    const ctx = {
      on: (ev: string, fn: (...a: unknown[]) => unknown) => {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
        return () => {};
      },
      get: () => undefined,
    } as unknown as DshContext;
    const dispose = attachPreStepGateBridge(ctx, { state, service, config: { dshHome }, notifyHuman: () => {} });
    const preStep = listeners.get('agent/pre-step')![0]! as (p: DshPreStepPayload, n: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>;
    const agent: DshAgent = { id: 'root-r3', sessionId: 's-r3', workspaceRoot: repo };
    const userMsg = (text: string): DshUserMessage => ({ id: `m-${text.length}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
    const next = async (): Promise<DshPreStepDecision> => ({ kind: 'enter', messages: [] });
    for (const cmd of ['/berry amend widen', '/berry resume', '/berry cancel', '/berry export']) {
      const err = await preStep({ agent, messages: [userMsg(cmd)], turn: 1, step: 0 }, next).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(err, cmd).toMatch(/CONTROL_PLANE_TAMPERED/);
      expect(err, cmd).toMatch(/berrycode status.*berrycode rollback/);
      expect(err, cmd).toContain('/berry abort');
    }
    expect(await preStep({ agent, messages: [userMsg('/berry status')], turn: 2, step: 0 }, next)).toEqual({ kind: 'enter', messages: [] });
    expect(await preStep({ agent, messages: [userMsg('/berry abort')], turn: 3, step: 0 }, next)).toEqual({ kind: 'enter', messages: [] });
    dispose();
    store.close();
  });
});

describe('V2-R09 resolveModelTarget validates the { provider, model } pair against the discovered catalog', () => {
  const decision: ModelRouteDecision = routeModelForTask({ phase: 'execution', touchedPaths: [], mechanical: false, availableFamilies: 3 });
  const catalog = [
    { provider: 'p1', model: 'm1', family: 'f1' },
    { provider: 'p2', model: 'm2', family: 'f2' },
  ];

  it('rejects overrides whose exact pair is absent (wrong model, wrong provider, or an empty catalog)', () => {
    const first = { provider: 'p1', model: 'm1', family: 'f1', reasoningEffort: 'medium' };
    expect(resolveModelTarget(decision, catalog, { standard: { provider: 'p1', model: 'nope' } })).toEqual(first);
    expect(resolveModelTarget(decision, catalog, { standard: { provider: 'pX', model: 'm1' } })).toEqual(first);
    expect(resolveModelTarget(decision, [], { standard: { provider: 'p1', model: 'm1' } })).toBeNull();
    expect(resolveModelTarget(decision, catalog)).toEqual(first);
  });

  it('accepts an override only as an exact pair match and inherits the catalog family, never override text', () => {
    const res = resolveModelTarget(decision, catalog, { standard: { provider: 'p2', model: 'm2', reasoningEffort: 'low' } });
    expect(res).toEqual({ provider: 'p2', model: 'm2', family: 'f2', reasoningEffort: 'low' });
    expect(resolveModelTarget({ ...decision, selection: 'inherit' }, catalog, { standard: { provider: 'p2', model: 'm2' } })).toBeNull();
  });
});

describe('V2-R03 berry_plan(action=start) runs the same start hooks as /berry and /ultracode', () => {
  async function boot(tier: 2 | 3) {
    const { repo, dshHome } = initRepo(`berry-r3-boot-${tier}-`);
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 9; // WIP\n');
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const started: { runId: string; sessionId: string; tier: number }[] = [];
    const ultra: string[] = [];
    const hooks: ToolHostHooks = {
      bootstrapPlanTool: () => true,
      commandDeps: () => ({
        config: { dshHome },
        hooks: {
          onStartRun: async (args) => {
            started.push(args);
            await recordRunWipBaseline(state, args.runId, args.sessionId);
          },
          onStartUltracode: ({ runId }) => {
            ultra.push(runId);
          },
        },
      }),
    };
    const plan = createBerryToolDefinitions(service, state, hooks).find((d) => d.name === 'berry_plan')!;
    const args = { action: 'start', objective: 'ship it', tier };
    const res = await plan.execute(args, {
      token: 't-boot',
      name: 'berry_plan',
      arguments: args,
      sessionId: 's-boot',
      agent: { id: 'agent-boot', sessionId: 's-boot', workspaceRoot: repo },
    });
    expect(res.isError, String(res.content)).toBe(false);
    const body = JSON.parse(String(res.content)) as { runId: string };
    return { state, started, ultra, body };
  }

  it('T2: onStartRun fires with the latched runId/sessionId/tier and the WIP baseline is recorded', async () => {
    const { state, started, ultra, body } = await boot(2);
    expect(started).toEqual([expect.objectContaining({ runId: body.runId, sessionId: 's-boot', tier: 2 })]);
    expect(ultra).toEqual([]);
    expect(state.runWipBaselines.get(body.runId)).toEqual(['a.ts']);
    state.stores.get(state.sessionToRun.get('s-boot')!.workspaceRoot)?.close();
  });

  it('T3: onStartRun then onStartUltracode fire for the same run', async () => {
    const { state, started, ultra, body } = await boot(3);
    expect(started.map((s) => s.tier)).toEqual([3]);
    expect(ultra).toEqual([body.runId]);
    expect(state.runWipBaselines.get(body.runId)).toEqual(['a.ts']);
    state.stores.get(state.sessionToRun.get('s-boot')!.workspaceRoot)?.close();
  });

  it('the host wires the shared hooks into both channels (index.ts commandDeps + buildCommandHooks)', () => {
    const src = fs.readFileSync(path.join(HOST_SRC, 'index.ts'), 'utf8');
    expect(src).toMatch(/onStartRun: async \(\{ runId, sessionId \}\) => \{\s*await recordRunWipBaseline\(h\.state, runId, sessionId\);/);
    expect(src).toMatch(/commandDeps: \(\) => \(\{ config, \.\.\.\(sharedCommandHooks \? \{ hooks: sharedCommandHooks \} : \{\}\) \}\)/);
    const tools = fs.readFileSync(path.join(HOST_SRC, 'tools.ts'), 'utf8');
    expect(tools).toMatch(/const cmdDeps = \{ state, service, \.\.\.\(hooks\?\.commandDeps \? hooks\.commandDeps\(\) : \{\}\) \};/);
  });
});
