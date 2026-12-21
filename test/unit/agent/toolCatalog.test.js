"use strict";

const { fixture, inventory } = require("../../../scripts/tool-catalog");
const { bindCatalog } = require("../../../src/agents/capabilities/toolCatalog");
const { createCatalog, encodeName } = require("../../../src/agents/runtime/tools/catalog");
const { runAgentLoop } = require("../../../src/agents/runtime/core/agentLoop");
const { createOpenAiChatTransport, createOpenAiResponsesTransport, createAnthropicMessagesTransport } = require("../../../src/agents/providers/transports");
const { createSlidingWindowManager } = require("../../../src/agents/runtime/context/slidingWindowManager");
const { buildMainAgentPrompt } = require("../../../src/agents/prompts/mainAgent");
const full = { toolCatalog: "v2" };
const discovery = { toolCatalog: "discover" };
const bind = profile => bindCatalog(fixture(profile).tools, full);
const call = (name, args = {}, id = "id") => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const transport = (factory, runTurn) => factory({ runTurn, resolveUrl: () => "test", normalizeToolName: n => n.toLowerCase(),
  normalizeToolCallArgs: JSON.parse, toJsonString: JSON.stringify, clipText: text => text });

test("frozen role, permission, binding and legacy compatibility inventory", () => {
  expect(JSON.parse(JSON.stringify(inventory()))).toEqual(require("../../fixtures/tool-catalog/inventory.json"));
  expect(bind("global-router").actions.every(a => a.module === "projects")).toBe(true);
  expect(bind("ucode").actions.some(a => a.module === "memory")).toBe(false);
  expect(bind("main").actions.some(a => a.module === "plans")).toBe(false);
  expect(bindCatalog(fixture("ucode", { directStep: true }).tools, full).snapshot().has("tasks__start")).toBe(false);
  for (const profile of ["ucode", "main", "global-router"]) {
    const { registry, tools } = fixture(profile);
    const base = bindCatalog(registry, full).snapshot();
    for (const name of ["notes__replace", "history__restore_tool_output", "images__generate", "mcp__call_tool"]) expect(base.has(name)).toBe(false);
    const catalog = bindCatalog(tools, full);
    expect(new Set(catalog.actions.map(a => a.handler))).toEqual(new Set(tools.names()));
    for (const action of catalog.actions) {
      expect(action.wireName).toBe(encodeName(action.logicalName));
      const decoded = catalog.snapshot().decode({ name: action.wireName, args: { unexpected: true } });
      expect(decoded.catalogError.code).toBe("invalid_tool_arguments");
      for (const field of Object.keys(action.fixed)) expect(action.definition.function.parameters.properties).not.toHaveProperty(field);
    }
  }
});

test("encoding and version collisions fail closed", () => {
  for (const name of ["a.b.c", "a__b", "Camel", "a.", "x".repeat(65)]) expect(() => encodeName(name)).toThrow();
  expect(() => createCatalog(fixture("main").tools, { declare: () => [{ name: "foo" }, { name: "foo" }] })).toThrow(/Duplicate/);
  expect(() => bindCatalog(fixture("main").tools, full, true, { toolCatalog: { version: 4 } })).toThrow();
});

test("discovery applies only to later requests, rebinds and upgrades old sessions", () => {
  const { tools, registry } = fixture("main");
  const catalog = bindCatalog(tools, discovery);
  const first = catalog.snapshot();
  const remote = { name: "mcp__call_tool", args: { server: "local", tool: "echo", arguments: { operation: "keep", camelCase: 1 } } };
  expect(first.decode(remote).catalogError).toBeDefined();
  expect(catalog.search({ query: "mcp" }).tools).toContain(remote.name);
  expect(first.decode(remote).catalogError).toBeDefined();
  expect(catalog.snapshot().decode(remote).args).toEqual({ operation: "call_tool", ...remote.args });
  const saved = { toolCatalog: catalog.checkpoint() };
  expect(bindCatalog(tools, discovery, true, saved).snapshot().metrics).toEqual(catalog.snapshot().metrics);
  expect(bindCatalog(registry, discovery, true, saved).snapshot().has(remote.name)).toBe(false);
  expect(bindCatalog(tools, {}, true, {}).snapshot().has("read_file")).toBe(true);
  for (const obsolete of ["legacy", "shadow"]) {
    const view = bindCatalog(tools, { toolCatalog: obsolete }, true, saved).snapshot();
    expect(view.has("request_user_input")).toBe(true);
    expect(view.has("ask_user")).toBe(false);
  }
  expect(bindCatalog(tools, { ...full, toolModules: ["core"] }).snapshot().has("memory__read")).toBe(false);
});

