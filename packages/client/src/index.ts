/** Layer 3a pure browser minimal Dock capsule (SessionProjection only, zero Node/RPC). */
export type BerryDockTier = 0 | 1 | 2 | 3;
export type BerryDockState = 'IDLE' | 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED';
export type BerryDockOutcome = 'completed' | 'cancelled' | 'aborted' | null;
export type BerryDockTone = 'running' | 'verifying' | 'paused' | 'scoping';
export type BerryDockActionId = 'pause' | 'resume' | 'abort' | 'status' | 'assess';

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

export interface BerryDockAction {
  readonly id: BerryDockActionId;
  readonly label: string;
  readonly command: string;
}

export interface BerryDockViewModel {
  readonly visible: true;
  readonly tone: BerryDockTone;
  readonly badge: string;
  readonly text: string;
  readonly actions: readonly BerryDockAction[];
}

export interface BerryDockSlotDescriptor {
  readonly kind: 'berrycode-dock';
  readonly slot: 'conversation.input.dock';
  readonly runId: string;
  readonly singleLine: true;
  readonly viewModel: BerryDockViewModel;
  readonly onAction: (actionId: BerryDockActionId) => void;
}

export interface BerryDockSlotProps {
  readonly sessionId?: string | undefined;
  readonly projection?: unknown;
  readonly projections?: Readonly<Record<string, unknown>> | undefined;
  readonly session?:
    | {
        readonly id?: string | undefined;
        readonly sessionId?: string | undefined;
        readonly projections?: Readonly<Record<string, unknown>> | undefined;
      }
    | undefined;
  readonly useProjection?: ((key: string) => unknown) | undefined;
  readonly inputActions?:
    | {
        readonly setDraft?: ((text: string) => void) | undefined;
        readonly submit?: (() => void) | undefined;
      }
    | undefined;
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
  readonly registerSlot?:
    | ((slot: 'conversation.input.dock', reg: BerryDockSlotRegistration) => (() => void) | void)
    | undefined;
}

interface SlotRegistryHost {
  readonly inject?: ((slot: string, fn: () => unknown) => unknown) | undefined;
  readonly register?:
    | ((
        opts: { readonly name: string; readonly id: string; readonly order?: number },
        comp: (props?: BerryDockSlotProps) => unknown,
      ) => unknown)
    | undefined;
}

export interface ClientPluginContext {
  readonly slots?: SlotRegistryHost | undefined;
  readonly connection?:
    | {
        readonly getSessionProjection?: ((sessionId: string | undefined, key: string) => unknown) | undefined;
        readonly sendCommand?: ((sessionId: string | undefined, command: string) => void) | undefined;
      }
    | undefined;
  readonly conversation?:
    | {
        readonly registerInputDock?: ((reg: BerryDockSlotRegistration) => (() => void) | void) | undefined;
        readonly getProjection?: ((key: string, sessionId?: string) => unknown) | undefined;
        readonly submitCommand?: ((command: string) => void) | undefined;
        readonly sendInput?: ((text: string) => void) | undefined;
      }
    | undefined;
  readonly ui?: SlotHost | undefined;
  readonly layout?: SlotHost | undefined;
  readonly get?: (<T = unknown>(serviceName: string) => T | undefined) | undefined;
}

export const DOCK_SLOT_NAME = 'conversation.input.dock' as const;
export const PROJECTION_KEY = 'dsh-berrycode' as const;
export const name = 'dsh-berrycode-client';
export const inject = ['slots'] as const;

const STATE_TONES: Readonly<Record<Exclude<BerryDockState, 'IDLE'>, BerryDockTone>> = {
  SCOPING: 'scoping',
  EXECUTING: 'running',
  VERIFYING: 'verifying',
  PAUSED: 'paused',
};

const safeInt = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;

const oneLine = (v: unknown, fb = ''): string => {
  if (typeof v !== 'string') return fb;
  const cleaned = v
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fb;
};

export function shouldRenderBerryDock(projection: BerryDockProjection | null | undefined): boolean {
  return (
    projection != null &&
    (projection.tier === 2 || projection.tier === 3) &&
    typeof projection.state === 'string' &&
    Object.hasOwn(STATE_TONES, projection.state)
  );
}

