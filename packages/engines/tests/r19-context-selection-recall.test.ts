/**
 * R19 — 选择层召回测试（ContextPrewarmerEngine.buildSubagentPack），按**现行（v2.1.38）裁剪规则**测量并如实记录。
 *
 * 裁剪取舍与实测记录见调研笔记
 * `.agents/research/2026-12-10-context-prewarm-trim-order.md`（现行十档让位顺序与小预算下最先牺牲的类别、
 * v2.1.39 各档实测召回、以及「保持现状（方案 A）/ 调整顺序（方案 B）」的取舍）。
 * **本测试只测量现行规则，不改变裁剪顺序**：`shrinkPackOnce` / `fitPackToBudget` 保持源码原样，这里只把实测值写成
 * 断言下界；调整顺序须走独立设计变更，并同批重测本文件全部 MEASURED 数值。
 *
 * 语料：临时 Git 仓里 6 条「关键证据」（与目标同提交修改的兄弟文件、一条 active 台账笔记、一条现行 Curia 指针、
 * 兄弟文件导出、两条已登记共享原语）+ 大量干扰项（N 条无关台账笔记、draft 文档、无关源码与导出）。
 * 召回率 = 命中数 / 6。
 *
 * 现行规则（v2.1.38 `shrinkPackOnce`，本文件不做任何改动，只测量）：
 *   ① coChangeHints > 2 弹尾部 → ② relevantNotes > 1 弹尾部 → ③ curiaActivePointers > 1 弹尾部 →
 *   ④ neighborExports > 160B 按需截短 → ⑤ reuseCatalog > 600B 按需截短 →
 *   ⑥ coChangeHints 全弹 → ⑦ neighborExports 继续截短到空 → ⑧ relevantNotes 全弹 → ⑨ curiaActivePointers 全弹 →
 *   ⑩ reuseCatalog 继续截短。
 *
 * 现行包里**没有** trimmed / selectionAudit 审计字段。所以本文件只做两件事：
 *   (i) 直接对包内容做事实断言（什么在、什么不在）；
 *   (ii) 「被裁」只能靠**包内容对比**推断：同一份语料去掉全部 N 条干扰台账笔记再编译一次（无干扰参照包），
 *        证据在参照包里可见、在有干扰的包里消失 → 让位；两个包逐字段相同却看不见 → 采样层没取到（如实记账，
 *        不当作让位）；其余情况一律抛错（找不到 ≠ 被裁掉，测试必须红）。
 *
 * 实测记录（2026-12，本机，现行规则；N=50/300/1000 三档一致）：
 *   - 2200B / 完整语料：6/6 = 1.000（六条全在，零让位）。
 *   - 470B / lean 语料（短路径）：5/6 ≈ 0.833 —— 只有兄弟导出缺席；它在邻居目录 520B 取样档里就装不下，属采样层，
 *     不是预算裁剪。
 *   - 420B / 完整语料（N=50）：3/6 = 0.500 —— 剩 Curia + catalog 里的两条共享原语。
 *   - 完整语料预算扫描（N=50）：2200B 6/6 → 700B 5/6 → 580/520/480/470/450B 4/6 → 420B 3/6 → 350B 2/6 → 220B 1/6。
 *   - 「470B 下第一档 3 条必中」「第一档 5 样共存」**不是现行规则的事实**；本文件把每档实测值写成断言下界
 *     （MEASURED），规则变化导致数值变化时必须回来重新测量并更新记录。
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
/** 兄弟文件导出（随语料变化，lean 语料用短路径）。 */
let NEIGHBOR_KEY = 'src/widgets/nbr-a.ts';
/** 与目标同目录的共享原语（随语料变化）。 */
let LOCAL_CATALOG_KEY = FULL_LOCAL_CATALOG_KEY;
/** 远程共享原语（随语料变化）。 */
let EXTERNAL_CATALOG_KEY = FULL_EXTERNAL_CATALOG_KEY;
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
const UNRELATED_FILE = 'src/misc/nt-a.ts';

/** 包明显装不下时现行规则会一路弹到只剩 reuseCatalog（600B 档）。 */
const SMALL_BUDGET = 420;
/** lean 语料下的对照小预算（与旧用例同档，便于对照历史记录）。 */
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
  catalog: '复用目录（远程共享原语）',
  localCatalog: '复用目录（与目标同目录的原语）',
};

/**
 * 现行规则下的实测召回率（2026-12，本机）。
 * 这些数字是**记录**，不是期望值：断言写成 >= 实测值，规则变了就必须来改这里（并重新测量）。
 */
const MEASURED = {
  /** 2200B / 完整语料：六条全中。 */
  normal: { hits: 6 } as const,
  /** 420B / 完整语料（N=50）：co-change / 台账 / 兄弟导出已让位，剩 Curia + catalog 里的两条共享原语 = 3/6。 */
  small: { hits: 3 } as const,
  /** 470B / lean 语料：六条里只有兄弟导出让位（其余五条都在）= 5/6；低于完整语料的问题主要出在采样层。 */
  leanSmall: { hits: 5 } as const,
} as const;

