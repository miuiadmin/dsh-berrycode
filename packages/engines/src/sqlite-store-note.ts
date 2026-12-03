/** @berrycode/engines 台账笔记来源（R8）——纯函数，供 `sqlite-store.ts` 读写 `ledger_notes` 时标注 / 剥离来源。 */
import type { LedgerNote } from '@berrycode/core';
import { mapNoteRow, type DbRow } from './sqlite-store-codec.js';

/** R8：台账笔记来源——`model` = 模型经 record_ruling / record_debt 写入（未经宿主核实）；`host` = 宿主记录（绿色导出、flake 隔离、人工裁决）。 */
export type LedgerNoteSource = 'model' | 'host';
export type LedgerNoteInput = LedgerNote & { readonly source?: LedgerNoteSource };
export type SourcedLedgerNote = LedgerNote & { readonly source: LedgerNoteSource };

/**
 * 来源以 `[source:<x>]` 尾标存进既有 `upgrade_plan` 负载（无 schema 迁移；FTS 不索引该列，排名不变）。
 * 写入时先剥离来文中的任何来源标签（模型无法伪造 `host`），再追加权威来源；无尾标的旧行 / 未标注的宿主生产方一律按 `host` 读出。
 */
const SOURCE_TAG_RE = / ?\[source:(?:model|host)\]/g;
const SOURCE_TRAILER_RE = /\n?\[source:(model|host)\]$/;

export const splitLedgerNoteSource = (plan: string | null): { readonly upgradePlan: string | null; readonly source: LedgerNoteSource } => {
  const m = plan === null ? null : SOURCE_TRAILER_RE.exec(plan);
  if (plan === null || !m) return { upgradePlan: plan, source: 'host' };
  const rest = plan.slice(0, m.index).replace(/\n+$/, '');
  return { upgradePlan: rest === '' ? null : rest, source: m[1] as LedgerNoteSource };
};

export const stampLedgerNoteSource = (note: LedgerNoteInput): { readonly upgradePlan: string; readonly source: LedgerNoteSource } => {
  const source = note.source ?? 'host';
  const plan = (note.upgradePlan ?? '').replace(SOURCE_TAG_RE, '').trim();
  return { upgradePlan: plan === '' ? `[source:${source}]` : `${plan}\n[source:${source}]`, source };
};

export const sourcedNoteFromRow = (r: DbRow): SourcedLedgerNote => {
  const rawPlan = r.upgrade_plan == null ? null : String(r.upgrade_plan);
  return { ...mapNoteRow(r), ...splitLedgerNoteSource(rawPlan) };
};
