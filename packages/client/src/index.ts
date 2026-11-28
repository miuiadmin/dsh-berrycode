/** Layer 3a pure browser minimal Dock capsule (SessionProjection only, zero Node/RPC). */

export type BerryDockTier = 0 | 1 | 2 | 3;
export type BerryDockState = 'IDLE' | 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED';
export type BerryDockOutcome = 'completed' | 'cancelled' | 'aborted' | null;
export type BerryDockTone = 'running' | 'verifying' | 'paused' | 'scoping';
export type BerryDockActionId = 'pause' | 'resume' | 'status' | 'assess';

export interface BerryDockProjection {
  readonly runId: string;
  readonly tier: BerryDockTier;
  readonly state: BerryDockState;
  readonly outcome?: BerryDockOutcome | undefined;
  readonly objectiveRevision: number;
  readonly workspaceTreeEpoch: number;
  readonly activeUnitId?: string | null | undefined;
  readonly provenReqs: number;
  readonly totalReqs: number;
  readonly staleOracles: number;
  readonly pauseReason?: string | null | undefined;
  readonly assessDue?: boolean | undefined;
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
  readonly sessionId?: string | undefined;
  readonly projection?: unknown;
  readonly projections?: Readonly<Record<string, unknown>> | undefined;
  readonly session?: { readonly id?: string | undefined; readonly projections?: Readonly<Record<string, unknown>> | undefined } | undefined;
  readonly dispatchCommand?: ((command: string) => void) | undefined;
  readonly sendCommand?: ((command: string) => void) | undefined;
  readonly submitInput?: ((text: string) => void) | undefined;
}

export interface BerryDockSlotRegistration {
  readonly id: 'dsh-berrycode-dock';
  readonly slot: 'conversation.input.dock';
  readonly render: (props?: BerryDockSlotProps) => BerryDockSlotDescriptor | null;
}

interface SlotHost {
  readonly registerSlot?: ((slot: 'conversation.input.dock', reg: BerryDockSlotRegistration) => (() => void) | void) | undefined;
}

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
export const inject = [
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-layout',
] as const;

const STATE_TONES: Readonly<Record<Exclude<BerryDockState, 'IDLE'>, BerryDockTone>> = {
  SCOPING: 'scoping', EXECUTING: 'running', VERIFYING: 'verifying', PAUSED: 'paused',
};

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();

export function shouldRenderBerryDock(projection: BerryDockProjection | null | undefined): boolean {
  return projection != null && projection.tier > 1 && projection.state !== 'IDLE';
}

export function formatDockStatusText(projection: BerryDockProjection): string {
  const unit = projection.activeUnitId ? oneLine(projection.activeUnitId) : '-';
  const parts = [
    `T${projection.tier}`, projection.state, `r${projection.objectiveRevision}/e${projection.workspaceTreeEpoch}`,
    `req ${projection.provenReqs}/${projection.totalReqs}`, `unit ${unit}`,
  ];
  if (projection.staleOracles > 0) parts.push(`stale ${projection.staleOracles}`);
  if (projection.state === 'PAUSED') parts.push(`paused: ${projection.pauseReason ? oneLine(projection.pauseReason) : 'manual'}`);
  if (projection.assessDue) parts.push('assess due');
  return parts.join(' · ');
}

export function buildDockViewModel(projection: BerryDockProjection | null | undefined): BerryDockViewModel | null {
  if (!projection || !shouldRenderBerryDock(projection) || projection.state === 'IDLE') return null;
  const actions: BerryDockAction[] = [
    projection.state === 'PAUSED'
      ? { id: 'resume', label: 'Resume', command: '/berry resume' }
      : { id: 'pause', label: 'Pause', command: '/berry pause' },
  ];
  if (projection.assessDue && projection.state !== 'PAUSED') actions.push({ id: 'assess', label: 'Assess', command: '/berry assess' });
  actions.push({ id: 'status', label: 'Status', command: '/berry status' });
  return {
    visible: true, tone: STATE_TONES[projection.state], badge: `Berry T${projection.tier}`,
    text: formatDockStatusText(projection), actions,
  };
}

function asProjection(value: unknown): BerryDockProjection | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<BerryDockProjection>;
  return typeof v.runId === 'string' && typeof v.tier === 'number' && typeof v.state === 'string' ? (v as BerryDockProjection) : null;
}

function resolveProjection(ctx: ClientPluginContext, props?: BerryDockSlotProps): BerryDockProjection | null {
  const sid = props?.sessionId ?? props?.session?.id;
  const conv = ctx.conversation ?? ctx.get?.<NonNullable<ClientPluginContext['conversation']>>('conversation');
  const conn = ctx.connection ?? ctx.get?.<NonNullable<ClientPluginContext['connection']>>('connection');
  return asProjection(
    props?.projection ?? props?.projections?.[PROJECTION_KEY] ?? props?.session?.projections?.[PROJECTION_KEY] ??
      conv?.getProjection?.(PROJECTION_KEY, sid) ?? conn?.getSessionProjection?.(sid, PROJECTION_KEY),
  );
}

function dispatchCommand(ctx: ClientPluginContext, props: BerryDockSlotProps | undefined, command: string): void {
  const sid = props?.sessionId ?? props?.session?.id;
  const conv = ctx.conversation ?? ctx.get?.<NonNullable<ClientPluginContext['conversation']>>('conversation');
  const conn = ctx.connection ?? ctx.get?.<NonNullable<ClientPluginContext['connection']>>('connection');
  const sink = props?.dispatchCommand ?? props?.sendCommand ?? props?.submitInput ?? conv?.submitCommand ?? conv?.sendInput;
  if (sink) sink(command);
  else conn?.sendCommand?.(sid, command);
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
        kind: 'berrycode-dock', slot: DOCK_SLOT_NAME, runId: projection.runId, singleLine: true, viewModel,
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