/**
 * 反向验证开关：把对应的关键证据从语料中删掉，本文件必须转红。
 * 环境变量 BERRY_R19_ABLATE 取逗号分隔的 key 列表。
 */
const ABLATIONS: Readonly<Record<string, string>> = {
  cochange: `撤回同提交修改的兄弟文件 ${FULL_COCHANGE_KEY} 的全部 git 提交`,
  ledger: `删除 active 台账笔记 ${LEDGER_KEY_ID}`,
  curia: `删除现行 Curia 指针 ${CURIA_KEY}`,
  neighbor: `删除 ${NEIGHBOR_KEY} 的全部公开导出（neighborExports 证据消失）`,
  catalog: `删除共享原语 ${FULL_EXTERNAL_CATALOG_KEY} 的台账记录`,
  localCatalog: `删除共享原语 ${FULL_LOCAL_CATALOG_KEY} 的台账记录`,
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

function buildFixture(label: string, opts: { readonly distractors: number; readonly only?: string }): Fixture {
  TARGET = FULL_TARGET;
  const repo = makeTempDir(`r19-${label}-git-`);
  const dbDir = makeTempDir(`r19-${label}-db-`);
  const store = SqliteStateStore.open({ dbPath: join(dbDir, 'state.db') });
  openStores.push(store);
  const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
  const ablated = ablatedWith(opts.only);

  git(repo, ['init', '-b', 'main']);

  // ── Curia：现行指针（关键）+ draft 文档（干扰）
  // 文档全部在「快照提交」里入库：与目标同一次提交只会让它们沾上 co-change
  if (!ablated('curia')) {
    writeFile(repo, CURIA_KEY, '# Architecture\n\nType: standard\nStatus: current\nUpdated: 2026-12-02\nVersion: 3.1.0\n');
  }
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
  // 干扰：已 retired 的同域笔记；以及同目录的诱饵（台账>1 时两者都不得存活在包尾）
  store.upsertLedgerNote(repo, {
    noteId: 'dec-noise-zq-retired',
    kind: 'debt',
    scopePath: 'src/widgets',
    title: 'Panel widget withdrawal',
    summary: 'Withdrawn panel widget note that must never be recalled.',
    status: 'retired',
  });
  // 关键证据：比干扰项更早写入（收集顺序 = 检索顺序，现行规则弹的是尾部）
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

  // ── 复用目录：两条已登记共享原语（先后顺序即目录亲和度：与目标同目录 0 / 远程 2）
  engine.recordGreenExports(repo, [
    ...(ablated('localCatalog') ? [] : [LOCAL_CATALOG_KEY]),
    ...(ablated('catalog') ? [] : [EXTERNAL_CATALOG_KEY]),
  ]);

  return { repo, store, engine, distractors: opts.distractors };
}

/**
 * 小预算语料：短路径，用来把「co-change / Curia / 兄弟导出 / catalog」压进同一个几百字节的包。
 * 只用于小预算召回率与让位顺序；规模阶梯仍用 buildFixture 的完整语料。
 */
function buildLeanFixture(label: string, opts: { readonly distractors: number; readonly only?: string }): Fixture {
  TARGET = LEAN_TARGET;
  const repo = makeTempDir(`r19-${label}-git-`);
  const dbDir = makeTempDir(`r19-${label}-db-`);
  const store = SqliteStateStore.open({ dbPath: join(dbDir, 'state.db') });
  openStores.push(store);
  const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
  const ablatedKey = ablatedWith(opts.only);
  git(repo, ['init', '-b', 'main']);
  if (!ablatedKey('curia')) writeFile(repo, 'docs/A.md', '# A\n\nType: standard\nStatus: current\nVersion: 1.0.0\n');
  writeFile(repo, 'zdocs/L0.md', '# L\n\nType: spec\nStatus: draft\n');
  writeFile(repo, TARGET, 'export function p(): void {}\n');
  if (!ablatedKey('neighbor')) writeFile(repo, NEIGHBOR_KEY, 'export function n(): void {}\n');
  if (!ablatedKey('localCatalog')) writeFile(repo, LOCAL_CATALOG_KEY, 'export function h(): void {}\n');
  if (!ablatedKey('catalog')) writeFile(repo, EXTERNAL_CATALOG_KEY, 'export function x(): void {}\n');
  if (!ablatedKey('cochange')) {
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
  if (!ablatedKey('ledger')) {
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
    ...(ablatedKey('localCatalog') ? [] : [LOCAL_CATALOG_KEY]),
    ...(ablatedKey('catalog') ? [] : [EXTERNAL_CATALOG_KEY]),
  ]);
  return { repo, store, engine, distractors: opts.distractors };
}

/** 完整语料的关键路径。 */
function useFullKeys(): void {
  TARGET = FULL_TARGET;
  COCHANGE_KEY = FULL_COCHANGE_KEY;
  NEIGHBOR_KEY = 'src/widgets/nbr-a.ts';
  LOCAL_CATALOG_KEY = FULL_LOCAL_CATALOG_KEY;
  EXTERNAL_CATALOG_KEY = FULL_EXTERNAL_CATALOG_KEY;
}

/** lean 语料的关键路径（短路径）。 */
function useLeanKeys(): void {
  TARGET = LEAN_TARGET;
  COCHANGE_KEY = LEAN_COCHANGE_KEY;
  NEIGHBOR_KEY = 'src/w/n.ts';
  LOCAL_CATALOG_KEY = LEAN_LOCAL_CATALOG_KEY;
  EXTERNAL_CATALOG_KEY = LEAN_EXTERNAL_CATALOG_KEY;
}

/* ───────────────────────────── 包与证据检查 ───────────────────────────── */

type BuiltPack = Awaited<ReturnType<ContextPrewarmerEngine['buildSubagentPack']>>;

type Corpus = 'full' | 'lean';

/** 现行 Curia 指针：lean 语料用 docs/A.md，完整语料用 docs/ARCHITECTURE.md。 */
const CURIA_POINTER_NOW = (): string => (TARGET === LEAN_TARGET ? LEAN_CURIA_POINTER : CURIA_KEY_POINTER);

/** 当前语料的关键证据定位串（与语料一起钉住，避免用例之间互相改全局路径）。 */
interface Keys {
  readonly cochange: string;
  readonly target: string;
  readonly ledger: string;
  readonly curia: string;
  readonly neighbor: string;
  readonly catalog: string;
  readonly localCatalog: string;
}

function keysNow(): Keys {
  return {
    target: TARGET,
    cochange: COCHANGE_KEY,
    ledger: `[decision] ${TARGET.slice(0, TARGET.lastIndexOf('/'))}: ${LEDGER_KEY_MARKER}`,
    curia: CURIA_POINTER_NOW(),
    neighbor: `${NEIGHBOR_KEY}:`,
    catalog: EXTERNAL_CATALOG_KEY,
    localCatalog: LOCAL_CATALOG_KEY,
  };
}

/**
 * 「这条关键证据在不在包里」。全程只读包的公开字段（v2.1.38 的包上没有 trimmed / selectionAudit）：
 *   - 台账证据：邻居导出按目录采样，可能带上同名兄弟文件，所以台账只看 relevantNotes 的 `[kind] scope: ` 段；
 *   - 复用目录：只看包里 `reuseCatalog` 那一份（预算档位会把它从 1200B 压到 600B 甚至更短）。
 */
function presentIn(pack: BuiltPack, key: KeyName, keys: Keys): boolean {
  const needle = keys[key];
  switch (key) {
    case 'cochange':
      return pack.coChangeHints.includes(needle);
    case 'ledger':
      return pack.relevantNotes.some((n) => n.includes(needle));
    case 'curia':
      return pack.curiaActivePointers.includes(needle);
    case 'neighbor':
      return pack.neighborExports.split('\n').some((l) => l.startsWith(needle) && l.includes('buildNeighborSlot'));
    case 'catalog':
    case 'localCatalog':
      return pack.reuseCatalog.split('\n').some((l) => head(l) === needle);
  }
}

const hitsIn = (pack: BuiltPack, keys: Keys): KeyName[] => KEY_ORDER.filter((k) => presentIn(pack, k, keys));

/**
 * 一份样品 = 语料 + 这份语料自己的关键路径（keys），以及可选的 only（只删某一条关键证据）。
 * 参照包（refPack）在参照样品上现场构建。现行包里没有审计字段，所以「被裁」只能这样取证：
 *   证据在参照包里可见（采集层确实拿得到）+ 证据在有干扰的包里消失 = 让位（进而看包字节是否真的被压）。
 */
interface Sample {
  readonly corpus: Corpus;
  readonly f: Fixture;
  readonly keys: Keys;
}

function fullSample(label: string, opts: Opts): Sample {
  useFullKeys();
  const f = buildFixture(label, { distractors: opts.distractors, only: opts.only });
  return { corpus: 'full', f, keys: keysNow() };
}

function leanSample(label: string, opts: Opts): Sample {
  useLeanKeys();
  const f = buildLeanFixture(label, { distractors: opts.distractors, only: opts.only });
  return { corpus: 'lean', f, keys: keysNow() };
}

interface Opts {
  readonly distractors: number;
  readonly only?: string;
}

/** 用样品自己的目标路径编译（样品把语料与键路径一起钉住，避免用例之间互相改全局路径）。 */
async function buildPack(s: Sample, maxBytes: number): Promise<BuiltPack> {
  return s.f.engine.buildSubagentPack({
    repoRoot: s.f.repo,
    runId: 'run-r19',
    unitId: 'unit-r19-panel',
    targetPaths: [s.keys.target],
    maxBytes,
  });
}

const refCache = new Map<string, Promise<BuiltPack>>();
let REF_SEQ = 0;

/** 无干扰参照包（同语料、同预算、N=0）。 */
function refPack(s: Sample, budget: number): Promise<BuiltPack> {
  const id = `${s.corpus}:${s.f.repo}:${budget}`;
  const hit = refCache.get(id);
  if (hit) return hit;
  const promise = (async (): Promise<BuiltPack> => {
    const ref = s.corpus === 'lean' ? leanSample(`lean-ref-${REF_SEQ++}`, { distractors: 0 }) : fullSample(`full-ref-${REF_SEQ++}`, { distractors: 0 });
    return buildPack(ref, budget);
  })();
  refCache.set(id, promise);
  return promise;
}

/** 除 totalBytes 外逐字段相等（同语料、同预算时，唯一变量就是干扰台账笔记）。 */
const sameContent = (a: BuiltPack, b: BuiltPack): boolean =>
  JSON.stringify({ ...a, totalBytes: 0 }) === JSON.stringify({ ...b, totalBytes: 0 });

interface Ledger {
  readonly hits: KeyName[];
  /** 被证实的让位（在参照包里可见、在有干扰的包里消失）。 */
  readonly dropped: KeyName[];
  /** 同预算下参照包逐字段相同却看不见：采样层没拿到，不能记成让位。 */
  readonly unsampled: KeyName[];
  readonly notes: string[];
}

/**
 * 如实台账。没命中的证据分两类：
 *   - 参照包里有 → 让位（记录参照包字节 / 有干扰包字节）；
 *   - 参照包里也没有，但同预算下两个包逐字段相同 → 采样层在 N 条干扰下根本看不见它（记账，不当作让位）；
 *   - 其余（参照包里没有、包又确实不同）→ 抛错，测试必须红：找不到 ≠ 被裁掉。
 */
async function ledgerOf(s: Sample, pack: BuiltPack, budget: number): Promise<Ledger> {
  const hits: KeyName[] = [];
  const dropped: KeyName[] = [];
  const unsampled: KeyName[] = [];
  const notes: string[] = [];
  const ref = await refPack(s, budget);
  const identical = sameContent(pack, ref);
  for (const key of KEY_ORDER) {
    if (presentIn(pack, key, s.keys)) { hits.push(key); continue; }
    if (presentIn(ref, key, s.keys)) {
      dropped.push(key);
      notes.push(`${KEY_LABEL[key]}：无干扰参照 ${ref.totalBytes}B 可见 → 有干扰 ${pack.totalBytes}B 时消失（预算 ${budget}B）`);
      continue;
    }
    if (identical) {
      unsampled.push(key);
      notes.push(`${KEY_LABEL[key]}：同预算参照包逐字段相同（${ref.totalBytes}B = ${pack.totalBytes}B），采样层未取到，不是预算让位`);
      continue;
    }
    throw new Error(
      `关键证据「${KEY_LABEL[key]}」在有干扰的包里没有、在无干扰参照包里也没有，但两个包内容不同` +
        `（${pack.totalBytes}B / ${ref.totalBytes}B，预算 ${budget}B）：无法归因，不能记账成「被裁」。`,
    );
  }
  return { hits, dropped, unsampled, notes };
}

function shapeChecks(pack: BuiltPack, budget: number, context: Record<string, unknown>): void {
  // 现行契约（v2.1.38）：包只有六个字段，totalBytes 就是整包序列化字节，没有不可枚举的审计附件
  expect(Object.keys(pack).sort(), JSON.stringify(context)).toEqual(
    ['coChangeHints', 'curiaActivePointers', 'neighborExports', 'relevantNotes', 'reuseCatalog', 'totalBytes'].sort(),
  );
  expect(pack.totalBytes, JSON.stringify(context)).toBe(Buffer.byteLength(JSON.stringify(pack), 'utf8'));
  expect(pack.totalBytes).toBeLessThanOrEqual(budget);
  expect(pack.totalBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
  expect(capsuleBytes(pack.reuseCatalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
  expect(pack.relevantNotes.length).toBeLessThanOrEqual(5);
  // 采集上限（不是裁剪结果）：co-change ≤6、Curia ≤6；裁剪后 co-change 只会剩 1 条
  expect(pack.coChangeHints.length).toBeLessThanOrEqual(6);
  expect(pack.coChangeHints.length).toBeLessThanOrEqual(1);
  expect(pack.curiaActivePointers.length).toBeLessThanOrEqual(6);
}

/**
 * 干扰项漏检。现行规则的采样面：
 * - neighborExports：目标目录内（既有实现按目录采样，同目录无关文件属于既有行为）或两条关键原语；
 *   不得出现专用干扰导出名（unusedArchiveHelper / panelDebugDump）；
 * - 台账：retired 与 decoy 任何位置都算泄漏（噪声笔记占格属于既有采样行为，见降级用例）；
 * - Curia：zdocs/ 下的 draft 文档、docs/internal/ 下的无头块文档不得成为指针；
 * - reuseCatalog（包里那一份）：只允许两条关键共享原语。
 */
function distractorLeak(f: Fixture, pack: BuiltPack): string[] {
  const leaks: string[] = [];
  // 同目录采样（既有实现按目录取邻居）会把同目录兄弟文件一起带进来：co-change 兄弟、目标本地原语都属于这一层；
  // 两种语料的关键路径都列进白名单，只拦「明显无关来源」（目标目录之外、专用干扰导出名）。
  const allowedNeighbors = new Set([
    FULL_TARGET, LEAN_TARGET, FULL_COCHANGE_KEY, LEAN_COCHANGE_KEY, 'src/widgets/nbr-a.ts', 'src/w/n.ts',
    FULL_LOCAL_CATALOG_KEY, FULL_EXTERNAL_CATALOG_KEY, LEAN_LOCAL_CATALOG_KEY, LEAN_EXTERNAL_CATALOG_KEY,
  ]);
  const targetDir = FULL_TARGET.slice(0, FULL_TARGET.lastIndexOf('/') + 1);
  for (const line of pack.neighborExports.split('\n')) {
    if (!line) continue;
    const path = head(line);
    if (allowedNeighbors.has(path)) continue;
    if (!path.startsWith(targetDir) || line.includes('unusedArchiveHelper') || line.includes('dump')) {
      leaks.push(`neighborExports 含无关来源：${line.slice(0, 90)}`);
    }
  }
  const allowedCatalog = new Set([FULL_LOCAL_CATALOG_KEY, FULL_EXTERNAL_CATALOG_KEY, LEAN_LOCAL_CATALOG_KEY, LEAN_EXTERNAL_CATALOG_KEY]);
  for (const line of pack.reuseCatalog.split('\n')) {
    if (!line) continue;
    if (!allowedCatalog.has(head(line))) leaks.push(`catalog 行不是关键原语：${line.slice(0, 90)}`);
  }
  const notes = f.store.listLedgerNotes(f.repo);
  for (const n of pack.relevantNotes) {
    const id = notes.find((x) => n.includes(x.noteId))?.noteId;
    if (id === LEDGER_KEY_ID || id === undefined) continue;
    const note = notes.find((x) => x.noteId === id);
    if (note?.status === 'retired') leaks.push(`retired 笔记进入 relevantNotes：${n.slice(0, 80)}`);
    else if (id === LEDGER_DECOY_ID) leaks.push(`decoy 笔记进入 relevantNotes：${n.slice(0, 80)}`);
  }
  for (const curia of pack.curiaActivePointers) {
    if (curia.startsWith('zdocs/') || curia.includes('docs/internal/') || curia.includes('opt-in spec')) leaks.push(`Curia 干扰指针：${curia}`);
  }
  return leaks;
}

function label(): string {
  return ACTIVE_ABLATIONS.size > 0 ? `［ABLATE ${[...ACTIVE_ABLATIONS].join('+')}］` : '';
}

/** 召回率格式化成 3 位小数，用于测试名与失败信息。 */
const fmt = (hits: number): string => (hits / KEY_TOTAL).toFixed(3);
const RECORD_RECALL = process.env.BERRY_R19_RECORD === '1';

/* ─────────────────────── 样品缓存（每个用例取自己那一份，互不污染全局键路径） ─────────────────────── */

const samples = new Map<string, Promise<Sample>>();

function full(scale: number): Promise<Sample> {
  const id = `full:${scale}`;
  let hit = samples.get(id);
  if (!hit) {
    hit = Promise.resolve().then(() => fullSample(`n${scale}`, { distractors: scale }));
    samples.set(id, hit);
  }
  return hit;
}

function lean(scale: number): Promise<Sample> {
  const id = `lean:${scale}`;
  let hit = samples.get(id);
  if (!hit) {
    hit = Promise.resolve().then(() => leanSample(`lean${scale}`, { distractors: scale }));
    samples.set(id, hit);
  }
  return hit;
}

/* ───────────────────────────── 测试 ───────────────────────────── */

const TOTAL = KEY_TOTAL;

describe(`R19 选择层召回（现行 v2.1.38 裁剪规则：只测量、只记录）${label()}`, () => {
  for (const scale of SCALES) {
    describe(`N=${scale} 干扰`, () => {
      it(`(a)(b) 正常预算 ${NORMAL_BUDGET}B：六条关键证据全在包内、干扰项零泄漏`, async () => {
        const s = await full(scale);
        const pack = await buildPack(s, NORMAL_BUDGET);
        shapeChecks(pack, NORMAL_BUDGET, { scale, budget: NORMAL_BUDGET });
        // 正常预算装得下：包没有被压（比预算小一截），台账如实命中
        expect(pack.totalBytes).toBeLessThan(NORMAL_BUDGET);
        const led = await ledgerOf(s, pack, NORMAL_BUDGET);
        expect(led.dropped, `让位：${led.notes.join(' | ')}`).toEqual([]);
        expect(led.unsampled).toEqual([]);
        expect(led.hits.sort()).toEqual([...KEY_ORDER].sort());
        expect(distractorLeak(s.f, pack)).toEqual([]);
      });

      it(`(a)(b) 小预算 ${LEAN_SMALL_BUDGET}B（lean 语料）：去掉干扰后能看见的都还在，干扰项零泄漏`, async () => {
        const s = await lean(scale);
        const pack = await buildPack(s, LEAN_SMALL_BUDGET);
        shapeChecks(pack, LEAN_SMALL_BUDGET, { scale, budget: LEAN_SMALL_BUDGET });
        expect(distractorLeak(s.f, pack)).toEqual([]);
        // 预算确实在起作用：这一档把包压到预算以内，且比无干扰参照包小
        const ref = await refPack(s, LEAN_SMALL_BUDGET);
        expect(pack.totalBytes).toBeLessThanOrEqual(LEAN_SMALL_BUDGET);
        expect(pack.totalBytes).toBeLessThanOrEqual(ref.totalBytes);
        const led = await ledgerOf(s, pack, LEAN_SMALL_BUDGET);
        expect([...led.hits, ...led.dropped, ...led.unsampled].sort()).toEqual([...KEY_ORDER].sort());
        // 现行规则 ①：co-change 只留第一条，且这一条在这一档下仍在
        expect(pack.coChangeHints).toEqual([COCHANGE_KEY]);
        expect(led.hits).toContain('cochange');
        // 现行规则 ③：Curia 只留第一条
        expect(pack.curiaActivePointers).toEqual([LEAN_CURIA_POINTER]);
        expect(led.hits).toContain('curia');
      });

      it(`(c) 确定性：同输入重复编译（${SMALL_BUDGET}B / ${NORMAL_BUDGET}B 各 3 次）字节一致`, async () => {
        const s = await full(scale);
        for (const budget of [SMALL_BUDGET, NORMAL_BUDGET]) {
          const runs: string[] = [];
          for (let i = 0; i < 3; i += 1) runs.push(JSON.stringify(await buildPack(s, budget)));
          expect(new Set(runs).size, `budget=${budget} 的 3 次编译不一致`).toBe(1);
        }
      });

      it(`召回率（现行规则）：2200B = ${fmt(MEASURED.normal.hits)}（${MEASURED.normal.hits}/6），470B/lean = ${fmt(MEASURED.leanSmall.hits)}（${MEASURED.leanSmall.hits}/6）`, async () => {
        const lines = [`N=${scale}（现行 v2.1.38 规则，只测量）`];
        for (const [budget, measured, corpus] of [
          [NORMAL_BUDGET, MEASURED.normal, 'full'],
          [LEAN_SMALL_BUDGET, MEASURED.leanSmall, 'lean'],
        ] as const) {
          const s = corpus === 'lean' ? await lean(scale) : await full(scale);
          const pack = await buildPack(s, budget);
          const led = await ledgerOf(s, pack, budget);
          lines.push(
            `  ${budget}B/${corpus} → 命中 ${led.hits.length}/6 = ${fmt(led.hits.length)}（记录值 ${measured.hits}/6 = ${fmt(measured.hits)}）；` +
              `命中=${led.hits.join('、') || '∅'}；让位=${led.dropped.join('、') || '无'}；未取到=${led.unsampled.join('、') || '无'}`,
          );
          expect([...led.hits, ...led.dropped, ...led.unsampled].sort()).toEqual([...KEY_ORDER].sort());
          // 断言写成 >= 实测值：低于实测是回归；高于实测说明规则变了，必须回来更新 MEASURED 并重新测量
          expect(led.hits.length, lines.join('\n')).toBeGreaterThanOrEqual(measured.hits);
        }
        if (RECORD_RECALL) console.log(lines.join('\n'));
      });
    });
  }

  it(`既有 420B 优先级：包被压到只剩 Curia + reuseCatalog（实测 ${fmt(MEASURED.small.hits)}，${MEASURED.small.hits}/6）`, async () => {
    // 固定用 N=50 的那份完整语料，与让位顺序用例共用同一片事实
    const s = await full(50);
    const pack = await buildPack(s, SMALL_BUDGET);
    shapeChecks(pack, SMALL_BUDGET, { budget: SMALL_BUDGET });
    expect(pack.totalBytes).toBeLessThanOrEqual(SMALL_BUDGET);
    // 现行规则 ①②③⑥⑦⑧：co-change > 2 先弹（只剩 1 条后全弹）、兄弟导出截到空、台账弹到只剩关键那条，420B 下再弹空
    expect(pack.coChangeHints).toEqual([]);
    expect(pack.neighborExports).toBe('');
    expect(pack.relevantNotes).toEqual([]);
    // Curia 在 420B 仍保留一条（规则 ⑨ 在 350B 才轮到它）
    expect(pack.curiaActivePointers).toEqual([CURIA_KEY_POINTER]);
    expect(pack.reuseCatalog.length).toBeGreaterThan(0);
    const led = await ledgerOf(s, pack, SMALL_BUDGET);
    expect([...led.hits, ...led.dropped, ...led.unsampled].sort()).toEqual([...KEY_ORDER].sort());
    // 事实记录：420B 下能读到的只有 Curia + catalog 里的两条共享原语
    expect(led.hits.sort(), `420B/完整语料实测命中：${led.hits.join('、') || '∅'}`).toEqual(['catalog', 'curia', 'localCatalog']);
    expect(led.hits.length).toBeGreaterThanOrEqual(MEASURED.small.hits);
  });

  it(`让位顺序（事实）：预算收紧时 co-change 先于台账、台账先于 Curia、Curia 先于 catalog`, async () => {
    // 同一片完整语料（N=50）扫描四档预算；记录每条证据「最早让位」的预算档（undefined = 四档都还活着）
    const s = await full(50);
    const budgets = [700, 520, 420, 350];
    const goneAt = new Map<KeyName, number | undefined>(KEY_ORDER.map((k) => [k, undefined]));
    const snapshots: string[] = [];
    const neighborNotes: string[] = [];
    for (const budget of budgets) {
      const pack = await buildPack(s, budget);
      const hits = hitsIn(pack, s.keys);
      for (const k of KEY_ORDER) if (!hits.includes(k) && goneAt.get(k) === undefined) goneAt.set(k, budget);
      snapshots.push(`${budget}B: ${hits.join('、') || '∅'}`);
    }
    if (RECORD_RECALL) console.log(`让位顺序（完整语料 N=50）：${snapshots.join(' | ')}`);
    // 现行规则的让位先后：co-change（⑥ 全弹）→ 台账（⑧ 全弹）→ Curia（⑨ 全弹）→ catalog（⑤⑩ 只截短，最后才走）
    // 每档的含义是「该预算下已经不在了」，所以越早让位 = 越大的预算档号
    expect(goneAt.get('cochange'), snapshots.join(' | ')).toBe(520);
    expect(goneAt.get('ledger'), snapshots.join(' | ')).toBe(420);
    expect(goneAt.get('curia'), snapshots.join(' | ')).toBe(350);
    expect(goneAt.get('catalog'), snapshots.join(' | ')).toBeUndefined();
    expect(goneAt.get('localCatalog'), snapshots.join(' | ')).toBeUndefined();
    // 越早让位，档位号越大（700 > 520 > 420 > 350）；保留着的记 −∞，所以「更早让位」= 数值更大
    const order = (k: KeyName): number => goneAt.get(k) ?? Number.NEGATIVE_INFINITY;
    expect(order('cochange'), snapshots.join(' | ')).toBeGreaterThan(order('ledger'));
    expect(order('ledger'), snapshots.join(' | ')).toBeGreaterThan(order('curia'));
    expect(order('curia'), snapshots.join(' | ')).toBeGreaterThan(order('catalog'));
    // 兄弟导出不是裁剪顺序的证据：它在采样层就被按目录取的 520B 档装不下（目标目录 6 个代码文件），
    // 所以它最早缺席；这里只记录事实，不把它算进「预算让位」
    for (const budget of budgets) {
      const pack = await buildPack(s, budget);
      if (!presentIn(pack, 'neighbor', s.keys)) neighborNotes.push(`${budget}B 起缺席`);
    }
    if (RECORD_RECALL) console.log(`兄弟导出采样事实：${neighborNotes.join('、') || '四档都在'}`);
    expect(neighborNotes.length, '兄弟导出在四档预算里都是按目录采样先丢的（不是预算裁剪）').toBeGreaterThan(0);
  });

  // 反向验证的关键：先看「重放」是不是真的能看见关键证据（否则聪明过头、断言会漏掉很多失败）
  it('重放：删除任意关键证据都会让诚实台账失去该命中，且绝不会被「无干扰参照包」洗成让位', async () => {
    for (const key of Object.keys(ABLATIONS) as KeyName[]) {
      const ablated = ACTIVE_ABLATIONS.has(key);
      const s = fullSample(`abl-replay-${key}`, { distractors: 20, only: ablated ? key : undefined });
      const pack = await buildPack(s, NORMAL_BUDGET);
      expect(distractorLeak(s.f, pack), `ablate=${key} 干扰项泄漏`).toEqual([]);
      if (!ablated) {
        expect(hitsIn(pack, s.keys), `ablate=${key}（对照，未启用）`).toContain(key);
        continue;
      }
      // 证据已删：正常预算装得下，它只可能是采集层没看见，绝不能在无干扰参照包里出现
      expect(presentIn(pack, key, s.keys), `ablate=${key} 已删除却仍判为命中`).toBe(false);
      const ref = await refPack(s, NORMAL_BUDGET);
      expect(presentIn(ref, key, s.keys), `ablate=${key}：缺失被「无干扰参照包」静默洗成预算让位`).toBe(false);
      const led = await ledgerOf(s, pack, NORMAL_BUDGET);
      expect([...led.dropped, ...led.unsampled]).toContain(key);
    }
  });
});

describe(`R19 反向验证 A：删掉关键证据后，正常预算「六条全中」断言必须红${label()}`, () => {
  for (const key of Object.keys(ABLATIONS)) {
    it(`ablate=${key}（${ABLATIONS[key]}）`, async () => {
      const ablated = ACTIVE_ABLATIONS.has(key);
      // 反向验证：语料里只删掉【这一条】证据，其余一律保留（否则“对照”也会失去自己的证据）
      const s = fullSample(`ablA-${key}`, { distractors: 20, only: ablated ? key : undefined });
      for (const budget of [NORMAL_BUDGET, SMALL_BUDGET]) {
        const pack = await buildPack(s, budget);
        shapeChecks(pack, budget, { ablate: key, budget });
        expect(distractorLeak(s.f, pack), `ablate=${key} budget=${budget} 干扰项泄漏`).toEqual([]);
        const hits = hitsIn(pack, s.keys);
        if (!ablated) {
          // 对照：语料完整时，正常预算必须六条全中（这是反向验证的前提，也是它们不得漏检的证明）
          if (budget === NORMAL_BUDGET) expect(hits).toEqual([...KEY_ORDER]);
          continue;
        }
        // 反向：证据已删 → 正常预算的「六条全中」必然失败
        expect(hits, `ablate=${key} budget=${budget}：证据已删除却仍判为命中`).not.toContain(key);
        expect(hits.length, `ablate=${key} budget=${budget}：已删除却仍被算作全召回`).toBeLessThan(TOTAL);
        if (budget === NORMAL_BUDGET) {
          // 正常预算装得下：不可能「被预算弹掉」，台账只能记成「未取到」
          const led = await ledgerOf(s, pack, NORMAL_BUDGET);
          expect(led.dropped, `ablate=${key}：正常预算下不应出现让位`).toEqual([]);
          expect(led.unsampled).toContain(key);
        }
      }
    });
  }
});

describe(`R19 反向验证 B：删掉关键证据后，小预算（${LEAN_SMALL_BUDGET}B / lean）的召回率记录必须红${label()}`, () => {
  for (const key of Object.keys(ABLATIONS)) {
    it(`ablate=${key}（${ABLATIONS[key]}）`, async () => {
      const ablated = ACTIVE_ABLATIONS.has(key);
      const s = leanSample(`ablB-${key}`, { distractors: 20, only: ablated ? key : undefined });
      const pack = await buildPack(s, LEAN_SMALL_BUDGET);
      shapeChecks(pack, LEAN_SMALL_BUDGET, { ablate: key, budget: LEAN_SMALL_BUDGET });
      expect(distractorLeak(s.f, pack), `ablate=${key} 干扰项泄漏`).toEqual([]);
      const hits = hitsIn(pack, s.keys);
      if (!ablated) {
        // 对照：语料完整时这一档稳定命中五条（只让位兄弟导出），与 MEASURED.leanSmall.hits 对齐
        expect(hits.sort(), `对照命中：${hits.join('、')}`).toEqual(['catalog', 'cochange', 'curia', 'ledger', 'localCatalog']);
        expect(hits.length).toBe(MEASURED.leanSmall.hits);
        return;
      }
      let threw = false;
      let done: Ledger | undefined;
      try { done = await ledgerOf(s, pack, LEAN_SMALL_BUDGET); } catch { threw = true; }
      expect(hits, `ablate=${key}：证据已删除却仍判为命中`).not.toContain(key);
      // 证据已删：这一档要么直接少一条命中，要么被记为「采样层未取到」——两种都会让「五条命中」的记录失败
      expect(
        threw || done!.hits.length < MEASURED.leanSmall.hits,
        `ablate=${key}：小预算实测命中 ${hits.length}/6 没有因证据缺失低于记录值 ${MEASURED.leanSmall.hits}/6`,
      ).toBe(true);
    });
  }
});

describe(`R19 预算信封：ceiling 单调，九档预算下每条证据要么在包里、要么有可取证的去处${label()}`, () => {
  it('2200 / 700 / 580 / 520 / 480 / 450 / 420 / 350 / 220 九档预算下包字节单调递减', async () => {
    // 用 N=50 的那份完整语料（envelope 用同一片语料，减少构建成本）
    const s = await full(50);
    const budgets = [2200, 700, 580, 520, 480, 470, 450, 420, 350, 220];
    const rows: string[] = [];
    let prev = Number.POSITIVE_INFINITY;
    for (const budget of budgets) {
      const pack = await buildPack(s, budget);
      shapeChecks(pack, budget, { budget });
      expect(pack.totalBytes, `budget=${budget} 包超预算`).toBeLessThanOrEqual(budget);
      // 预算越小，包只会更小或相同（收缩只减不加）
      expect(pack.totalBytes, `budget=${budget} 的包比更大预算的包还大`).toBeLessThanOrEqual(prev);
      prev = pack.totalBytes;
      // 所有 key 要么命中，要么能被无干扰参照包证明让位，要么如实记为「采样层未取到」；绝不静默忽略
      const led = await ledgerOf(s, pack, budget);
      expect(led.hits.length + led.dropped.length + led.unsampled.length).toBe(TOTAL);
      rows.push(`${budget}B → ${pack.totalBytes}B；命中 ${led.hits.length}/6；让位 ${led.dropped.length}；未取到 ${led.unsampled.length}`);
    }
    // 预算确实在起作用：最小预算的包明显更小
    expect(prev).toBeLessThan(budgets[0]!);
    if (RECORD_RECALL) console.log(rows.join('\n'));
  });
});
