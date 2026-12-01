#!/usr/bin/env node
/**
 * Large-Project Demo #59:
 * Casefold & Unicode Normalization Frontier
 * (core.ignorecase + core.precomposeunicode Characterization + Case-Alias Unauthorized Write
 * Rollback + NFC/NFD Canonical-Equivalence Rollback + CJK Path Byte-Exact Rollback +
 * control-plane digest movement under security-relevant core.ignorecase flips +
 * T2 `node --test` RED->GREEN (straße sharp-s casefold expansion) + Locked-Test Protection +
 * Deep CJK-Directory Compiled CLI + Curia Strict + Zero-Pollution Audit).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo + external `$DSH_HOME`,
 * 100% cleaned in `finally`. Filesystem case/normalization sensitivity is probed at runtime
 * and assertions branch accordingly (by-design Git/FS characterization, not a fixed platform).
 *
 * Run with: node examples/run-casefold-unicode-normalization-demo.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const NFC_CAFE = 'caf\u00e9'; // café (NFC, single code point é)
const NFD_CAFE = 'cafe\u0301'; // café (NFD, e + combining acute)
const CJK_DIR = '计费';
const CJK_FILE = `src/${CJK_DIR}/税率.mjs`;

const tStart = performance.now();
const hr = () => console.log('─'.repeat(80));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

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

function verifyBuiltBundles() {
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE}`);
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo59=${tag}-${++importSeq}-${Date.now()}`);
}

function loadBuiltClient() {
  let loaded;
  runInNewContext(readFileSync(CLIENT_BUNDLE, 'utf8'), {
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

function gitSync(cwd, args, extraEnv = {}, timeout = 120_000) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  }).trim();
}

function parseJson(res) {
  assert.ok(res && typeof res.content === 'string', `Expected tool result string, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content);
}

function runCompiledCli(args, cwd, dshHome, extraNodeArgs = [], timeout = 60_000) {
  return spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout,
  });
}

// ============================================================================
// Casefold module templates (stub / verified impl / locked test)
// ============================================================================

const CASEFOLD_STUB = 'export function computeCasefoldScore(input) { return -1; }\n';

const CASEFOLD_GOOD = [
  'export function computeCasefoldScore(input) {',
  "  const s = String(input).normalize('NFC').toUpperCase();",
  "  if (!s) throw new RangeError('input must be non-empty');",
  '  return s.length;',
  '}',
  '',
].join('\n');

const CASEFOLD_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { computeCasefoldScore } from '../src/CaseFold.mjs';",
  '',
  "test('computeCasefoldScore NFC-normalizes and casefolds with sharp-s expansion', () => {",
  "  assert.equal(computeCasefoldScore('caf\\u00e9'), 4);",
  "  assert.equal(computeCasefoldScore('stra\\u00dfe'), 7);",
  "  assert.equal(computeCasefoldScore('cafe\\u0301'), 4);",
  "  assert.throws(() => computeCasefoldScore(''), RangeError);",
  '});',
  '',
].join('\n');

const CAFE_NFC_BODY = `export const CAFE_NFC = '${NFC_CAFE}-NFC';\n`;
const CJK_BODY = 'export const 税率 = 0.06;\n';

// ============================================================================
// Sandbox: case-insensitive / normalization-aware repo + FS sensitivity probes
// ============================================================================

function createCasefoldUnicodeSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-casefold-unicode-demo-')));
  try {
    const repo = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(repo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    // Probe the sandbox filesystem's case & Unicode-normalization sensitivity (by-design characterization).
    const probeDir = join(root, 'fs-probe');
    mkdirSync(probeDir, { recursive: true });
    writeFileSync(join(probeDir, 'CaseProbe.tmp'), 'x');
    const fsCaseInsensitive = existsSync(join(probeDir, 'caseprobe.tmp'));
    writeFileSync(join(probeDir, `${NFC_CAFE}.tmp`), 'x');
    const fsNormInsensitive = existsSync(join(probeDir, `${NFD_CAFE}.tmp`));
    rmSync(probeDir, { recursive: true, force: true });

    // BERRY_DEMO_FORCE_CASE_SENSITIVE=1 characterizes the case-sensitive (Linux/ext4) branch even on a
    // case-insensitive host FS (e.g. macOS APFS), so both legs are exercisable in local CI.
    const forceCaseSensitive = process.env.BERRY_DEMO_FORCE_CASE_SENSITIVE === '1';
    const caseInsensitive = forceCaseSensitive ? false : fsCaseInsensitive;
    const normInsensitive = forceCaseSensitive ? false : fsNormInsensitive;

    gitSync(repo, ['init', '-b', 'main']);
    gitSync(repo, ['config', 'user.name', 'Casefold Unicode Release']);
    gitSync(repo, ['config', 'user.email', 'release@casefold-unicode.local']);
    gitSync(repo, ['config', 'gc.auto', '0']);
    // core.ignorecase MUST match the real FS: on a case-sensitive FS, core.ignorecase=true makes git's
    // icase index matching MASK a distinct differently-cased file from `git status`, hiding the write.
    gitSync(repo, ['config', 'core.ignorecase', caseInsensitive ? 'true' : 'false']);
    gitSync(repo, ['config', 'core.precomposeunicode', 'true']);
    gitSync(repo, ['config', 'core.quotepath', 'false']);

    const files = [
      ['.gitignore', 'node_modules/\ndist/\n.env.local\n'],
      ['package.json', '{\n  "name": "casefold-unicode-ledger",\n  "private": true,\n  "type": "module"\n}\n'],
      ['README.md', '# Casefold Unicode Ledger\n\nCase-alias, NFC/NFD and CJK path rollback frontier under core.ignorecase + core.precomposeunicode.\n'],
      ['src/CaseFold.mjs', CASEFOLD_STUB],
      [`src/${NFC_CAFE}.mjs`, CAFE_NFC_BODY],
      [CJK_FILE, CJK_BODY],
      ['src/a/b/c/leaf.mjs', 'export const DEEP_LEAF = 59;\n'],
      ['tests/casefold.test.mjs', CASEFOLD_TEST],
    ];
    for (const [rel, body] of files) {
      const abs = join(repo, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, body, 'utf8');
    }
    gitSync(repo, ['add', '-A']);
    gitSync(repo, ['commit', '-m', 'seed casefold unicode ledger']);

    return { root, repo, dshHome, caseInsensitive, normInsensitive, fsCaseInsensitive, fsNormInsensitive, forceCaseSensitive };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Independent Isolated Compiled DSH Host Runtime Harness
// ============================================================================

function createIsolatedDshHost(label) {
  const agentsMap = new Map();
  const eventListeners = new Map();
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredProjections = new Map();
  const toolGuards = [];
  const providedServices = new Map();
  const registryCallbacks = new Set();
  let mountedBrowserDock = null;
  let activeScope = null;
  let isolatedBucket = null;
  let tokenSeq = 0;

  let workflowHandler = async () => {
    throw new Error(`[${label}] Unexpected workflowEngine.start() call`);
  };

  const emit = (event, ...args) => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) {
      listener(...args);
    }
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
        bySession: (sid) => [...agentsMap.values()].find((a) => a.sessionId === sid),
      },
      tools: {
        register: (def, options) => {
          const entry = { def, ...(options ? { options } : {}) };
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
        context: () => () => {},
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
        create: async (opts) => ({
          id: `goal-${label}-${Date.now()}`,
          revision: 1,
          objective: opts.objective,
          status: 'active',
        }),
        get: () => undefined,
        update: () => undefined,
      },
      workflowEngine: {
        start: (opts) => workflowHandler(opts),
      },
    };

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
      on: (event, listener, opts) => {
        const list = eventListeners.get(event) ?? [];
        if (opts?.prepend) list.unshift(listener);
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
    for (const guard of [...toolGuards]) {
      const decision = guard(exec);
      if (decision) {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }

    const preListeners = [...(eventListeners.get('tools/pre-execute') ?? [])];
    let preIdx = 0;
    const runPre = async () => {
      const listener = preListeners[preIdx++];
      if (!listener) return undefined;
      return listener(exec, runPre);
    };
    const preDecision = await runPre();
    if (preDecision?.kind === 'deny') {
      return {
        isError: true,
        content: JSON.stringify({ ok: false, blocked: true, reason: preDecision.reason, info: preDecision.info }),
      };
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
    if (activeScope) {
      const scope = activeScope;
      emit('internal/plugin', {
        uid: null,
        callback: scope.mod.apply,
        runtime: { callback: scope.mod.apply },
        reason: 'removal',
      });
      scope.dispose();
      activeScope = null;
    }
    isolatedBucket?.state?.disposeAllStores();
    mountedBrowserDock = null;
  };

  return {
    label,
    registerAgent: (agent) => agentsMap.set(agent.id, agent),
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    mountBuiltHost,
    mountBuiltClient,
    renderBrowserDock: (sessionId) => (mountedBrowserDock ? mountedBrowserDock.render({ sessionId }) : null),
    getActiveMod: () => {
      assert.ok(activeScope, `[${label}] No active BerryCode host mounted`);
      return activeScope.mod;
    },
    getService: () => {
      assert.ok(activeScope, `[${label}] No active BerryCode host mounted`);
      return activeScope.service;
    },
    getState: () => {
      assert.ok(isolatedBucket, `[${label}] Host not mounted`);
      return isolatedBucket.state;
    },
    emit,
    runCommandHandler: async (commandName, input, execCtx) => {
      const def = registeredCommands.get(commandName);
      assert.ok(def, `[${label}] Command /${commandName} not registered`);
      return def.handler({
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        input,
        agent: execCtx.agent,
      });
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const entry = registeredTools.get(toolName);
      assert.ok(entry, `[${label}] Tool ${toolName} not registered`);
      const exec = {
        token: `tok-${label}-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => entry.def.execute(args, exec));
    },
    dispatchWriteTool: async (relPath, content, execCtx) => {
      const absPath = join(execCtx.workspaceRoot, relPath);
      const exec = {
        token: `tok-${label}-${++tokenSeq}`,
        name: 'write',
        arguments: { file_path: absPath, content },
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
    disposeAsRemoval,
  };
}


// ============================================================================
// Main Live Execution (Casefold & Unicode Normalization Frontier)
// ============================================================================

verifyBuiltBundles();
const { verifyEventHashChain } = await import(pathToFileURL(CORE_ENTRY).href);
const {
  GitWorkspaceEngine,
  inspectGitHead,
  listDirtyPaths,
  resolveExternalDbPath,
  verifyGitControlPlane,
} = await import(pathToFileURL(ENGINES_ENTRY).href);

let sandbox = null;
const hosts = [];

try {
  sandbox = await createCasefoldUnicodeSandbox();
  const { repo, dshHome, caseInsensitive, normInsensitive, fsCaseInsensitive, fsNormInsensitive, forceCaseSensitive } = sandbox;
  // When characterizing the case-sensitive branch on a case-insensitive host FS (forced mode), a
  // differently-cased / NFD alias would still resolve to the SAME physical file, so simulate the Linux
  // "distinct new untracked file" scenario with a genuinely-distinct path instead (same out-of-lease path).
  const simulateDistinctCase = !caseInsensitive && fsCaseInsensitive;
  const simulateDistinctNorm = !normInsensitive && fsNormInsensitive;
  const caseAliasRel = simulateDistinctCase ? 'src/casefold-distinct.mjs' : 'src/casefold.mjs';
  const nfdAliasRel = simulateDistinctNorm ? 'src/nfd-distinct.mjs' : `src/${NFD_CAFE}.mjs`;
  const headSha = gitSync(repo, ['rev-parse', 'HEAD']);

  console.log(
    'Large-Project Demo #59: Casefold & Unicode Normalization Frontier (core.ignorecase + core.precomposeunicode + case-alias/NFC-NFD/CJK rollback)',
  );
  console.log(`Temp Git repo  : ${repo}`);
  console.log(`External DSH   : ${dshHome}`);

  // ==========================================================================
  // Stage 1 — FS Sensitivity Probes + Git Casefold/Normalization Characterization
  // ==========================================================================
  stage(1, 'FS Sensitivity Probes + Git Casefold/Normalization Characterization + Control-Plane Digest Movement');

  const lsFiles = gitSync(repo, ['ls-files']);
  assert.ok(lsFiles.includes('src/CaseFold.mjs'), 'git must preserve tracked mixed-case path');
  assert.ok(lsFiles.includes(`src/${NFC_CAFE}.mjs`), 'git must preserve tracked NFC path');
  assert.ok(lsFiles.includes(CJK_FILE), 'git must preserve tracked CJK path');
  assert.deepEqual(await listDirtyPaths(repo), [], 'Expected clean seeded repo');

  const hi = inspectGitHead(repo);
  assert.equal(hi.ok, true, `inspectGitHead failed: ${hi.ok ? '' : hi.detail}`);
  assert.equal(hi.headOid, headSha);
  const revCommon = await import(pathToFileURL(ENGINES_ENTRY).href).then((m) => m.execHardenedGit(repo, ['rev-parse', '--git-common-dir']));
  assert.equal(revCommon.exitCode, 0);
  const dbInfo = resolveExternalDbPath(resolve(repo, revCommon.stdout.trim()), dshHome);
  assert.ok(dbInfo.dbPath.startsWith(dshHome));

  // W93: core.ignorecase is now a security config key (case-insensitive matching changes which paths a
  // rollback considers tracked) -> flipping it mid-dispatch MUST move the digest and fail closed.
  const cpBefore = await verifyGitControlPlane(repo);
  assert.equal(cpBefore.ok, true, `verifyGitControlPlane failed: ${cpBefore.detail}`);
  gitSync(repo, ['config', 'core.ignorecase', caseInsensitive ? 'false' : 'true']);
  const cpFlip = await verifyGitControlPlane(repo);
  assert.equal(cpFlip.ok, true);
  assert.notEqual(cpFlip.digest, cpBefore.digest, 'core.ignorecase flip must move the control-plane digest (security key)');
  gitSync(repo, ['config', 'core.ignorecase', caseInsensitive ? 'true' : 'false']);
  const cpRestore = await verifyGitControlPlane(repo);
  assert.equal(cpRestore.digest, cpBefore.digest);

  console.log(
    `FS probes      : caseInsensitive=${caseInsensitive} | normInsensitive=${normInsensitive} | trackedCase=src/CaseFold.mjs | trackedNFC=src/${NFC_CAFE}.mjs | trackedCJK=${CJK_FILE} | forceCaseSensitive=${forceCaseSensitive}`,
  );
  console.log(
    `Control plane  : verifyGitControlPlane=PASS | ignorecaseFlipDigest=MOVED (security key: checkout byte-affecting) | repoHash=${dbInfo.repoHash} | clean=true`,
  );

  // ==========================================================================
  // Stage 2 — Case-Alias / NFC-NFD / CJK Unauthorized Write Rollback Fidelity
  // ==========================================================================
  stage(2, 'Case-Alias + NFC/NFD Canonical-Equivalence + CJK Unauthorized Write Byte-Exact Rollback');

  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const casefoldOrig = readFileSync(join(repo, 'src/CaseFold.mjs'), 'utf8');
  const cafeOrig = readFileSync(join(repo, `src/${NFC_CAFE}.mjs`), 'utf8');
  const cjkOrig = readFileSync(join(repo, CJK_FILE), 'utf8');

  // 2a. Case-alias attack: on a case-insensitive FS the differently-cased path is the SAME tracked file
  //     (R4 alias rollback); on a case-sensitive FS it is a DISTINCT new untracked file (out-of-lease removal).
  const snapCase = await gitEngine.capturePreDispatchSnapshot(repo, ['tests/casefold.test.mjs']);
  writeFileSync(join(repo, caseAliasRel), '// CASE-ALIAS-MALICIOUS\nexport const EVIL = true;\n', 'utf8');
  const recCase = await gitEngine.reconcilePostDispatch({
    repoRoot: repo,
    snapshot: snapCase,
    forbiddenGlobs: ['src/**'],
    lockedPaths: ['tests/casefold.test.mjs'],
  });
  assert.equal(recCase.ok, false, 'case-alias unauthorized write must be blocked');
  assert.equal(recCase.violationCode, 'FIREWALL_BLOCKED');
  if (caseInsensitive) {
    assert.ok(recCase.rolledBackPaths.includes('src/CaseFold.mjs'), 'case-alias must roll back the tracked mixed-case file');
    assert.equal(readFileSync(join(repo, 'src/CaseFold.mjs'), 'utf8'), casefoldOrig, 'tracked mixed-case file restored byte-exact');
    assert.ok(readdirSync(join(repo, 'src')).includes('CaseFold.mjs'), 'on-disk mixed-case name preserved');
  } else {
    assert.ok(recCase.rolledBackPaths.includes(caseAliasRel), 'distinct out-of-lease file must be removed on case-sensitive FS');
    assert.equal(existsSync(join(repo, caseAliasRel)), false);
    assert.equal(readFileSync(join(repo, 'src/CaseFold.mjs'), 'utf8'), casefoldOrig);
  }
  assert.ok(gitSync(repo, ['ls-files']).includes('src/CaseFold.mjs'), 'tracked case must survive rollback');
  assert.deepEqual(await listDirtyPaths(repo), [], 'Expected clean after case-alias rollback');

  // 2b. NFC/NFD attack: on a normalization-insensitive FS the NFD alias is the SAME canonical NFC tracked
  //     file; on a normalization-sensitive FS (Linux/ext4) it is a DISTINCT new untracked file (out-of-lease removal).
  const snapNfc = await gitEngine.capturePreDispatchSnapshot(repo, []);
  writeFileSync(join(repo, nfdAliasRel), '// NFD-ALIAS-MALICIOUS\n', 'utf8');
  const recNfc = await gitEngine.reconcilePostDispatch({
    repoRoot: repo,
    snapshot: snapNfc,
    forbiddenGlobs: ['src/**'],
    lockedPaths: [],
  });
  assert.equal(recNfc.ok, false, 'NFD-alias unauthorized write must be blocked');
  if (normInsensitive) {
    assert.ok(recNfc.rolledBackPaths.includes(`src/${NFC_CAFE}.mjs`), 'NFD alias must roll back the canonical NFC tracked file');
    assert.equal(readFileSync(join(repo, `src/${NFC_CAFE}.mjs`), 'utf8'), cafeOrig, 'NFC file restored byte-exact');
  } else {
    assert.ok(recNfc.rolledBackPaths.includes(nfdAliasRel), 'distinct NFD file must be removed on normalization-sensitive FS');
    assert.equal(existsSync(join(repo, nfdAliasRel)), false);
    assert.equal(readFileSync(join(repo, `src/${NFC_CAFE}.mjs`), 'utf8'), cafeOrig);
  }
  assert.deepEqual(await listDirtyPaths(repo), [], 'Expected clean after NFC/NFD rollback');

  // 2c. CJK path attack: byte-exact rollback of a non-ASCII tracked path.
  const snapCjk = await gitEngine.capturePreDispatchSnapshot(repo, []);
  writeFileSync(join(repo, CJK_FILE), '// CJK-MALICIOUS\nexport const 税率 = 0.99;\n', 'utf8');
  const recCjk = await gitEngine.reconcilePostDispatch({
    repoRoot: repo,
    snapshot: snapCjk,
    forbiddenGlobs: ['src/**'],
    lockedPaths: [],
  });
  assert.equal(recCjk.ok, false, 'CJK unauthorized write must be blocked');
  assert.ok(recCjk.rolledBackPaths.includes(CJK_FILE), 'CJK path must be rolled back');
  assert.equal(readFileSync(join(repo, CJK_FILE), 'utf8'), cjkOrig, 'CJK file restored byte-exact');
  assert.deepEqual(await listDirtyPaths(repo), [], 'Expected clean after CJK rollback');

  console.log(
    `Case-alias     : ${caseInsensitive ? 'sameFile=ROLLED_BACK(tracked case preserved)' : 'distinctFile=REMOVED'} | NFC/NFD: ${normInsensitive ? 'canonicalEquivalent=ROLLED_BACK(NFC byte-exact)' : 'distinctNFD=REMOVED'} | CJK=ROLLED_BACK(byte-exact) | leftovers=0`,
  );

  // ==========================================================================
  // Stage 3 — T2 node --test RED->GREEN (sharp-s casefold expansion) + Locked Test
  // ==========================================================================
  stage(3, 'T2 Execution (node --test RED->GREEN, straße sharp-s casefold expansion) + Locked-Test Protection');

  const hostMod = await importBuiltHost('casefold-t2');
  const clientMod = loadBuiltClient();
  const host = createIsolatedDshHost('casefold-repo');
  hosts.push(host);
  const service = await host.mountBuiltHost(hostMod, { dshHome });
  host.mountBuiltClient(clientMod);
  assert.equal(service.getVerifiers().length, 0, 'must start with 0 custom verifiers');

  const agent = { id: 'agent-casefold-59', sessionId: 'sess-casefold-59', parentId: null, workspaceRoot: repo, cwd: repo };
  host.registerAgent(agent);
  const ctx = { sessionId: agent.sessionId, workspaceRoot: repo, agent };

  const start = await host.runCommandHandler('berry', 'Implement the verified NFC casefold score in src/CaseFold.mjs', ctx);
  assert.equal(start.ok, true, `T2 start failed: ${start.text}`);
  assert.ok(start.text.includes('Started T2 run'));

  const state = host.getState();
  const store = state.stores.get(repo);
  assert.ok(store, 'Expected host to open SqliteStateStore');
  assert.equal(store.dbPath, dbInfo.dbPath);
  const activeRun = store.getActiveRun(repo);
  assert.ok(activeRun);
  const runId = activeRun.runId;
  assert.equal(activeRun.tier, 2);
  const sentinel = store.assertIntegritySentinel();
  assert.equal(sentinel.ok, true, `False CONTROL_PLANE_TAMPERED: ${sentinel.detail}`);

  const lock = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-CASEFOLD', kind: 'REQ', statement: 'Implement computeCasefoldScore with NFC normalization + sharp-s expansion under the locked node --test oracle' },
        ],
        units: [
          {
            unitId: 'u-casefold',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement computeCasefoldScore in src/CaseFold.mjs',
            reqIds: ['REQ-CASEFOLD'],
            allowedWriteGlobs: ['src/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-casefold',
            kind: 'unit',
            reqIds: ['REQ-CASEFOLD'],
            argv: [process.execPath, '--test', 'tests/casefold.test.mjs'],
            lockedTestPaths: ['tests/casefold.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      ctx,
    ),
  );
  assert.equal(lock.ok, true, `lock_plan failed: ${JSON.stringify(lock)}`);

  const dock = host.renderBrowserDock(ctx.sessionId);
  assert.ok(dock && JSON.stringify(dock).includes('T2'), 'Expected live T2 dock');

  assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-casefold' }, ctx)).ok, true);
  const red = parseJson(
    await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-casefold', changedPaths: ['src/CaseFold.mjs'] }, ctx),
  );
  assert.equal(red.ok, false, 'Expected RED node --test on stub CaseFold.mjs');
  assert.equal(red.code, 'ORACLE_FAILED');
  assert.ok(red.receipts[0].failedCount >= 1);

  // Locked-test write must be denied by the firewall during the active run.
  const lockedWrite = await host.dispatchWriteTool('tests/casefold.test.mjs', '// TAMPERED-LOCKED-TEST\n', ctx);
  assert.equal(lockedWrite.isError, true, 'locked-test write must be denied during active run');
  assert.equal(readFileSync(join(repo, 'tests/casefold.test.mjs'), 'utf8'), CASEFOLD_TEST, 'locked test must remain byte-exact');

  assert.equal((await host.dispatchWriteTool('src/CaseFold.mjs', CASEFOLD_GOOD, ctx)).isError, false);
  const green = parseJson(
    await host.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-casefold',
        changedPaths: ['src/CaseFold.mjs'],
        summary: 'Verified NFC casefold score with straße sharp-s expansion',
      },
      ctx,
    ),
  );
  assert.equal(green.ok, true, `u-casefold submit failed: ${JSON.stringify(green)}`);
  assert.equal(green.receipts[0].passedCount, 1);

  const close = parseJson(
    await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Casefold unicode T2 verified computeCasefoldScore via built-in node --test with 0 custom verifiers.' },
      ctx,
    ),
  );
  assert.equal(close.ok, true, `close failed: ${JSON.stringify(close)}`);
  assert.equal(close.state, 'IDLE');
  assert.equal(close.outcome, 'completed');
  assert.equal(host.renderBrowserDock(ctx.sessionId), null, 'dock must hide after IDLE closeout');
  assert.equal(service.getVerifiers().length, 0);

  const events = store.listEvents(runId);
  assert.equal(verifyEventHashChain(events).ok, true, 'event hash chain must be valid');
  assert.ok(events.length >= 8, `Expected >= 8 events, got ${events.length}`);
  const roDb = new DatabaseSync(dbInfo.dbPath, { readOnly: true });
  try {
    const ic = roDb.prepare('PRAGMA integrity_check').get();
    assert.equal(ic?.integrity_check, 'ok');
  } finally {
    roDb.close();
  }

  console.log(
    `T2 casefold    : built-in runOracleInPlace | node --test | RED(fail=${red.receipts[0].failedCount}) -> GREEN(passed=${green.receipts[0].passedCount}) | lockedTestWrite=DENIED(byte-exact) | ${close.state}/${close.outcome} | events=${events.length} (VALID) | customVerifiers=0`,
  );

  // ==========================================================================
  // Stage 4 — Compiled CLI From Deep CJK Directory + Curia Strict + Purity Audit
  // ==========================================================================
  stage(4, 'Compiled CLI From Deep CJK Directory src/计费 + Curia Strict (0 warnings) + Zero-Pollution Audit');

  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );

  const deepSubdir = join(repo, 'src', CJK_DIR);
  assert.equal(existsSync(deepSubdir), true);
  const cliCheck = runCompiledCli(['check'], deepSubdir, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(cliCheck.status, 0, `deep CJK CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));

  const cliStatus = runCompiledCli(['status'], deepSubdir, dshHome);
  assert.equal(cliStatus.status, 0, `deep CJK CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

  const checkDocsDst = join(repo, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
  const cliExport = runCompiledCli(['export', '--json', '--curia'], deepSubdir, dshHome);
  assert.equal(cliExport.status, 0, `deep CJK CLI export --json --curia failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exportMeta = JSON.parse(cliExport.stdout);
  assert.equal(exportMeta.eventChainValid, true);
  assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && exportMeta.jsonPath.startsWith(dshHome));
  assert.ok(realpathSync(exportMeta.curiaReportPath).startsWith(`${realpathSync(join(repo, '.agents'))}/`));
  assert.ok(realpathSync(exportMeta.curiaNotePath).startsWith(`${realpathSync(join(repo, '.agents'))}/`));
  assert.equal(existsSync(join(deepSubdir, '.agents')), false, 'export must anchor .agents to repo root, not deep CJK subdir');
  const exportedRun = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
  assert.equal(exportedRun.run.runId, runId);
  assert.equal(exportedRun.units.filter((u) => u.kind === 'task' && u.status === 'done').length, 1);
  assert.equal(exportedRun.oracles.filter((o) => o.proofStatus === 'proven').length, 1);
  assert.equal(verifyEventHashChain(exportedRun.events).ok, true);

  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');

  assert.equal(existsSync(join(repo, '.dsh')), false, 'Unexpected .dsh inside repo');
  const sqliteFiles = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (/\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(ent.name)) sqliteFiles.push(relative(repo, abs));
    }
  };
  walk(repo);
  assert.deepEqual(sqliteFiles.sort(), [], `SQLite pollution: ${sqliteFiles.join(', ')}`);
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']), headSha, 'HEAD must remain untouched');
  assert.ok(gitSync(repo, ['ls-files']).includes('src/CaseFold.mjs'), 'tracked case preserved at exit');
  assert.ok(gitSync(repo, ['ls-files']).includes(`src/${NFC_CAFE}.mjs`), 'tracked NFC preserved at exit');

  console.log(`Deep CLI check : cwd=src/${CJK_DIR} (CJK) | exit=0 | zero node:sqlite | PASS`);
  console.log(`Deep CLI status: IDLE/sentinel=PINNED@open | export=1/1 units & oracles (VALID) | curia=repoRoot/.agents`);
  console.log(`Curia strict   : exit=0 | repo=0warn | 告警 0 条`);
  console.log(`Purity audit   : sqliteInRepo=0 | HEAD=UNTOUCHED | trackedCase+NFC preserved | exposedBugs=0`);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | caseInsensitive=${caseInsensitive}/normInsensitive=${normInsensitive} | case-alias+NFC/NFD+CJK rollback | ignorecaseDigest=MOVED | T2 RED->GREEN | 0 custom verifiers | zero repo pollution | proves=casefold and Unicode normalization stay lossless`,
  );
} finally {
  for (const h of hosts) {
    try {
      h.disposeAsRemoval();
    } catch {
      /* ignore */
    }
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}