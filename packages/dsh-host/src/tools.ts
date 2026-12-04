/**
 * 三大单向锁存宿主工具（berry_plan / berry_step / berry_recall）（Layer 2）。
 * 契约依据：.agents/plans/dsh-host/design.md §2、docs/ARCHITECTURE.md §4–§5 & §7.1。
 */
import { ControlPlaneTamperedError } from '@berrycode/engines';
import { startBerryRun } from './commands.js';
import {
  dshAgentSessionId,
  unwrapDshAgent,
  type DshContext,
  type DshToolDefinition,
  type DshToolExecution,
  type DshToolResult,
  type DshToolRunContext,
} from './dsh-types.js';
import {
  buildHostGitDiff,
  clearRunMem,
  errRes,
  handlePlan,
  inspectLocFile,
  logEv,
  okRes,
  resolveRun,
  type HostMem,
  type RunContext,
  type ToolHostHooks,
} from './plan-handlers.js';
import { asStr, type BerrycodeRuntimeState, type BerrycodeServiceImpl } from './service.js';
import { handleStep } from './step-handlers.js';
import { executeRecallAction } from './v2-tool-gates.js';

export { buildHostGitDiff, type ToolHostHooks };

function handleRecall(
  args: Record<string, unknown>,
  rc: RunContext,
  state: BerrycodeRuntimeState,
): DshToolResult {
  return executeRecallAction(args, rc, state, { okRes, errRes, inspectLocFile, logEv });
}

const STR = { type: 'string' } as const;
const NUM = { type: 'number' } as const;
const BOOL = { type: 'boolean' } as const;
const STR_ARR = { type: 'array', items: STR } as const;

const REQ_ARR = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      reqId: STR,
      kind: { type: 'string', enum: ['REQ', 'EDGE', 'NG', 'AMD', 'CLAR'] },
      statement: STR,
      revisionIntroduced: NUM,
      forbiddenGlobs: STR_ARR,
    },
    required: ['reqId', 'statement'],
    additionalProperties: true,
  },
} as const;

const UNIT_ARR = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      unitId: STR,
      parentId: STR,
      kind: { type: 'string', enum: ['slice', 'task'] },
      seq: NUM,
      wave: NUM,
      isSketch: BOOL,
      title: STR,
      scopeSummary: STR,
      reqIds: STR_ARR,
      dependsOn: STR_ARR,
      allowedWriteGlobs: STR_ARR,
    },
    required: ['unitId'],
    additionalProperties: true,
  },
} as const;

const ORACLE_ARR = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      oracleId: STR,
      reqIds: STR_ARR,
      kind: {
        type: 'string',
        enum: ['unit', 'integration', 'static', 'nongoal_guard', 'cross_exam'],
      },
      argv: STR_ARR,
      cwd: STR,
      lockedTestPaths: STR_ARR,
      timeoutTier: { type: 'string', enum: ['fast_30s', 'integration_300s', 'heavy_600s'] },
    },
    required: ['oracleId'],
    additionalProperties: true,
  },
} as const;

const BOOTSTRAP_ARG = { objective: STR, tier: NUM, budgetUsd: NUM, hours: NUM } as const;

const CLARIFICATION_QUESTIONS = {
  type: 'array',
  items: {
    type: 'object',
    required: ['id', 'header', 'question', 'options', 'recommendedOptionId'],
    properties: {
      id: STR,
      header: STR,
      question: STR,
      recommendedOptionId: STR,
      options: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'label', 'description'],
          properties: { id: STR, label: STR, description: STR },
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  },
} as const;

const planParams = (withStart: boolean) => ({
  type: 'object',
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: withStart
        ? ['start', 'preflight', 'record_clarification', 'lock_plan', 'refine_sketch', 'amend']
        : ['preflight', 'record_clarification', 'lock_plan', 'refine_sketch', 'amend'],
    },
    ...(withStart ? BOOTSTRAP_ARG : {}),
    sliceId: STR,
    reqs: REQ_ARR,
    units: UNIT_ARR,
    oracles: ORACLE_ARR,
    evidence: STR_ARR,
    blockingQuestions: CLARIFICATION_QUESTIONS,
    tasks: UNIT_ARR,
    reqIds: STR_ARR,
    newObjective: STR,
    supersededReqIds: STR_ARR,
    addedReqs: REQ_ARR,
    impactedUnitIds: STR_ARR,
  },
  additionalProperties: true,
});

const STEP_PARAMS = {
  type: 'object',
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['claim_unit', 'submit_unit', 'assess', 'record_ruling', 'close', 'cancel', 'pause'],
    },
    unitId: STR,
    summary: STR,
    checkpoint: STR,
    scopePath: STR,
    title: STR,
    finalSummary: STR,
    changedPaths: STR_ARR,
    commitSha: STR,
    reason: STR,
  },
  additionalProperties: false,
};