export function formatDockStatusText(projection: BerryDockProjection): string {
  const state = oneLine(projection.state, 'IDLE');
  const stale = safeInt(projection.staleOracles);
  const parts = [
    `T${safeInt(projection.tier)}`,
    state,
    `r${safeInt(projection.objectiveRevision)}/e${safeInt(projection.workspaceTreeEpoch)}`,
    `req ${safeInt(projection.provenReqs)}/${safeInt(projection.totalReqs)}`,
    `unit ${oneLine(projection.activeUnitId, '-')}`,
  ];
  if (stale > 0) parts.push(`stale ${stale}`);
  if (state === 'PAUSED') parts.push(`paused: ${oneLine(projection.pauseReason, 'manual')}`);
  if (projection.assessDue === true) parts.push('assess due');
  return parts.join(' · ');
}

export function buildDockViewModel(projection: BerryDockProjection | null | undefined): BerryDockViewModel | null {
  if (!projection || !shouldRenderBerryDock(projection) || projection.state === 'IDLE') return null;
  const pausedAction: BerryDockAction =
    projection.pauseReason === 'CONTROL_PLANE_TAMPERED'
      ? { id: 'abort', label: 'Abort', command: '/berry abort' }
      : { id: 'resume', label: 'Resume', command: '/berry resume' };
  const actions: BerryDockAction[] = [
    projection.state === 'PAUSED'
      ? pausedAction
      : { id: 'pause', label: 'Pause', command: '/berry pause' },
  ];
  if (projection.assessDue === true && projection.state !== 'PAUSED') {
    actions.push({ id: 'assess', label: 'Assess', command: '/berry assess' });
  }
  actions.push({ id: 'status', label: 'Status', command: '/berry status' });
  return {
    visible: true,
    tone: STATE_TONES[projection.state],
    badge: `Berry T${projection.tier}`,
    text: formatDockStatusText(projection),
    actions,
  };
}

function asProjection(value: unknown): BerryDockProjection | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<BerryDockProjection>;
  const okTier = v.tier === 0 || v.tier === 1 || v.tier === 2 || v.tier === 3;
  const okState = typeof v.state === 'string' && (v.state === 'IDLE' || Object.hasOwn(STATE_TONES, v.state));
  return oneLine(v.runId) && okTier && okState ? (v as BerryDockProjection) : null;
}

