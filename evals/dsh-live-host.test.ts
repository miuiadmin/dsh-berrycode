import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

function loadClassicClientBundle<T>(bundlePath: string): T {
  let loaded: { readonly id: string; readonly factory: (req: (id: string) => unknown) => T } | undefined;
  runInNewContext(readFileSync(bundlePath, 'utf8'), {
    window: { __ModuleLoader__: { load(entry: typeof loaded) { loaded = entry; } } },
  });
  expect(loaded?.id).toBe('dsh-berrycode');
  return loaded!.factory(() => { throw new Error('unexpected external require'); });
}

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DSH_HOST_DIR = join(REPO_ROOT, 'packages', 'dsh-host');
const PKG_JSON_PATH = join(DSH_HOST_DIR, 'package.json');
const PATCH_YML_PATH = join(DSH_HOST_DIR, 'cordis.patch.yml');
const LIB_INDEX_PATH = join(DSH_HOST_DIR, 'lib', 'index.js');
const LIB_CLIENT_PATH = join(DSH_HOST_DIR, 'lib', 'client.js');

const VALID_JSON_SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);

interface DshHostManifest {
  readonly name?: string;
  readonly main?: string;
  readonly engines?: Readonly<Record<string, string>>;
  readonly exports?: Readonly<Record<string, unknown>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly dsh?: {
    readonly bundle?: unknown;
    readonly client?: unknown;
  };
}

interface CapturedToolRegistration {
  readonly def: {
    readonly name?: unknown;
    readonly description?: unknown;
    readonly parameters?: unknown;
    readonly output?: unknown;
    readonly when?: unknown;
    readonly execute?: unknown;
  };
  readonly options?: {
    readonly when?: unknown;
  };
}

interface BundledHostModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly provide: readonly string[];
  readonly HMR_RETAINER_SYMBOL?: symbol;
  readonly apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => unknown;
}

interface BundledClientModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly DOCK_SLOT_NAME: string;
  readonly PROJECTION_KEY: string;
  readonly apply: (ctx: Record<string, unknown>) => void;
  readonly shouldRenderBerryDock: (projection: unknown) => boolean;
  readonly formatDockStatusText: (projection: Record<string, unknown>) => string;
  readonly buildDockViewModel: (projection: unknown) => Record<string, unknown> | null;
}