test("split actions preserve exact execution arguments and reject overrides", () => {
  const view = bind("main").snapshot();
  const decode = (name, args) => view.decode({ name, args });
  expect(decode("processes__read_logs", { background_id: "p", tail_lines: 5 }).args).toEqual({ action: "logs", backgroundId: "p", tailLines: 5 });
  expect(decode("history__read_turn", { turn_id: "abc", page: 2 }).args).toEqual({ mode: "detail", turn_id: "abc", page: 2 });
  expect(decode("history__restore_tool_output", { restore_id: "aabbccddeeff" }).args).toEqual({ restore: "aabbccddeeff" });
  expect(decode("files__append", { path: "p", content: "x" }).args.mode).toBe("append");
  expect(decode("notes__clear", { expected_version: 1 }).args).toEqual({ expected_version: 1, clear: true });
  for (const [name, args] of [
    ["exec_command", { command: "ls", action: "stop" }], ["write_file", { path: "p", content: "", append: true }],
    ["read", { path: "p" }], ["READ_FILE", { path: "p" }], ["memory__search", { id: "abc" }],
    ["memory__read", {}], ["history__read_tool_output", { artifact_id: "x", session_id: "other" }],
    ["notes__clear", { expected_version: 1, next: "private" }], ["new_context", { restore: "aabbccddeeff" }],
    ["missions__list", { operation: "cancel" }], ["history__read_turn", { turnId: "abc" }],
  ]) expect(decode(name, args).catalogError).toBeDefined();
});

test("graph tool nodes resolve by snapshot and reject hidden, legacy or control calls", () => {
  const view = bind("ucode").snapshot();
  const create = tool => view.decode({ name: "plans__create_graph", args: { graph: { nodes: [{ type: "tool", tool, args: { path: "p" } }] } } });
  expect(create("read_file").args.graph.nodes[0].tool).toBe("read");
  for (const name of ["read", "tasks__start", "projects__list", "request_user_input"]) expect(create(name).catalogError).toBeDefined();
  expect(view.decode({ name: "plans__control_graph", args: { actions: [{ op: "complete_task", action: "retry_node" }] } }).catalogError).toBeDefined();
});

test.each([createOpenAiChatTransport, createOpenAiResponsesTransport, createAnthropicMessagesTransport])("provider pairing and authorizer for %p", async factory => {
  const seen = [];
  const authorize = jest.fn(() => false);
  const { tools } = fixture("ucode", { authorize });
  const catalog = bindCatalog(tools, full);
  const args = { path: "forbidden" };
  const name = "read_file";
  const first = factory === createAnthropicMessagesTransport
    ? { toolCalls: [{ id: "id", name, args }], assistantContent: [{ type: "tool_use", id: "id", name, input: args }] }
    : { toolCalls: [call(name, args)] };
  const runTurn = jest.fn().mockResolvedValueOnce(first).mockResolvedValue({ text: "done" });
  const result = await runAgentLoop({ model: "test", prompt: "inspect", tools, catalog, transport: transport(factory, runTurn), onEvent: e => seen.push(e) });
  expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ name: "read", permissions: ["workspace.read"] }));
  expect(seen.find(e => e.type === "tool.started")).toMatchObject({ wireName: name, toolName: "read", actionId: "read_file_v1" });
  const history = JSON.stringify(result.messages);
  expect(history).toContain("forbidden_tool");
  expect(history).toContain(name);
  expect(history).toMatch(/"tool_(call|use)_id":"id"/);
});

test("mixed batch never executes, note body stays private and discovery requires another round", async () => {
  const { tools } = fixture("main");
  const catalog = bindCatalog(tools, discovery);
  const runTurn = jest.fn()
    .mockResolvedValueOnce({ toolCalls: [call("notes__replace", { expected_version: 0, next: "SECRET" }), call("read_file", { path: "p" }, "b")] })
    .mockResolvedValueOnce({ toolCalls: [call("tools__search", { query: "browser" }, "c")] })
    .mockResolvedValue({ text: "done" });
  const events = [];
  const result = await runAgentLoop({ model: "test", prompt: "inspect", tools, catalog,
    transport: transport(createOpenAiChatTransport, runTurn), onEvent: e => events.push(e) });
  expect(JSON.stringify([result.messages, events])).not.toContain("SECRET");
  expect(events.filter(e => e.type === "tool.started").map(e => e.wireName)).toEqual(["tools__search"]);
  expect(runTurn.mock.calls.map(([r]) => r.tools.some(t => t.function.name === "browser__connect"))).toEqual([false, false, true]);
});

test("generated prompts change without editing project instructions and clipped references still resolve", async () => {
  const catalog = bind("main");
  const text = buildMainAgentPrompt({ renderTools: catalog.render, instructions: "ask_user read_agent_history" });
  expect(text).toContain("missions__create");
  expect(text).toContain("request_user_input");
  expect(text).toContain("Project instructions:\nask_user read_agent_history");
  let state;
  const manager = createSlidingWindowManager({ policy: { maxInputTokens: 30000 }, turnIndexStore: {
    listTurns: () => [], loadWindowState: () => state, saveWindowState: value => { state = value; },
  } });
  const args = { catalog: catalog.snapshot(), activeWindow: true, turnId: "t", historyOffset: 0, messages: [
    { role: "user", content: "test" }, { role: "assistant", tool_calls: [call("read_file")] },
    { role: "tool", tool_call_id: "id", content: "xyz".repeat(5000) },
    { role: "assistant", tool_calls: [call("new_context", {}, "n")] }, { role: "tool", tool_call_id: "n", content: "ok" },
  ] };
  const reduced = await manager.prepare({ ...args, requestWindow: true });
  const clipped = reduced.messages[2].content;
  expect(clipped).toContain("history__restore_tool_output");
  const restore = clipped.match(/"restore_id":"([a-f0-9]{12})"/)[1];
  const restored = await manager.prepare({ ...args, restore });
  expect(restored.messages[2].content).toBe(args.messages[2].content);
});

