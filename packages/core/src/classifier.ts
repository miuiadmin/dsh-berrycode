/**
 * 四档分诊与微胶囊编译（Layer 0）。矩阵见 docs/ARCHITECTURE.md §5.3、§7.1。
 */
import type { RunState, RunTier } from './types.js';

export type TaskIntent = 'question' | 'local_edit' | 'feature' | 'ultracode';

export interface TierSignal {
  readonly intent: TaskIntent; readonly hasActiveRun: boolean; readonly activeRunTier?: 2 | 3;
  readonly touchedFiles: number; readonly crossModule: boolean; readonly explicitTier?: RunTier;
}

/**
 * T0/T1 判定只看「无活跃 Run + 意图规模」；显式档位优先。
 * T2/T3 一经启动即由 Run 自身固定，不随后续意图回退。
 */
export function classifyTier(signal: TierSignal): RunTier {
  if (signal.explicitTier !== undefined) return signal.explicitTier;
  if (signal.hasActiveRun) return signal.activeRunTier ?? (signal.intent === 'ultracode' ? 3 : 2);
  if (signal.intent === 'ultracode') return 3;
  if (signal.intent === 'feature') return 2;
  if (signal.intent === 'local_edit') return signal.crossModule || signal.touchedFiles > 3 ? 2 : 1;
  return 0;
}

export const CAPSULE_BYTE_LIMIT = 260;
export const CAPSULE_VERBOSE_BYTE_LIMIT = 420;

export interface CapsuleInput {
  readonly tier: RunTier; readonly state: RunState; readonly objectiveRevision: number; readonly workspaceTreeEpoch: number;
  readonly activeUnitId: string | null; readonly provenReqs: number; readonly totalReqs: number;
  readonly staleOracles: number; readonly assessDue: boolean; readonly actionHint?: string;
}

export interface CapsuleOptions { readonly verbose?: boolean; }

function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function capsuleBytes(text: string): number {
  return utf8Length(text);
}

/** 按 UTF-8 字节上限截断，不切开代理对。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Length(text) <= maxBytes) return text;
  let bytes = 0;
  let out = '';
  for (const char of text) {
    const size = utf8Length(char);
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += char;
  }
  return out;
}

/**
 * 默认纯数据态 ≤ 260 B；verbose ≤ 420 B 且附一句动作指针。T0/T1 恒为空串。
 */
export function compileCapsule(input: CapsuleInput, options: CapsuleOptions = {}): string {
  if (input.tier <= 1) return '';
  const verbose = options.verbose === true, limit = verbose ? CAPSULE_VERBOSE_BYTE_LIMIT : CAPSULE_BYTE_LIMIT;
  const unit = input.activeUnitId ?? '-';
  const head =
    `[BERRY T${input.tier}|${input.state}|r${input.objectiveRevision}|e${input.workspaceTreeEpoch}` +
    `|u=${unit}|req=${input.provenReqs}/${input.totalReqs}|stale=${input.staleOracles}` +
    `|assess=${input.assessDue ? 'due' : 'ok'}`;
  const full = verbose ? `${head}|hint=${input.actionHint ?? '调用 berry_step 推进'}]` : `${head}]`;
  if (utf8Length(full) <= limit) return full;
  return `${truncateUtf8(full, Math.max(0, limit - 1))}]`;
}
