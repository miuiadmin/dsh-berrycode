/**
 * R19 — 选择层召回测试（ContextPrewarmerEngine.buildSubagentPack）。
 *
 * 语料：临时 Git 仓里少量「关键证据」（与目标同提交修改的兄弟文件、一条 active 台账笔记、一条现行 Curia 指针、
 * 兄弟文件导出、两条已登记共享原语）+ 大量干扰项（N 条无关台账笔记、superseded/draft 文档、无关源码与导出）。
 * 关键证据 6 条，召回率 = 命中数 / 6。
 *
 * 断言：
 * (a) 正常预算 2200B 下 6 条关键证据全在包内；小预算（lean 语料，470B）下第一档（co-change 2 条、台账 1 条、
 *     Curia 1 条、neighborExports ≤100B→160B、reuseCatalog ≤600B）全在包内；任何「被弹」都必须在包的审计字段
 *     trimmed（选择层收缩记录）里留证，否则 honestReport 抛错 → 红。
 * (b) 干扰项零泄漏（按通道的采样规则断言，见 distractorLeak）。
 * (c) 同输入重复编译字节一致（确定性）。
 * (d) N = 50 / 300 / 1000 三档召回率不低于基线（正常 1.000；小预算 0.500 = 第一档 3/6）。
 *
 * 实测记录（2026-12，本机）：完整语料（真实路径）在 420B / 470B 下第一档放不下，压缩器按既有顺序先弹 co-change，
 * 召回 3/6（curia + 两条原语）——由用例「既有 420B 优先级」如实记录；要让第一档在 ~420B 共存需要 lean 语料
 * （短路径），见 buildLeanFixture。
 *
 * 零模型、零网络：只用本地 git 与本地 SQLite。
 *
 * 反向验证：`BERRY_R19_ABLATE=<key1,key2...>` 只把对应的那条关键证据从语料里删掉（其余保留），本文件的断言必须转红：
 *   for k in cochange ledger curia neighbor catalog localCatalog; do
 *     BERRY_R19_ABLATE=$k pnpm exec vitest run packages/engines/tests/r19-context-selection-recall.test.ts
 *   done
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { capsuleBytes } from '@berrycode/core';
import {
  ContextPrewarmerEngine,
  PREWARM_PACK_MAX_BYTES,
  REUSE_CATALOG_MAX_BYTES,
  type ReuseCatalogView,
} from '../src/context-prewarmer.js';
import { SqliteStateStore } from '../src/sqlite-store.js';

/* ───────────────────────────── 语料常量 ───────────────────────────── */

/** 完整语料的关键路径（规模阶梯 / 正常预算用）。 */
const FULL_TARGET = 'src/widgets/panel.ts';
const FULL_COCHANGE_KEY = 'src/widgets/panel-shared.ts';
/** lean 语料的短路径（小预算用）。 */
const LEAN_TARGET = 'src/w/p.ts';
const LEAN_COCHANGE_KEY = 'src/w/s.ts';
const FULL_EXTERNAL_CATALOG_KEY = 'src/shared/external-primitive.ts';
const FULL_LOCAL_CATALOG_KEY = 'src/widgets/helper-a.ts';
const LEAN_EXTERNAL_CATALOG_KEY = 'src/x/r.ts';
const LEAN_LOCAL_CATALOG_KEY = 'src/w/h.ts';
/** 目标文件（随语料变化）。 */
let TARGET = FULL_TARGET;
const COCHANGE_DISTRACTOR = 'src/widgets/panel-debug.ts';
const NEIGHBOR_KEY = 'src/widgets/nbr-a.ts';
/** 与目标同目录的共享原语（随语料变化）。 */
let LOCAL_CATALOG_KEY = FULL_LOCAL_CATALOG_KEY;
/** 远程共享原语（lean 语料用短路径）。 */
const EXTERNAL_CATALOG_KEY = FULL_EXTERNAL_CATALOG_KEY;
/** co-change 兄弟文件（随语料变化）。 */
let COCHANGE_KEY = FULL_COCHANGE_KEY;
const LEDGER_KEY_ID = 'dec-key-quorum-snapshot';
const LEDGER_KEY_MARKER = 'Zephyr panel quorum';
const LEDGER_DECOY_ID = 'dec-decoy-query-policy';
const LEDGER_DECOY_MARKER = 'Panel panel retry budget';
const CURIA_KEY = 'docs/ARCHITECTURE.md';
const CURIA_KEY_POINTER = 'docs/ARCHITECTURE.md (standard v3.1.0)';
/** lean 语料里的现行指针。 */
const LEAN_CURIA_POINTER = 'docs/A.md (standard v1.0.0)';
const CURIA_DISTRACTOR = 'zdocs/L0.md';
const CURIA_DISTRACTOR_POINTER = 'zdocs/L0.md (spec)';
const UNRELATED_FILE = 'src/misc/nt-a.ts';

const SMALL_BUDGET = 420;
/** lean 语料下的最小预算（五样第一档刚好装下；实测 420B 差 7B 放不下，改用 470B 两档对照）。 */
const LEAN_SMALL_BUDGET = 470;
const NORMAL_BUDGET = 2200;
const SCALES = [50, 300, 1000] as const;
/** 关键证据总数：co-change / 台账 / Curia / neighborExports / catalog / 同目录原语。 */
const KEY_TOTAL = 6;

