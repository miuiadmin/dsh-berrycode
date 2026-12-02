import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type {
  BerrycodeService,
  BerrycodeVerifierExt,
  InPlaceOracleInput,
  OracleExecutionReceipt,
  RunProjectionSummary,
  WorkspaceSlotPort,
} from '../packages/core/src/ports.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DSH_HOST_DIR = join(REPO_ROOT, 'packages', 'dsh-host');

const OFFICIAL_EXTENSIONS = [
  { key: 'mutator', name: 'dsh-berrycode-mutator', dir: join(REPO_ROOT, 'extensions', 'dsh-berrycode-mutator') },
  { key: 'cockpit', name: 'dsh-berrycode-cockpit', dir: join(REPO_ROOT, 'extensions', 'dsh-berrycode-cockpit') },
  { key: 'parallel', name: 'dsh-berrycode-parallel', dir: join(REPO_ROOT, 'extensions', 'dsh-berrycode-parallel') },
] as const;

interface NpmPackFileEntry {
  readonly path: string;
  readonly size: number;
  readonly mode: number;
}

interface NpmPackEntry {
  readonly id?: string;
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly files: readonly NpmPackFileEntry[];
  readonly entryCount: number;
}

interface ExtensionManifest {
  readonly name?: string;
  readonly version?: string;
  readonly license?: string;
  readonly type?: string;
  readonly main?: string;
  readonly files?: readonly string[];
  readonly engines?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
}

interface LiveAgent {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
}

interface LiveExecCtx {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent: LiveAgent;
}

interface LiveToolResult {
  readonly isError?: boolean;
  readonly content: string;
}

interface LiveToolDef {
  readonly name: string;
  readonly when?: (agent?: LiveAgent) => boolean;
  readonly execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<LiveToolResult>;
}

interface LiveCommandDef {
  readonly name: string;
  readonly execute: (execCtx: LiveExecCtx, args: string) => Promise<string>;
}

interface CockpitRequest {
  readonly method?: string;
  readonly path?: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
}

interface CockpitResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

type CockpitRouteHandler = (req: CockpitRequest) => CockpitResponse;

interface SidebarDrawerPayload {
  readonly visible: boolean;
  readonly endpoint: string;
  readonly sessionId: string;
  readonly badge: string;
  readonly progress: {
    readonly provenReqs: number;
    readonly totalReqs: number;
    readonly percent: number;
    readonly staleOracles: number;
  };
  readonly run: Readonly<RunProjectionSummary> | null;
  readonly alerts: readonly string[];
}

interface CockpitHandle {
  readonly endpoint: string;
  readonly handleStatusRequest: CockpitRouteHandler;
  readonly getSidebarDrawer: (sessionId: string) => SidebarDrawerPayload;
  readonly dispose: () => void;
}

interface BuiltBerrycodeService extends BerrycodeService {
  readonly getVerifiers: () => readonly BerrycodeVerifierExt[];
  readonly getWorkspaceSlot: () => WorkspaceSlotPort | null;
}

interface UnpackedHostModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly provide: readonly string[];
  readonly HMR_RETAINER_SYMBOL: symbol;
  readonly apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => BuiltBerrycodeService;
  readonly acquireRetainedState: (pluginName: string) => {
    readonly state: {
      readonly stores: Map<string, { readonly dbPath: string; readonly close: () => void }>;
      readonly disposeAllStores: () => void;
    };
  };
}

interface UnpackedMutatorModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => () => void;
}

interface UnpackedCockpitModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly COCKPIT_STATUS_ROUTE: string;
  readonly apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => CockpitHandle;
}

interface UnpackedParallelModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly apply: (
    ctx: Record<string, unknown>,
    config: { readonly repoRoot: string; readonly baseDir?: string; readonly maxSlots?: number },
  ) => () => void;
}

interface CordisPluginLike<TResult = unknown, TConfig = Record<string, unknown>> {
  readonly name: string;
  readonly inject?: readonly string[];
  readonly provide?: readonly string[];
  readonly apply: (ctx: Record<string, unknown>, config: TConfig) => TResult;
}

// Use dynamic import with @vite-ignore (compatible with Node 22 Vitest VM & Node 26; pure Node native TS stripping is also verified via subprocess below).
const nativeDynamicImport = <T>(specifier: string): Promise<T> =>
  import(/* @vite-ignore */ specifier) as Promise<T>;

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Math.round(harnessBudget(15000)),
  }).trim();
}

function listWorktrees(repoRoot: string): string[] {
  const out = gitSync(repoRoot, ['worktree', 'list', '--porcelain']);
  return out
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => realpathSync(line.slice('worktree '.length).trim()));
}

