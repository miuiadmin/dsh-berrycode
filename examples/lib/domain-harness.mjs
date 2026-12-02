/**
 * Shared harness for the "domain monorepo" end-to-end demos (Large-Project
 * Demos #13 onwards).
 *
 * Every one of those demos used to carry its own copy of the same ~250-750
 * lines of scaffolding: compiled-bundle loading, an isolated Cordis host
 * double, hardened git helpers, toolchain detection, compiled-CLI runners,
 * SQLite oracle probes, batched file seeding and fast-import streaming.  The
 * copies had drifted into formatting/feature variants, which made 30 near
 * identical demos look like 30 independent proofs while the only real
 * difference was domain vocabulary.
 *
 * This module is the single source of truth for that scaffolding.  A demo now
 * declares what it *is* and what it *proves*:
 *
 *   await runDomainDemo({
 *     slug: 'casefold',
 *     domain: 'Casefold & Unicode Normalization Frontier',
 *     services: ['billing', 'gateway'],
 *     languages: ['typescript'],
 *     oracleFiles: ['tests/casefold.test.mjs'],
 *     tierLadder: [2],
 *     createSandbox: () => createCasefoldUnicodeSandbox(),
 *     async run(ctx) { ...stages... },
 *     onCleanup(ctx) { ...demo-specific env restore... },
 *   });
 *
 * `runDomainDemo` then *enforces* the declaration: every declared service path,
 * language and oracle file must actually be present in the seeded repo, and
 * every declared tier must actually have been exercised (`ctx.tier(n)`), or the
 * demo fails.  The parameters are a contract, not decoration.
 *
 * The harness never replaces the real product: demos still boot the compiled
 * `packages/dsh-host/lib/index.js` + `client.js` + `packages/cli/lib/bin.js`,
 * still run real `git`, real `node --test`/`vitest` and real SQLite.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';

export const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(DEMO_DIR, '..', '..');
export const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
export const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');
export const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
export const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
export const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
export const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
export const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
export const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');
export const HOST_PKG_JSON = resolve(REPO_ROOT, 'packages/dsh-host/package.json');
export const CLI_PKG_JSON = resolve(REPO_ROOT, 'packages/cli/package.json');
export const PACK_RELEASE_SCRIPT = resolve(REPO_ROOT, 'scripts/pack-release.mjs');
export const MUTATOR_ENTRY = resolve(REPO_ROOT, 'extensions/dsh-berrycode-mutator/src/index.ts');
export const COCKPIT_ENTRY = resolve(REPO_ROOT, 'extensions/dsh-berrycode-cockpit/src/index.ts');
export const PARALLEL_ENTRY = resolve(REPO_ROOT, 'extensions/dsh-berrycode-parallel/src/index.ts');

/** Batch size for concurrent file seeding (matches the historic per-demo value). */
export const WRITE_BATCH_SIZE = 256;

/**
 * Deterministic author/committer identity for demo-created commits.  Real env
 * wins so a developer's configured identity is still honoured; the fallback
 * keeps CI (no global git identity) deterministic instead of failing at
 * `git commit`.
 */
export const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'BerryCode Demo',
  GIT_AUTHOR_EMAIL: 'demo@berrycode.local',
  GIT_COMMITTER_NAME: 'BerryCode Demo',
  GIT_COMMITTER_EMAIL: 'demo@berrycode.local',
};

// Enable bare Node TypeScript resolution for local .js -> .ts specifiers inside
// packages/.  Every demo needs this exactly once; importing the harness is the
// single registration point.
let hooksRegistered = false;
function registerTypescriptHooks() {
  if (hooksRegistered) return;
  hooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier.endsWith('.js') &&
        context.parentURL?.startsWith('file://') &&
        context.parentURL.includes('/packages/')
      ) {
        const tsCandidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier.slice(0, -3)}.ts`);
        if (existsSync(tsCandidate)) {
          return nextResolve(pathToFileURL(tsCandidate).href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });
}
registerTypescriptHooks();

// ---------------------------------------------------------------------------
// Console helpers
// ---------------------------------------------------------------------------

export const hr = (width = 80) => console.log('─'.repeat(width));

export const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

/** One-line header for a tier lifecycle transition. */
export const tierBanner = (tier, detail = '') => console.log(`Tier ${tier}${detail ? ` : ${detail}` : ''}`);

// ---------------------------------------------------------------------------
// Compiled artefacts
// ---------------------------------------------------------------------------

export function verifyBuiltBundles() {
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE}`);
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

export function ensureBuiltArtifacts() {
  if (!existsSync(HOST_BUNDLE) || !existsSync(CLIENT_BUNDLE)) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/dsh-host/scripts/build.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  }
  if (!existsSync(CLI_BUNDLE)) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/cli/scripts/build.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  }
  verifyBuiltBundles();
}