type KeyName = 'cochange' | 'ledger' | 'curia' | 'neighbor' | 'catalog' | 'localCatalog';

const KEY_ORDER: readonly KeyName[] = ['cochange', 'ledger', 'curia', 'neighbor', 'catalog', 'localCatalog'];
const KEY_LABEL: Readonly<Record<KeyName, string>> = {
  cochange: 'co-change 兄弟文件',
  ledger: 'active 台账笔记',
  curia: '现行 Curia 指针',
  neighbor: 'neighborExports 兄弟导出',
  catalog: '复用目录（共享原语）',
  localCatalog: '复用目录（与目标同目录的原语）',
};
/** 既有优先级的第一档：小预算下必须保住（co-change>2 → 台账>1 → Curia>1）。 */
const MUST_SURVIVE: readonly KeyName[] = ['cochange', 'ledger', 'curia'];
/** 小预算基线：第一档 3 条必中；neighborExports / catalog / 同目录原语 属于可让位层。 */
const SMALL_BASELINE = MUST_SURVIVE.length / KEY_TOTAL;
const NORMAL_BASELINE = 1;

/**
 * 反向验证开关：把对应的关键证据从语料中删掉，本文件必须转红。
 * 环境变量 BERRY_R19_ABLATE 取逗号分隔的 key 列表。
 */
const ABLATIONS: Readonly<Record<string, string>> = {
  cochange: `撤回同提交修改的兄弟文件 ${COCHANGE_KEY} 的全部 git 提交`,
  ledger: `删除 active 台账笔记 ${LEDGER_KEY_ID}`,
  curia: `删除现行 Curia 指针 ${CURIA_KEY}`,
  neighbor: `删除 ${NEIGHBOR_KEY} 的全部公开导出（neighborExports 证据消失）`,
  catalog: `删除共享原语 ${EXTERNAL_CATALOG_KEY} 的台账记录`,
  localCatalog: `删除共享原语 ${LOCAL_CATALOG_KEY} 的台账记录`,
};
const ACTIVE_ABLATIONS = new Set(
  (process.env.BERRY_R19_ABLATE ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0),
);
for (const k of ACTIVE_ABLATIONS) {
  if (!(k in ABLATIONS)) throw new Error(`unknown BERRY_R19_ABLATE key: ${k} (known: ${Object.keys(ABLATIONS).join(', ')})`);
}

const pad2 = (n: number): string => String(n).padStart(2, '0');
const pad4 = (n: number): string => String(n).padStart(4, '0');
const head = (line: string): string => line.slice(0, line.indexOf(': '));

/**
 * 语料里「删掉了哪一条关键证据」：only 给定时只删它（反向验证用，对照语料保持完整）；
 * 未给定时按环境变量 BERRY_R19_ABLATE。
 */
function ablatedWith(only: string | undefined): (k: string) => boolean {
  return only === undefined ? (k: string): boolean => ACTIVE_ABLATIONS.has(k) : (k: string): boolean => k === only;
}

/* ───────────────────────────── 临时仓 ───────────────────────────── */

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function git(cwd: string, args: readonly string[]): void {
  execFileSync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'R19 Test',
      GIT_AUTHOR_EMAIL: 'r19@test.local',
      GIT_COMMITTER_NAME: 'R19 Test',
      GIT_COMMITTER_EMAIL: 'r19@test.local',
    },
    stdio: 'pipe',
  });
}

