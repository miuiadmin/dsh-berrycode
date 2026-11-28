/** Layer 3a pure browser minimal Dock capsule (SessionProjection only, zero Node/RPC). */

export type BerryDockTier = 0 | 1 | 2 | 3;
export type BerryDockState = 'IDLE' | 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED';
export type BerryDockOutcome = 'completed' | 'cancelled' | 'aborted' | null;
export type BerryDockTone = 'running' | 'verifying' | 'paused' | 'scoping';
export type BerryDockActionId = 'pause' | 'resume' | 'status' | 'assess';

export interface BerryDockProjection {
  readonly runId: string; readonly tier: BerryDockTier; readonly state: BerryDockState;
  readonly outcome?: BerryDockOutcome | undefined; readonly objectiveRevision: number; readonly workspaceTreeEpoch: number;
  readonly activeUnitId?: string | null | undefined; readonly provenReqs: number; readonly totalReqs: number;
  readonly staleOracles: number; readonly pauseReason?: string | null | undefined; readonly assessDue?: boolean | undefined;
}

export interface BerryDockAction { readonly id: BerryDockActionId; readonly label: string; readonly command: string; }
export interface BerryDockViewModel {
  readonly visible: true; readonly tone: BerryDockTone; readonly badge: string;
  readonly text: string; readonly actions: readonly BerryDockAction[];
}
export interface BerryDockSlotDescriptor {
  readonly kind: 'berrycode-dock'; readonly slot: 'conversation.input.dock';
  readonly runId: string; readonly singleLine: true;
  readonly viewModel: BerryDockViewModel; readonly onAction: (actionId: BerryDockActionId) => void;
}

export interface BerryDockSlotProps {
  readonly sessionId?: string | undefined; readonly projection?: unknown;
  readonly projections?: Readonly<Record<string, unknown>> | undefined;
  readonly session?: { readonly id?: string | undefined; readonly projections?: Readonly<Record<string, unknown>> | undefined } | undefined;
  readonly dispatchCommand?: ((command: string) => void) | undefined;
  readonly sendCommand?: ((command: string) => void) | undefined;
  readonly submitInput?: ((text: string) => void) | undefined;
}

export interface BerryDockSlotRegistration {
  readonly id: 'dsh-berrycode-dock'; readonly slot: 'conversation.input.dock';
  readonly render: (props?: BerryDockSlotProps) => BerryDockSlotDescriptor | null;
}

interface SlotHost { readonly registerSlot?: ((slot: 'conversation.input.dock', reg: BerryDockSlotRegistration) => (() => void) | void) | undefined; }

export interface ClientPluginContext {
  readonly connection?: {
    readonly getSessionProjection?: ((sessionId: string | undefined, key: string) => unknown) | undefined;
    readonly sendCommand?: ((sessionId: string | undefined, command: string) => void) | undefined;
  } | undefined;
  readonly conversation?: {
    readonly registerInputDock?: ((reg: BerryDockSlotRegistration) => (() => void) | void) | undefined;
    readonly getProjection?: ((key: string, sessionId?: string) => unknown) | undefined;
    readonly submitCommand?: ((command: string) => void) | undefined;
    readonly sendInput?: ((text: string) => void) | undefined;
  } | undefined;
  readonly ui?: SlotHost | undefined;
  readonly layout?: SlotHost | undefined;
  readonly get?: (<T = unknown>(serviceName: string) => T | undefined) | undefined;
}

export const DOCK_SLOT_NAME = 'conversation.input.dock' as const;
export const PROJECTION_KEY = 'dsh-berrycode' as const;
export const name = 'dsh-berrycode-client';
export const inject = ['@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-client-ui-layout'] as const;

const STATE_TONES: Readonly<Record<Exclude<BerryDockState, 'IDLE'>, BerryDockTone>> = { SCOPING: 'scoping', EXECUTING: 'running', VERIFYING: 'verifying', PAUSED: 'paused' };
const safeInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);
const oneLine = (v: unknown, fb = ''): string => typeof v === 'string'
  ? v.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/<[^>]*>/g, '').replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069<>]/g, '').replace(/\s+/g, ' ').trim() || fb
  : fb;

export function shouldRenderBerryDock(projection: BerryDockProjection | null | undefined): boolean {
  return projection != null && (projection.tier === 2 || projection.tier === 3) && typeof projection.state === 'string' && Object.hasOwn(STATE_TONES, projection.state);
}

