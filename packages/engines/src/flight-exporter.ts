/** @berrycode/engines 仓外黑匣子战报与 Curia 2.7 合规导出器（Layer 1，零 DSH 依赖，0 LLM，< 50ms；docs/ARCHITECTURE.md §4.5）。 */
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  verifyEventHashChain,
  type EventChainCheck,
  type OracleRecord,
  type RequirementRecord,
  type RunRecord,
  type WorkUnitRecord,
} from '@berrycode/core';
import { redactSensitiveText } from './forensics.js';
import type { SqliteStateStore, StoredEventRecord } from './sqlite-store.js';
import type { SourcedLedgerNote } from './sqlite-store-note.js';

export interface FlightExportOptions {
  readonly store: SqliteStateStore;
  readonly runId: string;
  readonly exportDir: string;
  readonly writeCuriaDir?: string;
  readonly date?: string;
  /** R5：显式允许覆盖仓内已存在的 Curia 文档（含 git 已跟踪文件）。默认拒绝，避免静默改写决策记录。 */
  readonly overwriteCuria?: boolean;
  /** R5：是否 git 已跟踪（测试可注入）。默认对 `<curiaDir>/..` 仓根执行 `git ls-files --error-unmatch`。 */
  readonly isTracked?: (absPath: string, repoRoot: string) => boolean;
}

export interface FlightExportResult {
  readonly mdPath: string;
  readonly jsonPath: string;
  readonly curiaReportPath: string | null;
  readonly curiaNotePath: string | null;
  readonly durationMs: number;
  /** 仅当 `eventChainStatus === 'valid'` 时为 true；空事件链（unverified）与断链均为 false。 */
  readonly eventChainValid: boolean;
  /** `valid` = 非空且逐条复算一致；`unverified` = 0 条事件，无可校验内容；`broken` = 断裂。 */
  readonly eventChainStatus: EventChainCheck['status'];
}

interface ReqMatrixRow {
  readonly reqId: string;
  readonly kind: RequirementRecord['kind'];
  readonly status: RequirementRecord['status'];
  readonly statement: string;
  readonly proven: boolean;
  readonly oracles: readonly {
    readonly oracleId: string;
    readonly proofStatus: OracleRecord['proofStatus'];
    readonly lastExitCode: number | null;
  }[];
}

interface RunSnapshotData {
  readonly run: RunRecord;
  readonly requirements: readonly RequirementRecord[];
  readonly units: readonly WorkUnitRecord[];
  readonly oracles: readonly OracleRecord[];
  readonly events: readonly StoredEventRecord[];
  readonly ledgerNotes: readonly SourcedLedgerNote[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const roundMs = (ms: number): number => Math.round(ms * 100) / 100;
const cleanInline = (s: string): string => s.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').replace(/\]\(/g, ']\\(').trim();
const escCell = (s: string): string => cleanInline(s).replace(/\|/g, '\\|');
const safeStem = (id: string): string => id.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+/, '') || 'run';
const safeSlug = (id: string): string => id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'run';

/**
 * R5：写入前核验目标——预置符号链接 / 仓外硬链接别名会把导出重定向到任意文件（`~/.ssh/authorized_keys`），
 * 已存在且未显式允许覆盖的文件不得被静默改写。`allowExisting` 仅对普通单链接文件放行。
 */
function assertSafeWriteTarget(target: string, opts: { readonly allowExisting: boolean; readonly label: string }): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(target);
  } catch {
    return; // does not exist yet: fine
  }
  if (st.isSymbolicLink()) throw new Error(`${opts.label}: refusing to write through a symlink at ${target}`);
  if (!st.isFile()) throw new Error(`${opts.label}: refusing to overwrite non-regular file ${target}`);
  if (st.nlink > 1) throw new Error(`${opts.label}: refusing to overwrite a hard-linked file (nlink=${st.nlink}) at ${target}`);
  if (!opts.allowExisting) throw new Error(`${opts.label}: file already exists, pass overwriteCuria: true to overwrite ${target}`);
}