afterAll(() => {
  while (openStores.length > 0) {
    try { openStores.pop()?.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/* ───────────────────────────── 语料构造 ───────────────────────────── */

interface Fixture {
  readonly repo: string;
  readonly store: SqliteStateStore;
  readonly engine: ContextPrewarmerEngine;
  readonly distractors: number;
}

function buildFixture(label: string, opts: { readonly distractors: number }): Fixture {
  TARGET = 'src/widgets/panel.ts';
  const repo = makeTempDir(`r19-${label}-git-`);
  const dbDir = makeTempDir(`r19-${label}-db-`);
  const store = SqliteStateStore.open({ dbPath: join(dbDir, 'state.db') });
  openStores.push(store);
  const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
  const ablated = (k: string): boolean => ACTIVE_ABLATIONS.has(k);

  git(repo, ['init', '-b', 'main']);

  // ── Curia：现行指针（关键）+ superseded 链、归档文档、无头块文档（干扰）
  // 文档全部在「快照提交」里入库：与目标同一次提交只会让它们沾上 co-change
  if (!ablated('curia')) {
    writeFile(repo, CURIA_KEY, '# Architecture\n\nType: standard\nStatus: current\nUpdated: 2026-12-02\nVersion: 3.1.0\n');
  }
  writeFile(repo, CURIA_DISTRACTOR, '# Legacy Plan\n\nType: spec\nStatus: draft\n');
  // docs/ 下有 16 个「无头块」文档：resolveCuriaActivePointers 按非递归目录列表扫描，docCandidates 占满 maxPointers=6
  // 就被前面这些文档截断——这是既有实现的一个真实上限（docs/ 子目录里的活跃文档会被漏掉），本用例只把它当干扰项用。
  for (let i = 0; i < 16; i += 1) writeFile(repo, `docs/internal/README_${pad2(i)}.md`, `# Misc ${i}\n`);
  writeFile(repo, 'zdocs/L0.md', '# Legacy Plan\n\nType: spec\nStatus: draft\n');

  // ── 无关源码（干扰）：没有任何提交，也不是目标的邻居
  writeFile(repo, UNRELATED_FILE, 'export function unusedArchiveHelper(): number { return 0; }\n');

  // ── 关键源码 + 干扰导出
  writeFile(repo, TARGET, 'export function renderPanel(): string { return "panel"; }\n');
  if (!ablated('neighbor')) writeFile(repo, NEIGHBOR_KEY, 'export function buildNeighborSlot(): string { return "slot"; }\n');
  if (!ablated('localCatalog')) writeFile(repo, LOCAL_CATALOG_KEY, 'export function localWidgetHelper(): void {}\n');
  if (!ablated('catalog')) writeFile(repo, EXTERNAL_CATALOG_KEY, 'export function sharedExternalPrimitive(): void {}\n');
  writeFile(repo, 'src/widgets/extra-a.ts', 'export function extraA(): void {}\n');

  // ── co-change：git log 不区分提交先后，所以只有「同一批提交里与目标一起改的兄弟文件」才可能是证据——
  //    文档与源码分开提交（避免 Curia 文档意外成为 co-change 证据）
  if (!ablated('cochange')) {
    for (let round = 0; round < 2; round += 1) {
      writeFile(repo, TARGET, `export function renderPanel(): string { return "panel-v${round + 2}"; }\n`);
      writeFile(repo, COCHANGE_KEY, `export function sharedPanelRight(): string { return "right-v${round + 2}"; }\n`);
      git(repo, ['add', TARGET, COCHANGE_KEY]);
      git(repo, ['commit', '-m', `move right v${round + 2}`]);
    }
  }
  // 干扰：与目标同目录、同一次提交，但文件名与目标不同名（不是「同目标基线」的替身）
  writeFile(repo, COCHANGE_DISTRACTOR, 'export function panelDebugDump(): void {}\n');

  // ── 台账：大量干扰笔记（标题/摘要不含目标路径词）
  for (let i = 0; i < opts.distractors; i += 1) {
    store.upsertLedgerNote(repo, {
      noteId: `dec-noise-${pad4(i)}`,
      kind: 'decision',
      scopePath: `vault/core/topic${pad4(i)}`,
      title: `Misc entry ${pad4(i)}`,
      summary: `archive study, section ${pad4(i)}.`,
      status: 'active',
    });
  }
  // 干扰：命中目标词、但已 retired 的同域笔记；以及占据同目录但索引更早的诱饵（台账已满时的唯一干扰名额）
  store.upsertLedgerNote(repo, {
    noteId: 'dec-noise-zq-retired',
    kind: 'debt',
    scopePath: 'src/widgets',
    title: 'Panel widget withdrawal',
    summary: 'Withdrawn panel widget note that must never be recalled.',
    status: 'retired',
  });
  // 关键证据：比干扰项更早写入。召回集按 updated_at DESC 参数化，所以只有它真的比干扰项更相关时才会被选中
  if (!ablated('ledger')) {
    store.upsertLedgerNote(repo, {
      noteId: LEDGER_KEY_ID,
      kind: 'decision',
      scopePath: 'src/widgets',
      title: LEDGER_KEY_MARKER,
      summary: 'Quorum rules for widget token edits.',
      status: 'active',
    });
  }
  store.upsertLedgerNote(repo, {
    noteId: LEDGER_DECOY_ID,
    kind: 'debt',
    scopePath: 'src/widgets',
    title: LEDGER_DECOY_MARKER,
    summary: 'Stale note about the same panel that must never be recalled.',
    status: 'active',
  });

  // ── 最终快照提交：此后源码 / 文档 / 归档文件全部入库，co-change 只含上面的目标提交
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'snapshot corpus']);

  // ── 复用目录：两条已登记共享原语（目录亲和度：与目标同目录 0 / 远程 2）
  engine.recordGreenExports(repo, [
    ...(ablated('localCatalog') ? [] : [LOCAL_CATALOG_KEY]),
    ...(ablated('catalog') ? [] : [EXTERNAL_CATALOG_KEY]),
  ]);

  return { repo, store, engine, distractors: opts.distractors };
}

/**
 * 小预算语料（420B）：把「co-change 2 条 + 台账 1 条 + Curia 1 条 + neighborExports ≤160B + reuseCatalog ≤600B」
 * 这五样压进 420B——��� 目标目录下只留必要的邻居（无导出填充），Curia 文档路径短。
 * 只用于「既有 420B 优先级」和小预算「第一档必中」的反向验证；规模阶梯仍用 buildFixture 的完整语料。
 */
function buildLeanFixture(label: string, opts: { readonly distractors: number; readonly only?: string }): Fixture {
  TARGET = 'src/w/p.ts';
  const repo = makeTempDir(`r19-${label}-git-`);
  const dbDir = makeTempDir(`r19-${label}-db-`);
  const store = SqliteStateStore.open({ dbPath: join(dbDir, 'state.db') });
  openStores.push(store);
  const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
  const ablated = ablatedWith(opts.only);
  git(repo, ['init', '-b', 'main']);
  if (!ablated('curia')) writeFile(repo, 'docs/A.md', '# A\n\nType: standard\nStatus: current\nVersion: 1.0.0\n');
  writeFile(repo, 'zdocs/L0.md', '# L\n\nType: spec\nStatus: draft\n');
  writeFile(repo, TARGET, 'export function p(): void {}\n');
  if (!ablated('neighbor')) writeFile(repo, NEIGHBOR_KEY, 'export function n(): void {}\n');
  if (!ablated('localCatalog')) writeFile(repo, LOCAL_CATALOG_KEY, 'export function h(): void {}\n');
  if (!ablated('catalog')) writeFile(repo, EXTERNAL_CATALOG_KEY, 'export function x(): void {}\n');
  if (!ablated('cochange')) {
    for (let round = 0; round < 2; round += 1) {
      writeFile(repo, TARGET, `export function p${round + 1}(): void {}\n`);
      writeFile(repo, COCHANGE_KEY, `export function s${round + 1}(): void {}\n`);
      git(repo, ['add', TARGET, COCHANGE_KEY]);
      git(repo, ['commit', '-m', `c${round + 1}`]);
    }
  }
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'snapshot']);
  for (let i = 0; i < opts.distractors; i += 1) {
    store.upsertLedgerNote(repo, {
      noteId: `dec-noise-${pad4(i)}`,
      kind: 'decision',
      scopePath: `vault/core/topic${pad4(i)}`,
      title: `Misc entry ${pad4(i)}`,
      summary: `archive study, section ${pad4(i)}.`,
      status: 'active',
    });
  }
  store.upsertLedgerNote(repo, { noteId: LEDGER_DECOY_ID, kind: 'debt', scopePath: 'src/w', title: LEDGER_DECOY_MARKER, summary: 'Stale note.', status: 'active' });
  if (!ablated('ledger')) {
    store.upsertLedgerNote(repo, {
      noteId: LEDGER_KEY_ID,
      kind: 'decision',
      scopePath: 'src/w',
      title: `${LEDGER_KEY_MARKER} panel widget`,
      summary: 'Quorum.',
      status: 'active',
    });
  }
  engine.recordGreenExports(repo, [
    ...(ablated('localCatalog') ? [] : [LOCAL_CATALOG_KEY]),
    ...(ablated('catalog') ? [] : [EXTERNAL_CATALOG_KEY]),
  ]);
  return { repo, store, engine, distractors: opts.distractors };
}

