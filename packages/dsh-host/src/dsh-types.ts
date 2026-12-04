/**
 * DSH 0.2.2-rc.5 Cordis 运行时实测结构化类型定义（Layer 2 宿主适配层）。
 * 契约依据：.agents/plans/dsh-host/design.md §3–§4 与 docs/ARCHITECTURE.md §6.1。
 */

export type DshDisposable = (() => void) | { readonly dispose?: () => unknown } | void;

export const disposeDsh = (d: DshDisposable): void => {
  try {
    if (typeof d === 'function') {
      d();
    } else if (d && typeof d.dispose === 'function') {
      void Promise.resolve(d.dispose()).catch(() => {});
    }
  } catch {
    /* ignore */
  }
};

export interface DshEventOptions {
  readonly prepend?: boolean;
}

export interface DshModelOverrideTarget {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface DshPluginConfig {
  readonly verboseCapsule?: boolean;
  readonly economyMechanical?: boolean;
  readonly maxRemediationRounds?: number;
  readonly periodicAssessInterval?: number;
  readonly dshHome?: string;
  readonly ablated?: boolean;
  readonly runAnalyzers?: boolean;
  readonly allowPersistentPtyAsWriter?: boolean;
  /** berry_plan 自举入口（action=start）：auto（默认，仅在无斜杠命令通道的宿主启用）/ always / never。 */
  readonly bootstrapPlanTool?: 'auto' | 'always' | 'never';
  /** 2.0 Rung 4 新建生产文件覆盖率阈值；传 false 显式关闭。 */
  readonly minDiffCoverage?: number | false;
  /** 2.0 Rung 4 覆盖率执行级别（默认 strict）。 */
  readonly coverageEnforcement?: 'strict' | 'warn' | 'off';
  /** 2.0 R8 允许仓级写租约（`**` / `/*` / `*` 等，默认 false：lock_plan / refine_sketch 以 REPO_WIDE_WRITE_SCOPE 拒绝）。 */
  readonly allowRepoWideLeases?: boolean;
  /** 2.0 Passive Red Receipt 门禁策略（默认 passive：首败即记红并锁 R4；always/t3-only 强制双提交验红）。 */
  readonly requireRedReceipt?: 'passive' | 'always' | 't3-only' | 'never';
  /** 2.0 默认在 runOracleInPlace 启用 Build-Before-Test。 */
  readonly runBuildBeforeTest?: boolean;
  /** 2.0 非触及面首败时自动触发 Flaky 确认探针。 */
  readonly autoFlakyProbe?: boolean;
  /** 2.0 Opt-in LoopX baseCommitSha 基线归因（默认 false）。 */
  readonly baselineAttribution?: boolean;
  /** 2.0 架构适应度检查模式（默认 warn）。 */
  readonly archFitnessMode?: 'warn' | 'strict' | 'off';
  /** 2.0 只读审计子代理物理裁剪（默认 true）。 */
  readonly nativeToolRestrict?: boolean;
  /** 2.0 agent/pre-step 步前停机与重锚闸门（默认 true）。 */
  readonly enablePreStepGate?: boolean;
  /** 2.0 tokenMeter 上下文压力交接阈值（默认 0.7）。 */
  readonly contextPressureHandoffPct?: number;
  /** 2.0 显式跨模型档位映射覆盖。 */
  readonly modelOverrides?: Partial<Record<'frontier' | 'standard' | 'fast' | 'orthogonal', DshModelOverrideTarget>>;
}

export interface DshUserMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly source: { readonly kind: string };
}

export interface DshAgentSessionHeader {
  readonly cwd?: string;
  readonly parentSession?: string;
  readonly origin?: string;
  readonly delegationDepth?: number;
}

export interface DshAgentSession {
  readonly id?: string;
  readonly cwd?: string;
  readonly header?: DshAgentSessionHeader;
  readonly append?: (type: string, data: unknown) => unknown;
}

export interface DshAgent {
  readonly id: string;
  readonly sessionId?: string;
  readonly parentId?: string | null;
  readonly workspaceRoot?: string;
  readonly cwd?: string;
  readonly session?: DshAgentSession;
  readonly provider?: string;
  readonly model?: string;
  readonly sandboxMode?: string;
  inject?(message: string | DshUserMessage): void | Promise<void>;
  steer?(message: string | DshUserMessage): void | Promise<void>;
  followup?: (message: string | DshUserMessage) => void | Promise<void>;
  readonly ctx?: DshContext;
}

