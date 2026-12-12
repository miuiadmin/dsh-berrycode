import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
// release-markets.mjs is private-only (stripped from the public mirror): load it lazily and skip its block where absent.
const MARKETS_SCRIPT = resolve(REPO_ROOT, 'scripts', 'release-markets.mjs');
const markets = existsSync(MARKETS_SCRIPT) ? await import(pathToFileURL(MARKETS_SCRIPT).href) : null;
const { announce, awesomeDshPlugin } = markets ?? ({} as Partial<typeof import('../scripts/release-markets.mjs')>);
const DSH_HOST_DIR = join(REPO_ROOT, 'packages', 'dsh-host');
const README_PATH = join(REPO_ROOT, 'README.md');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SEMVER_RANGE_TOKEN_RE = /(?:>=|<=|>|<|\^|~|=)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;

interface PackageJsonShape {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly license?: unknown;
  readonly type?: unknown;
  readonly author?: unknown;
  readonly description?: unknown;
  readonly homepage?: unknown;
  readonly bugs?: { readonly url?: unknown } | unknown;
  readonly repository?: {
    readonly type?: unknown;
    readonly url?: unknown;
    readonly directory?: unknown;
  } | unknown;
  readonly keywords?: unknown;
  readonly engines?: Record<string, unknown>;
  readonly dsh?: {
    readonly bundle?: { readonly patch?: unknown };
    readonly client?: { readonly platform?: unknown; readonly inject?: unknown };
  };
  readonly exports?: Record<string, unknown>;
  readonly files?: unknown;
  readonly dependencies?: Record<string, unknown>;
  readonly optionalDependencies?: Record<string, unknown>;
}

interface NpmPackEntry {
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly files: readonly { readonly path: string }[];
  readonly entryCount: number;
}

interface BuiltCommandDef {
  readonly definitionId?: string;
  readonly name: string;
  readonly description?: string;
  readonly usage?: string;
  readonly handler?: (invocation: Record<string, unknown>) => Promise<{ readonly kind?: string; readonly text?: string; readonly ok?: boolean }>;
  readonly execute: (
    execCtx: {
      readonly sessionId?: string;
      readonly workspaceRoot?: string;
      readonly agent?: {
        readonly id: string;
        readonly sessionId: string;
        readonly workspaceRoot: string;
        readonly cwd: string;
      };
      readonly reply?: (text: string) => Promise<void> | void;
    },
    args: string,
  ) => Promise<string>;
}

interface BuiltHostModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly provide: readonly string[];
  readonly apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => {
    readonly getActiveRunSummary: (sessionId: string) => Record<string, unknown> | null;
  };
  readonly acquireRetainedState: (pluginName: string) => {
    readonly state: {
      readonly sessionToRun: Map<string, unknown>;
      readonly disposeAllStores: () => void;
    };
  };
}

