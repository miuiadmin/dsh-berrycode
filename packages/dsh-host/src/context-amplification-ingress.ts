import { randomUUID } from 'node:crypto';
import { executeBerryCommand, parseBerryCommand, registerBerryCommands, type CommandDeps, type CommandExecContext, type CommandResult } from './commands.js';
import { selectLocalT3Start } from './context-amplification-command.js';
import { createGitStagedT3Host } from './context-amplification-git-staged-host.js';
import {
  disposeDsh,
  dshAgentParentId,
  type DshAgentEventArg,
  type DshCommandExecuteContext,
  type DshContext,
  type DshDisposable,
  type DshToolDefinition,
  type DshToolRunContext,
} from './dsh-types.js';
import { fenceUntrusted } from './untrusted-fence.js';

type GitPorts = Parameters<typeof createGitStagedT3Host>[2];
type Invocation = { kind: 'command-handler'; invocation: Record<string, unknown> } |
  { kind: 'command-execute'; invocation: DshCommandExecuteContext } |
  { kind: 'tool-execute'; invocation: DshToolRunContext } |
  { kind: 'tool-visibility'; invocation: DshAgentEventArg | undefined };

export interface StagedBerryIngressOptions {
  readonly enabled: true;
  /** Resolve identity from the host event/session, never from the tool arguments. */
  resolveCaller(input: Invocation): CommandExecContext | null;
  /** Only host-owned route, store and authorization policy is accepted. */
  resolvePorts(caller: CommandExecContext): GitPorts | null;
}

const toolName = 'berry_context_amplification';
const unavailable: CommandResult = { ok: false, code: 'INFRA_UNHEALTHY', text: 'Staged T3 ingress is unavailable.' };
const forbidden: CommandResult = { ok: false, code: 'GUARD_BLOCKED', text: 'A trusted workspace and session are required.' };
const commandSignal = (v: unknown) => v instanceof AbortSignal ? v : undefined;
const commandText = (input: Record<string, unknown>) =>
  [input.rawInput, input.input, input.args].find((v): v is string => typeof v === 'string' && v.trim() !== '') ?? '';

/** Alternate registration entry for an isolated, opt-in host composition.
 * Call instead of registerBerryCommands, not alongside it. The default path
 * stays verbatim legacy. No activation, storage provisioning or provider
 * selection is performed by this module. */
/** Appends the v3.1.0 rename notice to a start reply without touching its payload. */
function withRenameNotice<Result>(result: Result, notice: string | undefined): Result {
  if (!notice || !result || typeof result !== 'object' || !('text' in result)) return result;
  return { ...result, text: `${String((result as { text: unknown }).text)}\n\n${notice}` };
}

