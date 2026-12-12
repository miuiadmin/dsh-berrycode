import {
  createLocalAmplificationTool,
  isAmplificationComputeRequest,
  type LocalAmplificationGrant,
  type LocalAmplificationRequest,
} from './context-amplification-tool.js';
import { AMPLIFIED_T3_MODE, type LocalT3Mode } from './context-amplification-publication.js';
import type { BerrycodeRuntimeState, SessionRunBinding } from './service.js';

type HostState = Pick<BerrycodeRuntimeState, 'sessionToRun' | 'ablated' | 'resolveRootSession'>;
type Authorize = (request: LocalAmplificationRequest, run: SessionRunBinding,
  signal?: AbortSignal) => Promise<LocalAmplificationGrant | null>;

// Tool instances are rebuilt per host invocation; the Run permit belongs to
// the retained runtime state, not one tool instance or publication ID.
const activeComputations = new WeakMap<HostState, Set<string>>();

/** Bind the tool to an authenticated root session supplied by the host. T3 is
 * necessary, not sufficient: the persisted mode must permit amplification
 * and authorize must explicitly allow this operation for this Run. Child sessions do not inherit permission from the root. */
export function createSessionAmplificationTool(state: HostState, sessionId: string,
  readMode: (run: Pick<SessionRunBinding, 'runId' | 'workspaceRoot'>) => LocalT3Mode | null, authorize: Authorize,
) {
  const amplified = (run: Pick<SessionRunBinding, 'runId' | 'workspaceRoot'>) => {
    try { return readMode(run) === AMPLIFIED_T3_MODE; } catch { return false; }
  };
  const current = () => !sessionId || state.ablated || state.resolveRootSession(sessionId) !== sessionId
    ? undefined : state.sessionToRun.get(sessionId);
  return createLocalAmplificationTool(async (request, signal) => {
    const binding = current();
    if (!binding || binding.tier !== 3) return null;
    const { runId, workspaceRoot } = binding;
    const identity = Object.freeze({ runId, workspaceRoot });
    if (!amplified(identity)) return null;
    const alive = () => {
      const now = current();
      return !signal?.aborted && now === binding && now.tier === 3 && now.runId === runId && now.workspaceRoot === workspaceRoot && amplified(identity);
    };
    const grant = await authorize(request, binding, signal);
    if (!alive() || !grant || grant.scope.runId !== runId) return null;
    const guarded = { ...grant, stillCurrent: () => alive() && (grant.stillCurrent?.() ?? true) };
    const compute = grant.compute;
    if (!compute || !isAmplificationComputeRequest(request)) return guarded;
    const adapter = compute.adapter;
    const finalize = adapter.finalizeRequest;
    return { ...guarded, acquireCompute() {
      if (!guarded.stillCurrent()) return 'tool-not-authorized';
      let active = activeComputations.get(state);
      if (!active) {
        active = new Set();
        activeComputations.set(state, active);
      }
      const key = JSON.stringify([workspaceRoot, runId]);
      if (active.has(key)) return 'run-busy';
      active.add(key);
      return () => { active.delete(key); };
    }, compute: { ...compute, adapter: {
      ...(adapter.runLedger ? { runLedger: adapter.runLedger } : {}),
      ...(finalize ? { finalizeRequest: (draft: Parameters<typeof finalize>[0]) =>
        guarded.stillCurrent() ? finalize.call(adapter, draft) : null } : {}),
      currentRouteRevision: () => guarded.stillCurrent() ? adapter.currentRouteRevision() : null,
      async countInput(image, abort) {
        if (!guarded.stillCurrent()) throw new Error('amplification-session-detached');
        return adapter.countInput(image, abort);
      },
      async send(image, abort, reservationId) {
        // The dispatch boundary already checked revision synchronously. Guard
        // the adapter call itself as well; never substitute a new Run's route.
        if (!guarded.stillCurrent()) throw new Error('amplification-session-detached');
        return adapter.send(image, abort, reservationId);
      },
    } } };
  });
}
