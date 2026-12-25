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

test("append-only discovery keeps 4+ modules without LRU eviction, preserves exact wire prefix, and is idempotent", () => {
  const { tools } = fixture("main");
  const catalog = bindCatalog(tools, discovery);
  const snapshots = [catalog.snapshot()];
  const modulesToLoad = ["missions", "browser", "decisions", "schedules", "projects"];

  for (const mod of modulesToLoad) {
    const prev = snapshots.at(-1);
    const prevWire = prev.definitions.map((t) => t.function.name);
    const res = catalog.search({ query: mod });
    expect(res.ok).toBe(true);
    expect(res.tools.length).toBeGreaterThan(0);
    const next = catalog.snapshot();
    const nextWire = next.definitions.map((t) => t.function.name);
    expect(nextWire.length).toBeGreaterThan(prevWire.length);
    // Exact append-only prefix invariant: prior wire tools stay in identical order at indices 0..prevWire.length-1.
    expect(nextWire.slice(0, prevWire.length)).toEqual(prevWire);
    snapshots.push(next);
  }

  // All 5 discovered modules remain loaded (no 3-module LRU cap).
  const loadedAfterAll = catalog.loadedModules();
  expect(loadedAfterAll).toEqual(modulesToLoad);
  const finalSnap = catalog.snapshot();
  expect(finalSnap.has("missions__create")).toBe(true);
  expect(finalSnap.has("browser__connect")).toBe(true);
  expect(finalSnap.has("decisions__list_open")).toBe(true);
  expect(finalSnap.has("schedules__list")).toBe(true);
  expect(finalSnap.has("projects__list")).toBe(true);

  // Repeated search() is strictly idempotent: identical order & digest.
  const digestBefore = finalSnap.metrics.digest;
  const wireBefore = finalSnap.definitions.map((t) => t.function.name);
  catalog.search({ query: "missions" });
  catalog.search({ query: "browser" });
  expect(catalog.loadedModules()).toEqual(modulesToLoad);
  expect(catalog.snapshot().metrics.digest).toBe(digestBefore);
  expect(catalog.snapshot().definitions.map((t) => t.function.name)).toEqual(wireBefore);

  // Checkpoint restore preserves exact insertion order.
  const saved = { toolCatalog: catalog.checkpoint() };
  const restored = bindCatalog(tools, discovery, true, saved);
  expect(restored.loadedModules()).toEqual(modulesToLoad);
  expect(restored.snapshot().definitions.map((t) => t.function.name)).toEqual(wireBefore);
});

test("main system prompt Available tools list stays byte-identical across tool discovery when using baseToolNames", () => {
  const { tools } = fixture("main");
  const catalog = bindCatalog(tools, discovery);
  const before = buildMainAgentPrompt({
    toolNames: catalog.baseToolNames,
    renderTools: catalog.render,
  });
  expect(before).toContain("Available tools:");
  expect(before).toContain("read_file");
  catalog.search({ query: "missions" });
  catalog.search({ query: "browser" });
  const after = buildMainAgentPrompt({
    toolNames: catalog.baseToolNames,
    renderTools: catalog.render,
  });
  expect(after).toBe(before);
  expect(after).not.toContain("browser__connect");
});

