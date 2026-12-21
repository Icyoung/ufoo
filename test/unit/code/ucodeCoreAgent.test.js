const fs = require("fs");
const os = require("os");
const path = require("path");

jest.mock("../../../src/config", () => {
  const actual = jest.requireActual("../../../src/config");
  const emptyUcode = { ucodeProvider: "", ucodeModel: "", ucodeBaseUrl: "", ucodeApiKey: "", ucodeAgentDir: "" };
  return {
    ...actual,
    loadGlobalUcodeConfig: () => emptyUcode,
    saveGlobalUcodeConfig: jest.fn(),
    loadConfig: (projectRoot) => {
      try {
        const _fs = require("fs");
        const _path = require("path");
        const raw = JSON.parse(_fs.readFileSync(_path.join(projectRoot, ".ufoo", "config.json"), "utf8"));
        return { ...raw, ...emptyUcode };
      } catch { return { ...emptyUcode }; }
    },
  };
});

jest.mock("../../../src/code/nativeRunner", () => {
  const actual = jest.requireActual("../../../src/code/nativeRunner");
  return {
    ...actual,
    runNativeAgentTask: jest.fn(async () => ({
      ok: true,
      output: "implemented",
      sessionId: "sess-1",
      turnItems: [{ role: "assistant", content: "implemented" }],
    })),
  };
});

const { runNativeAgentTask } = require("../../../src/code/nativeRunner");
const {
  runUcodeCoreAgent,
  runSingleCommand,
  runNaturalLanguageTask,
  dismissWorkerQuestion,
  formatNlResult,
  normalizeToolLogEvent,
  isProjectAnalysisTask,
  resolvePlannerProvider,
  extractJsonSummary,
  enrichNativeError,
  resolveNlTaskTimeoutMs,
  resolveUcodeProviderModel,
  persistSessionState,
  resumeSessionState,
  parseBusCheckOutput,
  extractBusMessageTask,
  runUbusCommand,
  runShellCapture,
  readTextOrFile,
  stripAnsi,
  busCheckOutputIndicatesPending,
  resolvePendingQueueFile,
  countPendingQueueLines,
  getPendingBusCount,
  drainJsonlFile,
  extractTaskFromBusEvent,
  shouldAutoConsumeBus,
  parseAgentArgs,
  resolveUfooProjectRoot,
  extractAgentNickname,
  buildNlFallbackSummary,
  buildNlContext,
  stripSkillBlocksFromMessages,
} = require("../../../src/code/agent");

