import { randomUUID } from "node:crypto";
import { headlessContext, runHeadlessAgent, type RuntimeProviderConfig } from "@pi-desktop/agent-runtime";
import { OAUTH_AUTH_KIND, type AppSettings, type McpServerRecord } from "@pi-desktop/shared";
import { asPluginThinkingLevel, parsePluginModelKey } from "./plugin-agent-complete";
import type { PluginRunService } from "./plugin-run-lifecycle";
import { bindRunTool } from "./plugin-run-turns";
import type { PluginRuntime } from "./plugin-runtime";
import type { PluginServicesDependencies } from "./services/plugin-services";
import { runtimeToolDefinitions } from "./runtime/tool-binding";
import type { UserMcpRuntime } from "./user-mcp";

type Dependencies = Pick<PluginServicesDependencies, "getHost" | "resolveRunModel" | "vendorOAuth" | "pluginActiveInProject"> & {
  plugins: Pick<PluginRuntime, "getTools">;
  userMcp: Pick<UserMcpRuntime, "setRecords" | "toolsForProject" | "cancelSessionCalls">;
};
type Host = NonNullable<ReturnType<Dependencies["getHost"]>>;
type Definition = { name: string; description: string; parameters: unknown; ptcBinding?: string; risk?: string };

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

async function selectedTools(deps: Dependencies, host: Host, names: string[], check: () => void) {
  if (!names.length) return [];
  const catalog = await host.call<{ tools: Definition[] }>("tools.list", {});
  const definitions = catalog.tools.filter(tool => !tool.name.startsWith("ScheduledTask"));
  const { userMcp, plugins, pluginActiveInProject } = deps;
  const mcp = names.some(name => name.startsWith("mcp_"));
  if (mcp) {
    const { servers } = await host.call<{ servers: McpServerRecord[] }>("mcp.active", { projectPath: null });
    check();
    userMcp.setRecords(servers, null);
  }
  const servers = mcp ? await userMcp.toolsForProject(null, names) : [];
  check();
  definitions.push(...runtimeToolDefinitions(
    plugins.getTools().filter(tool => names.includes(tool.fullName) && pluginActiveInProject(tool.pluginId, null)),
    servers, null, true,
  ));
  return names.map(name => {
    const matches = definitions.filter(tool => tool.name === name);
    const tool = matches[0];
    if (matches.length !== 1 || !tool || !tool.parameters || typeof tool.parameters !== "object" ||
        Array.isArray(tool.parameters) || ((name.startsWith("plugin_") || name.startsWith("mcp_")) && !tool.ptcBinding)) {
      fail("TOOL_NOT_FOUND", "Unavailable or ambiguous headless tool: " + name);
    }
    return { ...tool, parameters: tool.parameters as Record<string, unknown> };
  });
}

export function createPluginRun(deps: Dependencies, run = runHeadlessAgent): PluginRunService {
  return async (input, signal, check, parent) => {
    const host = deps.getHost();
    if (!host) fail("HOST_UNAVAILABLE", "Host unavailable");
    const model = parsePluginModelKey(input.modelKey);
    if (!model) fail("INVALID_ARGUMENT", "Expected providerId/modelId");
    const turnId = randomUUID();
    const settings = await host.call<AppSettings>("settings.get");
    check();
    const resolved = await deps.resolveRunModel(turnId, { thinkingLevel: "off" }, settings, {
      ...model, thinkingLevel: asPluginThinkingLevel(input.thinkingLevel),
    });
    const { binding } = resolved;
    const thinkingLevel = asPluginThinkingLevel(resolved.thinkingLevel);
    if (binding.extensionAgentKey || binding.id !== model.providerId || binding.modelId !== model.modelId) {
      fail("MODEL_NOT_CONFIGURED", "Expected the requested host model");
    }
    const provider: RuntimeProviderConfig = {
      ...binding,
      supportedThinkingLevels: [...binding.supportedThinkingLevels],
      ...(binding.authKind === OAUTH_AUTH_KIND ? { resolveAuth: () => deps.vendorOAuth.resolveAuth(binding.id) } : {}),
    };
    const context = headlessContext(provider, input);
    check();
    const selected = await selectedTools(deps, host, input.tools ?? [], check);
    check();
    const sessionId = selected.length
      ? (await host.call<{ session: { id: string } }>("session.createHeadless", { turnId, inheritPermissionFromSessionId: parent?.sessionId, inheritPermissionFromTurnId: parent?.turnId })).session.id
      : undefined;
    const pending = new Set<Promise<unknown>>();
    try {
      check();
      const tools = selected.map(({ name, description, parameters, risk, ptcBinding }) => ({
        name, description, parameters,
        execute: async (args: Record<string, unknown>) => {
          check();
          if (!sessionId || deps.getHost() !== host) fail("HOST_UNAVAILABLE", "Headless session expired");
          const toolCallId = randomUUID();
          const identity = { sessionId, toolCallId, toolName: name };
          const release = ptcBinding ? bindRunTool({ ...identity, turnId, ptcBinding, signal, check }) : undefined;
          const abort = () => {
            if (name.startsWith("mcp_")) deps.userMcp.cancelSessionCalls(sessionId);
            void host.call("tools.abort", identity).catch(() => {
              if (host.isAvailable()) process.emitWarning("Could not cancel headless Host tool");
            });
          };
          signal.addEventListener("abort", abort, { once: true });
          try {
            const execution = host.call<{ ok: boolean; content: unknown; errorCode?: string; isError?: boolean; denied?: boolean }>(
              "tools.execute", { ...identity, turnId, mode: "agent", args, ptcBinding, declaredRisk: risk },
            );
            pending.add(execution);
            const result = await execution.finally(() => pending.delete(execution));
            check();
            if (!result.ok || result.denied || result.isError) fail(result.errorCode || "TOOL_FAILED", name + " failed");
            return typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? null);
          } finally {
            signal.removeEventListener("abort", abort);
            release?.();
          }
        },
      }));
      const result = await run({ provider, context, thinkingLevel, signal, tools, maxTurns: input.maxTurns, sessionId: sessionId ?? turnId });
      check();
      return { ...result, modelKey: input.modelKey, thinkingLevel };
    } finally {
      await Promise.allSettled(pending);
      if (sessionId) await host.call("session.deleteHeadless", { sessionId });
    }
  };
}
