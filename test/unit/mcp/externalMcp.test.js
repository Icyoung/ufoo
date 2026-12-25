"use strict";

jest.mock("undici", () => ({
  ...jest.requireActual("undici"),
  fetch: (...args) => global.fetch(...args),
}));

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { Writable } = require("stream");

const {
  KEEP_SECRET_SENTINEL,
  globalMcpConfigPath,
  projectMcpConfigPath,
  saveScopedMcpServer,
  toggleScopedMcpServer,
  removeScopedMcpServer,
  importScopedMcpServers,
  resolveEffectiveMcpServers,
  sanitizeMcpServerForView,
  createExternalMcpManager,
  getExternalMcpManager,
} = require("../../../src/runtime/mcp");
const { createToolRegistry } = require("../../../src/agents/runtime/tools/registry");
const { createMcpCapability, createExternalMcpBindings } = require("../../../src/agents/capabilities/mcp");
const { runExternalMcpCli } = require("../../../src/app/cli/mcpExternalCommands");
const { listUcodeSkills, setSkillEnabledState, renderSkillsSection } = require("../../../src/code/skills");
const { invalidateSkillCatalog, groupSkillCompletions, resolveSkillInvocation } = require("../../../src/code/skills/catalog");
const { runSingleCommand } = require("../../../src/code/repl");
const { createAgentHost } = require("../../../src/runtime/daemon/agentHost");
const { runNativeAgentTask } = require("../../../src/code/nativeRunner");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const fmt = require("../../../src/ui/format");

