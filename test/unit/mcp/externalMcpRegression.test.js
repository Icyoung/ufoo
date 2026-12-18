"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const {
  ListToolsRequestSchema, ListResourcesRequestSchema, ListPromptsRequestSchema, CallToolRequestSchema,
} = require("@modelcontextprotocol/sdk/types.js");
const {
  createExternalMcpManager, formatCallToolResult, globalMcpConfigPath, projectMcpConfigPath,
  saveScopedMcpServer, toggleScopedMcpServer, removeScopedMcpServer, importScopedMcpServers,
  resolveEffectiveMcpServers,
} = require("../../../src/runtime/mcp");
const { loadArtifact } = require("../../../src/code/context/artifacts");
const { createCommandExecutor } = require("../../../src/app/chat/commandExecutor");

const originalPath = process.env.UFOO_GLOBAL_MCP_CONFIG_PATH;
let base, a, b, manager, server;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-check-"));
  a = path.join(base, "a");
  b = path.join(base, "b");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  process.env.UFOO_GLOBAL_MCP_CONFIG_PATH = path.join(base, "global.json");
});

afterEach(async () => {
  await manager?.disconnectAll();
  await server?.close();
  server = manager = undefined;
  if (originalPath === undefined) delete process.env.UFOO_GLOBAL_MCP_CONFIG_PATH;
  else process.env.UFOO_GLOBAL_MCP_CONFIG_PATH = originalPath;
  fs.rmSync(base, { recursive: true, force: true });
});

async function connectSdk(capabilities) {
  saveScopedMcpServer("project", a, { id: "demo", command: "demo" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  server = new Server({ name: "fixture", version: "1" }, { capabilities });
  await server.connect(serverTransport);
  manager = createExternalMcpManager({
    createConnection: () => ({
      client: new Client({ name: "fixture-client", version: "1" }),
      transport: clientTransport,
    }),
  });
}

const tool = name => ({ name, inputSchema: { type: "object" } });

test("cancelled and expired calls never dispatch, even on a warm SDK connection", async () => {
  await connectSdk({ tools: {} });
  const execute = jest.fn(async () => ({ content: [] }));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool("update")] }));
  server.setRequestHandler(CallToolRequestSchema, execute);
  const signal = AbortSignal.abort();
  expect(await manager.callTool(a, "demo", "update", {}, { signal })).toMatchObject({ code: "cancelled" });
  await manager.listTools(a, "demo");
  expect(await manager.callTool(a, "demo", "update", {}, { signal })).toMatchObject({ code: "cancelled" });
  expect(await manager.callTool(a, "demo", "update", {}, { deadlineMs: Date.now() - 1 }))
    .toMatchObject({ code: "mcp_timeout" });
  expect(execute).not.toHaveBeenCalled();
});

test("the SDK passes cancellation through to the running server handler", async () => {
  await connectSdk({ tools: {} });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool("slow")] }));
  const controller = new AbortController();
  let stopped;
  const cancelled = new Promise(resolve => { stopped = resolve; });
  server.setRequestHandler(CallToolRequestSchema, async (_req, extra) => {
    extra.signal.addEventListener("abort", () => stopped(true), { once: true });
    controller.abort();
    await cancelled;
    return { content: [] };
  });
  const result = await manager.callTool(a, "demo", "slow", {}, { signal: controller.signal });
  expect(result).toMatchObject({ ok: false, code: "cancelled" });
  await expect(cancelled).resolves.toBe(true);
});

test("deadline includes discovery and cancels it before tools/call", async () => {
  saveScopedMcpServer("project", a, { id: "demo", command: "demo" });
  const callTool = jest.fn();
  let discovery;
  manager = createExternalMcpManager({ createConnection: () => ({ client: {
    async connect() {},
    listTools(_params, options) {
      discovery = options;
      return new Promise(() => {});
    },
    callTool,
  } }) });
  const result = await manager.callTool(a, "demo", "slow", {}, { deadlineMs: Date.now() + 150 });
  expect(result.code).toBe("mcp_timeout");
  expect(discovery.timeout).toBeLessThanOrEqual(150);
  expect(discovery.signal.aborted).toBe(true);
  expect(callTool).not.toHaveBeenCalled();
});