export type DshAgentEventArg = DshAgent | { readonly agent?: DshAgent };

export const unwrapDshAgent = (v: unknown): DshAgent | undefined => {
  if (!v || typeof v !== 'object') return undefined;
  if ('agent' in v) {
    const inner = (v as { agent?: unknown }).agent;
    if (inner && typeof inner === 'object') {
      return inner as DshAgent;
    }
  }
  return v as DshAgent;
};

export const dshAgentSessionId = (a: DshAgent | undefined): string | undefined =>
  a?.sessionId ?? a?.session?.id;

export const dshAgentParentId = (a: DshAgent | undefined): string | undefined =>
  a?.parentId ?? a?.session?.header?.parentSession;

export interface DshToolExecution {
  readonly token: string | symbol;
  readonly callId?: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly agent?: DshAgent;
  readonly sessionId?: string;
  readonly cwd?: string;
}

export interface DshToolRunContext extends DshToolExecution {
  readonly signal?: AbortSignal;
  readonly deferContext?: (context: DshUserMessage) => void;
  readonly concludeTurn?: () => void;
}

export interface DshToolResult {
  readonly content?: unknown;
  readonly isError?: boolean;
  readonly error?: unknown;
  readonly value?: unknown;
}

export type DshPreExecuteDecision =
  | { readonly kind: 'deny'; readonly reason: string; readonly info?: Record<string, unknown> }
  | undefined;

export type DshToolGuardDecision =
  | { readonly reason: string; readonly info?: Record<string, unknown> }
  | undefined;

export interface DshToolOutputContract {
  readonly schema: Record<string, unknown>;
  readonly render: (args: Record<string, unknown>, value: unknown) => unknown;
  readonly presentationMeta?: (args: Record<string, unknown>, value: unknown) => unknown;
}

export interface DshToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters?: Record<string, unknown>;
  readonly output?: DshToolOutputContract;
  readonly when?: (agent?: DshAgentEventArg) => boolean | Promise<boolean>;
  readonly execute: (
    args: Record<string, unknown>,
    exec: DshToolRunContext,
  ) => Promise<DshToolResult> | DshToolResult;
}

export interface DshToolsService {
  register?: (
    def: DshToolDefinition,
    options?: { readonly when?: (agent?: DshAgentEventArg) => boolean | Promise<boolean> },
  ) => DshDisposable;
  get?: (name: string, agent?: DshAgent) => unknown;
  guard?: (fn: (exec: DshToolExecution) => DshToolGuardDecision) => DshDisposable;
  restrict?: (filter: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }) => DshDisposable;
  definitions?: (agent?: DshAgent) => readonly { readonly name: string }[];
}

export interface DshSystemPromptService {
  context: (opts: {
    readonly name: string;
    readonly order?: number;
    readonly interpolate?: boolean;
    readonly text: (arg?: DshAgentEventArg) => string;
  }) => DshDisposable;
  section?: (opts: {
    readonly name: string;
    readonly order?: number;
    readonly interpolate?: boolean;
    readonly text: string | ((arg?: DshAgentEventArg) => string);
  }) => DshDisposable;
}

export interface DshWorkflowRun {
  readonly id: string;
  readonly result: Promise<unknown>;
  readonly agentsStarted?: number;
  readonly dispose?: () => Promise<void> | void;
}

export interface DshWorkflowEngine {
  start: (opts: {
    readonly script: string;
    readonly meta: { readonly name: string; readonly description: string };
    readonly args?: Record<string, unknown>;
    readonly parent?: DshAgent;
  }) => Promise<DshWorkflowRun> | DshWorkflowRun;
}