function detectDshVersion(): string | null {
  try {
    const out = execFileSync('dsh', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: Math.round(harnessBudget(10000)),
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

const DSH_VERSION = detectDshVersion();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertValidJsonSchemaNode(node: unknown, label: string): void {
  expect(isPlainObject(node), `${label} must be a JSON Schema object`).toBe(true);
  const schema = node as Record<string, unknown>;
  expect(typeof schema.type, `${label}.type must be a string`).toBe('string');
  expect(VALID_JSON_SCHEMA_TYPES.has(String(schema.type)), `${label}.type=${String(schema.type)} invalid`).toBe(true);

  if (schema.enum !== undefined) {
    expect(Array.isArray(schema.enum), `${label}.enum must be an array`).toBe(true);
    expect((schema.enum as unknown[]).length, `${label}.enum must be non-empty`).toBeGreaterThan(0);
  }

  if (schema.type === 'array') {
    expect(isPlainObject(schema.items), `${label} array schema must declare items`).toBe(true);
    assertValidJsonSchemaNode(schema.items, `${label}.items`);
  }

  if (schema.type === 'object') {
    expect(isPlainObject(schema.properties), `${label} object schema must declare properties`).toBe(true);
    const props = schema.properties as Record<string, unknown>;
    expect(Object.keys(props).length, `${label}.properties must be non-empty`).toBeGreaterThan(0);
    for (const [propKey, propSchema] of Object.entries(props)) {
      assertValidJsonSchemaNode(propSchema, `${label}.properties.${propKey}`);
    }
  }
}

function createValidatorMockHost() {
  const provided = new Map<string, unknown>();
  const toolRegistrations: CapturedToolRegistration[] = [];
  const commandDefs: Array<Record<string, unknown>> = [];
  const promptContexts: Array<Record<string, unknown>> = [];
  const effectCleanups: Array<() => void> = [];

  const services: Record<string, unknown> = {
    agents: {
      get: () => undefined,
      list: () => [],
      bySession: () => undefined,
    },
    tools: {
      register: (def: CapturedToolRegistration['def'], options?: CapturedToolRegistration['options']) => {
        toolRegistrations.push({ def, options });
        return () => {};
      },
      guard: () => () => {},
      get: () => undefined,
    },
    systemPrompt: {
      context: (spec: Record<string, unknown>) => {
        promptContexts.push(spec);
        return () => {};
      },
    },
    commands: {
      register: (def: Record<string, unknown>) => {
        commandDefs.push(def);
        return () => {};
      },
    },
  };

  const ctx: Record<string, unknown> = {
    ...services,
    get: (svcName: string) => services[svcName],
    provide: (svcName: string, value: unknown) => {
      provided.set(svcName, value);
    },
    inject: (deps: readonly string[], callback: (subCtx: Record<string, unknown>) => void) => {
      if (deps.every((dep) => dep in services)) {
        callback(ctx);
      }
      return () => {};
    },
    on: () => () => {},
    plugin: () => undefined,
    effect: (fn: () => (() => void) | void) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      return () => {};
    },
  };

  return {
    ctx,
    provided,
    toolRegistrations,
    commandDefs,
    promptContexts,
    dispose: () => {
      while (effectCleanups.length > 0) {
        effectCleanups.pop()?.();
      }
    },
  };
}

function countDshBerrycodeNodes(dumpYaml: string): { readonly idCount: number; readonly nameCount: number } {
  const idMatches = dumpYaml.match(/^\s*-\s+id:\s*['"]?dsh-berrycode['"]?\s*$/gm) ?? [];
  const nameMatches = dumpYaml.match(/^\s*name:\s*['"]?dsh-berrycode['"]?\s*$/gm) ?? [];
  return { idCount: idMatches.length, nameCount: nameMatches.length };
}

function runDsh(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 30_000,
): { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly error?: Error } {
  const res = spawnSync('dsh', [...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    ...(res.error ? { error: res.error } : {}),
  };
}

describe('DSH 0.2.2-rc.5 built bundle & dsh-tools contract (portable)', () => {
  it('verifies packages/dsh-host manifest (dsh.bundle, dsh.client web object, exports, zero runtime workspace:*) and built artifacts', () => {
    expect(existsSync(PKG_JSON_PATH)).toBe(true);
    expect(existsSync(PATCH_YML_PATH)).toBe(true);
    expect(existsSync(LIB_INDEX_PATH)).toBe(true);
    expect(existsSync(LIB_CLIENT_PATH)).toBe(true);

    const pkg = JSON.parse(readFileSync(PKG_JSON_PATH, 'utf8')) as DshHostManifest;
    expect(pkg.name).toBe('dsh-berrycode');
    expect(pkg.main).toBe('./lib/index.js');
    expect(pkg.exports?.['.']).toBe('./lib/index.js');
    expect(pkg.exports?.['./client']).toBe('./lib/client.js');
    expect(typeof pkg.engines?.dsh).toBe('string');
    expect((pkg.engines?.dsh ?? '').length).toBeGreaterThan(0);

    // dsh.bundle + cordis.patch.yml
    expect(isPlainObject(pkg.dsh?.bundle)).toBe(true);
    expect((pkg.dsh?.bundle as Record<string, unknown>).patch).toBe('./cordis.patch.yml');
    const patchYml = readFileSync(PATCH_YML_PATH, 'utf8');
    expect(countDshBerrycodeNodes(patchYml)).toEqual({ idCount: 1, nameCount: 1 });

    // dsh.client must be a non-null plain object with platform: "web" (prevents Web profile non-object dsh.client error)
    expect(isPlainObject(pkg.dsh?.client)).toBe(true);
    const clientMeta = pkg.dsh?.client as Record<string, unknown>;
    expect(clientMeta.platform).toBe('web');
    expect(Array.isArray(clientMeta.inject)).toBe(true);
    expect((clientMeta.inject as unknown[]).length).toBeGreaterThan(0);
    for (const dep of clientMeta.inject as unknown[]) {
      expect(typeof dep).toBe('string');
      expect((dep as string).length).toBeGreaterThan(0);
    }

    // Zero runtime workspace:* dependencies
    const runtimeWorkspaceDeps = Object.entries(pkg.dependencies ?? {}).filter(([, spec]) =>
      spec.startsWith('workspace:'),
    );
    expect(runtimeWorkspaceDeps).toEqual([]);

    // Built ESM bundles contain zero unresolved @berrycode/* imports
    const unresolvedWorkspaceRe = /(?:from|import|require)\s*\(?["']@berrycode\/[^"']+["']\)?/g;
    expect(readFileSync(LIB_INDEX_PATH, 'utf8').match(unresolvedWorkspaceRe)).toBeNull();
    expect(readFileSync(LIB_CLIENT_PATH, 'utf8').match(unresolvedWorkspaceRe)).toBeNull();
  });

  it('verifies built lib/index.js exports and live DSH 0.2.2-rc.5 dsh-tools validator contract (output, 2-arg when, rich parameters.properties)', async () => {
    const mod = (await import(`${pathToFileURL(LIB_INDEX_PATH).href}?live-host-check=${Date.now()}`)) as BundledHostModule;

    expect(mod.name).toBe('dsh-berrycode');
    expect(mod.inject).toEqual(['agents', 'tools']);
    expect(mod.provide).toEqual(['berrycode']);
    expect(typeof mod.apply).toBe('function');

    const host = createValidatorMockHost();
    try {
      // 该宿主模拟有斜杠命令通道的部署（Web/Desktop）：显式关闭自举入口，断言其 schema 不含 action=start。
      const svc = mod.apply(host.ctx, { bootstrapPlanTool: 'never' });
      expect(svc).toBeDefined();
      expect(host.provided.get('berrycode')).toBe(svc);

      // Exactly 3 latched BerryCode tools registered
      expect(host.toolRegistrations.map((r) => r.def.name)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

      for (const { def, options } of host.toolRegistrations) {
        const toolName = String(def.name);
        expect(typeof def.description).toBe('string');
        expect((def.description as string).length).toBeGreaterThan(0);
        expect(typeof def.execute).toBe('function');

        // 1. Live DSH 0.2.2-rc.5 dsh-tools requires output: { schema, render }
        expect(isPlainObject(def.output), `${toolName}.output must be an object`).toBe(true);
        const output = def.output as { readonly schema?: unknown; readonly render?: unknown };
        expect(isPlainObject(output.schema), `${toolName}.output.schema must be an object`).toBe(true);
        assertValidJsonSchemaNode(output.schema, `${toolName}.output.schema`);
        expect((output.schema as Record<string, unknown>).type).toBe('object');
        expect((output.schema as { readonly required?: unknown }).required).toContain('content');
        expect(typeof output.render, `${toolName}.output.render must be a function`).toBe('function');
        const render = output.render as (args: Record<string, unknown>, value: unknown) => unknown;
        expect(render({}, { content: 'ok' })).toEqual([{ type: 'text', text: 'ok' }]);
        expect(render({}, { status: 'ok' })).toEqual([{ type: 'text', text: '{"status":"ok"}' }]);

        // 2. Live DSH 0.2.2-rc.5 2-arg tools.register(def, { when })
        expect(isPlainObject(options), `${toolName} must pass 2nd-arg options object`).toBe(true);
        expect(typeof options?.when, `${toolName} 2nd-arg options.when must be a function`).toBe('function');
        const whenFn = options?.when as (agent?: { readonly id: string; readonly sessionId?: string }) => boolean;
        // 有斜杠命令通道的宿主（此处 bootstrapPlanTool=never）T0 保持零工具：三个工具全部不可见。
        expect(whenFn({ id: 'agent-t0', sessionId: 'unlatched-t0-session' })).toBe(false);

        // 3. Rich JSON Schema parameters.properties matching dsh-tools validator
        expect(isPlainObject(def.parameters), `${toolName}.parameters must be an object`).toBe(true);
        assertValidJsonSchemaNode(def.parameters, `${toolName}.parameters`);
        const params = def.parameters as {
          readonly type?: unknown;
          readonly required?: unknown;
          readonly properties?: Record<string, Record<string, unknown>>;
        };
        expect(params.type).toBe('object');
        expect(Array.isArray(params.required)).toBe(true);
        expect(params.required).toContain('action');
        expect(Object.keys(params.properties ?? {}).length).toBeGreaterThanOrEqual(5);
        expect(params.properties?.action?.type).toBe('string');
        expect(Array.isArray(params.properties?.action?.enum)).toBe(true);
        expect((params.properties?.action?.enum as unknown[]).length).toBeGreaterThanOrEqual(3);
      }

      // Tool-specific rich property coverage
      const byName = new Map(host.toolRegistrations.map((r) => [String(r.def.name), r.def]));
      const planProps = (byName.get('berry_plan')?.parameters as { readonly properties: Record<string, Record<string, unknown>> }).properties;
      expect(planProps.action?.enum).toEqual(['preflight', 'record_clarification', 'lock_plan', 'refine_sketch', 'amend']);
      expect(Object.keys(planProps)).toEqual(expect.arrayContaining(['action', 'sliceId', 'reqs', 'units', 'oracles', 'tasks', 'addedReqs', 'impactedUnitIds']));

      const stepProps = (byName.get('berry_step')?.parameters as { readonly properties: Record<string, Record<string, unknown>> }).properties;
      // W111：cancel/pause 是 SCOPING 等非验收相的合法收尾出口（否则模型只能反复试 close → UNCLOSED_RUN_STALL）。
      expect(stepProps.action?.enum).toEqual(['claim_unit', 'submit_unit', 'assess', 'record_ruling', 'close', 'cancel', 'pause']);
      expect(Object.keys(stepProps)).toEqual(expect.arrayContaining(['action', 'unitId', 'checkpoint', 'changedPaths', 'finalSummary']));

      const recallProps = (byName.get('berry_recall')?.parameters as { readonly properties: Record<string, Record<string, unknown>> }).properties;
      expect(recallProps.action?.enum).toEqual(['search', 'record_debt', 'retire_debt']);
      expect(Object.keys(recallProps)).toEqual(expect.arrayContaining(['action', 'query', 'scopePath', 'noteId', 'ceiling', 'upgradePlan']));

      // DSH 0.2.2-rc.5 commands & systemPrompt contract
      expect(host.commandDefs.map((c) => c.name)).toEqual(['berry', 'ultracode', 'superctx']);
      for (const cmd of host.commandDefs) {
        expect(typeof cmd.definitionId).toBe('string');
        expect(typeof cmd.handler).toBe('function');
      }
      expect(host.promptContexts).toHaveLength(1);
      expect(host.promptContexts[0]?.name).toBe('berrycode-capsule');
      expect(host.promptContexts[0]?.interpolate).toBe(false);
    } finally {
      host.dispose();
      if (mod.HMR_RETAINER_SYMBOL) {
        const retainerMap = (globalThis as Record<symbol, Map<string, { state?: { disposeAllStores?: () => void } }> | undefined>)[
          mod.HMR_RETAINER_SYMBOL
        ];
        const bucket = retainerMap?.get(mod.name);
        bucket?.state?.disposeAllStores?.();
        retainerMap?.delete(mod.name);
      }
    }
  });

  it('verifies built lib/client.js bundle exports and web dock slot wiring', async () => {
    const client = loadClassicClientBundle<BundledClientModule>(LIB_CLIENT_PATH);

    expect(client.name).toBe('dsh-berrycode-client');
    expect(client.inject).toEqual(['slots']);
    expect(client.DOCK_SLOT_NAME).toBe('conversation.input.dock');
    expect(client.PROJECTION_KEY).toBe('dsh-berrycode');
    expect(typeof client.apply).toBe('function');
    expect(typeof client.shouldRenderBerryDock).toBe('function');
    expect(typeof client.formatDockStatusText).toBe('function');
    expect(typeof client.buildDockViewModel).toBe('function');

    const registeredDocks: Array<{ readonly id: string; readonly slot: string; readonly render: (props: Record<string, unknown>) => unknown }> = [];
    client.apply({
      conversation: {
        registerInputDock: (reg: { readonly id: string; readonly slot: string; readonly render: (props: Record<string, unknown>) => unknown }) => {
          registeredDocks.push(reg);
        },
      },
    });
    expect(registeredDocks).toHaveLength(1);
    expect(registeredDocks[0]?.id).toBe('dsh-berrycode-dock');
    expect(registeredDocks[0]?.slot).toBe('conversation.input.dock');
    expect(registeredDocks[0]?.render({ projection: { runId: 'r0', tier: 0, state: 'IDLE' } })).toBeNull();
    expect(
      registeredDocks[0]?.render({
        projection: {
          runId: 'r3',
          tier: 3,
          state: 'EXECUTING',
          objectiveRevision: 1,
          workspaceTreeEpoch: 2,
          provenReqs: 1,
          totalReqs: 2,
          activeUnitId: 'U-1',
          staleOracles: 0,
        },
      }),
    ).toMatchObject({ kind: 'berrycode-dock', singleLine: true, runId: 'r3' });
  });
});

describe.runIf(DSH_VERSION !== null)(`Real DSH live-host integration (dsh ${DSH_VERSION ?? 'unavailable'})`, () => {
  it(
    'packs standalone .tgz, installs into isolated DSH_HOME headless & web profiles, boots cleanly with zero Cordis warnings, emits JSON lifecycle events, and preserves T0 zero-footprint',
    () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'berry-dsh-live-'));
      const packDir = join(tmpRoot, 'pack');
      const tmpDshHome = join(tmpRoot, 'dsh-home');
      mkdirSync(packDir, { recursive: true });
      mkdirSync(tmpDshHome, { recursive: true });

      const nonce = randomBytes(4).toString('hex');
      const headlessProfile = `berry-live-test-${nonce}`;
      const webProfile = `berry-live-web-${nonce}`;
      const isolatedEnv: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: tmpDshHome };

      try {
        // 1. Pack packages/dsh-host into isolated temp packDir (never writes into packages/)
        execFileSync('npm', ['pack', '--pack-destination', packDir], {
          cwd: DSH_HOST_DIR,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: Math.round(harnessBudget(20000)),
        });
        const tgzName = readdirSync(packDir).find((f) => f.endsWith('.tgz'));
        expect(tgzName, 'npm pack must produce a .tgz archive').toBeDefined();
        const tgzPath = join(packDir, tgzName!);
        expect(existsSync(tgzPath)).toBe(true);

        // 2. Create isolated ephemeral headless profile under tmpDshHome and verify DSH_HOME isolation
        const initHeadless = runDsh(
          ['--profile', headlessProfile, '--from-default-profile', 'headless', '--dump-config'],
          isolatedEnv,
        );
        expect(initHeadless.error).toBeUndefined();
        expect(initHeadless.status, `headless init failed:\n${initHeadless.stderr}`).toBe(0);
        expect(existsSync(join(tmpDshHome, 'profiles', headlessProfile))).toBe(true);
        expect(existsSync(join(homedir(), '.dsh', 'profiles', headlessProfile))).toBe(false);

        // 3. Install standalone .tgz into headless profile
        const addHeadless = runDsh(
          ['plugin', '--profile', headlessProfile, 'add', `file:${tgzPath}`],
          isolatedEnv,
        );
        expect(addHeadless.error).toBeUndefined();
        expect(addHeadless.status, `headless plugin add failed:\n${addHeadless.stdout}\n${addHeadless.stderr}`).toBe(0);

        // 4. Verify --dump-config contains exactly one dsh-berrycode node
        const dumpHeadless = runDsh(['--profile', headlessProfile, '--dump-config'], isolatedEnv);
        expect(dumpHeadless.error).toBeUndefined();
        expect(dumpHeadless.status, `headless --dump-config failed:\n${dumpHeadless.stderr}`).toBe(0);
        expect(countDshBerrycodeNodes(dumpHeadless.stdout)).toEqual({ idCount: 1, nameCount: 1 });
        expect(`${dumpHeadless.stdout}\n${dumpHeadless.stderr}`).not.toMatch(/non-object dsh\.client|did not activate|\bTypeError\b/i);

        // 5. Boot real headless DSH with --approval-policy never --json "OK"
        const boot = runDsh(
          ['--profile', headlessProfile, '--approval-policy', 'never', '--json', 'OK'],
          isolatedEnv,
          30_000,
        );
        expect(boot.error).toBeUndefined();

        const combinedBootOutput = `${boot.stdout}\n${boot.stderr}`;
        expect(combinedBootOutput).not.toMatch(/did not activate/i);
        expect(combinedBootOutput).not.toMatch(/\bTypeError\b/);
        expect(combinedBootOutput).not.toMatch(/non-object dsh\.client/i);
        expect(combinedBootOutput).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)/i);

        // Verify valid JSONL lifecycle events ("type":"session" + "type":"status")
        const stdoutLines = boot.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        expect(stdoutLines.length, `expected JSONL events on stdout, got:\n${combinedBootOutput}`).toBeGreaterThanOrEqual(2);

        const events = stdoutLines.map((line) => JSON.parse(line) as Record<string, unknown>);
        const sessionEvent = events.find((ev) => ev.type === 'session');
        const statusEvent = events.find((ev) => ev.type === 'status');
        expect(sessionEvent, `missing type:"session" event in:\n${boot.stdout}`).toBeDefined();
        expect(typeof sessionEvent?.sessionId).toBe('string');
        expect((sessionEvent?.sessionId as string).length).toBeGreaterThan(0);
        expect(statusEvent, `missing type:"status" event in:\n${boot.stdout}`).toBeDefined();
        expect(typeof statusEvent?.phase).toBe('string');

        // Verify T0 zero-footprint: ZERO $DSH_HOME/berrycode/repos/ (and berrycode/) created on T0
        expect(existsSync(join(tmpDshHome, 'berrycode', 'repos'))).toBe(false);
        expect(existsSync(join(tmpDshHome, 'berrycode'))).toBe(false);

        // 6. Verify Web profile (--from-default-profile web) installs standalone .tgz and passes --dump-config
        const initWeb = runDsh(
          ['--profile', webProfile, '--from-default-profile', 'web', '--dump-config'],
          isolatedEnv,
        );
        expect(initWeb.error).toBeUndefined();
        expect(initWeb.status, `web init failed:\n${initWeb.stderr}`).toBe(0);
        expect(existsSync(join(tmpDshHome, 'profiles', webProfile))).toBe(true);
        expect(existsSync(join(homedir(), '.dsh', 'profiles', webProfile))).toBe(false);

        const addWeb = runDsh(['plugin', '--profile', webProfile, 'add', `file:${tgzPath}`], isolatedEnv);
        expect(addWeb.error).toBeUndefined();
        expect(addWeb.status, `web plugin add failed:\n${addWeb.stdout}\n${addWeb.stderr}`).toBe(0);

        const dumpWeb = runDsh(['--profile', webProfile, '--dump-config'], isolatedEnv);
        expect(dumpWeb.error).toBeUndefined();
        expect(dumpWeb.status, `web --dump-config failed:\n${dumpWeb.stderr}`).toBe(0);
        expect(countDshBerrycodeNodes(dumpWeb.stdout)).toEqual({ idCount: 1, nameCount: 1 });
        const combinedWebDump = `${dumpWeb.stdout}\n${dumpWeb.stderr}`;
        expect(combinedWebDump).not.toMatch(/non-object dsh\.client/i);
        expect(combinedWebDump).not.toMatch(/did not activate/i);
        expect(combinedWebDump).not.toMatch(/\bTypeError\b/);
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true });
        // Defensive cleanup in case any future dsh version ignores DSH_HOME for profiles
        for (const leakedProfile of [headlessProfile, webProfile]) {
          const fallbackPath = join(homedir(), '.dsh', 'profiles', leakedProfile);
          if (existsSync(fallbackPath)) {
            rmSync(fallbackPath, { recursive: true, force: true });
          }
        }
      }
  }, Math.round(harnessBudget(45000)));
});
