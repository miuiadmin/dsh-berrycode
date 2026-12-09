/** Local P1 dispatch boundary. The adapter must count and send the supplied
 * final body as-is, on the named route; neither callback may reserialize it.
 * The trusted serializer supplies maxOutput from that body, not user input.
 */
export interface FinalAmplificationRequest {
  readonly routeRevision: string;
  readonly body: string;
  readonly maxOutput: number;
}

/** Host-only correlation metadata. The gateway must keep it outside the model envelope. */
export interface AmplificationDispatchBinding {
  readonly runId: string;
  readonly publicationId: string;
  readonly imageDigest: string;
}

export interface AmplificationLimits {
  readonly routeRevision: string;
  /** null means the route contract explicitly has no such limit. */
  readonly input: number | null;
  readonly total: number | null;
  readonly output: number;
  /** Input-side allowance and extra reasoning not already included in output. */
  readonly inputGuard: number;
  readonly extraReasoning: number;
}

export interface AmplificationBudget {
  readonly inputUpperBound: number;
  readonly guardedInput: number;
  readonly reservedTokens: number;
}

type BlockReason = 'invalid-request' | 'unproved-limits' | 'route-mismatch' | 'output-over-limit' |
  'count-unavailable' | 'input-over-limit' | 'total-over-window' | 'token-overflow' | 'run-token-budget' | 'cancelled';

export type AmplificationDispatch<T> =
  | { readonly status: 'blocked'; readonly reason: BlockReason }
  | { readonly status: 'dispatched'; readonly value: T; readonly budget: AmplificationBudget };

/** Trusted host ledger; a reservation is charged until validated usage settles it. */
export interface AmplificationRunLedger {
  reserve(budget: Readonly<AmplificationBudget>, image: Readonly<FinalAmplificationRequest>): {
    readonly reservationId: string;
    settle(usedTokens: number): boolean;
  } | null;
}

export interface AmplificationAdapter<T> {
  readonly runLedger?: AmplificationRunLedger;
  /** Trusted, synchronous serializer for the runner's logical work JSON.
   * Turn it into the complete route body here, including instructions and
   * framing. Bind serializer changes into routeRevision. Never send here,
   * alter the requested maxOutput, or add content after counting. */
  readonly finalizeRequest?: (draft: Readonly<FinalAmplificationRequest>) => FinalAmplificationRequest | null;
  /** Current route/limits/tokenizer revision, or null if it cannot be established.
   * send must still use the given revision, never a fallback. */
  readonly currentRouteRevision: () => string | null;
  /** Returns a proven upper bound for the entire input, or rejects. */
  readonly countInput: (image: Readonly<FinalAmplificationRequest>, signal?: AbortSignal) => Promise<number>;
  /** Accounting metadata is out of band, not part of the counted body. */
  readonly send: (image: Readonly<FinalAmplificationRequest>, signal?: AbortSignal, reservationId?: string,
    binding?: AmplificationDispatchBinding) => Promise<T>;
}

const natural = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const positive = (value: number): boolean => natural(value) && value > 0;
const routeKey = (value: string): boolean => typeof value === 'string' && value.trim() !== '';
const knownCap = (value: number | null): boolean => value === null || positive(value);
const blocked = (reason: BlockReason) => ({ status: 'blocked', reason } as const);

export function hasProvedAmplificationLimits(limits: AmplificationLimits): boolean {
  const { routeRevision, input, total, output, inputGuard, extraReasoning } = limits;
  return routeKey(routeRevision) && knownCap(input) && knownCap(total) && (input !== null || total !== null) &&
    positive(output) && natural(inputGuard) && natural(extraReasoning);
}

type RouteMeter = Pick<AmplificationAdapter<unknown>, 'currentRouteRevision' | 'countInput'>;