function readPackageJson(pkgDir: string): PackageJsonShape {
  return JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as PackageJsonShape;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractMarkdownSection(markdown: string, heading: string): string {
  const headingLine = `## ${heading}`;
  const startIdx = markdown.indexOf(headingLine);
  expect(startIdx, `Missing "${headingLine}" section in README.md`).toBeGreaterThanOrEqual(0);
  const afterHeading = startIdx + headingLine.length;
  const nextSectionMatch = /\r?\n##\s+/.exec(markdown.slice(afterHeading));
  return nextSectionMatch
    ? markdown.slice(startIdx, afterHeading + nextSectionMatch.index)
    : markdown.slice(startIdx);
}

function initTempGitRepo(rootDir: string, name: string): string {
  const repoDir = join(rootDir, name);
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Berry Contract Test'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'contract@berrycode.test'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'index.ts'), 'export const ready = true;\n', 'utf8');
  execFileSync('git', ['add', 'index.ts'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

function createMockCordisHost() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const commandsMap = new Map<string, BuiltCommandDef>();
  const toolsMap = new Map<string, unknown>();
  const cleanups: Array<() => void> = [];
  let wfSeq = 0;

  const emit = async (event: string, ...args: unknown[]): Promise<void> => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      await fn(...args);
    }
  };

  const services: Record<string, unknown> = {
    agents: {
      get: () => undefined,
      list: () => [],
      bySession: () => undefined,
    },
    tools: {
      register: (def: { readonly name: string }) => {
        toolsMap.set(def.name, def);
        return () => {
          toolsMap.delete(def.name);
        };
      },
      guard: () => () => {},
      get: (toolName: string) => toolsMap.get(toolName),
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
      context: () => () => {},
    },
    sessionProjections: {
      register: () => () => {},
      appendPluginRecord: () => {},
    },
    goals: {
      get: () => null,
      create: ({ objective }: { readonly objective: string }) => ({
        id: 'goal-contract-1',
        revision: 1,
        objective,
        status: 'active',
      }),
      update: () => ({ ok: true }),
    },
    workflowEngine: {
      start: async ({ parent }: { readonly parent?: { readonly id?: string; readonly sessionId?: string } }) => {
        wfSeq += 1;
        const wfId = `wf-contract-${wfSeq}`;
        const childA = { id: `${wfId}-auditor-1`, sessionId: `${wfId}-sess-1`, parentId: parent?.id ?? null };
        const childB = { id: `${wfId}-auditor-2`, sessionId: `${wfId}-sess-2`, parentId: parent?.id ?? null };
        await emit('agent/created', childA);
        await emit('agent/created', childB);
        await emit('session/event', {
          type: 'tool/completed',
          agentId: childA.id,
          toolName: 'read',
          status: 'ok',
          payload: { callId: `${wfId}-call-1` },
        });
        await emit('session/event', {
          type: 'tool/completed',
          agentId: childB.id,
          toolName: 'grep',
          status: 'ok',
          payload: { callId: `${wfId}-call-2` },
        });
        return {
          id: wfId,
          agentsStarted: 2,
          result: Promise.resolve({
            verdict: 'CONTINUE',
            requirementAudit: [],
            scopeDrift: [],
            qualityRisks: [],
            remediationTasks: [],
            summary: 'Contract audit completed cleanly.',
          }),
        };
      },
    },
  };

  const ctx: Record<string, unknown> = {
    ...services,
    get: (svcName: string) => services[svcName],
    provide: (svcName: string, val: unknown) => {
      services[svcName] = val;
    },
    inject: (deps: readonly string[], cb: (subCtx: Record<string, unknown>) => void) => {
      if (deps.every((d) => d in services)) {
        void cb(ctx);
      }
      return () => {};
    },
    on: (event: string, fn: (...args: unknown[]) => unknown, opts?: { readonly prepend?: boolean }) => {
      const list = listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        const idx = cur ? cur.indexOf(fn) : -1;
        if (idx >= 0) cur!.splice(idx, 1);
      };
    },
    plugin: () => undefined,
    effect: (fn: () => (() => void) | void) => {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
  };

  return {
    ctx,
    commandsMap,
    dispose: () => {
      while (cleanups.length > 0) cleanups.pop()?.();
    },
  };
}

describe('marketplace & release contract', () => {
  it('1. enforces DSH Plugin Marketplace Metadata Contract in packages/dsh-host/package.json', () => {
    const pkg = readPackageJson(DSH_HOST_DIR);

    expect(pkg.name).toBe('dsh-berrycode');
    expect(typeof pkg.version).toBe('string');
    expect(pkg.version as string).toMatch(SEMVER_RE);
    expect(pkg.license).toBe('MIT');

    const authorStr =
      typeof pkg.author === 'string'
        ? pkg.author.trim()
        : typeof pkg.author === 'object' && pkg.author !== null && typeof (pkg.author as { name?: unknown }).name === 'string'
          ? (pkg.author as { name: string }).name.trim()
          : '';
    expect(authorStr.length).toBeGreaterThan(0);

    expect(typeof pkg.description).toBe('string');
    expect((pkg.description as string).trim().length).toBeGreaterThan(0);

    expect(typeof pkg.homepage).toBe('string');
    expect((pkg.homepage as string).trim().length).toBeGreaterThan(0);

    const bugs = pkg.bugs as { readonly url?: unknown } | undefined;
    expect(typeof bugs?.url).toBe('string');
    expect((bugs?.url as string).trim().length).toBeGreaterThan(0);

    const repo = pkg.repository as { readonly type?: unknown; readonly url?: unknown; readonly directory?: unknown } | undefined;
    expect(typeof repo?.type).toBe('string');
    expect((repo?.type as string).trim().length).toBeGreaterThan(0);
    expect(typeof repo?.url).toBe('string');
    expect((repo?.url as string).trim().length).toBeGreaterThan(0);
    expect(typeof repo?.directory).toBe('string');
    expect((repo?.directory as string).trim().length).toBeGreaterThan(0);

    expect(Array.isArray(pkg.keywords)).toBe(true);
    const keywords = pkg.keywords as string[];
    expect(keywords).toContain('dsh-plugin');
    expect(keywords).toContain('deepseek-harness');

    expect(pkg.engines?.node).toBe('>=22.19.0');
    expect(typeof pkg.engines?.dsh).toBe('string');
    expect((pkg.engines?.dsh as string).trim().length).toBeGreaterThan(0);
    expect(pkg.engines?.dsh as string).toMatch(SEMVER_RANGE_TOKEN_RE);

    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml');
    expect(existsSync(join(DSH_HOST_DIR, 'cordis.patch.yml'))).toBe(true);
    expect(pkg.dsh?.client?.platform).toBe('web');

    expect(Array.isArray(pkg.dsh?.client?.inject)).toBe(true);
    const clientInject = pkg.dsh?.client?.inject as string[];
    expect(clientInject).toEqual(
      expect.arrayContaining([
        '@deepseek-ai/dsh-client-connection',
        '@deepseek-ai/dsh-client-ui-conversation',
        '@deepseek-ai/dsh-client-ui-layout',
      ]),
    );
    expect(clientInject.filter((svc) => svc.startsWith('@deepseek-ai/dsh-client-'))).toHaveLength(3);

    expect(pkg.exports).toBeDefined();
    expect(Object.keys(pkg.exports ?? {})).toEqual(expect.arrayContaining(['.', './client', './package.json']));

    const deps = pkg.dependencies ?? {};
    const workspaceDeps = Object.entries(deps).filter(([, spec]) => typeof spec === 'string' && spec.startsWith('workspace:'));
    expect(workspaceDeps).toEqual([]);
  });

  it('2. enforces Release Tarball Filename & README.md Install URL Parity for web and headless profiles', () => {
    const pkg = readPackageJson(DSH_HOST_DIR);
    const version = pkg.version as string;
    const expectedFilename = `dsh-berrycode-${version}.tgz`;

    const proc = spawnSync('npm', ['pack', '--json', '--dry-run', '--ignore-scripts'], {
      cwd: DSH_HOST_DIR,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(30000)),
    });
    expect(proc.error, `npm pack failed to spawn: ${String(proc.error)}`).toBeUndefined();
    expect(proc.signal).toBeNull();
    expect(proc.status, `npm pack exited non-zero:\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`).toBe(0);

    const parsed = JSON.parse(proc.stdout) as NpmPackEntry[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    const packEntry = parsed[0]!;
    expect(packEntry.filename).toBe(expectedFilename);

    const readme = readFileSync(README_PATH, 'utf8');
    const installSection = extractMarkdownSection(readme, '安装插件（DSH）');
    const expectedReleasePath = `releases/download/v${version}/${expectedFilename}`;
    const escapedReleasePath = escapeRegExp(expectedReleasePath);

    expect(installSection).toMatch(
      new RegExp(`dsh\\s+plugin\\s+--profile\\s+web\\s+add\\s+https://[^\\s]+/${escapedReleasePath}\\b`),
    );
    expect(installSection).toMatch(
      new RegExp(`dsh\\s+plugin\\s+--profile\\s+headless\\s+add\\s+https://[^\\s]+/${escapedReleasePath}\\b`),
    );
  });

  it('3. verifies Documented Slash Commands Live Execution Parity on built packages/dsh-host/lib/index.js', async () => {
    const builtEntryPath = join(DSH_HOST_DIR, 'lib', 'index.js');
    expect(existsSync(builtEntryPath), `Missing built bundle at ${builtEntryPath}`).toBe(true);

    const readme = readFileSync(README_PATH, 'utf8');
    const installSection = extractMarkdownSection(readme, '安装插件（DSH）');
    for (const token of [
      '/berry <目标>',
      '/berry ultracode <目标>',
      '/berry superctx <目标>',
      '/ultracode',
      '/superctx',
      '/berry status',
      '/berry review',
      '/berry assess',
      '/berry pause',
      '/berry resume',
      '/berry amend',
      '/berry export',
      '/berry selftest',
    ]) {
      expect(installSection, `README.md install section must document "${token}"`).toContain(token);
    }

    const mod = (await import(pathToFileURL(builtEntryPath).href)) as BuiltHostModule;
    const tempRoot = mkdtempSync(join(tmpdir(), 'berry-release-contract-'));
    const dshHome = join(tempRoot, 'dsh-home');
    mkdirSync(dshHome, { recursive: true });
    const repoT2 = initTempGitRepo(tempRoot, 'repo-t2');
    const repoT3 = initTempGitRepo(tempRoot, 'repo-t3');
    const repoUltraAlias = initTempGitRepo(tempRoot, 'repo-ultra-alias');

    const host = createMockCordisHost();
    const retained = mod.acquireRetainedState(mod.name);

    try {
      mod.apply(host.ctx, { dshHome, runAnalyzers: false });

      expect(host.commandsMap.has('berry')).toBe(true);
      expect(host.commandsMap.has('ultracode')).toBe(true);
      const berryCmd = host.commandsMap.get('berry')!;
      const ultracodeCmd = host.commandsMap.get('ultracode')!;
      expect(typeof berryCmd.execute).toBe('function');
      expect(typeof berryCmd.handler).toBe('function');
      expect(typeof ultracodeCmd.execute).toBe('function');
      expect(typeof ultracodeCmd.handler).toBe('function');

      const makeExecCtx = (sessionId: string, workspaceRoot: string) => ({
        sessionId,
        workspaceRoot,
        agent: { id: `agent-${sessionId}`, sessionId, workspaceRoot, cwd: workspaceRoot },
      });

      const assertCleanDispatch = async (
        label: string,
        cmd: BuiltCommandDef,
        args: string,
        execCtx: ReturnType<typeof makeExecCtx>,
      ): Promise<string> => {
        const output = await cmd.execute(execCtx, args);
        expect(typeof output, `${label} must return string output`).toBe('string');
        expect(output.trim().length, `${label} output must be non-empty`).toBeGreaterThan(0);
        expect(output, `${label} must not return Unknown command`).not.toMatch(/unknown command/i);
        expect(output, `${label} must not fall back to Usage help`).not.toContain('Usage: /berry <objective>');
        return output;
      };

      const ctxT2 = makeExecCtx('sess-contract-t2', repoT2);

      // Default <objective> -> T2 SCOPING
      const startOut = await assertCleanDispatch('default <objective>', berryCmd, 'Implement marketplace contract check', ctxT2);
      expect(startOut).toContain('Started T2 run');

      // status
      const statusOut = await assertCleanDispatch('status', berryCmd, 'status', ctxT2);
      expect(statusOut).toContain('BerryCode status:');
      expect(statusOut).toContain('tier=T2');

      // review
      const reviewOut = await assertCleanDispatch('review', berryCmd, 'review', ctxT2);
      const reviewJson = JSON.parse(reviewOut) as { readonly ok?: boolean };
      expect(reviewJson.ok).toBe(true);

      // amend
      const amendOut = await assertCleanDispatch('amend', berryCmd, 'amend Add release tarball verification', ctxT2);
      expect(amendOut).toContain('Human amend token issued');

      // assess
      const assessOut = await assertCleanDispatch('assess', berryCmd, 'assess', ctxT2);
      expect(assessOut).toMatch(/^评估完成 \((?:CONTINUE|REMEDIATION_REQUIRED|REFINE_NEXT_SLICE|READY_FOR_100PCT_CLOSEOUT|PAUSE_FOR_HUMAN)\)$/);

      // pause
      const pauseOut = await assertCleanDispatch('pause', berryCmd, 'pause', ctxT2);
      expect(pauseOut).toContain('-> PAUSED');

      // resume
      const resumeOut = await assertCleanDispatch('resume', berryCmd, 'resume', ctxT2);
      expect(resumeOut).toContain('Resumed run');

      // export
      const exportOut = await assertCleanDispatch('export', berryCmd, 'export --json', ctxT2);
      expect(existsSync(exportOut.trim()), `export path must exist on disk: ${exportOut}`).toBe(true);

      // selftest
      const selftestOut = await assertCleanDispatch('selftest', berryCmd, 'selftest', ctxT2);
      expect(selftestOut).toContain('BerryCode selftest: PASS (17/17)');

      // ultracode via /berry ultracode <objective>
      const ctxT3 = makeExecCtx('sess-contract-t3', repoT3);
      const berryUltraOut = await assertCleanDispatch(
        'ultracode',
        berryCmd,
        'ultracode Build full autonomous release pipeline',
        ctxT3,
      );
      expect(berryUltraOut).toContain('Started T3 run');

      // /ultracode alias via direct command registration
      const ctxAlias = makeExecCtx('sess-contract-ultra-alias', repoUltraAlias);
      const aliasOut = await assertCleanDispatch(
        '/ultracode alias',
        ultracodeCmd,
        'Verify direct ultracode command parity',
        ctxAlias,
      );
      expect(aliasOut).toContain('Started T3 run');
    } finally {
      host.dispose();
      retained.state.disposeAllStores();
      retained.state.sessionToRun.clear();
      rmSync(tempRoot, { recursive: true, force: true });
    }
    // 11 个 /berry 子命令 + 3 个临时 git 仓库，在负载机器上 15s 默认值不够：
    // 超时会在同文件留下未清理的 retained state，把后续用例连累成 "Session already bound"。
  }, 45_000);

  it('4. enforces Version, License, Module Type, Files Allowlist, and Zero Runtime workspace:* Across All 4 Publishable Packages', () => {
    const publishablePackageDirs = [
      join(REPO_ROOT, 'packages', 'dsh-host'),
      join(REPO_ROOT, 'packages', 'cli'),
      join(REPO_ROOT, 'extensions', 'dsh-berrycode-mutator'),
      join(REPO_ROOT, 'extensions', 'dsh-berrycode-parallel'),
    ] as const;

    expect(publishablePackageDirs).toHaveLength(4);

    for (const pkgDir of publishablePackageDirs) {
      const pkg = readPackageJson(pkgDir);
      const label = `${pkgDir}/package.json`;

      expect(pkg.version, `${label} version`).toBe('2.1.48');
      expect(pkg.license, `${label} license`).toBe('MIT');
      expect(pkg.type, `${label} type`).toBe('module');

      expect(Array.isArray(pkg.files), `${label} must define explicit "files" allowlist`).toBe(true);
      const files = pkg.files as unknown[];
      expect(files.length, `${label} "files" allowlist must be non-empty`).toBeGreaterThan(0);
      for (const entry of files) {
        expect(typeof entry, `${label} "files" entry must be a string`).toBe('string');
        expect((entry as string).trim().length, `${label} "files" entry must be non-empty`).toBeGreaterThan(0);
      }

      const runtimeDeps = {
        ...(pkg.dependencies ?? {}),
        ...(pkg.optionalDependencies ?? {}),
      };
      const badRuntimeDeps = Object.entries(runtimeDeps).filter(
        ([, spec]) => typeof spec === 'string' && spec.startsWith('workspace:'),
      );
      expect(badRuntimeDeps, `${label} must have zero runtime workspace:* dependencies`).toEqual([]);
    }
  });
});

/** In-memory stand-in for `gh` covering only the argv shapes release-markets.mjs issues. Records every call; never touches the network. */
function createGhMock(init: { prs: unknown[]; refs: Record<string, string>; main: string; comments?: Record<string, string[]> }) {
  const fork = 'miuiadmin/awesome-dsh-plugin', upstream = 'awesome-dsh-plugin/awesome-dsh-plugin';
  const path = 'data/plugins/miuiadmin__dsh-berrycode--packages-dsh-host.yml';
  const st = {
    prs: init.prs as Array<{
      number: number; title: string; url: string; state: string; headRefName: string; headRefOid: string; headRepositoryOwner: { login: string };
    }>,
    refs: { ...init.refs },
    main: init.main,
    files: { 'add-dsh-berrycode': 'x', [path]: '' } as Record<string, string>,
    comments: init.comments ?? {},
    discussion: [] as string[],
    nextPr: 20678,
    nextObj: 1,
    objects: [] as string[],
  };
  const calls: string[][] = [];
  const oid = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 40);
  const gh = (argv: string[]): string => {
    calls.push(argv);
    const a = argv.join(' ');
    const flag = (name: string) => argv[argv.indexOf(name) + 1];
    if (a.startsWith('pr list')) {
      return JSON.stringify(st.prs.filter((p) => p.state === 'open' && p.title.includes('Bump miuiadmin/dsh-berrycode')).map((p) => ({ ...p })));
    }
    if (a.startsWith('pr create')) {
      const url = `https://github.com/${upstream}/pull/${st.nextPr}`;
      const head = flag('--head').split(':')[1]!;
      st.prs.push({
        number: st.nextPr++, title: flag('--title'), url, state: 'open', headRefName: head, headRefOid: st.refs[head]!,
        headRepositoryOwner: { login: 'miuiadmin' },
      });
      return url;
    }
    if (a.includes(`repos/${upstream}/git/ref/heads/main`)) return st.main; // --jq .object.sha
    const refHead = new RegExp(`^api repos/${fork}/git/refs/heads/(\\S+)$`).exec(a);
    if (refHead) {
      const sha = st.refs[refHead[1]!];
      if (!sha) throw new Error(`gh: Reference does not exist (HTTP 422)`);
      return JSON.stringify({ ref: `refs/heads/${refHead[1]}`, object: { sha } });
    }
    if (a.startsWith(`api -X PATCH repos/${fork}/git/refs/heads/`)) {
      const br = /refs\/heads\/(\S+)$/.exec(argv[3]!)![1]!;
      if (!st.refs[br]) throw new Error(`gh: Reference does not exist (HTTP 422)`);
      st.refs[br] = argv.find((x) => x.startsWith('sha='))!.slice(4);
      return JSON.stringify({ object: { sha: st.refs[b] } });
    }
    if (a.startsWith(`api -X POST repos/${fork}/git/refs`)) {
      const sha = argv.find((x) => x.startsWith('sha='))!.slice(4);
      const name = argv.find((x) => x.startsWith('ref='))!.replace('ref=refs/heads/', '');
      const known = new Set([st.main, ...Object.values(st.refs), ...[...Object.keys(st.files), ...st.objects].map((k) => k.split('@')[1])]);
      if (!known.has(sha)) throw new Error('gh: Object does not exist (HTTP 422)');
      st.refs[name] = sha;
      return JSON.stringify({ ref: `refs/heads/${name}`, object: { sha } });
    }
    if (a.includes(`repos/${fork}/git/blobs`) || a.includes(`repos/${fork}/git/trees`) || a.includes(`repos/${fork}/git/commits`)) {
      const sha = oid(String(st.nextObj++));
      st.objects.push(`${path}@${sha}`);
      return JSON.stringify({ sha });
    }
    const contents = new RegExp(`^api repos/([^/]+/[^/]+)/contents/([^?]+)(?:\\?ref=(\\S+))?$`).exec(a);
    if (contents) {
      const [, repo, p, ref] = contents;
      const content = repo === fork ? (st.files[`${p}@${st.refs[ref!]}`] ?? '') : (st.files[p] ?? '');
      return JSON.stringify({ sha: oid(content || 'empty'), content: Buffer.from(content).toString('base64') });
    }
    if (a.startsWith('api -X PUT')) {
      const p = /contents\/([^?]+)$/.exec(argv[3]!)![1]!;
      const body = JSON.parse(readFileSync(flag('--input'), 'utf8')) as { branch: string; content: string };
      const content = Buffer.from(body.content, 'base64').toString('utf8');
      const sha = oid(`${p}:${content}:${st.nextObj++}`);
      st.files[`${p}@${sha}`] = content;
      st.refs[body.branch] = sha;
      return JSON.stringify({ commit: { sha } });
    }
    if (a.startsWith('issue comment')) {
      const n = argv[2]!, repo = flag('--repo');
      const body = flag('--body');
      (st.comments[`${repo}#${n}`] ??= []).push(body);
      return `https://github.com/${repo}/issues/${n}#comment-${st.comments[`${repo}#${n}`]!.length}`;
    }
    const listComments = /^api repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments/.exec(a);
    // `--jq .[].body` prints one JSON string per comment (the real gh output shape the script parses).
    if (listComments) return (st.comments[`${listComments[1]}#${listComments[2]}`] ?? []).map((b) => JSON.stringify(b)).join('\n');
    if (a.includes('addDiscussionComment')) {
      st.discussion.push(argv.find((x) => x.startsWith('body='))!.slice(5));
      return 'https://github.com/deepseek-ai/deepseek-harness/discussions/14530#discussioncomment-1';
    }
    if (a.includes('discussion(number:14530)')) return JSON.stringify({ id: 'D_disc', bodies: st.discussion });
    if (a.startsWith('release view')) return '- **Fast**\n- **Safe**';
    throw new Error(`gh mock: unexpected argv ${JSON.stringify(argv)}`);
  };
  return { calls, st, io: { gh, log: () => {} } };
}