export interface DshSessionEventUsage {
  readonly uncachedInput?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly reasoningTokens?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface DshSessionEvent {
  readonly type: string;
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly usage?: DshSessionEventUsage;
  readonly toolName?: string;
  readonly jobId?: string;
  readonly status?: string;
  readonly payload?: Record<string, unknown>;
  readonly data?: Record<string, unknown>;
}

export interface DshGoalsService {
  get?(arg?: string | DshAgent): Promise<unknown> | unknown;
  create?(
    first: DshAgent | { readonly objective: string; readonly sessionId?: string; readonly maxGoalRounds?: number },
    second?: { readonly objective: string; readonly maxGoalRounds?: number },
  ): Promise<unknown> | unknown;
  pause?(agent: DshAgent, ref: { readonly id: string; readonly revision: number }): Promise<unknown> | unknown;
  resume?(agent: DshAgent, ref: { readonly id: string; readonly revision: number }): Promise<unknown> | unknown;
  disarm?(agent: DshAgent): Promise<unknown> | unknown;
  update?(opts: {
    readonly goalId: string;
    readonly revision?: number;
    readonly action: string;
    readonly objective?: string;
    readonly blockedReason?: string;
  }): Promise<unknown> | unknown;
}

export interface DshSubagentActivationOptions {
  readonly parent?: DshAgent;
  readonly provider?: string;
  readonly label?: string;
  readonly prompt?: string | readonly { readonly type: 'text'; readonly text: string }[];
  readonly description?: string;
  readonly name?: string;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly delivery?: string;
  readonly maxDepth?: number;
  readonly readOnly?: boolean;
  readonly agentOptions?: {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly maxTokens?: number;
    readonly [key: string]: unknown;
  };
}

export interface DshSubagentsService {
  startActivation?(opts: DshSubagentActivationOptions): Promise<unknown> | unknown;
  cancel?(agentId: string, reason?: string): Promise<void> | void;
  list?(parentId?: string): readonly DshAgent[];
}

export interface DshTokenMeterService {
  contextPressure?: (session: unknown) => Promise<unknown> | unknown;
}

export interface DshLlmModelInfo {
  readonly id: string;
  readonly provider?: string;
  readonly family?: string;
  readonly name?: string;
}

export interface DshLlmService {
  listModels?: (
    provider?: string,
  ) => Promise<readonly (string | DshLlmModelInfo)[]> | readonly (string | DshLlmModelInfo)[];
  listProviders?: () =>
    | Promise<readonly (string | { readonly id: string })[]>
    | readonly (string | { readonly id: string })[];
}

export interface DshSessionProjectionsService {
  register: (spec: {
    readonly name: string;
    readonly kind?: string;
    readonly reduce?: (state: unknown, event: unknown) => unknown;
    readonly project?: (session: unknown) => Promise<unknown> | unknown;
    readonly initialState?: () => unknown;
  }) => Promise<DshDisposable> | DshDisposable;
  appendPluginRecord?: (
    session: unknown,
    kind: string,
    payload: Record<string, unknown>,
  ) => Promise<void> | void;
}

export interface DshCommandExecuteContext {
  readonly sessionId?: string;
  readonly agent?: DshAgent;
  readonly workspaceRoot?: string;
  readonly args?: string;
  readonly reply?: (text: string) => Promise<void> | void;
}

export interface DshCommandsService {
  register: (def: {
    readonly definitionId?: string;
    readonly name: string;
    readonly aliases?: readonly string[];
    readonly description?: string;
    readonly usage?: string;
    readonly input?: { readonly hint?: string; readonly attachments?: boolean };
    readonly handler?: (invocation: Record<string, unknown>) => Promise<unknown> | unknown;
    readonly execute: (ctx: DshCommandExecuteContext, args: string) => Promise<string | void> | string | void;
  }) => DshDisposable;
}

export interface DshAgentPresetsService {
  serviceFor?: <T = unknown>(agent: DshAgent | undefined, serviceName: string) => T | undefined;
}

export interface DshAgentsService {
  get?: (id: string) => DshAgent | undefined;
  list?: () => readonly DshAgent[];
  bySession?: (sessionId: string) => DshAgent | undefined;
}

export interface DshPluginFiber {
  readonly uid: number | string | null;
  readonly callback?: unknown;
  readonly runtime?: { readonly callback?: unknown };
  readonly state?: string;
}

export interface DshRegistry {
  readonly has: (callback: unknown) => boolean;
  readonly get?: (callback: unknown) => unknown;
}

export interface DshPreStepPayload {
  readonly agent: DshAgent;
  readonly messages: readonly DshUserMessage[];
  readonly turn: number;
  readonly step: number;
  readonly signal?: AbortSignal;
}

export type DshPreStepDecision =
  | { readonly kind: 'reject' }
  | { readonly kind: 'enter'; readonly messages: readonly DshUserMessage[]; readonly startsRequestSeries?: true };

export interface DshFsTarget {
  readonly targetKey: unknown;
  readonly displayPath: string;
}

export interface DshFsService {
  readonly processPath?: (target: DshFsTarget) => string;
}

export interface DshJobsService {
  readonly cancel?: (jobId: string, reason?: string) => Promise<unknown> | unknown;
}

export interface DshServiceMap {
  readonly tools: DshToolsService;
  readonly agents: DshAgentsService;
  readonly systemPrompt: DshSystemPromptService;
  readonly workflowEngine: DshWorkflowEngine;
  readonly goals: DshGoalsService;
  readonly subagents: DshSubagentsService;
  readonly tokenMeter: DshTokenMeterService;
  readonly llm: DshLlmService;
  readonly sessionProjections: DshSessionProjectionsService;
  readonly commands: DshCommandsService;
  readonly agentPresets: DshAgentPresetsService;
  readonly skills: unknown;
  readonly spillStore: unknown;
  readonly workingDirectory: { readonly get?: (session: unknown) => string | undefined };
  readonly sandboxPolicy: {
    readonly resolve?: (opts: { readonly session?: unknown }) => { readonly mode?: string } | undefined;
    readonly registerWritableRoot?: (session: unknown, directory: string) => DshDisposable;
  };
  readonly fs: DshFsService;
  readonly jobs: DshJobsService;
  readonly compaction: unknown;
}

export interface DshContext extends Partial<DshServiceMap> {
  get<K extends keyof DshServiceMap>(name: K): DshServiceMap[K] | undefined;
  get<T = unknown>(name: string): T | undefined;
  inject: (deps: readonly string[], callback: (ctx: DshContext) => void | Promise<void>) => DshDisposable;
  on(
    event: 'session/event',
    listener: (event: DshSessionEvent, maybeEvent?: DshSessionEvent) => void | Promise<void>,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'tools/pre-execute',
    listener: (
      exec: DshToolExecution,
      next?: () => DshPreExecuteDecision | Promise<DshPreExecuteDecision>,
    ) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'tools/execute',
    listener: (exec: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult> | DshToolResult,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'tools/post-execute',
    listener: (exec: DshToolExecution, result: DshToolResult, next?: () => unknown) => unknown,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'tools/result',
    listener: (exec: DshToolExecution, result: DshToolResult) => void | Promise<void>,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'agent/created',
    listener: (arg: DshAgentEventArg) => void | Promise<void>,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'agent/turn-stopping',
    listener: (arg: DshAgentEventArg) => void | Promise<void>,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'agent/pre-step',
    listener: (
      payload: DshPreStepPayload,
      next: () => Promise<DshPreStepDecision>,
    ) => Promise<DshPreStepDecision> | DshPreStepDecision,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'agent/inbox/inserted',
    listener: (arg: unknown) => void | Promise<void>,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'fs/write-intent',
    listener: (target: DshFsTarget, actor: unknown, next: () => unknown) => unknown,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'fs/edit-intent',
    listener: (target: DshFsTarget, actor: unknown, next: () => unknown) => unknown,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'fs/delete-intent',
    listener: (target: DshFsTarget, actor: unknown, next: () => unknown) => unknown,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(
    event: 'internal/plugin',
    listener: (fiber: DshPluginFiber) => void,
    opts?: DshEventOptions,
  ): DshDisposable;
  on(event: string, listener: (...args: never[]) => unknown, opts?: DshEventOptions): DshDisposable;
  plugin: (plugin: unknown, config?: Record<string, unknown>) => unknown;
  provide?: (name: string, value?: unknown) => void;
  effect?: (fn: () => DshDisposable) => DshDisposable;
  readonly registry?: DshRegistry;
  readonly fiber?: DshPluginFiber;
}
