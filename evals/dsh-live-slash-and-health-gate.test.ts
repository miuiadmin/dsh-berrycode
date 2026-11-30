import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script, createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DSH_HOST_DIR = join(REPO_ROOT, 'packages', 'dsh-host');
const HOST_LIB_INDEX = join(DSH_HOST_DIR, 'lib', 'index.js');
const HOST_LIB_CLIENT = join(DSH_HOST_DIR, 'lib', 'client.js');
const CHECK_DOCS_SCRIPT = join(REPO_ROOT, 'evals', 'fixtures', 'check-docs.mjs');

interface BundledHostExports {
  readonly name: unknown;
  readonly inject: unknown;
  readonly provide: unknown;
  readonly apply: unknown;
}

interface MockReactElement {
  readonly $$typeof: 'react.element';
  readonly type: string;
  readonly props: Record<string, unknown> | null;
  readonly children: readonly unknown[];
}

interface ClassicClientExports {
  readonly name: string;
  readonly inject: readonly string[];
  readonly DOCK_SLOT_NAME: string;
  readonly PROJECTION_KEY: string;
  readonly BerryDock: (props?: Record<string, unknown>) => MockReactElement | null;
  readonly apply: (ctx: Record<string, unknown>) => void;
  readonly shouldRenderBerryDock: (projection: unknown) => boolean;
  readonly formatDockStatusText: (projection: Record<string, unknown>) => string;
  readonly buildDockViewModel: (projection: unknown) => Record<string, unknown> | null;
}

interface CommandResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

function detectInstalledDshVersion(): string | null {
  try {
    const out = execFileSync('dsh', ['--version'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: Math.round(harnessBudget(10000)),
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function runCommand(
  cmd: string,
  args: readonly string[],
  opts: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number } = {},
): CommandResult {
  const res = spawnSync(cmd, [...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 20_000,
  });
  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    ...(res.error ? { error: res.error } : {}),
  };
}

function assertCleanDshSlashRun(label: string, result: CommandResult): readonly Record<string, unknown>[] {
  expect(result.error, `${label}: spawn error`).toBeUndefined();
  expect(result.signal, `${label}: unexpected signal`).toBeNull();

  const combined = `${result.stdout}\n${result.stderr}`;
  expect(combined, `${label}: plugin failed to activate`).not.toMatch(/did not activate/i);
  expect(combined, `${label}: TypeError in output`).not.toMatch(/\bTypeError\b/);
  expect(combined, `${label}: property access crash`).not.toMatch(/cannot get property/i);
  expect(combined, `${label}: missing module error`).not.toMatch(/ERR_MODULE_NOT_FOUND/i);
  expect(combined, `${label}: unresolved package/module`).not.toMatch(/Cannot find (?:package|module)/i);
  expect(combined, `${label}: invalid dsh.client metadata`).not.toMatch(/non-object dsh\.client/i);

  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  expect(lines.length, `${label}: expected JSONL events on stdout, got:\n${combined}`).toBeGreaterThanOrEqual(2);

  const events = lines.map((line, idx) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(`${label}: line ${idx + 1} is not valid JSON (${String(err)}): ${line}`);
    }
    expect(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)).toBe(true);
    const obj = parsed as Record<string, unknown>;
    expect(typeof obj.type, `${label}: event[${idx}].type must be a string`).toBe('string');
    return obj;
  });

  const sessionEvent = events.find((ev) => ev.type === 'session');
  expect(sessionEvent, `${label}: missing type="session" JSONL event`).toBeDefined();
  expect(typeof sessionEvent?.sessionId).toBe('string');
  expect((sessionEvent?.sessionId as string).length).toBeGreaterThan(0);
  expect(typeof sessionEvent?.cwd).toBe('string');

  const statusEvent = events.find((ev) => ev.type === 'status');
  const finalEvent = events.find((ev) => ev.type === 'final');
  expect(
    statusEvent !== undefined || finalEvent !== undefined,
    `${label}: expected lifecycle "status" or "final" JSONL event`,
  ).toBe(true);
  if (finalEvent?.sessionId !== undefined) {
    expect(finalEvent.sessionId).toBe(sessionEvent?.sessionId);
  }

  return events;
}

