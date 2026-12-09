import { createHash } from 'node:crypto';
import type { AmplificationSpan } from './context-amplification-runner.js';

/** Validate and copy before any async work. Coordinates are UTF-16 offsets
 * in the original source, never in a sliced or normalized copy. */
export function snapshotAmplificationRanges(raw: unknown, sourceIds: readonly string[]): AmplificationSpan[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 256) return null;
  const positions = new Map(sourceIds.map((id, i) => [id, i]));
  const result: AmplificationSpan[] = [];
  let previous = -1, endBefore = 0;
  for (const item of raw) {
    const id = item?.id, start = item?.start, end = item?.end;
    const index = positions.get(id);
    if (index === undefined || index < previous || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || end <= start || (previous === index && start < endBefore)) return null;
    result.push({ id, start, end });
    previous = index;
    endBefore = end;
  }
  return result;
}

/** Host-issued source-plan hash plus the exact ordered IDs and task. */
export function amplificationMaterialsIdentity(plan: string, sourceIds: readonly string[], objective?: string): string {
  return createHash('sha256').update(JSON.stringify(['amplification-materials/v1', plan, sourceIds, objective ?? null])).digest('hex');
}