export function formatDockStatusText(projection: BerryDockProjection): string {
  const state = oneLine(projection.state, 'IDLE'), stale = safeInt(projection.staleOracles);
  const parts = [
    `T${safeInt(projection.tier)}`, state, `r${safeInt(projection.objectiveRevision)}/e${safeInt(projection.workspaceTreeEpoch)}`,
    `req ${safeInt(projection.provenReqs)}/${safeInt(projection.totalReqs)}`, `unit ${oneLine(projection.activeUnitId, '-')}`,
  ];
  if (stale > 0) parts.push(`stale ${stale}`);
  if (state === 'PAUSED') parts.push(`paused: ${oneLine(projection.pauseReason, 'manual')}`);
  if (projection.assessDue === true) parts.push('assess due');
  return parts.join(' · ');
}

export function buildDockViewModel(projection: BerryDockProjection | null | undefined): BerryDockViewModel | null {
  if (!projection || !shouldRenderBerryDock(projection) || projection.state === 'IDLE') return null;
  const actions: BerryDockAction[] = [
    projection.state === 'PAUSED'
      ? { id: 'resume', label: 'Resume', command: '/berry resume' }
      : { id: 'pause', label: 'Pause', command: '/berry pause' },
  ];
  if (projection.assessDue === true && projection.state !== 'PAUSED') actions.push({ id: 'assess', label: 'Assess', command: '/berry assess' });
  actions.push({ id: 'status', label: 'Status', command: '/berry status' });
  return {
    visible: true, tone: STATE_TONES[projection.state], badge: `Berry T${projection.tier}`,
    text: formatDockStatusText(projection), actions,
  };
}

function asProjection(value: unknown): BerryDockProjection | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<BerryDockProjection>;
  const okTier = v.tier === 0 || v.tier === 1 || v.tier === 2 || v.tier === 3;
  const okState = typeof v.state === 'string' && (v.state === 'IDLE' || Object.hasOwn(STATE_TONES, v.state));
  return oneLine(v.runId) && okTier && okState ? (v as BerryDockProjection) : null;
}

const svc = <K extends 'conversation' | 'connection'>(ctx: ClientPluginContext, key: K) =>
  ctx[key] ?? ctx.get?.<NonNullable<ClientPluginContext[K]>>(key);

function resolveProjection(ctx: ClientPluginContext, props?: BerryDockSlotProps): BerryDockProjection | null {
  const sid = props?.sessionId ?? props?.session?.id;
  return asProjection(
    props?.projection ?? props?.projections?.[PROJECTION_KEY] ?? props?.session?.projections?.[PROJECTION_KEY] ??
      svc(ctx, 'conversation')?.getProjection?.(PROJECTION_KEY, sid) ?? svc(ctx, 'connection')?.getSessionProjection?.(sid, PROJECTION_KEY),
  );
}

function dispatchCommand(ctx: ClientPluginContext, props: BerryDockSlotProps | undefined, command: string): void {
  const conv = svc(ctx, 'conversation'), sink = props?.dispatchCommand ?? props?.sendCommand ?? props?.submitInput ?? conv?.submitCommand ?? conv?.sendInput;
  if (sink) sink(command);
  else svc(ctx, 'connection')?.sendCommand?.(props?.sessionId ?? props?.session?.id, command);
}

export function apply(ctx: ClientPluginContext): void {
  const reg: BerryDockSlotRegistration = {
    id: 'dsh-berrycode-dock',
    slot: DOCK_SLOT_NAME,
    render: (props) => {
      const projection = resolveProjection(ctx, props);
      const viewModel = buildDockViewModel(projection);
      if (!projection || !viewModel) return null;
      return {
        kind: 'berrycode-dock', slot: DOCK_SLOT_NAME, runId: oneLine(projection.runId), singleLine: true, viewModel,
        onAction: (actionId) => {
          const action = viewModel.actions.find((a) => a.id === actionId);
          if (action) dispatchCommand(ctx, props, action.command);
        },
      };
    },
  };
  const conv = ctx.conversation ?? ctx.get?.<NonNullable<ClientPluginContext['conversation']>>('conversation');
  if (conv?.registerInputDock) { conv.registerInputDock(reg); return; }
  const host = ctx.ui ?? ctx.layout ?? ctx.get?.<SlotHost>('ui') ?? ctx.get?.<SlotHost>('layout');
  host?.registerSlot?.(DOCK_SLOT_NAME, reg);
}