export function registerStagedBerryIngress(ctx: DshContext, deps: CommandDeps, options?: StagedBerryIngressOptions): () => void {
  if (options?.enabled !== true) return registerBerryCommands(ctx, deps.service, deps.state, deps.config, deps.hooks);
  const rollout = options, lifetime = new AbortController();
  const owned: DshDisposable[] = [];
  let registered = false, disposed = false;
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    lifetime.abort();
    for (const off of owned.splice(0).reverse()) disposeDsh(off);
  }
  function caller(input: Invocation): CommandExecContext | null {
    if (disposed) return null;
    try {
      const resolved = rollout.resolveCaller(input);
      return resolved?.sessionId.trim() && resolved.workspaceRoot.trim() ? Object.freeze({ ...resolved }) : null;
    } catch { return null; }
  }
  function staged(resolved: CommandExecContext | null) {
    if (!resolved || disposed) return null;
    try {
      const ports = rollout.resolvePorts(resolved);
      return ports ? createGitStagedT3Host(resolved, deps, ports) : null;
    } catch { return null; }
  }
  async function withLifetime<T>(parent: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const signals = parent ? [lifetime.signal, parent] : [lifetime.signal];
    const abort = () => controller.abort();
    for (const signal of signals) {
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
    try { return await work(controller.signal); }
    finally { for (const signal of signals) signal.removeEventListener('abort', abort); }
  }
  async function run(prefix: string, raw: string, resolved: CommandExecContext | null, signal?: AbortSignal) {
    const denied = { result: forbidden, started: false };
    if (signal?.aborted) return { result: { ok: false, text: 'Command cancelled.' }, started: false };
    if (!resolved || disposed) return denied;
    const args = raw.trim();
    const text = args.startsWith('/') ? args : `${prefix} ${args}`.trim();
    if (text.split(/\s+/, 1)[0]?.toLowerCase() !== prefix) return denied;
    const selection = selectLocalT3Start(text);
    if (selection.kind === 'unhandled') {
      const parsed = parseBerryCommand(text);
      // No unknown T3 spelling ever falls through to the legacy starter.
      if (prefix !== '/berry' || (parsed.kind === 'start' && parsed.tier === 3)) return denied;
      return { result: await executeBerryCommand(text, resolved, deps), started: parsed.kind === 'start' };
    }
    if (selection.kind === 'invalid') return { result: { ok: false, text: selection.detail }, started: false };
    if (dshAgentParentId(resolved.agent) || deps.state.resolveRootSession(resolved.sessionId) !== resolved.sessionId) return denied;
    const host = staged(resolved);
    if (!host) return { result: unavailable, started: false };
    const outcome = await withLifetime(signal, abort => host.start(text, abort));
    if (outcome.kind === 'start-result') return { result: withRenameNotice(outcome.result, outcome.notice), started: true };
    const summary = outcome.kind === 'amplification-unavailable' ? 'UltraCode unavailable: the amplified route is not proven. No run was started.'
      : outcome.kind === 'start-outcome-unproved' ? 'The T3 start outcome could not be confirmed. Check run status before retrying.'
        : 'Staged T3 start was not accepted.';
    return { result: { ok: false, text: summary }, started: false };
  }
  try {
    const off = ctx.inject(['commands', 'tools'], injected => {
      if (disposed || registered) return;
      const commands = injected.get?.('commands') ?? injected.commands;
      const tools = injected.get?.('tools') ?? injected.tools;
      if (!commands?.register || !tools?.register) return;
      registered = true;
      try {
        for (const name of ['berry', 'ultracode', 'superctx']) {
          const prefix = `/${name}`;
          owned.push(commands.register({
            name, definitionId: `dsh-berrycode:${name}`,
            description: name === 'ultracode' ? 'Start T3 without amplification'
              : name === 'superctx' ? 'Start T3 with a proven amplification route'
              : 'Manage BerryCode runs',
            input: { hint: '<objective> [--budget <usd>] [--hours <n>]', attachments: false },
            async handler(invocation) {
              const resolved = caller({ kind: 'command-handler', invocation });
              const signal = commandSignal(invocation.signal);
              const { result, started } = await run(prefix, commandText(invocation), resolved, signal);
              const agent = resolved?.agent;
              if (!disposed && !signal?.aborted && result.ok && started && agent?.session && typeof agent.followup === 'function') {
                await agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text:
                  `${fenceUntrusted('command-result', result.text)}\n` +
                  'Begin with berry_plan(preflight) using berry-scope. Resolve any waiting clarification before lock_plan and execution.' }],
                source: { kind: 'dsh-berrycode' } });
              }
              return { kind: result.ok ? 'success' : 'error', ok: result.ok, text: result.text };
            },
            async execute(invocation, args) {
              const { result } = await run(prefix, args || invocation.args || '', caller({ kind: 'command-execute', invocation }),
                commandSignal((invocation as { readonly signal?: unknown }).signal));
              await invocation.reply?.(result.text);
              return result.text;
            },
          }));
        }
        const when = (invocation?: DshAgentEventArg) => staged(caller({ kind: 'tool-visibility', invocation }))?.canInvokeAmplification() === true;
        // Native DSH executes a tool's value and wraps it only after validating
        // output.schema. The existing compatibility type describes the wrapper.
        const definition: Omit<DshToolDefinition, 'execute'> & {
          execute(args: Record<string, unknown>, invocation: DshToolRunContext): Promise<{ status: string; reason?: string }>;
        } = {
          name: toolName, when,
          description: 'Run, recover, or verify authorized UltraCode evidence. Returns only status; evidence is delivered through the host inbox.',
          parameters: { type: 'object', required: ['op', 'publicationId'], additionalProperties: false, properties: {
            op: { type: 'string', enum: ['run', 'resume', 'reconcile', 'coverage', 'supplement', 'publish-page',
              'verify-evidence', 'verify-source', 'publish-verified-page'] },
            publicationId: { type: 'string' }, sourcePublicationId: { type: 'string' }, page: { type: 'integer' },
            sources: { type: 'array', items: { type: 'string' } }, supplements: { type: 'array', items: { type: 'string' } },
          } },
          output: {
            schema: { type: 'object', required: ['status'], additionalProperties: false,
              properties: { status: { type: 'string' }, reason: { type: 'string' } } },
            render(_args, value) {
              const record = value as { status?: unknown; reason?: unknown } | null;
              return [{ type: 'text', text: JSON.stringify({ status: typeof record?.status === 'string' ? record.status : 'tool-outcome-unproved',
                ...(typeof record?.reason === 'string' ? { reason: record.reason } : {}),
              }) }];
            },
          },
          async execute(args, invocation) {
            if (invocation.signal?.aborted) return { status: 'cancelled' };
            const host = staged(caller({ kind: 'tool-execute', invocation }));
            if (!host?.canInvokeAmplification()) return { status: 'tool-not-authorized' };
            return withLifetime(invocation.signal, abort => host.invokeAmplification(args, abort));
          },
        };
        owned.push(tools.register(definition as unknown as DshToolDefinition, { when }));
      } catch (error) {
        dispose();
        throw error;
      }
    });
    owned.push(off);
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}
