import type { Context, Message } from "@earendil-works/pi-ai";
import { addUsage, type MessageUsage, type ThinkingLevel } from "@pi-desktop/shared";
import { Check } from "typebox/value";
import {
  completeError, completionText, requestCompletionTurn,
  type OneShotCompleteOptions, type OneShotCompleteResult,
} from "./one-shot-complete.js";
import { buildProviderModel, type RuntimeProviderConfig } from "./provider-binding.js";

export function headlessContext(provider: RuntimeProviderConfig, input: {
  system?: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
}): Context {
  const model = buildProviderModel(provider);
  return {
    ...(input.system !== undefined ? { systemPrompt: input.system } : {}),
    messages: input.messages.map(({ role, content }): Message => role === "user"
      ? { role, content, timestamp: Date.now() }
      : { role, content: [{ type: "text", text: content }], timestamp: Date.now(),
          api: model.api, provider: model.provider, model: model.id, stopReason: "stop",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }),
  };
}

export type HeadlessAgentTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>;
};

export type HeadlessAgentOptions = OneShotCompleteOptions & {
  provider: RuntimeProviderConfig;
  context: Omit<Context, "tools">;
  thinkingLevel: ThinkingLevel;
  tools: readonly HeadlessAgentTool[];
  /** Maximum model turns, including the final answer but excluding retries. Defaults to 8. */
  maxTurns?: number;
};

export type HeadlessAgentResult = OneShotCompleteResult & { turns: number };

function aborted() {
  return completeError("TURN_ABORTED", "The completion was aborted.");
}

// Pass the signal through, but don't depend on an injected tool or stream settling on abort.
async function cancellable<T>(signal: AbortSignal | undefined, start: () => Promise<T>): Promise<T> {
  if (!signal) return start();
  if (signal.aborted) throw aborted();
  let cancel: () => void;
  const cancellation = new Promise<never>((_, reject) => {
    cancel = () => reject(aborted());
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([cancellation, start()]);
  } finally {
    signal.removeEventListener("abort", cancel!);
  }
}

/** A private transcript per invocation, with no session, prompt builder or extension dispatch. */
export async function runHeadlessAgent(options: HeadlessAgentOptions): Promise<HeadlessAgentResult> {
  const { provider, context, thinkingLevel, signal, maxTurns = 8 } = options;
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) {
    throw completeError("INVALID_MAX_TURNS", "maxTurns must be a positive safe integer.");
  }
  const registry = new Map<string, HeadlessAgentTool>();
  const tools = options.tools.map(tool => {
    const { name, description, parameters } = tool;
    if (!name.trim() || registry.has(name)) {
      throw completeError("INVALID_TOOL", "Tool names must be nonempty and unique.");
    }
    registry.set(name, tool);
    return { name, description, parameters };
  });
  // pi-ai also accepts tool declarations inside system messages. Only the registry may supply them.
  let messages: Message[] = context.messages.map(message => {
    if (message.role !== "system") return message;
    const { toolsAdded, toolsRemoved, ...instructions } = message;
    return instructions;
  });
  let usage: MessageUsage | undefined;
  for (let turns = 1; ; turns++) {
    const request: Context = {
      ...(context.systemPrompt !== undefined ? { systemPrompt: context.systemPrompt } : {}),
      messages, tools,
    };
    const turn = await cancellable(signal, () => requestCompletionTurn(provider, request, thinkingLevel, options, true));
    if (signal?.aborted) throw aborted();
    usage = addUsage(usage, turn.usage);
    const { result } = turn;
    const calls = result.content.filter(block => block.type === "toolCall");
    if (!calls.length) return { text: completionText(result, options), usage, turns };
    if (turns >= maxTurns) {
      throw completeError("MAX_TURNS_EXCEEDED", "The agent reached its model turn limit.");
    }

    // Unlike the standard loop, preflight the entire batch without argument coercion or partial execution.
    const ids = new Set<string>();
    const batch = calls.map(call => {
      const tool = registry.get(call.name);
      if (!tool || call.namespace) throw completeError("UNKNOWN_TOOL", "The model requested an unlisted tool.");
      const args = call.arguments;
      if (result.stopReason === "length" || !call.id || ids.has(call.id) || call.argumentsError !== undefined ||
          !args || typeof args !== "object" || Array.isArray(args) || !Check(tool.parameters, args)) {
        throw completeError("INVALID_TOOL_CALL", "The model returned an invalid tool call.");
      }
      ids.add(call.id);
      return { call, tool, args: structuredClone(args) };
    });
    messages = [...messages, result];
    for (const { call, tool, args } of batch) {
      const text = await cancellable(signal, () => tool.execute(args, signal));
      messages.push({
        role: "toolResult", toolCallId: call.id, toolName: call.name,
        content: [{ type: "text", text }], isError: false, timestamp: Date.now(),
      });
    }
  }
}