const RECALL_PARAMS = {
  type: 'object',
  required: ['action'],
  properties: {
    action: { type: 'string', enum: ['search', 'record_debt', 'retire_debt'] },
    query: STR,
    scopePath: STR,
    maxBytes: NUM,
    noteId: STR,
    title: STR,
    summary: STR,
    ceiling: STR,
    dueAt: NUM,
    maxFileLoc: NUM,
    upgradePlan: STR,
  },
  additionalProperties: true,
};

const BERRY_TOOL_OUTPUT = {
  schema: {
    type: 'object',
    properties: { isError: { type: 'boolean' }, content: { type: 'string' } },
    required: ['content'],
    additionalProperties: true,
  },
  render: (_args: Record<string, unknown>, value: unknown) => [
    {
      type: 'text' as const,
      text:
        value &&
        typeof value === 'object' &&
        typeof (value as { content?: unknown }).content === 'string'
          ? (value as { content: string }).content
          : JSON.stringify(value),
    },
  ],
};

function parsePositiveLimit(v: unknown): number | null | 'bad' {
  if (v === undefined) return null;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 'bad';
}

function executeBootstrapPlanStart(
  a: Record<string, unknown>,
  e: DshToolRunContext,
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const obj = asStr(a.objective) || asStr(a.newObjective);
  if (!obj) {
    return Promise.resolve(errRes('GUARD_BLOCKED', 'berry_plan(action=start) requires objective'));
  }
  const budgetUsd = parsePositiveLimit(a.budgetUsd);
  const hours = parsePositiveLimit(a.hours);
  if (budgetUsd === 'bad' || hours === 'bad') {
    return Promise.resolve(
      errRes('GUARD_BLOCKED', 'berry_plan(action=start) budgetUsd and hours must be positive numbers'),
    );
  }
  const raw = e.sessionId ?? dshAgentSessionId(e.agent) ?? e.agent?.id ?? '';
  if (raw && state.sessionToRun.get(state.resolveRootSession(raw))) {
    return Promise.resolve(
      errRes('INVALID_TRANSITION', 'Session already bound to an active BerryCode run'),
    );
  }
  const tier = a.tier === 3 || a.tier === '3' ? 3 : 2;
  const cmdCtx = {
    sessionId: raw || 'default',
    workspaceRoot: e.agent?.workspaceRoot ?? e.agent?.cwd ?? e.cwd ?? process.cwd(),
    ...(e.agent ? { agent: e.agent } : {}),
  };
  const cmdDeps = { state, service, ...(hooks?.commandDeps ? hooks.commandDeps() : {}) };
  return startBerryRun({ kind: 'start', tier, objective: obj, budgetUsd, hours }, cmdCtx, cmdDeps).then(
    (r) =>
      r.ok
        ? okRes({ action: 'start', runId: /run-[0-9a-f]{8}/.exec(r.text)?.[0] ?? null, message: r.text })
        : errRes(r.code ?? 'GUARD_BLOCKED', r.text),
    (err: unknown) => {
      const code = (err as { code?: unknown } | null)?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === 'RUN_LOCKED_BY_OTHER_SESSION') return errRes('RUN_LOCKED_BY_OTHER_SESSION', msg);
      return errRes('CONTROL_PLANE_TAMPERED', msg);
    },
  );
}

const HOST_MEM_SYMBOL = Symbol.for('dsh-berrycode.hostMem');

type StateWithHostMem = BerrycodeRuntimeState & {
  [HOST_MEM_SYMBOL]?: HostMem;
};

function getRetainedHostMem(state: BerrycodeRuntimeState): HostMem {
  const rec = state as StateWithHostMem;
  let mem = rec[HOST_MEM_SYMBOL];
  if (!mem) {
    mem = {
      oracleMeta: new Map(),
      sketchReqIds: new Map(),
      attestations: new Map(),
      ladder: new Map(),
      failSigs: new Map(),
    };
    rec[HOST_MEM_SYMBOL] = mem;
    state.onRunCleared((runId) => clearRunMem(mem!, runId));
  }
  return mem;
}

