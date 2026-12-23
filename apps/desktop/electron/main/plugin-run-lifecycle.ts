import type { PluginRunInput, PluginRunResult } from "@pi-desktop/plugin-sdk";
import { THINKING_LEVELS } from "@pi-desktop/shared";
import type { PluginToolInvocation } from "./plugin-tool-invocations";

export type PluginRunService = (input: PluginRunInput, signal: AbortSignal, assertActive: () => void, parent?: PluginToolInvocation) => Promise<PluginRunResult>;

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

function validate(raw: unknown): PluginRunInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("INVALID_ARGUMENT", "Expected a run request");
  const input = raw as PluginRunInput;
  const { modelKey, system, tools = [], messages, thinkingLevel, maxTurns, timeoutMs } = input;
  if (Object.keys(input).some(key => !["modelKey", "system", "messages", "tools", "thinkingLevel", "maxTurns", "timeoutMs"].includes(key)) ||
      typeof modelKey !== "string" || !/^[^/\s]+\/.+/.test(modelKey) ||
      (system !== undefined && typeof system !== "string") ||
      !Array.isArray(messages) || !messages.length || messages.some(m => !m ||
        (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") ||
      !Array.isArray(tools) || tools.some(name => typeof name !== "string" || !name.trim()) || new Set(tools).size !== tools.length ||
      (thinkingLevel !== undefined && !THINKING_LEVELS.some(level => level === thinkingLevel)) ||
      (maxTurns !== undefined && (!Number.isSafeInteger(maxTurns) || maxTurns < 1)) ||
      (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647))) {
    fail("INVALID_ARGUMENT", "Invalid headless agent request");
  }
  return { modelKey, system, messages, tools, thinkingLevel, maxTurns, timeoutMs };
}

/** A plugin instance owns its calls, not a plugin id that can be reloaded. */
export class PluginRuns {
  private readonly active = new Map<object, Set<AbortController>>();

  cancel(owner: object) {
    for (const controller of this.active.get(owner) ?? []) controller.abort();
  }

  async start(owner: object, raw: unknown, parent: PluginToolInvocation | undefined,
    check: () => void, service?: PluginRunService) {
    check();
    const input = validate(raw);
    if (!service) fail("UNSUPPORTED", "agent.run unavailable");
    if (parent && input.tools?.length && parent.restricted) {
      fail("PERMISSION_DENIED", "Restricted tools cannot start an agent with tools");
    }
    const controllers = this.active.get(owner) ?? new Set<AbortController>();
    this.active.set(owner, controllers);
    const controller = new AbortController();
    controllers.add(controller);
    const timeout = AbortSignal.timeout(input.timeoutMs ?? 90_000);
    const signal = AbortSignal.any([controller.signal, timeout, ...(parent ? [parent.signal] : [])]);
    try {
      return await service(input, signal, () => { signal.throwIfAborted(); check(); }, parent);
    } catch (error) {
      if (timeout.aborted) fail("TIMEOUT", "Headless agent timed out");
      if (signal.aborted) fail("TURN_ABORTED", "Headless agent cancelled");
      throw error;
    } finally {
      controllers.delete(controller);
      if (!controllers.size) this.active.delete(owner);
    }
  }
}
