import { describe, expect, it, vi } from "vitest";
import {
  createFauxCore, fauxAssistantMessage, fauxToolCall, normalizeContext,
  type AssistantMessage, type Context, type ToolCall,
} from "@earendil-works/pi-ai";
import type { MessageUsage } from "@pi-desktop/shared";
import { runHeadlessAgent, type HeadlessAgentOptions } from "./headless-agent.js";

const user = { role: "user", content: "Compute the result.", timestamp: 1 } as const;
const declaration = {
  name: "double", description: "Double an integer.",
  parameters: {
    type: "object", properties: { value: { type: "integer" } },
    required: ["value"], additionalProperties: false,
  },
};
const first = fauxToolCall("double", { value: 2 }, { id: "call_42|fc_17" });
const second = fauxToolCall("double", { value: 4 }, { id: "call_51|fc_29" });
const toolTurn = (...calls: ToolCall[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });

function fixture(...responses: AssistantMessage[]) {
  const requests: Context[] = [];
  const usage: MessageUsage[] = [];
  const faux = createFauxCore({ api: "openai-responses", provider: "fixture" });
  faux.setResponses(responses);
  const execute = vi.fn(async (args: Record<string, unknown>, _signal?: AbortSignal) => {
    const result = String(Number(args.value) * 2);
    args.value = 0;
    return result;
  });
  const options: HeadlessAgentOptions = {
    provider: {
      id: "fixture", name: "Fixture", modelId: "fixture-model", apiStyle: "responses",
      baseUrl: "https://example.invalid/v1", apiKey: "", authKind: "none",
      supportsReasoning: false, supportedThinkingLevels: ["off"],
    },
    context: { messages: [user] }, thinkingLevel: "off", tools: [{ ...declaration, execute }],
    stream: (model, context, settings) => {
      requests.push(structuredClone(context));
      return faux.streamSimple(model, normalizeContext(context), settings);
    },
    onUsage: row => usage.push(row),
  };
  return { options, requests, execute, usage };
}

function exchange(call: ToolCall, text: string) {
  return [
    expect.objectContaining({ role: "assistant", content: [call] }),
    expect.objectContaining({
      role: "toolResult", toolCallId: call.id, toolName: call.name,
      content: [{ type: "text", text }], isError: false,
    }),
  ];
}

describe("runHeadlessAgent", () => {
  it("sends only the supplied input, declarations and generated exchanges on every turn", async () => {
    const { options, requests, usage } = fixture(toolTurn(first), toolTurn(second), fauxAssistantMessage(" 8 "));
    const result = await runHeadlessAgent({ ...options, maxTurns: 3 });
    expect(usage).toHaveLength(3);
    expect(result).toMatchObject({
      text: "8", turns: 3,
      usage: { totalTokens: usage.reduce((sum, row) => sum + row.totalTokens, 0) },
    });
    expect(requests).toEqual([
      { messages: [user], tools: [declaration] },
      { messages: [user, ...exchange(first, "4")], tools: [declaration] },
      { messages: [user, ...exchange(first, "4"), ...exchange(second, "8")], tools: [declaration] },
    ]);
    expect(options.context).toEqual({ messages: [user] });
  });

  it("preserves explicit instructions but not embedded tool declarations", async () => {
    const { options, requests } = fixture(fauxAssistantMessage("done"));
    const system = { role: "system", content: "Be brief.", timestamp: 0 } as const;
    const context: Context = { messages: [{ ...system, toolsAdded: [declaration] }, user], tools: [declaration] };
    await runHeadlessAgent({ ...options, context, tools: [] });
    expect(requests).toEqual([{ messages: [system, user], tools: [] }]);
  });

  it("forwards a caller prompt unchanged across rounds", async () => {
    const { options, requests } = fixture(toolTurn(first), fauxAssistantMessage("done"));
    await runHeadlessAgent({ ...options, context: { ...options.context, systemPrompt: "Be brief." } });
    expect(requests.map(request => request.systemPrompt)).toEqual(["Be brief.", "Be brief."]);
  });

  it.each([
    { call: { ...second, name: "constructor" }, errorCode: "UNKNOWN_TOOL" },
    { call: { ...second, arguments: { value: "4" } }, errorCode: "INVALID_TOOL_CALL" },
    { call: { ...second, arguments: {} }, errorCode: "INVALID_TOOL_CALL" },
    { call: { ...second, argumentsError: "malformed" }, errorCode: "INVALID_TOOL_CALL" },
    { call: first, errorCode: "INVALID_TOOL_CALL" },
  ])("rejects the entire batch before execution: $call", async ({ call, errorCode }) => {
    const { options, execute, requests } = fixture(toolTurn(first, call));
    await expect(runHeadlessAgent(options)).rejects.toMatchObject({ errorCode });
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it("never executes a truncated call", async () => {
    const { options, execute } = fixture(fauxAssistantMessage(first, { stopReason: "length" }));
    await expect(runHeadlessAgent(options)).rejects.toMatchObject({ errorCode: "INVALID_TOOL_CALL" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("stops before dispatching tools that cannot get a follow-up turn", async () => {
    const { options, requests, execute } = fixture(toolTurn(first));
    await expect(runHeadlessAgent({ ...options, maxTurns: 1 })).rejects.toMatchObject({ errorCode: "MAX_TURNS_EXCEEDED" });
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it("does not dispatch after cancellation or with an invalid limit", async () => {
    const { options, requests } = fixture(toolTurn(first));
    await expect(runHeadlessAgent({ ...options, signal: AbortSignal.abort() })).rejects.toMatchObject({ errorCode: "TURN_ABORTED" });
    await expect(runHeadlessAgent({ ...options, maxTurns: 0 })).rejects.toMatchObject({ errorCode: "INVALID_MAX_TURNS" });
    expect(requests).toEqual([]);
  });

  it("aborts during execution without waiting for an unresponsive tool or running the next one", async () => {
    const { options, requests, execute } = fixture(toolTurn(first, second));
    const controller = new AbortController();
    execute.mockImplementationOnce((_args, signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return new Promise<string>(() => {});
    });
    await expect(runHeadlessAgent({ ...options, signal: controller.signal })).rejects.toMatchObject({ errorCode: "TURN_ABORTED" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
  });
});