function findNamedEntriesRecursive(rootDir: string, targetName: string): string[] {
  const matches: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.name === targetName) {
        matches.push(fullPath);
      }
      if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
  return matches;
}

function buildRawQueryObject(searchParams: URLSearchParams): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of searchParams.entries()) {
    Object.defineProperty(query, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return query;
}

function parseToolJson(res: LiveToolResult): Record<string, unknown> {
  expect(typeof res.content).toBe('string');
  return JSON.parse(res.content) as Record<string, unknown>;
}

function assertZeroWorkspaceDeps(manifest: ExtensionManifest, label: string): void {
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    const record = manifest[field] ?? {};
    const workspaceSpecs = Object.entries(record).filter(([, spec]) => spec.startsWith('workspace:'));
    expect(workspaceSpecs, `${label} must not have workspace:* in ${field}`).toEqual([]);
  }
  expect(Object.keys(manifest.dependencies ?? {}), `${label} must have zero runtime dependencies`).toEqual([]);
}

async function createLiveCordisHost() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const toolsMap = new Map<
    string,
    { readonly def: LiveToolDef; readonly when?: ((agent?: LiveAgent) => boolean) | undefined }
  >();
  const commandsMap = new Map<string, LiveCommandDef>();
  const routes = new Map<string, CockpitRouteHandler>();
  const guards: Array<(exec: Record<string, unknown>) => { reason?: string; info?: unknown } | undefined> = [];
  const scopeDisposers: Array<() => void> = [];
  let tokenSeq = 0;

  const server: Server = createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const handler = routes.get(parsed.pathname);
    if (!handler) {
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({ ok: false, error: 'ROUTE_NOT_FOUND' }));
      return;
    }
    const reply = handler({
      method: req.method ?? 'GET',
      path: parsed.pathname,
      query: buildRawQueryObject(parsed.searchParams),
    });
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const services: Record<string, unknown> = {
    agents: {
      get: () => undefined,
      list: () => [],
      bySession: () => undefined,
    },
    systemPrompt: {
      context: () => () => {},
    },
    goals: {
      create: async (opts: { readonly objective: string }) => ({
        id: `goal-packload-${Date.now()}`,
        objective: opts.objective,
        status: 'active',
      }),
      get: () => undefined,
      update: () => undefined,
    },
    sessionProjections: {
      register: () => () => {},
      appendPluginRecord: () => {},
    },
    http: {
      get: (path: string, handler: CockpitRouteHandler) => {
        routes.set(path, handler);
        return () => {
          if (routes.get(path) === handler) routes.delete(path);
        };
      },
    },
    commands: {
      register: (def: LiveCommandDef) => {
        commandsMap.set(def.name, def);
        return () => {
          if (commandsMap.get(def.name) === def) commandsMap.delete(def.name);
        };
      },
    },
    tools: {
      register: (def: LiveToolDef, options?: { readonly when?: (agent?: LiveAgent) => boolean }) => {
        toolsMap.set(def.name, { def, when: options?.when ?? def.when });
        return () => {
          if (toolsMap.get(def.name)?.def === def) toolsMap.delete(def.name);
        };
      },
      guard: (fn: (exec: Record<string, unknown>) => { reason?: string; info?: unknown } | undefined) => {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) guards.splice(i, 1);
        };
      },
      get: (toolName: string) => toolsMap.get(toolName)?.def,
    },
  };

  function createScopedContext(): { readonly ctx: Record<string, unknown>; readonly disposeScope: () => void } {
    const cleanups: Array<() => void> = [];
    let scopeDisposed = false;

    const scopedCtx: Record<string, unknown> = {
      get: <T = unknown>(svcName: string): T | undefined => services[svcName] as T | undefined,
      provide: (svcName: string, val: unknown) => {
        services[svcName] = val;
        scopedCtx[svcName] = val;
      },
      inject: (deps: readonly string[], cb: (subCtx: Record<string, unknown>) => void) => {
        if (deps.every((d) => d in services)) {
          void cb(scopedCtx);
        }
        return () => {};
      },
      on: (event: string, fn: (...args: unknown[]) => unknown, opts?: { readonly prepend?: boolean }) => {
        const list = listeners.get(event) ?? [];
        if (opts?.prepend) list.unshift(fn);
        else list.push(fn);
        listeners.set(event, list);
        const off = () => {
          const cur = listeners.get(event);
          const idx = cur ? cur.indexOf(fn) : -1;
          if (idx >= 0) cur!.splice(idx, 1);
        };
        cleanups.push(off);
        return off;
      },
      plugin: () => undefined,
      effect: (fn: () => (() => void) | void) => {
        const cleanup = fn();
        if (typeof cleanup === 'function') {
          cleanups.push(cleanup);
          return () => {
            const idx = cleanups.indexOf(cleanup);
            if (idx >= 0) cleanups.splice(idx, 1);
            cleanup();
          };
        }
        return () => {};
      },
    };

    for (const [k, v] of Object.entries(services)) {
      scopedCtx[k] = v;
    }

    const proxyCtx = new Proxy(scopedCtx, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !(prop in target) && prop in services) {
          return services[prop];
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const disposeScope = (): void => {
      if (scopeDisposed) return;
      scopeDisposed = true;
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
    };
    scopeDisposers.push(disposeScope);
    return { ctx: proxyCtx, disposeScope };
  }

  function mountPlugin<TResult, TConfig>(
    plugin: CordisPluginLike<TResult, TConfig>,
    config: TConfig,
  ): { readonly result: TResult; readonly disposeScope: () => void } {
    for (const dep of plugin.inject ?? []) {
      if (!(dep in services) || services[dep] === undefined) {
        throw new Error(`Cordis host: plugin "${plugin.name}" requires missing service "${dep}"`);
      }
    }
    const { ctx, disposeScope } = createScopedContext();
    const result = plugin.apply(ctx, config);
    return { result, disposeScope };
  }

  async function dispatch(
    exec: Record<string, unknown>,
    leaf: () => Promise<LiveToolResult>,
  ): Promise<LiveToolResult> {
    for (const guard of [...guards]) {
      const decision = guard(exec);
      if (decision) {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }
    for (const fn of [...(listeners.get('tools/pre-execute') ?? [])]) {
      const decision = (await fn(exec)) as { kind?: string; reason?: string; info?: unknown } | undefined;
      if (decision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }
    const middlewares = [...(listeners.get('tools/execute') ?? [])];
    let idx = 0;
    const next = async (): Promise<LiveToolResult> => {
      if (idx < middlewares.length) {
        return (await middlewares[idx++]!(exec, next)) as LiveToolResult;
      }
      return leaf();
    };
    const result = await next();
    for (const fn of [...(listeners.get('tools/post-execute') ?? [])]) {
      await fn(exec, result);
    }
    return result;
  }

  let closed = false;
  return {
    baseUrl,
    routes,
    services,
    mountPlugin,
    visibleToolsFor: (agent: LiveAgent): string[] =>
      [...toolsMap.values()].filter((entry) => entry.when?.(agent) === true).map((entry) => entry.def.name),
    runCommand: async (cmdName: string, args: string, execCtx: LiveExecCtx): Promise<string> => {
      const cmd = commandsMap.get(cmdName);
      if (!cmd) throw new Error(`Command not registered: ${cmdName}`);
      return cmd.execute(execCtx, args);
    },
    callTool: async (
      toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
      args: Record<string, unknown>,
      execCtx: LiveExecCtx,
    ): Promise<LiveToolResult> => {
      const entry = toolsMap.get(toolName);
      if (!entry) throw new Error(`Tool not registered: ${toolName}`);
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => entry.def.execute(args, exec));
    },
    dispose: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      while (scopeDisposers.length > 0) {
        scopeDisposers.pop()?.();
      }
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

describe('Official Extensions Tarball Pack Purity & Out-of-Monorepo 4-Plugin Collaboration', () => {
  it(
    'Test 1 — Tarball Allowlist Purity Across All 3 Official Extensions',
    () => {
      for (const ext of OFFICIAL_EXTENSIONS) {
        const pkgJsonPath = join(ext.dir, 'package.json');
        expect(existsSync(pkgJsonPath), `Missing manifest: ${pkgJsonPath}`).toBe(true);

        const manifest = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as ExtensionManifest;
        expect(manifest.name).toBe(ext.name);
        expect(manifest.license).toBe('MIT');
        expect(manifest.engines?.node).toBe('>=22.19.0');
        expect(manifest.files).toEqual(['src']);
        assertZeroWorkspaceDeps(manifest, ext.name);

        const proc = spawnSync('npm', ['pack', '--json', '--dry-run'], {
          cwd: ext.dir,
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(25000)),
        });
        expect(proc.error, `npm pack failed to spawn in ${ext.dir}: ${String(proc.error)}`).toBeUndefined();
        expect(proc.signal, `npm pack terminated by signal in ${ext.dir}`).toBeNull();
        expect(
          proc.status,
          `npm pack --json --dry-run failed in ${ext.dir}:\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`,
        ).toBe(0);

        let parsed: unknown;
        expect(() => {
          parsed = JSON.parse(proc.stdout);
        }, `npm pack --json --dry-run stdout in ${ext.dir} must be strictly valid JSON:\n${proc.stdout}`).not.toThrow();

        expect(Array.isArray(parsed)).toBe(true);
        const entries = parsed as NpmPackEntry[];
        expect(entries).toHaveLength(1);

        const entry = entries[0]!;
        expect(entry.name).toBe(ext.name);
        expect(entry.entryCount).toBe(2);
        expect(entry.files.length).toBe(entry.entryCount);

        const packedPaths = entry.files.map((f) => f.path).sort();
        expect(packedPaths).toEqual(['package.json', 'src/index.ts']);
        expect(packedPaths).not.toContain('tsconfig.json');
        for (const fileEntry of entry.files) {
          expect(fileEntry.size, `${ext.name} packed file ${fileEntry.path} must be non-empty`).toBeGreaterThan(0);
        }
      }
  }, Math.round(harnessBudget(30000)));

  it(
    'Test 2 — All 4 Unpacked Tarballs (dsh-berrycode + mutator + cockpit + parallel) Loaded & Collaborating Outside Monorepo (Zero node_modules)',
    async () => {
      const builtHostIndex = join(DSH_HOST_DIR, 'lib', 'index.js');
      const builtHostClient = join(DSH_HOST_DIR, 'lib', 'client.js');
      if (!existsSync(builtHostIndex) || !existsSync(builtHostClient)) {
        execFileSync('pnpm', ['--filter', 'dsh-berrycode', 'run', 'build'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: Math.round(harnessBudget(25000)),
        });
      }
      expect(existsSync(builtHostIndex)).toBe(true);
      expect(existsSync(builtHostClient)).toBe(true);

      const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-ext-pack-load-')));
      const origTmpDir = process.env.TMPDIR;
      let hostMod: UnpackedHostModule | undefined;
      let host: Awaited<ReturnType<typeof createLiveCordisHost>> | undefined;
      let disposeMutator: (() => void) | undefined;
      let cockpitHandle: CockpitHandle | undefined;
      let disposeParallel: (() => void) | undefined;

      try {
        expect(tmpRoot.startsWith(REPO_ROOT)).toBe(false);

        const tmpPack = join(tmpRoot, 'pack');
        const tmpUnpack = join(tmpRoot, 'unpack');
        const isolatedTmp = join(tmpRoot, 'tmp');
        const repoRoot = join(tmpRoot, 'repo');
        const dshHome = join(tmpRoot, 'dsh-home');
        const slotsBaseDir = join(tmpRoot, 'slots');

        for (const dir of [tmpPack, tmpUnpack, isolatedTmp, repoRoot, dshHome, slotsBaseDir]) {
          mkdirSync(dir, { recursive: true });
        }

        process.env.TMPDIR = isolatedTmp;
        const beforeMutatorTmpDirs = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith('berry-mutator-')));
        const beforeSlotTmpDirs = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith('berry-slot-')));

        // 1) Pack dsh-berrycode (--ignore-scripts avoids concurrent build contention) + all 3 official extensions
        const packSingle = (pkgDir: string, extraArgs: readonly string[]): string => {
          const proc = spawnSync('npm', ['pack', '--json', ...extraArgs, '--pack-destination', tmpPack], {
            cwd: pkgDir,
            encoding: 'utf8',
            timeout: Math.round(harnessBudget(25000)),
          });
          expect(proc.error, `npm pack failed in ${pkgDir}: ${String(proc.error)}`).toBeUndefined();
          expect(proc.status, `npm pack failed in ${pkgDir}:\n${proc.stdout}\n${proc.stderr}`).toBe(0);
          const parsed = JSON.parse(proc.stdout) as NpmPackEntry[];
          expect(parsed).toHaveLength(1);
          const tgzPath = join(tmpPack, parsed[0]!.filename);
          expect(existsSync(tgzPath), `Expected packed tarball at ${tgzPath}`).toBe(true);
          return tgzPath;
        };

        const hostTgz = packSingle(DSH_HOST_DIR, ['--ignore-scripts']);
        const mutatorTgz = packSingle(OFFICIAL_EXTENSIONS[0].dir, []);
        const cockpitTgz = packSingle(OFFICIAL_EXTENSIONS[1].dir, []);
        const parallelTgz = packSingle(OFFICIAL_EXTENSIONS[2].dir, []);

        // 2) Extract all 4 tarballs into separate sibling dirs under <tmpUnpack>/ completely outside monorepo
        const extractTarball = (tgzPath: string, subdirName: string): string => {
          const destDir = join(tmpUnpack, subdirName);
          mkdirSync(destDir, { recursive: true });
          execFileSync('tar', ['-xzf', tgzPath, '-C', destDir], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: Math.round(harnessBudget(15000)),
          });
          return destDir;
        };

        const hostDir = extractTarball(hostTgz, 'host');
        const mutatorDir = extractTarball(mutatorTgz, 'mutator');
        const cockpitDir = extractTarball(cockpitTgz, 'cockpit');
        const parallelDir = extractTarball(parallelTgz, 'parallel');

        const hostEntry = join(hostDir, 'package', 'lib', 'index.js');
        const mutatorEntry = join(mutatorDir, 'package', 'src', 'index.ts');
        const cockpitEntry = join(cockpitDir, 'package', 'src', 'index.ts');
        const parallelEntry = join(parallelDir, 'package', 'src', 'index.ts');

        for (const entryPath of [hostEntry, mutatorEntry, cockpitEntry, parallelEntry]) {
          expect(existsSync(entryPath), `Missing unpacked entrypoint: ${entryPath}`).toBe(true);
        }

        // Assert ZERO node_modules anywhere under <tmpUnpack> and zero tsconfig.json in unpacked extensions
        expect(findNamedEntriesRecursive(tmpUnpack, 'node_modules')).toEqual([]);
        for (const extUnpack of [mutatorDir, cockpitDir, parallelDir]) {
          expect(existsSync(join(extUnpack, 'package', 'tsconfig.json'))).toBe(false);
          const unpackedManifest = JSON.parse(
            readFileSync(join(extUnpack, 'package', 'package.json'), 'utf8'),
          ) as ExtensionManifest;
          expect(unpackedManifest.license).toBe('MIT');
          expect(unpackedManifest.engines?.node).toBe('>=22.19.0');
          assertZeroWorkspaceDeps(unpackedManifest, unpackedManifest.name ?? extUnpack);
        }

        // 3) Verify pure-Node 22+ native ESM + TypeScript type-stripping import of all 4 unpacked entrypoints outside Vitest (zero node_modules)
        const pureNodeProbe = execFileSync(
          process.execPath,
          [
            '--no-warnings',
            '--input-type=module',
            '-e',
            'const mods = await Promise.all(process.argv.slice(1).map((u) => import(u))); console.log(JSON.stringify(mods.map((m) => m.name)));',
            pathToFileURL(hostEntry).href,
            pathToFileURL(mutatorEntry).href,
            pathToFileURL(cockpitEntry).href,
            pathToFileURL(parallelEntry).href,
          ],
          { cwd: tmpUnpack, encoding: 'utf8', timeout: Math.round(harnessBudget(15_000)) },
        ).trim();
        expect(JSON.parse(pureNodeProbe)).toEqual([
          'dsh-berrycode',
          'dsh-berrycode-mutator',
          'dsh-berrycode-cockpit',
          'dsh-berrycode-parallel',
        ]);

        // Load all 4 unpacked entrypoints into the test harness for collaborative lifecycle execution
        const cacheBust = `?pack-load=${Date.now()}`;
        hostMod = await nativeDynamicImport<UnpackedHostModule>(`${pathToFileURL(hostEntry).href}${cacheBust}`);
        const mutatorMod = await nativeDynamicImport<UnpackedMutatorModule>(
          `${pathToFileURL(mutatorEntry).href}${cacheBust}`,
        );
        const cockpitMod = await nativeDynamicImport<UnpackedCockpitModule>(
          `${pathToFileURL(cockpitEntry).href}${cacheBust}`,
        );
        const parallelMod = await nativeDynamicImport<UnpackedParallelModule>(
          `${pathToFileURL(parallelEntry).href}${cacheBust}`,
        );

        expect(hostMod.name).toBe('dsh-berrycode');
        expect(hostMod.inject).toEqual(['agents', 'tools']);
        expect(hostMod.provide).toEqual(['berrycode']);
        expect(mutatorMod.name).toBe('dsh-berrycode-mutator');
        expect(mutatorMod.inject).toEqual(['berrycode']);
        expect(cockpitMod.name).toBe('dsh-berrycode-cockpit');
        expect(cockpitMod.inject).toEqual(['berrycode']);
        expect(cockpitMod.COCKPIT_STATUS_ROUTE).toBe('/api/berrycode.v1/status');
        expect(parallelMod.name).toBe('dsh-berrycode-parallel');
        expect(parallelMod.inject).toEqual(['berrycode']);

        // 4) Seed fresh temp Git repo + external $DSH_HOME
        writeFileSync(join(repoRoot, 'README.md'), '# Unpacked 4-Plugin Collaboration Fixture\n', 'utf8');
        gitSync(repoRoot, ['init', '-b', 'main']);
        gitSync(repoRoot, ['config', 'user.name', 'Berry PackLoad Test']);
        gitSync(repoRoot, ['config', 'user.email', 'packload@berrycode.local']);
        gitSync(repoRoot, ['add', '-A']);
        gitSync(repoRoot, ['commit', '-m', 'chore: seed fixture']);
        const headBefore = gitSync(repoRoot, ['rev-parse', 'HEAD']);

        // 5) Mount all 4 unpacked plugins together on a live Cordis mock host
        host = await createLiveCordisHost();
        const service = host.mountPlugin(hostMod, { dshHome }).result;
        const runtimeState = hostMod.acquireRetainedState(hostMod.name).state;
        expect(host.services.berrycode).toBe(service);

        disposeMutator = host.mountPlugin(mutatorMod, {}).result;
        cockpitHandle = host.mountPlugin(cockpitMod, {}).result;
        disposeParallel = host.mountPlugin(parallelMod, { repoRoot, baseDir: slotsBaseDir }).result;

        expect(service.getVerifiers().map((v) => v.id)).toEqual(['dsh-berrycode-mutator']);
        expect(host.routes.has(cockpitMod.COCKPIT_STATUS_ROUTE)).toBe(true);
        expect(service.getWorkspaceSlot()).not.toBeNull();

        const sessionId = 'sess-unpacked-4plugins-t2';
        const leadAgent: LiveAgent = { id: 'lead-packload', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
        const execCtx: LiveExecCtx = { sessionId, workspaceRoot: repoRoot, agent: leadAgent };

        // 6) Start a T2 Run via unpacked host
        const startReply = await host.runCommand(
          'berry',
          '"Implement threshold boundary guard verified via unpacked extensions"',
          execCtx,
        );
        expect(startReply).toContain('Started T2 run');
        expect(startReply).toContain('(SCOPING)');
        expect(host.visibleToolsFor(leadAgent)).toEqual(['berry_plan', 'berry_step']);

        const store = runtimeState.stores.get(repoRoot);
        expect(store).toBeDefined();
        expect(store!.dbPath.startsWith(dshHome)).toBe(true);
        expect(store!.dbPath.startsWith(repoRoot)).toBe(false);
        expect(existsSync(join(repoRoot, '.dsh'))).toBe(false);

        // 7) Query unpacked cockpit HTTP GET /api/berrycode.v1/status -> 200, active: true, Cache-Control: no-store
        const statusRes = await fetch(
          `${host.baseUrl}${cockpitMod.COCKPIT_STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`,
        );
        expect(statusRes.status).toBe(200);
        expect(statusRes.headers.get('cache-control')).toBe('no-store');
        expect(statusRes.headers.get('x-content-type-options')).toBe('nosniff');
        expect(statusRes.headers.get('content-type')).toContain('application/json');

        const statusBody = (await statusRes.json()) as {
          ok: boolean;
          apiVersion: string;
          readOnly: boolean;
          sessionId: string;
          active: boolean;
          summary: { runId: string; tier: number; state: string } | null;
          drawer: SidebarDrawerPayload;
        };
        expect(statusBody.ok).toBe(true);
        expect(statusBody.apiVersion).toBe('berrycode.v1');
        expect(statusBody.readOnly).toBe(true);
        expect(statusBody.sessionId).toBe(sessionId);
        expect(statusBody.active).toBe(true);
        expect(statusBody.summary).not.toBeNull();
        expect(statusBody.summary!.tier).toBe(2);
        expect(statusBody.summary!.state).toBe('SCOPING');
        expect(statusBody.drawer.visible).toBe(true);
        expect(statusBody.drawer.badge).toBe('T2 · SCOPING');
        const runId = statusBody.summary!.runId;
        expect(runId).toMatch(/^run-/);

        // 8) Acquire & verify & integrate & release a parallel worktree slot with mutator killing mutants
        const slotPort = service.getWorkspaceSlot()!;
        const mutatorVerifier = service.getVerifiers().find((v) => v.id === 'dsh-berrycode-mutator')!;
        expect(mutatorVerifier).toBeDefined();

        const slot = await slotPort.acquireSlot(runId, 'u-threshold');
        expect(slot.slotPath).not.toBe(repoRoot);
        expect(existsSync(slot.slotPath)).toBe(true);
        expect(listWorktrees(repoRoot)).toHaveLength(2);

        const boundaryImpl = [
          'export function meetsThreshold(x) {',
          '  return x >= 10;',
          '}',
          '',
        ].join('\n');
        const weakTest = [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { meetsThreshold } from '../src/threshold.mjs';",
          '',
          "test('weak check misses exact boundary x === 10', () => {",
          '  assert.equal(meetsThreshold(15), true);',
          '  assert.equal(meetsThreshold(5), false);',
          '});',
          '',
        ].join('\n');

        mkdirSync(join(slot.slotPath, 'src'), { recursive: true });
        mkdirSync(join(slot.slotPath, 'tests'), { recursive: true });
        writeFileSync(join(slot.slotPath, 'src', 'threshold.mjs'), boundaryImpl, 'utf8');
        writeFileSync(join(slot.slotPath, 'tests', 'threshold.test.mjs'), weakTest, 'utf8');
        expect(existsSync(join(repoRoot, 'src', 'threshold.mjs'))).toBe(false);

        const makeOracleInput = (cwd: string, digest: string): InPlaceOracleInput => ({
          repoRoot: cwd,
          oracleId: 'orc-threshold',
          kind: 'unit',
          argv: [process.execPath, '--test', 'tests/threshold.test.mjs'],
          timeoutTier: 'fast_30s',
          lockedClosureHashes: {},
          candidateTreeDigest: digest,
        });

        // Weak test lets (>= -> >) mutant survive -> integration rejected and repoRoot untouched
        let weakReceipt: OracleExecutionReceipt | undefined;
        const rejected = await slotPort.integrateSlot(slot.slotPath, async (cwd) => {
          weakReceipt = await mutatorVerifier.verify(makeOracleInput(cwd, 'packload-weak'));
          return weakReceipt.ok;
        });
        expect(weakReceipt).toBeDefined();
        expect(weakReceipt!.ok).toBe(false);
        expect(weakReceipt!.failedCount).toBe(1);
        expect(weakReceipt!.errorCode).toBe('ORACLE_FAILED');
        expect(weakReceipt!.summary).toContain('src/threshold.mjs:2(>= -> >)');
        expect(rejected).toEqual({ ok: false });
        expect(readFileSync(join(slot.slotPath, 'src', 'threshold.mjs'), 'utf8')).toBe(boundaryImpl);
        expect(existsSync(join(repoRoot, 'src', 'threshold.mjs'))).toBe(false);
        expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);

        // Strengthen test -> mutator kills 1/1 mutants -> parallel integrates & commits cleanly
        const strongTest = [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { meetsThreshold } from '../src/threshold.mjs';",
          '',
          "test('strong check pins exact boundary x === 10', () => {",
          '  assert.equal(meetsThreshold(15), true);',
          '  assert.equal(meetsThreshold(10), true);',
          '  assert.equal(meetsThreshold(9), false);',
          '  assert.equal(meetsThreshold(5), false);',
          '});',
          '',
        ].join('\n');
        writeFileSync(join(slot.slotPath, 'tests', 'threshold.test.mjs'), strongTest, 'utf8');

        let strongReceipt: OracleExecutionReceipt | undefined;
        const accepted = await slotPort.integrateSlot(slot.slotPath, async (cwd) => {
          strongReceipt = await mutatorVerifier.verify(makeOracleInput(cwd, 'packload-strong'));
          return strongReceipt.ok;
        });
        expect(strongReceipt).toBeDefined();
        expect(strongReceipt!.ok).toBe(true);
        expect(strongReceipt!.exitCode).toBe(0);
        expect(strongReceipt!.passedCount).toBe(1);
        expect(strongReceipt!.failedCount).toBe(0);
        expect(strongReceipt!.summary).toContain('killed 1/1 mutants (0 survived)');

        expect(accepted.ok).toBe(true);
        expect(accepted.commitSha).toMatch(/^[0-9a-f]{40}$/);
        expect(accepted.commitSha).not.toBe(headBefore);
        expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(accepted.commitSha);
        expect(readFileSync(join(repoRoot, 'src', 'threshold.mjs'), 'utf8')).toBe(boundaryImpl);
        expect(readFileSync(join(repoRoot, 'tests', 'threshold.test.mjs'), 'utf8')).toBe(strongTest);

        await slot.release();
        expect(existsSync(slot.slotPath)).toBe(false);
        expect(listWorktrees(repoRoot)).toEqual([realpathSync(repoRoot)]);

        // 9) Complete & close the T2 Run (lock_plan -> claim_unit -> submit_unit -> close -> IDLE / completed)
        const lockRes = await host.callTool(
          'berry_plan',
          {
            action: 'lock_plan',
            reqs: [
              {
                reqId: 'REQ-THRESH-1',
                kind: 'REQ',
                statement: 'Implement meetsThreshold(x) returning x >= 10 with exact boundary test',
              },
            ],
            units: [
              {
                unitId: 'u-threshold',
                kind: 'task',
                seq: 1,
                wave: 1,
                title: 'Verify meetsThreshold boundary guard',
                reqIds: ['REQ-THRESH-1'],
                dependsOn: [],
                allowedWriteGlobs: ['src/threshold.mjs', 'tests/threshold.test.mjs'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-threshold',
                reqIds: ['REQ-THRESH-1'],
                kind: 'unit',
                argv: [process.execPath, '--test', 'tests/threshold.test.mjs'],
                lockedTestPaths: ['tests/threshold.test.mjs'],
                timeoutTier: 'fast_30s',
              },
            ],
          },
          execCtx,
        );
        expect(lockRes.isError).toBe(false);
        expect(parseToolJson(lockRes)).toMatchObject({ ok: true, state: 'EXECUTING' });

        const claimRes = await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-threshold' }, execCtx);
        expect(claimRes.isError).toBe(false);
        expect(parseToolJson(claimRes)).toMatchObject({ ok: true, status: 'in_progress' });

        const submitRes = await host.callTool(
          'berry_step',
          { action: 'submit_unit', unitId: 'u-threshold', changedPaths: ['src/threshold.mjs'] },
          execCtx,
        );
        expect(submitRes.isError).toBe(false);
        const submitBody = parseToolJson(submitRes) as {
          ok: boolean;
          unitStatus: string;
          state: string;
          receipts: Array<{ ok: boolean; passedCount: number; failedCount: number; summary: string }>;
        };
        expect(submitBody).toMatchObject({ ok: true, unitStatus: 'done', state: 'VERIFYING' });
        expect(submitBody.receipts).toHaveLength(1);
        expect(submitBody.receipts[0]).toMatchObject({ ok: true, passedCount: 1, failedCount: 0 });
        expect(submitBody.receipts[0]!.summary).toContain('killed 1/1 mutants (0 survived)');

        const closeRes = await host.callTool(
          'berry_step',
          { action: 'close', finalSummary: 'Unpacked 4-plugin T2 run verified with 100% mutant kill rate.' },
          execCtx,
        );
        expect(closeRes.isError).toBe(false);
        expect(parseToolJson(closeRes)).toMatchObject({
          ok: true,
          runId,
          state: 'IDLE',
          outcome: 'completed',
        });
        expect(host.visibleToolsFor(leadAgent)).toEqual(['berry_plan']);

        const postCloseRes = await fetch(
          `${host.baseUrl}${cockpitMod.COCKPIT_STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`,
        );
        expect(postCloseRes.status).toBe(200);
        expect(postCloseRes.headers.get('cache-control')).toBe('no-store');
        const postCloseBody = (await postCloseRes.json()) as {
          ok: boolean;
          active: boolean;
          summary: unknown;
          drawer: SidebarDrawerPayload;
        };
        expect(postCloseBody.ok).toBe(true);
        expect(postCloseBody.active).toBe(false);
        expect(postCloseBody.summary).toBeNull();
        expect(postCloseBody.drawer.visible).toBe(false);
        expect(postCloseBody.drawer.badge).toBe('IDLE');

        // 10) Dispose all 4 plugins cleanly and verify zero repo pollution / zero temp leaks
        disposeMutator();
        disposeMutator = undefined;
        cockpitHandle.dispose();
        cockpitHandle = undefined;
        disposeParallel();
        disposeParallel = undefined;

        expect(service.getVerifiers()).toEqual([]);
        expect(service.getWorkspaceSlot()).toBeNull();
        expect(host.routes.has(cockpitMod.COCKPIT_STATUS_ROUTE)).toBe(false);

        const afterUnloadRes = await fetch(
          `${host.baseUrl}${cockpitMod.COCKPIT_STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`,
        );
        expect(afterUnloadRes.status).toBe(404);

        await host.dispose();
        host = undefined;

        expect(existsSync(join(repoRoot, '.dsh'))).toBe(false);
        expect(gitSync(repoRoot, ['status', '--porcelain'])).toBe('');
        expect(listWorktrees(repoRoot)).toEqual([realpathSync(repoRoot)]);
        expect(readdirSync(slotsBaseDir)).toEqual([]);

        const leakedMutator = readdirSync(tmpdir()).filter(
          (f) => f.startsWith('berry-mutator-') && !beforeMutatorTmpDirs.has(f),
        );
        const leakedSlots = readdirSync(tmpdir()).filter(
          (f) => f.startsWith('berry-slot-') && !beforeSlotTmpDirs.has(f),
        );
        expect(leakedMutator).toEqual([]);
        expect(leakedSlots).toEqual([]);
      } finally {
        try {
          disposeMutator?.();
          cockpitHandle?.dispose();
          disposeParallel?.();
        } finally {
          await host?.dispose();
          if (hostMod) {
            const retainerMap = (
              globalThis as Record<
                symbol,
                Map<string, { state?: { disposeAllStores?: () => void } }> | undefined
              >
            )[hostMod.HMR_RETAINER_SYMBOL];
            const bucket = retainerMap?.get(hostMod.name);
            bucket?.state?.disposeAllStores?.();
            retainerMap?.delete(hostMod.name);
          }
          if (origTmpDir === undefined) delete process.env.TMPDIR;
          else process.env.TMPDIR = origTmpDir;
          if (existsSync(tmpRoot)) {
            rmSync(tmpRoot, { recursive: true, force: true });
          }
        }
      }
  }, Math.round(harnessBudget(30000)));
});
