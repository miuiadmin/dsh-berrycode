import type { AmplificationRouteContract } from './context-amplification-route-probe.js';
import { canonWs } from '@berrycode/engines';
import { executeBerryCommand, parseBerryCommand, type CommandDeps, type CommandExecContext, type CommandResult } from './commands.js';
import { openLocalAmplificationPublicationJournal, type LocalT3Mode } from './context-amplification-publication.js';

export interface LocalT3Start {
  readonly mode: LocalT3Mode;
  readonly objective: string;
  readonly budgetUsd: number | null;
  readonly hours: number | null;
}

type Selection = { readonly kind: 'unhandled' } |
  { readonly kind: 'invalid'; readonly detail: string } |
  { readonly kind: 'selected'; readonly start: LocalT3Start; readonly notice?: string };

/** One-line rename notice appended to a bare /ultracode start reply. */
const RENAMED_ULTRACODE_NOTICE =
  'Note: since v3.1.0 `/ultracode` starts T3 WITHOUT context amplification; `/superctx` is the amplified mode.';

/** Staged ingress only. Non-T3 commands and free-text /berry objectives stay
 * on the existing parser; this module does not register any commands. */
export function selectLocalT3Start(command: string): Selection {
  // /ultracode is T3 without amplification; /superctx is the amplified T3.
  const explicit = /^\/(ultracode|superctx)(?:\s+([\s\S]*))?$/i.exec(command.trim());
  const alias = !explicit && /^\/berry\s+(marathon|superctx)(?:\s+([\s\S]*))?$/i.exec(command.trim());
  const entry = explicit || alias;
  if (!entry) return { kind: 'unhandled' };
  const mode: LocalT3Mode = entry[1]?.toLowerCase() === 'superctx' ? 'superctx' : 'ultracode';
  // Reuse the existing T3 objective/flag grammar rather than forking it. The
  // grammar is keyed on the amplified name, so it must stay /superctx even when
  // the selected mode is the non-amplified /ultracode.
  const parsed = parseBerryCommand(`/superctx ${entry[2] ?? ''}`);
  if (parsed.kind === 'invalid') return parsed;
  if (parsed.kind !== 'start' || parsed.tier !== 3 || !parsed.objective) {
    return { kind: 'invalid', detail: 'Expected a non-empty T3 objective' };
  }
  const { objective, budgetUsd, hours } = parsed;
  // v3.1.0 swapped the two T3 names: a caller who still types the bare
  // /ultracode expecting amplification would otherwise silently start the
  // non-amplified mode, so say so once in the reply.
  const renamed = explicit !== null && (explicit[1] ?? '').toLowerCase() === 'ultracode';
  return {
    kind: 'selected',
    start: Object.freeze({ mode, objective, budgetUsd, hours }),
    ...(renamed ? { notice: RENAMED_ULTRACODE_NOTICE } : {}),
  };
}

interface LocalT3CommandPorts<Result> {
  /** Host-specific readiness check; absence of a trusted amplified route is a
   * blocker, not permission to fall back to legacy T3 or another route. */
  proveAmplificationReady(start: LocalT3Start, signal?: AbortSignal): Promise<boolean>;
  /** Both modes use the same T3 lifecycle. The trusted starter must pin the
   * selected mode for the new Run before exposing any amplification tools. */
  startT3(start: LocalT3Start, signal?: AbortSignal): Promise<Result>;
}

/** Opt-in command adapter for local hosting. Preflight performs no start on
 * failure and is not a substitute for the per-dispatch route/budget checks. */
export function createLocalT3Command<Result>(ports: LocalT3CommandPorts<Result>) {
  return async (command: string, signal?: AbortSignal) => {
    const selection = selectLocalT3Start(command);
    if (selection.kind !== 'selected') return selection;
    if (signal?.aborted) return { kind: 'cancelled' } as const;
    const { start } = selection;
    if (start.mode === 'superctx') {
      let ready = false;
      try { ready = await ports.proveAmplificationReady(start, signal) === true; }
      catch { /* do not start if route readiness cannot be established */ }
      if (signal?.aborted) return { kind: 'cancelled' } as const;
      if (!ready) return { kind: 'amplification-unavailable' } as const;
    }
    try {
      const result = await ports.startT3(start, signal);
      const notice = selection.notice;
      return { kind: 'start-result', mode: start.mode, result, ...(notice ? { notice } : {}) } as const;
    }
    catch { return { kind: 'start-outcome-unproved', mode: start.mode } as const; }
  };
}

/** Opt-in bridge to the real T3 start path. Call with an authenticated host
 * context and a provisioned local journal, not model-supplied runtime config.
 * The T3 store and mode journal are separate: failure after Run creation is
 * surfaced as uncertain and no amplification is enabled without a mode pin. */
export function executeStagedT3Command(command: string, ctx: CommandExecContext, deps: CommandDeps,
  journalPath: string, proveAmplificationReady: (start: LocalT3Start, signal?: AbortSignal) => Promise<boolean | AmplificationRouteContract>,
  signal?: AbortSignal, maxRunTokens: number | null = null) {
  const context = { ...ctx };
  let contract: AmplificationRouteContract | null = null;
  return createLocalT3Command<CommandResult>({
    async proveAmplificationReady(intent, abort) {
      const ready = await proveAmplificationReady(intent, abort);
      if (typeof ready === 'object' && ready) {
        const { routeRevision, budgetDigest } = ready;
        if (typeof routeRevision !== 'string' || !routeRevision.trim() || typeof budgetDigest !== 'string' || !/^[a-f0-9]{64}$/.test(budgetDigest)) {
          return false;
        }
        contract = { routeRevision, budgetDigest };
        return true;
      }
      return ready === true;
    },
    async startT3(start) {
      const unavailable: CommandResult = { ok: false, code: 'INFRA_UNHEALTHY', text: 'Local T3 mode journal is unavailable.' };
      if (!context.sessionId || deps.state.resolveRootSession(context.sessionId) !== context.sessionId) {
        return { ok: false, code: 'GUARD_BLOCKED', text: 'Staged T3 start requires a root session.' };
      }
      let journal: ReturnType<typeof openLocalAmplificationPublicationJournal>;
      try { journal = openLocalAmplificationPublicationJournal(journalPath); }
      catch { return unavailable; }
      try {
        if (!journal.canPinNewRunMode()) return unavailable;
        const cap = start.mode === 'superctx' ? maxRunTokens : null;
        if (cap !== null && (!Number.isSafeInteger(cap) || cap <= 0)) return unavailable;
        const flags = [start.budgetUsd === null ? '' : `--budget=${start.budgetUsd}`,
          start.hours === null ? '' : `--hours=${start.hours}`].filter(Boolean).join(' ');
        const input = `/superctx ${flags ? `${flags} ` : ''}${start.objective}`;
        return await executeBerryCommand(input, context, {
          ...deps,
          hooks: {
            ...deps.hooks,
            async onStartRun(args) {
              const binding = deps.state.sessionToRun.get(args.sessionId);
              if (args.sessionId !== context.sessionId || args.tier !== 3 || args.objective !== start.objective ||
                  binding?.runId !== args.runId || binding.tier !== 3 || canonWs(binding.workspaceRoot) !== canonWs(context.workspaceRoot) ||
                  journal.pinNewRunMode({ runId: binding.runId, workspaceRoot: canonWs(binding.workspaceRoot) }, start.mode, cap, contract) !== 'pinned') {
                throw new Error('local-t3-mode-not-pinned');
              }
              await deps.hooks?.onStartRun?.(args);
            },
          },
        });
      } finally { journal.close(); }
    },
  })(command, signal);
}
