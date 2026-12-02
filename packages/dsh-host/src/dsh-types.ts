/** DSH 0.2.2-rc.5 Cordis 运行时实测结构化类型定义（Layer 2 宿主适配层）。契约依据：.agents/plans/dsh-host/design.md §3–§4 与 docs/ARCHITECTURE.md §6.1。 */

export type DshDisposable = (() => void) | { readonly dispose?: () => unknown } | void;
export const disposeDsh = (d: DshDisposable): void => { try { if (typeof d === 'function') d(); else if (d && typeof d.dispose === 'function') void Promise.resolve(d.dispose()).catch(() => {}); } catch { /* ignore */ } };
export interface DshEventOptions { readonly prepend?: boolean; }
export interface DshPluginConfig { readonly verboseCapsule?: boolean; readonly economyMechanical?: boolean; readonly maxRemediationRounds?: number; readonly periodicAssessInterval?: number; readonly dshHome?: string; readonly ablated?: boolean; readonly runAnalyzers?: boolean; readonly allowPersistentPtyAsWriter?: boolean;
  /** berry_plan 自举入口（action=start）：auto（默认，仅在无斜杠命令通道的宿主启用）/ always / never。 */
  readonly bootstrapPlanTool?: 'auto' | 'always' | 'never'; }
export interface DshUserMessage { readonly id: string; readonly role: 'user'; readonly content: readonly { readonly type: 'text'; readonly text: string }[]; readonly source: { readonly kind: string }; }
export interface DshAgent {
  readonly id: string; readonly sessionId?: string; readonly parentId?: string | null; readonly workspaceRoot?: string; readonly cwd?: string;
  readonly session?: { readonly id?: string; readonly cwd?: string; readonly header?: { readonly cwd?: string; readonly parentSession?: string; readonly origin?: string; readonly delegationDepth?: number }; readonly append?: (type: string, data: unknown) => unknown };
  readonly provider?: string; readonly model?: string; readonly sandboxMode?: string;
  inject?(message: string | DshUserMessage): void | Promise<void>; steer?(message: string | DshUserMessage): void | Promise<void>;
  followup?: (message: string | DshUserMessage) => void | Promise<void>;
  readonly ctx?: DshContext;
}
export type DshAgentEventArg = DshAgent | { readonly agent?: DshAgent };
export const unwrapDshAgent = (v: unknown): DshAgent | undefined => (v && typeof v === 'object' ? ('agent' in v && (v as { agent?: unknown }).agent && typeof (v as { agent?: unknown }).agent === 'object' ? ((v as { agent: DshAgent }).agent) : (v as DshAgent)) : undefined);
export const dshAgentSessionId = (a: DshAgent | undefined): string | undefined => a?.sessionId ?? a?.session?.id;
export const dshAgentParentId = (a: DshAgent | undefined): string | undefined => a?.parentId ?? a?.session?.header?.parentSession;
export interface DshToolExecution { readonly token: string | symbol; readonly callId?: string; readonly name: string; readonly arguments: Record<string, unknown>; readonly agent?: DshAgent; readonly sessionId?: string; readonly cwd?: string; }
export interface DshToolResult { readonly content?: unknown; readonly isError?: boolean; readonly error?: unknown; readonly value?: unknown; }
export type DshPreExecuteDecision = { readonly kind: 'deny'; readonly reason: string; readonly info?: Record<string, unknown> } | undefined;
export type DshToolGuardDecision = { readonly reason: string; readonly info?: Record<string, unknown> } | undefined;
export interface DshToolOutputContract { readonly schema: Record<string, unknown>; readonly render: (args: Record<string, unknown>, value: unknown) => unknown; readonly presentationMeta?: (args: Record<string, unknown>, value: unknown) => unknown; }
export interface DshToolDefinition {
  readonly name: string; readonly description: string; readonly parameters?: Record<string, unknown>; readonly output?: DshToolOutputContract;
  readonly when?: (agent?: DshAgentEventArg) => boolean | Promise<boolean>;
  readonly execute: (args: Record<string, unknown>, exec: DshToolExecution) => Promise<DshToolResult> | DshToolResult;
}
export interface DshToolsService {
  register?: (def: DshToolDefinition, options?: { readonly when?: (agent?: DshAgentEventArg) => boolean | Promise<boolean> }) => DshDisposable;
  get?: (name: string, agent?: DshAgent) => unknown;
  guard?: (fn: (exec: DshToolExecution) => DshToolGuardDecision) => DshDisposable;
}
export interface DshSystemPromptService { context: (opts: { readonly name: string; readonly order?: number; readonly interpolate?: boolean; readonly text: (arg?: DshAgentEventArg) => string }) => DshDisposable; }
export interface DshWorkflowRun { readonly id: string; readonly result: Promise<unknown>; readonly agentsStarted?: number; readonly dispose?: () => Promise<void> | void; }
export interface DshWorkflowEngine { start: (opts: { readonly script: string; readonly meta: { readonly name: string; readonly description: string }; readonly args?: Record<string, unknown>; readonly parent?: DshAgent }) => Promise<DshWorkflowRun> | DshWorkflowRun; }
export interface DshSessionEvent {
  readonly type: string; readonly sessionId?: string; readonly agentId?: string;
  readonly usage?: { readonly uncachedInput?: number; readonly output?: number; readonly cacheRead?: number; readonly cacheWrite?: number; readonly reasoningTokens?: number; readonly inputTokens?: number; readonly outputTokens?: number; readonly cacheReadTokens?: number; readonly cacheWriteTokens?: number };
  readonly toolName?: string; readonly jobId?: string; readonly status?: string; readonly payload?: Record<string, unknown>; readonly data?: Record<string, unknown>;
}
export interface DshGoalsService {
  get?(arg?: string | DshAgent): Promise<unknown> | unknown;
  create?(first: DshAgent | { readonly objective: string; readonly sessionId?: string; readonly maxGoalRounds?: number }, second?: { readonly objective: string; readonly maxGoalRounds?: number }): Promise<unknown> | unknown;
  pause?(agent: DshAgent, ref: { readonly id: string; readonly revision: number }): Promise<unknown> | unknown;
  disarm?(agent: DshAgent): Promise<unknown> | unknown;
  update?(opts: { readonly goalId: string; readonly revision?: number; readonly action: string; readonly objective?: string; readonly blockedReason?: string }): Promise<unknown> | unknown;
}
export interface DshSubagentsService {
  startActivation?(opts: {
    readonly parent?: DshAgent; readonly provider?: string; readonly label?: string;
    readonly prompt?: string | readonly { readonly type: 'text'; readonly text: string }[];
    readonly description?: string; readonly name?: string; readonly cwd?: string; readonly signal?: AbortSignal; readonly delivery?: string;
    readonly maxDepth?: number; readonly readOnly?: boolean; readonly agentOptions?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string; readonly maxTokens?: number; readonly [key: string]: unknown };
  }): Promise<unknown> | unknown;
  cancel?(agentId: string, reason?: string): Promise<void> | void;
  list?(parentId?: string): readonly DshAgent[];
}
export interface DshTokenMeterService { contextPressure?: (session: unknown) => Promise<unknown> | unknown; }
export interface DshLlmModelInfo { readonly id: string; readonly provider?: string; readonly family?: string; readonly name?: string; }
export interface DshLlmService { listModels?: (provider?: string) => Promise<readonly (string | DshLlmModelInfo)[]> | readonly (string | DshLlmModelInfo)[]; listProviders?: () => Promise<readonly (string | { readonly id: string })[]> | readonly (string | { readonly id: string })[]; }
export interface DshSessionProjectionsService {
  register: (spec: { readonly name: string; readonly kind?: string; readonly reduce?: (state: unknown, event: unknown) => unknown; readonly project?: (session: unknown) => Promise<unknown> | unknown; readonly initialState?: () => unknown }) => Promise<DshDisposable> | DshDisposable;
  appendPluginRecord?: (session: unknown, kind: string, payload: Record<string, unknown>) => Promise<void> | void;
}
export interface DshCommandsService {
  register: (def: {
    readonly definitionId?: string; readonly name: string; readonly aliases?: readonly string[]; readonly description?: string; readonly usage?: string;
    readonly input?: { readonly hint?: string; readonly attachments?: boolean };
    readonly handler?: (invocation: Record<string, unknown>) => Promise<unknown> | unknown;
    readonly execute: (ctx: { readonly sessionId?: string; readonly agent?: DshAgent; readonly workspaceRoot?: string; readonly args?: string; readonly reply?: (text: string) => Promise<void> | void }, args: string) => Promise<string | void> | string | void;
  }) => DshDisposable;
}
export interface DshAgentPresetsService { serviceFor?: <T = unknown>(agent: DshAgent | undefined, serviceName: string) => T | undefined; }
export interface DshAgentsService { get?: (id: string) => DshAgent | undefined; list?: () => readonly DshAgent[]; bySession?: (sessionId: string) => DshAgent | undefined; }
export interface DshPluginFiber { readonly uid: number | string | null; readonly callback?: unknown; readonly runtime?: { readonly callback?: unknown }; readonly state?: string; }
export interface DshRegistry { readonly has: (callback: unknown) => boolean; readonly get?: (callback: unknown) => unknown; }
export interface DshServiceMap {
  readonly tools: DshToolsService; readonly agents: DshAgentsService; readonly systemPrompt: DshSystemPromptService;
  readonly workflowEngine: DshWorkflowEngine; readonly goals: DshGoalsService; readonly subagents: DshSubagentsService;
  readonly tokenMeter: DshTokenMeterService; readonly llm: DshLlmService; readonly sessionProjections: DshSessionProjectionsService;
  readonly commands: DshCommandsService; readonly agentPresets: DshAgentPresetsService; readonly skills: unknown; readonly spillStore: unknown;
  readonly workingDirectory: { readonly get?: (session: unknown) => string | undefined };
  readonly sandboxPolicy: { readonly resolve?: (opts: { readonly session?: unknown }) => { readonly mode?: string } | undefined };
}
export interface DshContext extends Partial<DshServiceMap> {
  get<K extends keyof DshServiceMap>(name: K): DshServiceMap[K] | undefined;
  get<T = unknown>(name: string): T | undefined;
  inject: (deps: readonly string[], callback: (ctx: DshContext) => void | Promise<void>) => DshDisposable;
  on(event: 'session/event', listener: (event: DshSessionEvent, maybeEvent?: DshSessionEvent) => void | Promise<void>, opts?: DshEventOptions): DshDisposable;
  on(event: 'tools/pre-execute', listener: (exec: DshToolExecution, next?: () => DshPreExecuteDecision | Promise<DshPreExecuteDecision>) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>, opts?: DshEventOptions): DshDisposable;
  on(event: 'tools/execute', listener: (exec: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult> | DshToolResult, opts?: DshEventOptions): DshDisposable;
  on(event: 'tools/post-execute', listener: (exec: DshToolExecution, result: DshToolResult, next?: () => unknown) => unknown, opts?: DshEventOptions): DshDisposable;
  on(event: 'tools/result', listener: (exec: DshToolExecution, result: DshToolResult) => void | Promise<void>, opts?: DshEventOptions): DshDisposable;
  on(event: 'agent/created', listener: (arg: DshAgentEventArg) => void | Promise<void>, opts?: DshEventOptions): DshDisposable;
  on(event: 'agent/turn-stopping', listener: (arg: DshAgentEventArg) => void | Promise<void>, opts?: DshEventOptions): DshDisposable;
  on(event: 'internal/plugin', listener: (fiber: DshPluginFiber) => void, opts?: DshEventOptions): DshDisposable;
  on(event: string, listener: (...args: never[]) => unknown, opts?: DshEventOptions): DshDisposable;
  plugin: (plugin: unknown, config?: Record<string, unknown>) => unknown;
  provide?: (name: string, value?: unknown) => void;
  effect?: (fn: () => DshDisposable) => DshDisposable;
  readonly registry?: DshRegistry;
  readonly fiber?: DshPluginFiber;
}