let importSeq = 0;
export async function importBuiltHost(tag, slug = 'domain') {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo=${slug}-${tag}-${++importSeq}-${Date.now()}`);
}

/** Load the compiled browser client bundle the same way the real host does. */
export function loadBuiltClient(clientPath = CLIENT_BUNDLE) {
  let loaded;
  runInNewContext(readFileSync(clientPath, 'utf8'), {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loaded = entry;
        },
      },
    },
  });
  assert.equal(loaded?.id, 'dsh-berrycode', 'Expected compiled client.js to register dsh-berrycode');
  return loaded.factory(() => {
    throw new Error('Unexpected external require in compiled client.js');
  });
}

// ---------------------------------------------------------------------------
// git / filesystem / JSON helpers
// ---------------------------------------------------------------------------

export function gitSync(cwd, args, extraEnv = {}, timeout = 120_000) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...GIT_IDENTITY, ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  }).trim();
}

/** Like `gitSync` but without trimming, for callers that need exact stdout whitespace. */
export function gitSyncRaw(cwd, args, extraEnv = {}, timeout = 60_000) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...GIT_IDENTITY, ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  });
}

/** Like `gitSync` but returns the untouched result object (status/stdout/stderr). */
export function gitProbe(cwd, args, extraEnv = {}, timeout = 120_000) {
  const proc = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...GIT_IDENTITY, ...process.env, LC_ALL: 'C', ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  });
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

/** `git` with stdin (fast-import / apply-patch style callers). */
export function gitWithInput(cwd, args, input, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...GIT_IDENTITY, ...process.env, ...extraEnv },
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

export function readGitIndexVersion(repoRoot) {
  const idx = readFileSync(join(repoRoot, '.git', 'index'));
  assert.equal(idx.subarray(0, 4).toString('ascii'), 'DIRC', 'Expected a git index with DIRC signature');
  return idx.readUInt32BE(4);
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function parseJson(res) {
  assert.ok(res && typeof res.content === 'string', `Expected tool result string, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content);
}

export function resultText(res) {
  if (!res) return '';
  if (typeof res.content === 'string') return res.content;
  if (Array.isArray(res.content)) {
    return res.content
      .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : JSON.stringify(b)))
      .join('\n');
  }
  return JSON.stringify(res);
}

export function listMatchingFiles(dirRoot, testFn) {
  const found = [];
  if (!existsSync(dirRoot)) return found;
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (testFn(ent.name, true, abs)) found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
        walk(abs);
      } else if (testFn(ent.name, false, abs)) {
        found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
      }
    }
  };
  walk(dirRoot);
  return found.sort();
}

export function listDbFiles(dir) {
  return listMatchingFiles(dir, (name) => /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name));
}

// ---------------------------------------------------------------------------
// Toolchain detection (real cargo / go / python on PATH)
// ---------------------------------------------------------------------------

export function detectToolchain(binName, versionArgs, extraDirs = []) {
  const candidates = [];
  for (const dir of [...extraDirs, ...(process.env.PATH ?? '').split(delimiter)]) {
    if (dir && existsSync(join(dir, binName)) && !candidates.includes(dir)) candidates.push(dir);
  }
  for (const dir of candidates) {
    const binPath = join(dir, binName);
    try {
      accessSync(binPath, constants.X_OK);
    } catch {
      continue;
    }
    const res = spawnSync(binPath, versionArgs, { encoding: 'utf8', timeout: 5_000 });
    if (res.status === 0 && (res.stdout.trim() || res.stderr.trim())) {
      return { binDir: dir, version: (res.stdout.trim() || res.stderr.trim()).split('\n')[0] };
    }
  }
  return null;
}