/** R5：目标目录的 realpath 必须仍在预期根下（`.agents/research` 被换成指向仓外的符号链接时拒绝）。 */
function assertDirWithin(dir: string, root: string, label: string): void {
  const realDir = realpathSync(dir);
  const realRoot = realpathSync(root);
  if (realDir !== realRoot && !realDir.startsWith(`${realRoot}${realRoot.endsWith('/') ? '' : '/'}`)) {
    throw new Error(`${label}: directory ${dir} resolves outside ${root} (${realDir})`);
  }
}

const defaultIsTracked = (absPath: string, repoRoot: string): boolean => {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', resolve(absPath)], { cwd: repoRoot, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
};

const writePrivate = (path: string, text: string): void => {
  writeFileSync(path, text, { encoding: 'utf8', mode: 0o600 });
  chmodSync(path, 0o600);
};

function resolveDate(date?: string): string {
  if (date !== undefined) {
    if (!DATE_RE.test(date)) {
      throw new Error(`Invalid date (expected YYYY-MM-DD): ${date}`);
    }
    return date;
  }
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function buildReqMatrix(
  reqs: readonly RequirementRecord[],
  oracles: readonly OracleRecord[],
): readonly ReqMatrixRow[] {
  const active = oracles.filter((o) => o.proofStatus !== 'retired');
  return reqs.map((req) => {
    const bound = active.filter((o) => o.reqIds.includes(req.reqId));
    const proven =
      bound.length > 0 &&
      bound.every((o) => o.proofStatus === 'proven' && o.provenEpoch !== null && o.provenEpoch >= o.dirtyEpoch);
    return {
      reqId: req.reqId,
      kind: req.kind,
      status: req.status,
      statement: req.statement,
      proven,
      oracles: bound.map((o) => ({
        oracleId: o.oracleId,
        proofStatus: o.proofStatus,
        lastExitCode: o.lastExitCode,
      })),
    };
  });
}

function renderReqRow(row: ReqMatrixRow): string {
  const oracleText =
    row.oracles.length > 0
      ? row.oracles.map((o) => `\`${escCell(o.oracleId)}\`（\`${o.proofStatus}\`）`).join('、')
      : '无';
  const statusText = row.proven ? '已证明' : '未证明';
  return `| \`${escCell(row.reqId)}\` | \`${row.kind}\` | \`${row.status}\` | ${oracleText} | ${statusText} |`;
}

function renderUnitRow(unit: WorkUnitRecord): string {
  const sha = unit.commitSha ? `\`${escCell(unit.commitSha.slice(0, 12))}\`` : '无';
  return `| \`${escCell(unit.unitId)}\` | ${unit.wave} | \`${unit.status}\` | R${unit.retryRung} | ${sha} | ${escCell(unit.title)} |`;
}

function renderMarkdownDocs(
  data: RunSnapshotData,
  matrix: readonly ReqMatrixRow[],
  chain: EventChainCheck,
  date: string,
  curiaFile: string,
): { externalMd: string; report: string; note: string } {
  const { run, units, oracles, events, ledgerNotes } = data;
  const reqRows = matrix.length > 0 ? matrix.map(renderReqRow) : ['| 无 | 无 | 无 | 无 | 无 |'];
  const unitRows = units.length > 0 ? units.map(renderUnitRow) : ['| 无 | 0 | 无 | R0 | 无 | 无 |'];
  const reqTable = [
    '| 需求编号 | 类型 | 状态 | 绑定 Oracle | 证明状态 |',
    '| --- | --- | --- | --- | --- |',
    ...reqRows,
  ].join('\n');
  const unitTable = [
    '| 单元编号 | Wave | 状态 | 重试阶梯 | 提交哈希 | 标题 |',
    '| --- | ---: | --- | --- | --- | --- |',
    ...unitRows,
  ].join('\n');

  const runId = cleanInline(run.runId);
  const obj = cleanInline(run.currentObjective);
  const baseSha = cleanInline(run.baseCommitSha.slice(0, 12));
  const outcome = run.outcome ?? 'in_progress';
  const okLabel = chain.status === 'valid' ? '通过' : chain.status === 'broken' ? '失败' : '无法验证（0 条事件，空链必然自洽）';
  const budget = run.maxBudgetUsd !== null ? `预算上限 ${run.maxBudgetUsd.toFixed(2)} USD` : '未设预算上限';
  const head =
    chain.status === 'valid' ? `\`${chain.headHash.slice(0, 16)}\`` : chain.status === 'broken' ? `索引 ${chain.brokenAtIndex} 处断裂` : '无可校验事件（未验证）';
  const doneUnits = units.filter((u) => u.status === 'done').length;
  const provenOracles = oracles.filter((o) => o.proofStatus === 'proven').length;
  const debtCount = ledgerNotes.filter((n) => n.kind === 'debt' && n.status !== 'retired').length;
  const bullets =
    ledgerNotes.length > 0
      ? ledgerNotes
          .map(
            (n) =>
              // R8：模型经 record_ruling / record_debt 写入的笔记标注来源，不作为已核实的运行决策呈现。
              `- **${cleanInline(n.title)}**（\`${n.kind}\`，范围 \`${cleanInline(n.scopePath)}\`${
                n.source === 'model' ? '；模型撰写，未经核实（model-authored, not verified）' : ''
              }）：${cleanInline(n.summary)}`,
          )
          .join('\n')
      : '- 本次运行未在台账中记录被否决的备选方案，沿既定计划完成执行与验证。';

  const chainSummary =
    chain.status === 'valid'
      ? `VALID（${events.length} 条，head=${head}）`
      : chain.status === 'broken'
        ? `BROKEN（${head}）`
        : 'UNVERIFIED（0 条事件，空链无可校验内容）';
  const metaLines = [
    `- 导出日期：${date}`,
    `- 目标仓库：\`${cleanInline(run.workspaceRoot)}\``,
    `- 档位 / 状态 / 结果：Tier ${run.tier} / \`${run.state}\` / \`${outcome}\``,
    `- 当前目标：${obj}`,
    `- 基线提交 / 修订 / 纪元：\`${baseSha}\` / rev ${run.objectiveRevision} / epoch ${run.workspaceTreeEpoch}`,
    `- 事件链校验：${chainSummary}`,
    `- 预算与 Token：${run.spentUsd.toFixed(4)} USD（${budget}），累计 ${run.spentTokens} Token`,
  ].join('\n');

  const externalMd = [
    `# BerryCode 飞行战报：${runId}`,
    metaLines,
    `## 需求与 Oracle 矩阵\n\n${reqTable}\n\n## 工作单元完成表\n\n${unitTable}\n\n## 台账笔记\n\n${ledgerNotes.length > 0 ? bullets : '- 无关联台账笔记。'}\n`,
  ].join('\n\n');

  const report = [
    `# BerryCode 运行战报（${runId}）\n\nType: evidence\nStatus: current\nUpdated: ${date}`,
    `一句话说明：本文件由 BerryCode 飞行战报导出器只读采集自仓外状态库，记录运行 \`${runId}\` 的需求覆盖、单元交付、事件链完整性与预算消耗快照。`,
    [
      '## 采集内容',
      '',
      `运行 \`${runId}\` 当前状态为 \`${run.state}\`（结果 \`${outcome}\`），档位为 Tier ${run.tier}，` +
        `目标为「${obj}」，基线提交为 \`${baseSha}\`，工作区纪元为 ${run.workspaceTreeEpoch}。`,
    ].join('\n'),
    `### 需求与 Oracle 证明矩阵\n\n${reqTable}\n\n### 工作单元完成表\n\n${unitTable}`,
    [
      '### 事件链与预算汇总',
      '',
      `事件哈希链包含 ${events.length} 条记录，完整性校验${okLabel}，摘要锚点为 ${head}。` +
        `累计消耗 ${run.spentTokens} Token 与 ${run.spentUsd.toFixed(4)} USD（${budget}），共关联 ${ledgerNotes.length} 条台账笔记。`,
    ].join('\n'),
    '## 采集方式\n\n' +
      '本快照通过 `exportFlightReport` 在短同步只读事务内查询仓外 SQLite 状态库' +
      '（`runs`、`requirements`、`work_units`、`oracles`、`events` 与 `ledger_notes`），' +
      '并调用 `@berrycode/core` 的 `verifyEventHashChain` 校验不可变事件链，全程零 LLM 调用。',
    `## 适用边界\n\n本文件仅反映 ${date} 导出瞬间的事实快照，不替代仓外 SQLite 状态库权威；配套决策记录见 [运行决策笔记](../notes/implemented/${curiaFile})。\n`,
  ].join('\n\n');

  const note = [
    `# Agent Note: BerryCode 运行决策记录（${runId}）\n\nStatus: implemented`,
    `## Problem\n\n针对目标「${obj}」，需要在仓外控制面约束下完成需求拆解、可证明验收与可审计状态沉淀。`,
    [
      '## Decision',
      '',
      `本次运行采用 Tier ${run.tier} 执行并收敛至状态 \`${run.state}\`（结果 \`${outcome}\`），` +
        `登记 ${matrix.length} 条需求、完成 ${doneUnits}/${units.length} 个工作单元，` +
        `且 ${provenOracles}/${oracles.length} 个 Oracle 处于已证明态。`,
    ].join('\n'),
    `## Alternatives considered\n\n${bullets}`,
    [
      '## Consequences',
      '',
      `事件哈希链包含 ${events.length} 条记录且校验${okLabel}；` +
        `累计消耗 ${run.spentTokens} Token 与 ${run.spentUsd.toFixed(4)} USD（${budget}），` +
        `台账记录 ${ledgerNotes.length} 条（其中活跃技术债 ${debtCount} 条）。`,
    ].join('\n'),
    `## Related\n\n- [运行战报](../../research/${curiaFile})\n`,
  ].join('\n\n');

  return { externalMd, report, note };
}

interface CuriaTargets {
  readonly reportPath: string;
  readonly notePath: string;
}

/**
 * R5：Curia 落盘目标核验。① 事件链断裂的运行不得作为「implemented」决策记录进仓（外部私有导出仍允许并标注）；
 * ② `.agents/research` / `.agents/notes/implemented` 的 realpath 须在仓内；③ 已存在的文件默认不覆盖，
 *    git 已跟踪的须显式 `overwriteCuria: true`（决策记录默认不可变）。
 */
function resolveCuriaTargets(options: FlightExportOptions, curiaFile: string, chainNotBroken: boolean): CuriaTargets {
  const curiaDir = resolve(options.writeCuriaDir!);
  const repoRoot = dirname(curiaDir);
  const reportPath = join(curiaDir, 'research', curiaFile);
  const notePath = join(curiaDir, 'notes', 'implemented', curiaFile);
  if (!chainNotBroken) {
    throw new Error(
      `CONTROL_PLANE_TAMPERED: run ${options.runId} has a broken event hash chain; ` +
        'refusing to write Curia records for a tampered run (use the external export)',
    );
  }
  for (const dir of [join(curiaDir, 'research'), join(curiaDir, 'notes', 'implemented')]) {
    mkdirSync(dir, { recursive: true });
    assertDirWithin(dir, repoRoot, 'curia dir');
  }
  const isTracked = options.isTracked ?? defaultIsTracked;
  const allowExisting = options.overwriteCuria === true;
  for (const target of [reportPath, notePath]) {
    if (!allowExisting && isTracked(target, repoRoot)) {
      throw new Error(`curia: ${target} is a git-tracked file; pass overwriteCuria: true to overwrite a tracked document`);
    }
    assertSafeWriteTarget(target, { allowExisting, label: 'curia' });
  }
  return { reportPath, notePath };
}

export function exportFlightReport(options: FlightExportOptions): FlightExportResult {
  const started = performance.now();
  const date = resolveDate(options.date);
  const data = options.store.runInShortTx<RunSnapshotData>((tx) => {
    const run = tx.getRun(options.runId);
    if (!run) throw new Error(`Run not found: ${options.runId}`);
    return {
      run,
      requirements: tx.listRequirements(options.runId),
      units: tx.listUnits(options.runId),
      oracles: tx.listOracles(options.runId),
      events: options.store.listEvents(options.runId),
      ledgerNotes: options.store.listLedgerNotes(run.workspaceRoot),
    };
  });

  const chain = verifyEventHashChain(data.events);
  const matrix = buildReqMatrix(data.requirements, data.oracles);
  const stem = safeStem(options.runId);
  const curiaFile = `${date}-berrycode-run-${safeSlug(options.runId)}.md`;
  const jsonPath = join(options.exportDir, `${stem}.json`);
  const mdPath = join(options.exportDir, `${stem}.md`);
  const { externalMd, report, note } = renderMarkdownDocs(data, matrix, chain, date, curiaFile);

  // R5：仓外私有导出目录允许幂等重导（宿主自有目录），但目标本身不得是符号链接 / 硬链接 / 特殊文件。
  mkdirSync(options.exportDir, { recursive: true, mode: 0o700 });
  chmodSync(options.exportDir, 0o700);
  assertSafeWriteTarget(jsonPath, { allowExisting: true, label: 'export json' });
  assertSafeWriteTarget(mdPath, { allowExisting: true, label: 'export md' });
  // R5：Curia 落盘前先全部核验（跟踪 / 存在 / 链接 / 目录逃逸 / 事件链），任一失败则一个字节都不写。
  // 只有断链才拒绝写 Curia（断链 = 篡改证据）；空链（UNVERIFIED）不是篡改证据，照常落盘并在正文如实标注。
  const curiaTargets = options.writeCuriaDir ? resolveCuriaTargets(options, curiaFile, chain.status !== 'broken') : null;

  const elapsedHours = Math.round(Math.max(0, (data.run.updatedAt - data.run.startedAt) / 3_600_000) * 1000) / 1000;
  const payload = {
    exportedAt: new Date().toISOString(),
    date,
    run: data.run,
    eventChain: {
      valid: chain.status === 'valid',
      status: chain.status,
      count: data.events.length,
      headHash: chain.status === 'valid' ? chain.headHash : null,
      brokenAtIndex: chain.status === 'broken' ? chain.brokenAtIndex : null,
    },
    budget: {
      maxBudgetUsd: data.run.maxBudgetUsd,
      spentUsd: data.run.spentUsd,
      spentTokens: data.run.spentTokens,
      maxHours: data.run.maxHours,
      elapsedHours,
    },
    requirementMatrix: matrix,
    units: data.units,
    oracles: data.oracles,
    events: data.events,
    ledgerNotes: data.ledgerNotes,
  };

  const safeJson = JSON.stringify(payload, (_k, v) => (typeof v === 'string' ? redactSensitiveText(v) : v), 2);
  writePrivate(jsonPath, `${safeJson}\n`);
  writePrivate(mdPath, redactSensitiveText(externalMd));

  let curiaReportPath: string | null = null;
  let curiaNotePath: string | null = null;
  if (options.writeCuriaDir && curiaTargets) {
    curiaReportPath = curiaTargets.reportPath;
    curiaNotePath = curiaTargets.notePath;
    mkdirSync(dirname(curiaReportPath), { recursive: true });
    mkdirSync(dirname(curiaNotePath), { recursive: true });
    writeFileSync(curiaReportPath, redactSensitiveText(report), 'utf8');
    writeFileSync(curiaNotePath, redactSensitiveText(note), 'utf8');
  }

  return {
    mdPath,
    jsonPath,
    curiaReportPath,
    curiaNotePath,
    durationMs: roundMs(performance.now() - started),
    eventChainValid: chain.status === 'valid',
    eventChainStatus: chain.status,
  };
}
