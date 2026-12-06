import type { Identity } from '../../platform/security/primitives.js';
import type { DistributedLimiter } from '../../platform/security/limiter.js';
import type { ModelConfig } from './config.js';
import type { BudgetPort, RunToken } from './budget.js';
import { OpenAICompatibleClient, type CompletionRequest, type ToolDefinition } from './client.js';
import { ModelError, type StopReason } from './errors.js';
import type { Message } from './messages.js';
export interface ToolContext {
  signal: AbortSignal;
  /** Invoke immediately before EVERY new effect, after durable intent preparation.
   * The tool owner must additionally enforce intent revision/fencing/order guards.
   * Cancellation never deletes/finishes an already-started durable intent.
   */
  beforeEffect(): Promise<void>;
}
export type ToolOutcome = { ok: true; value: unknown } | { ok: false; reason: string };
export interface ExecutableTool extends ToolDefinition { execute(args: unknown, context: ToolContext): Promise<ToolOutcome> }
export interface ExecutionRequest extends Omit<CompletionRequest, 'tools'> { tools?: readonly ExecutableTool[] }
export type ExecutionResult = { status: 'completed'; runId: string; message: Message; value?: unknown }
  | { status: 'stopped'; runId?: string; reason: StopReason };
function reason(error: unknown): StopReason { return error instanceof ModelError ? error.code : 'dependency_unavailable'; }
function local(signal: AbortSignal, deadline: Date): void {
  if (Date.now() >= deadline.getTime()) throw new ModelError('time_limit');
  if (signal.aborted) throw new ModelError('canceled');
}
/** Bound waiting even if a provider/tool ignores abort. Its durable intent remains recoverable. */
async function bounded<T>(work: () => Promise<T>, signal: AbortSignal, deadline: Date): Promise<T> {
  local(signal, deadline);
  let rejectAbort: (() => void) | undefined;
  try {
    return await Promise.race([Promise.resolve().then(() => { local(signal, deadline); return work(); }), new Promise<never>((_, reject) => {
      rejectAbort = () => reject(new ModelError(Date.now() >= deadline.getTime() ? 'time_limit' : 'canceled'));
      signal.addEventListener('abort', rejectAbort, { once: true });
      if (signal.aborted) rejectAbort();
    })]);
  } finally { if (rejectAbort) signal.removeEventListener('abort', rejectAbort); }
}
/** The only production model boundary: normalized content in, validated completion/tools out.
 * Caller supplies authenticated Identity from app.security, never owner fields from model/user input.
 */
export class ModelService {
  constructor(private readonly config: ModelConfig, private readonly client: OpenAICompatibleClient,
    private readonly budget: BudgetPort, private readonly limiter: Pick<DistributedLimiter, 'consume'>) {}
  async cancel(owner: Identity, runId: string): Promise<void> {
    await this.budget.stop(owner, { id: runId, deadline: new Date(0) }, 'canceled');
  }
  async execute(owner: Identity, input: string, request: ExecutionRequest, signal?: AbortSignal): Promise<ExecutionResult> {
    let run: RunToken | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (signal?.aborted) throw new ModelError('canceled');
      if (typeof input !== 'string' || Array.from(input).length > this.config.limits.inputCharacters) throw new ModelError('input_limit');
      // Validate and sanitize before spending capacity; no HTTP occurs in prepare.
      let prepared = this.client.prepare(request);
      try { await this.limiter.consume('model', owner.storeId, owner.sessionId, this.config.limits.requestsPerMinute, this.config.limits.burst); }
      catch (error) {
        throw new ModelError((error as { code?: string })?.code === 'limit_exceeded' ? 'rate_limit' : 'dependency_unavailable');
      }
      if (signal?.aborted) throw new ModelError('canceled');
      run = await this.budget.start(owner);
      timer = setTimeout(abort, Math.max(0, run.deadline.getTime() - Date.now()));
      const messages = [...request.messages];
      const checkpoint = async (step = false) => {
        local(controller.signal, run!.deadline);
        await this.budget.checkpoint(owner, run!, step);
        local(controller.signal, run!.deadline);
      };
      for (;;) {
        await checkpoint(true);
        const reservation = await this.budget.reserve(owner, run, prepared.inputTokens, prepared.outputTokens);
        await checkpoint();
        const completion = await bounded(() => this.client.send(prepared, controller.signal), controller.signal, run.deadline);
        await this.budget.settle(owner, run, reservation, completion.usage);
        if (completion.usage && (completion.usage.input > reservation.input || completion.usage.output > reservation.output)) throw new ModelError('model_output_limit');
        await checkpoint();
        if (!completion.calls.length) {
          await this.budget.complete(owner, run);
          local(controller.signal, run.deadline);
          return { status: 'completed', runId: run.id, message: this.client.boundary.messages([completion.message])[0],
            ...(completion.value === undefined ? {} : { value: this.client.boundary.data(completion.value) }) };
        }
        messages.push(completion.message);
        for (const { call, args } of completion.calls) {
          await checkpoint(true);
          const tool = request.tools!.find(tool => tool.name === call.function.name)!;
          let outcome: ToolOutcome;
          try { outcome = await bounded(() => tool.execute(args, { signal: controller.signal, beforeEffect: () => checkpoint() }), controller.signal, run.deadline); }
          catch (error) {
            if (controller.signal.aborted || error instanceof ModelError) throw error;
            throw new ModelError('tool_failed');
          }
          await checkpoint();
          // Failed tools terminate the run; their untrusted error text cannot become a model success message.
          if (!outcome || outcome.ok !== true) throw new ModelError('tool_failed');
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ ok: true, value: this.client.boundary.data(outcome.value) }) });
        }
        prepared = this.client.prepare({ ...request, messages });
      }
    } catch (error) {
      const stopped = reason(error);
      controller.abort();
      if (run) {
        try { await this.budget.stop(owner, run, stopped); }
        catch { /* Dependency loss cannot authorize effects; reserved spend stays charged. */ }
      }
      return { status: 'stopped', ...(run ? { runId: run.id } : {}), reason: stopped };
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
}
