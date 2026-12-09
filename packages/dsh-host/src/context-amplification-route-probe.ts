import {
  amplificationClaimNode,
  encodeAmplificationWork,
  validAmplificationObjective,
  validAmplificationResponseFormat,
  type AmplificationResponseFormat,
} from './context-amplification-task.js';
import { createHash } from 'node:crypto';
import {
  checkAmplificationRequest,
  finalizeAmplificationRequest,
  hasProvedAmplificationLimits,
  type AmplificationLimits,
  type AmplificationAdapter,
} from './context-amplification-budget.js';

export interface AmplificationRouteProbe {
  readonly limits: AmplificationLimits;
  readonly extractOutput: number;
  readonly reduceOutput: number;
  readonly objective?: string;
  readonly responseFormat?: AmplificationResponseFormat;
  readonly meter: Pick<AmplificationAdapter<unknown>, 'currentRouteRevision' | 'countInput' | 'finalizeRequest'>;
}

export interface AmplificationRouteContract {
  readonly routeRevision: string;
  readonly budgetDigest: string;
}

/** The revision identifies the trusted serializer/tokenizer; the digest also
 * commits to the exact numeric limits and per-stage requested output. */
export function fingerprintAmplificationRoute(limits: AmplificationLimits, extractOutput: number,
  reduceOutput: number, responseFormat?: AmplificationResponseFormat): AmplificationRouteContract | null {
  const { routeRevision, input, total, output, inputGuard, extraReasoning } = limits;
  if (!validAmplificationResponseFormat(responseFormat) || !hasProvedAmplificationLimits({ routeRevision, input, total, output, inputGuard, extraReasoning }) ||
      ![extractOutput, reduceOutput].every(n => Number.isSafeInteger(n) && n > 0) || extractOutput > output ||
      (responseFormat !== 'claim-union/v1' && reduceOutput > output)) return null;
  const budgetDigest = createHash('sha256').update(JSON.stringify([
    'amplification-route-budget/v1', routeRevision, input, total, output, inputGuard, extraReasoning, extractOutput, reduceOutput,
    ...(responseFormat ? [responseFormat] : []),
  ])).digest('hex');
  return Object.freeze({ routeRevision, budgetDigest });
}

/** Checks a minimum extract and, when used, a two-node model merge. The
 * result is only a startup prerequisite, never a permit for real inputs. */
export async function checkAmplificationRoute(plan: AmplificationRouteProbe, maxRunTokens: number,
  signal?: AbortSignal): Promise<AmplificationRouteContract | null> {
  const limits = { ...plan.limits }, { extractOutput, reduceOutput, objective, responseFormat, meter } = plan;
  const contract = fingerprintAmplificationRoute(limits, extractOutput, reduceOutput, responseFormat);
  if ((objective !== undefined && !validAmplificationObjective(objective)) || !contract || !meter.finalizeRequest ||
      !Number.isSafeInteger(maxRunTokens) || maxRunTokens <= 0) return null;
  const span = { id: 'probe', start: 0, end: 1 };
  const summaries = [{ summary: 'a', citations: [span] }, { summary: 'b', citations: [{ ...span, start: 1, end: 2 }] }];
  const work = [
    { stage: 'extract', span, text: 'a', maxOutput: extractOutput },
    ...(responseFormat === 'claim-union/v1' ? [] : [{ stage: 'reduce', summaries: responseFormat
      ? summaries.map(n => amplificationClaimNode(responseFormat, [{ statement: n.summary, citations: n.citations }])) : summaries, maxOutput: reduceOutput }]),
  ];
  for (const item of work) {
    if (signal?.aborted) return null;
    const { maxOutput, ...logical } = item;
    const draft = Object.freeze({ routeRevision: limits.routeRevision, maxOutput,
      body: encodeAmplificationWork(logical, maxOutput, objective, responseFormat) });
    const request = finalizeAmplificationRequest(draft, meter);
    if (!request) return null;
    let result;
    try {
      result = await checkAmplificationRequest(request, limits, {
        countInput: (image, abort) => meter.countInput(image, abort), currentRouteRevision: () => meter.currentRouteRevision(),
      }, signal);
    } catch { return null; }
    if (result.status !== 'admitted' || result.budget.reservedTokens > maxRunTokens) return null;
  }
  try { return !signal?.aborted && meter.currentRouteRevision() === limits.routeRevision ? contract : null; }
  catch { return null; }
}
