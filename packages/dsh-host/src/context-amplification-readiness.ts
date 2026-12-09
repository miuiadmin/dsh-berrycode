import { openLocalAmplificationPublicationJournal } from './context-amplification-publication.js';
import {
  checkAmplificationRoute,
  fingerprintAmplificationRoute,
  type AmplificationRouteContract,
  type AmplificationRouteProbe,
} from './context-amplification-route-probe.js';

export type AmplificationReadiness = { readonly status: 'configured' | 'ready'; readonly contract: AmplificationRouteContract } |
  { readonly status: 'cancelled' | 'invalid-run-budget' | 'journal-unavailable' | 'route-unavailable' | 'counting-preflight-unproved' };

/** Read-only local schema check before any counter call. `ready` proves the
 * minimal counting path, not evidence delivery or production model quality. */
export async function probeAmplificationReadiness(journalPath: string, maxRunTokens: number,
  resolve: () => Promise<AmplificationRouteProbe | null>, signal?: AbortSignal,
  mode: 'check' | 'count' = 'count'): Promise<AmplificationReadiness> {
  if (signal?.aborted) return { status: 'cancelled' };
  if (!Number.isSafeInteger(maxRunTokens) || maxRunTokens <= 0) return { status: 'invalid-run-budget' };
  try {
    const journal = openLocalAmplificationPublicationJournal(journalPath, true);
    try { if (!journal.canPinNewRunMode()) return { status: 'journal-unavailable' }; }
    finally { journal.close(); }
  } catch { return { status: 'journal-unavailable' }; }
  let probe: AmplificationRouteProbe | null;
  try { probe = await resolve(); }
  catch { return { status: signal?.aborted ? 'cancelled' : 'route-unavailable' }; }
  if (signal?.aborted) return { status: 'cancelled' };
  if (!probe) return { status: 'route-unavailable' };
  if (mode === 'check') {
    try {
      const contract = fingerprintAmplificationRoute(probe.limits, probe.extractOutput, probe.reduceOutput, probe.responseFormat);
      if (contract && probe.meter.finalizeRequest && probe.meter.currentRouteRevision() === contract.routeRevision && !signal?.aborted) {
        return { status: 'configured', contract };
      }
    } catch { /* An unproved route is not a configured route. */ }
    return { status: signal?.aborted ? 'cancelled' : 'route-unavailable' };
  }
  let contract: AmplificationRouteContract | null;
  try { contract = await checkAmplificationRoute(probe, maxRunTokens, signal); }
  catch { contract = null; }
  if (signal?.aborted) return { status: 'cancelled' };
  return contract ? { status: 'ready', contract } : { status: 'counting-preflight-unproved' };
}