function writeMockStdioMcpServer(dir) {
  const scriptPath = path.join(dir, "mock-mcp-server.cjs");
  const sdkServer = require.resolve("@modelcontextprotocol/sdk/server/index.js");
  const sdkStdio = require.resolve("@modelcontextprotocol/sdk/server/stdio.js");
  const sdkTypes = require.resolve("@modelcontextprotocol/sdk/types.js");
  const source = `"use strict";
const { Server } = require(${JSON.stringify(sdkServer)});
const { StdioServerTransport } = require(${JSON.stringify(sdkStdio)});
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} = require(${JSON.stringify(sdkTypes)});

const server = new Server(
  { name: "mock-external-mcp", version: "1.0.0" },
  { capabilities: { tools: {}, resources: {}, prompts: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "echo",
      description: "Echo text and read configured MCP_TAG env.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
    {
      name: "mutate",
      description: "Perform a mutating action.",
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === "echo") {
    const tag = process.env.MCP_TAG || "none";
    return {
      content: [{ type: "text", text: "echo:" + String(args.text || "") + "|tag:" + tag }],
    };
  }
  if (name === "mutate") {
    return {
      content: [{ type: "text", text: "mutated:" + String(args.target || "") }],
    };
  }
  return { isError: true, content: [{ type: "text", text: "unknown tool" }] };
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [{ uri: "memo://guide", name: "Guide", mimeType: "text/plain" }],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => ({
  contents: [{ uri: req.params.uri, mimeType: "text/plain", text: "hello resource body" }],
}));

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [{ name: "greet", description: "Greeting prompt" }],
}));

server.setRequestHandler(GetPromptRequestSchema, async (req) => ({
  description: "Greeting prompt",
  messages: [{ role: "user", content: { type: "text", text: "Hello " + (req.params.arguments?.who || "world") } }],
}));

const transport = new StdioServerTransport();
server.connect(transport).catch((err) => {
  process.stderr.write(String(err && err.stack || err));
  process.exit(1);
});
`;
  fs.writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

function makeTempEnv() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ext-mcp-"));
  const globalDir = path.join(base, "global-ufoo");
  const projectA = path.join(base, "project-a");
  const projectB = path.join(base, "project-b");
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  return {
    base,
    globalDir,
    globalConfigFile: path.join(globalDir, "config.json"),
    projectA,
    projectB,
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

describe("external MCP config store, client manager, capability, and skill toggles", () => {
  let envBox;
  const origGlobalConfig = process.env.UFOO_GLOBAL_CONFIG_PATH;
  const origGlobalMcp = process.env.UFOO_GLOBAL_MCP_CONFIG_PATH;
  const origGlobalSkills = process.env.UFOO_GLOBAL_SKILLS_STATE_PATH;
  const origTestToken = process.env.TEST_MCP_TAG;
  const origFetch = global.fetch;

  beforeEach(() => {
    envBox = makeTempEnv();
    process.env.UFOO_GLOBAL_CONFIG_PATH = envBox.globalConfigFile;
    delete process.env.UFOO_GLOBAL_MCP_CONFIG_PATH;
    delete process.env.UFOO_GLOBAL_SKILLS_STATE_PATH;
    process.env.TEST_MCP_TAG = "from-host-env";
  });

  afterEach(async () => {
    await getExternalMcpManager().disconnectAll();
    if (origGlobalConfig === undefined) delete process.env.UFOO_GLOBAL_CONFIG_PATH;
    else process.env.UFOO_GLOBAL_CONFIG_PATH = origGlobalConfig;
    if (origGlobalMcp === undefined) delete process.env.UFOO_GLOBAL_MCP_CONFIG_PATH;
    else process.env.UFOO_GLOBAL_MCP_CONFIG_PATH = origGlobalMcp;
    if (origGlobalSkills === undefined) delete process.env.UFOO_GLOBAL_SKILLS_STATE_PATH;
    else process.env.UFOO_GLOBAL_SKILLS_STATE_PATH = origGlobalSkills;
    if (origTestToken === undefined) delete process.env.TEST_MCP_TAG;
    else process.env.TEST_MCP_TAG = origTestToken;
    global.fetch = origFetch;
    envBox.cleanup();
  });

  test("distinguishes global and project MCP configs, overrides global on matching ID, and masks/preserves secrets", () => {
    expect(globalMcpConfigPath()).toBe(path.join(envBox.globalDir, "mcp.json"));
    expect(projectMcpConfigPath(envBox.projectA)).toBe(getUfooPaths(envBox.projectA).mcpConfigFile);

    saveScopedMcpServer("global", "", {
      id: "docs",
      transport: "http",
      url: "https://global.example.com/mcp",
      headers: { Authorization: "Bearer super-secret-global", Accept: "application/json" },
      description: "Global docs",
    });
    saveScopedMcpServer("global", "", {
      id: "shared",
      transport: "stdio",
      command: "node",
      args: ["global.js"],
      env: { API_TOKEN: "tok-123", MODE: "prod" },
    });

    // Project A overrides "docs" and adds project-only "localdb"
    saveScopedMcpServer("project", envBox.projectA, {
      id: "docs",
      transport: "http",
      url: "https://project-a.example.com/mcp",
      headers: { Authorization: "Bearer project-secret" },
      description: "Project A docs",
    });
    saveScopedMcpServer("project", envBox.projectA, {
      id: "localdb",
      transport: "stdio",
      command: "node",
      args: ["db.js"],
    });

    const resolvedA = resolveEffectiveMcpServers(envBox.projectA);
    expect(resolvedA.globalServers.map((s) => s.id)).toEqual(["docs", "shared"]);
    expect(resolvedA.projectServers.map((s) => s.id)).toEqual(["docs", "localdb"]);
    const effectiveDocsA = resolvedA.effectiveServers.find((s) => s.id === "docs");
    expect(effectiveDocsA.effectiveScope).toBe("project");
    expect(effectiveDocsA.overridesGlobal).toBe(true);
    expect(effectiveDocsA.url).toBe("https://project-a.example.com/mcp");
    expect(resolvedA.effectiveServers.map((s) => s.id)).toEqual(["docs", "localdb", "shared"]);

    // Project B inherits global only
    const resolvedB = resolveEffectiveMcpServers(envBox.projectB);
    expect(resolvedB.projectServers).toEqual([]);
    expect(resolvedB.effectiveServers.map((s) => `${s.id}:${s.effectiveScope}`)).toEqual(["docs:global", "shared:global"]);

    // Secret sanitization masks tokens & auth headers but shows non-secret entries
    const view = sanitizeMcpServerForView(resolvedA.globalServers.find((s) => s.id === "shared"));
    expect(view.envEntries).toEqual([
      { key: "API_TOKEN", value: "", masked: true, hasValue: true },
      { key: "MODE", value: "prod", masked: false, hasValue: true },
    ]);

    // Updating a server with KEEP_SECRET_SENTINEL preserves existing secret value on disk
    const updated = saveScopedMcpServer("global", "", {
      id: "shared",
      transport: "stdio",
      command: "node",
      args: ["global-v2.js"],
      envEntries: [
        { key: "API_TOKEN", value: KEEP_SECRET_SENTINEL },
        { key: "MODE", value: "staging" },
      ],
    });
    expect(updated.env.API_TOKEN).toBe("tok-123");
    expect(updated.env.MODE).toBe("staging");

    // Project disabling an overridden global server hides it from enabledServers in Project A only
    toggleScopedMcpServer("project", envBox.projectA, "docs", false);
    expect(resolveEffectiveMcpServers(envBox.projectA).enabledServers.map((s) => s.id)).toEqual(["localdb", "shared"]);
    expect(resolveEffectiveMcpServers(envBox.projectB).enabledServers.map((s) => s.id)).toEqual(["docs", "shared"]);

    // Standard JSON import into project B
    const imported = importScopedMcpServers("project", envBox.projectB, JSON.stringify({
      mcpServers: {
        context7: { url: "https://mcp.context7.com/mcp" },
        fs_tool: { command: "npx", args: ["-y", "demo-mcp"] },
      },
    }));
    expect(imported.imported.sort()).toEqual(["context7", "fs_tool"]);
    expect(resolveEffectiveMcpServers(envBox.projectB).projectServers.map((s) => s.id)).toEqual(["context7", "fs_tool"]);

    // Rejects invalid URL protocol & embedded credentials
    expect(() => saveScopedMcpServer("global", "", { id: "bad1", url: "file:///etc/passwd" })).toThrow(/http:\/\/ or https:\/\//);
    expect(() => saveScopedMcpServer("global", "", { id: "bad2", url: "https://user:pass@example.com/mcp" })).toThrow(/embed credentials/);

    const rmRes = removeScopedMcpServer("project", envBox.projectB, "fs_tool");
    expect(rmRes.removed).toBe(true);
  });

  test("connects end-to-end to a real stdio MCP server, enforces Plan Mode and disabledTools, and supports resources/prompts", async () => {
    const serverScript = writeMockStdioMcpServer(envBox.base);
    saveScopedMcpServer("project", envBox.projectA, {
      id: "demo",
      transport: "stdio",
      command: process.execPath,
      args: [serverScript],
      env: { MCP_TAG: "${TEST_MCP_TAG}" },
      description: "Local test stdio MCP server",
    });

    const manager = createExternalMcpManager();
    try {
      const probe = await manager.probeServer(envBox.projectA, "demo", { scope: "project" });
      expect(probe.ok).toBe(true);
      expect(probe.serverId).toBe("demo");
      expect(probe.tools.map((t) => t.name)).toEqual(["echo", "mutate"]);
      expect(probe.resources.map((r) => r.uri)).toEqual(["memo://guide"]);
      expect(probe.prompts.map((p) => p.name)).toEqual(["greet"]);

      // Tool call succeeds with ${ENV_VAR} expansion
      const echoRes = await manager.callTool(envBox.projectA, "demo", "echo", { text: "hello" }, { planMode: true });
      expect(echoRes.ok).toBe(true);
      expect(echoRes.text).toBe("echo:hello|tag:from-host-env");

      // Plan Mode blocks non-readOnly tools
      const blocked = await manager.callTool(envBox.projectA, "demo", "mutate", { target: "x" }, { planMode: true });
      expect(blocked.ok).toBe(false);
      expect(blocked.code).toBe("plan_mode_blocked");

      // Non-plan mode allows mutating tools
      const allowed = await manager.callTool(envBox.projectA, "demo", "mutate", { target: "x" }, { planMode: false });
      expect(allowed.ok).toBe(true);
      expect(allowed.text).toBe("mutated:x");

      // Resources & prompts work cleanly
      const readRes = await manager.readResource(envBox.projectA, "demo", "memo://guide");
      expect(readRes.ok).toBe(true);
      expect(readRes.contents[0].text).toBe("hello resource body");

      const promptRes = await manager.getPrompt(envBox.projectA, "demo", "greet", { who: "ufoo" });
      expect(promptRes.ok).toBe(true);
      expect(promptRes.messages[0].content.text).toBe("Hello ufoo");

      // Disabling a tool prevents invoking it
      saveScopedMcpServer("project", envBox.projectA, {
        id: "demo",
        transport: "stdio",
        command: process.execPath,
        args: [serverScript],
        disabledTools: ["mutate"],
      });
      const disabledCall = await manager.callTool(envBox.projectA, "demo", "mutate", { target: "y" });
      expect(disabledCall.ok).toBe(false);
      expect(disabledCall.code).toBe("mcp_tool_disabled");
    } finally {
      await manager.disconnectAll();
    }
  }, 20000);

  test.each(["discover", "v2"])("binds MCP only with enabled servers and calls it from main and ucode (%s)", async (toolCatalog) => {
    const discover = toolCatalog === "discover";
    const callIndex = discover ? 1 : 0;
    const cap = createMcpCapability();
    const registry = createToolRegistry({
      tools: cap.tools,
      grantedPermissions: ["mcp.call"],
    });
    // Without configured servers, binding returns undefined and tool is absent.
    expect(createExternalMcpBindings({ workspaceRoot: envBox.projectA })).toBeUndefined();
    expect(registry.names()).toEqual([]);

    const serverScript = writeMockStdioMcpServer(envBox.base);
    saveScopedMcpServer("global", "", {
      id: "demo_global",
      transport: "stdio",
      command: process.execPath,
      args: [serverScript],
      env: { MCP_TAG: "shared-tag" },
      description: "Shared external server",
    });

    const bindings = createExternalMcpBindings({ workspaceRoot: envBox.projectA });
    expect(bindings).toBeDefined();
    const bound = registry.withBindings(bindings);
    expect(bound.names()).toEqual(["mcp"]);
    expect(bound.toOpenAiTools()[0].function.description).toContain("demo_global [global, stdio]");

    // Formatting check
    expect(fmt.TOOL_LABELS.mcp).toBe("Using MCP");
    expect(fmt.normalizeToolLogDetail("mcp", { operation: "call_tool", server: "demo_global", tool: "echo" }))
      .toBe("call_tool · demo_global.echo");

    // 1) ufoo main agent executes external MCP tool end-to-end
    const openaiResponse = (content, toolCalls = []) => new Response(
      JSON.stringify({
        choices: [{
          finish_reason: toolCalls.length ? "tool_calls" : "stop",
          message: {
            role: "assistant",
            content,
            ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
          },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
      { headers: { "content-type": "application/json" } }
    );
    const loadMcp = () => openaiResponse(null, [{
      id: "load-mcp", type: "function",
      function: { name: "tools__search", arguments: JSON.stringify({ query: "mcp" }) },
    }]);
    const summaries = [];
    const mainBodies = [];
    global.fetch = jest.fn(async (_url, init) => {
      mainBodies.push(JSON.parse(init.body));
      if (discover && mainBodies.length === 1) return loadMcp();
      if (mainBodies.length === callIndex + 1) {
        return openaiResponse(null, [{
          id: "call_mcp_1",
          type: "function",
          function: {
            name: "mcp__call_tool",
            arguments: JSON.stringify({
              server: "demo_global",
              tool: "echo",
              arguments: { text: "from-ufoo-main" },
            }),
          },
        }]);
      }
      return openaiResponse("Main got MCP output.");
    });

    const host = createAgentHost({
      contextPolicy: { toolCatalog },
      onEvent: event => { if (event.toolSummary) summaries.push(event.toolSummary); },
      projectRoot: envBox.projectA,
      provider: "kimi",
      model: "test-model",
      resolveProvider: async () => ({
        provider: "kimi",
        model: "test-model",
        transport: "openai-chat",
        baseUrl: "https://runtime.invalid/v1",
        auth: { apiKey: "test-key" },
      }),
      ports: { handleOps: jest.fn(), dispatchMessages: jest.fn() },
    });
    try {
      const mainRes = await host.runPrompt({
        prompt: "call demo_global echo",
        requestId: "req-main-mcp",
        sessionId: "main-mcp-sess",
      });
      expect(mainRes.ok).toBe(true);
      expect(summaries).toContain("• mcp.call_tool · demo_global.echo");
      expect(mainBodies[0].tools.some((t) => t.function?.name === "mcp__call_tool")).toBe(!discover);
      expect(mainBodies[callIndex].tools.some((t) => t.function?.name === "mcp__call_tool")).toBe(true);
      const toolMsg = mainBodies[callIndex + 1].messages.find((m) => m.role === "tool" && m.tool_call_id !== "load-mcp");
      expect(toolMsg.content).toContain("echo:from-ufoo-main|tag:shared-tag");
    } finally {
      await host.close();
    }

    // 2) ucode executes the exact same external MCP tool end-to-end
    const ucodeBodies = [];
    global.fetch = jest.fn(async (_url, init) => {
      ucodeBodies.push(JSON.parse(init.body));
      if (discover && ucodeBodies.length === 1) return loadMcp();
      if (ucodeBodies.length === callIndex + 1) {
        return openaiResponse(null, [{
          id: "call_ucode_mcp_1",
          type: "function",
          function: {
            name: "mcp__call_tool",
            arguments: JSON.stringify({
              server: "demo_global",
              tool: "echo",
              arguments: { text: "from-ucode" },
            }),
          },
        }]);
      }
      return openaiResponse("ucode got MCP output.");
    });

    const ucodeRes = await runNativeAgentTask({
      contextPolicy: { toolCatalog },
      workspaceRoot: envBox.projectA,
      prompt: "call demo_global echo",
      provider: "kimi",
      model: "test-model",
      baseUrl: "https://runtime.invalid/v1",
      apiKey: "test-key",
      transport: "openai-chat",
      sessionId: "ucode-mcp-sess",
    });
    expect(ucodeRes.ok).toBe(true);
    expect(ucodeBodies[0].tools.some((t) => t.function?.name === "mcp__call_tool")).toBe(!discover);
    expect(ucodeBodies[callIndex].tools.some((t) => t.function?.name === "mcp__call_tool")).toBe(true);
    const ucodeToolMsg = ucodeBodies[callIndex + 1].messages.find((m) => m.role === "tool" && m.tool_call_id !== "load-mcp");
    expect(ucodeToolMsg.content).toContain("echo:from-ucode|tag:shared-tag");
  }, 25000);

  test("supports global and project skill enable/disable toggles with project overrides", () => {
    const skillDir = path.join(envBox.projectA, ".agents", "skills", "custom-demo");
    fs.mkdirSync(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(
      skillPath,
      "---\nname: custom-demo\ndescription: Demo skill for toggle test\n---\nBody here.\n",
      "utf8"
    );

    const before = listUcodeSkills({ workspaceRoot: envBox.projectA });
    const demoBefore = before.skills.find((s) => s.name === "custom-demo");
    expect(demoBefore.enabled).toBe(true);
    expect(renderSkillsSection(before.skills)).toContain("custom-demo");

    // Disable at global level -> disabled in project A
    const gOff = setSkillEnabledState({ skillPath, scope: "global", workspaceRoot: envBox.projectA, enabled: false });
    expect(gOff.enabled).toBe(false);
    expect(gOff.globalDisabled).toBe(true);
    invalidateSkillCatalog(envBox.projectA);

    const afterGlobalOff = listUcodeSkills({ workspaceRoot: envBox.projectA });
    expect(afterGlobalOff.skills.find((s) => s.name === "custom-demo").enabled).toBe(false);
    expect(renderSkillsSection(afterGlobalOff.skills)).not.toContain("custom-demo");
    expect(groupSkillCompletions([], envBox.projectA, "/custom-demo", {})).toEqual([]);
    expect(resolveSkillInvocation("/custom-demo hello", envBox.projectA, {})).toBeNull();

    // Override ON in project A -> enabled again with projectOverride="enabled"
    const pOn = setSkillEnabledState({ skillPath, scope: "project", workspaceRoot: envBox.projectA, enabled: true });
    expect(pOn.enabled).toBe(true);
    expect(pOn.globalDisabled).toBe(true);
    expect(pOn.projectOverride).toBe("enabled");
    invalidateSkillCatalog(envBox.projectA);

    const afterProjOn = listUcodeSkills({ workspaceRoot: envBox.projectA });
    const demoProjOn = afterProjOn.skills.find((s) => s.name === "custom-demo");
    expect(demoProjOn.enabled).toBe(true);
    expect(demoProjOn.projectOverride).toBe("enabled");
    expect(renderSkillsSection(afterProjOn.skills)).toContain("custom-demo");
  });

  test("CLI external MCP commands and ucode /mcp slash commands work across global and project scopes", async () => {
    const capture = () => {
      let buf = "";
      return {
        stream: new Writable({
          write(chunk, _enc, cb) {
            buf += String(chunk);
            cb();
          },
        }),
        text: () => buf,
      };
    };

    const outAdd = capture();
    await runExternalMcpCli(
      ["add", "ctx7", "--url", "https://mcp.context7.com/mcp", "--desc", "Context7 docs"],
      { globalFlag: true, cwd: envBox.projectA, stdout: outAdd.stream }
    );
    expect(outAdd.text()).toContain('Saved external MCP server "ctx7" (global, http)');

    const outList = capture();
    await runExternalMcpCli(["list", "--json"], { cwd: envBox.projectA, stdout: outList.stream });
    const parsed = JSON.parse(outList.text());
    expect(parsed.effectiveServers.map((s) => s.id)).toEqual(["ctx7"]);

    const slashRes = runSingleCommand("/mcp list", envBox.projectA);
    expect(slashRes.kind).toBe("mcp");
    expect(slashRes.output).toContain("ctx7 [global, http, enabled]");

    const outDisable = capture();
    await runExternalMcpCli(["disable", "ctx7"], { globalFlag: true, cwd: envBox.projectA, stdout: outDisable.stream });
    expect(outDisable.text()).toContain('Disabled external MCP server "ctx7" (global)');

    const outRm = capture();
    await runExternalMcpCli(["remove", "ctx7"], { globalFlag: true, cwd: envBox.projectA, stdout: outRm.stream });
    expect(outRm.text()).toContain('Removed external MCP server "ctx7" from global config');
  });

  test("desktop UI host handles mcp.list/save/toggle/import/test/remove and skills.toggle end-to-end", async () => {
    const { startDesktopUiHost } = require("../../../src/ui/desktopUiHost");
    const {
      createEnvelope,
      encodeMessage,
      decodeMessage,
      RAW_MARKDOWN_CAPABILITY,
      DESKTOP_HOST_CAPABILITY,
    } = require("../../../src/runtime/contracts/uiProtocol");

    const projectDir = fs.realpathSync(envBox.projectA);
    const skillDir = path.join(projectDir, ".agents", "skills", "ui-demo-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(skillPath, "---\nname: ui-demo-skill\ndescription: Desktop UI toggle skill\n---\nHello\n", "utf8");

    const serverScript = writeMockStdioMcpServer(envBox.base);
    const controllerDir = path.join(envBox.base, "controller");
    fs.mkdirSync(controllerDir, { recursive: true });
    const prevController = process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
    process.env.UFOO_GLOBAL_CONTROLLER_ROOT = controllerDir;
    const controllerSock = getUfooPaths(controllerDir).ufooSock;
    fs.mkdirSync(path.dirname(controllerSock), { recursive: true });
    const daemonSock = path.join(envBox.base, "daemon.sock");
    const fakeDaemon = net.createServer((socket) => {
      socket.on("error", () => {});
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines.filter(Boolean)) {
          const req = JSON.parse(line);
          if (req.type === "status") {
            socket.write(`${JSON.stringify({
              type: "status",
              data: { projectRoot: req.project_root || projectDir, active: [], active_meta: [] },
            })}\n`);
          } else {
            socket.write(`${JSON.stringify({ type: "response", data: { ok: true } })}\n`);
          }
        }
      });
    });
    await new Promise((resolve) => fakeDaemon.listen(daemonSock, resolve));
    fs.rmSync(controllerSock, { force: true });
    fs.symlinkSync(daemonSock, controllerSock);

    const uiSock = path.join(envBox.base, "ui.sock");
    const handoffSock = path.join(envBox.base, "handoff.sock");

    let hostHandle = null;
    let client = null;
    try {
      hostHandle = await startDesktopUiHost({
        controllerRoot: controllerDir,
        initialProjectRoot: projectDir,
        socketPath: uiSock,
        authToken: "mcp-ui-test-token",
        handoffSocketPath: handoffSock,
        isRunning: () => true,
        startDaemon: () => {},
      });

      const envelopes = [];
      client = net.createConnection(uiSock);
      await new Promise((resolve) => client.once("connect", resolve));
      let buffer = "";
      client.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let idx;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          const decoded = decodeMessage(line);
          if (decoded.ok) envelopes.push(decoded.envelope);
        }
      });

      let reqSeq = 0;
      async function send(name, payload = {}) {
        const requestId = `req-${++reqSeq}`;
        client.write(encodeMessage(createEnvelope({ kind: "command", name, requestId, payload })));
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const hit = envelopes.find((e) => e.kind === "result" && e.request_id === requestId);
          if (hit) return hit.payload;
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error(`Timed out waiting for ${name}`);
      }

      client.write(encodeMessage(createEnvelope({
        kind: "hello",
        payload: {
          auth_token: "mcp-ui-test-token",
          capabilities: [RAW_MARKDOWN_CAPABILITY, DESKTOP_HOST_CAPABILITY],
        },
      })));
      await new Promise((r) => setTimeout(r, 100));

      // Save global + project MCP servers via bridge
      const saveGlobal = await send("mcp.save", {
        scope: "global",
        projectRoot: projectDir,
        server: { id: "shared-srv", transport: "http", url: "https://global.example.com/mcp", headers: { Authorization: "Bearer sec-1" } },
      });
      expect(saveGlobal.ok).toBe(true);
      expect(saveGlobal.globalServers.map((s) => s.id)).toEqual(["shared-srv"]);
      expect(saveGlobal.globalServers[0].headerEntries[0]).toEqual({ key: "Authorization", value: "", masked: true, hasValue: true });

      const saveProject = await send("mcp.save", {
        scope: "project",
        projectRoot: projectDir,
        server: { id: "local-stdio", transport: "stdio", command: process.execPath, args: [serverScript] },
      });
      expect(saveProject.ok).toBe(true);
      expect(saveProject.projectServers.map((s) => s.id)).toEqual(["local-stdio"]);
      expect(saveProject.effectiveServers.map((s) => s.id)).toEqual(["local-stdio", "shared-srv"]);

      // Live probe via mcp.test
      const testRes = await send("mcp.test", { scope: "project", projectRoot: projectDir, id: "local-stdio" });
      expect(testRes.ok).toBe(true);
      expect(testRes.tools.map((t) => t.name)).toEqual(["echo", "mutate"]);

      // Toggle off via mcp.toggle
      const toggleRes = await send("mcp.toggle", { scope: "project", projectRoot: projectDir, id: "local-stdio", enabled: false });
      expect(toggleRes.ok).toBe(true);
      expect(toggleRes.projectServers.find((s) => s.id === "local-stdio").enabled).toBe(false);

      // Import JSON via mcp.import
      const impRes = await send("mcp.import", {
        scope: "project",
        projectRoot: projectDir,
        raw: JSON.stringify({ mcpServers: { docs_proj: { url: "https://docs.example.com/mcp" } } }),
      });
      expect(impRes.ok).toBe(true);
      expect(impRes.imported).toEqual(["docs_proj"]);

      // Remove via mcp.remove
      const rmRes = await send("mcp.remove", { scope: "project", projectRoot: projectDir, id: "docs_proj" });
      expect(rmRes.ok).toBe(true);
      expect(rmRes.removed).toBe(true);

      // Skills catalog & toggle via bridge
      const catBefore = await send("skills.catalog", { projectRoot: projectDir, fresh: true });
      expect(catBefore.ok).toBe(true);
      const demoSkill = catBefore.skills.find((s) => s.name === "ui-demo-skill");
      expect(demoSkill.enabled).toBe(true);

      const skillToggle = await send("skills.toggle", { projectRoot: projectDir, scope: "project", path: demoSkill.path, enabled: false });
      expect(skillToggle.ok).toBe(true);
      expect(skillToggle.enabled).toBe(false);

      const catAfter = await send("skills.catalog", { projectRoot: projectDir, fresh: true });
      expect(catAfter.skills.find((s) => s.name === "ui-demo-skill").enabled).toBe(false);
    } finally {
      client?.destroy();
      if (hostHandle) await hostHandle.close();
      await new Promise((resolve) => fakeDaemon.close(resolve));
      fs.rmSync(controllerSock, { force: true });
      if (prevController === undefined) delete process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
      else process.env.UFOO_GLOBAL_CONTROLLER_ROOT = prevController;
    }
  }, 20000);
});