describe.skipIf(!markets)('release-markets.mjs: one awesome-dsh-plugin PR, idempotent announce (mocked gh, no network)', () => {
  const entry = 'data/plugins/miuiadmin__dsh-berrycode--packages-dsh-host.yml';
  const oldPr = (branch: string, head: string) => [
    {
      number: 20665, title: 'Bump miuiadmin/dsh-berrycode#dsh-host tarball to v2.0.3',
      url: 'https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/20665', state: 'open',
      headRefName: branch, headRefOid: head, headRepositoryOwner: { login: 'miuiadmin' },
    },
  ];

  it('5a. updates the existing open PR instead of opening a duplicate (branch name carried a version, so lookup missed it)', () => {
    const m = createGhMock({ prs: oldPr('bump-dsh-berrycode-v203', 'c203'), refs: { 'bump-dsh-berrycode-v203': 'c203' }, main: 'main1' });
    m.st.files[`${entry}@c203`] = 'tarball: releases/download/v2.0.3/dsh-berrycode-2.0.3.tgz';
    const out = awesomeDshPlugin('2.0.5', 'v2.0.5', 'https://github.com/miuiadmin/dsh-berrycode/releases/tag/v2.0.5', m.io);
    expect(out).toBe('awesome-dsh-plugin: updated https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/20665');
    expect(m.calls.some((c) => c[0] === 'pr' && c[1] === 'create')).toBe(false);
    expect(m.calls.some((c) => c.join(' ').includes('--search') && c.join(' ').includes('"Bump miuiadmin/dsh-berrycode"'))).toBe(true);
    const newSha = m.st.refs['bump-dsh-berrycode-v203']!;
    expect(newSha).not.toBe('c203');
    expect(m.st.files[`${entry}@${newSha}`]).toContain('releases/download/v2.0.5/dsh-berrycode-2.0.5.tgz');
    // The existing branch was committed on top, never force-reset to bare upstream main (GitHub would auto-close the PR).
    expect(m.calls.some((c) => c[1] === '-X' && c[2] === 'PATCH')).toBe(false);
  });

  it('5b. recreates a deleted branch at the PR head commit (the HTTP 422 "Reference does not exist" case) and still updates the same PR', () => {
    const m = createGhMock({ prs: oldPr('bump-dsh-berrycode-v205', 'c205'), refs: {}, main: 'main1' });
    m.st.files[`${entry}@c205`] = 'tarball: releases/download/v2.0.5/dsh-berrycode-2.0.5.tgz';
    const out = awesomeDshPlugin('2.0.6', 'v2.0.6', 'https://github.com/miuiadmin/dsh-berrycode/releases/tag/v2.0.6', m.io);
    expect(out).toContain('pull/20665');
    expect(out).toContain('updated');
    // Reattached at the recorded head commit, then the bump was committed on top (never reset to bare main).
    expect(m.calls.some((c) => c.join(' ').includes('sha=c205'))).toBe(true);
    expect(m.st.refs['bump-dsh-berrycode-v205']).not.toBe('c205');
    expect(m.calls.some((c) => c[1] === '-X' && c[2] === 'PATCH')).toBe(false);
    expect(m.calls.some((c) => c[0] === 'pr' && c[1] === 'create')).toBe(false);
  });

  it('5c. builds a new commit from main + our file when the old head object is gone too; the ref never points at bare main', () => {
    const m = createGhMock({ prs: oldPr('bump-dsh-berrycode-v205', 'c205'), refs: {}, main: 'main1' });
    m.st.files[entry] = 'tarball: releases/download/v2.0.3/dsh-berrycode-2.0.3.tgz';
    const out = awesomeDshPlugin('2.0.6', 'v2.0.6', 'https://github.com/miuiadmin/dsh-berrycode/releases/tag/v2.0.6', m.io);
    expect(out).toContain('pull/20665');
    expect(m.calls.some((c) => c.join(' ').includes('git/commits'))).toBe(true);
    expect(m.st.refs['bump-dsh-berrycode-v205']).not.toBe('main1');
    expect(m.calls.some((c) => c[0] === 'pr' && c[1] === 'create')).toBe(false);
  });

  it('5d. opens exactly one PR when none is open, and reuses it on the next version', () => {
    const m = createGhMock({ prs: [], refs: {}, main: 'main1' });
    m.st.files[`${entry}@main1`] = 'tarball: releases/download/v2.0.3/dsh-berrycode-2.0.3.tgz'; // file on upstream main
    const first = awesomeDshPlugin('2.0.5', 'v2.0.5', 'u', m.io);
    expect(first).toBe('awesome-dsh-plugin: opened https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/20678');
    const second = awesomeDshPlugin('2.0.6', 'v2.0.6', 'u', m.io);
    expect(second).toBe('awesome-dsh-plugin: updated https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/20678');
    expect(m.st.prs).toHaveLength(1);
  });

  it('5e. --announce-only is idempotent per version: a second run posts nothing new, a new version posts again', () => {
    const m = createGhMock({ prs: [], refs: {}, main: 'main1' });
    const first = announce('v2.0.5', 'https://r/v2.0.5', 'https://r/v2.0.5.tgz', m.io);
    expect(first).toHaveLength(6);
    const second = announce('v2.0.5', 'https://r/v2.0.5', 'https://r/v2.0.5.tgz', m.io);
    expect(second.every((l) => l.includes('already announced v2.0.5'))).toBe(true);
    const posted = Object.values(m.st.comments).flat();
    expect(posted.filter((b) => b.includes('<!-- dsh-berrycode-release:v2.0.5 -->'))).toHaveLength(5);
    expect(m.st.discussion).toHaveLength(1);
    const third = announce('v2.0.6', 'https://r/v2.0.6', 'https://r/v2.0.6.tgz', m.io);
    expect(third.some((l) => l.includes('already announced'))).toBe(false);
    expect(Object.values(m.st.comments).flat()).toHaveLength(10);
    expect(m.st.discussion).toHaveLength(2);
  });
});