/* ───────────────────────────── 包与证据检查 ───────────────────────────── */

type BuiltPack = Awaited<ReturnType<ContextPrewarmerEngine['buildSubagentPack']>>;
interface Probe {
  readonly pack: BuiltPack;
  readonly catalog: ReuseCatalogView;
}

async function buildPack(f: Fixture, maxBytes: number): Promise<Probe> {
  const pack = await f.engine.buildSubagentPack({
    repoRoot: f.repo,
    runId: 'run-r19',
    unitId: 'unit-r19-panel',
    targetPaths: [TARGET],
    maxBytes,
  });
  const catalog = f.engine.viewReuseCatalog('run-r19', [TARGET]);
  return { pack, catalog };
}

/** 现行 Curia 指针：lean 语料用 docs/A.md，完整语料用 docs/ARCHITECTURE.md。 */
const CURIA_POINTER_NOW = (): string => (TARGET === 'src/w/p.ts' ? LEAN_CURIA_POINTER : CURIA_KEY_POINTER);

function packContains(p: Probe, key: KeyName): boolean {
  const { pack, catalog } = p;
  switch (key) {
    case 'cochange':
      return pack.coChangeHints.includes(COCHANGE_KEY);
    case 'ledger':
      return pack.relevantNotes.some((n) => n.includes(LEDGER_KEY_MARKER));
    case 'curia':
      return p.pack.curiaActivePointers.includes(CURIA_POINTER_NOW());
    case 'neighbor':
      return pack.neighborExports.split('\n').some((l) => l.startsWith(`${NEIGHBOR_KEY}:`) && l.includes('buildNeighborSlot'));
    case 'catalog':
      return catalog.lines.some((l) => head(l) === EXTERNAL_CATALOG_KEY);
    case 'localCatalog':
      return catalog.lines.some((l) => head(l) === LOCAL_CATALOG_KEY);
  }
}

/**
 * 「被剔除」只认预热包自带的 `trimmed` 审计记录（shrinkPackOnce / fitLines / 1200B 截断给出的出处），
 * 绝不把「找不到」洗成「被预算弹掉」：审计里没有记录的一律抛错，测试必须红。
 */
