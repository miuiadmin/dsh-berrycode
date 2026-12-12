import { probeAmplificationReadiness } from './context-amplification-readiness.js';
import { amplificationLedgerImageDigest, amplificationRequestDigest } from './context-amplification-http-digests.js';
import { canonWs } from '@berrycode/engines';
import type { AmplificationDispatchBinding, FinalAmplificationRequest } from './context-amplification-budget.js';
import type { CommandDeps, CommandExecContext } from './commands.js';
import { executeStagedT3Command, type LocalT3Start } from './context-amplification-command.js';
import { AMPLIFIED_T3_MODE, openLocalAmplificationPublicationJournal } from './context-amplification-publication.js';
import { fingerprintAmplificationRoute, type AmplificationRouteProbe } from './context-amplification-route-probe.js';
import { createSessionAmplificationTool } from './context-amplification-session.js';
import { isAmplificationComputeRequest, type LocalAmplificationGrant, type LocalAmplificationRequest } from './context-amplification-tool.js';
import type { SessionRunBinding } from './service.js';

type SessionGrant = Omit<LocalAmplificationGrant, 'files'> & {
  readonly files: Omit<LocalAmplificationGrant['files'], 'journal'>;
};
interface StagedHostPorts {
  readonly journal: string;
  readonly maxRunTokens: number;
  resolveRouteProbe(start: LocalT3Start, signal?: AbortSignal): Promise<AmplificationRouteProbe | null>;
  authorize(request: LocalAmplificationRequest, binding: SessionRunBinding, signal?: AbortSignal): Promise<SessionGrant | null>;
}

/** Opt-in in-process ingress for the authenticated session. No tool is
 * registered automatically. The same host-owned journal is used for mode
 * pins, authorization checks and publication; callers cannot redirect it. */
export function createStagedT3Host(context: CommandExecContext, deps: CommandDeps, ports: StagedHostPorts) {
  const ctx = Object.freeze({ ...context });
  const journal = ports.journal, workspace = canonWs(ctx.workspaceRoot), maxRunTokens = ports.maxRunTokens;
  function inJournal<T>(work: (db: ReturnType<typeof openLocalAmplificationPublicationJournal>) => T): T {
    const db = openLocalAmplificationPublicationJournal(journal);
    try { return work(db); } finally { db.close(); }
  }
  function readMode(identity: Pick<SessionRunBinding, 'runId' | 'workspaceRoot'>) {
    if (canonWs(identity.workspaceRoot) !== workspace) return null;
    const store = deps.state.stores.get(identity.workspaceRoot) ?? deps.state.stores.get(workspace);
    const run = store?.runInShortTx(tx => tx.getRun(identity.runId));
    if (!run || run.tier !== 3 || run.workspaceRoot !== workspace || run.ownerSessionId !== ctx.sessionId ||
        (run.state !== 'SCOPING' && run.state !== 'EXECUTING' && run.state !== 'VERIFYING')) return null;
    return inJournal(db => db.readRunMode({ runId: identity.runId, workspaceRoot: workspace }));
  }
  const tool = createSessionAmplificationTool(deps.state, ctx.sessionId, readMode, async (request, binding, signal) => {
    const grant = await ports.authorize(request, binding, signal);
    if (!grant) return null;
    const files = { inbox: grant.files.inbox, artifacts: grant.files.artifacts, journal };
    const compute = grant.compute;
    if (!isAmplificationComputeRequest(request) || !compute) return { ...grant, files };
    const identity = { runId: binding.runId, workspaceRoot: workspace };
    const pinned = inJournal(db => db.readPinnedRoute(identity));
    const adapter = compute.adapter, finalize = adapter.finalizeRequest;
    const limits = Object.freeze({ ...compute.limits }), options = Object.freeze({ ...compute.options });
    const candidate = fingerprintAmplificationRoute(limits, options.extractOutput, options.reduceOutput, options.responseFormat);
    if (!pinned || !candidate || pinned.routeRevision !== candidate.routeRevision || pinned.budgetDigest !== candidate.budgetDigest || !finalize) return null;
    const reservations = new WeakMap<Readonly<FinalAmplificationRequest>, { id: string; accounting: AmplificationDispatchBinding }>();
    return { ...grant, files, compute: { limits, options, adapter: {
      finalizeRequest: draft => finalize.call(adapter, draft),
      currentRouteRevision: () => adapter.currentRouteRevision(),
      countInput: (image, abort) => adapter.countInput(image, abort),
      async send(image, abort, reservationId) {
        const reserved = reservations.get(image);
        reservations.delete(image);
        if (!reserved || reserved.id !== reservationId) throw new Error('amplification-reservation-unproved');
        return adapter.send(image, abort, reserved.id, reserved.accounting);
      },
      runLedger: {
        reserve(budget, image) {
          const imageDigest = amplificationLedgerImageDigest(image);
          const binding = { publicationId: request.publicationId, imageDigest };
          const caps = { routeRevision: image.routeRevision, input: budget.guardedInput, output: image.maxOutput,
            extraReasoning: budget.reservedTokens - budget.guardedInput - image.maxOutput,
            requestBudget: { requestDigest: amplificationRequestDigest(image), inputUpper: budget.inputUpperBound,
              inputGuard: budget.guardedInput - budget.inputUpperBound } };
          const id = inJournal(db => db.reserveRunTokens(identity, budget.reservedTokens, binding, caps));
          if (!id) return null;
          reservations.set(image, { id, accounting: Object.freeze({ runId: identity.runId, ...binding }) });
          return { reservationId: id, settle: used => inJournal(db => db.settleRunTokens(identity, id, binding, used)) };
        },
      },
    } } };
  });
  return {
    start: (command: string, signal?: AbortSignal) => executeStagedT3Command(command, ctx, deps, journal,
      async (intent, abort) => {
        if (deps.state.ablated || deps.state.resolveRootSession(ctx.sessionId) !== ctx.sessionId) return false;
        const readiness = await probeAmplificationReadiness(journal, maxRunTokens, () => ports.resolveRouteProbe(intent, abort), abort);
        return readiness.status === 'ready' && !deps.state.ablated && deps.state.resolveRootSession(ctx.sessionId) === ctx.sessionId
          ? readiness.contract : false;
      }, signal, maxRunTokens),
    /** Visibility hint only. Execution still rechecks authorization per call. */
    canInvokeAmplification() {
      try {
        const { state } = deps;
        if (!ctx.sessionId || state.ablated || state.resolveRootSession(ctx.sessionId) !== ctx.sessionId) return false;
        const binding = state.sessionToRun.get(ctx.sessionId);
        return !!binding && binding.tier === 3 && readMode(binding) === AMPLIFIED_T3_MODE;
      } catch { return false; }
    },
    invokeAmplification: tool,
  };
}
