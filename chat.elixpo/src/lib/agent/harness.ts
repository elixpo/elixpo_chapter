import { recordUsage, requireCredits } from "@/lib/billing/usage";
import { askPerson } from "@/lib/connectors/approvals";
import type { CatalogModel } from "@/lib/models/catalog";
import type { Effort, Pack } from "@/lib/models/packs";
import { HttpError } from "@/lib/server/http";
import type { AgentEvent, FinishReason } from "./events";
import { type ChatMessage, type ChatResult, ProviderError, streamChat, type ToolCall } from "./pollinations";
import { type Tool, type ToolContext, ToolInputError, toolSchemas, toolsFor } from "./tools";

export interface TurnSummary {
  finish: FinishReason;
  model: string;
  steps: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
}

const MAX_TOOL_OUTPUT = 30_000;

/**
 * One agent turn: ask the model, run the tools it calls, repeat until it answers
 * or a limit is reached. The same contract as Crumb's native loop: the model
 * proposes, the harness decides what exists, what it costs and when to stop.
 */
export async function runTurn(input: {
  pack: Pack;
  models: CatalogModel[];
  effort?: Effort;
  messages: ChatMessage[];
  context: ToolContext;
  emit: (event: AgentEvent) => void;
}): Promise<TurnSummary> {
  const { pack, context, emit } = input;
  const messages = [...input.messages];
  const tools = toolsFor(context);
  const schemas = toolSchemas(tools);
  const summary: TurnSummary = {
    finish: "completed",
    model: input.models[0]?.id ?? "",
    steps: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  let candidates = input.models;
  const creditsLeft = () => context.creditsLeft?.() ?? Number.POSITIVE_INFINITY;
  let lastCost = 1;

  while (true) {
    if (context.signal.aborted) return { ...summary, finish: "cancelled" };
    summary.steps++;
    // The last step gets no tools, so a turn always ends with an answer.
    // A task near its credit limit answers while it still can: a step costs about what the one before did.
    const last =
      summary.steps >= pack.maxSteps || summary.toolCalls >= pack.maxToolCalls || creditsLeft() <= lastCost * 2;
    if (creditsLeft() <= 0) return { ...summary, finish: "limit" };
    if (last && summary.toolCalls) {
      summary.finish = "limit";
      messages.push({
        role: "system",
        content: "You have reached the step limit. Answer now with what you have and say what is unfinished.",
      });
    }
    await requireCredits(context.userId, context.plan);

    const { model, value, text } = await askModel(
      candidates,
      messages,
      last ? [] : schemas,
      input.effort,
      context,
      emit,
    );
    // Stay on the model that worked for the rest of the turn.
    candidates = [model, ...candidates.filter((m) => m.id !== model.id)];
    summary.model = model.id;
    summary.inputTokens += value.usage.inputTokens;
    summary.outputTokens += value.usage.outputTokens;
    lastCost = await recordUsage({
      userId: context.userId,
      kind: "text",
      model,
      usage: value.usage,
      runId: context.runId,
    });
    context.addCredits(lastCost);

    if (last || !value.toolCalls.length) return summary;

    const calls = value.toolCalls.slice(0, pack.maxToolCalls - summary.toolCalls);
    summary.toolCalls += calls.length;
    messages.push({ role: "assistant", content: text || null, tool_calls: calls });
    messages.push(...(await runTools(calls, tools, context, emit)));
  }
}

/** Streams one reply. Moves to the next model only while nothing has been shown. */
async function askModel(
  candidates: CatalogModel[],
  messages: ChatMessage[],
  tools: ReturnType<typeof toolSchemas>,
  effort: Effort | undefined,
  context: ToolContext,
  emit: (event: AgentEvent) => void,
): Promise<{ model: CatalogModel; value: ChatResult; text: string }> {
  let failure: unknown = new ProviderError(503, "No model is available right now. Try another pack.");
  for (const model of candidates) {
    let text = "";
    let shown = false;
    try {
      const stream = streamChat({ model, messages, tools, effort, signal: context.signal });
      while (true) {
        const next = await stream.next();
        if (next.done === true) return { model, value: next.value, text };
        shown = true;
        if (next.value.type === "text") text += next.value.text;
        emit(next.value);
      }
    } catch (error) {
      failure = error;
      if (shown || context.signal.aborted || !(error instanceof ProviderError) || !error.retryable) {
        throw error;
      }
      emit({ type: "progress", label: `${model.title} is unavailable, trying another model` });
    }
  }
  throw failure;
}

async function runTools(
  calls: ToolCall[],
  tools: Tool[],
  context: ToolContext,
  emit: (event: AgentEvent) => void,
): Promise<ChatMessage[]> {
  const outputs = new Map<string, string>();
  const execute = async (call: ToolCall) => {
    outputs.set(call.id, await runTool(call, tools, context, emit));
  };
  const isParallel = (call: ToolCall) => tools.find((tool) => tool.name === call.function.name)?.parallel ?? true;

  await Promise.all(calls.filter(isParallel).map(execute));
  for (const call of calls.filter((c) => !isParallel(c))) await execute(call);

  return calls.map((call) => ({
    role: "tool",
    tool_call_id: call.id,
    content: outputs.get(call.id) ?? "The tool did not run.",
  }));
}

async function runTool(
  call: ToolCall,
  tools: Tool[],
  context: ToolContext,
  emit: (event: AgentEvent) => void,
): Promise<string> {
  const { name } = call.function;
  const tool = tools.find((candidate) => candidate.name === name);
  let args: Record<string, unknown> = {};
  let problem = tool ? "" : `There is no tool named ${name}.`;
  try {
    const parsed = JSON.parse(call.function.arguments || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
    else problem ||= "Tool arguments must be a JSON object.";
  } catch {
    problem ||= "Tool arguments were not valid JSON.";
  }

  emit({ type: "tool_started", id: call.id, name, detail: tool?.detail(args).slice(0, 240) ?? "" });
  if (problem || !tool) {
    emit({ type: "tool_finished", id: call.id, name, success: false, detail: "Could not run" });
    return `Error: ${problem}`;
  }
  const code = tool.code?.(args);
  if (code) emit({ type: "tool_output", id: call.id, code });
  try {
    const ask = await tool.asks?.(args, context);
    if (ask && context.unattended) {
      emit({ type: "tool_finished", id: call.id, name, success: false, detail: "Needs your approval" });
      return "This needs the user's approval and they are not here, so nothing was changed. Go on without it and say so in the result.";
    }
    if (ask) {
      const answer = await askPerson(name, call.id, ask, context, emit);
      if (answer !== "yes") {
        const note = answer === "no" ? "You said no" : "No answer in time";
        emit({ type: "tool_finished", id: call.id, name, success: false, detail: note });
        return "The user did not allow this, so nothing was changed. Do not try it again unless they ask.";
      }
    }
    const result = await tool.run(args, context);
    if (result.sources?.length) emit({ type: "sources", id: call.id, sources: result.sources });
    if (result.printed !== undefined) emit({ type: "tool_output", id: call.id, output: result.printed });
    emit({ type: "tool_finished", id: call.id, name, success: true, detail: result.note });
    for (const event of result.events ?? []) emit(event);
    return result.output.slice(0, MAX_TOOL_OUTPUT);
  } catch (error) {
    if (context.signal.aborted) throw error;
    const known = error instanceof ToolInputError || error instanceof HttpError || error instanceof ProviderError;
    if (!known) console.error(`Tool ${name} failed`, error);
    const reason = known ? (error as Error).message : "The tool failed.";
    emit({ type: "tool_finished", id: call.id, name, success: false, detail: reason });
    return `Error: ${reason}`;
  }
}