function buildBerryTools(
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  hooks?: ToolHostHooks,
): { readonly defs: readonly DshToolDefinition[]; readonly dispose: () => void } {
  const mem = getRetainedHostMem(state);

  const wrap =
    (
      fn: (
        a: Record<string, unknown>,
        e: DshToolExecution,
        rc: RunContext,
      ) => Promise<DshToolResult> | DshToolResult,
    ) =>
    async (args: Record<string, unknown>, exec: DshToolExecution): Promise<DshToolResult> => {
      try {
        const r = resolveRun(exec, state);
        return r.ok ? await fn(args, exec, r.rc) : r.res;
      } catch (err) {
        const isTamper =
          err instanceof ControlPlaneTamperedError ||
          (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED';
        const msg = err instanceof Error ? err.message : String(err);
        return isTamper ? errRes('CONTROL_PLANE_TAMPERED', msg) : errRes('GUARD_BLOCKED', msg);
      }
    };

  const isBootstrapEnabled = (): boolean => hooks?.bootstrapPlanTool?.() === true;

  const visibleFor =
    (toolName: string) =>
    (raw?: unknown): boolean | Promise<boolean> => {
      const a = unwrapDshAgent(raw);
      const sid = dshAgentSessionId(a) ?? a?.id ?? '';
      const check = (): boolean => {
        if (state.ablated) return false;
        if (state.getLatchedTools(sid).includes(toolName)) return true;
        const b = state.sessionToRun.get(state.resolveRootSession(sid));
        return isBootstrapEnabled() && toolName === 'berry_plan' && sid !== '' && (!b || b.tier < 2);
      };
      const pending = sid ? hooks?.awaitPendingBoot?.(sid) : undefined;
      return pending ? pending.then(check, check) : check();
    };

  const planExecute = (
    a: Record<string, unknown>,
    e: DshToolRunContext,
  ): Promise<DshToolResult> | DshToolResult => {
    if (asStr(a.action) !== 'start') {
      return wrap((x, y, rc) => handlePlan(x, y, rc, state, mem, hooks))(a, e);
    }
    if (!isBootstrapEnabled()) {
      return errRes(
        'GUARD_BLOCKED',
        'berry_plan(action=start) is only available in hosts without a slash-command channel; use /berry <objective> here',
      );
    }
    return executeBootstrapPlanStart(a, e, service, state, hooks);
  };

  // V2-R03: `hasWebApp` is resolved asynchronously, so description/schema are evaluated at read time.
  const planDesc = (withStart: boolean): string =>
    (withStart ? 'Use start when no run is active (T2; tier=3 UltraCode). ' : '') +
    'Preflight before lock_plan: T2 passes evidence and blockingQuestions (empty for clear goals); T3 runs host discovery. ' +
    'Use record_clarification with no items after verified replies to issue follow-ups or finalize. ' +
    'Create lockedTestPaths before lock_plan. Other actions: refine_sketch, amend. Do not commit during a run.';

  const defs: readonly DshToolDefinition[] = [
    {
      name: 'berry_plan',
      get description() {
        return planDesc(isBootstrapEnabled());
      },
      get parameters() {
        return planParams(isBootstrapEnabled());
      },
      output: BERRY_TOOL_OUTPUT,
      when: visibleFor('berry_plan'),
      execute: planExecute,
    },
    {
      name: 'berry_step',
      description:
        'BerryCode execution & verification tool (claim_unit, submit_unit, assess, record_ruling, close, cancel, pause). ' +
        'Claim one unit, edit allowedWriteGlobs, verify via submit_unit, include final summary text when calling close, or use cancel|pause from SCOPING.',
      parameters: STEP_PARAMS,
      output: BERRY_TOOL_OUTPUT,
      when: visibleFor('berry_step'),
      execute: wrap((a, e, rc) => handleStep(a, e, rc, service, state, mem, hooks)),
    },
    {
      name: 'berry_recall',
      description: 'BerryCode T3 ledger recall & debt tool (search, record_debt, retire_debt).',
      parameters: RECALL_PARAMS,
      output: BERRY_TOOL_OUTPUT,
      when: visibleFor('berry_recall'),
      execute: wrap((a, _e, rc) => handleRecall(a, rc, state)),
    },
  ];

  return {
    defs,
    dispose: () => {},
  };
}

export function createBerryToolDefinitions(
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  hooks?: ToolHostHooks,
): readonly DshToolDefinition[] {
  return buildBerryTools(service, state, hooks).defs;
}

export function registerBerryTools(
  ctx: DshContext,
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  hooks?: ToolHostHooks,
): () => void {
  const toolsSvc = ctx.tools ?? ctx.get?.('tools');
  const built = buildBerryTools(service, state, hooks);
  const disposers: (() => void)[] = [built.dispose];
  if (toolsSvc?.register) {
    for (const def of built.defs) {
      const off = toolsSvc.register(def, def.when ? { when: def.when } : undefined);
      if (typeof off === 'function') disposers.push(off);
    }
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    while (disposers.length > 0) disposers.pop()?.();
  };
}