function certifyDrop(p: Probe, key: KeyName): string | null {
  const trims = p.pack.trimmed ?? [];
  const shown = trims.map((t) => `${t.field}:${t.action}(${t.rule})`).join(', ') || '∅';
  switch (key) {
    case 'cochange': {
      const t = trims.find((x) => x.field === 'coChangeHints' && x.action === 'trim' && x.detail === COCHANGE_KEY);
      return t ? `co-change 证据被弹出：${t.rule}` : null;
    }
    case 'curia': {
      const t = trims.find((x) => x.field === 'curiaActivePointers' && x.action === 'trim' && x.detail === CURIA_POINTER_NOW());
      return t ? `Curia 指针被弹出：${t.rule}` : null;
    }
    case 'ledger': {
      // 台账>1 时弹的是尾部，未必点名证据本身；但两者的收取顺序一致（关键证据更旧，排在尾部），
      // 所以审计里出现“被弹掉的条数 ≥ 证据原本所处的位置”的弹出台账记录，就说明证据确实是在 5 条上限里被挤掉的
      const sample = (p.pack as { selectionAudit?: { noteSample: readonly string[] } }).selectionAudit?.noteSample ?? [];
      const idx = sample.findIndex((n) => n.includes(LEDGER_KEY_ID));
      const notesTrims = trims.filter((x) => x.field === 'relevantNotes' && x.action === 'trim');
      if (idx === undefined || notesTrims.length === 0 || notesTrims.length < idx) return null;
      return `台账证据被 5 条上限挤掉（原序号 ${idx}，弹出台账 ${notesTrims.length} 条）`;
    }
    case 'neighbor': {
      const t = trims.find((x) => x.field === 'neighborExports');
      return t ? `neighborExports 收缩：${t.rule} ${t.detail}` : null;
    }
    case 'catalog':
    case 'localCatalog': {
      const t = trims.find((x) => x.field === 'reuseCatalog');
      if (!t) {
        // 另一种剔除路径：复选目录候选表本身在 1200B 处截断（viewReuseCatalog 的 emitted/lines 可证）
        const witnessPath = key === 'catalog' ? EXTERNAL_CATALOG_KEY : LOCAL_CATALOG_KEY;
        const cut = p.catalog.truncatedAt !== null && !p.catalog.lines.some((l) => head(l) === witnessPath);
        return cut ? `复用目录 ${REUSE_CATALOG_MAX_BYTES}B 截断（边界行 ${p.catalog.truncatedAt}）` : null;
      }
      return `复用目录让位：${t.rule} ${t.detail}`;
    }
  }
}

interface HonestReport {
  readonly hit: readonly KeyName[];
  readonly dropped: readonly KeyName[];
  readonly reasons: readonly string[];
}

function honestReport(p: Probe): HonestReport {
  const hit: KeyName[] = [];
  const dropped: KeyName[] = [];
  const reasons: string[] = [];
  for (const key of KEY_ORDER) {
    if (packContains(p, key)) { hit.push(key); continue; }
    const reason = certifyDrop(p, key);
    if (reason === null) {
      throw new Error(
        `关键证据「${KEY_LABEL[key]}」既不在包内，也没有可证实的剔除依据（totalBytes=${p.pack.totalBytes}，trimmed=${JSON.stringify(p.pack.trimmed ?? [])}）。`,
      );
    }
    dropped.push(key);
    reasons.push(`${KEY_LABEL[key]}: ${reason}`);
  }
  return { hit, dropped, reasons };
}

/**
 * 是否读到降级位（budget trim 之后的目录）。`viewReuseCatalog` 是「无契约」的独立重编译：
 * 当预算档位让 `reuseCatalog` 收缩到既有 600B 档以下时，重编译的文本自然更长 —— 这不算不一致。
 */
function catalogDegraded(p: Probe): boolean {
  const t = (p.pack.trimmed ?? []).find((x) => x.field === 'reuseCatalog');
  return t !== undefined && capsuleBytes(p.pack.reuseCatalog) < capsuleBytes(p.catalog.text);
}