export function detectRealCargo() {
  const candidateDirs = [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
    join(homedir(), '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const seen = new Set();
  for (const dir of candidateDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    try {
      accessSync(join(dir, 'cargo'), constants.X_OK);
    } catch {
      continue;
    }
    const probe = spawnSync(join(dir, 'cargo'), ['--version'], {
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` },
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (probe.status === 0 && probe.stdout.trim()) {
      return { binDir: dir, version: probe.stdout.trim() };
    }
  }
  return null;
}

export const detectCargoToolchain = detectRealCargo;

export function detectToolVersion(bin, args = ['--version']) {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 5_000 });
  return r.status === 0 ? r.stdout.trim().split('\n')[0] : null;
}

// ---------------------------------------------------------------------------
// Compiled CLI runners
// ---------------------------------------------------------------------------

export function runCompiledCli(args, cwd, dshHome, extraNodeArgs = [], timeout = 60_000) {
  const proc = spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (proc.error) throw proc.error;
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

export const runCompiledCliSync = runCompiledCli;

const execFileAsync = promisify(execFile);

/** Async variant used by demos that contend several compiled CLI processes at once. */
export async function runCompiledCliAsync(args, cwd, dshHome, extraNodeArgs = [], timeout = 45_000) {
  try {
    const r = await execFileAsync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
      cwd,
      env: { ...process.env, DSH_HOME: dshHome },
      encoding: 'utf8',
      timeout,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { status: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (err) {
    return {
      status: typeof err?.code === 'number' ? err.code : 1,
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? err?.message ?? err),
    };
  }
}

export function runCliBin(cliBinPath, args, cwd, dshHome, extraNodeArgs = [], timeout = 25_000) {
  const proc = spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, cliBinPath, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (proc.error) throw proc.error;
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

export const runUnpackedCli = runCliBin;

// ---------------------------------------------------------------------------
// SQLite probes (read-only, real node:sqlite)
// ---------------------------------------------------------------------------

export function queryOracleRow(dbPath, runId, oracleId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        'SELECT proof_status, dirty_epoch, proven_epoch, v8_diff_coverage, cwd, red_receipt_sha, last_exit_code, last_summary FROM oracles WHERE run_id = ? AND oracle_id = ?',
      )
      .get(runId, oracleId);
  } finally {
    db.close();
  }
}

export function queryRunRow(dbPath, runId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT tier, status FROM runs WHERE run_id = ?').get(runId);
  } finally {
    db.close();
  }
}

export function checkSqliteIntegrity(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA integrity_check').get();
    return Object.values(row ?? {})[0];
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Batched seeding + fast-import
// ---------------------------------------------------------------------------

export async function writeFilesInBatches(baseDir, entries) {
  const { writeFile } = await import('node:fs/promises');
  for (let i = 0; i < entries.length; i += WRITE_BATCH_SIZE) {
    const chunk = entries.slice(i, i + WRITE_BATCH_SIZE);
    await Promise.all(
      chunk.map(([rel, content]) =>
        Buffer.isBuffer(content) ? writeFile(join(baseDir, rel), content) : writeFile(join(baseDir, rel), content, 'utf8'),
      ),
    );
  }
}

export const writeBatchFiles = writeFilesInBatches;

/**
 * Build one `git fast-import` commit stream from `[path, content, mode]`
 * entries.  Identity + commit message are domain-coloured but the wire format
 * is shared.
 */
export function createFastImportStream(entries, { message, author = 'BerryCode Demo', email = 'demo@berrycode.local', epoch = 1_732_000_000 } = {}) {
  const commitMessage = message ?? 'feat: seed demo monorepo\n';
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(`author ${author} <${email}> ${epoch} +0000\n`);
  pushStr(`committer ${author} <${email}> ${epoch} +0000\n`);
  const msg = Buffer.from(commitMessage, 'utf8');
  pushStr(`data ${msg.length}\n`);
  chunks.push(msg);
  for (const [relPath, content, mode = '100644'] of entries) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    pushStr(`M ${mode} inline ${relPath}\ndata ${buf.length}\n`);
    chunks.push(buf);
    pushStr('\n');
  }
  pushStr('\ndone\n');
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// Isolated Cordis host double (superset of every per-demo variant)
// ---------------------------------------------------------------------------

/**
 * The host double used by every domain demo.  It records plugin registrations
 * and dispatches the real tool pipeline (guards -> pre-execute -> middleware ->
 * leaf -> post-execute) so firewall/lease/sentinel behaviour is exercised for
 * real, not approximated.
 *
 * `options.llmModels` / `options.subagents` are only materialised when asked
 * for, so a demo that never touches LLM routing cannot accidentally succeed
 * because of a stub.
 */
export function createHostHarness(label, options = {}) {
  const agentsMap = new Map();
  const eventListeners = new Map();
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredProjections = new Map();
  const promptContextEntries = [];
  const subagentActivations = [];
  const toolGuards = [];
  const providedServices = new Map();
  const registryCallbacks = new Set();
  const httpRoutes = new Map();
  // `abs` passes the resolved path to write guards (automotive/attributes/nested
  // legacy shape); `rel` passes the workspace-relative path (siem/edtech shape).
  const writePathMode = options.writePathMode ?? 'rel';
  // Some harnesses run pre-execute listeners before the tool guards.
  const preBeforeGuards = options.pipelineOrder === 'pre-first';
  let mountedBrowserDock = null;
  let activeScope = null;
  let isolatedBucket = null;
  let tokenSeq = 0;
  let goalSeq = 0;
  const llmModels = [...(options.llmModels ?? ['claude-opus-4-6', 'gpt-5.3-codex', 'gemini-2.5-pro'])];
  const llmEnabled = options.llm === true || Array.isArray(options.llmModels);

  let workflowHandler = async () => {
    throw new Error(`[${label}] Unexpected workflowEngine.start() call`);
  };

  const emit = (event, ...args) => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) listener(...args);
  };
  const emitAsync = async (event, ...args) => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) await listener(...args);
  };

  const createScopedCtx = () => {
    const scopeDisposers = [];
    const scopeEffects = [];
    const track = (d) => {
      if (typeof d !== 'function') return () => {};
      let done = false;
      const once = () => {
        if (done) return;
        done = true;
        d();
      };
      scopeDisposers.push(once);
      return once;
    };

    const services = {
      agents: {
        get: (id) => agentsMap.get(id),
        list: () => [...agentsMap.values()],
        bySession: (sid) => [...agentsMap.values()].find((a) => a.sessionId === sid && !a.parentId),
      },
      tools: {
        register: (def, toolOptions) => {
          const entry = { def, ...(toolOptions ? { options: toolOptions } : {}) };
          registeredTools.set(def.name, entry);
          return track(() => {
            if (registeredTools.get(def.name) === entry) registeredTools.delete(def.name);
          });
        },
        guard: (fn) => {
          toolGuards.push(fn);
          return track(() => {
            const idx = toolGuards.indexOf(fn);
            if (idx >= 0) toolGuards.splice(idx, 1);
          });
        },
        get: (toolName) => registeredTools.get(toolName)?.def,
      },
      commands: {
        register: (def) => {
          registeredCommands.set(def.name, def);
          return track(() => {
            if (registeredCommands.get(def.name) === def) registeredCommands.delete(def.name);
          });
        },
      },
      systemPrompt: {
        context: (entry) => {
          if (entry === undefined) return () => {};
          promptContextEntries.push(entry);
          return track(() => {
            const idx = promptContextEntries.indexOf(entry);
            if (idx >= 0) promptContextEntries.splice(idx, 1);
          });
        },
      },
      sessionProjections: {
        register: (spec) => {
          registeredProjections.set(spec.id, spec);
          return track(() => {
            if (registeredProjections.get(spec.id) === spec) registeredProjections.delete(spec.id);
          });
        },
        appendPluginRecord: () => {},
      },
      goals: {
        create: async (goalsOptions) => ({
          id: `goal-${label}-${++goalSeq}`,
          revision: 1,
          objective: goalsOptions.objective,
          status: 'active',
        }),
        get: () => undefined,
        update: async (goalsOptions) => ({ id: goalsOptions.goalId, status: goalsOptions.action }),
      },
      workflowEngine: {
        start: (workflowOptions) => workflowHandler(workflowOptions),
      },
    };
    if (options.http === true) {
      services.http = {
        get: (path, handler) => {
          httpRoutes.set(path, handler);
          return () => httpRoutes.delete(path);
        },
      };
    }
    if (llmEnabled) services.llm = { listModels: async () => [...llmModels] };
    if (options.subagents === true) {
      services.subagents = {
        startActivation: async (subagentOptions) => {
          const id = `sub-act-${subagentActivations.length + 1}`;
          subagentActivations.push({ id, ...subagentOptions });
          return { childId: id, sessionId: `sess-${id}` };
        },
        cancel: async () => {},
        list: () => [],
      };
    }

    const ctx = {
      ...services,
      registry: { has: (cb) => registryCallbacks.has(cb) },
      get: (svcName) => services[svcName] ?? providedServices.get(svcName),
      provide: (svcName, value) => {
        providedServices.set(svcName, value);
        services[svcName] = value;
      },
      inject: (deps, callback) => {
        if (deps.every((d) => d in services)) void callback(ctx);
        return () => {};
      },
      on: (event, listener, listenerOptions) => {
        const list = eventListeners.get(event) ?? [];
        if (listenerOptions?.prepend) list.unshift(listener);
        else list.push(listener);
        eventListeners.set(event, list);
        return track(() => {
          const cur = eventListeners.get(event);
          if (!cur) return;
          const idx = cur.indexOf(listener);
          if (idx >= 0) cur.splice(idx, 1);
        });
      },
      effect: (fn) => {
        const cleanup = fn();
        if (typeof cleanup === 'function') scopeEffects.push(cleanup);
        return () => {
          if (typeof cleanup === 'function') {
            const idx = scopeEffects.indexOf(cleanup);
            if (idx >= 0) scopeEffects.splice(idx, 1);
            cleanup();
          }
        };
      },
      plugin: () => undefined,
    };

    return {
      ctx,
      disposeScope: () => {
        while (scopeEffects.length > 0) scopeEffects.pop()?.();
        while (scopeDisposers.length > 0) scopeDisposers.pop()?.();
      },
    };
  };

  const dispatchToolPipeline = async (exec, leaf) => {
    const runGuards = () => {
      for (const guard of [...toolGuards]) {
        const decision = guard(exec);
        if (decision) {
          return {
            isError: true,
            content: JSON.stringify({ ok: false, blocked: true, phase: 'guard', reason: decision.reason, info: decision.info }),
          };
        }
      }
      return null;
    };

    const preListeners = [...(eventListeners.get('tools/pre-execute') ?? [])];
    let preIdx = 0;
    const runPre = async () => {
      const listener = preListeners[preIdx++];
      if (!listener) return undefined;
      return listener(exec, runPre);
    };

    if (preBeforeGuards) {
      const preDecision = await runPre();
      if (preDecision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, phase: 'pre-execute', reason: preDecision.reason, info: preDecision.info }),
        };
      }
      const guarded = runGuards();
      if (guarded) return guarded;
    } else {
      const guarded = runGuards();
      if (guarded) return guarded;
      const preDecision = await runPre();
      if (preDecision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, phase: 'pre-execute', reason: preDecision.reason, info: preDecision.info }),
        };
      }
    }

    const middlewares = [...(eventListeners.get('tools/execute') ?? [])];
    let mwIdx = 0;
    const runNext = async () => {
      const mw = middlewares[mwIdx++];
      if (mw) return mw(exec, runNext);
      return leaf();
    };
    const result = await runNext();

    for (const listener of [...(eventListeners.get('tools/post-execute') ?? [])]) {
      await listener(exec, result);
    }
    return result;
  };

  const mountBuiltHost = async (mod, config = {}) => {
    const { ctx, disposeScope } = createScopedCtx();
    const retainerMap = globalThis[mod.HMR_RETAINER_SYMBOL];
    retainerMap?.delete(mod.name);
    registryCallbacks.add(mod.apply);
    const service = mod.apply(ctx, config);
    isolatedBucket = mod.acquireRetainedState(mod.name);
    globalThis[mod.HMR_RETAINER_SYMBOL]?.delete(mod.name);
    await Promise.resolve();
    activeScope = {
      mod,
      service,
      ctx,
      dispose: () => {
        registryCallbacks.delete(mod.apply);
        disposeScope();
      },
    };
    return service;
  };

  /** Synchronous mount used by the unpacked-tgz family (active scope is visible immediately). */
  const mountUnpackedHost = (mod, config = {}) => {
    const { ctx, disposeScope } = createScopedCtx();
    globalThis[mod.HMR_RETAINER_SYMBOL]?.delete(mod.name);
    registryCallbacks.add(mod.apply);
    const service = mod.apply(ctx, config);
    isolatedBucket = mod.acquireRetainedState(mod.name);
    globalThis[mod.HMR_RETAINER_SYMBOL]?.delete(mod.name);
    activeScope = {
      mod,
      service,
      ctx,
      dispose: () => {
        registryCallbacks.delete(mod.apply);
        disposeScope();
      },
    };
    return service;
  };

  const mountBuiltClient = (clientMod) => {
    const connection = {
      getSessionProjection: (sessionId, key) => {
        if (!sessionId) return null;
        return registeredProjections.get(key)?.project(sessionId) ?? null;
      },
      sendCommand: () => {},
    };
    const conversation = {
      registerInputDock: (reg) => {
        mountedBrowserDock = reg;
        return () => {
          if (mountedBrowserDock === reg) mountedBrowserDock = null;
        };
      },
      submitCommand: () => {},
    };
    const clientServices = {
      connection,
      '@deepseek-ai/dsh-client-connection': connection,
      conversation,
      '@deepseek-ai/dsh-client-ui-conversation': conversation,
    };
    clientMod.apply({
      connection,
      conversation,
      get: (svcName) => clientServices[svcName],
    });
  };

  const disposeAsRemoval = () => {
    if (!activeScope) return;
    const scope = activeScope;
    emit('internal/plugin', {
      uid: null,
      callback: scope.mod.apply,
      runtime: { callback: scope.mod.apply },
      reason: 'removal',
    });
    scope.dispose();
    isolatedBucket?.state?.disposeAllStores?.();
    activeScope = null;
    mountedBrowserDock = null;
  };

  return {
    label,
    mountBuiltHost,
    mountUnpackedHost,
    mountBuiltClient,
    mountUnpackedClient: mountBuiltClient,
    get ctx() {
      return activeScope?.ctx ?? null;
    },
    routes: httpRoutes,
    disposeAsRemoval,
    dispose: disposeAsRemoval,
    renderBrowserDock: (sessionId) => (mountedBrowserDock ? mountedBrowserDock.render({ sessionId }) : null),
    getDock: (sessionId) => mountedBrowserDock?.render?.({ sessionId }) ?? null,
    registerAgent(agent) {
      agentsMap.set(agent.id, agent);
      if (agent.sessionId) agentsMap.set(agent.sessionId, agent);
    },
    setWorkflowHandler(fn) {
      workflowHandler = fn;
    },
    emit,
    emitAsync,
    async runCommand(name, input, agent) {
      const cmd = registeredCommands.get(name);
      assert.ok(cmd, `Command /${name} not registered`);
      if (options.commandStyle === 'execute') return cmd.execute(agent, input);
      return cmd.handler({ sessionId: agent.sessionId, cwd: agent.workspaceRoot, input, args: input, agent });
    },
    async runCommandHandler(name, input, execCtx) {
      const cmd = registeredCommands.get(name);
      assert.ok(cmd, `[${label}] Command /${name} not registered`);
      return cmd.handler({ sessionId: execCtx.sessionId, cwd: execCtx.workspaceRoot, input, args: input, agent: execCtx.agent });
    },
    async callBerryTool(name, args, agent) {
      const entry = registeredTools.get(name);
      assert.ok(entry, `Tool ${name} not registered`);
      const exec = {
        token: Symbol(`${label}-${name}-${++tokenSeq}`),
        name,
        arguments: args,
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, () => entry.def.execute(args, exec));
    },
    async callTool(name, args, execCtx) {
      const entry = registeredTools.get(name);
      assert.ok(entry, `[${label}] Tool ${name} not registered`);
      const exec = {
        token: `${label}-tok-${++tokenSeq}`,
        name,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => entry.def.execute(args, exec));
    },
    async writeFileViaTool(repoRoot, relPath, content, execCtx) {
      const exec = {
        token: `${label}-tok-${++tokenSeq}`,
        name: 'write',
        arguments: { file_path: relPath, content },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, async () => {
        const abs = join(repoRoot, relPath);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    async callWorkspaceTool(name, args, agent, leafFn) {
      const exec = {
        token: Symbol(`${label}-${name}-${++tokenSeq}`),
        name,
        arguments: args,
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, leafFn);
    },
    /** Raw tool dispatch with the caller supplying the leaf (aerospace/enterprise-mono shape). */
    async dispatchToolPipeline(name, args, agent, leafFn) {
      const exec = {
        token: `${label}-tok-${++tokenSeq}`,
        name,
        arguments: args,
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, leafFn);
    },
    /** Write through the real tool pipeline so pre-execute guards/firewall see it. */
    async dispatchWriteTool(relPath, content, execCtx) {
      const absPath = relPath.startsWith('/') ? relPath : join(execCtx.workspaceRoot, relPath);
      const filePath = writePathMode === 'abs' ? absPath : relPath;
      const exec = {
        token: Symbol(`${label}-write-${++tokenSeq}`),
        name: 'write',
        arguments: { file_path: filePath, content },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    async dispatchReadTool(relPath, execCtx) {
      const exec = {
        token: Symbol(`${label}-read-${++tokenSeq}`),
        name: 'read',
        arguments: { file_path: relPath },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => ({
        isError: false,
        content: readFileSync(join(execCtx.workspaceRoot, relPath), 'utf8'),
      }));
    },
    async dispatchBashTool(command, execCtx, customLeaf = null) {
      const exec = {
        token: Symbol(`${label}-bash-${++tokenSeq}`),
        name: 'bash',
        arguments: { command },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => {
        if (typeof customLeaf === 'function') return customLeaf();
        if (options.bashLeaf) return options.bashLeaf(command, execCtx);
        const proc = spawnSync('bash', ['-c', command], {
          cwd: execCtx.workspaceRoot,
          env: { ...process.env, ...(options.bashEnv ?? {}) },
          encoding: 'utf8',
          timeout: 15_000,
        });
        return { isError: proc.status !== 0, content: `${proc.stdout ?? ''}${proc.stderr ?? ''}` };
      });
    },
    async dispatchBashMutation(description, command, mutateFn, execCtx) {
      const exec = {
        token: Symbol(`${label}-bash-${++tokenSeq}`),
        name: 'bash',
        arguments: { description, command },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, async () => {
        await mutateFn();
        return { isError: false, content: `executed ${description}` };
      });
    },
    async dispatchUpdateGoalComplete(execCtx, goalId = 'goal-1', revision = 1) {
      const exec = {
        token: Symbol(`${label}-goal-${++tokenSeq}`),
        name: 'update_goal',
        arguments: { action: 'complete', goal_id: goalId, revision },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => ({ isError: false, content: JSON.stringify({ ok: true, completed: true }) }));
    },
    async runPreExecuteUpdateGoalComplete(execCtx, goalId = 'goal-1', revision = 1) {
      const exec = {
        token: Symbol(`${label}-goal-${++tokenSeq}`),
        name: 'update_goal',
        arguments: { action: 'complete', goal_id: goalId, revision },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      const preListeners = [...(eventListeners.get('tools/pre-execute') ?? [])];
      let preIdx = 0;
      const runPre = async () => {
        const listener = preListeners[preIdx++];
        if (!listener) return undefined;
        return listener(exec, runPre);
      };
      return runPre();
    },
    getActiveMod: () => activeScope?.mod,
    getService: () => activeScope?.service,
    getRegisteredProjection: () => registeredProjections.values().next().value ?? null,
    getState: () => isolatedBucket?.state,
    getPromptContextEntries: () => [...promptContextEntries],
    getSubagentActivations: () => [...subagentActivations],
    visibleToolsFor: () => [...registeredTools.keys()].sort(),
  };
}

export const loadClassicClientBundle = (clientPath = CLIENT_BUNDLE) => loadBuiltClient(clientPath);

/** Historic aliases so demos keep their local vocabulary. */
export const createIsolatedDshHost = (label) => createHostHarness(label);
export const createCompiledDshHost = (label) => createHostHarness(label);
export const createWorktreeHost = (label) =>
  createHostHarness(label, { pipelineOrder: 'pre-first', http: true, llm: true, subagents: true, commandStyle: 'execute' });
export const createDemoHost = (label) => createHostHarness(label);
export const createCordisHostHarness = (args = {}) =>
  createHostHarness('cordis', { ...args, llm: true, subagents: true });

// ---------------------------------------------------------------------------
// Domain contract enforcement
// ---------------------------------------------------------------------------

const LANGUAGE_PATTERNS = {
  typescript: /\.(?:ts|mts|cts|tsx)$/,
  javascript: /\.(?:mjs|cjs|jsx|js)$/,
  rust: /\.rs$/,
  go: /\.go$/,
  python: /\.py$/,
  cpp: /\.(?:cpp|cc|cxx|hpp|h)$/,
  sql: /\.sql$/,
  graphql: /\.graphql$/,
};

/** Resolve the repo a sandbox exposes (demos name it repo / repoRoot / mainRepo). */
export function sandboxRepo(sandbox) {
  const repo = sandbox?.repo ?? sandbox?.repoRoot ?? sandbox?.mainRepo;
  assert.ok(repo, 'sandbox must expose `repo`, `repoRoot` or `mainRepo` for the domain contract check');
  return repo;
}

function trackedFiles(repo) {
  // `-z` + `core.quotepath=false` keeps CJK/emoji paths byte-exact: a demo may
  // deliberately set the hostile `core.quotepath=true`, and octal-escaped
  // output would otherwise hide every non-ASCII path from the contract check.
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.quotepath=false', 'ls-files', '-z'], {
    cwd: repo,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);
}

/**
 * Assert the declaration the demo made is true of the repo it seeded.  This is
 * what keeps `services` / `languages` / `oracleFiles` / `tierLadder` honest
 * instead of becoming decorative metadata.
 *
 * The check is fail-closed in four independent ways, because each one is a
 * documented way the gate could otherwise pass vacuously:
 *
 * 1. An EMPTY declaration proves nothing (`services: []` used to render as a
 *    green `services=0/0`).  Every declaration slot must be non-empty, and the
 *    seeded repo must track at least one file.
 * 2. A service is a DIRECTORY: at least one tracked file must live *under* it.
 *    (Matching the service path itself let a plain file such as `README.md`
 *    masquerade as a service directory.)
 * 3. An oracle file must be tracked AND present as a non-empty regular file in
 *    the worktree.  (A demo could `git add` the oracle and delete it; the index
 *    still reported it as tracked.)
 * 4. Tiers are compared in BOTH directions: every declared tier must have run,
 *    and every tier that ran must be declared, so the printed contract is a
 *    complete account of the lifecycle stages the demo exercised.
 */
export function verifyDomainContract({ repo, services = [], languages = [], oracleFiles = [], tierLadder = [], seenTiers = new Set() }) {
  const tracked = trackedFiles(repo);
  const problems = [];

  /** An empty declaration is the classic vacuous pass; refuse it outright. */
  const requireNonEmpty = (name, values) => {
    if (!Array.isArray(values) || values.length === 0) {
      problems.push(
        `${name} declaration is empty: a domain demo must declare at least one ${name} entry (an empty declaration verifies nothing)`,
      );
      return false;
    }
    return true;
  };

  if (tracked.length === 0) {
    problems.push(`seeded repo "${repo}" tracks no files, so no declaration can be verified`);
  }

  if (requireNonEmpty('services', services)) {
    for (const service of services) {
      const normalized = typeof service === 'string' ? service.replace(/\/+$/, '') : '';
      const segments = normalized.split('/');
      if (normalized === '' || normalized.startsWith('/') || segments.includes('..') || segments.includes('')) {
        problems.push(`service "${String(service)}" must be a non-empty relative directory path`);
        continue;
      }
      const needle = `${normalized}/`;
      // A service is a *directory*: a tracked file must exist underneath it.
      // Accepting `p === service` would let a regular file satisfy the check.
      if (!tracked.some((p) => p.startsWith(needle))) {
        problems.push(`service "${service}" has no tracked path under ${needle}`);
      }
    }
  }

  if (requireNonEmpty('languages', languages)) {
    for (const language of languages) {
      const pattern = LANGUAGE_PATTERNS[language];
      if (!pattern) {
        problems.push(`unknown language "${language}" (declare one of ${Object.keys(LANGUAGE_PATTERNS).join(', ')})`);
      } else if (!tracked.some((p) => pattern.test(p))) {
        problems.push(`language "${language}" has no tracked file matching ${pattern}`);
      }
    }
  }

  if (requireNonEmpty('oracleFiles', oracleFiles)) {
    for (const oracleFile of oracleFiles) {
      if (!tracked.includes(oracleFile)) {
        problems.push(`oracle file "${oracleFile}" is not tracked in the seeded repo`);
        continue;
      }
      const absOracle = join(repo, oracleFile);
      if (!existsSync(absOracle)) {
        problems.push(`oracle file "${oracleFile}" is tracked but missing from the worktree`);
        continue;
      }
      const stat = statSync(absOracle);
      if (!stat.isFile() || stat.size === 0) {
        problems.push(`oracle file "${oracleFile}" must be a non-empty regular file`);
      }
    }
  }

  if (requireNonEmpty('tierLadder', tierLadder)) {
    for (const tier of tierLadder) {
      if (!seenTiers.has(tier)) problems.push(`declared tier T${tier} was never exercised (call ctx.tier(${tier}))`);
    }
    for (const tier of [...seenTiers].sort((a, b) => a - b)) {
      if (!tierLadder.includes(tier)) {
        problems.push(`exercised tier T${tier} is not declared in tierLadder (declare it so the contract covers what actually ran)`);
      }
    }
  }
  assert.deepEqual(problems, [], `Domain contract violated:\n  - ${problems.join('\n  - ')}`);

  return {
    services: `${services.length}/${services.length}`,
    languages: languages.join('+'),
    oracles: `${oracleFiles.length}/${oracleFiles.length}`,
    tiers: tierLadder.map((t) => `T${t}`).join(','),
    trackedFiles: tracked.length,
  };
}

// ---------------------------------------------------------------------------
// Parameterised domain-demo entry point
// ---------------------------------------------------------------------------

/**
 * Run one domain demo.
 *
 * @param {object} spec
 * @param {string} spec.slug        short id used for import cache-busting + banners
 * @param {string} spec.domain      human domain name
 * @param {string[]} spec.services  top-level service directories the seed must contain
 * @param {string[]} spec.languages language mix the seed must contain
 * @param {string[]} spec.oracleFiles locked oracle files the seed must contain
 * @param {number[]} spec.tierLadder T-tier ladder the demo must actually exercise
 * @param {() => Promise<object>|object} spec.createSandbox  builds the temp repo + $DSH_HOME
 * @param {(ctx: object) => Promise<void>} spec.run  the real stages
 * @param {(ctx: object) => void} [spec.onCleanup]  demo-specific restore (env, ext disposers)
 * @param {(ctx: object) => string} [spec.summary]  extra summary tail
 */
export async function runDomainDemo(spec) {
  const {
    slug,
    domain,
    services = [],
    languages = [],
    oracleFiles = [],
    tierLadder = [],
    createSandbox,
    run,
    onCleanup,
    summary,
  } = spec;
  assert.equal(typeof createSandbox, 'function', `${slug}: createSandbox is required`);
  assert.equal(typeof run, 'function', `${slug}: run is required`);

  const tStart = performance.now();
  verifyBuiltBundles();
  const core = await import(pathToFileURL(CORE_ENTRY).href);
  const engines = await import(pathToFileURL(ENGINES_ENTRY).href);

  const hosts = [];
  const seenTiers = new Set();
  const ctx = {
    slug,
    domain,
    services,
    languages,
    oracleFiles,
    tierLadder,
    core,
    engines,
    hosts,
    sandbox: null,
    tStart,
    stage,
    tierBanner,
    elapsedSec: () => ((performance.now() - tStart) / 1000).toFixed(2),
    /** Record that a tier run really happened. */
    tier: (tier) => {
      seenTiers.add(Number(tier));
      return Number(tier);
    },
    /** Create a host double and register it for teardown. */
    hostFor: (label, hostOptions) => {
      const host = createHostHarness(label, hostOptions);
      hosts.push(host);
      return host;
    },
  };

  let sandbox = null;
  try {
    sandbox = await createSandbox(ctx);
    ctx.sandbox = sandbox;
    await run(ctx);

    const contract = verifyDomainContract({
      repo: sandboxRepo(sandbox),
      services,
      languages,
      oracleFiles,
      tierLadder,
      seenTiers,
    });
    console.log(
      `Domain contract: services=${contract.services} | languages=${contract.languages} | oracles=${contract.oracles} | tiers=${contract.tiers} | tierRuns=${[...seenTiers].sort((a, b) => a - b).map((t) => `T${t}`).join(',') || 'none'} | trackedFiles=${contract.trackedFiles}`,
    );
    if (typeof summary === 'function') {
      const tail = summary(ctx);
      if (tail) console.log(`Domain summary : ${tail}`);
    }
    return ctx;
  } finally {
    try {
      onCleanup?.(ctx);
    } catch {
      /* demo-specific restore is best effort */
    }
    for (const h of hosts) {
      try {
        h.disposeAsRemoval();
      } catch {
        /* ignore host teardown error */
      }
    }
    if (sandbox?.root) {
      try {
        rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore temp cleanup error */
      }
    }
  }
}

/** Shared helper for demos that seed extra scratch space next to the repo. */
export function tempRootFor(sandbox) {
  return sandbox?.root ?? join(tmpdir(), `berrycode-domain-${process.pid}`);
}

export { assert };
