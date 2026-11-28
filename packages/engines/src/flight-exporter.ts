/**
 * @berrycode/engines 仓外黑匣子战报与 Curia 2.6 合规导出器（Layer 1，零 DSH 依赖，0 LLM，< 50ms）。
 * 契约权威见 docs/ARCHITECTURE.md §4.5 与 .agents/plans/engines/design.md §4。
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { verifyEventHashChain, type EventChainCheck, type LedgerNote, type OracleRecord, type RequirementRecord, type RunRecord, type WorkUnitRecord } from '@berrycode/core';
import type { SqliteStateStore, StoredEventRecord } from './sqlite-store.js';

export interface FlightExportOptions {
  readonly store: SqliteStateStore;
  readonly runId: string;
  readonly exportDir: string;
  readonly writeCuriaDir?: string;
  readonly date?: string; // YYYY-MM-DD, defaults to today
}

export interface FlightExportResult {
  readonly mdPath: string;
  readonly jsonPath: string;
  readonly curiaReportPath: string | null;
  readonly curiaNotePath: string | null;
  readonly durationMs: number;
  readonly eventChainValid: boolean;
}

interface ReqMatrixRow {
  readonly reqId: string; readonly kind: RequirementRecord['kind']; readonly status: RequirementRecord['status']; readonly statement: string; readonly proven: boolean;
  readonly oracles: readonly { readonly oracleId: string; readonly proofStatus: OracleRecord['proofStatus']; readonly lastExitCode: number | null }[];
}
interface RunSnapshotData {
  readonly run: RunRecord; readonly requirements: readonly RequirementRecord[]; readonly units: readonly WorkUnitRecord[];
  readonly oracles: readonly OracleRecord[]; readonly events: readonly StoredEventRecord[]; readonly ledgerNotes: readonly LedgerNote[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const roundMs = (ms: number): number => Math.round(ms * 100) / 100;
const cleanInline = (s: string): string => s.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').replace(/\]\(/g, ']\\(').trim();
const escCell = (s: string): string => cleanInline(s).replace(/\|/g, '\\|');
const safeStem = (id: string): string => id.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+/, '') || 'run';
const safeSlug = (id: string): string => id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'run';
const writePrivate = (path: string, text: string): void => { writeFileSync(path, text, { encoding: 'utf8', mode: 0o600 }); chmodSync(path, 0o600); };

function resolveDate(date?: string): string {
  if (date !== undefined) { if (!DATE_RE.test(date)) throw new Error(`Invalid date (expected YYYY-MM-DD): ${date}`); return date; }
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function readLedgerNotes(store: SqliteStateStore, workspaceRoot: string, seed: string): readonly LedgerNote[] {
  if (store.dbPath !== ':memory:') {
    const ro = new DatabaseSync(store.dbPath, { readOnly: true });
    try {
      const rows = ro.prepare('SELECT note_id,kind,scope_path,title,summary,ceiling,due_at,max_file_loc,upgrade_plan,status FROM ledger_notes WHERE workspace_root=? ORDER BY updated_at DESC,note_id ASC').all(workspaceRoot) as Record<string, unknown>[];
      return rows.map((r) => ({
        noteId: String(r.note_id), kind: String(r.kind) as LedgerNote['kind'], scopePath: String(r.scope_path),
        title: String(r.title), summary: String(r.summary), ceiling: r.ceiling == null ? null : String(r.ceiling),
        dueAt: r.due_at == null ? null : Number(r.due_at), maxFileLoc: r.max_file_loc == null ? null : Number(r.max_file_loc),
        upgradePlan: r.upgrade_plan == null ? null : String(r.upgrade_plan), status: String(r.status) as LedgerNote['status'],
      }));
    } finally { ro.close(); }
  }
  const seen = new Map<string, LedgerNote>();
  for (const tok of [...new Set(seed.split(/[^A-Za-z0-9_\u4e00-\u9fa5]+/).filter((t) => t.length >= 2))].slice(0, 12)) {
    for (const n of store.searchLedgerNotes(tok, undefined, 16384)) seen.set(n.noteId, n);
  }
  return [...seen.values()];
}

function buildReqMatrix(reqs: readonly RequirementRecord[], oracles: readonly OracleRecord[]): readonly ReqMatrixRow[] {
  const active = oracles.filter((o) => o.proofStatus !== 'retired');
  return reqs.map((req) => {
    const bound = active.filter((o) => o.reqIds.includes(req.reqId));
    return {
      reqId: req.reqId, kind: req.kind, status: req.status, statement: req.statement,
      proven: bound.some((o) => o.proofStatus === 'proven' && o.provenEpoch !== null && o.provenEpoch >= o.dirtyEpoch),
      oracles: bound.map((o) => ({ oracleId: o.oracleId, proofStatus: o.proofStatus, lastExitCode: o.lastExitCode })),
    };
  });
}

function renderMarkdownDocs(data: RunSnapshotData, matrix: readonly ReqMatrixRow[], chain: EventChainCheck, date: string, curiaFile: string): { externalMd: string; report: string; note: string } {
  const { run, units, oracles, events, ledgerNotes } = data;
  const reqRows = matrix.length > 0
    ? matrix.map((r) => `| \`${escCell(r.reqId)}\` | \`${r.kind}\` | \`${r.status}\` | ${r.oracles.length > 0 ? r.oracles.map((o) => `\`${escCell(o.oracleId)}\`（\`${o.proofStatus}\`）`).join('、') : '无'} | ${r.proven ? '已证明' : '未证明'} |`)
    : ['| 无 | 无 | 无 | 无 | 无 |'];
  const unitRows = units.length > 0
    ? units.map((u) => `| \`${escCell(u.unitId)}\` | ${u.wave} | \`${u.status}\` | R${u.retryRung} | ${u.commitSha ? `\`${escCell(u.commitSha.slice(0, 12))}\`` : '无'} | ${escCell(u.title)} |`)
    : ['| 无 | 0 | 无 | R0 | 无 | 无 |'];
  const reqTable = ['| 需求编号 | 类型 | 状态 | 绑定 Oracle | 证明状态 |', '| --- | --- | --- | --- | --- |', ...reqRows].join('\n');
  const unitTable = ['| 单元编号 | Wave | 状态 | 重试阶梯 | 提交哈希 | 标题 |', '| --- | ---: | --- | --- | --- | --- |', ...unitRows].join('\n');
  const runId = cleanInline(run.runId), obj = cleanInline(run.currentObjective), baseSha = cleanInline(run.baseCommitSha.slice(0, 12));
  const outcome = run.outcome ?? 'in_progress';
  const budget = run.maxBudgetUsd !== null ? `预算上限 ${run.maxBudgetUsd.toFixed(2)} USD` : '未设预算上限';
  const head = chain.ok ? `\`${chain.headHash.slice(0, 16)}\`` : `索引 ${chain.brokenAtIndex} 处断裂`;
  const doneUnits = units.filter((u) => u.status === 'done').length;
  const provenOracles = oracles.filter((o) => o.proofStatus === 'proven').length;
  const debtCount = ledgerNotes.filter((n) => n.kind === 'debt' && n.status !== 'retired').length;
  const okLabel = chain.ok ? '通过' : '失败';
  const bullets = ledgerNotes.length > 0
    ? ledgerNotes.map((n) => `- **${cleanInline(n.title)}**（\`${n.kind}\`，范围 \`${cleanInline(n.scopePath)}\`）：${cleanInline(n.summary)}`).join('\n')
    : '- 本次运行未在台账中记录被否决的备选方案，沿既定计划完成执行与验证。';
  const externalMd = [
    `# BerryCode 飞行战报：${runId}`,
    `- 导出日期：${date}\n- 目标仓库：\`${cleanInline(run.workspaceRoot)}\`\n- 档位 / 状态 / 结果：Tier ${run.tier} / \`${run.state}\` / \`${outcome}\`\n- 当前目标：${obj}\n- 基线提交 / 修订 / 纪元：\`${baseSha}\` / rev ${run.objectiveRevision} / epoch ${run.workspaceTreeEpoch}\n- 事件链校验：${chain.ok ? `VALID（${events.length} 条，head=${head}）` : `BROKEN（${head}）`}\n- 预算与 Token：${run.spentUsd.toFixed(4)} USD（${budget}），累计 ${run.spentTokens} Token`,
    `## 需求与 Oracle 矩阵\n\n${reqTable}\n\n## 工作单元完成表\n\n${unitTable}\n\n## 台账笔记\n\n${ledgerNotes.length > 0 ? bullets : '- 无关联台账笔记。'}\n`,
  ].join('\n\n');
  const report = [
    `# BerryCode 运行战报（${runId}）\n\nType: evidence\nStatus: current\nUpdated: ${date}`,
    `一句话说明：本文件由 BerryCode 飞行战报导出器只读采集自仓外状态库，记录运行 \`${runId}\` 的需求覆盖、单元交付、事件链完整性与预算消耗快照。`,
    `## 采集内容\n\n运行 \`${runId}\` 当前状态为 \`${run.state}\`（结果 \`${outcome}\`），档位为 Tier ${run.tier}，目标为「${obj}」，基线提交为 \`${baseSha}\`，工作区纪元为 ${run.workspaceTreeEpoch}。`,
    `### 需求与 Oracle 证明矩阵\n\n${reqTable}\n\n### 工作单元完成表\n\n${unitTable}`,
    `### 事件链与预算汇总\n\n事件哈希链包含 ${events.length} 条记录，完整性校验${okLabel}，摘要锚点为 ${head}。累计消耗 ${run.spentTokens} Token 与 ${run.spentUsd.toFixed(4)} USD（${budget}），共关联 ${ledgerNotes.length} 条台账笔记。`,
    '## 采集方式\n\n本快照通过 `exportFlightReport` 在短同步只读事务内查询仓外 SQLite 状态库（`runs`、`requirements`、`work_units`、`oracles`、`events` 与 `ledger_notes`），并调用 `@berrycode/core` 的 `verifyEventHashChain` 校验不可变事件链，全程零 LLM 调用。',
    `## 适用边界\n\n本文件仅反映 ${date} 导出瞬间的事实快照，不替代仓外 SQLite 状态库权威；配套决策记录见 [运行决策笔记](../notes/implemented/${curiaFile})。\n`,
  ].join('\n\n');
  const note = [
    `# Agent Note: BerryCode 运行决策记录（${runId}）\n\nStatus: implemented`,
    `## Problem\n\n针对目标「${obj}」，需要在仓外控制面约束下完成需求拆解、可证明验收与可审计状态沉淀。`,
    `## Decision\n\n本次运行采用 Tier ${run.tier} 执行并收敛至状态 \`${run.state}\`（结果 \`${outcome}\`），登记 ${matrix.length} 条需求、完成 ${doneUnits}/${units.length} 个工作单元，且 ${provenOracles}/${oracles.length} 个 Oracle 处于已证明态。`,
    `## Alternatives considered\n\n${bullets}`,
    `## Consequences\n\n事件哈希链包含 ${events.length} 条记录且校验${okLabel}；累计消耗 ${run.spentTokens} Token 与 ${run.spentUsd.toFixed(4)} USD（${budget}），台账记录 ${ledgerNotes.length} 条（其中活跃技术债 ${debtCount} 条）。`,
    `## Related\n\n- [运行战报](../../research/${curiaFile})\n`,
  ].join('\n\n');
  return { externalMd, report, note };
}

export function exportFlightReport(options: FlightExportOptions): FlightExportResult {
  const started = performance.now(), date = resolveDate(options.date);
  const data = options.store.runInShortTx<RunSnapshotData>((tx) => {
    const run = tx.getRun(options.runId);
    if (!run) throw new Error(`Run not found: ${options.runId}`);
    const requirements = tx.listRequirements(options.runId), units = tx.listUnits(options.runId), oracles = tx.listOracles(options.runId), events = options.store.listEvents(options.runId);
    const seed = [run.currentObjective, ...requirements.map((r) => r.statement), ...units.map((u) => u.title)].join(' ');
    return { run, requirements, units, oracles, events, ledgerNotes: readLedgerNotes(options.store, run.workspaceRoot, seed) };
  });
  const chain = verifyEventHashChain(data.events), matrix = buildReqMatrix(data.requirements, data.oracles);
  const stem = safeStem(options.runId), curiaFile = `${date}-berrycode-run-${safeSlug(options.runId)}.md`;
  const jsonPath = join(options.exportDir, `${stem}.json`), mdPath = join(options.exportDir, `${stem}.md`);
  const { externalMd, report, note } = renderMarkdownDocs(data, matrix, chain, date, curiaFile);
  mkdirSync(options.exportDir, { recursive: true, mode: 0o700 }); chmodSync(options.exportDir, 0o700);
  const payload = {
    exportedAt: new Date().toISOString(), date, run: data.run,
    eventChain: { valid: chain.ok, count: data.events.length, headHash: chain.ok ? chain.headHash : null, brokenAtIndex: chain.ok ? null : chain.brokenAtIndex },
    budget: { maxBudgetUsd: data.run.maxBudgetUsd, spentUsd: data.run.spentUsd, spentTokens: data.run.spentTokens, maxHours: data.run.maxHours, elapsedHours: Math.round(Math.max(0, (data.run.updatedAt - data.run.startedAt) / 3_600_000) * 1000) / 1000 },
    requirementMatrix: matrix, units: data.units, oracles: data.oracles, events: data.events, ledgerNotes: data.ledgerNotes,
  };
  writePrivate(jsonPath, `${JSON.stringify(payload, null, 2)}\n`); writePrivate(mdPath, externalMd);
  let curiaReportPath: string | null = null, curiaNotePath: string | null = null;
  if (options.writeCuriaDir) {
    curiaReportPath = join(options.writeCuriaDir, 'research', curiaFile); curiaNotePath = join(options.writeCuriaDir, 'notes', 'implemented', curiaFile);
    mkdirSync(dirname(curiaReportPath), { recursive: true }); mkdirSync(dirname(curiaNotePath), { recursive: true });
    writeFileSync(curiaReportPath, report, 'utf8'); writeFileSync(curiaNotePath, note, 'utf8');
  }
  return { mdPath, jsonPath, curiaReportPath, curiaNotePath, durationMs: roundMs(performance.now() - started), eventChainValid: chain.ok };
}