test("each published action has a schema-valid example and preserves fixed discriminants", () => {
  function sample(schema) {
    if (schema.enum) return schema.enum[0];
    if (schema.pattern === "^[a-f0-9]{12}$") return "0123456789ab";
    if (schema.type === "object") return Object.fromEntries((schema.required || []).map(k => [k, sample(schema.properties[k])]));
    if (schema.type === "array") return [];
    if (schema.type === "boolean") return false;
    if (["integer", "number"].includes(schema.type)) return schema.minimum || 1;
    return "example".padEnd(schema.minLength || 0, "x");
  }
  for (const profile of ["main", "ucode", "global-router"]) {
    const catalog = bind(profile);
    for (const action of catalog.actions) {
      const name = action.wireName;
      const args = sample(action.definition.function.parameters);
      if (["history__read_turn", "memory__search"].includes(name)) args.query = "example";
      if (name === "plans__create_graph") args.graph = { nodes: [] };
      const decoded = catalog.snapshot().decode({ name, args });
      expect([name, decoded.catalogError]).toEqual([name, undefined]);
      expect(decoded.name).toBe(action.handler);
      expect(decoded.args).toMatchObject(action.fixed);
    }
  }
});

test("a host can deny an embedded write before a graph dispatch", async () => {
  const authorize = jest.fn(({ name }) => name !== "write");
  const { tools } = fixture("ucode", { authorize });
  const catalog = bindCatalog(tools, full);
  const graph = { nodes: [{ id: "a", type: "tool", tool: "write_file", args: { path: "denied.txt", content: "blocked" } }] };
  const runTurn = jest.fn().mockResolvedValueOnce({ toolCalls: [call("plans__create_graph", { graph })] }).mockResolvedValue({ text: "done" });
  const result = await runAgentLoop({ model: "test", prompt: "inspect", tools, catalog, transport: transport(createOpenAiChatTransport, runTurn) });
  expect(authorize.mock.calls.map(([entry]) => entry.name)).toEqual(["write"]);
  expect(JSON.stringify(result.messages)).toContain("forbidden_tool");
  expect(graph.nodes[0].tool).toBe("write_file");
});

test("blind fixtures include only names, keep aligned labels and both languages", () => {
  const runs = require("../../../scripts/tool-catalog-blind").buildCases();
  expect(runs).toHaveLength(6);
  for (const { prompt, expected } of runs) {
    const names = new Set(prompt.split("\n")[1].split(" "));
    expect(expected).toHaveLength(60);
    expect(expected.every(n => names.has(n))).toBe(true);
  }
});

test("malformed arguments never become a valid no-argument action", () => {
  const view = bind("main").snapshot();
  for (const rawArguments of ["{", "null", "false", "[]", ""]) {
    const result = view.decode({ name: "new_context", args: {}, rawArguments });
    expect(result.catalogError.code).toBe("invalid_tool_arguments");
  }
});

test("a batch cannot discover a module for its sibling or execute rejected calls", async () => {
  const authorize = jest.fn(() => false);
  const { tools } = fixture("main", { authorize });
  const catalog = bindCatalog(tools, discovery);
  const runTurn = jest.fn().mockResolvedValueOnce({ toolCalls: [
    call("tools__search", { query: "browser" }), call("browser__connect", {}, "c"),
  ] }).mockResolvedValue({ text: "done" });
  const result = await runAgentLoop({ model: "test", prompt: "inspect", tools, catalog, transport: transport(createOpenAiChatTransport, runTurn) });
  expect(catalog.snapshot().has("browser__connect")).toBe(false);
  expect(authorize).not.toHaveBeenCalled();
  expect(result.messages.filter(m => m.role === "tool").map(m => m.tool_call_id)).toEqual(["id", "c"]);
});

test("model hints require a real artifact ID and visible reader, and leave raw receipts unchanged", () => {
  const catalog = bind("ucode");
  const data = { ok: true, contentTruncated: true, artifactId: "a" };
  expect(catalog.projectResult(catalog.snapshot(), "read", data)).toMatchObject({ next_tool: "history__read_tool_output", artifact_id: "a" });
  expect(data.next_tool).toBeUndefined();
  const restricted = bindCatalog(fixture("ucode").tools, { ...full, toolModules: ["core"] });
  expect(catalog.projectResult(restricted.snapshot(), "read", data)).toBe(data);
  expect(catalog.projectResult(catalog.snapshot(), "read", { ok: true, truncated: true }).next_tool).toBeUndefined();
});