test("all pages are visible in probes and a second-page tool can be called", async () => {
  await connectSdk({ tools: {}, resources: {}, prompts: {} });
  server.setRequestHandler(ListToolsRequestSchema, async req => req.params?.cursor
    ? { tools: [tool("last")] } : { tools: [tool("first")], nextCursor: "next" });
  server.setRequestHandler(ListResourcesRequestSchema, async req => req.params?.cursor
    ? { resources: [{ name: "doc", uri: "memo://doc" }] } : { resources: [], nextCursor: "next" });
  server.setRequestHandler(ListPromptsRequestSchema, async req => req.params?.cursor
    ? { prompts: [{ name: "greet" }] } : { prompts: [], nextCursor: "next" });
  server.setRequestHandler(CallToolRequestSchema, async req => ({ content: [{ type: "text", text: req.params.name }] }));
  const probe = await manager.probeServer(a, "demo");
  expect(probe).toMatchObject({
    ok: true, tools: [{ name: "first" }, { name: "last" }],
    resources: [{ name: "doc" }], prompts: [{ name: "greet" }],
  });
  expect(await manager.callTool(a, "demo", "last")).toMatchObject({ ok: true, text: "last" });
  expect((await manager.listResources(a, "demo")).resources).toHaveLength(1);
  expect((await manager.listPrompts(a, "demo")).prompts).toHaveLength(1);
});

test("resource-only servers are healthy and repeated cursors fail without looping", async () => {
  await connectSdk({ resources: {} });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ name: "doc", uri: "memo://doc" }] }));
  expect(await manager.probeServer(a, "demo")).toMatchObject({
    ok: true, tools: [], resources: [{ name: "doc" }], prompts: [],
  });
  expect(await manager.listPrompts(a, "demo")).toMatchObject({ unsupported: true });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [], nextCursor: "same" }));
  expect(await manager.listResources(a, "demo")).toMatchObject({ ok: false, error: expect.stringMatching(/Repeated/) });
});

test("metadata and invalidation follow workspace, scope and fingerprint", async () => {
  const config = { id: "demo", command: "demo" };
  saveScopedMcpServer("global", "", config);
  const closed = [];
  manager = createExternalMcpManager({ createConnection: ({ workspaceRoot, server: definition }) => ({ client: {
    async connect() {},
    async listTools() { return { tools: [tool(path.basename(workspaceRoot))] }; },
    async close() { closed.push([workspaceRoot, definition.effectiveScope]); },
  } }) });
  const cached = root => manager.listServers(root).servers[0].cachedTools.map(t => t.name);
  await manager.listTools(a, "demo");
  expect(cached(b)).toEqual([]);
  await manager.listTools(b, "demo");
  expect(cached(a)).toEqual(["a"]);
  saveScopedMcpServer("project", a, config);
  expect(cached(a)).toEqual([]);
  await manager.listTools(a, "demo");
  await manager.invalidateServer(a, "demo", "project");
  expect(closed).toEqual([[a, "project"]]);
  expect(cached(a)).toEqual([]);
  expect(cached(b)).toEqual(["b"]);
  await manager.listTools(a, "demo");
  await manager.invalidateServer(a, "demo", "global");
  expect(closed).toEqual([[a, "project"], [a, "global"], [b, "global"]]);
  expect(cached(a)).toEqual(["a"]);
  expect(cached(b)).toEqual([]);
  saveScopedMcpServer("project", a, { ...config, command: "changed" });
  expect(cached(a)).toEqual([]);
});