test("scoped discovery preferences merge concurrent writes, support short session IDs, isolate deferred action subsets, and clean up on session deletion", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const { createCatalogDiscoveryStore } = require("../../../src/agents/runtime/tools/discoveryPrefs");
  const { createToolRegistry } = require("../../../src/agents/runtime/tools/registry");
  const { deleteSessionData } = require("../../../src/code/sessionStore");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-discovery-prefs-"));
  try {
    const { tools, registry } = fixture("main");
    const baseScope = { workspaceRoot: root, namespace: "main", sessionId: "sess-1234", profile: "main", delegated: false };

    const first = bindCatalog(tools, discovery, false, null, baseScope);
    first.search({ query: "missions" });
    first.search({ query: "mcp" });
    expect(first.loadedModules()).toEqual(["missions", "mcp"]);

    // Fresh task in same session/scope automatically restores legitimate discovered modules in insertion order.
    const second = bindCatalog(tools, discovery, false, null, baseScope);
    expect(second.loadedModules()).toEqual(["missions", "mcp"]);
    expect(second.snapshot().has("missions__create")).toBe(true);
    expect(second.snapshot().has("mcp__call_tool")).toBe(true);

    // Concurrent binding: two catalogs bound to an empty scope discover different modules without losing either.
    const concurrentScope = { workspaceRoot: root, namespace: "main", sessionId: "s1", profile: "main", delegated: false };
    const catA = bindCatalog(tools, discovery, false, null, concurrentScope);
    const catB = bindCatalog(tools, discovery, false, null, concurrentScope);
    catA.search({ query: "missions" });
    catB.search({ query: "browser" });
    // Short 2-char session ID ("s1") persists and preserves both discoveries in merge order!
    const catC = bindCatalog(tools, discovery, false, null, concurrentScope);
    expect(catC.loadedModules()).toEqual(["missions", "browser"]);
    // 1-char session ID ("a") also persists cleanly.
    const oneCharScope = { workspaceRoot: root, namespace: "main", sessionId: "a", profile: "main", delegated: false };
    bindCatalog(tools, discovery, false, null, oneCharScope).search({ query: "schedules" });
    expect(bindCatalog(tools, discovery, false, null, oneCharScope).loadedModules()).toEqual(["schedules"]);

    // Resuming an older checkpoint and discovering another module merges into stored prefs without overwriting newer discoveries.
    const oldCheckpoint = { toolCatalog: { version: 2, mode: "discover", loaded: [] } };
    const resumed = bindCatalog(tools, discovery, true, oldCheckpoint, concurrentScope);
    resumed.search({ query: "decisions" });
    expect(bindCatalog(tools, discovery, false, null, concurrentScope).loadedModules()).toEqual(["missions", "browser", "decisions"]);

    // Changed deferred action subset within the same module ("decisions") produces a distinct eligibilityFingerprint!
    const regReadOnly = createToolRegistry({
      tools: [
        { name: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, handler: () => ({ ok: true }) },
        { name: "read_open_decisions", parameters: { type: "object", properties: {} }, handler: () => ({ ok: true }) },
      ],
    });
    const regReadWrite = createToolRegistry({
      tools: [
        { name: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, handler: () => ({ ok: true }) },
        { name: "read_open_decisions", parameters: { type: "object", properties: {} }, handler: () => ({ ok: true }) },
        { name: "update_decision", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, handler: () => ({ ok: true }) },
      ],
    });
    const subsetScope = { workspaceRoot: root, namespace: "main", sessionId: "subset-test", profile: "main", delegated: false };
    const roCat = bindCatalog(regReadOnly, discovery, false, null, subsetScope);
    const rwCat = bindCatalog(regReadWrite, discovery, false, null, subsetScope);
    expect(roCat.eligibilityFingerprint).not.toBe(rwCat.eligibilityFingerprint);
    roCat.search({ query: "decisions" });
    // Read-write registry does NOT inherit the read-only scope's preference!
    expect(bindCatalog(regReadWrite, discovery, false, null, subsetScope).loadedModules()).toEqual([]);

    // Removed bindings (registry without mcp binding) strip ineligible modules cleanly.
    const unbound = bindCatalog(registry, discovery, false, null, baseScope);
    expect(unbound.snapshot().has("mcp__call_tool")).toBe(false);

    // Restricted toolModules isolates scope and never leaks disallowed modules.
    const restricted = bindCatalog(tools, { ...discovery, toolModules: ["core", "history"] }, false, null, baseScope);
    expect(restricted.snapshot().has("missions__create")).toBe(false);
    expect(restricted.snapshot().has("mcp__call_tool")).toBe(false);

    // Direct managed assignment (delegated=true) after unrestricted task does NOT inherit unrestricted prefs.
    const delegatedTools = fixture("ucode", { directStep: true }).tools;
    const ucodeScope = { workspaceRoot: root, namespace: "ucode", sessionId: "sess-ucode", profile: "ucode", delegated: false };
    const ucodeUnrestricted = bindCatalog(fixture("ucode").tools, discovery, false, null, ucodeScope);
    ucodeUnrestricted.search({ query: "plans" });
    expect(ucodeUnrestricted.snapshot().has("plans__create_graph")).toBe(true);

    const managed = bindCatalog(delegatedTools, discovery, false, null, { ...ucodeScope, delegated: true });
    expect(managed.snapshot().has("plans__create_graph")).toBe(false);
    expect(managed.snapshot().has("tasks__start")).toBe(false);

    // Independent task following managed assignment restores its own unrestricted scope cleanly.
    const independentAgain = bindCatalog(fixture("ucode").tools, discovery, false, null, ucodeScope);
    expect(independentAgain.snapshot().has("plans__create_graph")).toBe(true);

    // Deleting the ucode session removes its catalog-prefs file so recreating the same session ID starts clean.
    const ucodePrefStore = createCatalogDiscoveryStore({ workspaceRoot: root, namespace: "ucode", sessionId: "sess-ucode" });
    expect(fs.existsSync(ucodePrefStore.filePath)).toBe(true);
    expect(deleteSessionData(root, "sess-ucode").ok).toBe(true);
    expect(fs.existsSync(ucodePrefStore.filePath)).toBe(false);
    expect(bindCatalog(fixture("ucode").tools, discovery, false, null, ucodeScope).loadedModules()).toEqual([]);

    // Corrupted/malformed prefs file fails closed without throwing.
    const store = createCatalogDiscoveryStore({ workspaceRoot: root, namespace: "main", sessionId: "sess-1234" });
    expect(fs.existsSync(store.filePath)).toBe(true);
    fs.writeFileSync(store.filePath, "{corrupt json", "utf8");
    const recovered = bindCatalog(tools, discovery, false, null, baseScope);
    expect(recovered.loadedModules()).toEqual([]);

    // Malformed checkpoint module entries are ignored safely; unsupported checkpoint versions throw.
    const withBadCheckpoint = bindCatalog(tools, discovery, true, {
      toolCatalog: { version: 2, mode: "discover", loaded: ["missions", 42, null, "nonexistent_mod", "missions"] },
    });
    expect(withBadCheckpoint.loadedModules()).toEqual(["missions"]);
    expect(() => bindCatalog(tools, discovery, true, { toolCatalog: { version: 99, mode: "discover", loaded: [] } })).toThrow();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