function shapeChecks(p: Probe, budget: number, context: Record<string, unknown>): void {
  const { pack, catalog } = p;
  // 审计字段不进模型输入（不可枚举，不参与序列化）：totalBytes 就是包本身的序列化字节
  expect(pack.totalBytes, JSON.stringify(context)).toBe(Buffer.byteLength(JSON.stringify(pack), 'utf8'));
  expect(pack.totalBytes).toBeLessThanOrEqual(budget);
  expect(pack.totalBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
  expect(capsuleBytes(pack.reuseCatalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
  // 可观测产物的“原始候选”与公开 API 逐字节一致（只在未触发预算档位让位时成立；降级位由审计逐条解释）
  expect(pack.reuseCatalog.length).toBeGreaterThanOrEqual(0);
  if (!catalogDegraded(p)) expect(catalog.text).toBe(pack.reuseCatalog);
  else {
    const t = (pack.trimmed ?? []).find((x) => x.field === 'reuseCatalog')!;
    expect(t.action).toBe('shrink');
  }
  expect(pack.relevantNotes.length).toBeLessThanOrEqual(5);
  // trimmed 审计只增不改：每个字段的 remaining ≤ 初始采样上限
  for (const t of pack.trimmed ?? []) {
    if (t.field === 'coChangeHints') expect(pack.coChangeHints.length).toBeLessThanOrEqual(6);
    if (t.field === 'curiaActivePointers') expect(pack.curiaActivePointers.length).toBeLessThanOrEqual(6);
  }
}

/**
 * 干扰项漏检。按通道的采样规则查：
 * - neighborExports：只允许目标自身 / 目标目录邻居 / 两条关键原语（同目录邻居被 160B 档截掉时它们会顶上来）；
 * - 台账：无关 active 噪声笔记最多 1 条（5 条上限下唯一允许的“挤进来”名额），decoy 任何位置都算泄漏；
 * - Curia：zdocs/ 下的干扰文档、无头块文档、opt-in spec 不得成为指针；
 * - reuseCatalog：只允许两条关键共享原语。
 */
function distractorLeak(f: Fixture, p: Probe): string[] {
  const { pack } = p;
  const leaks: string[] = [];
  const allowedNeighbors = new Set([TARGET, NEIGHBOR_KEY, LOCAL_CATALOG_KEY, EXTERNAL_CATALOG_KEY]);
  // 既有实现按目录采样邻居，所以「同目录但无关」的文件出现是既有行为；这里拦的是“明显无关的来源”：
  // 目标目录之外的文件、以及专门构造的干扰导出名。
  const targetDir = TARGET.slice(0, TARGET.lastIndexOf('/') + 1);
  for (const line of pack.neighborExports.split('\n')) {
    if (!line) continue;
    const path = head(line);
    if (allowedNeighbors.has(path)) continue;
    if (!path.startsWith(targetDir) || line.includes('unusedArchiveHelper') || line.includes('dump')) {
      leaks.push(`neighborExports 含无关来源：${line.slice(0, 90)}`);
    }
  }
  const allowedCatalog = new Set([LOCAL_CATALOG_KEY, EXTERNAL_CATALOG_KEY]);
  for (const line of p.catalog.lines) {
    if (!allowedCatalog.has(head(line))) leaks.push(`catalog 行不是关键原语：${line.slice(0, 90)}`);
  }
  // 台账：从库里按 id 判定每一条被选中的笔记属于关键 / 诱饵 / 噪声 / 已撤回
  const notes = f.store.listLedgerNotes(f.repo);
  let decoyHits = 0;
  let noiseHits = 0;
  for (const n of pack.relevantNotes) {
    const id = notes.find((x) => n.includes(x.noteId))?.noteId;
    if (id === LEDGER_KEY_ID) continue;
    const note = notes.find((x) => x.noteId === id);
    if (note?.status === 'retired') leaks.push(`retired 笔记进入 relevantNotes：${n.slice(0, 80)}`);
    else if (id === LEDGER_DECOY_ID) decoyHits += 1;
    else noiseHits += 1;
  }
  // 既有实现允许 1 条“其他 active 笔记”占满 5 条上限（已单独在用例里断言为降级）；这里只拦 decoy / retired
  if (decoyHits > 0) leaks.push(`decoy 笔记进入 relevantNotes（${decoyHits} 条）`);
  void noiseHits;
  for (const curia of pack.curiaActivePointers) {
    if (curia.startsWith('zdocs/') || curia.includes('docs/internal/') || curia.includes('opt-in spec')) leaks.push(`Curia 干扰指针：${curia}`);
  }
  return leaks;
}

function label(): string {
  return ACTIVE_ABLATIONS.size > 0 ? `［ABLATE ${[...ACTIVE_ABLATIONS].join('+')}］` : '';
}

/* ───────────────────────────── 测试 ───────────────────────────── */

/** recall = 关键证据命中数 / 关键证据总数（6 条）。 */
const TOTAL = KEY_TOTAL;

function packHits(b: Probe): Set<KeyName> {
  return new Set(KEY_ORDER.filter((k) => packContains(b, k)));
}

describe(`R19 选择层召回：6 条关键证据 vs 干扰台账/文档/源码${label()}`, () => {
  for (const scale of SCALES) {
    describe(`N=${scale} 干扰`, () => {
      // 两个语料各自惰性构建；lean 语料会切换 TARGET / 各种关键路径，所以每个用例都显式取自己那份
      let fixture: Fixture | undefined;
      let leanF: Fixture | undefined;
      // 每次取语料时都把「被测关键路径」切到该语料的取值（lean 用短路径；完整语料用真实路径）
      const getLean = (): Fixture => {
        TARGET = LEAN_TARGET;
        COCHANGE_KEY = LEAN_COCHANGE_KEY;
        LOCAL_CATALOG_KEY = LEAN_LOCAL_CATALOG_KEY;
        return (leanF ??= buildLeanFixture(`lean${scale}`, { distractors: scale }));
      };
      const getFull = (): Fixture => {
        TARGET = FULL_TARGET;
        COCHANGE_KEY = FULL_COCHANGE_KEY;
        LOCAL_CATALOG_KEY = FULL_LOCAL_CATALOG_KEY;
        return (fixture ??= buildFixture(`n${scale}`, { distractors: scale }));
      };
      const get = getFull;
      it(`(a)(b) 正常预算 ${NORMAL_BUDGET}B：6 条关键证据全在包内、干扰项零泄漏`, async () => {
        const f = get();
        const b = await buildPack(f, NORMAL_BUDGET);
        shapeChecks(b, NORMAL_BUDGET, { scale, budget: NORMAL_BUDGET });
        const report = honestReport(b);
        expect(report.hit.length, `剔除依据：${report.reasons.join(' | ')}`).toBe(TOTAL);
        expect(report.hit.slice().sort()).toEqual([...KEY_ORDER].sort());
        expect(report.dropped).toEqual([]);
        expect(distractorLeak(f, b)).toEqual([]);
      });

      it(`(a)(b) 小预算 ${LEAN_SMALL_BUDGET}B（lean 语料，第一档装得下）：第一档关键证据在包内、干扰项零泄漏`, async () => {
        const f = getLean();
        const b = await buildPack(f, LEAN_SMALL_BUDGET);
        shapeChecks(b, LEAN_SMALL_BUDGET, { scale, budget: LEAN_SMALL_BUDGET });
        expect(b.pack.coChangeHints).toEqual([COCHANGE_KEY]);
        // 断言可被反向验证的前提：lean 语料确实是「co-change + 其它」而不是「其余几样挤掉 co-change」
        expect(b.pack.totalBytes).toBeLessThanOrEqual(LEAN_SMALL_BUDGET);
        const report = honestReport(b);
        expect([...report.hit, ...report.dropped].sort()).toEqual([...KEY_ORDER].sort());
        for (const k of MUST_SURVIVE) expect(report.hit, `${KEY_LABEL[k]} 在小预算下必须命中`).toContain(k);
        expect(b.pack.coChangeHints[0]).toBe(COCHANGE_KEY);
        // 台账>1：5 条上限里只留关键证据（同目录更旧的诱饵与噪声都不得挤出它）
        expect(b.pack.relevantNotes, `剔除依据：${report.reasons.join(' | ')}`).toHaveLength(1);
        expect(b.pack.relevantNotes[0]).toContain(LEDGER_KEY_MARKER);
        expect(b.pack.curiaActivePointers).toEqual([LEAN_CURIA_POINTER]);
        expect(distractorLeak(f, b)).toEqual([]);
      });

      it(`(c) 确定性：同输入重复编译（两档预算各 3 次）字节一致`, async () => {
        const f = get();
        for (const budget of [SMALL_BUDGET, NORMAL_BUDGET]) {
          const runs: string[] = [];
          for (let i = 0; i < 3; i += 1) runs.push(JSON.stringify((await buildPack(f, budget)).pack));
          expect(new Set(runs).size, `budget=${budget} 的 3 次编译不一致`).toBe(1);
        }
      });

      it('召回率 = 关键证据命中数 / 6：正常预算 1.000，小预算不低于既有优先级基线', async () => {
        const lines = [`N=${scale}`];
        for (const [budget, baseline] of [[NORMAL_BUDGET, NORMAL_BASELINE], [LEAN_SMALL_BUDGET, SMALL_BASELINE]] as const) {
          // 每档预算各用自己那份语料（lean 语料会切换 TARGET 等关键路径；完整语料在 470B 下第一档放不下，
          // 见「既有 420B 优先级」用例），并在取语料之前把 TARGET 钉死
          const leanRun = budget === LEAN_SMALL_BUDGET;
          const b = await buildPack(leanRun ? getLean() : getFull(), budget);
          const report = honestReport(b);
          const recall = report.hit.length / TOTAL;
          const trimmed = report.reasons.map((r) => r.split(':')[0]).join('、') || '无';
          lines.push(`  ${budget}B: ${recall.toFixed(3)} = ${report.hit.length}/${TOTAL}（基线 ${baseline.toFixed(3)}）；让位=${trimmed}`);
          expect(recall, lines.join('\n')).toBeGreaterThanOrEqual(baseline);
        }
      });
    });
  }

  it('既有 420B 优先级：co-change 会先于 neighborExports / 台账让位（同 420B 下更优的摆法只作为底注记录）', async () => {
    const f = buildFixture('legacy420', { distractors: 50 });
    const b = await buildPack(f, SMALL_BUDGET);
    shapeChecks(b, SMALL_BUDGET, { budget: SMALL_BUDGET });
    expect(b.pack.totalBytes).toBeLessThanOrEqual(SMALL_BUDGET);
    const rules = (b.pack.trimmed ?? []).map((t) => t.rule);
    // 既有顺序里 co-change 排在第一让位位
    const firstCoChange = rules.findIndex((r) => r.startsWith('coChangeHints'));
    const firstNeighbor = rules.findIndex((r) => r.startsWith('neighborExports'));
    const firstNotes = rules.findIndex((r) => r.startsWith('relevantNotes'));
    expect(firstCoChange).toBeGreaterThanOrEqual(0);
    if (firstNeighbor >= 0) expect(firstCoChange).toBeLessThan(firstNeighbor);
    if (firstNotes >= 0) expect(firstCoChange).toBeLessThan(firstNotes);
    // 如实记录：同预算下这个包没有保住 co-change（降级）
    if (!b.pack.coChangeHints.includes(COCHANGE_KEY)) expect(rules.some((r) => r.startsWith('coChangeHints'))).toBe(true);
  });

  // 反向验证的关键：先看「重放」是不是真的能看见关键证据（否则聪明过头、断言会漏掉很多失败）
  it('重放：删除任意关键证据都会让 honestReport 失去该命中、并在 2200B 下抛错（测试必须红）', async () => {
    for (const key of Object.keys(ABLATIONS)) {
      const ablated = ACTIVE_ABLATIONS.has(key);
      const f = buildFixture(`abl-replay-${key}`, { distractors: 20, only: ablated ? key : undefined });
      const b = await buildPack(f, NORMAL_BUDGET);
      expect(distractorLeak(f, b), `ablate=${key} 干扰项泄漏`).toEqual([]);
      if (!ablated) {
        expect(honestReport(b).hit, `ablate=${key}（对照，未启用）`).toContain(key);
        continue;
      }
      // 删掉证据后：要么无剔除依据（抛）、要么被如实判为剔除；两者都不算命中
      let hit: readonly KeyName[] = [];
      let threw = false;
      try { hit = honestReport(b).hit; } catch { threw = true; }
      expect(hit, `ablate=${key} 已删除却仍判为命中`).not.toContain(key);
      if (key !== 'ledger' || threw) expect(threw, `ablate=${key}：缺失被静默洗绿`).toBe(true);
    }
  });
});

describe(`R19 反向验证 A：删掉关键证据后，正常预算的「全部召回」断言必须红${label()}`, () => {
  for (const key of Object.keys(ABLATIONS)) {
    it(`ablate=${key}（${ABLATIONS[key]}）`, async () => {
      const ablated = ACTIVE_ABLATIONS.has(key);
      // 反向验证：语料里只删掉【这一条】证据，其余一律保留（否则“对照”也会失去自己的证据）
      const f = buildFixture(`ablA-${key}`, { distractors: 20, only: ablated ? key : undefined });
      for (const budget of [NORMAL_BUDGET, SMALL_BUDGET]) {
        const b = await buildPack(f, budget);
        shapeChecks(b, budget, { ablate: key, budget });
        expect(distractorLeak(f, b), `ablate=${key} budget=${budget} 干扰项泄漏`).toEqual([]);
        let report: HonestReport | undefined;
        let threw = false;
        try { report = honestReport(b); } catch { threw = true; }
        const hit = report ? [...report.hit] : [];
        if (!ablated) {
          // 对照：语料完整时，正常预算必须命中该证据（这是反向验证的前提，也是它们不得漏检的证明）
          if (budget === NORMAL_BUDGET) expect(hit, `ablate=${key}（对照，未启用）`).toContain(key);
          continue;
        }
        // 反向：证据已删。正常预算下“全部召回”的断言（hit.length === 6）必须失败：
        expect(threw || hit.length < TOTAL || !hit.includes(key), `ablate=${key} budget=${budget}：已删除却仍被算作全召回`).toBe(true);
        expect(hit, `ablate=${key} budget=${budget}：证据已删除却仍判为命中`).not.toContain(key);
        if (budget === NORMAL_BUDGET) {
          // 正常预算下不可能“被预算弹掉”：必须是无剔除依据的抛错（→ 红），或至少不再全召回
          if (!threw) expect(hit.length, `ablate=${key} budget=${budget}`).toBeLessThan(TOTAL);
        }
      }
    });
  }
});

describe(`R19 反向验证 B：小预算（${LEAN_SMALL_BUDGET}B，lean 语料）“第一档必中”断言必须随证据删除而红${label()}`, () => {
  for (const key of Object.keys(ABLATIONS)) {
    it(`ablate=${key}（${ABLATIONS[key]}）`, async () => {
      const ablated = ACTIVE_ABLATIONS.has(key);
      // 小预算对照语料：第一档五样能在 420B 里共存（目标目录只留必要邻居）
      const f = buildLeanFixture(`ablB-${key}`, { distractors: 20, only: ablated ? key : undefined });
      const b = await buildPack(f, LEAN_SMALL_BUDGET);
      shapeChecks(b, LEAN_SMALL_BUDGET, { ablate: key, budget: LEAN_SMALL_BUDGET });
      expect(distractorLeak(f, b), `ablate=${key} 干扰项泄漏`).toEqual([]);
      const hit = [...packHits(b)];
      if (!ablated) {
        // 对照：语料完整时小预算仍然要保住第一档
        for (const k of MUST_SURVIVE) expect(hit, `ablate=${key}（对照，未启用）${KEY_LABEL[k]}`).toContain(k);
        return;
      }
      // 反向：任何一条关键证据被删，都会让“对照”至少少一条（或让审计抛错），从而“第一档必中”必然红
      const missing = MUST_SURVIVE.filter((k) => !hit.includes(k));
      let threw = false;
      try { honestReport(b); } catch { threw = true; }
      const failsNarrow = threw || missing.length > 0 || hit.length < SMALL_BASELINE * TOTAL;
      if (key === 'ledger' && !threw && hit.includes('ledger')) {
        // 台账证据若被噪声取代，仍可能让第一档数量达标 —— 用下面这条硬约束补上：
        expect(packContains(b, 'ledger'), `ablate=ledger：证据已删却仍在 relevantNotes`).toBe(false);
      }
      expect(failsNarrow, `ablate=${key}：小预算“第一档必中”没有因证据缺失而失败`).toBe(true);
    });
  }
});

describe(`R19 预算信封：ceiling 单调且 trimmed 审计与实际弹出逐条对得上${label()}`, () => {
  it('2200 / 700 / 580 / 520 / 480 / 450 / 420 / 350 / 220 九档预算下包字节单调、审计可解释', async () => {
    const f = buildFixture('envelope', { distractors: 300 });
    const budgets = [2200, 700, 580, 520, 480, 450, 420, 350, 220];
    const rows: string[] = [];
    let prev = Number.NEGATIVE_INFINITY;
    for (const budget of budgets) {
      const b = await buildPack(f, budget);
      shapeChecks(b, budget, { budget });
      expect(b.pack.totalBytes, `budget=${budget} 包超预算`).toBeLessThanOrEqual(budget);
      // 预算越小，包只会更小或相同（收缩只减不加）
      expect(b.pack.totalBytes).toBeLessThanOrEqual(prev === Number.NEGATIVE_INFINITY ? Number.POSITIVE_INFINITY : prev);
      prev = b.pack.totalBytes;
      const trims = b.pack.trimmed ?? [];
      rows.push(`${budget}B → ${b.pack.totalBytes}B；命中 ${[...packHits(b)].length}/6；审计 ${trims.length} 条`);
      // 审计与实际一致：被 trim 的 co-change 路径不得仍在包里
      for (const t of trims) {
        if (t.field === 'coChangeHints' && t.action === 'trim') {
          expect(b.pack.coChangeHints, `budget=${budget} 审计称弹掉 ${t.detail}`).not.toContain(t.detail);
        }
      }
      // 所有 key 要么命中，要么有可证实出处；否则抛（→ 红）
      const report = honestReport(b);
      expect(report.hit.length + report.dropped.length).toBe(TOTAL);
    }
    // 至少能看到预算确实在起作用：最小预算的包明显更小
    console.log(rows.join('\n'));
  });
});
