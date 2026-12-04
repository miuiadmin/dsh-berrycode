import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script, createContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { seedClosedClarification } from '../packages/dsh-host/tests/clarification-fixture.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DSH_HOST_DIR = join(REPO_ROOT, 'packages', 'dsh-host');
const CLIENT_BUNDLE_PATH = join(DSH_HOST_DIR, 'lib', 'client.js');
const HOST_BUNDLE_PATH = join(DSH_HOST_DIR, 'lib', 'index.js');
const SCREENSHOTS_JSON_PATH = join(DSH_HOST_DIR, 'screenshots.json');
const ICON_180_PATH = join(REPO_ROOT, 'assets', 'icon-180.png');
const OVERVIEW_PNG_PATH = join(REPO_ROOT, 'assets', 'screenshots', 'overview.png');

const PNG_MAGIC_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

// ============================================================================
// Shared Types & Helpers
// ============================================================================

interface LoadedClientModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly DOCK_SLOT_NAME: string;
  readonly PROJECTION_KEY: string;
  readonly shouldRenderBerryDock: (projection: unknown) => boolean;
  readonly formatDockStatusText: (projection: Record<string, unknown>) => string;
  readonly buildDockViewModel: (projection: unknown) => {
    readonly visible: true;
    readonly tone: 'running' | 'verifying' | 'paused' | 'scoping';
    readonly badge: string;
    readonly text: string;
    readonly actions: readonly { readonly id: string; readonly label: string; readonly command: string }[];
  } | null;
  readonly apply: (ctx: Record<string, unknown>) => void;
}

interface DockSlotRegistration {
  readonly id: string;
  readonly slot: string;
  readonly render: (props?: Record<string, unknown>) => {
    readonly kind: string;
    readonly slot: string;
    readonly runId: string;
    readonly singleLine: boolean;
    readonly viewModel: {
      readonly visible: true;
      readonly tone: string;
      readonly badge: string;
      readonly text: string;
      readonly actions: readonly { readonly id: string; readonly label: string; readonly command: string }[];
    };
    readonly onAction: (actionId: string) => void;
  } | null;
}

interface BuiltCommandDef {
  readonly definitionId?: string;
  readonly name: string;
  readonly description?: string;
  readonly usage?: string;
  readonly input?: { readonly hint?: string; readonly attachments?: boolean };
  readonly handler?: (invocation: Record<string, unknown>) => Promise<{
    readonly kind?: string;
    readonly text?: string;
    readonly ok?: boolean;
  }>;
  readonly execute: (execCtx: Record<string, unknown>, args: string) => Promise<string>;
}

interface BuiltHostModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly provide: readonly string[];
  readonly unwrapDshAgent: (value: unknown) => Record<string, unknown> | undefined;
  readonly dshAgentSessionId: (agent: Record<string, unknown> | undefined) => string | undefined;
  readonly apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => {
    readonly getActiveRunSummary: (sessionId: string) => Record<string, unknown> | null;
  };
  readonly acquireRetainedState: (pluginName: string) => {
    readonly state: {
      readonly sessionToRun: Map<string, { readonly runId: string; readonly tier: number; readonly workspaceRoot: string }>;
      readonly childToRootSession: Map<string, string>;
      readonly childAgentToSession: Map<string, string>;
      readonly childPolicies: Map<string, 'r1_r4' | 'readonly'>;
      readonly stores: Map<string, unknown>;
      readonly pauseReasons: Map<string, string>;
      readonly turnStopInterventions: Map<string, number>;
      readonly clearSessionRun: (sessionId: string) => void;
      readonly disposeAllStores: () => void;
    };
  };
  readonly runHostPreflightWorkflow: (
    ctx: Record<string, unknown>,
    deps: { readonly state: unknown },
    input: { readonly runId: string; readonly workspaceRoot: string; readonly objective?: string; readonly agent?: Record<string, unknown> },
  ) => Promise<{
    readonly ok: boolean;
    readonly workflowId: string;
    readonly agentsStarted: number;
    readonly codebaseSummary?: string;
    readonly blockingQuestions?: readonly unknown[];
    readonly errorCode?: string;
    readonly detail?: string;
  }>;
  readonly runHostAssessmentWorkflow: (
    ctx: Record<string, unknown>,
    deps: { readonly state: unknown },
    input: { readonly runId: string; readonly workspaceRoot: string; readonly checkpoint: string; readonly agent?: Record<string, unknown> },
  ) => Promise<{
    readonly ok: boolean;
    readonly verdict: string;
    readonly workflowId: string;
    readonly envelope?: {
      readonly agentsStarted: number;
      readonly readOnlyToolCalls: number;
      readonly readOnlyViolations: number;
      readonly p1AgentsOk: boolean;
      readonly p2ToolEvidenceOk: boolean;
      readonly p4DiskEvidenceOk: boolean;
    };
    readonly errorCode?: string;
    readonly detail?: string;
  }>;
  readonly emitProjectionUpdate: (
    ctx: Record<string, unknown>,
    sessionId: string,
    summary: unknown,
    appendRecord?: (session: unknown, type: string, data: unknown) => Promise<void> | void,
  ) => Promise<boolean>;
  readonly dshAgentParentId: (agent: Record<string, unknown> | undefined) => string | undefined;
}

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(parentDir: string, name: string): string {
  const repoDir = join(parentDir, name);
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Berry v011 Compat'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'v011@berrycode.test'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const VERSION = "0.1.1";\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.();
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Spec-compliant npm semver comparator & prerelease-tuple evaluator (strict default
 * `includePrerelease: false`, matching node-semver / DSH plugin loader semantics).
 */
interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
}

function parseSemver(raw: string): ParsedSemver {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim());
  if (!match) throw new Error(`Invalid semver: ${raw}`);
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return ai - bi;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

function satisfiesStrictSemverRange(versionStr: string, rangeStr: string): boolean {
  const version = parseSemver(versionStr);
  const orSets = rangeStr.split('||').map((s) => s.trim()).filter(Boolean);
  for (const setStr of orSets) {
    const tokens = setStr.split(/\s+/).filter(Boolean);
    const comparators = tokens.map((tok) => {
      const m = /^(>=|<=|>|<|=)?(.+)$/.exec(tok);
      if (!m || !m[2]) throw new Error(`Invalid comparator token: ${tok}`);
      return { op: (m[1] ?? '=') as '>=' | '<=' | '>' | '<' | '=', ver: parseSemver(m[2]) };
    });

    const boundsOk = comparators.every(({ op, ver }) => {
      const cmp = compareSemver(version, ver);
      if (op === '>=') return cmp >= 0;
      if (op === '<=') return cmp <= 0;
      if (op === '>') return cmp > 0;
      if (op === '<') return cmp < 0;
      return cmp === 0;
    });
    if (!boundsOk) continue;

    // node-semver strict prerelease rule (includePrerelease: false):
    // If candidate has prerelease tags, at least one comparator in the SAME comparator set
    // must also have prerelease tags on the exact same [major, minor, patch] tuple.
    if (version.prerelease.length > 0) {
      const hasMatchingTuplePrerelease = comparators.some(
        ({ ver }) =>
          ver.prerelease.length > 0 &&
          ver.major === version.major &&
          ver.minor === version.minor &&
          ver.patch === version.patch,
      );
      if (!hasMatchingTuplePrerelease) continue;
    }
    return true;
  }
  return false;
}

// ============================================================================
// Suite 1: Classic Browser Client Bundle Under Strict Non-Module Script Context
// ============================================================================