type ReactLike = {
  readonly createElement: (type: string, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};

declare const require: ((id: string) => unknown) | undefined;

function getReact(): ReactLike | null {
  try {
    const r = (typeof require === 'function' ? require('react') : null) as ReactLike | null;
    if (r?.createElement) return r;
  } catch {
    /* pure JS host without react */
  }
  const g = (globalThis as { readonly React?: ReactLike }).React;
  return g?.createElement ? g : null;
}

const getSvc = <T>(ctx: ClientPluginContext, key: string): T | undefined =>
  typeof ctx.get === 'function' ? ctx.get<T>(key) : ((ctx as Record<string, unknown>)[key] as T | undefined);

function resolveProjection(
  ctx: ClientPluginContext,
  props?: BerryDockSlotProps,
  hookValue?: unknown,
): BerryDockProjection | null {
  const sid = props?.sessionId ?? props?.session?.sessionId ?? props?.session?.id;
  const conv = getSvc<NonNullable<ClientPluginContext['conversation']>>(ctx, 'conversation');
  const conn = getSvc<NonNullable<ClientPluginContext['connection']>>(ctx, 'connection');
  return asProjection(
    hookValue ??
      props?.projection ??
      props?.projections?.[PROJECTION_KEY] ??
      props?.session?.projections?.[PROJECTION_KEY] ??
      conv?.getProjection?.(PROJECTION_KEY, sid) ??
      conn?.getSessionProjection?.(sid, PROJECTION_KEY),
  );
}

function dispatchCommand(ctx: ClientPluginContext, props: BerryDockSlotProps | undefined, command: string): void {
  if (props?.inputActions?.setDraft) {
    props.inputActions.setDraft(command);
    props.inputActions.submit?.();
    return;
  }
  const conv = getSvc<NonNullable<ClientPluginContext['conversation']>>(ctx, 'conversation');
  const sink =
    props?.dispatchCommand ?? props?.sendCommand ?? props?.submitInput ?? conv?.submitCommand ?? conv?.sendInput;
  if (sink) {
    sink(command);
  } else {
    const sid = props?.sessionId ?? props?.session?.sessionId ?? props?.session?.id;
    getSvc<NonNullable<ClientPluginContext['connection']>>(ctx, 'connection')?.sendCommand?.(sid, command);
  }
}

export function BerryDock(props?: BerryDockSlotProps): unknown {
  const hookValue = typeof props?.useProjection === 'function' ? props.useProjection(PROJECTION_KEY) : undefined;
  const projection = asProjection(
    hookValue ??
      props?.projection ??
      props?.projections?.[PROJECTION_KEY] ??
      props?.session?.projections?.[PROJECTION_KEY],
  );
  const viewModel = buildDockViewModel(projection);
  const react = getReact();
  if (!projection || !viewModel || !react) return null;
  const runCmd = (cmd: string): void => {
    if (props?.inputActions?.setDraft) {
      props.inputActions.setDraft(cmd);
      props.inputActions.submit?.();
    } else {
      (props?.dispatchCommand ?? props?.sendCommand ?? props?.submitInput)?.(cmd);
    }
  };
  return react.createElement(
    'div',
    {
      'data-berrycode-dock': 'true',
      'data-run-id': oneLine(projection.runId),
      'data-tone': viewModel.tone,
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        fontSize: '12px',
        padding: '4px 10px',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
    },
    react.createElement('span', { style: { fontWeight: 600 } }, viewModel.badge),
    react.createElement('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, viewModel.text),
    ...viewModel.actions.map((a) =>
      react.createElement(
        'button',
        {
          key: a.id,
          type: 'button',
          onClick: () => runCmd(a.command),
          style: { fontSize: '11px', padding: '1px 6px', cursor: 'pointer' },
        },
        a.label,
      ),
    ),
  );
}

export function apply(ctx: ClientPluginContext): void {
  const slots = ctx.get?.<SlotRegistryHost>('slots') ?? ctx.slots;
  if (slots?.register) {
    const mount = () => {
      const hasCtxServices = Boolean(getSvc(ctx, 'conversation') || getSvc(ctx, 'connection'));
      const component = hasCtxServices
        ? (props?: BerryDockSlotProps) =>
            BerryDock({
              ...props,
              useProjection: props?.useProjection ?? (() => resolveProjection(ctx, props)),
              dispatchCommand: props?.dispatchCommand ?? ((cmd) => dispatchCommand(ctx, props, cmd)),
            })
        : BerryDock;
      return slots.register!({ name: DOCK_SLOT_NAME, id: 'dsh-berrycode-dock', order: 20 }, component);
    };
    if (typeof slots.inject === 'function') slots.inject(DOCK_SLOT_NAME, mount);
    else mount();
    return;
  }
  const reg: BerryDockSlotRegistration = {
    id: 'dsh-berrycode-dock',
    slot: DOCK_SLOT_NAME,
    render: (props) => {
      const projection = resolveProjection(ctx, props);
      const viewModel = buildDockViewModel(projection);
      if (!projection || !viewModel) return null;
      return {
        kind: 'berrycode-dock',
        slot: DOCK_SLOT_NAME,
        runId: oneLine(projection.runId),
        singleLine: true,
        viewModel,
        onAction: (actionId) => {
          const a = viewModel.actions.find((x) => x.id === actionId);
          if (a) dispatchCommand(ctx, props, a.command);
        },
      };
    },
  };
  const conv = getSvc<NonNullable<ClientPluginContext['conversation']>>(ctx, 'conversation');
  if (conv?.registerInputDock) {
    conv.registerInputDock(reg);
    return;
  }
  (getSvc<SlotHost>(ctx, 'ui') ?? getSvc<SlotHost>(ctx, 'layout'))?.registerSlot?.(DOCK_SLOT_NAME, reg);
}