/** Cheap synchronous admission checks shared by preflight and dispatch. */
function admissionGate(image: Readonly<FinalAmplificationRequest>, limits: AmplificationLimits,
  routeStillCurrent: () => boolean, signal: AbortSignal | undefined): BlockReason | null {
  if (signal?.aborted) return 'cancelled';
  if (!routeKey(image.routeRevision) || typeof image.body !== 'string' || image.body.length === 0 ||
      !positive(image.maxOutput)) return 'invalid-request';
  if (!hasProvedAmplificationLimits(limits)) return 'unproved-limits';
  if (image.routeRevision !== limits.routeRevision || !routeStillCurrent()) return 'route-mismatch';
  if (image.maxOutput > limits.output) return 'output-over-limit';
  return null;
}

export function finalizeAmplificationRequest(draft: Readonly<FinalAmplificationRequest>,
  adapter: Pick<AmplificationAdapter<unknown>, 'finalizeRequest'>): FinalAmplificationRequest | null {
  try {
    const final = adapter.finalizeRequest ? adapter.finalizeRequest(draft) : draft;
    if (!final) return null;
    const { body, routeRevision, maxOutput } = final;
    return typeof body === 'string' && body.length > 0 && routeRevision === draft.routeRevision && maxOutput === draft.maxOutput
      ? { body, routeRevision, maxOutput } : null;
  } catch { return null; }
}

// The ready callback starts in the same turn as the final revision check.
// A preflight never gets a send or reservation callback.
async function withAdmittedRequest<T>(request: FinalAmplificationRequest, limits: AmplificationLimits, meter: RouteMeter,
  signal: AbortSignal | undefined, ready: (image: Readonly<FinalAmplificationRequest>, budget: AmplificationBudget) => T | Promise<T>,
): Promise<T | ReturnType<typeof blocked>> {
  const image = Object.freeze({ routeRevision: request.routeRevision, body: request.body, maxOutput: request.maxOutput });
  const { routeRevision, input, total, inputGuard, extraReasoning } = limits;
  const { countInput, currentRouteRevision } = meter;
  const routeStillCurrent = (): boolean => {
    try { return currentRouteRevision() === routeRevision; } catch { return false; }
  };
  const gate = admissionGate(image, limits, routeStillCurrent, signal);
  if (gate !== null) return blocked(gate);

  let inputUpperBound: number;
  try {
    inputUpperBound = await countInput(image, signal);
  } catch {
    return blocked(signal?.aborted ? 'cancelled' : 'count-unavailable');
  }
  if (signal?.aborted) return blocked('cancelled');
  if (!positive(inputUpperBound)) return blocked('count-unavailable');
  const guardedInput = inputUpperBound + inputGuard;
  const reservedTokens = guardedInput + image.maxOutput + extraReasoning;
  if (!natural(guardedInput) || !natural(reservedTokens)) return blocked('token-overflow');
  if (input !== null && guardedInput > input) return blocked('input-over-limit');
  if (total !== null && reservedTokens > total) return blocked('total-over-window');

  if (!routeStillCurrent()) return blocked('route-mismatch');
  if (signal?.aborted) return blocked('cancelled');
  const budget = Object.freeze({ inputUpperBound, guardedInput, reservedTokens });
  return ready(image, budget);
}

export function checkAmplificationRequest(request: FinalAmplificationRequest, limits: AmplificationLimits, meter: RouteMeter,
  signal?: AbortSignal) {
  return withAdmittedRequest(request, limits, meter, signal, (_image, budget) => ({ status: 'admitted', budget } as const));
}

export function dispatchAmplification<T>(request: FinalAmplificationRequest, limits: AmplificationLimits,
  adapter: AmplificationAdapter<T>, signal?: AbortSignal,
  /** Trusted synchronous ledger hook. False must leave its balance unchanged. */
  reserve?: (budget: Readonly<AmplificationBudget>, image: Readonly<FinalAmplificationRequest>) => boolean,
): Promise<AmplificationDispatch<T>> {
  const { send } = adapter;
  return withAdmittedRequest(request, limits, adapter, signal, async (image, budget) => {
    if (reserve && !reserve(budget, image)) return blocked('run-token-budget');
    // Do not turn a send failure into a pre-send block: its outcome may be unknown.
    const value = await send(image, signal);
    return { status: 'dispatched', value, budget } as const;
  });
}
