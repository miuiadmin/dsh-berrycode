import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script, createContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';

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
    expect(clientMod.inject).toEqual([
      '@deepseek-ai/dsh-client-connection',
      '@deepseek-ai/dsh-client-ui-conversation',
      '@deepseek-ai/dsh-client-ui-layout',
    ]);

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
        const auditorCount = meta.name.includes('preflight') ? 3 : 2;

        // Emit REAL DSH 0.2.2-rc.5 wrapped `{ agent }` events with ONLY nested `session: { id }`
        for (let i = 1; i <= auditorCount; i += 1) {
          const childAgent = {
            id: `${wfId}-auditor-${i}`,
            parentId,
            session: { id: `${wfId}-auditor-sess-${i}`, header: { cwd: repoDir } },
          };
          await emit('agent/created', { agent: childAgent });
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
    })) as { readonly kind?: string; readonly info?: { readonly code?: string; readonly policy?: string } } | undefined;
    expect(roDeny?.kind).toBe('deny');
    expect(roDeny?.info?.code).toBe('FIREWALL_BLOCKED');
    expect(roDeny?.info?.policy).toBe('readonly');

    // 6) workflow-assess-gate.ts rc.5 compatibility: wrapped `{ agent }` auditors + nested `session.id`
    const preflightRes = await hostMod.runHostPreflightWorkflow(
      ctx,
      { state: retained },
      { runId: binding!.runId, workspaceRoot: repoDir, agent: rootAgent },
    );
    expect(preflightRes.ok).toBe(true);
    expect(preflightRes.agentsStarted).toBe(3);
    for (let i = 1; i <= 3; i += 1) {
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

describe('Suite 4: Release v0.1.1 Version & Semver Prerelease Range Consistency', () => {
  it('verifies version === "0.1.1" across dsh-host, cli, and all 3 extensions, and engines.dsh strictly satisfies 0.2.2-rc.5', () => {
    const manifestRelPaths = [
      'packages/dsh-host/package.json',
      'packages/cli/package.json',
      'extensions/dsh-berrycode-cockpit/package.json',
      'extensions/dsh-berrycode-mutator/package.json',
      'extensions/dsh-berrycode-parallel/package.json',
    ] as const;

    const manifests = new Map<string, Record<string, unknown>>();
    for (const relPath of manifestRelPaths) {
      const fullPath = join(REPO_ROOT, relPath);
      expect(existsSync(fullPath), `${relPath} must exist`).toBe(true);
      const pkg = JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
      expect(pkg.version, `${relPath} version must be 0.1.1`).toBe('0.1.1');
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
