import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { fork } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HostProcess } from "@pi-desktop/host-runtime";
import { runHeadlessAgent } from "@pi-desktop/agent-runtime";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, normalizeContext } from "@earendil-works/pi-ai";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createPluginRun } = await import("../electron/main/plugin-agent-run.ts");
const { runToolSignal, bindRunTool } = await import("../electron/main/plugin-run-turns.ts");
const input = { modelKey: "fixture/model", messages: [{ role: "user", content: "  hello  " }] };
const pluginTool = "plugin_fixture_run_double";
function plugin(t, permissions, service) {
  const dir = mkdtempSync(join(tmpdir(), "bare-plugin-"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: "fixture.run", name: "Run", version: "0.0.1", main: "main.js", permissions }));
  writeFileSync(join(dir, "main.js"), `module.exports = { async onLoad() {
    await pi.commands.register({ id: "run", title: "Run", run: async () => {
      const result = await pi.agent.run(INPUT);
      if (result.text !== EXPECTED || result.turns !== TURNS) throw new Error("unexpected run result");
    } });
    if (REGISTER) await pi.agent.registerTool({ name: "double", description: "Double a number", risk: "low",
      schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] }, execute: ({n}) => n * 2 });
  }};`.replace("EXPECTED", JSON.stringify(service.expected ?? "answer")).replace("TURNS", String(service.turns ?? 1))
    .replace("REGISTER", String(permissions.includes("agent.tool.register"))).replace("INPUT", JSON.stringify(service.input ?? input)));
  const runtime = new PluginRuntime({
    hostEntry: fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess: ({ entry }) => {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return { postMessage: message => child.connected && child.send(message), onMessage: h => child.on("message", h),
        onExit: h => child.on("exit", h), kill: () => child.kill() };
    },
    runAgent: (...args) => service.run(...args),
  });
  t.after(async () => { await runtime.disposeAll(); rmSync(dir, { recursive: true, force: true }); });
  return { runtime, async start() {
    await runtime.loadFromPath(dir, permissions);
    return runtime.getCommands().find(c => c.id === "run").run();
  } };
}

const model = async () => ({ binding: { id: "fixture", name: "Fixture", modelId: "model", apiStyle: "responses",
  baseUrl: "https://example.invalid/v1", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] }, thinkingLevel: "off" });

test("agent.complete alone never grants agent.run", async t => {
  let called = false;
  await assert.rejects(plugin(t, ["agent.complete"], { run() { called = true; } }).start(), /permission.*agent.run/i);
  assert.equal(called, false);
});

test("no tools: preserve exact text and assistant roles, skip sessions and the regular launch", async t => {
  const calls = [];
  const host = { call(method) { calls.push(method); return {}; } };
  const service = { input: { ...input, system: "  explicit  ", messages: [{ role: "assistant", content: "previous" }, ...input.messages] },
    run: createPluginRun({ getHost: () => host, resolveRunModel: model }, async ({ context, tools }) => {
      assert.equal(context.systemPrompt, "  explicit  ");
      assert.equal(context.messages[0].role, "assistant");
      assert.equal(context.messages[0].content[0].text, "previous");
      assert.equal(context.messages[1].content, "  hello  ");
      assert.deepEqual(tools, []);
      return { text: "answer", turns: 1 };
    }) };
  await plugin(t, ["agent.run"], service).start();
  assert.deepEqual(calls, ["settings.get"]);
});

test("headless dispatch identity expires on abort, replacement or release", () => {
  const controller = new AbortController();
  const call = { sessionId: "s", turnId: "t", toolCallId: "c", toolName: "plugin_a", ptcBinding: "v", signal: controller.signal, check() {} };
  const release = bindRunTool(call);
  assert.equal(runToolSignal(call), controller.signal);
  for (const key of ["sessionId", "turnId", "toolCallId", "toolName", "ptcBinding"]) assert.equal(runToolSignal({ ...call, [key]: "other" }), undefined);
  controller.abort();
  assert.equal(runToolSignal(call), undefined);
  release();
});

test("plugin timeout aborts the run rather than opening a visible conversation", async t => {
  const run = async (_input, signal) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  await assert.rejects(plugin(t, ["agent.run"], { input: { ...input, timeoutMs: 20 }, run }).start(), /timed out/);
});

test("unlisted names fail before inference or session creation", async t => {
  const host = { call(method) { assert.ok(["settings.get", "tools.list"].includes(method)); return { tools: [] }; } };
  const run = createPluginRun({ getHost: () => host, resolveRunModel: model, plugins: { getTools: () => [] } }, () => assert.fail());
  await assert.rejects(plugin(t, ["agent.run"], { input: { ...input, tools: ["unknown"] }, run }).start(), /unknown/);
});

test("isolated Host and real plugin execute built-in and registered tools without creating visible history", {
  skip: !process.env.PI_HEADLESS_TEST_HOST, timeout: 30000,
}, async t => {
  const { createHostRuntime } = await import("../electron/main/runtime/host.ts");
  const dir = mkdtempSync(join(tmpdir(), "bare-host-"));
  const host = new HostProcess({ binaryPath: process.env.PI_HEADLESS_TEST_HOST, dataDir: dir,
    env: { PI_DESKTOP_AGENTS_DIR: join(dir, "agents") }, onStderr() {} });
  t.after(async () => { await host.dispose(); rmSync(dir, { recursive: true, force: true }); });
  await host.handshake();
  const before = await host.call("session.list");
  const names = ["Glob", pluginTool];
  const service = { input: { ...input, tools: names }, expected: "done", turns: 2 };
  const { runtime, start } = plugin(t, ["agent.run", "agent.tool.register"], service);
  const deps = { runtimeState: { host }, plugins: runtime, sessionProjects: new Map(), pluginActiveInProject: () => true,
    logger: { app() {}, flushChild() {} }, isTurnDispatchable: () => false, sendToRenderer: () => assert.fail("unexpected UI event") };
  createHostRuntime(deps).wireHost(host);
  const faux = createFauxCore({ api: "openai-responses", provider: "fixture" });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("Glob", { pattern: "*" }), fauxToolCall(pluginTool, { n: 21 })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  let scratch;
  const requests = [];
  service.run = createPluginRun({ ...deps, getHost: () => host, resolveRunModel: model }, async options => {
    scratch = (await host.call("session.ensureScratchDirectory", { sessionId: options.sessionId, projectPath: null })).path;
    assert.ok(existsSync(scratch));
    assert.deepEqual(await host.call("session.list"), before);
    return runHeadlessAgent({ ...options, stream: (model, context, settings) => {
      requests.push(structuredClone(context));
      return faux.streamSimple(model, normalizeContext(context), settings);
    } });
  });
  await start();
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.systemPrompt, undefined);
    assert.deepEqual(request.tools.map(tool => tool.name), names);
  }
  assert.equal(requests[1].messages.at(-1).content[0].text, "42");
  assert.deepEqual(await host.call("session.list"), before);
  assert.equal(existsSync(scratch), false);
  service.run = createPluginRun({ ...deps, getHost: () => host, resolveRunModel: model }, async options => {
    scratch = (await host.call("session.ensureScratchDirectory", { sessionId: options.sessionId, projectPath: null })).path;
    assert.ok(existsSync(scratch));
    throw new Error("fixture provider failed");
  });
  await assert.rejects(runtime.getCommands().find(c => c.id === "run").run(), /fixture provider failed/);
  assert.equal(existsSync(scratch), false);
  assert.deepEqual(await host.call("session.list"), before);
});