describe('Suite 1: Classic Browser Client Bundle (packages/dsh-host/lib/client.js) Under Strict Non-Module vm Context', () => {
  it('loads as a classic non-ESM <script> in a Node-free browser vm.createContext, mounts Dock, enforces T0/T1/IDLE silence, sanitizes XSS/ANSI, and disposes cleanly', () => {
    expect(existsSync(CLIENT_BUNDLE_PATH), 'packages/dsh-host/lib/client.js must exist').toBe(true);
    const source = readFileSync(CLIENT_BUNDLE_PATH, 'utf8');

    // Verify classic DSH __ModuleLoader__ wrapper format from packages/dsh-host/scripts/build.mjs
    expect(source.startsWith('window.__ModuleLoader__.load({id:"dsh-berrycode",factory:function(require){')).toBe(true);
    expect(source).toContain('return module.exports;}});');
    // Must not contain top-level ESM import/export declarations (would SyntaxError under classic Script)
    expect(/^\s*(?:import|export)\s/m.test(source)).toBe(false);

    // Compile explicitly as a classic (non-module) script
    const classicScript = new Script(source, { filename: 'dsh-berrycode/lib/client.js' });

    const registeredEntries: Array<{ readonly id: string; readonly factory: (req: (id: string) => unknown) => LoadedClientModule }> = [];
    const windowObj: Record<string, unknown> = {
      __ModuleLoader__: {
        load(entry: { readonly id: string; readonly factory: (req: (id: string) => unknown) => LoadedClientModule }) {
          registeredEntries.push(entry);
        },
      },
    };
    windowObj.window = windowObj;
    windowObj.self = windowObj;
    windowObj.globalThis = windowObj;

    // Strict browser-like vm context with NO Node globals (process/require/Buffer/module/exports absent)
    const sandbox = createContext(windowObj);
    expect(() => classicScript.runInContext(sandbox)).not.toThrow();
    expect(registeredEntries).toHaveLength(1);
    expect(registeredEntries[0]?.id).toBe('dsh-berrycode');
    expect(typeof registeredEntries[0]?.factory).toBe('function');

    const unexpectedRequires: string[] = [];
    const clientMod = registeredEntries[0]!.factory((id: string) => {
      unexpectedRequires.push(id);
      throw new Error(`Unexpected external require in pure browser bundle: ${id}`);
    });
    expect(unexpectedRequires).toEqual([]);
    expect(clientMod.name).toBe('dsh-berrycode-client');
    expect(clientMod.DOCK_SLOT_NAME).toBe('conversation.input.dock');
    expect(clientMod.PROJECTION_KEY).toBe('dsh-berrycode');
    expect(clientMod.inject).toEqual(['slots']);

    // 1) Mount onto mock DSH Web client APIs (primary conversation.registerInputDock + disposer tracking)
    const activeDocks = new Map<string, DockSlotRegistration>();
    const dockDisposers: Array<() => void> = [];
    const dispatchedViaConv: string[] = [];
    const dispatchedViaConn: Array<{ readonly sid: string | undefined; readonly command: string }> = [];
    let liveConversationProjection: unknown = null;

    const convCtx = {
      conversation: {
        registerInputDock(reg: DockSlotRegistration) {
          activeDocks.set(reg.id, reg);
          const dispose = () => {
            activeDocks.delete(reg.id);
          };
          dockDisposers.push(dispose);
          return dispose;
        },
        getProjection(key: string) {
          return key === 'dsh-berrycode' ? liveConversationProjection : null;
        },
        submitCommand(cmd: string) {
          dispatchedViaConv.push(cmd);
        },
      },
      connection: {
        sendCommand(sid: string | undefined, command: string) {
          dispatchedViaConn.push({ sid, command });
        },
      },
    };

    clientMod.apply(convCtx);
    const dockReg = activeDocks.get('dsh-berrycode-dock');
    expect(dockReg).toBeDefined();
    expect(dockReg?.slot).toBe('conversation.input.dock');

    // 2) T0, T1, IDLE, null, undefined, and malformed projections MUST return null
    for (const silentProjection of [
      null,
      undefined,
      { runId: 'run-t0', tier: 0, state: 'EXECUTING', objectiveRevision: 1, workspaceTreeEpoch: 1, provenReqs: 0, totalReqs: 1, staleOracles: 0 },
      { runId: 'run-t1', tier: 1, state: 'EXECUTING', objectiveRevision: 1, workspaceTreeEpoch: 1, provenReqs: 0, totalReqs: 1, staleOracles: 0 },
      { runId: 'run-t2-idle', tier: 2, state: 'IDLE', objectiveRevision: 1, workspaceTreeEpoch: 1, provenReqs: 1, totalReqs: 1, staleOracles: 0 },
      { runId: 'run-t3-idle', tier: 3, state: 'IDLE', objectiveRevision: 2, workspaceTreeEpoch: 4, provenReqs: 3, totalReqs: 3, staleOracles: 0 },
      { runId: '', tier: 3, state: 'EXECUTING', objectiveRevision: 1, workspaceTreeEpoch: 1, provenReqs: 0, totalReqs: 1, staleOracles: 0 },
      { runId: 'bad-state', tier: 2, state: 'UNKNOWN', objectiveRevision: 1, workspaceTreeEpoch: 1, provenReqs: 0, totalReqs: 1, staleOracles: 0 },
    ]) {
      expect(dockReg!.render({ projection: silentProjection })).toBeNull();
    }

    // 3) Render T2 EXECUTING Dock & verify actions dispatch commands
    const t2Desc = dockReg!.render({
      sessionId: 'sess-t2',
      projections: {
        'dsh-berrycode': {
          runId: 'run-t2-active',
          tier: 2,
          state: 'EXECUTING',
          objectiveRevision: 1,
          workspaceTreeEpoch: 3,
          activeUnitId: 'U-101',
          provenReqs: 2,
          totalReqs: 5,
          staleOracles: 1,
          assessDue: false,
        },
      },
    });
    expect(t2Desc).not.toBeNull();
    expect(t2Desc!.kind).toBe('berrycode-dock');
    expect(t2Desc!.slot).toBe('conversation.input.dock');
    expect(t2Desc!.singleLine).toBe(true);
    expect(t2Desc!.runId).toBe('run-t2-active');
    expect(t2Desc!.viewModel.visible).toBe(true);
    expect(t2Desc!.viewModel.tone).toBe('running');
    expect(t2Desc!.viewModel.badge).toBe('Berry T2');
    expect(t2Desc!.viewModel.text).toBe('T2 · EXECUTING · r1/e3 · req 2/5 · unit U-101 · stale 1');
    expect(t2Desc!.viewModel.actions.map((a) => a.id)).toEqual(['pause', 'status']);
    t2Desc!.onAction('pause');
    t2Desc!.onAction('status');
    expect(dispatchedViaConv).toEqual(['/berry pause', '/berry status']);

    // 4) Render T3 VERIFYING (with assessDue=true) & PAUSED Dock via conversation.getProjection
    liveConversationProjection = {
      runId: 'run-t3-verify',
      tier: 3,
      state: 'VERIFYING',
      objectiveRevision: 2,
      workspaceTreeEpoch: 7,
      activeUnitId: 'U-309',
      provenReqs: 4,
      totalReqs: 4,
      staleOracles: 0,
      assessDue: true,
    };
    const propDispatched: string[] = [];
    const t3Verify = dockReg!.render({
      sessionId: 'sess-t3',
      dispatchCommand: (cmd: string) => propDispatched.push(cmd),
    });
    expect(t3Verify).not.toBeNull();
    expect(t3Verify!.viewModel.tone).toBe('verifying');
    expect(t3Verify!.viewModel.badge).toBe('Berry T3');
    expect(t3Verify!.viewModel.text).toContain('assess due');
    expect(t3Verify!.viewModel.actions.map((a) => a.id)).toEqual(['pause', 'assess', 'status']);
    t3Verify!.onAction('assess');
    expect(propDispatched).toEqual(['/berry assess']);

    // 5) Sanitize XSS payloads, ANSI CSI sequences, bidi overrides, and multiline control characters
    const hostileDesc = dockReg!.render({
      projection: {
        runId: '\x1b[31mrun-<b>xss</b>\u202e\n\r\t42',
        tier: 3,
        state: 'PAUSED',
        objectiveRevision: 3,
        workspaceTreeEpoch: 9,
        activeUnitId: '<script>alert(1)</script>unit\x1b[1;32m-7\x1b[0m<img src=x onerror=alert(2)>',
        provenReqs: 1,
        totalReqs: 3,
        staleOracles: 2,
        pauseReason: 'HUMAN\x1b[33m_PAUSE\n<svg/onload=alert(3)><<bad>>tail<stray\u2066',
        assessDue: false,
      },
    });
    expect(hostileDesc).not.toBeNull();
    expect(hostileDesc!.viewModel.tone).toBe('paused');
    expect(hostileDesc!.viewModel.actions.map((a) => a.id)).toEqual(['resume', 'status']);
    const renderedStrings = [hostileDesc!.runId, hostileDesc!.viewModel.text];
    for (const s of renderedStrings) {
      expect(s).not.toMatch(/\x1b\[/);
      expect(s).not.toMatch(/[<>]/);
      expect(s).not.toMatch(/[\r\n\t\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
      expect(s).not.toContain('<script');
      expect(s).not.toContain('<img');
      expect(s).not.toContain('<svg');
    }
    expect(hostileDesc!.runId).toBe('run-xss 42');
    expect(hostileDesc!.viewModel.text).toContain('unit alert(1)unit-7');
    expect(hostileDesc!.viewModel.text).toContain('paused: HUMAN_PAUSE tailstray');

    // 6) Verify fallback ui/layout.registerSlot path + connection.sendCommand dispatch + clean disposal
    const fallbackSlots = new Map<string, DockSlotRegistration>();
    const fallbackDisposers: Array<() => void> = [];
    const fallbackConnSent: Array<{ readonly sid: string | undefined; readonly command: string }> = [];
    clientMod.apply({
      get(serviceName: string) {
        if (serviceName === 'layout') {
          return {
            registerSlot(slot: string, reg: DockSlotRegistration) {
              fallbackSlots.set(slot, reg);
              const d = () => {
                fallbackSlots.delete(slot);
              };
              fallbackDisposers.push(d);
              return d;
            },
          };
        }
        if (serviceName === 'connection') {
          return {
            getSessionProjection: (sid: string | undefined, key: string) =>
              sid === 'sess-fallback' && key === 'dsh-berrycode'
                ? {
                    runId: 'run-fallback',
                    tier: 2,
                    state: 'PAUSED',
                    objectiveRevision: 1,
                    workspaceTreeEpoch: 1,
                    activeUnitId: null,
                    provenReqs: 0,
                    totalReqs: 2,
                    staleOracles: 0,
                    pauseReason: 'HUMAN_PAUSE',
                  }
                : null,
            sendCommand: (sid: string | undefined, command: string) => {
              fallbackConnSent.push({ sid, command });
            },
          };
        }
        return undefined;
      },
    });
    const fbReg = fallbackSlots.get('conversation.input.dock');
    expect(fbReg).toBeDefined();
    const fbDesc = fbReg!.render({ session: { id: 'sess-fallback' } });
    expect(fbDesc).not.toBeNull();
    fbDesc!.onAction('resume');
    expect(fallbackConnSent).toEqual([{ sid: 'sess-fallback', command: '/berry resume' }]);

    // Dispose both mounted hosts cleanly
    for (const dispose of [...dockDisposers, ...fallbackDisposers]) dispose();
    expect(activeDocks.size).toBe(0);
    expect(fallbackSlots.size).toBe(0);
    expect(dispatchedViaConn).toEqual([]);
  });
});

// ============================================================================
// Suite 2: DSH Storefront Assets & screenshots.json Integrity
// ============================================================================

describe('Suite 2: DSH Storefront Assets & screenshots.json Integrity', () => {
  it('verifies assets/icon-180.png and assets/screenshots/overview.png have valid PNG signatures, dimensions, and screenshots.json parses cleanly', () => {
    // 1) Verify assets/icon-180.png
    expect(existsSync(ICON_180_PATH), 'assets/icon-180.png must exist').toBe(true);
    const iconStat = statSync(ICON_180_PATH);
    expect(iconStat.size).toBeGreaterThan(0);
    const iconBuf = readFileSync(ICON_180_PATH);
    expect(iconBuf.subarray(0, 8).equals(PNG_MAGIC_BYTES)).toBe(true);
    expect(iconBuf.subarray(12, 16).toString('ascii')).toBe('IHDR');
    expect(iconBuf.readUInt32BE(16)).toBe(180);
    expect(iconBuf.readUInt32BE(20)).toBe(180);
    expect(iconBuf.includes(PNG_IEND_BYTES)).toBe(true);

    // 2) Verify assets/screenshots/overview.png
    expect(existsSync(OVERVIEW_PNG_PATH), 'assets/screenshots/overview.png must exist').toBe(true);
    const overviewStat = statSync(OVERVIEW_PNG_PATH);
    expect(overviewStat.size).toBeGreaterThan(0);
    const overviewBuf = readFileSync(OVERVIEW_PNG_PATH);
    expect(overviewBuf.subarray(0, 8).equals(PNG_MAGIC_BYTES)).toBe(true);
    expect(overviewBuf.subarray(12, 16).toString('ascii')).toBe('IHDR');
    expect(overviewBuf.readUInt32BE(16)).toBeGreaterThan(0);
    expect(overviewBuf.readUInt32BE(20)).toBeGreaterThan(0);
    expect(overviewBuf.includes(PNG_IEND_BYTES)).toBe(true);

    // 3) Verify packages/dsh-host/screenshots.json parses cleanly with valid entries
    expect(existsSync(SCREENSHOTS_JSON_PATH), 'packages/dsh-host/screenshots.json must exist').toBe(true);
    const parsed: unknown = JSON.parse(readFileSync(SCREENSHOTS_JSON_PATH, 'utf8'));
    expect(Array.isArray(parsed)).toBe(true);
    const entries = parsed as unknown[];
    expect(entries.length).toBeGreaterThan(0);

    const seen = new Set<string>();
    for (const entry of entries) {
      expect(typeof entry).toBe('string');
      const rawUrl = entry as string;
      expect(rawUrl.trim().length).toBeGreaterThan(0);
      expect(seen.has(rawUrl)).toBe(false);
      seen.add(rawUrl);

      const url = new URL(rawUrl);
      expect(url.protocol).toBe('https:');
      expect(url.pathname).toMatch(/\.(?:png|jpe?g|webp)$/i);

      // Any repo asset URL in screenshots.json must resolve to an existing file on disk
      const assetMarker = '/assets/';
      const idx = url.pathname.indexOf(assetMarker);
      if (idx >= 0) {
        const localAssetPath = join(REPO_ROOT, url.pathname.slice(idx + 1));
        expect(existsSync(localAssetPath), `Referenced screenshot asset must exist on disk: ${localAssetPath}`).toBe(true);
      }
    }
    expect(entries.some((e) => typeof e === 'string' && e.endsWith('/assets/screenshots/overview.png'))).toBe(true);
  });
});

// ============================================================================
// Suite 3: Real DSH 0.2.2-rc.5 Hook & Event Payload Compatibility
// ============================================================================

describe('Suite 3: Real DSH 0.2.2-rc.5 Hook & Event Payload Compatibility (Built packages/dsh-host/lib/index.js)', () => {
  it('handles wrapped { agent } events, nested agent.session.id / session.header.cwd, command handler rawInput + success/error kinds, firewall child inheritance, and workflow audit gating', async () => {
    expect(existsSync(HOST_BUNDLE_PATH), 'packages/dsh-host/lib/index.js must exist').toBe(true);
    const hostMod = (await import(pathToFileURL(HOST_BUNDLE_PATH).href)) as BuiltHostModule;

    // 1) Direct verification of dsh-types.ts rc.5 helpers exported from built lib/index.js
    const innerAgent = { id: 'agent-rc5-direct', session: { id: 'sess-rc5-nested', header: { cwd: '/tmp/ws' } } };
    expect(hostMod.unwrapDshAgent(innerAgent)).toBe(innerAgent);
    expect(hostMod.unwrapDshAgent({ agent: innerAgent })).toBe(innerAgent);
    expect(hostMod.unwrapDshAgent(null)).toBeUndefined();
    expect(hostMod.unwrapDshAgent(undefined)).toBeUndefined();
    expect(hostMod.dshAgentSessionId({ id: 'a1', sessionId: 'top-sid', session: { id: 'nested-sid' } })).toBe('top-sid');
    expect(hostMod.dshAgentSessionId(innerAgent)).toBe('sess-rc5-nested');
    expect(hostMod.dshAgentSessionId({ id: 'no-sid' })).toBeUndefined();

    // 2) Build a realistic DSH 0.2.2-rc.5 mock Cordis host against a real temporary Git repository
    const workDir = makeTempDir('berry-v011-compat-');
    const repoDir = initTempGitRepo(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commandsMap = new Map<string, BuiltCommandDef>();
    const promptContexts: Array<{ readonly name: string; readonly text: (arg?: unknown) => string }> = [];
    const projectionSpecs: Array<Record<string, unknown>> = [];
    const projectionDisposed: string[] = [];
    const sessionAppendLog: Array<{ readonly type: string; readonly data: unknown }> = [];
    const agentsById = new Map<string, Record<string, unknown>>();
    const agentsBySession = new Map<string, Record<string, unknown>>();
    const effectDisposers: Array<() => void> = [];

    const emit = async (event: string, ...args: unknown[]): Promise<void> => {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        await fn(...args);
      }
    };

    const emitPreExecute = async (exec: Record<string, unknown>): Promise<unknown> => {
      const fns = [...(listeners.get('tools/pre-execute') ?? [])];
      let idx = 0;
      const next = async (): Promise<unknown> => {
        const fn = fns[idx++];
        return fn ? fn(exec, next) : undefined;
      };
      return next();
    };

    let workflowInvocationCount = 0;
    const workflowEngine = {
      start: async ({
        parent,
        meta,
      }: {
        readonly parent?: Record<string, unknown>;
        readonly meta: { readonly name: string };
      }) => {
        workflowInvocationCount += 1;
        const wfId = `wf-rc5-${workflowInvocationCount}`;
        const parentId = typeof parent?.id === 'string' ? parent.id : 'parent-rc5';
        // Preflight: 3 read-only discovery roles + preflight-synthesizer (requiresReadEvidence: false, no reads)
        const isPreflight = meta.name.includes('preflight');
        const auditorCount = isPreflight ? 4 : 2;

        // Emit REAL DSH 0.2.2-rc.5 wrapped `{ agent }` events with ONLY nested `session: { id }`
        for (let i = 1; i <= auditorCount; i += 1) {
          const childAgent = {
            id: `${wfId}-auditor-${i}`,
            parentId,
            session: { id: `${wfId}-auditor-sess-${i}`, header: { cwd: repoDir } },
          };
          await emit('agent/created', { agent: childAgent });
          if (isPreflight && i === 4) continue;
          await emit('session/event', {
            type: 'tool/completed',
            agentId: childAgent.id,
            toolName: i % 2 === 0 ? 'grep' : 'read',
            status: 'ok',
            payload: { callId: `${wfId}-call-${i}` },
          });
        }

        if (meta.name.includes('preflight')) {
          return {
            id: wfId,
            result: Promise.resolve({
              codebaseSummary: 'Clean TypeScript repo',
              candidateRequirements: [],
              autoResolvedDecisions: [{ topic: 'runtime', decision: 'Node 22' }],
              blockingQuestions: [],
            }),
          };
        }

        return {
          id: wfId,
          result: Promise.resolve({
            verdict: 'CONTINUE',
            requirementAudit: [],
            evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
            architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          }),
        };
      },
    };

    const services: Record<string, unknown> = {
      agents: {
        get: (id: string) => agentsById.get(id),
        list: () => [...agentsById.values()],
        bySession: (sid: string) => agentsBySession.get(sid),
      },
      tools: {
        register: () => () => {},
        guard: () => () => {},
        get: () => undefined,
      },
      commands: {
        register: (def: BuiltCommandDef) => {
          commandsMap.set(def.name, def);
          return () => {
            commandsMap.delete(def.name);
          };
        },
      },
      systemPrompt: {
        context: (spec: { readonly name: string; readonly text: (arg?: unknown) => string }) => {
          promptContexts.push(spec);
          return () => {
            const i = promptContexts.indexOf(spec);
            if (i >= 0) promptContexts.splice(i, 1);
          };
        },
      },
      sessionProjections: {
        // Real DSH 0.2.2-rc.5 returns an object disposer `{ dispose() }` and omits `appendPluginRecord`
        register: (spec: Record<string, unknown>) => {
          projectionSpecs.push(spec);
          return {
            dispose: () => {
              projectionDisposed.push(String(spec.id ?? ''));
            },
          };
        },
      },
      goals: {
        get: () => null,
        create: ({ objective }: { readonly objective: string }) => ({ id: 'goal-rc5', revision: 1, objective, status: 'active' }),
        update: () => ({ ok: true }),
      },
      workflowEngine,
    };

    const ctx: Record<string, unknown> = {
      ...services,
      get: (serviceName: string) => services[serviceName],
      provide: (serviceName: string, value: unknown) => {
        services[serviceName] = value;
      },
      inject: (_deps: readonly string[], cb: (c: Record<string, unknown>) => void) => {
        void cb(ctx);
        return () => {};
      },
      on: (event: string, fn: (...args: unknown[]) => unknown, opts?: { readonly prepend?: boolean }) => {
        const list = listeners.get(event) ?? [];
        if (opts?.prepend) list.unshift(fn);
        else list.push(fn);
        listeners.set(event, list);
        return () => {
          const cur = listeners.get(event);
          if (!cur) return;
          const idx = cur.indexOf(fn);
          if (idx >= 0) cur.splice(idx, 1);
        };
      },
      plugin: () => ({}),
      effect: (fn: () => (() => void) | void) => {
        const d = fn();
        if (typeof d === 'function') effectDisposers.push(d);
        return () => {};
      },
    };

    const retained = hostMod.acquireRetainedState('dsh-berrycode').state;
    const rootSessionId = `sess-rc5-${Date.now()}`;
    const injectedMessages: unknown[] = [];
    const rootAgent = {
      id: rootSessionId, // Real DSH 0.2.2-rc.5: agent.id === agent.session.id
      session: {
        id: rootSessionId,
        header: { cwd: repoDir },
        append: (type: string, data: unknown) => {
          sessionAppendLog.push({ type, data });
        },
      },
      inject: (msg: unknown) => {
        injectedMessages.push(msg);
      },
    };
    agentsById.set(rootAgent.id, rootAgent);
    agentsBySession.set(rootSessionId, rootAgent);

    cleanups.push(() => {
      for (const d of effectDisposers.splice(0)) d();
      retained.clearSessionRun(rootSessionId);
      for (const [k, v] of [...retained.childToRootSession.entries()]) {
        if (v === rootSessionId) {
          retained.childToRootSession.delete(k);
          retained.childPolicies.delete(k);
          retained.childAgentToSession.delete(k);
        }
      }
      retained.disposeAllStores();
    });

    const service = hostMod.apply(ctx, { dshHome, runAnalyzers: false });

    // 3) commands.ts rc.5 compatibility: rawInput, nested session.header.cwd, agent.session.id, and kind='success'|'error'
    const berryCmd = commandsMap.get('berry');
    const ultracodeCmd = commandsMap.get('ultracode');
    expect(berryCmd?.definitionId).toBe('dsh-berrycode:berry');
    expect(ultracodeCmd?.definitionId).toBe('dsh-berrycode:ultracode');
    expect(typeof berryCmd?.handler).toBe('function');
    expect(typeof ultracodeCmd?.handler).toBe('function');

    // Error case BEFORE run starts: must return kind === 'error' (NOT 'message')
    const errRes = await berryCmd!.handler!({
      rawInput: 'pause',
      input: 'status', // rawInput must take precedence over input
      session: { id: rootSessionId, header: { cwd: repoDir } },
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.kind).toBe('error');
    expect(typeof errRes.text).toBe('string');
    expect(errRes.text!.length).toBeGreaterThan(0);

    // Start T3 run via /ultracode handler using ONLY nested `agent.session.id` + `agent.session.header.cwd` + `rawInput`
    const startRes = await ultracodeCmd!.handler!({
      rawInput: 'Harden DSH 0.2.2-rc.5 compatibility',
      agent: rootAgent,
    });
    expect(startRes.ok).toBe(true);
    expect(startRes.kind).toBe('success');
    const binding = retained.sessionToRun.get(rootSessionId);
    expect(binding).toBeDefined();
    expect(binding?.tier).toBe(3);
    expect(binding?.workspaceRoot).toBe(repoDir);

    // Status via /berry handler using nested `session.header.cwd`
    const statusRes = await berryCmd!.handler!({
      rawInput: 'status',
      session: { id: rootSessionId, header: { cwd: repoDir } },
    });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.kind).toBe('success');
    expect(statusRes.text).toContain(binding!.runId);

    // 4) projection.ts + prompt-context.ts + stop-gate.ts rc.5 payloads
    expect(projectionSpecs.length).toBeGreaterThanOrEqual(1);
    const projSpec = projectionSpecs[0] as Record<string, unknown>;
    expect(projSpec.id).toBe('dsh-berrycode');
    expect(projSpec.key).toBe('dsh-berrycode');
    expect(projSpec.stateVersion).toBe(1);
    expect(typeof projSpec.init).toBe('function');
    expect(typeof projSpec.apply).toBe('function');
    expect(typeof projSpec.project).toBe('function');

    // V011-P0-01: stateSchema and wire.viewSchema must implement { parse(v) }
    const stateSchema = projSpec.stateSchema as { readonly parse?: (v: unknown) => unknown } | undefined;
    const wire = projSpec.wire as { readonly view?: (s: unknown) => unknown; readonly viewSchema?: { readonly parse?: (v: unknown) => unknown } } | undefined;
    expect(typeof stateSchema?.parse).toBe('function');
    expect(typeof wire?.viewSchema?.parse).toBe('function');
    const activeSummary = service.getActiveRunSummary(rootSessionId);
    expect(stateSchema!.parse!(null)).toBeNull();
    expect(stateSchema!.parse!(activeSummary)).toEqual(activeSummary);
    expect(wire!.viewSchema!.parse!(activeSummary)).toEqual(activeSummary);
    expect(() => stateSchema!.parse!('bad')).toThrow(TypeError);
    expect(() => wire!.viewSchema!.parse!({})).toThrow(TypeError);

    // V011-P0-02: apply matches both 'plugin:dsh-berrycode/projection' and legacy 'berrycode/projection'
    const applyFn = projSpec.apply as (prev: unknown, ev: { readonly type?: string; readonly data?: unknown }) => unknown;
    expect(applyFn(null, { type: 'plugin:dsh-berrycode/projection', data: activeSummary })).toEqual(activeSummary);
    expect(applyFn(null, { type: 'berrycode/projection', data: activeSummary })).toEqual(activeSummary);

    // V011-P0-02: real DSH AgentRegistry has only get(id) (no bySession); emitProjectionUpdate uses appendPluginRecord and NEVER bricks session via raw sess.append
    const pluginRecords: Array<{ readonly session: unknown; readonly type: string; readonly data: unknown }> = [];
    const realRegistryCtx = {
      ...ctx,
      agents: { get: (id: string) => agentsById.get(id), list: () => [...agentsById.values()] },
      get: (serviceName: string) => (serviceName === 'agents' ? { get: (id: string) => agentsById.get(id), list: () => [...agentsById.values()] } : services[serviceName]),
    };
    const emittedViaPluginRecord = await hostMod.emitProjectionUpdate(
      realRegistryCtx,
      rootSessionId,
      activeSummary,
      (session, type, data) => { pluginRecords.push({ session, type, data }); },
    );
    expect(emittedViaPluginRecord).toBe(true);
    expect(pluginRecords).toEqual([{ session: rootAgent.session, type: 'plugin:dsh-berrycode/projection', data: activeSummary }]);
    expect(sessionAppendLog).toHaveLength(0);

    // Without @deepseek-ai/dsh-session available, emitProjectionUpdate returns false and NEVER calls raw sess.append
    expect(await hostMod.emitProjectionUpdate(realRegistryCtx, rootSessionId, activeSummary)).toBe(false);
    expect(sessionAppendLog).toHaveLength(0);

    // systemPrompt.context text() called with wrapped `{ agent }` + nested `agent.session.id`
    const berryCapsuleCtx = promptContexts.find((c) => c.name === 'berrycode-capsule');
    expect(berryCapsuleCtx).toBeDefined();
    const capsule = berryCapsuleCtx!.text({ agent: rootAgent });
    expect(capsule.startsWith('[BERRY T3|SCOPING|')).toBe(true);

    // V011-P0-03: update_goal(action='complete') denied via real DSH ToolExecution (no exec.sessionId, no agent.sessionId, only agent.session.id)
    const goalCompleteDeny = (await emitPreExecute({
      token: 'tok-rc5-goal-complete',
      name: 'update_goal',
      arguments: { action: 'complete' },
      agent: rootAgent,
    })) as { readonly kind?: string; readonly info?: { readonly code?: string } } | undefined;
    expect(goalCompleteDeny?.kind).toBe('deny');
    expect(goalCompleteDeny?.info?.code).toBe('ULTRACODE_ASSESSMENT_REQUIRED');

    // V011-P0-04: agent/turn-stopping delivers valid UserMessage object on real DSH agent (agent.session present)
    await emit('agent/turn-stopping', { agent: rootAgent });
    expect(injectedMessages).toHaveLength(1);
    const stopMsg = injectedMessages[0] as {
      readonly id?: string;
      readonly role?: string;
      readonly content?: readonly { readonly type?: string; readonly text?: string }[];
      readonly source?: { readonly kind?: string };
    };
    expect(typeof stopMsg.id).toBe('string');
    expect(stopMsg.role).toBe('user');
    expect(stopMsg.source).toEqual({ kind: 'dsh-berrycode' });
    expect(stopMsg.content?.[0]?.type).toBe('text');
    expect(stopMsg.content?.[0]?.text).toContain('BERRYCODE STOP_GATE 1/2');

    // 5) V011-P0-05: firewall-post-exec.ts rc.5 compatibility: real DSH subagent has NO .parentId — only session.header.parentSession
    const childGuards: Array<(exec: Record<string, unknown>) => unknown> = [];
    const childRc5 = {
      id: 'child-rc5-worker-sess-1',
      session: { id: 'child-rc5-worker-sess-1', header: { cwd: repoDir, parentSession: rootSessionId } },
      ctx: {
        tools: {
          guard: (fn: (exec: Record<string, unknown>) => unknown) => {
            childGuards.push(fn);
            return () => {};
          },
        },
      },
    };
    expect(hostMod.dshAgentParentId(childRc5)).toBe(rootSessionId);
    await emit('agent/created', { agent: childRc5 });

    expect(retained.childToRootSession.get(childRc5.id)).toBe(rootSessionId);
    expect(retained.childToRootSession.get(childRc5.session.id)).toBe(rootSessionId);
    expect(retained.childAgentToSession.get(childRc5.id)).toBe(childRc5.session.id);
    expect(retained.childPolicies.get(childRc5.id)).toBe('r1_r4');
    expect(retained.childPolicies.get(childRc5.session.id)).toBe('r1_r4');
    expect(childGuards.length).toBe(1);

    // Child tool guard must enforce R1 firewall even when `exec.agent` is omitted in child context
    const guardBlock = childGuards[0]!({
      token: 'tok-rc5-child-1',
      name: 'write',
      arguments: { file_path: join(dshHome, 'berrycode', 'tamper.db') },
      cwd: repoDir,
    }) as { readonly reason?: string; readonly info?: { readonly code?: string } } | undefined;
    expect(guardBlock).toBeDefined();
    expect(guardBlock?.info?.code).toBe('FIREWALL_BLOCKED');

    // Readonly child inheritance across wrapped grandchild `agent/created` event using ONLY session.header.parentSession
    retained.childPolicies.set('child-rc5-ro-parent', 'readonly');
    retained.childToRootSession.set('child-rc5-ro-parent', rootSessionId);
    const grandchildRo = {
      id: 'grandchild-rc5-ro',
      session: { id: 'grandchild-rc5-ro-sess', header: { cwd: repoDir, parentSession: 'child-rc5-ro-parent' } },
    };
    await emit('agent/created', { agent: grandchildRo });
    expect(retained.childPolicies.get(grandchildRo.id)).toBe('readonly');
    expect(retained.childPolicies.get(grandchildRo.session.id)).toBe('readonly');

    const roDeny = (await emitPreExecute({
      token: 'tok-rc5-ro-write',
      name: 'write',
      agent: grandchildRo,
      arguments: { file_path: join(repoDir, 'src', 'app.ts') },
      cwd: repoDir,
    })) as { readonly kind?: string; readonly reason?: string; readonly info?: { readonly name?: string; readonly code?: string; readonly reason?: string } } | undefined;
    expect(roDeny?.kind).toBe('deny');
    expect(roDeny?.reason).toContain('Read-only subagent');
    expect(roDeny?.info?.code).toBe('FIREWALL_BLOCKED');
    expect(Reflect.ownKeys(roDeny!.info!).sort()).toEqual(['code', 'name', 'reason']);

    // 6) workflow-assess-gate.ts rc.5 compatibility: wrapped `{ agent }` auditors + nested `session.id`
    const preflightRes = await hostMod.runHostPreflightWorkflow(
      ctx,
      { state: retained },
      { runId: binding!.runId, workspaceRoot: repoDir, agent: rootAgent },
    );
    expect(preflightRes.ok).toBe(true);
    expect(preflightRes.agentsStarted).toBe(4);
    for (let i = 1; i <= 4; i += 1) {
      const aid = `${preflightRes.workflowId}-auditor-${i}`;
      const asid = `${preflightRes.workflowId}-auditor-sess-${i}`;
      expect(retained.childPolicies.get(aid)).toBe('readonly');
      expect(retained.childPolicies.get(asid)).toBe('readonly');
      expect(retained.childAgentToSession.get(aid)).toBe(asid);
      expect(retained.childToRootSession.get(aid)).toBe(rootSessionId);
      expect(retained.childToRootSession.get(asid)).toBe(rootSessionId);
    }

    const assessRes = await hostMod.runHostAssessmentWorkflow(
      ctx,
      { state: retained },
      { runId: binding!.runId, workspaceRoot: repoDir, checkpoint: 'manual', agent: rootAgent },
    );
    expect(assessRes.ok).toBe(true);
    expect(assessRes.envelope?.agentsStarted).toBe(2);
    expect(assessRes.envelope?.readOnlyToolCalls).toBe(2);
    expect(assessRes.envelope?.readOnlyViolations).toBe(0);
    expect(assessRes.envelope?.p1AgentsOk).toBe(true);
    expect(assessRes.envelope?.p2ToolEvidenceOk).toBe(true);
    expect(assessRes.envelope?.p4DiskEvidenceOk).toBe(true);
    for (let i = 1; i <= 2; i += 1) {
      const aid = `${assessRes.workflowId}-auditor-${i}`;
      const asid = `${assessRes.workflowId}-auditor-sess-${i}`;
      expect(retained.childPolicies.get(aid)).toBe('readonly');
      expect(retained.childPolicies.get(asid)).toBe('readonly');
      expect(retained.childAgentToSession.get(aid)).toBe(asid);
      expect(retained.childToRootSession.get(aid)).toBe(rootSessionId);
      expect(retained.childToRootSession.get(asid)).toBe(rootSessionId);
    }

    // Verify object-disposer `{ dispose() }` from sessionProjections.register is invoked on teardown
    for (const d of effectDisposers.splice(0)) d();
    expect(projectionDisposed).toContain('dsh-berrycode');
  });
});

// ============================================================================
// Suite 4: Release v0.1.1 Version & Semver Prerelease Range Consistency
// ============================================================================

describe('Suite 4: Release Version & Semver Prerelease Range Consistency', () => {
  it('verifies consistent release version across dsh-host, cli, and both extensions, and engines.dsh strictly satisfies 0.2.2-rc.5', () => {
    const manifestRelPaths = [
      'packages/dsh-host/package.json',
      'packages/cli/package.json',
      'extensions/dsh-berrycode-mutator/package.json',
      'extensions/dsh-berrycode-parallel/package.json',
    ] as const;

    const manifests = new Map<string, Record<string, unknown>>();
    const expectedVersion = (JSON.parse(readFileSync(join(REPO_ROOT, 'packages/dsh-host/package.json'), 'utf8')) as { version: string }).version;
    expect(expectedVersion).toMatch(/^\d+\.\d+\.\d+$/);
    for (const relPath of manifestRelPaths) {
      const fullPath = join(REPO_ROOT, relPath);
      expect(existsSync(fullPath), `${relPath} must exist`).toBe(true);
      const pkg = JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
      expect(pkg.version, `${relPath} version must match ${expectedVersion}`).toBe(expectedVersion);
      manifests.set(relPath, pkg);
    }

    const hostPkg = manifests.get('packages/dsh-host/package.json')!;
    const engines = hostPkg.engines as Record<string, unknown> | undefined;
    expect(engines).toBeDefined();
    expect(typeof engines?.dsh).toBe('string');
    const dshRange = engines!.dsh as string;
    expect(dshRange).toBe('>=0.2.0-rc.2 <0.2.1 || >=0.2.1-0 <0.2.2 || >=0.2.2-0 <0.3.0-0');

    // Regression proof: the old v0.1.0 range failed strict npm semver prerelease matching on 0.2.2-rc.5
    expect(satisfiesStrictSemverRange('0.2.2-rc.5', '>=0.2.0-rc.2 <0.3.0-0')).toBe(false);

    // Fixed v0.1.1 range MUST satisfy 0.2.2-rc.5 and all valid 0.2.x prereleases/releases
    for (const allowed of ['0.2.0-rc.2', '0.2.0-rc.9', '0.2.0', '0.2.1-rc.1', '0.2.1', '0.2.2-rc.1', '0.2.2-rc.5', '0.2.2', '0.2.9']) {
      expect(
        satisfiesStrictSemverRange(allowed, dshRange),
        `engines.dsh ("${dshRange}") must satisfy ${allowed}`,
      ).toBe(true);
    }

    // And MUST reject out-of-range / pre-rc.2 / 0.3.x versions
    for (const rejected of ['0.1.9', '0.2.0-rc.1', '0.3.0-0', '0.3.0-rc.1', '0.3.0', '1.0.0']) {
      expect(
        satisfiesStrictSemverRange(rejected, dshRange),
        `engines.dsh ("${dshRange}") must reject ${rejected}`,
      ).toBe(false);
    }
  });
});

// ============================================================================
// Suite 5: Full Real DSH 0.2.2-rc.5 P0/P1 Contract Regressions (All 28 Findings)
// ============================================================================

describe('Suite 5: Real DSH 0.2.2-rc.5 Strict Contract Regressions (Tools/Host/HMR/Prompt/Cmd/Cap/Goal/Subagent/Workflow/Firewall/Client/Projection)', () => {
  it('covers DSH-TOOLS-01..03, DSH-HOST-01..03, DSH-HMR-01, DSH-PROMPT-01..02, DSH-CMD-01..02, and PROJ-WIRE-01..04', async () => {
    const hostMod = (await import(`${pathToFileURL(HOST_BUNDLE_PATH).href}?s5a=${Date.now()}`)) as Record<string, unknown>;
    const applyFn = hostMod.apply as (ctx: Record<string, unknown>, cfg?: Record<string, unknown>) => { getActiveRunSummary: (sid: string) => Record<string, unknown> | null };
    const acquireRetainedState = hostMod.acquireRetainedState as (k: string) => { state: Record<string, unknown> };
    const attachHmrRetainer = hostMod.attachHmrRetainer as (ctx: Record<string, unknown>, cb: unknown, bucket: unknown, key: string) => (() => void) | void;
    const attachPromptContextBridge = hostMod.attachPromptContextBridge as (ctx: Record<string, unknown>, svc: unknown, st: unknown, cfg: Record<string, unknown>) => (() => void) | void;
    const registerBerryCommands = hostMod.registerBerryCommands as (ctx: Record<string, unknown>, svc: unknown, st: unknown, cfg?: Record<string, unknown>) => () => void;
    const attachSessionProjection = hostMod.attachSessionProjection as (ctx: Record<string, unknown>, svc: unknown, st: unknown, cfg?: Record<string, unknown>) => (() => void) | void;
    const emitProjectionUpdate = hostMod.emitProjectionUpdate as (ctx: Record<string, unknown>, sid: string, summary: unknown, append?: (s: unknown, t: string, d: unknown) => void, st?: unknown, cfg?: Record<string, unknown>) => Promise<boolean>;

    const workDir = makeTempDir('berry-rc5-s5a-');
    const repoDir = initTempGitRepo(workDir, 'repo');
    const wdOverrideDir = initTempGitRepo(workDir, 'repo-wd');
    const lockedTestPath = 'tests/compat.test.mjs';
    mkdirSync(join(repoDir, 'tests'));
    writeFileSync(join(repoDir, lockedTestPath), [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { VERSION } from '../src/app.ts';",
      "test('preserves the compatibility version', () => assert.equal(VERSION, '0.1.1'));",
    ].join('\n') + '\n', 'utf8');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    // Strict Cordis proxy: accessing uninjected properties throws!
    const injectedSet = new Set(['agents', 'tools', 'commands', 'systemPrompt', 'sessionProjections']);
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const registeredTools: Array<{ def: Record<string, unknown>; opts?: { when?: (raw?: unknown) => unknown } }> = [];
    const registeredCmds = new Map<string, BuiltCommandDef>();
    const promptContexts: Array<{ name: string; text: (arg?: unknown) => string }> = [];
    const projSpecs: Array<Record<string, unknown>> = [];
    const agentsById = new Map<string, Record<string, unknown>>();
    const cancelledSubagents: string[] = [];
    const goalCreateCalls: unknown[][] = [];
    const goalPauseCalls: unknown[][] = [];
    const effectDisposers: Array<() => void> = [];
    const fiberDisposes: string[] = [];

    const services: Record<string, unknown> = {
      // Real AgentRegistry: ONLY get(id) + list(), NO bySession!
      agents: { get: (id: string) => agentsById.get(id), list: () => [...agentsById.values()] },
      tools: {
        register: (def: Record<string, unknown>, opts?: { when?: (raw?: unknown) => unknown }) => { registeredTools.push({ def, opts }); return () => {}; },
        guard: () => () => {},
        get: () => undefined,
      },
      commands: { register: (def: BuiltCommandDef) => { registeredCmds.set(def.name, def); return () => { registeredCmds.delete(def.name); }; } },
      systemPrompt: { context: (c: { name: string; text: (arg?: unknown) => string }) => { promptContexts.push(c); return () => {}; } },
      sessionProjections: { register: (spec: Record<string, unknown>) => { projSpecs.push(spec); return { dispose: () => { fiberDisposes.push('proj-reg'); } }; } },
      workingDirectory: { get: (sess: { id?: string }) => (sess?.id === 'sess-wd' ? wdOverrideDir : undefined) },
      goals: {
        get: (ag: Record<string, unknown>) => (ag?.id ? { id: 'g-real-1', revision: 3, status: 'active' } : null),
        create: (ag: Record<string, unknown>, req: Record<string, unknown>) => { goalCreateCalls.push([ag, req]); return { id: 'g-real-1', revision: 3, status: 'active' }; },
        pause: (ag: Record<string, unknown>, ref: Record<string, unknown>) => { goalPauseCalls.push([ag, ref]); },
        disarm: () => {},
      },
      subagents: {
        cancel: async (id: string) => { cancelledSubagents.push(id); },
        list: () => [...agentsById.values()],
      },
    };
    const rawCtx: Record<string, unknown> = {
      fiber: { uid: 42 },
      registry: { has: () => true },
      get: (k: string) => services[k],
      provide: (k: string, v: unknown) => { services[k] = v; },
      inject: (deps: readonly string[], cb: (c: Record<string, unknown>) => void) => {
        void cb(strictCtx);
        return { dispose: () => { fiberDisposes.push(`inject:${deps.join(',')}`); } };
      },
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        const list = listeners.get(ev) ?? []; list.push(fn); listeners.set(ev, list);
        return () => { const cur = listeners.get(ev); if (cur) { const i = cur.indexOf(fn); if (i >= 0) cur.splice(i, 1); } };
      },
      plugin: () => ({}),
      effect: (fn: () => (() => void) | void) => { const d = fn(); if (typeof d === 'function') effectDisposers.push(d); return () => {}; },
    };
    const strictCtx = new Proxy(rawCtx, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !(prop in target)) {
          if (injectedSet.has(prop)) return services[prop];
          throw new Error(`cannot get property "${prop}" without inject`);
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const sid = `sess-strict-${Date.now()}`;
    const realAgent = { id: sid, session: { id: sid, header: { cwd: repoDir } } };
    agentsById.set(sid, realAgent);
    const wdAgent = { id: 'sess-wd', session: { id: 'sess-wd', header: { cwd: repoDir } } };
    agentsById.set('sess-wd', wdAgent);

    const retained = acquireRetainedState('dsh-berrycode').state as {
      sessionToRun: Map<string, { runId: string; tier: number; workspaceRoot: string }>;
      stores: Map<string, Parameters<typeof seedClosedClarification>[0]>;
      childToRootSession: Map<string, string>; childPolicies: Map<string, string>; childAgentToSession: Map<string, string>;
      clearSessionRun: (s: string) => void; disposeAllStores: () => void; issueHumanAmendToken: (r: string, n: string) => void;
    };
    cleanups.push(() => {
      for (const d of effectDisposers.splice(0)) d();
      retained.clearSessionRun(sid);
      retained.clearSessionRun('sess-wd');
      retained.disposeAllStores();
    });

    const svc = applyFn(strictCtx, { dshHome, runAnalyzers: false });

    // DSH-CMD-02: workingDirectory.get(agent.session) overrides session.header.cwd
    const berryCmd = registeredCmds.get('berry')!;
    const wdStart = await berryCmd.handler!({ rawInput: 'Test WD override', agent: wdAgent });
    expect(wdStart.ok).toBe(true);
    expect(retained.sessionToRun.get('sess-wd')?.workspaceRoot).toBe(wdOverrideDir);

    // DSH-HOST-01: /ultracode accepts the rc.5 session shape without an explicit agent.
    const ultraCmd = registeredCmds.get('ultracode')!;
    const startRes = await ultraCmd.handler!({ rawInput: 'Real rc.5 run', session: { id: sid, header: { cwd: repoDir } } });
    expect(startRes.ok).toBe(true);
    expect(goalCreateCalls).toHaveLength(0);

    // DSH-TOOLS-01: when receives ToolActivationContext { agent, modelSelection, signal } where agent has ONLY id + session.id
    for (const { def, opts } of registeredTools) {
      expect(await opts!.when!({ agent: realAgent, modelSelection: {}, signal: new AbortController().signal })).toBe(true);
      expect(await opts!.when!({ agent: { id: 'unbound', session: { id: 'unbound' } } })).toBe(def.name === 'berry_plan');
      // DSH-TOOLS-03: render returns ContentBlock[] (has .some)
      const rendered = (def.output as { render: (a: Record<string, unknown>, v: unknown) => unknown }).render({}, { content: 'tool-ok' });
      expect(Array.isArray(rendered)).toBe(true);
      expect((rendered as Array<{ type: string; text: string }>).some((b) => b.type === 'text' && b.text === 'tool-ok')).toBe(true);
    }

    // DSH-TOOLS-02: tool execute with Symbol token & agent lacking sessionId resolves active run cleanly
    const recallTool = registeredTools.find((t) => t.def.name === 'berry_recall')!.def as { execute: (a: Record<string, unknown>, e: Record<string, unknown>) => Promise<{ isError?: boolean; content?: string }> };
    const recallRes = await recallTool.execute({ action: 'search', query: 'anything' }, { token: Symbol('dsh.tool.execution'), callId: 'call-1', name: 'berry_recall', arguments: { action: 'search', query: 'anything' }, agent: realAgent });
    expect(recallRes.isError).toBe(false);

    // DSH-PROMPT-01: subagent guarded by session.header.origin / delegationDepth / parentSession (no parentId)
    const cap = promptContexts.find((c) => c.name === 'berrycode-capsule')!;
    expect(cap.text({ agent: realAgent })).toContain('[BERRY T3|SCOPING|');
    expect(cap.text({ agent: { id: 'sub-origin', session: { id: sid, header: { origin: 'subagent' } } } })).toBe('');
    expect(cap.text({ agent: { id: 'sub-depth', session: { id: sid, header: { delegationDepth: 1 } } } })).toBe('');
    expect(cap.text({ agent: { id: 'sub-parent', session: { id: sid, header: { parentSession: sid } } } })).toBe('');

    // F-GS-01: the registered tool creates the native goal only after a valid lock,
    // resolving the agent via agents.get(sid) (no bySession and no exec.agent).
    const { runId, workspaceRoot } = retained.sessionToRun.get(sid)!;
    const planTool = registeredTools.find((t) => t.def.name === 'berry_plan')!.def as { execute: (a: Record<string, unknown>, e: Record<string, unknown>) => Promise<{ isError?: boolean; content?: string }> };
    const lockArgs = {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Preserve the app version export for compatibility' }],
      units: [{ unitId: 'u-compat', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.ts'] }],
      oracles: [{ oracleId: 'o-compat', kind: 'unit', reqIds: ['REQ-1'], argv: ['node', '--test', lockedTestPath], lockedTestPaths: [lockedTestPath] }],
    };
    const lockPlan = () => planTool.execute(lockArgs, { token: Symbol('dsh.tool.execution'), callId: 'call-lock', name: 'berry_plan', arguments: lockArgs, sessionId: sid });
    const rejected = await lockPlan();
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain('clarification');
    expect(goalCreateCalls).toHaveLength(0);

    seedClosedClarification(retained.stores.get(workspaceRoot)!, runId);
    const lock = await lockPlan();
    expect(lock.isError, String(lock.content)).toBe(false);
    expect(svc.getActiveRunSummary(sid)).toMatchObject({ state: 'EXECUTING' });
    expect(goalCreateCalls).toHaveLength(1);
    expect(goalCreateCalls[0]?.[0]).toBe(realAgent);
    expect(goalCreateCalls[0]?.[1]).toEqual({ objective: 'Real rc.5 run' });

    // DSH-HOST-03: onAmended cancels child subagent with ONLY agents.list()/get() and agent.session.id (no sessionId, no bySession)
    const childAgent = { id: 'child-rc5-amend', session: { id: 'child-rc5-amend-sess', header: { parentSession: sid } } };
    agentsById.set(childAgent.id, childAgent);
    retained.childToRootSession.set(childAgent.session.id, sid);
    retained.issueHumanAmendToken(runId, 'Add rc5 amend test');
    await planTool.execute({ action: 'amend', newObjective: 'Updated rc5 objective', impactedUnitIds: [] }, { token: Symbol('dsh.tool.execution'), callId: 'call-amend', name: 'berry_plan', arguments: {}, agent: realAgent });
    expect(cancelledSubagents).toContain('child-rc5-amend');

    // PROJ-WIRE-01..04: wire.view suppresses T0/T1/IDLE, emitProjectionUpdate strips undefined & works on strict uninjected proxy
    const projSpec = projSpecs[0]!;
    const wireView = (projSpec.wire as { view: (s: unknown) => unknown }).view;
    expect(wireView({ runId, tier: 1, state: 'EXECUTING', objectiveRevision: 1, workspaceTreeEpoch: 0, provenReqs: 0, totalReqs: 0, staleOracles: 0 })).toBeNull();
    expect(wireView({ runId, tier: 3, state: 'IDLE', objectiveRevision: 1, workspaceTreeEpoch: 0, provenReqs: 0, totalReqs: 0, staleOracles: 0 })).toBeNull();
    const strictUninjectedAgentsCtx = new Proxy({ get: (k: string) => (k === 'agents' ? services.agents : undefined) }, {
      get(t, p, r) { if (p === 'agents') throw new Error('cannot get property "agents" without inject'); return Reflect.get(t, p, r); },
    });
    const writtenPayloads: unknown[] = [];
    const strictSnapshotWriter = (_s: unknown, _t: string, data: unknown) => {
      if (data && typeof data === 'object') {
        for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
          if (v === undefined) throw new Error(`carries non-JSON-serializable data: key ${k} is undefined`);
        }
      }
      writtenPayloads.push(data);
    };
    const summaryWithUndefined = { ...svc.getActiveRunSummary(sid)!, outcome: undefined, pauseReason: undefined, assessDue: undefined };
    expect(await emitProjectionUpdate(strictUninjectedAgentsCtx as Record<string, unknown>, sid, summaryWithUndefined, strictSnapshotWriter, retained, {})).toBe(true);
    expect(writtenPayloads).toHaveLength(1);
    expect(Object.values(writtenPayloads[0] as Record<string, unknown>)).not.toContain(undefined);

    // DSH-PROMPT-02, DSH-CMD-01, PROJ-WIRE-04: Fiber { dispose() } teardown works on all 3 bridges
    const dPrompt = attachPromptContextBridge(strictCtx, svc, retained, {});
    const dCmd = registerBerryCommands(strictCtx, svc, retained, {});
    const dProj = attachSessionProjection(strictCtx, svc, retained, {});
    if (typeof dPrompt === 'function') dPrompt();
    dCmd();
    if (typeof dProj === 'function') dProj();
    expect(fiberDisposes).toContain('inject:systemPrompt');
    expect(fiberDisposes).toContain('inject:commands');
    expect(fiberDisposes).toContain('inject:sessionProjections');

    // DSH-HMR-01: seeded ctx.fiber preserves state across config/dependency reload (effect cleanup without internal/plugin)
    const hmrKey = `hmr-rc5-${Date.now()}`;
    const hmrBucket = acquireRetainedState(hmrKey);
    const ac = new AbortController();
    (hmrBucket as unknown as { abortControllers: Map<string, AbortController> }).abortControllers.set('job1', ac);
    const hmrEffects: Array<() => void> = [];
    const hmrPluginListeners: Array<(f: Record<string, unknown>) => void> = [];
    const ownFiber = { uid: 99 };
    const hmrCtx = {
      fiber: ownFiber,
      registry: { has: () => true },
      on: (ev: string, fn: (f: Record<string, unknown>) => void) => { if (ev === 'internal/plugin') hmrPluginListeners.push(fn); return () => {}; },
      effect: (fn: () => (() => void) | void) => { const d = fn(); if (typeof d === 'function') hmrEffects.push(d); return () => {}; },
    };
    const dummyPlugin = () => {};
    attachHmrRetainer(hmrCtx, dummyPlugin, hmrBucket, hmrKey);
    // Config/dependency reload runs effect cleanup while ownFiber.uid !== null -> MUST preserve!
    for (const d of hmrEffects) d();
    expect(ac.signal.aborted).toBe(false);
    // True removal: uid becomes null while registry still has plugin -> MUST dispose!
    (ownFiber as { uid: number | null }).uid = null;
    for (const fn of hmrPluginListeners) fn(ownFiber);
    expect(ac.signal.aborted).toBe(true);
  });

  it('covers F-CAP-01..06, F-GS-01..04, F-WAG-01..03, F-FW-01..04, and WEB-CLIENT-01..04', async () => {
    const hostMod = (await import(`${pathToFileURL(HOST_BUNDLE_PATH).href}?s5b=${Date.now()}`)) as Record<string, unknown>;
    const probeServiceForAgent = hostMod.probeServiceForAgent as (ctx: Record<string, unknown>, name: string, agent?: Record<string, unknown>) => unknown;
    const attachSessionEventMeter = hostMod.attachSessionEventMeter as (ctx: Record<string, unknown>, opts: Record<string, unknown>) => { getUsage: (r: string) => { totalTokens: number }; getReadOnlyToolCount: (a: string) => number; dispose: () => void };
    const extractAskUserClarificationAnswers = hostMod.extractAskUserClarificationAnswers as (r: unknown) => Array<{ questionId: string; answer: string }> | null;
    const detectAvailableModelFamilies = hostMod.detectAvailableModelFamilies as (ctx: Record<string, unknown>, provider?: string) => Promise<number>;
    const isWeakSandbox = hostMod.isWeakSandbox as (agent?: Record<string, unknown>, ctx?: Record<string, unknown>) => boolean;
    const ensureRunGoalDriver = hostMod.ensureRunGoalDriver as (ctx: Record<string, unknown>, agent: Record<string, unknown> | undefined, input: Record<string, unknown>) => Promise<{ driver: string }>;
    const releaseRunGoal = hostMod.releaseRunGoal as (ctx: Record<string, unknown>, agent: Record<string, unknown> | undefined, runId: string) => Promise<boolean>;
    const dispatchFreshSubagent = hostMod.dispatchFreshSubagent as (ctx: Record<string, unknown>, deps: Record<string, unknown>, input: Record<string, unknown>) => Promise<{ activation: unknown }>;
    const runHostAssessmentWorkflow = hostMod.runHostAssessmentWorkflow as (ctx: Record<string, unknown>, deps: Record<string, unknown>, input: Record<string, unknown>) => Promise<{ ok: boolean; errorCode?: string; envelope?: { agentsStarted: number; readOnlyToolCalls: number; readOnlyViolations: number } }>;
    const evaluateToolGuard = hostMod.evaluateToolGuard as (exec: Record<string, unknown>, deps: Record<string, unknown>) => { reason?: string; info?: Record<string, unknown> } | undefined;
    const wrapToolExecution = hostMod.wrapToolExecution as (exec: Record<string, unknown>, next: () => Promise<Record<string, unknown>>, deps: Record<string, unknown>) => Promise<{ isError?: boolean; content?: unknown; error?: { message: string; info: { name: string; code: string } } }>;
    const BerrycodeRuntimeStateCtor = hostMod.BerrycodeRuntimeState as new () => {
      sessionToRun: Map<string, { runId: string; tier: number; workspaceRoot: string }>;
      stores: Map<string, unknown>; childPolicies: Map<string, string>; childToRootSession: Map<string, string>;
      activeBackgroundWriters: Map<string, Set<string>>;
      latchSessionRun: (s: string, r: string, w: string, t: number) => void;
      disposeAllStores: () => void;
    };

    // F-CAP-01: agentPresets.serviceFor unconditionally reading agent.ctx never throws when agent is undefined
    const strictPresetsCtx = {
      get: (k: string) => (k === 'agentPresets' ? { serviceFor: (a: { ctx: Record<string, unknown> }) => a.ctx.gen } : k === 'llm' ? { id: 'root-llm' } : undefined),
    };
    expect(() => probeServiceForAgent(strictPresetsCtx, 'llm', undefined)).not.toThrow();
    expect(probeServiceForAgent(strictPresetsCtx, 'llm', undefined)).toEqual({ id: 'root-llm' });

    // F-CAP-04: ToolExecutionSuccess.value + ContentBlock[] extraction
    expect(extractAskUserClarificationAnswers({
      value: { answers: [{ id: 'Q1', selected: ['Postgres'] }] },
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'Q1', selected: ['Postgres'] }] }) }],
    })).toEqual([{ questionId: 'Q1', answer: 'Postgres' }]);
    expect(extractAskUserClarificationAnswers({
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'Q2', custom: 'Yes' }] }) }],
    })).toEqual([{ questionId: 'Q2', answer: 'Yes' }]);

    // F-CAP-05: detectAvailableModelFamilies uses listProviders() when provider omitted (throws NO_ADAPTER on undefined)
    const multiProvCtx = {
      get: (k: string) => (k === 'llm' ? {
        listProviders: async () => [{ id: 'anthropic' }, { id: 'openai' }],
        listModels: async (p?: string) => {
          if (!p) throw new Error('NO_ADAPTER');
          return p === 'anthropic' ? [{ id: 'claude-sonnet-4' }] : [{ id: 'gpt-5' }];
        },
      } : undefined),
    };
    expect(await detectAvailableModelFamilies(multiProvCtx)).toBe(2);

    // F-CAP-06: isWeakSandbox resolves sandboxPolicy.resolve({ session }).mode
    const wsSandboxCtx = { get: (k: string) => (k === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) } : undefined) };
    expect(isWeakSandbox({ id: 'a1', session: { id: 's1' } }, wsSandboxCtx)).toBe(false);

    // F-CAP-02 & F-CAP-03: 2-arg (session, event) TokenUsage (data.usage + data.stream), tool/call->tool/result, user-question-reply, waterfall next()
    const capListeners = new Map<string, Array<(...a: unknown[]) => unknown>>();
    const capCtx = {
      get: () => undefined,
      on: (ev: string, fn: (...a: unknown[]) => unknown) => { const l = capListeners.get(ev) ?? []; l.push(fn); capListeners.set(ev, l); return () => {}; },
    };
    const clars: unknown[] = [];
    const meter = attachSessionEventMeter(capCtx, {
      resolveRunId: (sid: string) => (sid === 's-cap' ? 'r-cap' : null),
      onClarificationResolved: (r: string, ans: unknown) => clars.push({ r, ans }),
    });
    const emitCap = (ev: string, ...args: unknown[]) => (capListeners.get(ev) ?? []).map((fn) => fn(...args));
    emitCap('session/event', { id: 's-cap' }, { type: 'assistant/attempt', data: { attemptId: 'a1', stream: [{ type: 'text', text: 'hi' }, { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 5 } }] } });
    expect(meter.getUsage('r-cap').totalTokens).toBe(135);
    emitCap('session/event', { id: 'aud-rc5' }, { type: 'tool/call', data: { callId: 'tc-1', name: 'read' } });
    expect(meter.getReadOnlyToolCount('aud-rc5')).toBe(0);
    emitCap('session/event', { id: 'aud-rc5' }, { type: 'tool/result', data: { message: { toolCallId: 'tc-1', isError: false, content: [] } } });
    expect(meter.getReadOnlyToolCount('aud-rc5')).toBe(1);
    emitCap('session/event', { id: 's-cap' }, { type: 'user/message', data: { source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: 'Use strict mode' }] } });
    expect(clars).toHaveLength(1);
    // tools/post-execute waterfall returns next() decision without throwing
    const postDecision = emitCap('tools/post-execute', { name: 'read', agent: { id: 's-cap', session: { id: 's-cap' } } }, { content: [] }, () => ({ additionalContexts: ['ok'] }));
    expect(postDecision).toEqual([{ additionalContexts: ['ok'] }]);
    // tools/result observe-only captures ask_user_question with real agent.session.id
    emitCap('tools/result', { name: 'ask_user_question', agent: { id: 's-cap', session: { id: 's-cap' } } }, { value: { answers: [{ id: 'Q9', selected: ['A'] }] }, content: [{ type: 'text', text: '{}' }] });
    expect(clars).toHaveLength(2);
    meter.dispose();

    // F-GS-01..04: GoalService disarm fallback, followup UserMessage, startActivation real SubagentActivationSpec + childId
    const disarmed: unknown[] = [];
    const disarmedCtx = { get: (k: string) => (k === 'goals' ? { get: () => ({ id: 'g2', revision: 1, status: 'paused' }), pause: () => { throw new Error('already paused'); }, disarm: (a: unknown) => { disarmed.push(a); } } : undefined) };
    const realAg = { id: 's-gs', session: { id: 's-gs', header: { cwd: '/tmp/gs-ws' } }, followup: (m: unknown) => { followups.push(m); } };
    const followups: unknown[] = [];
    expect(await releaseRunGoal(disarmedCtx, realAg, 'r-gs')).toBe(true);
    expect(disarmed).toEqual([realAg]);
    expect(await ensureRunGoalDriver({ get: () => undefined }, realAg, { runId: 'r-gs', objective: 'Obj' })).toEqual({ driver: 'followup' });
    expect((followups[0] as { role: string; content: Array<{ type: string; text: string }> }).role).toBe('user');
    expect(Array.isArray((followups[0] as { content: unknown }).content)).toBe(true);
    const subCalls: Record<string, unknown>[] = [];
    const gsState = new BerrycodeRuntimeStateCtor();
    gsState.latchSessionRun('s-gs', 'r-gs', '/tmp/gs-ws', 3);
    await dispatchFreshSubagent(
      { get: (k: string) => (k === 'subagents' ? { startActivation: async (spec: Record<string, unknown>) => { subCalls.push(spec); return { childId: 'real-child-1' }; } } : undefined) },
      { state: gsState },
      { runId: 'r-gs', unitId: 'U1', phase: 'firefighting', touchedPaths: ['a.ts'], mechanical: false, prompt: 'Fix bug', parentAgent: realAg, readOnly: true },
    );
    expect(subCalls[0]?.provider).toBe('spawn');
    expect(subCalls[0]?.delivery).toBe('caller');
    expect(Array.isArray(subCalls[0]?.prompt)).toBe(true);
    expect(gsState.childPolicies.get('real-child-1')).toBe('readonly');
    expect(gsState.childToRootSession.get('real-child-1')).toBe('s-gs');

    // F-WAG-01..03: WorkflowResult { value, agentsStarted, stopReason } + run.dispose() + 2-arg tool/call->tool/result + subagent_fallback real contract
    const wfWorkDir = makeTempDir('berry-rc5-wag-');
    const wfRepo = initTempGitRepo(wfWorkDir, 'repo');
    const wfState = new BerrycodeRuntimeStateCtor();
    const { SqliteStateStore } = await import('../packages/engines/src/index.js');
    const wfStore = SqliteStateStore.open({ dbPath: ':memory:' });
    wfState.stores.set(wfRepo, wfStore);
    wfState.latchSessionRun('s-wf', 'r-wf', wfRepo, 3);
    wfStore.createRun({ runId: 'r-wf', workspaceRoot: wfRepo, ownerSessionId: 's-wf', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'EXECUTING', originalObjective: 'Test WAG', baseCommitSha: '0'.repeat(40) });
    cleanups.push(() => wfState.disposeAllStores());

    let wfDisposed = false;
    const wfListeners = new Map<string, Array<(...a: unknown[]) => unknown>>();
    const wfCtx = {
      get: (k: string) => (k === 'workflowEngine' ? {
        start: async () => {
          for (const fn of wfListeners.get('session/event') ?? []) {
            fn({ id: 'aud-1' }, { type: 'tool/call', data: { callId: 'w1', name: 'read' } });
            fn({ id: 'aud-1' }, { type: 'tool/result', data: { message: { toolCallId: 'w1', isError: false, content: [] } } });
            fn({ id: 'aud-2' }, { type: 'tool/call', data: { callId: 'w2', name: 'grep' } });
            fn({ id: 'aud-2' }, { type: 'tool/result', data: { message: { toolCallId: 'w2', isError: false, content: [] } } });
          }
          return {
            id: 'wf-real-1',
            result: Promise.resolve({ stopReason: 'completed', agentsStarted: 2, value: { verdict: 'CONTINUE', requirementAudit: [] } }),
            dispose: () => { wfDisposed = true; },
          };
        },
      } : undefined),
      on: (ev: string, fn: (...a: unknown[]) => unknown) => { const l = wfListeners.get(ev) ?? []; l.push(fn); wfListeners.set(ev, l); return () => {}; },
    };
    const wagOk = await runHostAssessmentWorkflow(wfCtx, { state: wfState }, { runId: 'r-wf', workspaceRoot: wfRepo, checkpoint: 'manual', agent: { id: 's-wf', session: { id: 's-wf', header: { cwd: wfRepo } } } });
    expect(wagOk.ok).toBe(true);
    expect(wagOk.envelope?.agentsStarted).toBe(2);
    expect(wagOk.envelope?.readOnlyToolCalls).toBe(2);
    expect(wfDisposed).toBe(true);

    // F-WAG-03: subagent_fallback real contract (maxDepth = parentDepth + 1, ContentBlock[] prompt, awaits activation.result + dispose)
    const fbSpecs: Record<string, unknown>[] = [];
    let fbDisposed = 0;
    const fbListeners = new Map<string, Array<(...a: unknown[]) => unknown>>();
    const fbCtx = {
      get: (k: string) => (k === 'subagents' ? {
        startActivation: async (spec: Record<string, unknown>) => {
          fbSpecs.push(spec);
          const cid = `fb-child-${fbSpecs.length}`;
          for (const fn of fbListeners.get('session/event') ?? []) {
            fn({ id: cid }, { type: 'tool/call', data: { callId: `c-${cid}`, name: 'read' } });
            fn({ id: cid }, { type: 'tool/result', data: { message: { toolCallId: `c-${cid}`, isError: false, content: [] } } });
          }
          return {
            childId: cid,
            result: Promise.resolve({ output: [{ type: 'text', text: JSON.stringify({ verdict: 'CONTINUE', requirementAudit: [] }) }] }),
            dispose: () => { fbDisposed += 1; },
          };
        },
      } : undefined),
      on: (ev: string, fn: (...a: unknown[]) => unknown) => { const l = fbListeners.get(ev) ?? []; l.push(fn); fbListeners.set(ev, l); return () => {}; },
    };
    const fbRes = await runHostAssessmentWorkflow(fbCtx, { state: wfState }, { runId: 'r-wf', workspaceRoot: wfRepo, checkpoint: 'manual', agent: { id: 's-wf', session: { id: 's-wf', header: { cwd: wfRepo, delegationDepth: 0 } } } });
    expect(fbRes.ok).toBe(true);
    expect(fbSpecs).toHaveLength(2);
    expect(fbSpecs[0]?.maxDepth).toBe(1);
    expect(Array.isArray(fbSpecs[0]?.prompt)).toBe(true);
    expect(fbDisposed).toBe(2);

    // F-FW-01..04: Symbol exec.token, ToolErrorInfo strict enumerable keys, ContentBlock[] ToolExecutionFailure, workingDirectory baseDir
    const fwState = new BerrycodeRuntimeStateCtor();
    fwState.latchSessionRun('s-fw', 'r-fw', wfRepo, 2);
    const fwWdCtx = { get: (k: string) => (k === 'workingDirectory' ? { get: () => join(wfRepo, 'src') } : undefined) };
    const symTok = Symbol('dsh.tool.execution');
    const ptyAllow = evaluateToolGuard(
      { token: symTok, callId: 'call-pty-1', name: 'terminal_send', arguments: { sessionId: 'term-42' }, agent: { id: 's-fw', session: { id: 's-fw', header: { cwd: wfRepo } } } },
      { state: fwState, ctx: fwWdCtx, allowPersistentPtyAsWriter: true, gitEngine: {} },
    );
    expect(ptyAllow).toBeUndefined();
    expect(fwState.activeBackgroundWriters.get('r-fw')?.has('pty:term-42')).toBe(true);
    const r1Deny = evaluateToolGuard(
      { token: symTok, callId: 'call-r1', name: 'write', arguments: { file_path: '../../.env' }, agent: { id: 's-fw', session: { id: 's-fw', header: { cwd: wfRepo } } } },
      { state: fwState, ctx: fwWdCtx, gitEngine: {} },
    );
    expect(r1Deny?.info?.name).toBe('BerrycodeFirewallError');
    expect(r1Deny?.info?.code).toBe('FIREWALL_BLOCKED');
    expect(Object.keys(r1Deny!.info!).sort()).toEqual(['code', 'name', 'reason']);
    const failRes = await wrapToolExecution(
      { token: symTok, callId: 'call-bg-1', name: 'bash', arguments: { command: 'echo hi', run_in_background: true }, agent: { id: 's-fw', session: { id: 's-fw', header: { cwd: wfRepo } } } },
      async () => ({ isError: true, content: [{ type: 'text', text: 'inner tool error' }] }),
      {
        state: fwState,
        gitEngine: {
          capturePreDispatchSnapshot: async () => ({ tracked: new Map(), untracked: new Set(), locked: new Map() }),
          reconcilePostDispatch: async () => ({ ok: false, controlPlaneTampered: false, violationCode: 'R4_LOCKED_TEST', detail: 'locked test modified', rolledBackPaths: ['tests/a.test.ts'], changedPaths: [] }),
        },
      },
    );
    expect(failRes.isError).toBe(true);
    expect(Array.isArray(failRes.content)).toBe(true);
    expect((failRes.content as Array<{ type: string; text: string }>)[0]?.text).toContain('inner tool error');
    expect(failRes.error?.info).toEqual({ name: 'BerrycodeFirewallError', code: 'FIREWALL_BLOCKED' });
    expect(fwState.activeBackgroundWriters.get('r-fw')?.has('bg:call-bg-1')).toBe(true);

    // WEB-CLIENT-01..04: strict Cordis Web client context with slots.inject/register, lazy require('react'), useProjection, inputActions
    const clientSource = readFileSync(CLIENT_BUNDLE_PATH, 'utf8');
    const clientEntries: Array<{ id: string; factory: (req: (id: string) => unknown) => LoadedClientModule }> = [];
    const winObj: Record<string, unknown> = { __ModuleLoader__: { load: (e: { id: string; factory: (req: (id: string) => unknown) => LoadedClientModule }) => clientEntries.push(e) } };
    winObj.window = winObj; winObj.self = winObj; winObj.globalThis = winObj;
    new Script(clientSource, { filename: 'client-rc5.js' }).runInContext(createContext(winObj));
    const fakeReact = {
      createElement: (type: string, props: Record<string, unknown> | null, ...children: unknown[]) => ({ $$typeof: Symbol.for('react.element'), type, props, children }),
    };
    const webClient = clientEntries[0]!.factory((id: string) => {
      if (id === 'react') return fakeReact;
      throw new Error(`unexpected require: ${id}`);
    });
    expect(webClient.inject).toEqual(['slots']);
    let registeredComp: ((props?: Record<string, unknown>) => unknown) | undefined;
    let injectedSlotName: string | undefined;
    const strictWebCtx = new Proxy(
      {
        get: (k: string) => (k === 'slots' ? {
          inject: (slot: string, fn: () => void) => { injectedSlotName = slot; fn(); },
          register: (_opts: Record<string, unknown>, comp: (props?: Record<string, unknown>) => unknown) => { registeredComp = comp; },
        } : undefined),
      },
      { get(t, p, r) { if (p === 'conversation' || p === 'ui' || p === 'layout' || p === 'connection') throw new Error(`cannot get property "${String(p)}" without inject`); return Reflect.get(t, p, r); } },
    );
    expect(() => webClient.apply(strictWebCtx as Record<string, unknown>)).not.toThrow();
    expect(injectedSlotName).toBe('conversation.input.dock');
    expect(typeof registeredComp).toBe('function');
    const drafts: string[] = [];
    let submits = 0;
    const reactEl = registeredComp!({
      sessionId: 'web-s1',
      useProjection: (k: string) => (k === 'dsh-berrycode' ? { runId: 'run-web', tier: 3, state: 'EXECUTING', objectiveRevision: 1, workspaceTreeEpoch: 2, activeUnitId: 'U1', provenReqs: 1, totalReqs: 2, staleOracles: 0, assessDue: true } : null),
      inputActions: { setDraft: (t: string) => drafts.push(t), submit: () => { submits += 1; } },
    }) as { $$typeof: symbol; type: string; children: Array<{ type: string; props?: { onClick?: () => void }; children?: unknown[] }> };
    expect(reactEl.$$typeof).toBe(Symbol.for('react.element'));
    expect(reactEl.type).toBe('div');
    const assessBtn = reactEl.children.find((c) => c.type === 'button' && c.children?.[0] === 'Assess');
    expect(assessBtn).toBeDefined();
    assessBtn!.props!.onClick!();
    expect(drafts).toEqual(['/berry assess']);
    expect(submits).toBe(1);
  });

  it('covers W56-01..W56-06 real DSH 0.2.2-rc.5 snapshotJsonValue serialization, Cordis proxy, wrapped chunk usage, GoalView phase, and subagent name reuse', async () => {
    const hostMod = (await import(`${pathToFileURL(HOST_BUNDLE_PATH).href}?w56=${Date.now()}`)) as Record<string, unknown>;
    const evaluateToolGuard = hostMod.evaluateToolGuard as (exec: Record<string, unknown>, deps: Record<string, unknown>) => { reason?: string; info?: Record<string, unknown> } | undefined;
    const evaluateToolPreExecute = hostMod.evaluateToolPreExecute as (exec: Record<string, unknown>, deps: Record<string, unknown>) => Promise<{ kind?: string; reason?: string; info?: Record<string, unknown> } | undefined>;
    const wrapToolExecution = hostMod.wrapToolExecution as (exec: Record<string, unknown>, next: () => Promise<Record<string, unknown>>, deps: Record<string, unknown>) => Promise<{ isError?: boolean; content?: unknown; error?: { message: string; info: Record<string, unknown> } }>;
    const emitProjectionUpdate = hostMod.emitProjectionUpdate as (ctx: Record<string, unknown>, sid: string, summary: unknown, append?: (s: unknown, t: string, d: unknown) => void) => Promise<boolean>;
    const attachSessionEventMeter = hostMod.attachSessionEventMeter as (ctx: Record<string, unknown>, opts: Record<string, unknown>) => { getUsage: (r: string) => { uncachedInput: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number }; dispose: () => void };
    const releaseRunGoal = hostMod.releaseRunGoal as (ctx: Record<string, unknown>, agent: Record<string, unknown> | undefined, runId: string) => Promise<boolean>;
    const runHostAssessmentWorkflow = hostMod.runHostAssessmentWorkflow as (ctx: Record<string, unknown>, deps: Record<string, unknown>, input: Record<string, unknown>) => Promise<{ ok: boolean; errorCode?: string; envelope?: { agentsStarted: number; readOnlyToolCalls: number } }>;
    const runHostPreflightWorkflow = hostMod.runHostPreflightWorkflow as (ctx: Record<string, unknown>, deps: Record<string, unknown>, input: Record<string, unknown>) => Promise<{ ok: boolean; errorCode?: string; agentsStarted: number }>;
    const BerrycodeRuntimeStateCtor = hostMod.BerrycodeRuntimeState as new () => {
      stores: Map<string, unknown>;
      childPolicies: Map<string, string>;
      latchSessionRun: (s: string, r: string, w: string, t: number) => void;
      disposeAllStores: () => void;
    };

    // Exact mirror of real DSH @deepseek-ai/dsh-util-values snapshotJsonValue() contract
    const assertSnapshotJsonValue = (val: unknown): void => {
      if (val === null || typeof val === 'string' || typeof val === 'boolean') return;
      if (typeof val === 'number') {
        if (!Number.isFinite(val)) throw new TypeError('tool result must be losslessly JSON-serializable');
        return;
      }
      if (Array.isArray(val)) {
        if (Reflect.ownKeys(val).length !== val.length + 1) {
          throw new TypeError('tool result must be losslessly JSON-serializable');
        }
        for (const item of val) assertSnapshotJsonValue(item);
        return;
      }
      if (typeof val === 'object') {
        for (const key of Reflect.ownKeys(val)) {
          if (typeof key !== 'string') throw new TypeError('tool result must be losslessly JSON-serializable');
          const desc = Object.getOwnPropertyDescriptor(val, key);
          if (!desc?.enumerable) throw new TypeError('tool result must be losslessly JSON-serializable');
          assertSnapshotJsonValue((val as Record<string, unknown>)[key]);
        }
        return;
      }
      throw new TypeError('tool result must be losslessly JSON-serializable');
    };

    const workDir = makeTempDir('berry-w56-');
    const repoDir = initTempGitRepo(workDir, 'repo');
    const state = new BerrycodeRuntimeStateCtor();
    const { SqliteStateStore } = await import('../packages/engines/src/index.js');
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set(repoDir, store);
    state.latchSessionRun('s-w56', 'r-w56', repoDir, 3);
    store.createRun({ runId: 'r-w56', workspaceRoot: repoDir, ownerSessionId: 's-w56', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'EXECUTING', originalObjective: 'W56 regressions', baseCommitSha: '0'.repeat(40) });
    cleanups.push(() => state.disposeAllStores());

    const realAgent = { id: 's-w56', session: { id: 's-w56', header: { cwd: repoDir, delegationDepth: 0 } } };
    const symTok = Symbol('dsh.tool.execution');

    // W56-01: real DSH denials (tools.guard & tools/pre-execute) carry ONLY plain enumerable JSON keys (no non-enumerable ownKeys)
    state.childPolicies.set('s-w56-ro', 'readonly');
    const roGuard = evaluateToolGuard(
      { token: symTok, callId: 'w56-ro', name: 'write', arguments: { file_path: 'src/app.ts' }, agent: { id: 's-w56-ro', session: { id: 's-w56-ro', header: { cwd: repoDir } } } },
      { state, gitEngine: {} },
    );
    expect(roGuard).toBeDefined();
    expect(Reflect.ownKeys(roGuard!.info!).sort()).toEqual(['code', 'name', 'reason']);
    expect(() => assertSnapshotJsonValue(roGuard!.info)).not.toThrow();

    const r1Pre = await evaluateToolPreExecute(
      { token: symTok, callId: 'w56-r1', name: 'write', arguments: { file_path: '.env' }, agent: realAgent },
      { state, gitEngine: {} },
    );
    expect(r1Pre?.kind).toBe('deny');
    expect(Reflect.ownKeys(r1Pre!.info!).sort()).toEqual(['code', 'name', 'reason']);
    expect(() => assertSnapshotJsonValue(r1Pre!.info)).not.toThrow();

    const extPre = await evaluateToolPreExecute(
      { token: symTok, callId: 'w56-ext', name: 'write', arguments: { file_path: 'src/app.ts' }, agent: realAgent },
      { state, service: { getGuards: () => [{ id: 'custom-w56', evaluate: () => ({ ok: false, violations: [{ code: 'R2_NON_GOAL', path: 'src/app.ts', detail: 'blocked by ext' }] }) }] }, gitEngine: {} },
    );
    expect(extPre?.kind).toBe('deny');
    expect(Reflect.ownKeys(extPre!.info!).sort()).toEqual(['code', 'name', 'reason']);
    expect(() => assertSnapshotJsonValue(extPre!.info)).not.toThrow();

    // W56-02: real DSH wrapToolExecution failures (rollback & CONTROL_PLANE_TAMPERED) return plain undecorated ContentBlock[] (no own 'toString')
    const rbFail = await wrapToolExecution(
      { token: symTok, callId: 'w56-rb', name: 'bash', arguments: { command: 'touch bad' }, agent: realAgent },
      async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }),
      {
        state,
        gitEngine: {
          capturePreDispatchSnapshot: async () => ({ tracked: new Map(), untracked: new Set(), locked: new Map() }),
          reconcilePostDispatch: async () => ({ ok: false, controlPlaneTampered: false, violationCode: 'R4_LOCKED_TEST', detail: 'locked test tampered', rolledBackPaths: ['tests/a.test.ts'], changedPaths: [] }),
        },
      },
    );
    expect(rbFail.isError).toBe(true);
    expect(Array.isArray(rbFail.content)).toBe(true);
    expect(Reflect.ownKeys(rbFail.content as unknown[])).toEqual(['0', 'length']);
    expect(() => assertSnapshotJsonValue(rbFail)).not.toThrow();

    const cpFail = await wrapToolExecution(
      { token: symTok, callId: 'w56-cp', name: 'bash', arguments: { command: 'git config x y' }, agent: realAgent },
      async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }),
      {
        state,
        gitEngine: {
          capturePreDispatchSnapshot: async () => ({ tracked: new Map(), untracked: new Set(), locked: new Map() }),
          reconcilePostDispatch: async () => ({ ok: false, controlPlaneTampered: true, detail: 'git config mutated', rolledBackPaths: [], changedPaths: [] }),
        },
      },
    );
    expect(cpFail.isError).toBe(true);
    expect(cpFail.error?.info?.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(Reflect.ownKeys(cpFail.content as unknown[])).toEqual(['0', 'length']);
    expect(() => assertSnapshotJsonValue(cpFail)).not.toThrow();

    // W56-03: strict Cordis proxy throws on direct ctx.sessionProjections / ctx.agents when uninjected; emitProjectionUpdate uses ctx.get() without falling through ??
    const appended: Array<{ session: unknown; type: string; data: unknown }> = [];
    const strictHeadlessCtx = new Proxy(
      {
        get: (k: string) => (k === 'agents' ? { get: (id: string) => (id === 's-w56' ? realAgent : undefined) } : undefined),
      },
      {
        get(t, p, r) {
          if (p === 'sessionProjections' || p === 'agents') throw new Error(`cannot get property "${String(p)}" without inject`);
          return Reflect.get(t, p, r);
        },
      },
    );
    const sampleSummary = { runId: 'r-w56', tier: 3, state: 'EXECUTING', objectiveRevision: 1, workspaceTreeEpoch: 1, provenReqs: 0, totalReqs: 1, staleOracles: 0 };
    await expect(
      emitProjectionUpdate(strictHeadlessCtx as Record<string, unknown>, 's-w56', sampleSummary, (s, t, d) => { appended.push({ session: s, type: t, data: d }); }),
    ).resolves.toBe(true);
    expect(appended).toEqual([{ session: realAgent.session, type: 'plugin:dsh-berrycode/projection', data: sampleSummary }]);

    const strictNoAgentsCtx = new Proxy(
      { get: () => undefined },
      {
        get(t, p, r) {
          if (p === 'sessionProjections' || p === 'agents') throw new Error(`cannot get property "${String(p)}" without inject`);
          return Reflect.get(t, p, r);
        },
      },
    );
    await expect(emitProjectionUpdate(strictNoAgentsCtx as Record<string, unknown>, 's-w56', sampleSummary)).resolves.toBe(false);

    // W56-04: real DSH assistant/attempt data.stream wraps StreamChunk in { type: 'chunk', time, chunk: { type: 'usage', usage } }
    const capListeners = new Map<string, Array<(...a: unknown[]) => unknown>>();
    const capCtx = {
      get: () => undefined,
      on: (ev: string, fn: (...a: unknown[]) => unknown) => { const l = capListeners.get(ev) ?? []; l.push(fn); capListeners.set(ev, l); return () => {}; },
    };
    const meter = attachSessionEventMeter(capCtx, { resolveRunId: (sid: string) => (sid === 's-w56' ? 'r-w56' : null) });
    for (const fn of capListeners.get('session/event') ?? []) {
      fn(
        { id: 's-w56' },
        {
          type: 'assistant/attempt',
          data: {
            attemptId: 'att-w56-1',
            stream: [
              { type: 'chunk', time: 100, chunk: { type: 'text', text: 'aborted attempt' } },
              { type: 'chunk', time: 101, chunk: { type: 'usage', usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 25, cacheWriteTokens: 10 } } },
            ],
          },
        },
      );
    }
    expect(meter.getUsage('r-w56')).toMatchObject({ uncachedInput: 200, output: 50, cacheRead: 25, cacheWrite: 10, totalTokens: 285 });
    meter.dispose();

    // W56-05: real DSH GoalView exposes `phase` (not `status`); non-active phases skip goals.pause() and call goals.disarm()
    for (const phase of ['paused', 'blocked', 'complete'] as const) {
      const disarmed: unknown[] = [];
      let pauseCalled = false;
      const phaseCtx = {
        get: (k: string) => (k === 'goals' ? {
          get: () => ({ id: `g-${phase}`, revision: 4, phase }),
          pause: () => { pauseCalled = true; throw new Error(`GoalError: cannot pause in phase ${phase}`); },
          disarm: (a: unknown) => { disarmed.push(a); },
        } : undefined),
      };
      expect(await releaseRunGoal(phaseCtx, realAgent, `r-w56-${phase}`)).toBe(true);
      expect(pauseCalled).toBe(false);
      expect(disarmed).toEqual([realAgent]);
    }
    const pausedRefs: unknown[] = [];
    const activePhaseCtx = {
      get: (k: string) => (k === 'goals' ? {
        get: () => ({ id: 'g-active', revision: 2, phase: 'active' }),
        pause: (_a: unknown, ref: unknown) => { pausedRefs.push(ref); },
        disarm: () => {},
      } : undefined),
    };
    expect(await releaseRunGoal(activePhaseCtx, realAgent, 'r-w56-active')).toBe(true);
    expect(pausedRefs).toEqual([{ id: 'g-active', revision: 2 }]);

    // W56-06: real DSH SiblingNameReservations rejects duplicate child names across repeated fallback assessments/preflights
    const reservedNames = new Set<string>();
    let autoSeq = 0;
    const seenSpecs: Record<string, unknown>[] = [];
    const subListeners = new Map<string, Array<(...a: unknown[]) => unknown>>();
    const subCtx = {
      get: (k: string) => (k === 'subagents' ? {
        startActivation: async (spec: Record<string, unknown>) => {
          seenSpecs.push(spec);
          const assignedName = typeof spec.name === 'string' ? spec.name : `agent-${++autoSeq}`;
          if (reservedNames.has(assignedName)) throw new Error('DUPLICATE_AGENT_NAME');
          reservedNames.add(assignedName);
          for (const fn of subListeners.get('session/event') ?? []) {
            fn({ id: assignedName }, { type: 'tool/call', data: { callId: `c-${assignedName}`, name: 'read' } });
            fn({ id: assignedName }, { type: 'tool/result', data: { message: { toolCallId: `c-${assignedName}`, isError: false, content: [] } } });
          }
          const isPre = String(spec.label ?? '').startsWith('Preflight');
          const body = isPre
            ? { codebaseSummary: 'ok', candidateRequirements: [], autoResolvedDecisions: [], blockingQuestions: [] }
            : { verdict: 'CONTINUE', requirementAudit: [] };
          return {
            childId: assignedName,
            result: Promise.resolve({ output: [{ type: 'text', text: JSON.stringify(body) }] }),
            dispose: () => {},
          };
        },
      } : undefined),
      on: (ev: string, fn: (...a: unknown[]) => unknown) => { const l = subListeners.get(ev) ?? []; l.push(fn); subListeners.set(ev, l); return () => {}; },
    };
    const pre1 = await runHostPreflightWorkflow(subCtx, { state }, { runId: 'r-w56', workspaceRoot: repoDir, agent: realAgent });
    const pre2 = await runHostPreflightWorkflow(subCtx, { state }, { runId: 'r-w56', workspaceRoot: repoDir, agent: realAgent });
    expect(pre1.ok).toBe(true);
    expect(pre2.ok).toBe(true);
    expect(pre1.agentsStarted).toBe(3);
    expect(pre2.agentsStarted).toBe(3);

    const ass1 = await runHostAssessmentWorkflow(subCtx, { state }, { runId: 'r-w56', workspaceRoot: repoDir, checkpoint: 'manual', agent: realAgent });
    const ass2 = await runHostAssessmentWorkflow(subCtx, { state }, { runId: 'r-w56', workspaceRoot: repoDir, checkpoint: 'manual', agent: realAgent });
    expect(ass1.ok).toBe(true);
    expect(ass2.ok).toBe(true);
    expect(ass1.envelope?.agentsStarted).toBe(2);
    expect(ass2.envelope?.agentsStarted).toBe(2);
    expect(seenSpecs).toHaveLength(10);
    for (const spec of seenSpecs) {
      expect(spec.name).toBeUndefined();
      expect(typeof spec.label).toBe('string');
      expect((spec.label as string).length).toBeGreaterThan(0);
    }
  });
});