function isMockReactElement(node: unknown): node is MockReactElement {
  return typeof node === 'object' && node !== null && (node as { $$typeof?: unknown }).$$typeof === 'react.element';
}

function findReactElements(root: unknown, predicate: (el: MockReactElement) => boolean): MockReactElement[] {
  const matches: MockReactElement[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isMockReactElement(node)) return;
    if (predicate(node)) matches.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return matches;
}

function collectReactStrings(root: unknown): string[] {
  const out: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === 'string') {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isMockReactElement(node)) return;
    if (node.props) {
      for (const [k, v] of Object.entries(node.props)) {
        if (k === 'style' || typeof v !== 'string') continue;
        out.push(v);
      }
    }
    for (const child of node.children) visit(child);
  };
  visit(root);
  return out;
}

describe('DSH Live Slash-Command, Curia Health Gate, and Browser Zero-Node-Global Contracts', () => {
  it(
    'Test 1: verifies packages/dsh-host/lib/index.js exports and runs live DSH 0.2.2-rc.5 hermetic slash-command smoke when dsh is installed',
    async () => {
      // Portable contract check (always executes, including on Linux CI without dsh installed)
      expect(existsSync(HOST_LIB_INDEX), 'packages/dsh-host/lib/index.js must exist').toBe(true);
      const hostExports = (await import(
        `${pathToFileURL(HOST_LIB_INDEX).href}?slash-gate=${Date.now()}`
      )) as BundledHostExports;

      expect(hostExports.name).toBe('dsh-berrycode');
      expect(Array.isArray(hostExports.inject)).toBe(true);
      expect(hostExports.inject).toEqual(['agents', 'tools']);
      expect(Array.isArray(hostExports.provide)).toBe(true);
      expect(hostExports.provide).toEqual(['berrycode']);
      expect(typeof hostExports.apply).toBe('function');

      const dshVersion = detectInstalledDshVersion();
      if (dshVersion === null) {
        return;
      }

      const tmpRoot = mkdtempSync(join(tmpdir(), 'berry-dsh-slash-smoke-'));
      const tmpPack = join(tmpRoot, 'pack');
      const tmpDshHome = join(tmpRoot, 'dsh-home');
      mkdirSync(tmpPack, { recursive: true });
      mkdirSync(tmpDshHome, { recursive: true });

      const profileName = `berry-slash-smoke-${randomBytes(4).toString('hex')}`;
      const isolatedEnv: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: tmpDshHome };
      // Keep headless smoke strictly offline & deterministic even if caller exports an API key
      delete isolatedEnv.DEEPSEEK_API_KEY;

      try {
        // 1. Pack packages/dsh-host with --ignore-scripts (zero build lock contention)
        const packRes = runCommand(
          'npm',
          ['pack', '--pack-destination', tmpPack, '--ignore-scripts'],
          { cwd: DSH_HOST_DIR, timeoutMs: 20_000 },
        );
        expect(packRes.error).toBeUndefined();
        expect(packRes.status, `npm pack failed:\n${packRes.stdout}\n${packRes.stderr}`).toBe(0);

        const tgzName = readdirSync(tmpPack).find((f) => f.endsWith('.tgz'));
        expect(tgzName, 'npm pack must produce a .tgz archive').toBeDefined();
        const tgzPath = join(tmpPack, tgzName!);
        expect(existsSync(tgzPath)).toBe(true);

        // 2. Create completely isolated ephemeral headless profile under tmpDshHome
        const initProfile = runCommand(
          'dsh',
          ['--profile', profileName, '--from-default-profile', 'headless', '--dump-config'],
          { env: isolatedEnv, timeoutMs: 25_000 },
        );
        expect(initProfile.error).toBeUndefined();
        expect(initProfile.status, `profile init failed:\n${initProfile.stderr}`).toBe(0);
        expect(existsSync(join(tmpDshHome, 'profiles', profileName))).toBe(true);
        expect(existsSync(join(homedir(), '.dsh', 'profiles', profileName))).toBe(false);

        // 3. Install packed file:<tgz> into the isolated profile
        const installRes = runCommand(
          'dsh',
          ['plugin', '--profile', profileName, 'add', `file:${tgzPath}`],
          { env: isolatedEnv, timeoutMs: 25_000 },
        );
        expect(installRes.error).toBeUndefined();
        expect(installRes.status, `dsh plugin add failed:\n${installRes.stdout}\n${installRes.stderr}`).toBe(0);

        // 4. Verify --dump-config contains dsh-berrycode with zero activation/client errors
        const dumpRes = runCommand(
          'dsh',
          ['--profile', profileName, '--dump-config'],
          { env: isolatedEnv, timeoutMs: 20_000 },
        );
        expect(dumpRes.error).toBeUndefined();
        expect(dumpRes.status, `dsh --dump-config failed:\n${dumpRes.stderr}`).toBe(0);
        expect(dumpRes.stdout).toContain('dsh-berrycode');
        const dumpCombined = `${dumpRes.stdout}\n${dumpRes.stderr}`;
        expect(dumpCombined).not.toMatch(/did not activate|\bTypeError\b|cannot get property|ERR_MODULE_NOT_FOUND/i);

        // 5. Execute real `/berry status` in headless --json mode
        const statusRun = runCommand(
          'dsh',
          ['--profile', profileName, '--approval-policy', 'never', '--json', '/berry status'],
          { env: isolatedEnv, timeoutMs: 25_000 },
        );
        assertCleanDshSlashRun('/berry status', statusRun);

        // Zero $DSH_HOME/berrycode/repos/ DB created on `/berry status`
        expect(existsSync(join(tmpDshHome, 'berrycode', 'repos'))).toBe(false);
        expect(existsSync(join(tmpDshHome, 'berrycode'))).toBe(false);

        // 6. Execute real `/berry selftest` in headless --json mode
        const selftestRun = runCommand(
          'dsh',
          ['--profile', profileName, '--approval-policy', 'never', '--json', '/berry selftest'],
          { env: isolatedEnv, timeoutMs: 25_000 },
        );
        assertCleanDshSlashRun('/berry selftest', selftestRun);

        // Confirm real ~/.dsh/profiles/ was never touched
        expect(existsSync(join(homedir(), '.dsh', 'profiles', profileName))).toBe(false);
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true });
        const leakedProfile = join(homedir(), '.dsh', 'profiles', profileName);
        if (existsSync(leakedProfile)) {
          rmSync(leakedProfile, { recursive: true, force: true });
        }
      }
  }, Math.round(harnessBudget(45000)));

  it('Test 2: enforces Curia 2.7.0 zero-health-warning gate (check-docs.mjs --health and --strict)', () => {
    expect(existsSync(CHECK_DOCS_SCRIPT), 'check-docs.mjs must exist').toBe(true);
    const hasPrivateCuria = existsSync(join(REPO_ROOT, '.agents'));

    if (hasPrivateCuria) {
      const health = runCommand(process.execPath, [CHECK_DOCS_SCRIPT, '--health'], { timeoutMs: 15_000 });
      expect(health.error).toBeUndefined();
      expect(health.status, `check-docs --health failed:\n${health.stdout}\n${health.stderr}`).toBe(0);
      expect(health.stderr).toBe('');
      expect(health.stdout).toContain('上游载荷：10/10 齐全');
      expect(health.stdout).toContain('CLAUDE.md=symlink-ok');
      expect(health.stdout).toContain('.claude/skills=symlink-ok');
      expect(health.stdout).toContain('.codex/skills=symlink-ok');
      expect(`${health.stdout}\n${health.stderr}`).not.toContain('根 README.md 提醒');
    }

    const strictArgs = hasPrivateCuria
      ? [CHECK_DOCS_SCRIPT, '--strict']
      : [CHECK_DOCS_SCRIPT, '--strict', 'README.md', 'README.en.md', 'docs/ARCHITECTURE.md', 'docs/ULTRACODE_SPEC.md', 'examples/README.md'];
    const strict = runCommand(process.execPath, strictArgs, { timeoutMs: 15_000 });
    expect(strict.error).toBeUndefined();
    expect(strict.status, `check-docs --strict failed:\n${strict.stdout}\n${strict.stderr}`).toBe(0);
    expect(strict.stderr).toBe('');
    expect(strict.stdout).toContain('告警 0 条');
  });

  it('Test 3: verifies classic browser client bundle has zero node: specifiers or Node globals and renders BerryDock in a stripped node:vm context', () => {
    expect(existsSync(HOST_LIB_CLIENT), 'packages/dsh-host/lib/client.js must exist').toBe(true);
    const source = readFileSync(HOST_LIB_CLIENT, 'utf8');
    expect(source.length).toBeGreaterThan(0);

    // 1. Static zero-Node-specifier & zero-bare-Node-global audit
    expect(source).not.toMatch(/["']node:/);
    expect(source).not.toMatch(/\bnode:[a-z0-9_/-]+/i);
    expect(source).not.toMatch(/\bBuffer\./);
    expect(source).not.toMatch(/\bprocess\.env\b/);
    expect(source).not.toMatch(/\bprocess\.(?:cwd|argv|versions|platform|exit|nextTick)\b/);
    expect(source).not.toMatch(/\bglobal\./);
    expect(source).not.toMatch(/\b(?:__dirname|__filename)\b/);
    expect(source.startsWith('window.__ModuleLoader__.load(')).toBe(true);

    // 2. Completely stripped node:vm browser context: ONLY `window` (no process, no Buffer, no global, no require)
    const registeredModules: Array<{
      readonly id: string;
      readonly factory: (req: (id: string) => unknown) => ClassicClientExports;
    }> = [];
    const strippedWindow = {
      __ModuleLoader__: {
        load(entry: { readonly id: string; readonly factory: (req: (id: string) => unknown) => ClassicClientExports }) {
          registeredModules.push(entry);
        },
      },
    };
    const strippedSandbox = createContext({ window: strippedWindow });

    // Confirm the VM realm genuinely lacks all Node globals
    const realmAudit = runInContext(
      `({
        hasWindow: typeof window === 'object' && window !== null,
        hasProcess: typeof process !== 'undefined',
        hasBuffer: typeof Buffer !== 'undefined',
        hasGlobal: typeof global !== 'undefined',
        hasRequire: typeof require !== 'undefined',
        hasModule: typeof module !== 'undefined',
        hasExports: typeof exports !== 'undefined',
      })`,
      strippedSandbox,
    ) as Readonly<Record<string, boolean>>;
    expect(realmAudit).toEqual({
      hasWindow: true,
      hasProcess: false,
      hasBuffer: false,
      hasGlobal: false,
      hasRequire: false,
      hasModule: false,
      hasExports: false,
    });

    // Execute classic bundle inside stripped VM context
    const script = new Script(source, { filename: 'packages/dsh-host/lib/client.js' });
    expect(() => script.runInContext(strippedSandbox)).not.toThrow();
    expect(registeredModules).toHaveLength(1);
    expect(registeredModules[0]?.id).toBe('dsh-berrycode');

    const mockReact = {
      createElement(type: string, props: Record<string, unknown> | null, ...children: unknown[]): MockReactElement {
        return { $$typeof: 'react.element', type, props, children };
      },
    };
    const requiredIds: string[] = [];
    const clientMod = registeredModules[0]!.factory((id: string) => {
      requiredIds.push(id);
      if (id === 'react') return mockReact;
      throw new Error(`Unexpected external require("${id}") in browser client bundle`);
    });

    expect(clientMod.name).toBe('dsh-berrycode-client');
    expect(clientMod.inject).toEqual(['slots']);
    expect(clientMod.DOCK_SLOT_NAME).toBe('conversation.input.dock');
    expect(clientMod.PROJECTION_KEY).toBe('dsh-berrycode');
    expect(typeof clientMod.BerryDock).toBe('function');
    expect(typeof clientMod.apply).toBe('function');

    // 3. Mount via slots.inject + slots.register and verify BerryDock renders cleanly
    const registeredSlots: Array<{ readonly meta: Record<string, unknown>; readonly component: ClassicClientExports['BerryDock'] }> = [];
    clientMod.apply({
      get: (key: string) =>
        key === 'slots'
          ? {
              inject: (slotName: string, mount: () => void) => {
                expect(slotName).toBe('conversation.input.dock');
                mount();
              },
              register: (meta: Record<string, unknown>, component: ClassicClientExports['BerryDock']) => {
                registeredSlots.push({ meta, component });
                return () => {};
              },
            }
          : undefined,
    });

    expect(registeredSlots).toHaveLength(1);
    expect(registeredSlots[0]?.meta).toEqual({
      name: 'conversation.input.dock',
      id: 'dsh-berrycode-dock',
      order: 20,
    });
    const BerryDock = registeredSlots[0]!.component;
    expect(BerryDock).toBe(clientMod.BerryDock);

    // Silent states return null
    expect(BerryDock(undefined)).toBeNull();
    expect(BerryDock({ useProjection: () => null })).toBeNull();
    expect(
      BerryDock({
        useProjection: () => ({
          runId: 'run-t0',
          tier: 0,
          state: 'EXECUTING',
          objectiveRevision: 1,
          workspaceTreeEpoch: 1,
          provenReqs: 0,
          totalReqs: 1,
          staleOracles: 0,
        }),
      }),
    ).toBeNull();
    expect(
      BerryDock({
        useProjection: () => ({
          runId: 'run-idle',
          tier: 3,
          state: 'IDLE',
          objectiveRevision: 2,
          workspaceTreeEpoch: 3,
          provenReqs: 3,
          totalReqs: 3,
          staleOracles: 0,
        }),
      }),
    ).toBeNull();

    // Active VERIFYING state renders full dock + Pause/Assess/Status buttons
    const dispatched: Array<{ readonly op: 'setDraft' | 'submit'; readonly cmd?: string }> = [];
    const verifyingTree = BerryDock({
      useProjection: (key: string) =>
        key === 'dsh-berrycode'
          ? {
              runId: 'run-vm-verify',
              tier: 3,
              state: 'VERIFYING',
              objectiveRevision: 2,
              workspaceTreeEpoch: 5,
              activeUnitId: 'U-42',
              provenReqs: 3,
              totalReqs: 4,
              staleOracles: 1,
              assessDue: true,
            }
          : null,
      inputActions: {
        setDraft: (cmd: string) => dispatched.push({ op: 'setDraft', cmd }),
        submit: () => dispatched.push({ op: 'submit' }),
      },
    });

    expect(verifyingTree).not.toBeNull();
    expect(verifyingTree!.$$typeof).toBe('react.element');
    expect(verifyingTree!.type).toBe('div');
    expect(verifyingTree!.props?.['data-berrycode-dock']).toBe('true');
    expect(verifyingTree!.props?.['data-run-id']).toBe('run-vm-verify');
    expect(verifyingTree!.props?.['data-tone']).toBe('verifying');

    const spans = findReactElements(verifyingTree, (el) => el.type === 'span');
    expect(spans.map((s) => s.children[0])).toEqual([
      'Berry T3',
      'T3 · VERIFYING · r2/e5 · req 3/4 · unit U-42 · stale 1 · assess due',
    ]);

    const buttons = findReactElements(verifyingTree, (el) => el.type === 'button');
    expect(buttons.map((b) => b.children[0])).toEqual(['Pause', 'Assess', 'Status']);
    for (const btn of buttons) {
      (btn.props?.onClick as () => void)();
    }
    expect(dispatched).toEqual([
      { op: 'setDraft', cmd: '/berry pause' },
      { op: 'submit' },
      { op: 'setDraft', cmd: '/berry assess' },
      { op: 'submit' },
      { op: 'setDraft', cmd: '/berry status' },
      { op: 'submit' },
    ]);

    // PAUSED state sanitizes ANSI & HTML tags and exposes Resume + Status
    const pausedTree = BerryDock({
      useProjection: () => ({
        runId: 'run-vm-\x1b[31m<script>x</script>\x1b[0m',
        tier: 2,
        state: 'PAUSED',
        objectiveRevision: 1,
        workspaceTreeEpoch: 2,
        activeUnitId: 'U-1',
        provenReqs: 1,
        totalReqs: 2,
        staleOracles: 0,
        pauseReason: 'MANUAL\r\n<b>stop</b>\x1b[33m!\x1b[0m',
      }),
    });
    expect(pausedTree).not.toBeNull();
    expect(pausedTree!.props?.['data-tone']).toBe('paused');
    for (const text of collectReactStrings(pausedTree)) {
      expect(text).not.toMatch(/[<>]|\x1b|[\r\n]/);
    }
    expect(findReactElements(pausedTree, (el) => el.type === 'button').map((b) => b.children[0])).toEqual([
      'Resume',
      'Status',
    ]);

    // Only 'react' was ever required in the stripped browser VM
    expect(new Set(requiredIds)).toEqual(new Set(['react']));
  });
});
