const fs = require("fs");
const os = require("os");
const path = require("path");

const mockSseDispatcher = { dispatch: jest.fn() };
const mockUndiciAgent = jest.fn(() => mockSseDispatcher);

jest.mock("undici", () => ({
  Agent: mockUndiciAgent,
  fetch: (...args) => global.fetch(...args),
}));

jest.mock("../../../src/code/dispatch", () => ({
  runToolCall: jest.fn(() => ({ ok: true, content: "" })),
}));

jest.mock("../../../src/config", () => {
  const fs = require("fs");
  const path = require("path");
  const actual = jest.requireActual("../../../src/config");
  const emptyUcode = { ucodeProvider: "", ucodeModel: "", ucodeBaseUrl: "", ucodeApiKey: "", ucodeAgentDir: "" };
  return {
    ...actual,
    loadGlobalUcodeConfig: () => emptyUcode,
    loadConfig: (projectRoot) => {
      // Read project config only, skip global
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(projectRoot, ".ufoo", "config.json"), "utf8"));
        return { ...raw, ...emptyUcode };
      } catch { return { ...emptyUcode }; }
    },
  };
});

const { runToolCall } = require("../../../src/code/dispatch");
const { defaultAgentModelForProvider } = require("../../../src/config");
const { readAgentPerformance } = require("../../../src/coordination/history/agentTrace");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const {
  runNativeAgentTask,
  resolveRuntimeConfig,
  resolveCompletionUrl,
  resolveAnthropicMessagesUrl,
  resolveTransport,
  createNativeSseDispatcher,
} = require("../../../src/code/nativeRunner");

function makeSseResponse(chunks = []) {
  const lines = [];
  for (const chunk of chunks) {
    lines.push(`data: ${JSON.stringify(chunk)}`);
    lines.push("");
  }
  lines.push("data: [DONE]");
  lines.push("");
  return new Response(lines.join("\n"), {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
    },
  });
}