test.each(["servers", "mcpServers"])("preserves unrelated opaque records and %s envelope across all edits", key => {
  const file = globalMcpConfigPath();
  const opaque = { type: "future", settings: { custom: 42 } };
  const doc = { version: 3, extra: true, [key]: { future: opaque, ok: { command: "demo", custom: true, disabled: true } } };
  fs.writeFileSync(file, JSON.stringify(doc));
  saveScopedMcpServer("global", "", { id: "new", command: "demo" });
  toggleScopedMcpServer("global", "", "ok", true);
  importScopedMcpServers("global", "", { added: { command: "demo" } });
  removeScopedMcpServer("global", "", "new");
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
    version: 3, extra: true, [key]: {
      future: opaque, ok: { command: "demo", enabled: true, custom: true },
      added: { transport: "stdio", command: "demo", enabled: true },
    },
  });
  expect(() => saveScopedMcpServer("global", "", { id: "future", command: "demo" }, { previousId: "ok" }))
    .toThrow(/already exists/);
  fs.writeFileSync(file, '{"mcpServers":[]}');
  expect(() => saveScopedMcpServer("global", "", { id: "test", command: "demo" })).toThrow(/Refusing/);
  expect(fs.readFileSync(file, "utf8")).toBe('{"mcpServers":[]}');
});

test("redacts structured, embedded, JSON text and persisted artifact copies", () => {
  const secret = "testSensitiveValue";
  const structuredContent = { nested: { apiKey: secret }, safe: "visible" };
  const result = formatCallToolResult({ structuredContent });
  expect(result.text).toContain("visible");
  expect(JSON.stringify(result)).not.toContain(secret);
  const large = formatCallToolResult({ content: [
    { type: "text", text: JSON.stringify(structuredContent) },
    { type: "resource", resource: { text: "Bearer " + secret } },
    { type: "text", text: "x".repeat(25000) },
  ] }, { workspaceRoot: a, sessionId: "check", serverId: "demo", toolName: "query", args: { token: secret } });
  expect(JSON.stringify(large)).not.toContain(secret);
  const artifact = loadArtifact(a, "check", large.artifactId);
  expect(artifact.ok).toBe(true);
  expect(JSON.stringify(artifact)).not.toContain(secret);
});

test("global chat follows the active project for both list and test", async () => {
  saveScopedMcpServer("global", "", { id: "demo", command: "global-demo" });
  saveScopedMcpServer("project", a, { id: "demo", command: "project-demo" });
  let active = b;
  const logs = [];
  const executor = createCommandExecutor({
    projectRoot: b, globalMode: true, getActiveProjectRoot: () => active,
    logMessage: (_, text) => logs.push(text),
  });
  await executor.handleMcpCommand(["list"]);
  expect(logs.join(" ")).toContain("global-demo");
  active = a;
  logs.length = 0;
  await executor.handleMcpCommand(["list"]);
  expect(logs.join(" ")).toContain("project-demo");
  expect(logs.join(" ")).not.toContain("global-demo");
  const mcp = require("../../../src/runtime/mcp");
  const probe = jest.spyOn(mcp, "probeExternalMcpServer").mockResolvedValue({ ok: true, tools: [] });
  try {
    await executor.handleMcpCommand(["test", "demo"]);
    expect(probe).toHaveBeenCalledWith(a, "demo");
  } finally {
    probe.mockRestore();
  }
});

test("binary preserves literal child flags and exits nonzero on failed JSON probe", () => {
  const cli = (...args) => spawnSync(process.execPath, [path.resolve(__dirname, "../../../bin/ufoo.js"), ...args],
    { cwd: a, encoding: "utf8", env: { ...process.env }, timeout: 10000 });
  const add = cli("mcp", "add", "demo", "--command", "demo", "--arg", "-g", "--", "--global", "--help");
  expect(add.status).toBe(0);
  expect(fs.existsSync(globalMcpConfigPath())).toBe(false);
  expect(fs.existsSync(projectMcpConfigPath(a))).toBe(true);
  expect(resolveEffectiveMcpServers(a).enabledServers[0].args).toEqual(["-g", "--global", "--help"]);
  const probe = cli("mcp", "test", "missing", "--json");
  expect(probe.status).toBe(1);
  expect(JSON.parse(probe.stdout)).toMatchObject({ ok: false, code: "mcp_server_not_found" });
}, 25000);