describe("ucode core agent nl path", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("retiring an assigned question persists a cancellation tool result without a model turn", () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-dismiss-worker-"));
    try {
      const state = { workspaceRoot, sessionId: "worker-question", provider: "openai", model: "gpt-test",
        executionState: { pendingUserInteraction: { id: "question", workerAssignment: { executionId: "run" },
          resume: { transport: "openai-chat", call: { source: { id: "ask-1" } } } } } };
      expect(dismissWorkerQuestion(state, "another")).toBe(false);
      expect(dismissWorkerQuestion(state, "run")).toBe(true);
      expect(dismissWorkerQuestion(state, "run")).toBe(false);
      expect(state.executionState.pendingUserInteraction).toBeNull();
      expect(state.nlMessages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "ask-1" });
      expect(JSON.parse(state.nlMessages.at(-1).content).cancelled).toBe(true);
      expect(runNativeAgentTask).not.toHaveBeenCalled();
    } finally { fs.rmSync(workspaceRoot, { recursive: true, force: true }); }
  });

  test("delegation protocol bullets never create a second diagnosis and repair cycle", async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-direct-worker-"));
    runNativeAgentTask.mockResolvedValueOnce({ ok: true, output: "完成", turnItems: [{ role: "assistant", content: "完成" }] });
    try {
      const state = { workspaceRoot, provider: "openai", model: "gpt-test" };
      await runNaturalLanguageTask("Fix a price label.\n- Work on this file\n- Report the check", state,
        { runtimeContext: { requestKind: "worker-task", taskId: "fix" } });
      expect(state.lastRouteDecision).toMatchObject({ upgrade: false, reason: "forced_direct" });
      expect(runNativeAgentTask).toHaveBeenCalledTimes(1);
      const { systemPrompt } = runNativeAgentTask.mock.calls[0][0];
      expect(systemPrompt).toContain("The internal runner sends start");
      expect(systemPrompt).not.toContain("ufoo report start|progress|done|error");
    } finally { fs.rmSync(workspaceRoot, { recursive: true, force: true }); }
  });

  test.each([
    { label: "default", configured: undefined, explicit: undefined, expected: 43200000 },
    { label: "environment", configured: "600000", explicit: undefined, expected: 600000 },
    { label: "CLI", configured: "600000", explicit: 900000, expected: 900000 },
  ])("complex Chinese handoff keeps the $label timeout through automatic decomposition", async ({ configured, explicit, expected }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-handoff-timeout-"));
    const previousRunner = runNativeAgentTask.getMockImplementation();
    const previous = process.env.UFOO_UCODE_TASK_TIMEOUT_MS;
    if (configured === undefined) delete process.env.UFOO_UCODE_TASK_TIMEOUT_MS;
    else process.env.UFOO_UCODE_TASK_TIMEOUT_MS = configured;
    let now = 1000000;
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    runNativeAgentTask.mockImplementation(async ({ timeoutMs }) => {
      now += 121000;
      return timeoutMs < 121000
        ? { ok: false, error: `agent timeout (${timeoutMs}ms)` }
        : { ok: true, output: "验证完成", turnItems: [{ role: "assistant", content: "验证完成" }] };
    });
    try {
      const state = { workspaceRoot: root, provider: "openai", model: "gpt-test", timeoutMs: explicit };
      const result = await runNaturalLanguageTask(
        "继续完成交易推荐需求并保留已有修改；请求、缓存和页面状态按完整币对隔离；检查接口与模型的一致性并运行回归测试。",
        state,
      );
      expect(state.lastRouteDecision).toMatchObject({ upgrade: true, reason: "multi_clause_objectives" });
      expect(runNativeAgentTask).toHaveBeenCalledTimes(1);
      expect(runNativeAgentTask.mock.calls[0][0].timeoutMs).toBe(expected);
      expect(result.ok).toBe(true);
      expect(state.nlMessages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "assistant", content: "验证完成" }),
      ]));
    } finally {
      clock.mockRestore();
      runNativeAgentTask.mockImplementation(previousRunner);
      if (previous === undefined) delete process.env.UFOO_UCODE_TASK_TIMEOUT_MS;
      else process.env.UFOO_UCODE_TASK_TIMEOUT_MS = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("runSingleCommand routes free-form text to nl task path", () => {
    const result = runSingleCommand("please refactor src/app.js", process.cwd());
    expect(result.kind).toBe("nl");
    expect(result.task).toContain("refactor");
  });

  test("runSingleCommand includes tool metadata for core tool runs", () => {
    const result = runSingleCommand("tool read {\"path\":\"src/code/tui.js\"}", process.cwd());
    expect(result.kind).toBe("tool");
    expect(result.tool).toBe("read");
    expect(result.args).toEqual({ path: "src/code/tui.js" });
    expect(result.result).toEqual(expect.objectContaining({
      ok: true,
    }));
  });

  test("runSingleCommand treats 'run <non-tool-word>' as natural language", () => {
    const result = runSingleCommand("run the tests", process.cwd());
    expect(result.kind).toBe("nl");
    expect(result.task).toBe("run the tests");
  });

  test("runSingleCommand still routes 'run <tool>' to the tool path", () => {
    const result = runSingleCommand("run read {\"path\":\"src/code/tui.js\"}", process.cwd());
    expect(result.kind).toBe("tool");
    expect(result.tool).toBe("read");
  });

  test("runSingleCommand keeps unknown 'tool <name>' on the tool path", () => {
    const result = runSingleCommand("tool frobnicate {}", process.cwd());
    expect(result.kind).toBe("tool");
    expect(result.result).toEqual(expect.objectContaining({
      ok: false,
      error: "unknown tool",
    }));
  });

  test("runSingleCommand parses resume command with session id", () => {
    const result = runSingleCommand("resume sess-abc123", process.cwd());
    expect(result.kind).toBe("resume");
    expect(result.sessionId).toBe("sess-abc123");
    expect(runSingleCommand("/resume sess-abc123", process.cwd())).toEqual({
      kind: "resume",
      sessionId: "sess-abc123",
    });
  });

  test("runSingleCommand returns usage error for resume without id", () => {
    const result = runSingleCommand("resume", process.cwd());
    expect(result.kind).toBe("error");
    expect(result.output).toContain("usage: /resume");
    expect(runSingleCommand("/resume", process.cwd()).output).toContain("usage: /resume");
  });

  test("runSingleCommand parses ubus command variants", () => {
    expect(runSingleCommand("ubus", process.cwd())).toEqual({ kind: "ubus" });
    expect(runSingleCommand("/ubus", process.cwd())).toEqual({ kind: "ubus" });
  });

  test("runSingleCommand parses queue control commands", () => {
    expect(runSingleCommand("/queue", process.cwd())).toEqual({ kind: "queue", action: "status" });
    expect(runSingleCommand("/queue clear", process.cwd())).toEqual({ kind: "queue", action: "clear" });
    expect(runSingleCommand("queue cancel", process.cwd())).toEqual({ kind: "queue", action: "cancel" });
    expect(runSingleCommand("/queue stop", process.cwd())).toEqual({ kind: "queue", action: "stop" });
    expect(runSingleCommand("/queue nope", process.cwd()).output).toContain("usage: /queue");
  });

  test("runSingleCommand parses /model show and set", () => {
    expect(runSingleCommand("/model", process.cwd())).toEqual({
      kind: "model",
      action: "show",
    });
    expect(runSingleCommand("model", process.cwd())).toEqual({
      kind: "model",
      action: "show",
    });
    expect(runSingleCommand("/model gpt-5.4", process.cwd())).toEqual({
      kind: "model",
      action: "set",
      model: "gpt-5.4",
      thinking: "",
    });
    expect(runSingleCommand("/model gpt-5.4 high", process.cwd())).toEqual({
      kind: "model",
      action: "set",
      model: "gpt-5.4",
      thinking: "high",
    });
    expect(runSingleCommand("/model too many tokens here", process.cwd())).toEqual({
      kind: "error",
      output: "usage: /model [model-id] [off|minimal|low|medium|high|xhigh|max|ultra|persistent]",
    });
  });

  test("applyUcodeModelCommand updates session state", async () => {
    const { applyUcodeModelCommand } = require("../../../src/code/modelCommand");
    const state = { model: "gpt-old", provider: "openai", thinking: "medium" };
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: "gpt-5.4" }, { id: "gpt-old" }] }),
    }));
    const shown = await applyUcodeModelCommand(state, { action: "show" }, { fetchImpl });
    expect(shown.ok).toBe(true);
    expect(shown.output).toContain("model: gpt-old");
    expect(shown.output).toContain("thinking:");

    const set = await applyUcodeModelCommand(
      state,
      { action: "set", model: "gpt-5.4", thinking: "high" },
      { fetchImpl }
    );
    expect(set.ok).toBe(true);
    expect(state.model).toBe("gpt-5.4");
    expect(state.thinking).toBe("high");
    expect(set.output).toContain("gpt-old");
    expect(set.output).toContain("gpt-5.4");
    expect(set.output).toContain("thinking:");
  });

  test("applyUcodeModelCommand rejects models missing from the catalog", async () => {
    const { applyUcodeModelCommand } = require("../../../src/code/modelCommand");
    const state = { model: "gpt-old", provider: "openai" };
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: "gpt-5.4" }] }),
    }));
    const set = await applyUcodeModelCommand(
      state,
      { action: "set", model: "not-a-real-model" },
      { fetchImpl, skipCache: true }
    );
    expect(set.ok).toBe(false);
    expect(state.model).toBe("gpt-old");
    expect(set.output).toContain("not-a-real-model");
  });

  test("model discovery uses the same Codex OAuth token and account as inference", async () => {
    const { listUcodeModels } = require("../../../src/code/modelCommand");
    const credentials = require("../../../src/agents/providers/credentials/codex");
    const resolve = jest.spyOn(credentials, "resolveCodexUpstreamCredentials").mockResolvedValue({
      credentialKind: "oauth", accessToken: "test-subscription-token", accountId: "test-account", source: "test",
    });
    const saved = {};
    for (const key of ["OPENAI_API_KEY", "UFOO_UCODE_API_KEY", "UFOO_UCODE_BASE_URL", "UFOO_CODEX_BASE_URL"]) {
      saved[key] = process.env[key]; delete process.env[key];
    }
    try {
      const fetchImpl = jest.fn(async () => new Response(JSON.stringify({ models: [{ slug: "test-model", visibility: "list" }] })));
      const listed = await listUcodeModels({ provider: "codex", model: "test-model" }, { fetchImpl, skipCache: true });
      expect(listed).toMatchObject({ ok: true, models: ["test-model"] });
      expect(fetchImpl.mock.calls[0][0]).toContain("https://chatgpt.com/backend-api/codex/models");
      expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ Authorization: "Bearer test-subscription-token", "chatgpt-account-id": "test-account" });
      expect(resolve).toHaveBeenCalledTimes(1);
    } finally {
      resolve.mockRestore();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  test("ucode accepts a model omitted from a custom Claude URL's catalog", async () => {
    const { applyUcodeModelCommand } = require("../../../src/code/modelCommand");
    const previousBaseUrl = process.env.UFOO_UCODE_BASE_URL;
    const previousModel = process.env.UFOO_UCODE_MODEL;
    const state = { model: "claude-opus-4-5", provider: "claude" };
    const fetchImpl = jest.fn(async () => new Response(JSON.stringify({ data: [{ id: "claude-opus-4-5" }] })));
    try {
      process.env.UFOO_UCODE_BASE_URL = "https://claude-gateway.test/v1";
      const result = await applyUcodeModelCommand(state,
        { action: "set", model: "claude-opus-5-5" }, { fetchImpl, skipCache: true });
      expect(result.ok).toBe(true);
      expect(state.model).toBe("claude-opus-5-5");
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(require("../../../src/config").saveGlobalUcodeConfig).toHaveBeenCalledWith({ ucodeModel: "claude-opus-5-5" });
    } finally {
      if (previousBaseUrl === undefined) delete process.env.UFOO_UCODE_BASE_URL;
      else process.env.UFOO_UCODE_BASE_URL = previousBaseUrl;
      if (previousModel === undefined) delete process.env.UFOO_UCODE_MODEL;
      else process.env.UFOO_UCODE_MODEL = previousModel;
    }
  });

  test("runSingleCommand parses background nl commands", () => {
    expect(runSingleCommand("bg check ucode implementation", process.cwd())).toEqual({
      kind: "nl_bg",
      task: "check ucode implementation",
    });
    expect(runSingleCommand("/bg fix tests", process.cwd())).toEqual({
      kind: "nl_bg",
      task: "fix tests",
    });
  });

  test("runSingleCommand returns usage error for empty background command", () => {
    expect(runSingleCommand("bg", process.cwd())).toEqual({
      kind: "error",
      output: "usage: bg <task>",
    });
    expect(runSingleCommand("/bg", process.cwd())).toEqual({
      kind: "error",
      output: "usage: bg <task>",
    });
  });

  test("runSingleCommand silently recognizes legacy strict ufoo marker commands", () => {
    expect(runSingleCommand("$ufoo codex-4", process.cwd())).toEqual({ kind: "legacy_ufoo_marker", marker: "codex-4" });
    expect(runSingleCommand("/ufoo codex-4", process.cwd())).toEqual({ kind: "legacy_ufoo_marker", marker: "codex-4" });
    expect(runSingleCommand("ufoo codex-4", process.cwd())).toEqual({ kind: "legacy_ufoo_marker", marker: "codex-4" });
  });

  test("runSingleCommand does not intercept normal ufoo-prefixed natural language", () => {
    const result = runSingleCommand("ufoo online connect room test", process.cwd());
    expect(result.kind).toBe("nl");
    expect(result.task).toBe("ufoo online connect room test");
  });

  test("runSingleCommand does not treat multi-token ufoo text as a legacy marker", () => {
    const result = runSingleCommand("ufoo codex-4 please review this change", process.cwd());
    expect(result.kind).toBe("nl");
    expect(result.task).toBe("ufoo codex-4 please review this change");
  });

  test("runNaturalLanguageTask uses native runner path and updates session", async () => {
    const state = {
      workspaceRoot: process.cwd(),
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "project rules",
      sessionId: "",
      timeoutMs: 30000,
    };
    const result = await runNaturalLanguageTask("update tests", state);

    expect(runNativeAgentTask).toHaveBeenCalledTimes(1);
    expect(runNativeAgentTask).toHaveBeenCalledWith(expect.objectContaining({
      prompt: "update tests",
      provider: "openai",
      model: "gpt-5.2-codex",
      workspaceRoot: process.cwd(),
      contextPolicy: {},
    }));
    expect(result.ok).toBe(true);
    expect(result.summary).toBe("implemented");
    expect(state.sessionId).toMatch(/^ucode-/);
  });

  test("plan-mode idle message is framed as user reminder without overwriting contract", async () => {
      const { emptyExecutionState } = require("../../../src/code/context/executionSegment");
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-nudge-idle-"));
      const state = {
        workspaceRoot: root,
        provider: "openai",
        model: "gpt-test",
        sessionId: "sess-nudge",
        executionState: emptyExecutionState(),
        taskContract: {
          objective: "original objective",
          constraints: ["keep original"],
        },
      };
      state.executionState.planMode = true;
      state.executionState.planGraph.waitingFor = {
        id: "inspect",
        type: "task",
        title: "Locate code",
      };

      const result = await runNaturalLanguageTask("please avoid rewriting docs", state, {
        disableDecomposition: true,
      });
      expect(result.ok).toBe(true);
      expect(runNativeAgentTask).toHaveBeenCalledTimes(1);
      const prompt = runNativeAgentTask.mock.calls[0][0].prompt;
      expect(prompt).toMatch(/User reminder \(additional prompt\):/);
      expect(prompt).toContain("please avoid rewriting docs");
      expect(prompt).toMatch(/waiting task: inspect/);
      expect(state.taskContract.objective).toBe("original objective");
      expect(state.taskContract.constraints).toEqual(["keep original"]);
      fs.rmSync(root, { recursive: true, force: true });
  });

  test("buildNlContext includes skills metadata without full body", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-context-"));
    const oldHome = process.env.HOME;
    const oldCodexHome = process.env.CODEX_HOME;
    process.env.HOME = path.join(tmp, "home");
    process.env.CODEX_HOME = path.join(tmp, "codex-home");
    fs.mkdirSync(path.join(tmp, "workspace", ".agents", "skills", "demo"), { recursive: true });
    fs.mkdirSync(process.env.HOME, { recursive: true });
    fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "workspace", ".agents", "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Demo workflow\n---\n\nSECRET BODY\n",
      "utf8"
    );

    try {
      const context = buildNlContext({
        workspaceRoot: path.join(tmp, "workspace"),
        provider: "openai",
        model: "gpt-5.2-codex",
      });

      expect(context).toContain("## Skills");
      expect(context).toContain("demo");
      expect(context).toContain("Demo workflow");
      expect(context).not.toContain("SECRET BODY");
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = oldCodexHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("runNaturalLanguageTask injects explicitly mentioned skill body once", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-inject-"));
    const oldHome = process.env.HOME;
    const oldCodexHome = process.env.CODEX_HOME;
    process.env.HOME = path.join(tmp, "home");
    process.env.CODEX_HOME = path.join(tmp, "codex-home");
    const workspace = path.join(tmp, "workspace");
    fs.mkdirSync(path.join(workspace, ".agents", "skills", "demo"), { recursive: true });
    fs.mkdirSync(process.env.HOME, { recursive: true });
    fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".agents", "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Demo workflow\n---\n\nDemo body\n",
      "utf8"
    );
    runNativeAgentTask.mockImplementationOnce(async (params) => ({
      ok: true,
      output: "done",
      sessionId: "sess-skill",
      messages: [
        { role: "user", content: params.prompt },
        { role: "assistant", content: "done" },
      ],
    }));

    try {
      const state = {
        workspaceRoot: workspace,
        provider: "openai",
        model: "gpt-5.2-codex",
        context: "",
        sessionId: "",
        timeoutMs: 30000,
      };

      const result = await runNaturalLanguageTask("use $demo to inspect this", state);

      expect(result.ok).toBe(true);
      const call = runNativeAgentTask.mock.calls[0][0];
      expect(call.prompt).not.toContain("<skill>");
      expect(call.prompt).not.toContain("Demo body");
      expect(call.prompt).toContain("use $demo to inspect this");
      expect(call.systemPrompt).toContain("<active_skill>");
      expect(call.systemPrompt).toContain("<name>demo</name>");
      expect(call.systemPrompt).toContain("Demo body");
      expect((call.systemPrompt.match(/<active_skill>/g) || []).length).toBe(1);
      const persisted = JSON.stringify(state.nlMessages);
      expect(persisted).toContain("use $demo to inspect this");
      expect(persisted).not.toContain("<skill>");
      expect(persisted).not.toContain("<active_skill>");
      expect(persisted).not.toContain("Demo body");
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = oldCodexHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("runNaturalLanguageTask keeps selected skill context through decomposed bug-fix steps", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-decomposed-skill-"));
    const oldHome = process.env.HOME;
    const oldCodexHome = process.env.CODEX_HOME;
    process.env.HOME = path.join(tmp, "home");
    process.env.CODEX_HOME = path.join(tmp, "codex-home");
    const workspace = path.join(tmp, "workspace");
    fs.mkdirSync(path.join(workspace, ".agents", "skills", "demo"), { recursive: true });
    fs.mkdirSync(process.env.HOME, { recursive: true });
    fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".agents", "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Demo workflow\n---\n\nDemo body\n",
      "utf8"
    );
    runNativeAgentTask.mockImplementation(async (params) => ({
      ok: true,
      output: `step ok: ${params.prompt.slice(0, 20)}`,
      sessionId: "sess-decomposed-skill",
      messages: [
        { role: "user", content: params.prompt },
        { role: "assistant", content: "step ok" },
      ],
    }));

    try {
      const state = {
        workspaceRoot: workspace,
        provider: "openai",
        model: "gpt-5.2-codex",
        context: "",
        sessionId: "",
        timeoutMs: 30000,
      };

      const result = await runNaturalLanguageTask("fix with $demo", state, {
        forceDecomposition: true,
        runtimeContext: { traceId: "root", taskId: "delegated-1", taskRunId: "worker-run", requestId: "bus-1" },
        onRuntimeEvent: jest.fn(), onDelta: jest.fn(), onPhase: jest.fn(), onThinkingDelta: jest.fn(),
      });

      expect(result.ok).toBe(true);
      expect(runNativeAgentTask).toHaveBeenCalledTimes(4);
      for (const call of runNativeAgentTask.mock.calls) {
        expect(call[0].runtimeContext).toMatchObject({ traceId: "root", taskId: "delegated-1", parentTaskRunId: "worker-run" });
        expect(call[0].onRuntimeEvent).toEqual(expect.any(Function));
        expect(call[0].onStreamDelta).toEqual(expect.any(Function));
        expect(call[0].onThinkingDelta).toEqual(expect.any(Function));
        expect(call[0].onPhase).toEqual(expect.any(Function));
        const sys = String(call[0].systemPrompt || "") + JSON.stringify(call[0].systemBlocks || []);
        expect(sys).toMatch(/Demo body|<active_skill>|<skill>/);
        expect(call[0].prompt).not.toContain("<skill>");
        expect(call[0].prompt).not.toContain("Demo body");
      }
      expect(new Set(runNativeAgentTask.mock.calls.map(([params]) => params.runtimeContext.taskRunId)).size).toBe(4);
      expect(JSON.stringify(state.nlMessages || [])).not.toContain("<skill>");
      expect(JSON.stringify(state.nlMessages || [])).not.toContain("Demo body");
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = oldCodexHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("stripSkillBlocksFromMessages removes injected skill blocks from string and text content", () => {
    const messages = stripSkillBlocksFromMessages([
      {
        role: "user",
        content: "<skill>\n<name>demo</name>\nSECRET BODY\n</skill>\n\nuse $demo",
      },
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text: "<skill>\nSECRET BODY\n</skill>\n\ncontinue",
          },
        ],
      },
      {
        role: "user",
        content: "<active_skill>\n<name>demo</name>\nACTIVE SECRET\n</active_skill>\n\nuse $demo again",
      },
    ]);

    expect(messages[0].content).toBe("use $demo");
    expect(messages[1].content[0].text).toBe("continue");
    expect(messages[2].content).toBe("use $demo again");
    expect(JSON.stringify(messages)).not.toContain("SECRET BODY");
    expect(JSON.stringify(messages)).not.toContain("ACTIVE SECRET");
    expect(JSON.stringify(messages)).not.toContain("<active_skill>");
  });

  test("injects active skill once in system turnDynamic only", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-v2-skill-once-"));
    const oldHome = process.env.HOME;
    const oldCodexHome = process.env.CODEX_HOME;
    process.env.HOME = path.join(tmp, "home");
    process.env.CODEX_HOME = path.join(tmp, "codex-home");
    const workspace = path.join(tmp, "workspace");
    fs.mkdirSync(path.join(workspace, ".agents", "skills", "demo"), { recursive: true });
    fs.mkdirSync(process.env.HOME, { recursive: true });
    fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".agents", "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Demo workflow\n---\n\nDemo body once\n",
      "utf8"
    );

    runNativeAgentTask.mockImplementation(async (params) => ({
      ok: true,
      output: "done",
      streamed: false,
      sessionId: "sess-v2-skill",
      messages: [
        { role: "user", content: params.prompt },
        { role: "assistant", content: "done" },
      ],
    }));

    try {
      const state = {
        workspaceRoot: workspace,
        provider: "openai",
        model: "gpt-5.2-codex",
        context: "",
        sessionId: "sess-v2-skill",
        timeoutMs: 30000,
      };

      const result = await runNaturalLanguageTask("use $demo to inspect this", state);
      expect(result.ok).toBe(true);
      const call = runNativeAgentTask.mock.calls[0][0];
      expect(call.prompt).not.toContain("<active_skill>");
      expect(call.prompt).not.toContain("Demo body once");
      expect(call.prompt).toContain("use $demo to inspect this");
      expect(call.systemPrompt).toContain("<active_skill>");
      expect(call.systemPrompt).toContain("Demo body once");
      expect((call.systemPrompt.match(/<active_skill>/g) || []).length).toBe(1);
      const persisted = JSON.stringify(state.nlMessages || []);
      expect(persisted).not.toContain("<active_skill>");
      expect(persisted).not.toContain("<skill>");
      expect(persisted).not.toContain("Demo body once");
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = oldCodexHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("runSingleCommand lists skills from ucode command surface", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-command-"));
    const oldHome = process.env.HOME;
    const oldCodexHome = process.env.CODEX_HOME;
    process.env.HOME = path.join(tmp, "home");
    process.env.CODEX_HOME = path.join(tmp, "codex-home");
    const workspace = path.join(tmp, "workspace");
    fs.mkdirSync(path.join(workspace, ".agents", "skills", "demo"), { recursive: true });
    fs.mkdirSync(process.env.HOME, { recursive: true });
    fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".agents", "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Demo workflow\n---\n\nDemo body\n",
      "utf8"
    );

    try {
      const result = runSingleCommand("skills list", workspace);
      expect(result.kind).toBe("skills");
      expect(result.output).toContain("Available ufoo/ucode skills");
      expect(result.output).toContain("demo");
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = oldCodexHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("runNaturalLanguageTask forwards stream deltas to caller", async () => {
    runNativeAgentTask.mockImplementationOnce(async (params) => {
      if (params && typeof params.onStreamDelta === "function") {
        params.onStreamDelta("chunk-1");
        params.onStreamDelta("chunk-2");
      }
      return {
        ok: true,
        output: "chunk-1chunk-2",
        sessionId: "sess-stream",
        streamed: true,
      };
    });
    const state = {
      workspaceRoot: process.cwd(),
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "",
      timeoutMs: 30000,
    };
    const seen = [];
    const result = await runNaturalLanguageTask("stream this", state, {
      onDelta: (delta) => seen.push(delta),
    });

    expect(seen).toEqual(["chunk-1", "chunk-2"]);
    expect(result.ok).toBe(true);
    expect(result.streamed).toBe(true);
    expect(result.streamLastChar).toBe("2");
    expect(state.sessionId).toMatch(/^ucode-/);
  });

  test("completed batches are recoverable from disk before an invocation exits abnormally", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-incremental-conversation-"));
    const state = { workspaceRoot: root, provider: "openai", model: "gpt-test", sessionId: "session-progress" };
    const items = [{ role: "assistant", content: null, tool_calls: [{ id: "saved-write", type: "function", function: { name: "write", arguments: '{}' } }] },
      { role: "tool", tool_call_id: "saved-write", content: '{"ok":true}' }];
    try {
      const result = await runNaturalLanguageTask("保存文件", state, { runNativeAgentImpl: async options => {
        await options.onConversationUpdate({ turnItems: items, executionState: state.executionState });
        const restored = {};
        expect(resumeSessionState(restored, state.sessionId, root).ok).toBe(true);
        expect(restored.nlMessages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "tool", tool_call_id: "saved-write" })]));
        throw new Error("unexpected provider exception");
      } });
      expect(result.ok).toBe(false);
      const restored = {};
      expect(resumeSessionState(restored, state.sessionId, root).ok).toBe(true);
      await runNaturalLanguageTask("继续", restored, { runNativeAgentImpl: async options => {
        expect(options.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "tool", tool_call_id: "saved-write" })]));
        return { ok: true, output: "已确认", turnItems: [{ role: "assistant", content: "已确认" }] };
      } });
      expect(restored.nlMessages.filter(message => message.role === "tool")).toHaveLength(1);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("runNaturalLanguageTask persists native message history across turns", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-history-"));
    runNativeAgentTask.mockImplementation(async (params) => {
      const prior = Array.isArray(params.messages) ? params.messages.slice() : [];
      return {
        ok: true,
        output: `ack:${params.prompt}`,
        sessionId: "sess-history",
        turnItems: [{ role: "assistant", content: `ack:${params.prompt}` }],
        messages: [
          ...prior,
          { role: "user", content: params.prompt },
          { role: "assistant", content: `ack:${params.prompt}` },
        ],
      };
    });

    const state = {
      workspaceRoot: root,
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "sess-history",
      timeoutMs: 30000,
    };

    const first = await runNaturalLanguageTask("first question", state);
    const second = await runNaturalLanguageTask("second question", state);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(runNativeAgentTask).toHaveBeenCalledTimes(2);
    expect(runNativeAgentTask.mock.calls[0][0]).toEqual(expect.objectContaining({
      messages: [],
      prompt: "first question",
    }));
    expect(runNativeAgentTask.mock.calls[1][0]).toEqual(expect.objectContaining({
      messages: [
        { role: "user", content: "first question" },
        { role: "assistant", content: "ack:first question" },
      ],
      prompt: "second question",
    }));
    expect(state.nlMessages).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: "ack:first question" },
      { role: "user", content: "second question" },
      { role: "assistant", content: "ack:second question" },
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("runNaturalLanguageTask captures core tool logs from cli tool events", async () => {
    runNativeAgentTask.mockImplementationOnce(async (params) => {
      if (params && typeof params.onToolEvent === "function") {
        params.onToolEvent({
          tool: "read",
          phase: "end",
          args: { path: "src/code/tui.js" },
        });
        params.onToolEvent({
          tool: "read",
          phase: "start",
          args: { path: "src/code/tui.js" },
        });
      }
      return {
        ok: true,
        output: "done",
        sessionId: "sess-tool-log",
      };
    });
    const state = {
      workspaceRoot: process.cwd(),
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "",
      timeoutMs: 30000,
    };
    const liveLogs = [];
    const result = await runNaturalLanguageTask("inspect file", state, {
      onToolLog: (entry) => liveLogs.push(entry),
    });

    expect(result.ok).toBe(true);
    expect(result.logs).toEqual([
      {
        type: "tool",
        tool: "read",
        phase: "start",
        args: { path: "src/code/tui.js" },
        error: "",
      },
    ]);
    expect(liveLogs).toEqual(result.logs);
  });

  test("runNaturalLanguageTask adds deterministic preflight reads for project analysis tasks", async () => {
    runNativeAgentTask.mockResolvedValueOnce({
      ok: true,
      output: "analysis complete",
      sessionId: "sess-analysis",
    });
    const state = {
      workspaceRoot: process.cwd(),
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "",
      timeoutMs: 30000,
    };

    const liveLogs = [];
    const result = await runNaturalLanguageTask("分析项目现状", state, {
      onToolLog: (entry) => liveLogs.push(entry),
    });

    expect(result.ok).toBe(true);
    expect(result.logs.some((entry) => entry.tool === "read" && entry.phase === "start")).toBe(true);
    expect(liveLogs.some((entry) => entry.tool === "read" && entry.phase === "start")).toBe(true);
    expect(runNativeAgentTask).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.stringContaining("Analysis requirements"),
      systemPrompt: expect.stringMatching(/Preflight snapshot|Project Snapshot/),
    }));
  });

  test("normalizeToolLogEvent filters non-core operations", () => {
    expect(normalizeToolLogEvent({
      tool: "unknown-op",
      phase: "start",
    })).toBeNull();
    expect(normalizeToolLogEvent({
      tool: "read",
      phase: "start",
      args: { path: "src/code/tui.js" },
    })).toEqual({
      type: "tool",
      tool: "read",
      phase: "start",
      args: { path: "src/code/tui.js" },
      error: "",
    });
    expect(normalizeToolLogEvent({
      tool: "recall_turn",
      phase: "start",
      args: { mode: "search", query: "JWT_TTL_SEC" },
    })).toEqual({
      type: "tool",
      tool: "recall_turn",
      phase: "start",
      args: { mode: "search", query: "JWT_TTL_SEC" },
      error: "",
    });
    expect(normalizeToolLogEvent({
      tool: "bash",
      phase: "end",
      args: { command: "ls" },
    })).toBeNull();
  });

  test("runNaturalLanguageTask uses informative fallback summary instead of plain ok", async () => {
    runNativeAgentTask.mockResolvedValueOnce({
      ok: true,
      output: "",
      sessionId: "sess-fallback",
    });
    const state = {
      workspaceRoot: process.cwd(),
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "",
      timeoutMs: 30000,
    };

    const result = await runNaturalLanguageTask("分析项目现状", state);
    expect(result.ok).toBe(true);
    expect(result.summary).not.toBe("ok");
    expect(result.summary).toContain("Done");
    expect(result.summary).toContain("tool");
  });

  test("isProjectAnalysisTask matches analysis intents", () => {
    expect(isProjectAnalysisTask("analyze project status")).toBe(true);
    expect(isProjectAnalysisTask("架构审查现状")).toBe(true);
    expect(isProjectAnalysisTask("write a unit test")).toBe(false);
  });

  test("runNaturalLanguageTask keeps explicit runner errors", async () => {
    runNativeAgentTask
      .mockResolvedValueOnce({
        ok: false,
        error: "provider auth failed",
        sessionId: "deadbeef",
      });

    const state = {
      workspaceRoot: process.cwd(),
      provider: "anthropic",
      model: "claude-opus-4-6",
      context: "",
      sessionId: "stale-session",
      timeoutMs: 30000,
    };

    const result = await runNaturalLanguageTask("retry please", state);

    expect(runNativeAgentTask).toHaveBeenCalledTimes(1);
    expect(runNativeAgentTask.mock.calls[0][0]).toEqual(expect.objectContaining({
      provider: "anthropic",
      sessionId: "stale-session",
    }));
    expect(result.ok).toBe(false);
    expect(result.error).toContain("provider auth failed");
  });

  test("persistSessionState and resumeSessionState roundtrip messages", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-resume-"));
    const state = {
      workspaceRoot: projectRoot,
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "rules",
      sessionId: "sess-roundtrip",
      nlMessages: [
        { role: "user", content: "first" },
        { role: "assistant", content: "ack" },
      ],
    };
    try {
      const { appendTurnMessages } = require("../../../src/code/conversation/sessionJournal");
      appendTurnMessages(projectRoot, "sess-roundtrip", "turn-seed", state.nlMessages, {
        scope: "seed",
      });
      const persisted = persistSessionState(state);
      expect(persisted.ok).toBe(true);

      const restored = {
        workspaceRoot: projectRoot,
        provider: "",
        model: "",
        context: "",
        sessionId: "",
        nlMessages: [],
      };
      const resumed = resumeSessionState(restored, "sess-roundtrip", projectRoot);
      expect(resumed.ok).toBe(true);
      expect(restored.sessionId).toBe("sess-roundtrip");
      expect(restored.provider).toBe("openai");
      expect(restored.model).toBe("gpt-5.2-codex");
      expect(restored.nlMessages).toEqual([
        { role: "user", content: "first" },
        { role: "assistant", content: "ack" },
      ]);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("resumeSessionState returns error when session does not exist", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-resume-missing-"));
    const state = { workspaceRoot: projectRoot };
    try {
      const resumed = resumeSessionState(state, "sess-missing", projectRoot);
      expect(resumed.ok).toBe(false);
      expect(resumed.error).toContain("session not found");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("persistSessionState skips writing sessions without messages", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-empty-persist-"));
    const state = {
      workspaceRoot: projectRoot,
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "sess-empty",
      nlMessages: [],
    };
    try {
      const persisted = persistSessionState(state);
      expect(persisted.ok).toBe(true);
      expect(persisted.skipped).toBe(true);
      expect(persisted.sessionId).toBe("sess-empty");
      const sessionsDir = path.join(projectRoot, ".ufoo", "agent", "ucode", "sessions");
      expect(fs.existsSync(sessionsDir)).toBe(false);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("runUcodeCoreAgent does not persist an empty session at startup", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-startup-persist-"));
    const { PassThrough } = require("stream");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = "";
    stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    try {
      const runPromise = runUcodeCoreAgent({
        stdin,
        stdout,
        workspaceRoot: projectRoot,
        provider: "openai",
        model: "gpt-5.2-codex",
        disableTui: true,
      });
      stdin.write("exit\n");
      stdin.end();
      await runPromise;
      const sessionsDir = path.join(projectRoot, ".ufoo", "agent", "ucode", "sessions");
      expect(fs.existsSync(sessionsDir)).toBe(false);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("runUcodeCoreAgent writes the prompt to the injected stdout", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-prompt-stdout-"));
    const { PassThrough } = require("stream");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = "";
    stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    try {
      const runPromise = runUcodeCoreAgent({
        stdin,
        stdout,
        workspaceRoot: projectRoot,
        provider: "openai",
        model: "gpt-5.2-codex",
        disableTui: true,
      });
      stdin.write("exit\n");
      stdin.end();
      await runPromise;
      expect(output).toContain("> ");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("runUcodeCoreAgent resumes sessions stored under the resolved project root", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-resume-root-"));
    const unresolvedRoot = path.join(base, "nested");
    const resolvedRoot = path.join(base, "project");
    fs.mkdirSync(unresolvedRoot, { recursive: true });
    fs.mkdirSync(path.join(resolvedRoot, ".ufoo", "bus"), { recursive: true });
    // Sessions are persisted under the resolved root (state.workspaceRoot).
    persistSessionState({
      workspaceRoot: resolvedRoot,
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "sess-resolved-root",
      nlMessages: [{ role: "user", content: "hello" }],
    });
    const previousEnv = process.env.UFOO_UCODE_PROJECT_ROOT;
    process.env.UFOO_UCODE_PROJECT_ROOT = resolvedRoot;
    // Isolate ambient env: a subscriber id exported by an enclosing ufoo
    // session would enable the autoBus interval/subprocess path and make
    // this readline test environment-dependent.
    const previousSubscriberId = process.env.UFOO_SUBSCRIBER_ID;
    delete process.env.UFOO_SUBSCRIBER_ID;
    const { PassThrough } = require("stream");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = "";
    stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    try {
      const runPromise = runUcodeCoreAgent({
        stdin,
        stdout,
        workspaceRoot: unresolvedRoot,
        provider: "openai",
        model: "gpt-5.2-codex",
        disableTui: true,
      });
      stdin.write("resume sess-resolved-root\n");
      stdin.write("exit\n");
      stdin.end();
      await runPromise;
      expect(output).toContain("Resumed session sess-resolved-root");
      expect(output).not.toContain("session not found");
    } finally {
      if (previousEnv === undefined) delete process.env.UFOO_UCODE_PROJECT_ROOT;
      else process.env.UFOO_UCODE_PROJECT_ROOT = previousEnv;
      if (previousSubscriberId === undefined) delete process.env.UFOO_SUBSCRIBER_ID;
      else process.env.UFOO_SUBSCRIBER_ID = previousSubscriberId;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test("parseBusCheckOutput extracts publisher and task from bus check output", () => {
    const rows = parseBusCheckOutput([
      "@you from claude-code:abc123",
      "Type: message/targeted",
      "Content: {\"message\":\"Please analyze project status\"}",
    ].join("\n"));
    expect(rows).toEqual([
      {
        publisher: "claude-code:abc123",
        content: "{\"message\":\"Please analyze project status\"}",
        task: "Please analyze project status",
      },
    ]);
    expect(extractBusMessageTask("{\"message\":\"hello\"}")).toBe("hello");
  });

  test("parseBusCheckOutput tolerates ansi-colored output", () => {
    const ansi = "\u001b[33m";
    const reset = "\u001b[0m";
    const rows = parseBusCheckOutput([
      `  ${ansi}@you${reset} from ${ansi}claude-code:abc123${reset}`,
      "  Type: message/targeted",
      `  Content: ${ansi}{\"message\":\"hello\"}${reset}`,
      "",
    ].join("\n"));
    expect(rows).toEqual([
      {
        publisher: "claude-code:abc123",
        content: "{\"message\":\"hello\"}",
        task: "hello",
      },
    ]);
  });

  test("stripAnsi removes common sequences", () => {
    expect(stripAnsi("\u001b[33mhello\u001b[0m")).toBe("hello");
  });

  test("resolveUfooProjectRoot prefers env UFOO_UCODE_PROJECT_ROOT when .ufoo exists", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-root-"));
    try {
      fs.mkdirSync(path.join(projectRoot, ".ufoo", "bus"), { recursive: true });
      const resolved = resolveUfooProjectRoot("/tmp/does-not-exist", { UFOO_UCODE_PROJECT_ROOT: projectRoot });
      expect(resolved).toBe(projectRoot);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("busCheckOutputIndicatesPending detects pending output", () => {
    expect(busCheckOutputIndicatesPending("No pending messages")).toBe(false);
    expect(busCheckOutputIndicatesPending("You have 2 pending event(s):")).toBe(true);
    expect(busCheckOutputIndicatesPending("After handling, run: ufoo bus ack x")).toBe(true);
  });

  test("runUbusCommand auto-executes pending messages from pending.jsonl and replies", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-ubus-"));
    try {
      const subscriberId = "ucode:bus123";
      const pendingFile = resolvePendingQueueFile(projectRoot, subscriberId);
      fs.mkdirSync(path.dirname(pendingFile), { recursive: true });
      fs.writeFileSync(pendingFile, `${JSON.stringify({
        seq: 1,
        event: "message",
        publisher: "claude-code:abc123",
        target: subscriberId,
        data: { message: "run tests" },
      })}\n`, "utf8");

      const state = {
        workspaceRoot: projectRoot,
        provider: "openai",
        model: "gpt-5.2-codex",
        context: "",
        sessionId: "sess-bus",
        timeoutMs: 30000,
      };

      const shellCalls = [];
      const shell = (command) => {
        shellCalls.push(command);
        if (command.startsWith("ufoo bus send")) return { ok: true, output: "ok\n", error: "" };
        return { ok: true, output: "", error: "" };
      };
      const runNl = jest.fn(async () => ({ ok: true, summary: "done", artifacts: [], logs: [], error: "" }));
      const abortController = new AbortController();

      const result = await runUbusCommand(state, {
        workspaceRoot: projectRoot,
        subscriberId,
        execShell: shell,
        runNaturalLanguageTaskImpl: runNl,
        formatNlResultImpl: (res) => String(res.summary || ""),
        signal: abortController.signal,
      });

      expect(result.ok).toBe(true);
      expect(result.handled).toBe(1);
      expect(runNl).toHaveBeenCalledWith("run tests", state, expect.objectContaining({
        onProgress: undefined,
        signal: abortController.signal,
      }));
      expect(shellCalls.filter((cmd) => cmd.startsWith("ufoo bus send"))).toHaveLength(1);
      expect(shellCalls.join(" ")).not.toContain("Starting task");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("idle external ucode consumes acknowledgments silently without creating a reply loop", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-silent-bus-"));
    const subscriberId = "ucode:outside";
    const pendingFile = resolvePendingQueueFile(root, subscriberId);
    fs.mkdirSync(path.dirname(pendingFile), { recursive: true });
    fs.writeFileSync(pendingFile, JSON.stringify({ seq: 1, event: "message", publisher: "ufoo-agent", data: { message: "收到，无需继续" } }) + "\n");
    const shell = jest.fn(() => ({ ok: true }));
    const onProgress = jest.fn();
    try {
      const result = await runUbusCommand({ workspaceRoot: root }, {
        workspaceRoot: root, subscriberId, execShell: shell, onProgress,
        runNaturalLanguageTaskImpl: async (_text, _state, options) => {
          options.onProgress({ phase: "start", message: "checking" });
          return { ok: true, summary: "", artifacts: [], logs: [] };
        },
        formatNlResultImpl: () => "Done (no model text response).",
      });
      expect(result).toMatchObject({ ok: true, handled: 1 });
      expect(onProgress).toHaveBeenCalledTimes(1);
      expect(shell).not.toHaveBeenCalled();
      expect(getPendingBusCount(root, subscriberId)).toBe(0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("runUbusCommand prefers explicit subscriber id option", async () => {
    const state = {
      workspaceRoot: process.cwd(),
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "sess-bus-explicit",
      timeoutMs: 30000,
    };
    const shellCalls = [];
    const shell = (command) => {
      shellCalls.push(command);
      if (command.startsWith("ufoo bus check")) {
        return { ok: true, output: "", error: "" };
      }
      if (command.startsWith("ufoo bus ack")) {
        return { ok: true, output: "acked\n", error: "" };
      }
      return { ok: true, output: "", error: "" };
    };

    const result = await runUbusCommand(state, {
      workspaceRoot: process.cwd(),
      subscriberId: "ucode:direct123",
      execShell: shell,
      runNaturalLanguageTaskImpl: async () => ({ ok: true, summary: "done" }),
      formatNlResultImpl: () => "done",
    });

    expect(result.ok).toBe(true);
    expect(result.subscriberId).toBe("ucode:direct123");
    expect(shellCalls.some((cmd) => cmd.includes("ufoo bus whoami"))).toBe(false);
    // No pending.jsonl exists in this test; we fall back to shell check only if needed.
  });

  test("pending queue helpers resolve and count pending lines", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-pending-"));
    try {
      const pendingFile = resolvePendingQueueFile(projectRoot, "ucode:abc123");
      fs.mkdirSync(path.dirname(pendingFile), { recursive: true });
      fs.writeFileSync(pendingFile, `${JSON.stringify({ seq: 1 })}\n${JSON.stringify({ seq: 2 })}\n`);
      expect(countPendingQueueLines(pendingFile)).toBe(2);
      expect(getPendingBusCount(projectRoot, "ucode:abc123")).toBe(2);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("shouldAutoConsumeBus only enables native subscribers", () => {
    expect(shouldAutoConsumeBus("ucode:abc")).toBe(true);
    expect(shouldAutoConsumeBus("ucode:abc")).toBe(true);
    expect(shouldAutoConsumeBus("codex:abc")).toBe(false);
  });

  test("drainJsonlFile drains pending jsonl atomically", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-drain-"));
    try {
      const pendingFile = resolvePendingQueueFile(projectRoot, "ucode:abc123");
      fs.mkdirSync(path.dirname(pendingFile), { recursive: true });
      fs.writeFileSync(pendingFile, `${JSON.stringify({ seq: 1, event: "message", publisher: "ufoo-agent", data: { message: "hi" } })}\n`);
      const res = drainJsonlFile(pendingFile);
      expect(Array.isArray(res.drained)).toBe(true);
      expect(res.drained.length).toBe(1);
      expect(fs.existsSync(pendingFile)).toBe(false); // drained via rename
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("extractTaskFromBusEvent extracts publisher/task from message event", () => {
    expect(extractTaskFromBusEvent({
      event: "message",
      publisher: "ufoo-agent",
      data: { message: "do thing" },
    })).toEqual({ publisher: "ufoo-agent", task: "do thing" });
    expect(extractTaskFromBusEvent({ event: "wake" })).toBeNull();
  });

  test("runNaturalLanguageTask retries once with extended timeout after CLI timeout", async () => {
    runNativeAgentTask
      .mockResolvedValueOnce({
        ok: false,
        error: "CLI timeout (300000ms)",
        sessionId: "sess-timeout",
      })
      .mockResolvedValueOnce({
        ok: true,
        output: "done after retry",
        sessionId: "sess-timeout-2",
      });

    const state = {
      workspaceRoot: process.cwd(),
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "",
      timeoutMs: 300000,
    };

    const result = await runNaturalLanguageTask("long task", state);

    expect(runNativeAgentTask).toHaveBeenCalledTimes(2);
    expect(runNativeAgentTask.mock.calls[0][0]).toEqual(expect.objectContaining({
      timeoutMs: 300000,
    }));
    expect(runNativeAgentTask.mock.calls[1][0]).toEqual(expect.objectContaining({
      timeoutMs: 600000,
      taskDeadlineMs: runNativeAgentTask.mock.calls[0][0].taskDeadlineMs,
    }));
    expect(result.ok).toBe(true);
    expect(result.summary).toBe("done after retry");
    expect(state.sessionId).toMatch(/^ucode-/);
  });

  test.each([false, true])("timeout does not replay an invocation with output (committed=%s)", async committed => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-timeout-progress-"));
    const items = [{ role: "assistant", content: "已记录阶段结果" }];
    const state = { workspaceRoot: root, provider: "openai", model: "gpt-test", sessionId: "timeout-progress", timeoutMs: 300000 };
    const run = jest.fn(async options => {
      if (committed) await options.onConversationUpdate({ turnItems: items, executionState: state.executionState });
      return { ok: false, error: "CLI timeout (300000ms)", output: committed ? "" : "partial output",
        turnItems: committed ? items : [] };
    });
    try {
      expect((await runNaturalLanguageTask("继续任务", state, { runNativeAgentImpl: run })).ok).toBe(false);
      expect(run).toHaveBeenCalledTimes(1);
      if (committed) expect(state.nlMessages.filter(message => message.role === "assistant")).toHaveLength(1);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("runNaturalLanguageTask does not replay a timed-out attempt that already ran tools", async () => {
    runNativeAgentTask.mockImplementationOnce(async (params) => {
      if (params && typeof params.onToolEvent === "function") {
        params.onToolEvent({
          tool: "write",
          phase: "start",
          args: { path: "src/out.js" },
        });
      }
      return {
        ok: false,
        error: "CLI timeout (300000ms)",
        sessionId: "sess-timeout-tools",
      };
    });

    const state = {
      workspaceRoot: process.cwd(),
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "",
      timeoutMs: 300000,
    };

    const result = await runNaturalLanguageTask("long task", state);

    // No retry: replaying would re-run the write side effect from attempt one.
    expect(runNativeAgentTask).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("CLI timeout");
  });

  test("runNaturalLanguageTask marks cancelled when CLI is cancelled", async () => {
    runNativeAgentTask.mockResolvedValueOnce({
      ok: false,
      error: "CLI cancelled",
      sessionId: "sess-cancelled",
    });

    const state = {
      workspaceRoot: process.cwd(),
      provider: "openai",
      model: "gpt-5.2-codex",
      context: "",
      sessionId: "",
      timeoutMs: 300000,
    };

    const result = await runNaturalLanguageTask("cancel task", state);
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBe(true);
  });

  test("runNaturalLanguageTask enriches missing-model error with settings hint", async () => {
    runNativeAgentTask.mockResolvedValueOnce({
      ok: false,
      error: "ucode model is not configured",
      sessionId: "sess-no-model",
    });

    const state = {
      workspaceRoot: process.cwd(),
      provider: "openai",
      model: "",
      context: "",
      sessionId: "",
      timeoutMs: 300000,
    };

    const result = await runNaturalLanguageTask("hello", state);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("/settings ucode set");
  });

  test("provider mapping resolves anthropic/claude to claude planner", () => {
    expect(resolvePlannerProvider("anthropic")).toBe("anthropic");
    expect(resolvePlannerProvider("claude-code")).toBe("anthropic");
    expect(resolvePlannerProvider("openai")).toBe("openai");
    expect(resolvePlannerProvider("codex-cli")).toBe("codex");
  });

  test("extractJsonSummary prefers summary/reply fields in trailing json", () => {
    const text = [
      "preamble",
      "{\"ok\":true,\"summary\":\"done\"}",
    ].join("\n");
    expect(extractJsonSummary(text)).toBe("done");
  });

  test("extractJsonSummary falls back to reply in direct json object", () => {
    expect(extractJsonSummary("{\"reply\":\"done\"}")).toBe("done");
  });

  test("enrichNativeError keeps generic errors unchanged", () => {
    expect(enrichNativeError("provider auth failed")).toBe("provider auth failed");
  });

  test("enrichNativeError adds network hint for fetch failures", () => {
    const text = enrichNativeError("fetch failed");
    expect(text).toContain("Network connection to provider failed");
    expect(text).toContain("/settings ucode show");
  });

  test("enrichNativeError adds budget hint for task timeouts", () => {
    const text = enrichNativeError("CLI timeout (1800000ms)");
    expect(text).toContain("UFOO_UCODE_TASK_TIMEOUT_MS");
    expect(text).toContain("--timeout-ms");
  });

  test("resolveNlTaskTimeoutMs prefers explicit value, then env, then 12h default", () => {
    const saved = process.env.UFOO_UCODE_TASK_TIMEOUT_MS;
    try {
      delete process.env.UFOO_UCODE_TASK_TIMEOUT_MS;
      expect(resolveNlTaskTimeoutMs(45000)).toBe(45000);
      expect(resolveNlTaskTimeoutMs(NaN)).toBe(43200000);
      process.env.UFOO_UCODE_TASK_TIMEOUT_MS = "3600000";
      expect(resolveNlTaskTimeoutMs(NaN)).toBe(3600000);
      expect(resolveNlTaskTimeoutMs(45000)).toBe(45000);
    } finally {
      if (saved === undefined) delete process.env.UFOO_UCODE_TASK_TIMEOUT_MS;
      else process.env.UFOO_UCODE_TASK_TIMEOUT_MS = saved;
    }
  });

  test("formatNlResult returns friendly plain error in non-json mode", () => {
    const out = formatNlResult({ ok: false, error: "fetch failed" }, false);
    expect(out).toBe("Error: fetch failed");
  });

  test("parseAgentArgs supports tui flags", () => {
    const parsed = parseAgentArgs(["--tui", "--no-tui"]);
    expect(parsed.forceTui).toBe(true);
    expect(parsed.disableTui).toBe(true);
  });

  test("extractAgentNickname extracts known agent base names", () => {
    expect(extractAgentNickname("ufoo-agent:abc")).toBe("ufoo");
    expect(extractAgentNickname("claude-code:xyz")).toBe("claude");
    expect(extractAgentNickname("ucode:123")).toBe("ucode");
    expect(extractAgentNickname("codex:abc")).toBe("codex");
    expect(extractAgentNickname("")).toBe("");
    expect(extractAgentNickname(null)).toBe("");
  });

  test("formatNlResult returns JSON when asJson=true", () => {
    const json = formatNlResult({ ok: true, summary: "done" }, true);
    expect(JSON.parse(json).ok).toBe(true);
  });

  test("formatNlResult returns default JSON for invalid input", () => {
    const json = formatNlResult(null, true);
    const parsed = JSON.parse(json);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("invalid nl result");
  });

  test("formatNlResult returns Cancelled for cancelled tasks", () => {
    expect(formatNlResult({ cancelled: true })).toBe("Cancelled.");
  });

  test("formatNlResult returns summary when available", () => {
    expect(formatNlResult({ ok: true, summary: "all good" })).toBe("all good");
  });

  test("formatNlResult falls back to artifacts", () => {
    expect(formatNlResult({ ok: true, summary: "", artifacts: ["a", "b"] })).toBe("a\nb");
  });

  test("formatNlResult returns default error for failed task", () => {
    expect(formatNlResult({ ok: false })).toBe("Error: task failed");
  });

  test("buildNlFallbackSummary returns ok for empty logs", () => {
    const result = buildNlFallbackSummary([]);
    expect(typeof result).toBe("string");
  });

  test("buildNlFallbackSummary includes tool event count", () => {
    const logs = [
      { tool: "read", file: "src/test.js" },
      { tool: "edit", file: "src/test.js" },
    ];
    const result = buildNlFallbackSummary(logs);
    expect(result).toContain("2");
  });

  test("getPendingBusCount returns 0 for empty workspace", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-pending-"));
    try {
      expect(getPendingBusCount(tmpDir, "codex:test")).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("extractBusMessageTask extracts task from JSON message", () => {
    const json = JSON.stringify({ message: "do something" });
    const result = extractBusMessageTask(json);
    expect(result).toContain("do something");
  });

  test("extractBusMessageTask handles plain text", () => {
    expect(extractBusMessageTask("plain text")).toBe("plain text");
  });

  test("runShellCapture passes a 15s timeout to execSync and treats timeout as failure", () => {
    const execSync = jest.fn(() => {
      const err = new Error("Command failed: ufoo bus check");
      err.signal = "SIGTERM";
      throw err;
    });
    jest.doMock("child_process", () => ({ ...jest.requireActual("child_process"), execSync }));
    try {
      let runShellCaptureIsolated;
      jest.isolateModules(() => {
        ({ runShellCapture: runShellCaptureIsolated } = require("../../../src/code/agent"));
      });
      const result = runShellCaptureIsolated("ufoo bus check", "/tmp");
      expect(execSync).toHaveBeenCalledWith(
        "ufoo bus check",
        expect.objectContaining({ timeout: 15000 })
      );
      expect(result.ok).toBe(false);
      expect(result.error).toBeTruthy();
    } finally {
      jest.dontMock("child_process");
    }
  });

  test("readTextOrFile keeps literal text that exists on disk but does not look like a path", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-readtext-"));
    try {
      const file = path.join(tmp, "notes");
      fs.writeFileSync(file, "SECRET-CONTENT", "utf8");
      // Resolvable from cwd, yet lacks ./ / ~ prefix and .md/.txt suffix.
      const relative = path.relative(process.cwd(), file);
      expect(fs.existsSync(relative)).toBe(true);
      expect(readTextOrFile(relative)).toBe(relative);
      expect(readTextOrFile("please fix the flaky test")).toBe("please fix the flaky test");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("readTextOrFile reads explicit file paths and rejects multi-line values", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-readtext-"));
    try {
      const file = path.join(tmp, "prompt.txt");
      fs.writeFileSync(file, "FILE-BODY", "utf8");
      expect(readTextOrFile(file)).toBe("FILE-BODY");
      const multi = `line one\n${file}`;
      expect(readTextOrFile(multi)).toBe(multi);
      expect(readTextOrFile("")).toBe("");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("resolveUcodeProviderModel defaults to ufoo config provider mapping", () => {
    const savedProvider = process.env.UFOO_UCODE_PROVIDER;
    const savedModel = process.env.UFOO_UCODE_MODEL;
    delete process.env.UFOO_UCODE_PROVIDER;
    delete process.env.UFOO_UCODE_MODEL;
    try {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-model-"));
      const configDir = path.join(projectRoot, ".ufoo");
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
        launchMode: "terminal",
        ucodeProvider: "",
        ucodeModel: "",
        agentProvider: "codex-cli",
        agentModel: "gpt-5.2-codex",
      }, null, 2));

      const result = resolveUcodeProviderModel({
        workspaceRoot: projectRoot,
        provider: "",
        model: "",
      });
      expect(result.provider).toBe("codex");
      expect(result.model).toBe("gpt-5.2-codex");
    } finally {
      if (savedProvider !== undefined) process.env.UFOO_UCODE_PROVIDER = savedProvider;
      else delete process.env.UFOO_UCODE_PROVIDER;
      if (savedModel !== undefined) process.env.UFOO_UCODE_MODEL = savedModel;
      else delete process.env.UFOO_UCODE_MODEL;
    }
  });
});