function makeResponsesSseResponse(events = []) {
  const lines = [];
  for (const event of events) {
    lines.push(`event: ${event.type}`);
    lines.push(`data: ${JSON.stringify(event)}`);
    lines.push("");
  }
  return new Response(lines.join("\n"), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("ucode native runner", () => {
  const originalFetch = global.fetch;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;
  const originalOpenAiBase = process.env.OPENAI_BASE_URL;
  const originalAnthropicBase = process.env.ANTHROPIC_BASE_URL;
  const originalUfooBase = process.env.UFOO_UCODE_BASE_URL;
  const originalUfooKey = process.env.UFOO_UCODE_API_KEY;
  const originalCodexBase = process.env.UFOO_CODEX_BASE_URL;
  const originalUcodeProvider = process.env.UFOO_UCODE_PROVIDER;
  const originalUcodeModel = process.env.UFOO_UCODE_MODEL;
  const originalMaxToolCalls = process.env.UFOO_UCODE_MAX_TOOL_CALLS;
  const originalMaxToolErrors = process.env.UFOO_UCODE_MAX_TOOL_ERRORS;
  const originalMaxTokens = process.env.UFOO_UCODE_MAX_TOKENS;
  const originalThinking = process.env.UFOO_UCODE_THINKING;
  const originalThinkingBudget = process.env.UFOO_UCODE_THINKING_BUDGET_TOKENS;
  let workspaceRoot = "";
  test("native loop registers background hooks on the host-owned service across invocations", async () => {
    process.env.OPENAI_API_KEY = "test-only-key";
    const hooks = { register: jest.fn(), cancel: jest.fn(), cancelOwner: jest.fn() };
    runToolCall.mockImplementationOnce((_call, options) => ({ ok: true, backgroundId: options.backgroundId, running: true }));
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "bg-call", type: "function",
        function: { name: "exec_command", arguments: JSON.stringify({ command: "build", background: true, wake: { conditions: [{ type: "log_contains", text: "ready" }] } }) } }] } }] }]))
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { content: "等待完成。" } }] }]))
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { content: "已收到完成通知。" } }] }]));
    const first = await runNativeAgentTask({ workspaceRoot, provider: "openai", model: "test", prompt: "构建", sessionId: "wake-native", runtimeHooks: hooks, logicalTurnId: "original-turn" });
    expect(first.ok).toBe(true);
    expect(hooks.register).toHaveBeenCalledWith(expect.objectContaining({ ownerTaskRunId: "original-turn", source: "background" }));
    const second = await runNativeAgentTask({ workspaceRoot, provider: "openai", model: "test", prompt: "Runtime notification: build finished", messages: first.messages,
      sessionId: "wake-native", runtimeHooks: hooks, contextPolicy: { workingContext: true },
      runtimeContext: { requestKind: "system_wake", parentTaskRunId: "original-turn" } });
    expect(second.ok).toBe(true);
    const wire = JSON.parse(global.fetch.mock.calls[2][1].body);
    expect(wire.messages.some(m => m.content?.includes('parent_turn="original-turn"'))).toBe(true);
    expect(hooks.register).toHaveBeenCalledTimes(1);
    expect(runToolCall).toHaveBeenCalledTimes(1);
  });
  test("observation write failures are explicit and do not abort coding or hide its live events", async () => {
    process.env.OPENAI_API_KEY = "test-only-key";
    const blocked = path.join(getUfooPaths(workspaceRoot).agentDir, "ucode", "runtimes");
    fs.mkdirSync(path.dirname(blocked), { recursive: true }); fs.writeFileSync(blocked, "blocked");
    global.fetch.mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { content: "完成" } }] }]));
    const observed = [];
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await runNativeAgentTask({ workspaceRoot, provider: "openai", model: "test", prompt: "检查", onRuntimeEvent: event => observed.push(event) });
      expect(result.ok).toBe(true);
      expect(result.observationWarnings).toEqual([expect.objectContaining({ code: "observation_unavailable" })]);
      expect(observed.filter(event => event.type === "observation.warning")).toHaveLength(1);
      expect(observed.some(event => event.type === "model.completed")).toBe(true);
      expect(observed.at(-1).type).toBe("task.completed");
    } finally { log.mockRestore(); }
  });
  test("persists correlated native model/tool lifecycle with timing, thinking summaries and usage", async () => {
    process.env.OPENAI_API_KEY = "test-only-key";
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { reasoning_content: "检查文件", tool_calls: [{ index: 0, id: "native-call", type: "function", function: { name: "read_file", arguments: '{"path":"AGENTS.md"}' } }] } }] }]))
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { content: "完成" } }], usage: { prompt_tokens: 25, completion_tokens: 3 } }]));
    const observed = [];
    const result = await runNativeAgentTask({ workspaceRoot, sessionId: "observed", provider: "openai", model: "test", prompt: "检查",
      runtimeContext: { taskId: "delegated-native", taskRunId: "native-run", traceId: "root", parentTaskRunId: "parent" }, onRuntimeEvent: event => observed.push(event) });
    expect(result.ok).toBe(true);
    const file = path.join(getUfooPaths(workspaceRoot).agentDir, "ucode", "runtimes", "observed", "events.jsonl");
    const events = fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
    expect(events).toEqual(observed.filter((event) => !event.ephemeral));
    expect(observed.some((event) => event.type === "thinking.delta" && event.ephemeral === true)).toBe(true);
    expect(events.some((event) => ["thinking.delta", "message.delta", "model.phase"].includes(event.type))).toBe(false);
    expect(events.every(event => event.taskId === "delegated-native" && event.traceId === "root" && event.parentTaskRunId === "parent")).toBe(true);
    expect(events.filter(event => ["tool.started", "tool.completed"].includes(event.type)).map(event => event.toolCallId)).toEqual(["native-call", "native-call"]);
    expect(events.find(event => event.type === "model.completed")).toMatchObject({ durationMs: expect.any(Number), firstThinkingAt: expect.any(String) });
    expect(events.at(-1).type).toBe("task.completed");
  });

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.UFOO_UCODE_BASE_URL;
    delete process.env.UFOO_UCODE_API_KEY;
    delete process.env.UFOO_CODEX_BASE_URL;
    delete process.env.UFOO_UCODE_PROVIDER;
    delete process.env.UFOO_UCODE_MODEL;
    delete process.env.UFOO_UCODE_MAX_TOOL_CALLS;
    delete process.env.UFOO_UCODE_MAX_TOOL_ERRORS;
    delete process.env.UFOO_UCODE_MAX_TOKENS;
    delete process.env.UFOO_UCODE_THINKING;
    delete process.env.UFOO_UCODE_THINKING_BUDGET_TOKENS;
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-native-runner-"));
    fs.mkdirSync(path.join(workspaceRoot, ".ufoo"), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, ".ufoo", "config.json"), JSON.stringify({
      ucodeProvider: "",
      ucodeModel: "",
      ucodeBaseUrl: "",
      ucodeApiKey: "",
      agentProvider: "codex-cli",
      agentModel: "",
    }, null, 2));
  });

  afterEach(() => {
    try {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  afterAll(() => {
    global.fetch = originalFetch;
    if (typeof originalOpenAiKey === "string") process.env.OPENAI_API_KEY = originalOpenAiKey;
    else delete process.env.OPENAI_API_KEY;
    if (typeof originalOpenAiBase === "string") process.env.OPENAI_BASE_URL = originalOpenAiBase;
    else delete process.env.OPENAI_BASE_URL;
    if (typeof originalAnthropicBase === "string") process.env.ANTHROPIC_BASE_URL = originalAnthropicBase;
    else delete process.env.ANTHROPIC_BASE_URL;
    if (typeof originalUfooBase === "string") process.env.UFOO_UCODE_BASE_URL = originalUfooBase;
    else delete process.env.UFOO_UCODE_BASE_URL;
    if (typeof originalUfooKey === "string") process.env.UFOO_UCODE_API_KEY = originalUfooKey;
    else delete process.env.UFOO_UCODE_API_KEY;
    if (typeof originalCodexBase === "string") process.env.UFOO_CODEX_BASE_URL = originalCodexBase;
    else delete process.env.UFOO_CODEX_BASE_URL;
    if (typeof originalUcodeProvider === "string") process.env.UFOO_UCODE_PROVIDER = originalUcodeProvider;
    else delete process.env.UFOO_UCODE_PROVIDER;
    if (typeof originalUcodeModel === "string") process.env.UFOO_UCODE_MODEL = originalUcodeModel;
    else delete process.env.UFOO_UCODE_MODEL;
    if (typeof originalMaxToolCalls === "string") process.env.UFOO_UCODE_MAX_TOOL_CALLS = originalMaxToolCalls;
    else delete process.env.UFOO_UCODE_MAX_TOOL_CALLS;
    if (typeof originalMaxToolErrors === "string") process.env.UFOO_UCODE_MAX_TOOL_ERRORS = originalMaxToolErrors;
    else delete process.env.UFOO_UCODE_MAX_TOOL_ERRORS;
    if (typeof originalMaxTokens === "string") process.env.UFOO_UCODE_MAX_TOKENS = originalMaxTokens;
    else delete process.env.UFOO_UCODE_MAX_TOKENS;
    if (typeof originalThinkingBudget === "string") process.env.UFOO_UCODE_THINKING_BUDGET_TOKENS = originalThinkingBudget;
    else delete process.env.UFOO_UCODE_THINKING_BUDGET_TOKENS;
    if (typeof originalThinking === "string") process.env.UFOO_UCODE_THINKING = originalThinking;
    else delete process.env.UFOO_UCODE_THINKING;
  });

  test("allows ten minutes to connect and disables Undici's implicit SSE idle timeouts", () => {
    expect(createNativeSseDispatcher()).toBe(mockSseDispatcher);
    expect(mockUndiciAgent).toHaveBeenCalledWith({
      connectTimeout: 600000,
      headersTimeout: 0,
      bodyTimeout: 0,
    });
  });

  test("streams model output through openai-compatible provider", async () => {
    global.fetch.mockResolvedValueOnce(makeSseResponse([
      { choices: [{ delta: { content: "Hello" } }] },
      { choices: [{ delta: { content: " world" } }] },
    ]));

    const deltas = [];
    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "openai",
      model: "gpt-test",
      onStreamDelta: (delta) => deltas.push(delta),
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("Hello world");
    expect(result.finalText).toBe("Hello world");
    expect(result.streamed).toBe(true);
    expect(deltas).toEqual(["Hello", " world"]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/chat/completions");
    expect(global.fetch.mock.calls[0][1].dispatcher).toBe(mockSseDispatcher);
  });

  test("native ucode exposes the shared browser capability with stable schemas across rounds", async () => {
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "browser-status", type: "function",
        function: { name: "browser__status", arguments: '{}' } }] } }] }]))
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { content: "Chrome connection needs setup." } }] }]));
    const result = await runNativeAgentTask({ workspaceRoot, contextPolicy: { toolCatalog: "v2" }, sessionId: "browser-status", prompt: "inspect browser status", provider: "openai", model: "gpt-test" });
    expect(result.ok).toBe(true);
    const [first, second] = global.fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(first.tools.map(tool => tool.function.name)).toContain("browser__status");
    expect(second.tools).toEqual(first.tools);
    expect(JSON.parse(second.messages.find(message => message.tool_call_id === "browser-status").content)).toMatchObject({ ok: true, state: "disconnected" });
    expect(runToolCall).not.toHaveBeenCalled();
  });

  test.each([100_000, undefined])("reports a short turn budget only on successful edits (%s ms)", async (timeoutMs) => {
    let now = Date.now();
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
    const edits = ids => ids.map(id => call(id, "edit_file", { path: "a.txt", find: id, replace: "new" }));
    const toolResponse = calls => makeSseResponse([{ choices: [{ delta: {
      tool_calls: calls.map((item, index) => ({ ...item, index })),
    } }] }]);
    try {
      runToolCall.mockImplementationOnce(() => ({ ok: true, content: "text" }))
        .mockImplementationOnce(() => ({ ok: false, error: "find pattern not found" }));
      global.fetch
        .mockResolvedValueOnce(toolResponse([call("read", "read_file", { path: "a.txt" }), ...edits(["failed"]),
          call("first", "write_file", { path: "a.txt", content: "test" }), ...edits(["next"])]))
        .mockImplementationOnce(async () => {
          now += 55_000;
          return toolResponse(edits(["later", "last"]));
        })
        .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { content: "Done" } }] }]));
      const result = await runNativeAgentTask({ workspaceRoot, prompt: "Change a.txt", provider: "openai", model: "test", timeoutMs });
      expect(result.ok).toBe(true);
      const requests = global.fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
      const last = requests.at(-1);
      const receipts = last.messages.filter(msg => msg.role === "tool");
      expect(receipts).toHaveLength(6);
      const notices = receipts.flatMap(msg => {
        const notice = JSON.parse(msg.content).turnBudget;
        return notice ? [[msg.tool_call_id, notice.remainingSecondsAtEdit]] : [];
      });
      expect(notices).toEqual(timeoutMs ? [["first", 100], ["later", 45]] : []);
      expect(last.tools).toEqual(requests[0].tools);
      expect(last.messages.filter(msg => msg.role === "system")).toEqual(requests[0].messages.filter(msg => msg.role === "system"));
    } finally {
      clock.mockRestore();
    }
  });

  test("returns completed conversation batches when a later provider request throws", async () => {
    global.fetch.mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "read-before-failure", type: "function",
      function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] } }] }])).mockRejectedValueOnce(new Error("provider unavailable"));
    const commits = [];
    const result = await runNativeAgentTask({ workspaceRoot, prompt: "read a.txt", provider: "openai", model: "gpt-test",
      onConversationUpdate: update => commits.push(update.turnItems) });
    expect(result).toMatchObject({ ok: false, error: "provider unavailable", usage: { turns: 1 } });
    expect(result.turnItems).toHaveLength(2);
    expect(result.turnItems[1]).toMatchObject({ role: "tool", tool_call_id: "read-before-failure" });
    expect(commits).toEqual([result.turnItems]);
    expect(runToolCall).toHaveBeenCalledTimes(1);
  });

  test("surfaces the underlying Undici error code after retries fail", async () => {
    const cause = Object.assign(new Error("Body Timeout Error"), {
      code: "UND_ERR_BODY_TIMEOUT",
    });
    const fetchError = Object.assign(new TypeError("fetch failed"), { cause });
    global.fetch.mockRejectedValue(fetchError);

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "openai",
      model: "gpt-test",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("fetch failed (UND_ERR_BODY_TIMEOUT: Body Timeout Error)");
    expect(global.fetch).toHaveBeenCalledTimes(4);
  }, 10000);

  test("network retries preserve prior tool results without executing the tool again", async () => {
    const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET", message: "connection reset" } });
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "read-once", type: "function",
        function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] } }] }]))
      .mockRejectedValueOnce(reset)
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { content: "done" } }] }]));
    const result = await runNativeAgentTask({ workspaceRoot, prompt: "read a.txt", provider: "openai", model: "gpt-test" });
    expect(result.ok).toBe(true);
    expect(runToolCall).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(global.fetch.mock.calls[1][1].body).toBe(global.fetch.mock.calls[2][1].body);
    expect(JSON.parse(global.fetch.mock.calls[2][1].body).messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "tool", tool_call_id: "read-once" }),
    ]));
  });

  test("streams Grok Build through Responses with CLIProxyAPI identity and session id", async () => {
    global.fetch.mockResolvedValueOnce(makeResponsesSseResponse([
      { type: "response.output_text.delta", delta: "hello" },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          usage: { input_tokens: 4, output_tokens: 1 },
          output: [],
        },
      },
    ]));

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "say hello",
      provider: "grok-build",
      model: "grok-4.6",
      sessionId: "grok-session-1",
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("hello");
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toContain("/v1/responses");
    expect(init.headers["x-grok-conv-id"]).toBe("grok-session-1");
    expect(init.headers["User-Agent"]).toContain("grok-shell/");
    const body = JSON.parse(init.body);
    expect(body.stream).toBe(true);
    expect(body.input).toEqual([{
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "say hello" }],
    }]);
  });

  test("replays and persists encrypted Responses reasoning for later provider requests", async () => {
    global.fetch
      .mockResolvedValueOnce(makeResponsesSseResponse([
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "rs_1",
            type: "reasoning",
            summary: [],
            encrypted_content: "encrypted-reasoning-tool-turn",
          },
        },
        {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            id: "fc_1",
            type: "function_call",
            call_id: "call_read_1",
            name: "read_file",
            arguments: '{"path":"README.md"}',
          },
        },
        {
          type: "response.completed",
          response: {
            id: "resp_tool_1",
            status: "completed",
            output: [],
          },
        },
      ]))
      .mockResolvedValueOnce(makeResponsesSseResponse([{
        type: "response.completed",
        response: {
          id: "resp_tool_2",
          status: "completed",
          output: [{
            id: "msg_1",
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "done" }],
          }],
        },
      }]));
    runToolCall.mockReturnValue({ ok: true, content: "file content" });

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "read the file",
      provider: "grok-build",
      model: "grok-4.6",
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("done");
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(secondBody.input.map((item) => item.type)).toEqual([
      "message",
      "reasoning",
      "function_call",
      "function_call_output",
    ]);
    expect(secondBody.input[1]).toMatchObject({
      id: "rs_1",
      type: "reasoning",
      encrypted_content: "encrypted-reasoning-tool-turn",
    });
    expect(secondBody.input[2]).toMatchObject({
      type: "function_call",
      call_id: "call_read_1",
      name: "read_file",
    });
    expect(secondBody.input[3]).toMatchObject({
      type: "function_call_output",
      call_id: "call_read_1",
    });
    expect(result.messages.find(message => message.responsesContinuation)?.responsesContinuation.items[0].encrypted_content).toBe("encrypted-reasoning-tool-turn");
    expect(result.turnItems.find(message => message.responsesContinuation)?.responsesContinuation.items[0].encrypted_content).toBe("encrypted-reasoning-tool-turn");
  });

  test("ucode restores its task deadline independently of working notes", async () => {
    const contextPolicy = { persistentBudget: true, activeWindow: true };
    const input = { workspaceRoot, provider: "openai", model: "gpt-test", prompt: "test",
      sessionId: "budget", logicalTurnId: "turn", contextPolicy };
    const deadline = Date.now() + 30000;
    global.fetch.mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { tool_calls: [
      { index: 0, id: "ask", type: "function", function: { name: "request_user_input",
        arguments: JSON.stringify({ kind: "choice", prompt: "Which?", options: ["a", "b"] }) } },
    ] } }] }]));
    const paused = await runNativeAgentTask({ ...input, taskDeadlineMs: deadline });
    expect(paused.waitingUserInteraction).toBe(true);
    expect(paused.executionState.taskDeadlineMs).toBe(deadline);
    const request = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(request.tools.some(t => t.function.name === "new_context")).toBe(true);
    expect(JSON.stringify(request)).toContain(new Date(deadline).toISOString());
    expect(JSON.stringify(paused.messages)).not.toContain("runtime_budget");
    const clock = jest.spyOn(Date, "now").mockReturnValue(deadline + 1);
    try {
      const expired = await runNativeAgentTask({ ...input, resume: true, historyOffset: 0,
        messages: [...paused.messages, { role: "tool", tool_call_id: "ask", content: "a" }],
        executionState: { ...paused.executionState, pendingUserInteraction: null } });
      expect(expired.ok).toBe(false);
      expect(expired.error).toContain("timeout");
      expect(global.fetch).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); }
  });

  test("ucode keeps note bodies out of the journal, tool events and closed execution state", async () => {
    const calls = [];
    const checkpoints = [];
    const note = { expected_version: 0, failure: "private-route", next: "check build" };
    global.fetch.mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { tool_calls: [
      { index: 0, id: "n1", type: "function", function: { name: "notes__replace", arguments: JSON.stringify(note) } },
    ] } }] }])).mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { content: "done" } }] }]));
    const result = await runNativeAgentTask({ workspaceRoot, provider: "openai", model: "gpt-test", prompt: "test",
      sessionId: "private-session", logicalTurnId: "one", contextPolicy: { workingContext: true, taskNotes: true },
      onRuntimeEvent: event => calls.push(event), onConversationUpdate: data => checkpoints.push(data) });
    expect(result.ok).toBe(true);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).tools.some(t => t.function.name === "notes__replace")).toBe(true);
    expect(global.fetch.mock.calls[1][1].body).toContain("private-route");
    expect(JSON.stringify(checkpoints[0].executionState.taskNotes)).toContain("private-route");
    expect(JSON.stringify([result, calls, checkpoints.map(c => c.turnItems)])).not.toContain("private-route");
  });

  test.each([true, false])("ucode recovery requires a scoped offset and stays off the transcript (scoped=%s)", async scoped => {
    global.fetch.mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { content: "reviewed" } }] }]));
    const messages = [
      { role: "system", content: "Available tools: bash" },
      { role: "user", content: "unrelated task" }, { role: "assistant", content: "done" },
      { role: "user", content: "verify reconnect" },
      { role: "assistant", content: null, tool_calls: [{ id: "check-1", type: "function", function: { name: "bash", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "check-1", content: JSON.stringify({ ok: true, code: 0 }) },
    ];
    const result = await runNativeAgentTask({ workspaceRoot, provider: "openai", model: "gpt-test",
      messages, resume: true, systemPrompt: "Use exec_command", sessionId: "recover", logicalTurnId: "turn-17",
      historyOffset: scoped ? 2 : null, contextPolicy: { cacheStrategy: "stable-prefix" } });
    expect(result.ok).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const request = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(request.tools.some(t => t.function.name === "notes__replace")).toBe(false);
    expect(request.tools.map(t => t.function.name)).toContain("exec_command");
    expect(request.tools.map(t => t.function.name)).not.toContain("bash");
    expect(request.messages[0].content).toBe("Use exec_command");
    expect(messages[0].content).toBe("Available tools: bash");
    expect(request.messages.find(m => m.tool_calls?.[0].id === "check-1").tool_calls[0].function.name).toBe("bash");
    const projected = request.messages.filter(m => m.content?.includes("<working_context>"));
    expect(projected).toHaveLength(scoped ? 1 : 0);
    if (scoped) {
      expect(projected[0].content).toContain("check-1");
      expect(projected[0].content).not.toContain("unrelated task");
    }
    expect(JSON.stringify(result.messages)).not.toContain("<working_context>");
  });

  test("preserves multi-turn message history between openai-native turns", async () => {
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: { content: "first answer" } }] },
      ]))
      .mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: { content: "second answer" } }] },
      ]));

    const first = await runNativeAgentTask({
      workspaceRoot,
      prompt: "first question",
      provider: "openai",
      model: "gpt-test",
      systemPrompt: "project rules",
    });

    const second = await runNativeAgentTask({
      workspaceRoot,
      prompt: "second question",
      provider: "openai",
      model: "gpt-test",
      systemPrompt: "project rules",
      messages: first.messages,
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(first.messages).toEqual(expect.arrayContaining([
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
    ]));
    expect(first.turnItems).toEqual([
      { role: "assistant", content: "first answer" },
    ]);

    const secondRequestPayload = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(secondRequestPayload.messages).toEqual(expect.arrayContaining([
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second question" },
    ]));
    expect(second.messages).toEqual(expect.arrayContaining([
      { role: "assistant", content: "second answer" },
    ]));
    expect(second.turnItems).toEqual([
      { role: "assistant", content: "second answer" },
    ]);
  });

  test.each(["openai-chat", "openai-responses", "anthropic-messages"])(
    "%s sends each image only once and supports reading it again",
    async (transport) => {
      const anthropic = transport === "anthropic-messages";
      const responses = transport === "openai-responses";
      if (responses) process.env.UFOO_UCODE_BASE_URL = "https://example.test/v1/responses";
      const reply = (name, id, imagePath) => {
        const args = { path: imagePath };
        if (anthropic) return { content: name
          ? [{ type: "tool_use", id, name, input: args }]
          : [{ type: "text", text: "done" }] };
        if (responses) return { status: "completed", output: name
          ? [{ type: "function_call", call_id: id, name, arguments: JSON.stringify(args) }]
          : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }] };
        return { choices: [{ message: name
          ? { tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }
          : { content: "done" } }] };
      };
      // A -> B -> ordinary tool -> A again -> final answer.
      for (const data of [
        reply("view_image", "img1", "a.png"),
        reply("view_image", "img2", "b.png"),
        reply("read_file", "text1", "note.txt"),
        reply("view_image", "img3", "a.png"),
        reply(),
      ]) global.fetch.mockResolvedValueOnce(responses
        ? makeResponsesSseResponse([{ type: "response.completed", response: data }])
        : { ok: true, json: async () => data });
      const imageResult = (imagePath, base64) => ({
        ok: true, kind: "image", path: imagePath, mediaType: "image/png", bytes: 3, base64,
      });
      runToolCall
        .mockReturnValueOnce(imageResult("a.png", "QUFB"))
        .mockReturnValueOnce(imageResult("b.png", "QkJC"))
        .mockReturnValueOnce({ ok: true, content: "note" })
        .mockReturnValueOnce(imageResult("a.png", "QUFB"));

      const imageCommits = [];
      const result = await runNativeAgentTask({
        workspaceRoot, prompt: "inspect images", model: "test-model",
        provider: anthropic ? "anthropic" : "openai",
        onConversationUpdate: update => imageCommits.push(update.turnItems.map(message => message.role)),
      });
      expect(result.ok).toBe(true);
      for (const committedRoles of imageCommits) expect(result.turnItems.slice(0, committedRoles.length).map(message => message.role)).toEqual(committedRoles);
      const requests = global.fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
      expect(requests).toHaveLength(5);
      const visuals = (value) => {
        if (Array.isArray(value)) return value.flatMap(visuals);
        if (!value || typeof value !== "object") return [];
        if (["image", "image_url", "input_image"].includes(value.type)) return [value];
        return Object.values(value).flatMap(visuals);
      };
      expect(requests.map((request) => visuals(request).length)).toEqual([0, 1, 1, 0, 1]);
      expect(JSON.stringify(visuals(requests[1]))).toContain("QUFB");
      expect(JSON.stringify(visuals(requests[2]))).toContain("QkJC");
      expect(JSON.stringify(requests[2])).not.toContain("QUFB");
      expect(JSON.stringify(requests[3])).toContain("a.png");
      expect(JSON.stringify(requests[3])).toContain("b.png");
      expect(JSON.stringify(visuals(requests[4]))).toContain("QUFB");
      expect(visuals(result.messages)).toEqual([]);
      if (anthropic) {
        const results = requests[3].messages.flatMap((message) => (
          Array.isArray(message.content) ? message.content : []
        )).filter((block) => block.type === "tool_result");
        expect(results.map((block) => block.tool_use_id)).toEqual(["img1", "img2", "text1"]);
      }
    },
  );

  test.each(["user", "user-nudge", "manual-worker", "worker-task", "bus-message", "system_wake"])("only a direct user can name an external file (%s)", async source => {
    const requestKind = ({ "user-nudge": "user", "manual-worker": "bus-message" })[source] || source;
    const external = workspaceRoot + "-report.txt";
    const modelPath = workspaceRoot + "-injected.txt";
    try {
      fs.writeFileSync(external, "explicit");
      fs.writeFileSync(modelPath, "generated");
      global.fetch.mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: { tool_calls: [external, modelPath].map((file, index) => ({
          index, id: "read_" + index, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: file }) },
        })) } }] },
      ])).mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: { content: "done" } }] }]));
      const real = jest.requireActual("../../../src/code/dispatch").runToolCall;
      runToolCall.mockImplementationOnce(real).mockImplementationOnce(real);
      const interjection = source === "user-nudge";
      const result = await runNativeAgentTask({ workspaceRoot, provider: "openai", model: "gpt-test",
        permissionMode: "auto_edit", prompt: "Expanded instructions " + modelPath,
        ...(["user", "manual-worker"].includes(source) ? { userFilePaths: [external] } : {}),
        ...(interjection ? { userFilePaths: [] } : {}),
        ...(interjection ? { executionState: { pendingUserPrompts: [{ text: "Read " + external }] } } : {}),
        runtimeContext: { requestKind } });
      expect(result.ok).toBe(true);
      expect(runToolCall.mock.results.map(r => r.value.ok)).toEqual([requestKind === "user" || source === "manual-worker", false]);
    } finally {
      fs.rmSync(external, { force: true });
      fs.rmSync(modelPath, { force: true });
    }
  });

  test("executes core tool call from model and emits start event immediately", async () => {
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "read_file",
                      arguments: '{"path":"AGENTS.md"}',
                    },
                  },
                ],
              },
            },
          ],
        },
      ]))
      .mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: { content: "analysis done" } }] },
      ]));

    runToolCall.mockReturnValueOnce({
      ok: true,
      path: "/repo/AGENTS.md",
      totalLines: 12,
      content: "hello",
    });

    const events = [];
    const result = await runNativeAgentTask({
      workspaceRoot: "/repo",
      prompt: "analyze project",
      provider: "openai",
      model: "gpt-test",
      onToolEvent: (event) => events.push(event),
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("analysis done");
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(runToolCall).toHaveBeenCalledWith(
      { tool: "read", args: { path: "AGENTS.md" } },
      { workspaceRoot: "/repo", cwd: "/repo", signal: expect.any(AbortSignal) }
    );
    expect(events).toEqual([
      {
        tool: "read", logicalName: "read_file", wireName: "read_file", actionId: "read_file_v1",
        phase: "start",
        toolCallId: expect.any(String),
        args: { path: "AGENTS.md" },
        error: "",
      },
      { tool: "read", logicalName: "read_file", wireName: "read_file", actionId: "read_file_v1", phase: "end", toolCallId: expect.any(String), args: { path: "AGENTS.md" }, error: "",
        result: { ok: true, path: "/repo/AGENTS.md", totalLines: 12, content: "hello" } },
    ]);
  });

  test("stops native tools after error limit and allows one tool-free closing request", async () => {
    process.env.UFOO_UCODE_MAX_TOOL_ERRORS = "1";
    global.fetch.mockImplementation(() => Promise.resolve(makeSseResponse([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_bad_bash",
                  type: "function",
                  function: {
                    name: "exec_command",
                    arguments: '{"command":"exit 1"}',
                  },
                },
              ],
            },
          },
        ],
      },
    ])));
    runToolCall.mockReturnValue({
      ok: false,
      code: 1,
      stdout: "",
      stderr: "",
      error: "command exited with 1",
    });

    const events = [];
    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "run failing command",
      provider: "openai",
      model: "gpt-test",
      onToolEvent: (event) => events.push(event),
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("tool error budget exceeded (1)");
    expect(result.error).toContain("bash: command exited with 1");
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(global.fetch.mock.calls[1][1].body).tools || []).toEqual([]);
    expect(runToolCall).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      {
        tool: "bash", logicalName: "exec_command", wireName: "exec_command", actionId: "exec_command_v1",
        phase: "start",
        toolCallId: "call_bad_bash",
        args: { action: "run", command: "exit 1" },
        error: "",
      },
      {
        tool: "bash", logicalName: "exec_command", wireName: "exec_command", actionId: "exec_command_v1",
        phase: "error",
        toolCallId: "call_bad_bash",
        args: { action: "run", command: "exit 1" },
        error: "command exited with 1",
      },
    ]);
  });

  test("streams model output through anthropic messages transport", async () => {
    const sse = [
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" there"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n");

    global.fetch.mockResolvedValueOnce(new Response(sse, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
      },
    }));

    const deltas = [];
    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "anthropic",
      model: "claude-opus-4-6",
      onStreamDelta: (delta) => deltas.push(delta),
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("Hi there");
    expect(deltas).toEqual(["Hi", " there"]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toBe("https://api.anthropic.com/v1/messages");
  });

  test("emits phase events for openai with reasoning_content and tool_request", async () => {
    global.fetch.mockResolvedValueOnce(makeSseResponse([
      { choices: [{ delta: { reasoning_content: "let me think" } }] },
      { choices: [{ delta: { content: "Hello" } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_a",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"AGENTS.md"}' },
                },
              ],
            },
          },
        ],
      },
    ]));
    runToolCall.mockReturnValue({ ok: true, content: "ok" });
    global.fetch.mockResolvedValueOnce(makeSseResponse([
      { choices: [{ delta: { content: "done" } }] },
    ]));

    const phaseEvents = [];
    const thinkingDeltas = [];
    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "go",
      provider: "openai",
      model: "gpt-test",
      onPhase: (event) => phaseEvents.push(event),
      onThinkingDelta: (text) => thinkingDeltas.push(text),
    });

    expect(result.ok).toBe(true);
    expect(thinkingDeltas).toEqual(["let me think"]);
    const types = phaseEvents.map((e) => e.type);
    expect(types).toContain("request_start");
    expect(types).toContain("thinking_delta");
    expect(types).toContain("text_delta");
    expect(types).toContain("tool_request");
    const toolReq = phaseEvents.find((e) => e.type === "tool_request");
    expect(toolReq.name).toBe("read_file");
  });

  test.each(["sse", "sse tail", "json"])("reports OpenAI output truncation without committing partial text or running tools (%s)", async (format) => {
    const partial = {
      content: "Partial answer",
      reasoning_content: "Still thinking",
      tool_calls: [{ index: 0, id: "partial-call", type: "function",
        function: { name: "read_file", arguments: '{"path":"AGENTS.md"}' } }],
    };
    const response = format === "json"
      ? Response.json({ choices: [{ message: partial, finish_reason: "length" }] })
      : format === "sse tail"
        ? new Response(`data: ${JSON.stringify({ choices: [{ delta: partial }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] })}`, {
          headers: { "content-type": "text/event-stream" },
        })
        : makeSseResponse([
          { choices: [{ delta: partial }] },
          { choices: [{ delta: {}, finish_reason: "length" }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
        ]);
    global.fetch.mockResolvedValueOnce(response);
    const thinking = [];
    const result = await runNativeAgentTask({
      workspaceRoot, prompt: "go", provider: "openai", model: "gpt-test",
      onThinkingDelta: text => thinking.push(text),
    });

    expect(result).toMatchObject({ ok: false, stopReason: "output_truncated", finalText: "" });
    expect(result.messages.some(message => message.role === "assistant")).toBe(false);
    expect(runToolCall).not.toHaveBeenCalled();
    expect(thinking).toEqual(["Still thinking"]);
    const eventsPath = path.join(getUfooPaths(workspaceRoot).agentDir, "ucode", "runtimes", result.sessionId, "events.jsonl");
    const events = fs.readFileSync(eventsPath, "utf8").trim().split("\n").map(JSON.parse);
    expect(events).toContainEqual(expect.objectContaining({ type: "model.completed", finishReason: "length" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "task.failed" }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: "task.completed" }));
  });

  test("emits phase events for anthropic with thinking_delta", async () => {
    const sse = [
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan first"}}',
      "",
      "event: content_block_start",
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi"}}',
      "",
      "event: content_block_start",
      'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"t1","name":"read_file","input":{}}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"AGENTS.md\\"}"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n");
    global.fetch.mockResolvedValueOnce(new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));
    runToolCall.mockReturnValue({ ok: true, content: "ok" });
    global.fetch.mockResolvedValueOnce(new Response([
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));

    const phaseEvents = [];
    const thinkingDeltas = [];
    const textDeltas = [];
    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "go",
      provider: "anthropic",
      model: "claude-opus-4-6",
      onPhase: (event) => phaseEvents.push(event),
      onThinkingDelta: (text) => thinkingDeltas.push(text),
      onStreamDelta: (text) => textDeltas.push(text),
    });

    expect(result.ok).toBe(true);
    expect(thinkingDeltas).toEqual(["plan first"]);
    expect(textDeltas).toContain("Hi");
    const types = phaseEvents.map((e) => e.type);
    expect(types).toContain("request_start");
    expect(types).toContain("thinking_delta");
    expect(types).toContain("text_delta");
    expect(types).toContain("tool_request");
    const toolReq = phaseEvents.find((e) => e.type === "tool_request");
    expect(toolReq.name).toBe("read_file");
  });

  test("the default Claude model uses adaptive thinking and medium effort without token budgets", async () => {
    global.fetch.mockResolvedValueOnce(new Response([
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "anthropic",
      model: "",
    });

    expect(result.ok).toBe(true);
    const requestBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(requestBody.model).toBe("claude-opus-5-5");
    expect(requestBody.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(requestBody.output_config).toEqual({ effort: "medium" });
    expect(JSON.stringify(requestBody)).not.toContain("budget_tokens");
  });

  test("named thinking settings control adaptive requests and obsolete budgets are ignored", async () => {
    const makeTextStream = () => new Response([
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });

    process.env.UFOO_UCODE_THINKING = "off";
    for (const obsoleteBudget of ["0", "not-a-number"]) {
      process.env.UFOO_UCODE_THINKING_BUDGET_TOKENS = obsoleteBudget;
      global.fetch.mockResolvedValueOnce(makeTextStream());
      const result = await runNativeAgentTask({
        workspaceRoot,
        prompt: "hello",
        provider: "anthropic",
        model: "claude-opus-4-6",
      });
      expect(result.ok).toBe(true);
      const requestBody = JSON.parse(global.fetch.mock.calls[global.fetch.mock.calls.length - 1][1].body);
      expect(requestBody).not.toHaveProperty("thinking");
    }

    process.env.UFOO_UCODE_THINKING = "high";
    process.env.UFOO_UCODE_THINKING_BUDGET_TOKENS = "4096";
    global.fetch.mockResolvedValueOnce(makeTextStream());
    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "anthropic",
      model: "claude-opus-4-6",
    });
    expect(result.ok).toBe(true);
    const requestBody = JSON.parse(global.fetch.mock.calls[global.fetch.mock.calls.length - 1][1].body);
    expect(requestBody.thinking).toEqual({ type: "adaptive" });
    expect(requestBody.output_config).toEqual({ effort: "high" });
    expect(JSON.stringify(requestBody)).not.toContain("budget_tokens");
  });

  test("accumulates signature_delta and replays signed thinking blocks on tool-use continuation", async () => {
    global.fetch.mockResolvedValueOnce(new Response([
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan first"}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sigA"}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"BC"}}',
      "",
      "event: content_block_start",
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"read_file","input":{}}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"AGENTS.md\\"}"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));
    runToolCall.mockReturnValue({ ok: true, content: "ok" });
    global.fetch.mockResolvedValueOnce(new Response([
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "go",
      provider: "anthropic",
      model: "claude-opus-4-6",
    });

    expect(result.ok).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(global.fetch.mock.calls[1][1].body);
    const assistantMessage = secondBody.messages.find((entry) => entry.role === "assistant");
    expect(assistantMessage).toBeTruthy();
    expect(assistantMessage.content[0]).toEqual({
      type: "thinking",
      thinking: "plan first",
      signature: "sigABC",
    });
    expect(assistantMessage.content.map((block) => block.type)).toEqual(["thinking", "tool_use"]);
  });

  test("uses default agent model when model is missing", async () => {
    global.fetch.mockResolvedValueOnce(makeSseResponse([
      { choices: [{ delta: { content: "Hello" } }] },
    ]));

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "openai",
      model: "",
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("Hello");
    const requestBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(requestBody.model).toBe(defaultAgentModelForProvider("openai"));
  });

  test("returns cancelled when signal aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "analyze project",
      model: "gpt-test",
      signal: controller.signal,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("CLI cancelled");
  });

  test("runtime config maps codex/claude aliases and default url", () => {
    const openaiConfig = resolveRuntimeConfig({
      workspaceRoot,
      provider: "codex-cli",
      model: "gpt-5",
    });
    expect(openaiConfig.provider).toBe("codex");
    expect(openaiConfig.baseUrl).toBe("https://chatgpt.com/backend-api/codex");
    expect(openaiConfig.transport).toBe("openai-responses");

    const anthropicConfig = resolveRuntimeConfig({
      workspaceRoot,
      provider: "claude-code",
      model: "claude-opus-4-6",
    });
    expect(anthropicConfig.provider).toBe("anthropic");
    expect(anthropicConfig.baseUrl).toBe("https://api.anthropic.com/v1");
    expect(anthropicConfig.transport).toBe("anthropic-messages");
  });

  test("explicit custom workers use the project gateway even with a Codex main agent", async () => {
    const baseUrl = "https://worker-gateway.invalid/v1";
    fs.writeFileSync(path.join(workspaceRoot, ".ufoo", "config.json"), JSON.stringify({
      agentProvider: "codex-cli", agentBaseUrl: baseUrl, agentApiKey: "worker-key",
    }));
    const { resolveUpstreamRuntime } = require("../../../src/agents/providers/upstreamRuntime");
    const { resolveUcodeProviderModel } = require("../../../src/code/agent");
    const custom = resolveUcodeProviderModel({ workspaceRoot, provider: "custom", model: "worker-model" });
    expect(resolveRuntimeConfig({ workspaceRoot, ...custom })).toMatchObject({ baseUrl, apiKey: "worker-key" });
    await expect(resolveUpstreamRuntime({ projectRoot: workspaceRoot, ...custom })).resolves.toMatchObject({
      baseUrl, auth: { apiKey: "worker-key" },
    });
    const kimi = resolveUcodeProviderModel({ workspaceRoot, provider: "kimi-cli", model: "k3" });
    expect(kimi.provider).toBe("kimi");
    expect(new URL(resolveRuntimeConfig({ workspaceRoot, ...kimi }).baseUrl).hostname).toBe("api.kimi.com");
  });

  test("runtime config routes Codex API keys to the public OpenAI Responses API", () => {
    process.env.OPENAI_API_KEY = "sk-openai-test";
    process.env.UFOO_CODEX_BASE_URL = "https://chatgpt.example/backend-api/codex";
    const config = resolveRuntimeConfig({
      workspaceRoot,
      provider: "codex",
      model: "gpt-5",
    });
    expect(config.apiKey).toBe("sk-openai-test");
    expect(config.baseUrl).toBe("https://api.openai.com/v1");
    expect(config.transport).toBe("openai-responses");
  });
  test("provider-owned mode never borrows the ucode gateway key or URL", () => {
    process.env.UFOO_UCODE_API_KEY = "gateway-private-key";
    process.env.UFOO_UCODE_BASE_URL = "https://gateway.invalid/v1/messages";
    process.env.OPENAI_API_KEY = "provider-private-key";
    const config = resolveRuntimeConfig({ workspaceRoot, provider: "codex", model: "test", useCodingConfig: false });
    expect(config.apiKey).toBe("provider-private-key");
    expect(config.baseUrl).toBe("https://api.openai.com/v1");
    expect(config.transport).toBe("openai-responses");
    expect(resolveRuntimeConfig({ workspaceRoot, provider: "openai", model: "test" }).apiKey).toBe("gateway-private-key");
  });

  test("native Codex routes an API-key auth file to the public OpenAI API", async () => {
    const authPath = path.join(workspaceRoot, "codex-auth.json");
    fs.writeFileSync(authPath, JSON.stringify({ OPENAI_API_KEY: "sk-auth-file-test" }));
    fs.writeFileSync(path.join(workspaceRoot, ".ufoo", "config.json"), JSON.stringify({
      ucodeProvider: "",
      ucodeModel: "",
      ucodeBaseUrl: "",
      ucodeApiKey: "",
      agentProvider: "codex-cli",
      agentModel: "",
      codexAuthPath: authPath,
    }, null, 2));
    global.fetch.mockResolvedValueOnce(makeResponsesSseResponse([{
      type: "response.completed",
      response: {
        id: "resp_codex_key",
        status: "completed",
        output: [{
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "api key ok" }],
        }],
      },
    }]));

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "codex",
      model: "gpt-5",
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("api key ok");
    expect(global.fetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/responses");
    expect(global.fetch.mock.calls[0][1].headers.authorization).toBe("Bearer sk-auth-file-test");
    expect(global.fetch.mock.calls[0][1].headers["Chatgpt-Account-Id"]).toBeUndefined();
  });

  test("runtime config maps Grok Build to the latest Responses transport", () => {
    const config = resolveRuntimeConfig({
      workspaceRoot,
      provider: "grok-build",
    });
    expect(config.provider).toBe("grok-build");
    expect(config.model).toBe("grok-4.6");
    expect(config.baseUrl).toBe("https://api.x.ai/v1");
    expect(config.transport).toBe("openai-responses");
  });

  test("completion url resolver appends chat endpoint", () => {
    expect(resolveCompletionUrl("https://api.openai.com/v1")).toBe("https://api.openai.com/v1/chat/completions");
    expect(resolveCompletionUrl("https://proxy.example/v1/chat/completions")).toBe("https://proxy.example/v1/chat/completions");
    expect(resolveCompletionUrl("https://gateway.example/api")).toBe("https://gateway.example/api/v1/chat/completions");
  });

  test("anthropic url and transport resolver support generic url config", () => {
    expect(resolveAnthropicMessagesUrl("https://api.anthropic.com/v1")).toBe("https://api.anthropic.com/v1/messages");
    expect(resolveAnthropicMessagesUrl("https://proxy.example/v1/messages")).toBe("https://proxy.example/v1/messages");
    expect(resolveAnthropicMessagesUrl("https://gateway.example/api")).toBe("https://gateway.example/api/v1/messages");

    expect(resolveTransport({ provider: "openai", baseUrl: "https://api.openai.com/v1" })).toBe("openai-chat");
    expect(resolveTransport({ provider: "anthropic", baseUrl: "https://api.anthropic.com/v1" })).toBe("anthropic-messages");
    expect(resolveTransport({ provider: "", baseUrl: "https://gateway.example/messages" })).toBe("openai-chat");
  });

  test("resolveTransport handles various provider/url combos", () => {
    expect(resolveTransport({ provider: "codex-cli" })).toBe("openai-responses");
    expect(resolveTransport({ provider: "claude-cli" })).toBe("anthropic-messages");
    expect(resolveTransport({ provider: "", baseUrl: "" })).toBe("openai-chat");
    expect(resolveTransport({ provider: "", baseUrl: "https://api.anthropic.com/v1" })).toBe("openai-chat");
  });

  test("resolveRuntimeConfig uses env vars", () => {
    process.env.UFOO_UCODE_PROVIDER = "anthropic";
    process.env.UFOO_UCODE_MODEL = "claude-sonnet";
    const config = resolveRuntimeConfig(workspaceRoot);
    expect(config.provider).toBe("anthropic");
    expect(config.model).toBe("claude-sonnet");
  });

  test("resolveTransport maps kimi aliases to openai-chat", () => {
    expect(resolveTransport({ provider: "kimi" })).toBe("openai-chat");
    expect(resolveTransport({ provider: "kimi-code" })).toBe("openai-chat");
    expect(resolveTransport({ provider: "moonshot" })).toBe("openai-chat");
  });

  test("runtime config maps kimi aliases with default url and model", () => {
    const kimiHome = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-kimi-home-"));
    process.env.KIMI_CODE_HOME = kimiHome;
    try {
      for (const alias of ["kimi", "kimi-cli", "kimi-code", "moonshot"]) {
        const config = resolveRuntimeConfig({ workspaceRoot, provider: alias });
        expect(config.provider).toBe("kimi");
        expect(config.baseUrl).toBe("https://api.kimi.com/coding/v1");
        expect(config.model).toBe("k3");
        expect(config.transport).toBe("openai-chat");
        expect(config.apiKey).toBe("");
      }
    } finally {
      delete process.env.KIMI_CODE_HOME;
      fs.rmSync(kimiHome, { recursive: true, force: true });
    }
  });

  test("runtime config reads kimi credential file for apiKey", () => {
    const kimiHome = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-kimi-home-"));
    const credentialDir = path.join(kimiHome, "credentials");
    fs.mkdirSync(credentialDir, { recursive: true });
    fs.writeFileSync(path.join(credentialDir, "kimi-code.json"), JSON.stringify({
      access_token: "kimi-access-1",
      refresh_token: "kimi-refresh-1",
      expires_at: Math.floor((Date.now() + 3600 * 1000) / 1000),
    }));
    process.env.KIMI_CODE_HOME = kimiHome;
    try {
      const config = resolveRuntimeConfig({ workspaceRoot, provider: "kimi" });
      expect(config.apiKey).toBe("kimi-access-1");
      expect(config.apiKeySource).toBe("kimi-credential");
      expect(config.kimiCredentialState).toBe("fresh");

      process.env.UFOO_UCODE_API_KEY = "explicit-key";
      const overridden = resolveRuntimeConfig({ workspaceRoot, provider: "kimi" });
      expect(overridden.apiKey).toBe("explicit-key");
      expect(overridden.apiKeySource).toBe("explicit");
    } finally {
      delete process.env.KIMI_CODE_HOME;
      delete process.env.UFOO_UCODE_API_KEY;
      fs.rmSync(kimiHome, { recursive: true, force: true });
    }
  });

  test("kimi run refreshes near-expiry credential before the chat request", async () => {
    const kimiHome = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-kimi-home-"));
    const credentialDir = path.join(kimiHome, "credentials");
    fs.mkdirSync(credentialDir, { recursive: true });
    const credentialPath = path.join(credentialDir, "kimi-code.json");
    fs.writeFileSync(credentialPath, JSON.stringify({
      access_token: "kimi-access-old",
      refresh_token: "kimi-refresh-old",
      expires_at: Math.floor((Date.now() + 60 * 1000) / 1000),
    }));
    process.env.KIMI_CODE_HOME = kimiHome;

    global.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: "kimi-access-new",
        refresh_token: "kimi-refresh-new",
        token_type: "Bearer",
        expires_in: 3600,
      }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: { content: "ok" } }] },
      ]));

    try {
      const result = await runNativeAgentTask({
        workspaceRoot,
        prompt: "Reply with exactly: ok",
        provider: "kimi",
      });

      expect(result.ok).toBe(true);
      expect(result.output).toBe("ok");
      expect(global.fetch).toHaveBeenCalledTimes(2);

      const [refreshUrl, refreshInit] = global.fetch.mock.calls[0];
      expect(refreshUrl).toBe("https://auth.kimi.com/api/oauth/token");
      expect(refreshInit.method).toBe("POST");
      expect(String(refreshInit.body)).toContain("grant_type=refresh_token");
      expect(String(refreshInit.body)).toContain("refresh_token=kimi-refresh-old");

      const [chatUrl, chatInit] = global.fetch.mock.calls[1];
      expect(chatUrl).toBe("https://api.kimi.com/coding/v1/chat/completions");
      expect(chatInit.headers.authorization).toBe("Bearer kimi-access-new");
      expect(JSON.parse(chatInit.body).model).toBe("k3");

      const saved = JSON.parse(fs.readFileSync(credentialPath, "utf8"));
      expect(saved.access_token).toBe("kimi-access-new");
    } finally {
      delete process.env.KIMI_CODE_HOME;
      fs.rmSync(kimiHome, { recursive: true, force: true });
    }
  });

  test("kimi run uses fresh credential without a refresh round-trip", async () => {
    const kimiHome = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-kimi-home-"));
    const credentialDir = path.join(kimiHome, "credentials");
    fs.mkdirSync(credentialDir, { recursive: true });
    fs.writeFileSync(path.join(credentialDir, "kimi-code.json"), JSON.stringify({
      access_token: "kimi-access-fresh",
      refresh_token: "kimi-refresh-fresh",
      expires_at: Math.floor((Date.now() + 3600 * 1000) / 1000),
    }));
    process.env.KIMI_CODE_HOME = kimiHome;

    global.fetch.mockResolvedValueOnce(makeSseResponse([
      { choices: [{ delta: { content: "ok" } }] },
    ]));

    try {
      const result = await runNativeAgentTask({
        workspaceRoot,
        prompt: "Reply with exactly: ok",
        provider: "kimi",
      });

      expect(result.ok).toBe(true);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [chatUrl, chatInit] = global.fetch.mock.calls[0];
      expect(chatUrl).toBe("https://api.kimi.com/coding/v1/chat/completions");
      expect(chatInit.headers.authorization).toBe("Bearer kimi-access-fresh");
      // Kimi k3 rejects any temperature other than 1.
      expect(JSON.parse(chatInit.body).temperature).toBe(1);
    } finally {
      delete process.env.KIMI_CODE_HOME;
      fs.rmSync(kimiHome, { recursive: true, force: true });
    }
  });

  test("sends 32K default max_tokens across transports", async () => {
    global.fetch.mockResolvedValueOnce(makeSseResponse([
      { choices: [{ delta: { content: "ok" } }] },
    ]));
    const openAiResult = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hi",
      provider: "openai",
      model: "gpt-test",
    });
    expect(openAiResult.ok).toBe(true);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).max_tokens).toBe(32768);

    const anthropicSse = [
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n");
    global.fetch.mockResolvedValueOnce(new Response(anthropicSse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));
    const anthropicResult = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hi",
      provider: "anthropic",
      model: "claude-opus-4-6",
    });
    expect(anthropicResult.ok).toBe(true);
    expect(JSON.parse(global.fetch.mock.calls[1][1].body).max_tokens).toBe(32768);
  });

  test("legacy models receive no budget-based thinking parameters", async () => {
    process.env.UFOO_UCODE_THINKING = "max";
    global.fetch.mockResolvedValueOnce(new Response(
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ));
    const result = await runNativeAgentTask({ workspaceRoot, prompt: "hi", provider: "anthropic", model: "claude-sonnet-4-5" });
    expect(result.ok).toBe(true);
    const payload = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(payload.max_tokens).toBe(32768);
    expect(payload).not.toHaveProperty("thinking");
    expect(payload).not.toHaveProperty("output_config");
  });

  test("UFOO_UCODE_MAX_TOKENS overrides max_tokens for both transports", async () => {
    process.env.UFOO_UCODE_MAX_TOKENS = "32000";
    global.fetch.mockResolvedValueOnce(makeSseResponse([
      { choices: [{ delta: { content: "ok" } }] },
    ]));
    const openAiResult = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hi",
      provider: "openai",
      model: "gpt-test",
    });
    expect(openAiResult.ok).toBe(true);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).max_tokens).toBe(32000);

    global.fetch.mockResolvedValueOnce(new Response(
      "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } }
    ));
    const anthropicResult = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hi",
      provider: "anthropic",
      model: "claude-opus-4-6",
    });
    expect(anthropicResult.ok).toBe(true);
    expect(JSON.parse(global.fetch.mock.calls[1][1].body).max_tokens).toBe(32000);
  });

  test("invalid UFOO_UCODE_MAX_TOKENS falls back to transport defaults", async () => {
    process.env.UFOO_UCODE_MAX_TOKENS = "not-a-number";
    global.fetch.mockResolvedValueOnce(makeSseResponse([
      { choices: [{ delta: { content: "ok" } }] },
    ]));
    const openAiResult = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hi",
      provider: "openai",
      model: "gpt-test",
    });
    expect(openAiResult.ok).toBe(true);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).max_tokens).toBe(32768);

    process.env.UFOO_UCODE_MAX_TOKENS = "-5";
    global.fetch.mockResolvedValueOnce(new Response(
      "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } }
    ));
    const anthropicResult = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hi",
      provider: "anthropic",
      model: "claude-opus-4-6",
    });
    expect(anthropicResult.ok).toBe(true);
    expect(JSON.parse(global.fetch.mock.calls[1][1].body).max_tokens).toBe(32768);
  });

  test("does not collapse parallel tool calls when stream omits index", async () => {
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { id: "call_2", type: "function", function: { name: "exec_command", arguments: '{"command":"ls"}' } },
                ],
              },
            },
          ],
        },
      ]))
      .mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: { content: "done" } }] },
      ]));
    runToolCall.mockReturnValue({ ok: true, content: "ok" });

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "go",
      provider: "openai",
      model: "gpt-test",
    });

    expect(result.ok).toBe(true);
    expect(runToolCall).toHaveBeenCalledTimes(2);
    expect(runToolCall).toHaveBeenNthCalledWith(1,
      { tool: "read", args: { path: "a.txt" } },
      { workspaceRoot, cwd: workspaceRoot, signal: expect.any(AbortSignal) }
    );
    expect(runToolCall).toHaveBeenNthCalledWith(2,
      { tool: "bash", args: { action: "run", command: "ls" } },
      { workspaceRoot, cwd: workspaceRoot, signal: expect.any(AbortSignal) }
    );
  });

  test("appends argument fragments without id to the latest synthetic tool call", async () => {
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { function: { arguments: '.txt"}' } },
                ],
              },
            },
          ],
        },
      ]))
      .mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: { content: "done" } }] },
      ]));
    runToolCall.mockReturnValue({ ok: true, content: "ok" });

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "go",
      provider: "openai",
      model: "gpt-test",
    });

    expect(result.ok).toBe(true);
    expect(runToolCall).toHaveBeenCalledTimes(1);
    expect(runToolCall).toHaveBeenCalledWith(
      { tool: "read", args: { path: "a.txt" } },
      { workspaceRoot, cwd: workspaceRoot, signal: expect.any(AbortSignal) }
    );
  });

  test("does not drop blocks after [DONE] within the same SSE batch", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hello"}}]}',
      "",
      "data: [DONE]",
      "",
      'data: {"choices":[{"delta":{"content":" world"}}]}',
      "",
      "",
    ].join("\n");
    const encoder = new TextEncoder();
    global.fetch.mockResolvedValueOnce({
      ok: true,
      body: {
        getReader() {
          let sent = false;
          return {
            read() {
              if (sent) return Promise.resolve({ done: true, value: undefined });
              sent = true;
              return Promise.resolve({ done: false, value: encoder.encode(sse) });
            },
          };
        },
      },
    });

    const deltas = [];
    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "openai",
      model: "gpt-test",
      onStreamDelta: (delta) => deltas.push(delta),
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("Hello world");
    expect(deltas).toEqual(["Hello", " world"]);
  });

  test("does not collapse anthropic content blocks when stream omits index", async () => {
    const sse = [
      "event: content_block_start",
      'data: {"type":"content_block_start","content_block":{"type":"tool_use","id":"t1","name":"read_file","input":{}}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.txt\\"}"}}',
      "",
      "event: content_block_start",
      'data: {"type":"content_block_start","content_block":{"type":"tool_use","id":"t2","name":"exec_command","input":{}}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"ls\\"}"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n");
    global.fetch.mockResolvedValueOnce(new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));
    runToolCall.mockReturnValue({ ok: true, content: "ok" });
    global.fetch.mockResolvedValueOnce(new Response([
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "go",
      provider: "anthropic",
      model: "claude-opus-4-6",
    });

    expect(result.ok).toBe(true);
    expect(runToolCall).toHaveBeenCalledTimes(2);
    expect(runToolCall).toHaveBeenNthCalledWith(1,
      { tool: "read", args: { path: "a.txt" } },
      { workspaceRoot, cwd: workspaceRoot, signal: expect.any(AbortSignal) }
    );
    expect(runToolCall).toHaveBeenNthCalledWith(2,
      { tool: "bash", args: { action: "run", command: "ls" } },
      { workspaceRoot, cwd: workspaceRoot, signal: expect.any(AbortSignal) }
    );
  });

  test.each([undefined, 2])("stops tool loop after exactly max tool calls (option %s)", async (maxToolCalls) => {
    process.env.UFOO_UCODE_MAX_TOOL_CALLS = "2";
    global.fetch.mockImplementation(() => Promise.resolve(makeSseResponse([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_loop",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"a.txt"}' },
                },
              ],
            },
          },
        ],
      },
    ])));
    runToolCall.mockReturnValue({ ok: true, content: "ok" });

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "loop",
      maxToolCalls,
      provider: "openai",
      model: "gpt-test",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("tool call budget exceeded (2)");
    expect(runToolCall).toHaveBeenCalledTimes(2);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test("native ucode persists V2 turn index and injects <turn_context> continuity through the public session resume path", async () => {
    const { runNaturalLanguageTask, persistSessionState, resumeSessionState } = require("../../../src/code/agent");
    const { createTurnIndexStore } = require("../../../src/agents/runtime/context/turnIndexStore");
    const { deleteSessionData } = require("../../../src/code/sessionStore");
    const onDelta = jest.fn();
    let readRequested = false;
    runToolCall.mockReturnValue({ ok: true, content: "verified evidence" });
    global.fetch.mockImplementation(async () => {
      if (!readRequested) {
        readRequested = true;
        return { ok: true, json: async () => ({ choices: [{ message: { tool_calls: [{ id: "checkpoint-read", type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path: "evidence.txt" }) } }] } }] }) };
      }
      return { ok: true, json: async () => ({ choices: [{ message: { content: "检查完成" } }] }) };
    });
    const state = { workspaceRoot, sessionId: "native-checkpoint-resume", provider: "openai", model: "gpt-test",
      contextPolicy: { cacheStrategy: "sliding", limitTokens: 1000000, rawTurnCount: 3, hardMaxTurns: 5, keepRecentUnits: 2 } };
    for (let i = 0; i < 12; i++) {
      const result = await runNaturalLanguageTask(i ? `继续检查步骤 ${i}` : "处理登录问题\nsession_nonce 保留原有命名", state,
        { forceDirect: true, onDelta });
      expect(result.ok).toBe(true);
    }
    const turnStore = createTurnIndexStore({ workspaceRoot, namespace: "ucode", sessionId: state.sessionId });
    expect(fs.existsSync(turnStore.turnsFile)).toBe(true);
    expect(turnStore.listTurns()).toHaveLength(12);
    expect(persistSessionState(state).ok).toBe(true);
    const restored = {};
    expect(resumeSessionState(restored, state.sessionId, workspaceRoot).ok).toBe(true);
    expect(restored.nlMessages).toHaveLength(26);
    expect(restored.nlMessages.find(message => message.tool_call_id === "checkpoint-read").content).toContain("artifactId");
    global.fetch.mockClear();
    expect((await runNaturalLanguageTask("继续恢复后的检查", restored, { forceDirect: true })).ok).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(JSON.stringify(payload.messages)).toContain("session_nonce");
    expect(JSON.stringify(payload.messages)).toContain("<turn_context>");
    expect(deleteSessionData(workspaceRoot, state.sessionId).ok).toBe(true);
    expect(fs.existsSync(turnStore.turnsFile)).toBe(false);
    expect(fs.existsSync(turnStore.windowFile)).toBe(false);
  });

  test("new native ucode sessions default to stable-prefix v2 and inject <turn_context> under token pressure after resume", async () => {
    const { runNaturalLanguageTask, persistSessionState, resumeSessionState } = require("../../../src/code/agent");
    let count = 0;
    global.fetch.mockImplementation(async () => {
      count += 1;
      const content = count <= 8 ? "上下文填充文本 ".repeat(2800) : "检查完成";
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    });
    const state = { workspaceRoot, sessionId: "native-v2-default-resume", provider: "openai", model: "gpt-test",
      contextPolicy: { maxInputTokens: 32000, keepRecentUnits: 2 } };
    for (let i = 0; i < 8; i++) {
      const result = await runNaturalLanguageTask(i ? `继续检查步骤 ${i}` : "处理登录问题\nsession_nonce 保留原有命名", state,
        { forceDirect: true });
      expect(result.ok).toBe(true);
    }
    expect(persistSessionState(state).ok).toBe(true);
    const restored = {};
    expect(resumeSessionState(restored, state.sessionId, workspaceRoot).ok).toBe(true);
    global.fetch.mockClear();
    expect((await runNaturalLanguageTask("继续恢复后的检查", restored, { forceDirect: true })).ok).toBe(true);
    const payload = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(JSON.stringify(payload.messages)).toContain("session_nonce");
    expect(JSON.stringify(payload.messages)).toContain("<turn_context>");
  });

  test.each([undefined, null])("allows more than 100 tools with unlimited budget %s", async (maxToolCalls) => {
    if (maxToolCalls === null) process.env.UFOO_UCODE_MAX_TOOL_CALLS = "2";
    let calls = 0;
    global.fetch.mockImplementation(async (_url, options) => {
      const payload = JSON.parse(options.body);
      if (!payload.tools?.length) return { ok: true, json: async () => ({ choices: [{ message: { content: "Completed reads; continue the current task." } }] }) };
      return {
        ok: true,
        json: async () => ({ choices: [{ message: calls++ < 101
          ? { tool_calls: [{ id: `read_${calls}`, type: "function", function: {
            name: "read_file", arguments: JSON.stringify({ path: `file-${calls}.txt` }),
          } }] }
          : { content: "done" } }] }),
      };
    });
    runToolCall.mockReturnValue({ ok: true, content: "ok" });
    const result = await runNativeAgentTask({
      workspaceRoot, prompt: "long task", provider: "openai", model: "gpt-test", maxToolCalls,
    });
    expect(result.ok).toBe(true);
    expect(result.output).toBe("done");
    expect(runToolCall).toHaveBeenCalledTimes(101);
    expect(global.fetch.mock.calls.filter(([, options]) => JSON.parse(options.body).tools?.length)).toHaveLength(102);
    expect(global.fetch.mock.calls.some(([, options]) => !JSON.parse(options.body).tools?.length)).toBe(false);
  });

  test.each(["openai-chat", "openai-responses", "anthropic-messages"])(
    "%s warns once, stops repeated reads, and preserves completed tool pairs",
    async (transport) => {
      const anthropic = transport === "anthropic-messages";
      const responses = transport === "openai-responses";
      if (responses) process.env.UFOO_UCODE_BASE_URL = "https://example.test/v1/responses";
      let count = 0;
      global.fetch.mockImplementation(async () => {
        const id = `repeat_${++count}`;
        const args = { path: "a.txt" };
        if (responses) return makeResponsesSseResponse([{ type: "response.completed", response: {
          status: "completed", output: [{ type: "function_call", call_id: id, name: "read_file", arguments: JSON.stringify(args) }],
        } }]);
        return { ok: true, json: async () => anthropic
          ? { content: [{ type: "tool_use", id, name: "read_file", input: args }] }
          : { choices: [{ message: { tool_calls: [{ id, type: "function", function: {
            name: "read_file", arguments: JSON.stringify(args),
          } }] } }] } };
      });
      runToolCall.mockReturnValue({ ok: true, content: "unchanged" });
      const result = await runNativeAgentTask({
        workspaceRoot, prompt: "inspect", provider: anthropic ? "anthropic" : "openai", model: "test-model",
      });
      expect(result.ok).toBe(false);
      expect(result.stopReason).toBe("repeated_tool_calls");
      expect(result.error).toContain("8 consecutive model steps");
      expect(global.fetch).toHaveBeenCalledTimes(8);
      expect(runToolCall).toHaveBeenCalledTimes(8);
      const requests = global.fetch.mock.calls.map(([, options]) => options.body);
      expect(requests[3]).not.toContain("You have repeated the same tool batch");
      expect(requests[4]).toContain("You have repeated the same tool batch");
      expect(requests[7].match(/You have repeated the same tool batch/g)).toHaveLength(1);
      const toolResults = anthropic
        ? result.turnItems.flatMap((message) => Array.isArray(message.content) ? message.content : [])
          .filter((block) => block.type === "tool_result")
        : result.turnItems.filter((message) => message.role === "tool");
      expect(toolResults).toHaveLength(8);
      expect(JSON.stringify(result.turnItems)).not.toContain("You have repeated the same tool batch");
      expect(Object.values(result.protocolLedger.calls).every((call) => call.state === "resolved")).toBe(true);
    },
  );

  test("a changed approach after the reminder can finish normally", async () => {
    let count = 0;
    global.fetch.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: ++count <= 8
        ? { tool_calls: [{ id: `call_${count}`, type: "function", function: {
          name: "read_file", arguments: JSON.stringify({ path: count <= 4 ? "a.txt" : "b.txt" }),
        } }] }
        : { content: "finished with a different approach" } }] }),
    }));
    runToolCall.mockReturnValue({ ok: true, content: "file content" });
    const result = await runNativeAgentTask({
      workspaceRoot, prompt: "inspect", provider: "openai", model: "test-model",
    });
    expect(result.ok).toBe(true);
    expect(result.output).toBe("finished with a different approach");
    expect(runToolCall).toHaveBeenCalledTimes(8);
    expect(global.fetch).toHaveBeenCalledTimes(9);
    const lastRequest = global.fetch.mock.calls[8][1].body;
    expect(lastRequest.match(/You have repeated the same tool batch/g)).toHaveLength(2);
  });

  test("write_file and files__append bind their own modes", async () => {
    global.fetch.mockResolvedValueOnce(makeSseResponse([
      { choices: [{ delta: { content: "ok" } }] },
    ]));

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hi",
      provider: "openai",
      model: "gpt-test",
    });

    expect(result.ok).toBe(true);
    const requestBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    const writeSpec = requestBody.tools.find((tool) => tool.function.name === "write_file");
    expect(writeSpec).toBeDefined();
    const append = requestBody.tools.find(tool => tool.function.name === "files__append");
    expect(append.function.parameters).toEqual(writeSpec.function.parameters);
    expect(Object.keys(writeSpec.function.parameters.properties)).toEqual(["path", "content"]);
    expect(writeSpec.function.parameters.required).toEqual(["path", "content"]);
  });

  test("returns partial output when the stream fails mid-response", async () => {
    const encoder = new TextEncoder();
    global.fetch.mockResolvedValueOnce({
      ok: true,
      body: {
        getReader() {
          let calls = 0;
          return {
            read() {
              calls += 1;
              if (calls === 1) {
                return Promise.resolve({
                  done: false,
                  value: encoder.encode('data: {"choices":[{"delta":{"content":"partial answer"}}]}\n\n'),
                });
              }
              return Promise.reject(new Error("stream reset"));
            },
          };
        },
      },
    });

    const deltas = [];
    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "openai",
      model: "gpt-test",
      onStreamDelta: (delta) => deltas.push(delta),
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("stream reset");
    expect(result.output).toBe("partial answer");
    expect(deltas).toEqual(["partial answer"]);
  });

  test("stops reading the anthropic stream after [DONE]", async () => {
    const encoder = new TextEncoder();
    const firstBatch = [
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}',
      "",
      "data: [DONE]",
      "",
      "",
    ].join("\n");
    const secondBatch = [
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"LATE"}}',
      "",
      "",
    ].join("\n");

    let readCalls = 0;
    global.fetch.mockResolvedValueOnce({
      ok: true,
      body: {
        getReader() {
          return {
            read() {
              readCalls += 1;
              if (readCalls === 1) {
                return Promise.resolve({ done: false, value: encoder.encode(firstBatch) });
              }
              if (readCalls === 2) {
                return Promise.resolve({ done: false, value: encoder.encode(secondBatch) });
              }
              return Promise.resolve({ done: true, value: undefined });
            },
          };
        },
      },
    });

    const deltas = [];
    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "anthropic",
      model: "claude-opus-4-6",
      onStreamDelta: (delta) => deltas.push(delta),
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("Hi");
    expect(deltas).toEqual(["Hi"]);
    expect(readCalls).toBe(1);
  });

  test("parses anthropic stream usage from message_start and message_delta", async () => {
    const sse = [
      "event: message_start",
      'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-4-6","usage":{"input_tokens":1200,"cache_creation_input_tokens":300,"cache_read_input_tokens":800,"output_tokens":1}}}',
      "",
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}',
      "",
      "event: content_block_stop",
      'data: {"type":"content_block_stop","index":0}',
      "",
      "event: message_delta",
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":42}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n");
    global.fetch.mockResolvedValueOnce(new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "anthropic",
      model: "claude-opus-4-6",
      systemPrompt: "project rules",
    });

    expect(result.ok).toBe(true);
    expect(result.usage).toEqual({
      turns: 1,
      input: 1200,
      output: 42,
      cacheRead: 800,
      cacheCreation: 300,
      lastContextTokens: 2300,
    });

    const requestBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(requestBody.system).toEqual([
      {
        type: "text",
        text: "project rules",
        cache_control: { type: "ephemeral" },
      },
    ]);
    // The only history message becomes a text block carrying the second
    // cache breakpoint.
    expect(requestBody.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "hello",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
    const headers = global.fetch.mock.calls[0][1].headers;
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });

  test("stamps the cache breakpoint only on the last anthropic history message without mutating history", async () => {
    global.fetch.mockResolvedValueOnce(new Response([
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));

    const history = [
      { role: "user", content: "first question" },
      { role: "assistant", content: [{ type: "text", text: "first answer" }] },
    ];
    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "second question",
      provider: "anthropic",
      model: "claude-opus-4-6",
      messages: history,
    });

    expect(result.ok).toBe(true);
    const observed = readAgentPerformance(workspaceRoot);
    expect(observed.summary.usage.input.sum).toBeNull();
    expect(observed.coverage.runsWithUsage).toBe(0);
    const requestBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(requestBody.messages).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: [{ type: "text", text: "first answer" }] },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "second question",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
    // History array stays free of cache_control so later turns never carry
    // stale breakpoints past the 4-breakpoint limit.
    expect(JSON.stringify(history)).not.toContain("cache_control");
  });

  test("requests include_usage and parses the terminal openai usage chunk", async () => {
    global.fetch.mockResolvedValueOnce(makeSseResponse([
      { choices: [{ delta: { content: "Hello" } }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 60 },
        },
      },
    ]));

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "openai",
      model: "gpt-test",
    });

    expect(result.ok).toBe(true);
    expect(result.usage).toEqual({
      turns: 1,
      input: 100,
      output: 20,
      cacheRead: 40,
      cacheCreation: 60,
      lastContextTokens: 100,
    });
    const requestBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(requestBody.stream_options).toEqual({ include_usage: true });
    expect(readAgentPerformance(workspaceRoot).summary.cache).toMatchObject({ cachedTokens: 40, promptTokens: 100, hitRate: 0.4 });
  });

  test("reads usage from a non-streaming openai response", async () => {
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "plain answer", tool_calls: [] } }],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 5,
          prompt_tokens_details: { cached_tokens: 4 },
        },
      }),
    });

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "hello",
      provider: "openai",
      model: "gpt-test",
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("plain answer");
    expect(result.usage).toEqual({
      turns: 1,
      input: 12,
      output: 5,
      cacheRead: 4,
      cacheCreation: 0,
      lastContextTokens: 12,
    });
  });

  test("accumulates usage across tool-loop turns and appends one usage.jsonl row", async () => {
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "read_file", arguments: '{"path":"a.txt"}' },
                  },
                ],
              },
            },
          ],
        },
        { choices: [], usage: { prompt_tokens: 50, completion_tokens: 10 } },
      ]))
      .mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: { content: "done" } }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 80,
            completion_tokens: 15,
            prompt_tokens_details: { cached_tokens: 30 },
          },
        },
      ]));
    runToolCall.mockReturnValue({ ok: true, content: "ok" });

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "go",
      provider: "openai",
      model: "gpt-test",
      sessionId: "sess-usage-1",
    });

    expect(result.ok).toBe(true);
    expect(result.usage).toEqual({
      turns: 2,
      input: 130,
      output: 25,
      cacheRead: 30,
      cacheCreation: 0,
      lastContextTokens: 80,
    });
    const metrics = readAgentPerformance(workspaceRoot);
    expect(metrics.summary.cache).toMatchObject({ samples: 1, usageSamples: 2, cachedTokens: 30, promptTokens: 80, hitRate: 0.375 });
    expect(metrics.coverage.runsWithCompleteCache).toBe(0);

    const usageFile = path.join(getUfooPaths(workspaceRoot).agentDir, "ucode", "usage.jsonl");
    const rows = fs.readFileSync(usageFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: "sess-usage-1",
      model: "gpt-test",
      provider: "openai",
      turns: 2,
      input: 130,
      output: 25,
      cacheRead: 30,
      cacheCreation: 0,
    });
    expect(typeof rows[0].ts).toBe("string");
  });

  test("auto-continues an empty terminal response after tool execution", async () => {
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_empty_retry",
                type: "function",
                function: { name: "read_file", arguments: '{"path":"a.txt"}' },
              }],
            },
          }],
        },
      ]))
      .mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: {} }] },
      ]))
      .mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: { content: "finished after retry" } }] },
      ]));
    runToolCall.mockReturnValue({ ok: true, content: "ok" });

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "finish the task",
      provider: "openai",
      model: "gpt-test",
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("finished after retry");
    expect(global.fetch).toHaveBeenCalledTimes(3);
    const retryRequest = JSON.parse(global.fetch.mock.calls[2][1].body);
    expect(retryRequest.messages.some((message) => (
      message.role === "user"
      && String(message.content || "").includes("Do not end the turn with an empty response")
    ))).toBe(true);
    expect(result.turnItems.some((message) => (
      message.role === "user"
      && String(message.content || "").includes("Do not end the turn with an empty response")
    ))).toBe(false);
  });

  test("reports an error instead of false completion after repeated empty terminal responses", async () => {
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_empty_failure",
                type: "function",
                function: { name: "read_file", arguments: '{"path":"a.txt"}' },
              }],
            },
          }],
        },
      ]))
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: {} }] }]))
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: {} }] }]))
      .mockResolvedValueOnce(makeSseResponse([{ choices: [{ delta: {} }] }]));
    runToolCall.mockReturnValue({ ok: true, content: "ok" });

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "finish the task",
      provider: "openai",
      model: "gpt-test",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("empty response after tool execution");
    expect(result.output).not.toContain("Completed");
  });

  test("rejects mixed plan_graph and data tools with contiguous tool results", async () => {
    global.fetch
      .mockResolvedValueOnce(makeSseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_plan",
                    type: "function",
                    function: {
                      name: "plans__patch_graph",
                      arguments: '{"operations":[{"op":"add_node","node":{"id":"n1","title":"A"}}]}',
                    },
                  },
                  {
                    index: 1,
                    id: "call_read",
                    type: "function",
                    function: {
                      name: "read_file",
                      arguments: '{"path":"AGENTS.md"}',
                    },
                  },
                ],
              },
            },
          ],
        },
      ]))
      .mockResolvedValueOnce(makeSseResponse([
        { choices: [{ delta: { content: "understood, will separate tools" } }] },
      ]));

    const result = await runNativeAgentTask({
      workspaceRoot,
      prompt: "plan and read", contextPolicy: { toolCatalog: "v2" },
      provider: "openai",
      model: "gpt-test",
    });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("understood, will separate tools");
    expect(runToolCall).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(2);

    const secondBody = JSON.parse(global.fetch.mock.calls[1][1].body);
    const roles = secondBody.messages.map((entry) => entry.role);
    const assistantIdx = roles.lastIndexOf("assistant");
    expect(assistantIdx).toBeGreaterThanOrEqual(0);
    expect(secondBody.messages[assistantIdx].tool_calls).toHaveLength(2);
    const toolMsgs = secondBody.messages.slice(assistantIdx + 1).filter((entry) => entry.role === "tool");
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs.map((entry) => entry.tool_call_id)).toEqual(["call_plan", "call_read"]);
    for (const toolMsg of toolMsgs) {
      const payload = JSON.parse(toolMsg.content);
      expect(payload).toMatchObject({
        ok: false,
        status: "rejected",
        code: "MIXED_PLAN_AND_DATA_TOOLS",
      });
    }
    // Must not insert a plain user policy message between assistant tool_calls and tool results.
    expect(secondBody.messages[assistantIdx + 1].role).toBe("tool");
    // Shadow ledger: every declared call resolved (no unresolved left).
    expect(result.protocolLedger).toBeTruthy();
    const callStates = Object.values(result.protocolLedger.calls || {}).map((c) => c.state);
    expect(callStates.length).toBe(2);
    expect(callStates.every((state) => state === "resolved")).toBe(true);
  });
});
