const fs = require("fs");
const os = require("os");
const path = require("path");

jest.mock("../../../src/agents/providers/codexThreadProvider", () => ({
  createCodexThreadProvider: jest.fn(),
}));

jest.mock("../../../src/agents/providers/claudeThreadProvider", () => ({
  createClaudeThreadProvider: jest.fn(),
}));

jest.mock("../../../src/agents/providers/credentials/claude", () => ({
  resolveClaudeUpstreamCredentials: jest.fn(),
}));

const { createCodexThreadProvider } = require("../../../src/agents/providers/codexThreadProvider");
const { createClaudeThreadProvider } = require("../../../src/agents/providers/claudeThreadProvider");
const { resolveClaudeUpstreamCredentials } = require("../../../src/agents/providers/credentials/claude");
const {
  handleEvent,
  handleThreadedEvent,
  createBusSender,
  createThreadRuntime,
  resolveInternalModel,
  resolveInternalCodexEffort,
  getWorkerThreadToolMode,
  buildWorkerThreadToolRuntime,
  normalizeWorkerThreadToolMode,
  buildClaudeAuthProvider,
  parseInternalRawInput,
  createInteractiveInputSession,
  resolveInternalBootstrap,
  persistProviderSessionId,
} = require("../../../src/agents/internal/internalRunner");
const { SHARED_UFOO_PROTOCOL } = require("../../../src/agents/prompts/groupBootstrap");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { loadAgentsData, saveAgentsData } = require("../../../src/coordination/state/agentsStore");

describe("agent internalRunner stream forwarding", () => {
  test.each([["codex", "codex-cli"], ["claude-code", "claude-cli"], ["ucode", "ucode"]])(
    "%s silent completion ends the pane turn without producing another peer message", async (agentType, provider) => {
      const { createAgentSurface } = require("../../../src/ui/agentSurface");
      const surface = createAgentSurface();
      surface.accept({ type: "task_started", task_id: "receipt" });
      const sender = { enqueue: jest.fn(), flush: jest.fn(async () => {}) };
      const result = await handleThreadedEvent({ agentType, provider, publisher: "codex:peer",
        prompt: "已收到，无后续动作。", busSender: sender, streamToPublisher: false,
        emitSurface: surface.accept, threadRuntime: { thread: { runStreamed: async function* () {
          yield { type: "turn_started" };
          yield { type: "turn_completed", finalText: "" };
        } } } });
      expect(result.ok).toBe(true);
      expect(sender.enqueue).not.toHaveBeenCalled();
      expect(surface.snapshot()).toMatchObject({ status: "ready", busy: false });
    }
  );

  test("a provider failure stops the surface even if rebuilding the thread also fails", async () => {
    const view = require("../../../src/ui/agentSurface").createAgentSurface();
    view.accept({ type: "task_started", task_id: "one" });
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await handleThreadedEvent({ agentType: "codex", provider: "codex-cli", publisher: "ufoo-agent", prompt: "task",
        busSender: { enqueue: jest.fn(), flush: async () => {} }, emitStreamDelta: jest.fn(), emitSurface: view.accept,
        threadRuntime: { thread: { runStreamed: async function* () { throw new Error("request failed"); } },
          rebuildThread: async () => { throw new Error("recovery failed"); } } });
      expect(result.ok).toBe(false);
      expect(view.snapshot()).toMatchObject({ busy: false, status: "error" });
      expect(view.snapshot().entries.at(-1).text).toContain("request failed");
    } finally { log.mockRestore(); }
  });
  test("internal SDKs honor the selected model; native ucode keeps its own model resolution", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-sdk-model-"));
    fs.mkdirSync(path.join(root, ".ufoo"));
    fs.writeFileSync(path.join(root, ".ufoo/config.json"), JSON.stringify({ agentProvider: "codex-cli", agentModel: "configured-codex" }));
    try {
      expect(resolveInternalModel({ projectRoot: root, provider: "codex-cli", env: {} })).toBe("configured-codex");
      expect(resolveInternalModel({ projectRoot: root, provider: "codex-cli", env: { UFOO_AGENT_MODEL: "environment-model" } })).toBe("environment-model");
      expect(resolveInternalModel({ projectRoot: root, provider: "codex-cli", extraArgs: ["--model", "explicit-model"], env: {} })).toBe("explicit-model");
      expect(resolveInternalModel({ projectRoot: root, provider: "claude-cli", env: {} })).not.toBe("configured-codex");
      expect(resolveInternalModel({ projectRoot: root, provider: "ucode", env: {} })).toBe("");
      expect(resolveInternalCodexEffort([])).toBe("medium");
      expect(resolveInternalCodexEffort(["-c", 'model_reasoning_effort="xhigh"'])).toBe("xhigh");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function makeProjectWithAgent(agentId = "codex:peer") {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-internal-runner-"));
    const agentsFile = getUfooPaths(projectRoot).agentsFile;
    saveAgentsData(agentsFile, {
      agents: {
        [agentId]: {
          agent_type: "codex",
          nickname: "peer",
          status: "active",
        },
      },
    });
    return projectRoot;
  }

  test("consuming a queued task after pause and resume never reaches the worker model", async () => {
    const projectRoot = makeProjectWithAgent("codex:worker");
    const { createMissionEngine } = require("../../../src/runtime/daemon/missionEngine");
    const engine = createMissionEngine({ projectRoot });
    const sender = { report: jest.fn(), surface: jest.fn(), enqueue: jest.fn(), flush: async () => {} };
    const runStreamed = jest.fn();
    try {
      engine.create({ id: "work", title: "Test", steps: [{ id: "first" }] });
      const binding = { missionId: "work", stepId: "first", missionGeneration: 0 };
      engine.linkDelegatedTask({ ...binding, taskId: "delegated-1" });
      engine.pause("work");
      await engine.resume("work");
      const result = await handleEvent(projectRoot, "codex", "codex-cli", "test", "codex:worker", "worker",
        { seq: 44, publisher: "ufoo-agent", data: { message: "Edit", task_id: "delegated-1", runtime_context: binding } },
        sender, [], { enabled: true, thread: { runStreamed } });
      expect(runStreamed).not.toHaveBeenCalled();
      expect(sender.surface).toHaveBeenLastCalledWith(expect.objectContaining({ type: "task_cancelled", reason: "stale_mission" }));
      expect(result).toMatchObject({ ok: false, code: "stale_mission" });
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test.each(["initialization", "provider", "cancelled"])("%s failure reports the exact delegated task and releases the pane", async failure => {
    const projectRoot = makeProjectWithAgent("codex:worker");
    const report = jest.fn(async () => {});
    const surfaces = [];
    const sender = { report, surface: event => surfaces.push(event), enqueue: jest.fn(), flush: async () => {} };
    const controller = new AbortController();
    const rebuildThread = jest.fn(async () => {});
    const runtime = failure === "initialization" ? { enabled: false, error: new Error("init failed") } : {
      enabled: true, rebuildThread, thread: { runStreamed: jest.fn(async function* (_prompt, options) {
        expect(options.runtimeContext).toMatchObject({ taskId: "delegated-1", traceId: "root", parentTaskRunId: "parent" });
        if (failure === "cancelled") { controller.abort(); throw Object.assign(new Error("stopped"), { name: "AbortError" }); }
        throw new Error("ECONNREFUSED");
      }) },
    };
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await handleEvent(projectRoot, "codex", "codex-cli", "test", "codex:worker", "worker",
        { seq: 42, publisher: "ufoo-agent", data: { message: "修复", task_id: "delegated-1", runtime_context: { traceId: "root", parentTaskRunId: "parent" } } },
        sender, [], runtime, "", null, controller.signal);
      expect(result.ok).toBe(false);
      expect(report.mock.calls.map(([entry]) => entry.phase)).toEqual(["start", "error"]);
      expect(report.mock.calls.every(([entry]) => entry.task_id === "delegated-1" && entry.scope === "private" && entry.meta.traceId === "root")).toBe(true);
      expect(surfaces[0]).toMatchObject({ type: "task_started", task_id: "delegated-1", queueSequence: 42, parentTaskRunId: "parent" });
      expect(surfaces.at(-1).type).toBe(failure === "cancelled" ? "task_cancelled" : "task_failed");
      if (failure === "cancelled") { expect(report.mock.calls[1][0].meta.cancelled).toBe(true); expect(rebuildThread).not.toHaveBeenCalled(); }
    } finally { log.mockRestore(); fs.rmSync(projectRoot, { recursive: true, force: true }); }
  });

  test("successful delegated turn auto-reports done and tags bus reply with task_id and parent_session_id", async () => {
    const projectRoot = makeProjectWithAgent("codex:worker");
    const report = jest.fn(async () => {});
    const sender = { report, surface: jest.fn(), enqueue: jest.fn(), flush: async () => {} };
    const runtime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "turn_completed", finalText: "Parser fixed and tests pass." };
        }),
      },
    };
    try {
      const result = await handleEvent(projectRoot, "codex", "codex-cli", "test", "codex:worker", "worker",
        { seq: 55, publisher: "ufoo-agent", data: { message: "Fix parser", source: "ufoo-agent", dispatch_id: "tool-abc", task_id: "delegated-auto", runtime_context: { traceId: "root", parentTaskRunId: "parent", parentSessionId: "tab-alpha" } } },
        sender, [], runtime, "", null, null);
      expect(result.ok).toBe(true);
      expect(report.mock.calls.map(([entry]) => entry.phase)).toEqual(["start", "done"]);
      expect(report.mock.calls[1][0]).toMatchObject({
        task_id: "delegated-auto",
        phase: "done",
        summary: "Parser fixed and tests pass.",
        meta: expect.objectContaining({ auto: true, parentSessionId: "tab-alpha" }),
      });
      expect(sender.enqueue).toHaveBeenCalledWith(
        "ufoo-agent",
        "Parser fixed and tests pass.",
        expect.objectContaining({ data: expect.objectContaining({ reply_to_dispatch: "tool-abc", task_id: "delegated-auto", parent_session_id: "tab-alpha" }) })
      );
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("skips event with no data or message", async () => {
    const busSender = { enqueue: jest.fn(), flush: jest.fn(async () => {}) };

    await handleEvent("/tmp", "codex", "codex-cli", "", "codex:x", "n", null, busSender);
    expect(busSender.enqueue).not.toHaveBeenCalled();

    await handleEvent("/tmp", "codex", "codex-cli", "", "codex:x", "n", { data: {} }, busSender);
    expect(busSender.enqueue).not.toHaveBeenCalled();
  });

  test("reports an uninitialized agent runtime", async () => {
    const busSender = { enqueue: jest.fn(), flush: jest.fn(async () => {}) };
    const evt = { publisher: "chat:4", data: { message: "do" } };

    await handleEvent("/tmp", "codex", "codex-cli", "", "codex:y", "n", evt, busSender);

    expect(busSender.enqueue.mock.calls[0][0]).toBe("chat:4");
    expect(JSON.parse(busSender.enqueue.mock.calls[0][1])).toEqual({
      stream: true,
      delta: expect.stringContaining("agent runtime not initialized"),
    });
    expect(busSender.enqueue).toHaveBeenCalledWith(
      "chat:4",
      JSON.stringify({ stream: true, done: true, reason: "error" })
    );
  });

  test("prefixes bootstrap text into thread runtime prompts", async () => {
    const busSender = { enqueue: jest.fn(), flush: jest.fn(async () => {}) };
    const evt = { publisher: "chat:bootstrap", data: { message: "task body" } };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "text_delta", delta: "done" };
        }),
      },
    };

    await handleEvent(
      process.cwd(),
      "codex",
      "codex-cli",
      "",
      "codex:boot",
      "codex-boot",
      evt,
      busSender,
      ["--json"],
      threadRuntime,
      "ufoo protocol bootstrap"
    );

    expect(threadRuntime.thread.runStreamed).toHaveBeenCalledWith(
      expect.stringContaining("ufoo protocol bootstrap\n\n"),
      expect.objectContaining({ runtimeContext: expect.objectContaining({ taskId: expect.any(String), taskRunId: expect.any(String) }) })
    );
    expect(threadRuntime.thread.runStreamed.mock.calls[0][0]).toContain("task body");
  });

  test.each([
    ["ufoo-agent", "chat-direct", true],
    ["ufoo-agent", "ufoo-desktop-handoff", false],
    ["ucode:peer", "chat-direct", false],
  ])("file grants require a direct user message (%s, %s)", async (publisher, source, permitted) => {
    const root = makeProjectWithAgent("ucode:target");
    const runStreamed = jest.fn(async function* () { yield { type: "text_delta", delta: "done" }; });
    const file = path.join(root, "report.txt");
    try {
      await handleEvent(root, "ucode", "ucode", "", "ucode:target", "peer",
        { publisher, target: "ucode:target", data: { message: "Read " + file, source } },
        { enqueue: jest.fn(), flush: jest.fn(async () => {}) }, [], { enabled: true, thread: { runStreamed } },
        "Bootstrap /tmp/other.txt");
      expect(runStreamed.mock.calls[0][1].userFilePaths || []).toEqual(permitted ? [file] : []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("wraps chat-direct thread prompts with manual envelope", async () => {
    const projectRoot = makeProjectWithAgent("codex:target");
    const busSender = { enqueue: jest.fn(), flush: jest.fn(async () => {}) };
    const evt = {
      publisher: "ufoo-agent",
      target: "codex:target",
      data: { message: "task body", source: "chat-direct" },
    };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "text_delta", delta: "done" };
        }),
      },
    };

    try {
      await handleEvent(
        projectRoot,
        "codex",
        "codex-cli",
        "",
        "codex:target",
        "peer",
        evt,
        busSender,
        [],
        threadRuntime
      );

      expect(threadRuntime.thread.runStreamed.mock.calls[0][0]).toContain(
        "[manual]<to:codex:target(peer)>\ntask body"
      );
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("keeps raw agent-view submissions unwrapped for thread prompts", async () => {
    const projectRoot = makeProjectWithAgent("codex:target");
    const busSender = { enqueue: jest.fn(), flush: jest.fn(async () => {}) };
    const evt = {
      __internalRawInput: true,
      publisher: "ufoo-agent",
      target: "codex:target",
      data: { message: "typed body", source: "chat-internal-agent-view" },
    };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "text_delta", delta: "done" };
        }),
      },
    };

    try {
      await handleEvent(
        projectRoot,
        "codex",
        "codex-cli",
        "",
        "codex:target",
        "peer",
        evt,
        busSender,
        [],
        threadRuntime
      );

      expect(threadRuntime.thread.runStreamed.mock.calls[0][0]).toContain("typed body");
      expect(threadRuntime.thread.runStreamed.mock.calls[0][0]).not.toContain("[manual]");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("uses codex thread runtime when enabled", async () => {
    const busSender = {
      enqueue: jest.fn(),
      flush: jest.fn(async () => {}),
    };
    const evt = { publisher: "chat:9", data: { message: "task" } };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "text_delta", delta: "hello " };
          yield { type: "text_delta", delta: "sdk" };
        }),
      },
      rebuildThread: jest.fn(async () => {}),
    };

    await handleEvent(
      process.cwd(),
      "codex",
      "codex-cli",
      "",
      "codex:sdk",
      "codex-sdk",
      evt,
      busSender,
      [],
      threadRuntime
    );

    expect(busSender.enqueue).toHaveBeenCalledWith("chat:9", JSON.stringify({ stream: true, delta: "hello " }));
    expect(busSender.enqueue).toHaveBeenCalledWith("chat:9", JSON.stringify({ stream: true, delta: "sdk" }));
    expect(busSender.enqueue).toHaveBeenCalledWith(
      "chat:9",
      JSON.stringify({ stream: true, done: true, reason: "complete" })
    );
  });

  test("thread runtime streams tool call hints to chat publishers", async () => {
    const busSender = {
      enqueue: jest.fn(),
      flush: jest.fn(async () => {}),
    };
    const evt = { publisher: "chat:9", data: { message: "task" } };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "text_delta", delta: "before" };
          yield { type: "tool_call", name: "bash", args: { command: "npm test" } };
          yield { type: "text_delta", delta: "after" };
        }),
      },
      rebuildThread: jest.fn(async () => {}),
    };

    await handleEvent(
      process.cwd(),
      "codex",
      "codex-cli",
      "",
      "codex:sdk",
      "codex-sdk",
      evt,
      busSender,
      [],
      threadRuntime
    );

    expect(busSender.enqueue).toHaveBeenCalledWith("chat:9", JSON.stringify({ stream: true, delta: "before" }));
    expect(busSender.enqueue).toHaveBeenCalledWith("chat:9", JSON.stringify({ stream: true, delta: "\nTool: bash · npm test\n" }));
    expect(busSender.enqueue).toHaveBeenCalledWith("chat:9", JSON.stringify({ stream: true, delta: "after" }));
  });

  test("thread runtime sends a plain reply to managed agent publishers", async () => {
    const busSender = {
      enqueue: jest.fn(),
      flush: jest.fn(async () => {}),
    };
    const projectRoot = makeProjectWithAgent("codex:peer");
    const evt = { publisher: "codex:peer", data: { message: "task" } };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "text_delta", delta: "hello " };
          yield { type: "text_delta", delta: "sdk" };
        }),
      },
      rebuildThread: jest.fn(async () => {}),
    };

    await handleEvent(
      projectRoot,
      "codex",
      "codex-cli",
      "",
      "codex:sdk",
      "codex-sdk",
      evt,
      busSender,
      [],
      threadRuntime
    );

    expect(busSender.enqueue).toHaveBeenCalledTimes(1);
    expect(busSender.enqueue).toHaveBeenCalledWith("codex:peer", "hello sdk");
  });

  test("thread runtime streams replies for chat UI publishers even when managed", async () => {
    const busSender = {
      enqueue: jest.fn(),
      flush: jest.fn(async () => {}),
    };
    const projectRoot = makeProjectWithAgent("ufoo-agent");
    const evt = {
      publisher: "ufoo-agent",
      data: {
        message: "task",
        source: "chat-internal-agent-view",
      },
    };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "text_delta", delta: "hello " };
          yield { type: "text_delta", delta: "sdk" };
        }),
      },
      rebuildThread: jest.fn(async () => {}),
    };

    await handleEvent(
      projectRoot,
      "codex",
      "codex-cli",
      "",
      "codex:sdk",
      "codex-sdk",
      evt,
      busSender,
      [],
      threadRuntime
    );

    expect(busSender.enqueue).toHaveBeenCalledWith("ufoo-agent", JSON.stringify({ stream: true, delta: "hello " }));
    expect(busSender.enqueue).toHaveBeenCalledWith("ufoo-agent", JSON.stringify({ stream: true, delta: "sdk" }));
    expect(busSender.enqueue).toHaveBeenCalledWith(
      "ufoo-agent",
      JSON.stringify({ stream: true, done: true, reason: "complete" })
    );
  });

  test("forwards thread usage into result meta and done envelope", async () => {
    const busSender = {
      enqueue: jest.fn(),
      flush: jest.fn(async () => {}),
    };
    const evt = { publisher: "chat:usage", data: { message: "task" } };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "text_delta", delta: "hello" };
          yield { type: "usage", turnId: "t1", usage: { input_tokens: 10, output_tokens: 4 } };
          yield {
            type: "turn_completed",
            turnId: "t1",
            usage: {
              input_tokens: 12,
              output_tokens: 5,
              cache_read_input_tokens: 7,
              cache_creation_input_tokens: 3,
            },
            stopReason: "end_turn",
          };
        }),
      },
      rebuildThread: jest.fn(async () => {}),
    };

    const result = await handleEvent(
      process.cwd(),
      "claude",
      "claude-cli",
      "",
      "claude:usage",
      "claude-usage",
      evt,
      busSender,
      [],
      threadRuntime
    );

    expect(result.ok).toBe(true);
    expect(result.meta).toEqual({
      input_tokens: 12,
      output_tokens: 5,
      cache_read_tokens: 7,
      cache_creation_tokens: 3,
      stop_reason: "end_turn",
    });
    expect(busSender.enqueue).toHaveBeenCalledWith(
      "chat:usage",
      JSON.stringify({
        stream: true,
        done: true,
        reason: "complete",
        usage: {
          input_tokens: 12,
          output_tokens: 5,
          cache_read_tokens: 7,
          cache_creation_tokens: 3,
        },
      })
    );
  });

  test("maps codex cached_input_tokens into cache_read_tokens meta", async () => {
    const busSender = {
      enqueue: jest.fn(),
      flush: jest.fn(async () => {}),
    };
    const evt = { publisher: "chat:codex-usage", data: { message: "task" } };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "text_delta", delta: "hello" };
          yield {
            type: "turn_completed",
            turnId: "t2",
            usage: { input_tokens: 21, cached_input_tokens: 9, output_tokens: 6 },
          };
        }),
      },
      rebuildThread: jest.fn(async () => {}),
    };

    const result = await handleEvent(
      process.cwd(),
      "codex",
      "codex-cli",
      "",
      "codex:usage",
      "codex-usage",
      evt,
      busSender,
      [],
      threadRuntime
    );

    expect(result.ok).toBe(true);
    expect(result.meta).toEqual({
      input_tokens: 21,
      output_tokens: 6,
      cache_read_tokens: 9,
      cache_creation_tokens: 0,
      stop_reason: "",
    });
  });

  test("returns zeroed usage meta when the thread reports no usage", async () => {
    const busSender = {
      enqueue: jest.fn(),
      flush: jest.fn(async () => {}),
    };
    const evt = { publisher: "chat:no-usage", data: { message: "task" } };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "text_delta", delta: "hello" };
        }),
      },
      rebuildThread: jest.fn(async () => {}),
    };

    const result = await handleEvent(
      process.cwd(),
      "codex",
      "codex-cli",
      "",
      "codex:no-usage",
      "codex-no-usage",
      evt,
      busSender,
      [],
      threadRuntime
    );

    expect(result.ok).toBe(true);
    expect(result.meta).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      stop_reason: "",
    });
    expect(busSender.enqueue).toHaveBeenCalledWith(
      "chat:no-usage",
      JSON.stringify({ stream: true, done: true, reason: "complete" })
    );
  });

  test.each(["chat-agent-view", "rust-multi-window", "ufoo-agent", "controller-dispatch"])(
    "thread runtime streams replies for %s source through managed ufoo-agent",
    async (source) => {
      const busSender = {
        enqueue: jest.fn(),
        flush: jest.fn(async () => {}),
      };
      const projectRoot = makeProjectWithAgent("ufoo-agent");
      const evt = {
        publisher: "ufoo-agent",
        data: {
          message: "task",
          source: source === "controller-dispatch" ? "ufoo-agent" : source,
          ...(source === "controller-dispatch" && { dispatch_id: "tool-example" }),
        },
      };
      const threadRuntime = {
        enabled: true,
        thread: {
          runStreamed: jest.fn(async function* () {
            yield { type: "text_delta", delta: "ok" };
          }),
        },
        rebuildThread: jest.fn(async () => {}),
      };

      try {
        await handleEvent(
          projectRoot,
          "codex",
          "codex-cli",
          "",
          "codex:sdk",
          "codex-sdk",
          evt,
          busSender,
          [],
          threadRuntime
        );

        if (source === "controller-dispatch") {
          expect(busSender.enqueue.mock.calls).toEqual([["ufoo-agent", "ok", { data: { reply_to_dispatch: "tool-example" } }]]);
          return;
        }
        expect(busSender.enqueue).toHaveBeenCalledWith(
          "ufoo-agent",
          JSON.stringify({ stream: true, delta: "ok" })
        );
        expect(busSender.enqueue).toHaveBeenCalledWith(
          "ufoo-agent",
          JSON.stringify({ stream: true, done: true, reason: "complete" })
        );
      } finally {
        fs.rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  );

  test("rebuilds codex thread after threaded failure", async () => {
    const busSender = {
      enqueue: jest.fn(),
      flush: jest.fn(async () => {}),
    };
    const evt = { publisher: "chat:10", data: { message: "task" } };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          yield { type: "turn_failed", error: "sdk boom" };
        }),
      },
      rebuildThread: jest.fn(async () => {}),
    };

    await handleEvent(
      process.cwd(),
      "codex",
      "codex-cli",
      "",
      "codex:sdk2",
      "codex-sdk-2",
      evt,
      busSender,
      [],
      threadRuntime
    );

    expect(threadRuntime.rebuildThread).toHaveBeenCalled();
    expect(busSender.enqueue).toHaveBeenCalledWith(
      "chat:10",
      JSON.stringify({ stream: true, delta: "[internal:codex] error: sdk boom" })
    );
    expect(busSender.enqueue).toHaveBeenCalledWith(
      "chat:10",
      JSON.stringify({ stream: true, done: true, reason: "error" })
    );
  });

  test("reports threaded auth errors without legacy CLI fallback", async () => {
    const busSender = {
      enqueue: jest.fn(),
      flush: jest.fn(async () => {}),
    };
    const evt = { publisher: "chat:11", data: { message: "task" } };
    const threadRuntime = {
      enabled: true,
      thread: {
        runStreamed: jest.fn(async function* () {
          const error = new Error("oauth unavailable");
          error.code = "CLAUDE_AUTH_UNAVAILABLE";
          throw error;
        }),
      },
      rebuildThread: jest.fn(async () => {}),
    };

    await handleEvent(
      process.cwd(),
      "claude-code",
      "claude-cli",
      "",
      "claude:fallback",
      "claude-fallback",
      evt,
      busSender,
      ["--dangerously-skip-permissions"],
      threadRuntime
    );

    expect(threadRuntime.rebuildThread).toHaveBeenCalled();
    expect(busSender.enqueue).toHaveBeenCalledWith(
      "chat:11",
      JSON.stringify({ stream: true, delta: "[internal:claude-code] error: oauth unavailable" })
    );
    expect(busSender.enqueue).toHaveBeenCalledWith(
      "chat:11",
      JSON.stringify({ stream: true, done: true, reason: "error" })
    );
  });
});

describe("internalRunner bootstrap resolution", () => {
  test.each(["codex", "claude-code"])("stored %s role bootstrap receives language and silence rules exactly once", (agentType) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-stored-bootstrap-"));
    try {
      const old = "role prompt with ufoo protocol:\nufoo ctx decisions -l";
      const args = (prompt) => {
        if (agentType === "codex") return ["--json", prompt];
        const file = path.join(root, "role.md");
        fs.writeFileSync(file, prompt);
        return ["--append-system-prompt", file];
      };
      const first = resolveInternalBootstrap({ projectRoot: root, agentType, extraArgs: args(old), env: {} });
      const resumed = resolveInternalBootstrap({ projectRoot: root, agentType, extraArgs: args(first.promptText), env: {} });
      expect(resumed.promptText).toContain(old);
      expect(resumed.promptText.match(/Response language:/g)).toHaveLength(1);
      expect(resumed.promptText.match(/ufoo cooperation — prevent reply loops:/g)).toHaveLength(1);
      expect(resumed.promptText).toContain("Silence means an empty final response");
      expect(resumed.promptText).toContain("same natural language as the user's prompt");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("builds a default ufoo protocol prompt when no role prompt exists", () => {
    const resolved = resolveInternalBootstrap({
      projectRoot: process.cwd(),
      agentType: "codex",
      extraArgs: ["--model", "gpt-5"],
      env: {},
    });

    expect(resolved.promptText).toContain("Session bootstrap for Codex.");
    expect(resolved.promptText).toContain("ufoo ctx decisions -l");
    expect(resolved.extraArgs).toEqual(["--model", "gpt-5"]);
  });

  test("preserves codex config option values while adding default prompt", () => {
    const samples = [
      ["-c", "key=value"],
      ["--cwd", "/tmp"],
      ["--ask-for-approval", "on-request"],
    ];

    for (const extraArgs of samples) {
      const resolved = resolveInternalBootstrap({
        projectRoot: process.cwd(),
        agentType: "codex",
        extraArgs,
        env: {},
      });

      expect(resolved.promptText).toContain("ufoo ctx decisions -l");
      expect(resolved.extraArgs).toEqual(extraArgs);
    }
  });

  test("consumes codex role prompt from positional extra args", () => {
    const resolved = resolveInternalBootstrap({
      projectRoot: process.cwd(),
      agentType: "codex",
      extraArgs: ["--json", "role prompt with ufoo protocol:\nufoo ctx decisions -l"],
      env: {},
    });

    expect(resolved.promptText).toContain("role prompt");
    expect(resolved.promptText).toContain("1-4 short lines, at most 600 characters");
    expect(resolved.promptText).toContain("required acceptance evidence");
    expect(resolved.promptText).toContain("the runner delivers and confirms each task automatically after execution");
    expect(resolved.extraArgs).toEqual(["--json"]);
  });

  test("does not duplicate default bootstrap when role prompt already contains shared protocol", () => {
    const resolved = resolveInternalBootstrap({
      projectRoot: process.cwd(),
      agentType: "codex",
      extraArgs: ["--json", SHARED_UFOO_PROTOCOL],
      env: {},
    });

    expect(resolved.promptText.match(/Session harness: ufoo/g)).toHaveLength(1);
    expect(resolved.promptText.match(/ufoo ctx decisions -l/g)).toHaveLength(1);
    expect(resolved.extraArgs).toEqual(["--json"]);
  });

  test("consumes claude role prompt from append-system-prompt file", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-internal-bootstrap-"));
    const promptFile = path.join(projectRoot, "role.md");
    fs.writeFileSync(promptFile, "claude role prompt with ufoo protocol:\nufoo ctx decisions -l", "utf8");

    try {
      const resolved = resolveInternalBootstrap({
        projectRoot,
        agentType: "claude-code",
        extraArgs: ["--append-system-prompt", promptFile, "--model", "sonnet"],
        env: {},
      });

      expect(resolved.promptText).toContain("claude role prompt");
      expect(resolved.extraArgs).toEqual(["--model", "sonnet"]);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe("createBusSender", () => {
  test("enqueue and flush work without errors", async () => {
    // createBusSender needs a real project root with bus init
    // Just test that it creates the interface
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-irunner-"));
    try {
      const sender = createBusSender(tmpDir, "codex:test");
      expect(typeof sender.enqueue).toBe("function");
      expect(typeof sender.flush).toBe("function");
      // Enqueue with empty target does nothing
      sender.enqueue("", "");
      await sender.flush();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("internalRunner codex thread mode", () => {
  const originalEnv = process.env.UFOO_CODEX_INTERNAL_THREAD_MODE;
  const originalToolEnv = process.env.UFOO_CODEX_INTERNAL_THREAD_TOOLS;
  const originalClaudeEnv = process.env.UFOO_CLAUDE_INTERNAL_THREAD_MODE;

  afterEach(() => {
    if (typeof originalEnv === "undefined") {
      delete process.env.UFOO_CODEX_INTERNAL_THREAD_MODE;
    } else {
      process.env.UFOO_CODEX_INTERNAL_THREAD_MODE = originalEnv;
    }
    if (typeof originalToolEnv === "undefined") {
      delete process.env.UFOO_CODEX_INTERNAL_THREAD_TOOLS;
    } else {
      process.env.UFOO_CODEX_INTERNAL_THREAD_TOOLS = originalToolEnv;
    }
    if (typeof originalClaudeEnv === "undefined") {
      delete process.env.UFOO_CLAUDE_INTERNAL_THREAD_MODE;
    } else {
      process.env.UFOO_CLAUDE_INTERNAL_THREAD_MODE = originalClaudeEnv;
    }
    jest.clearAllMocks();
  });

  test("worker tool mode stays disabled by default and normalizes explicit enablement", () => {
    expect(getWorkerThreadToolMode()).toBe("disabled");
    expect(normalizeWorkerThreadToolMode("worker-tier01")).toBe("worker-tier01");
    expect(normalizeWorkerThreadToolMode("enabled")).toBe("worker-tier01");
    expect(normalizeWorkerThreadToolMode("legacy")).toBe("disabled");
  });

  test("old project and environment legacy flags still create a Codex SDK thread", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-legacy-"));
    fs.mkdirSync(path.join(projectRoot, ".ufoo"));
    fs.writeFileSync(path.join(projectRoot, ".ufoo/config.json"), JSON.stringify({ codexInternalThreadMode: "legacy" }));
    process.env.UFOO_CODEX_INTERNAL_THREAD_MODE = "legacy";
    const runStreamed = jest.fn(async function* () { yield { type: "text_delta", delta: "SDK ran" }; });
    createCodexThreadProvider.mockReturnValue({ startThread: jest.fn(() => ({ runStreamed })) });
    const runtime = createThreadRuntime({
      projectRoot,
      provider: "codex-cli",
      model: "gpt-5-codex",
      extraArgs: [],
      subscriber: "codex:legacy",
    });

    expect(runtime.enabled).toBe(true);
    const busSender = { enqueue: jest.fn(), flush: jest.fn(async () => {}) };
    const result = await handleEvent(projectRoot, "codex", "codex-cli", "gpt-6.1-sol", "codex:legacy", "peer",
      { publisher: "chat:test", data: { message: "work" } }, busSender, [], runtime);
    expect(result.ok).toBe(true);
    expect(runStreamed).toHaveBeenCalledTimes(1);
    expect(busSender.enqueue).toHaveBeenCalledWith("chat:test", JSON.stringify({ stream: true, delta: "SDK ran" }));
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("createThreadRuntime builds codex direct thread provider in api mode", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-sdk-"));
    process.env.UFOO_CODEX_INTERNAL_THREAD_MODE = "api";

    createCodexThreadProvider.mockReturnValue({
      startThread: jest.fn(() => ({
        runStreamed: async function* () {},
        close: jest.fn(async () => {}),
      })),
    });

    const runtime = createThreadRuntime({
      projectRoot,
      provider: "codex-cli",
      model: "gpt-5-codex",
      extraArgs: ["--model", "gpt-5-codex"],
      subscriber: "codex:sdk",
    });

    expect(runtime.enabled).toBe(true);
    expect(createCodexThreadProvider).toHaveBeenCalledWith(expect.objectContaining({
      model: "gpt-5-codex",
      cwd: projectRoot,
      extraArgs: ["--model", "gpt-5-codex"],
      tools: [],
      permissionMode: "auto_edit",
      threadOptions: { modelReasoningEffort: "medium" },
    }));
    expect(createCodexThreadProvider.mock.calls[0][0]).toHaveProperty("mcpConfig");

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("Codex initialization failures retain their actual cause", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-sdk-fallback-"));
    process.env.UFOO_CODEX_INTERNAL_THREAD_MODE = "api";
    createCodexThreadProvider.mockImplementation(() => {
      throw new Error("sdk missing");
    });

    const runtime = createThreadRuntime({
      projectRoot,
      provider: "codex-cli",
      model: "gpt-5-codex",
      extraArgs: [],
      subscriber: "codex:sdk-fallback",
    });

    expect(runtime.enabled).toBe(false);
    expect(runtime.error.message).toBe("sdk missing");
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const busSender = { enqueue: jest.fn(), flush: jest.fn(async () => {}) };
      await handleEvent(projectRoot, "codex", "codex-cli", "", "codex:sdk-fallback", "peer",
        { publisher: "chat:test", data: { message: "work" } }, busSender, [], runtime);
      expect(busSender.enqueue).toHaveBeenCalledWith("chat:test", JSON.stringify({ stream: true, delta: "[internal:codex] error: sdk missing" }));
    } finally { log.mockRestore(); }
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("createThreadRuntime resumes codex provider session when provided", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-sdk-resume-"));
    process.env.UFOO_CODEX_INTERNAL_THREAD_MODE = "api";
    const resumeThread = jest.fn(() => ({
      id: "thread-prev",
      runStreamed: async function* () {},
      close: jest.fn(async () => {}),
    }));
    const startThread = jest.fn();
    createCodexThreadProvider.mockReturnValue({ startThread, resumeThread });

    const runtime = createThreadRuntime({
      projectRoot,
      provider: "codex-cli",
      model: "gpt-5-codex",
      extraArgs: [],
      subscriber: "codex:sdk-resume",
      providerSessionId: "thread-prev",
    });

    expect(runtime.enabled).toBe(true);
    expect(resumeThread).toHaveBeenCalledWith("thread-prev");
    expect(startThread).not.toHaveBeenCalled();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("buildWorkerThreadToolRuntime exposes only worker tier tools", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-tools-"));
    process.env.UFOO_CODEX_INTERNAL_THREAD_TOOLS = "worker-tier01";

    const runtime = buildWorkerThreadToolRuntime({
      projectRoot,
      subscriber: "codex:worker",
    });

    expect(runtime.enabled).toBe(true);
    expect(runtime.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "read_bus_summary",
      "read_prompt_history",
      "read_open_decisions",
      "list_agents",
      "read_project_registry",
      "route_agent",
      "dispatch_message",
      "ack_bus",
    ]));
    expect(runtime.tools.some((tool) => tool.name === "launch_agent")).toBe(false);

    const unsupported = await runtime.executeToolCall({
      name: "launch_agent",
      arguments: { agent: "codex" },
    });
    expect(unsupported).toEqual({
      ok: false,
      error: {
        code: "unsupported_tool",
        message: "worker tool is unavailable: launch_agent",
      },
    });

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("worker tool runtime fires observer hook with redacted pre-call and post-call payloads (§10.7 slice 1)", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-redact-"));
    process.env.UFOO_CODEX_INTERNAL_THREAD_TOOLS = "worker-tier01";

    const events = [];
    const runtime = buildWorkerThreadToolRuntime({
      projectRoot,
      subscriber: "codex:worker-redact",
      observer: {
        onToolCall: (event) => events.push(event),
      },
    });

    await runtime.executeToolCall({
      name: "launch_agent",
      arguments: {
        agent: "codex",
        headers: { Authorization: "Bearer leak-me" },
        accessToken: "also-leak",
      },
      tool_call_id: "call-redact-1",
    });

    expect(events.length).toBeGreaterThanOrEqual(2);
    const preCall = events.find((e) => e.phase === "pre_call");
    expect(preCall.payload.name).toBe("launch_agent");
    expect(preCall.payload.caller_tier).toBe("worker");
    expect(preCall.payload.tool_call_id).toBe("call-redact-1");
    expect(preCall.payload.args.headers.Authorization).toBe("[REDACTED]");
    expect(preCall.payload.args.accessToken).toBe("[REDACTED]");
    expect(preCall.payload.args.agent).toBe("codex");

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("worker thread tool runtime executes shared handlers with caller-owned context", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-handler-"));
    process.env.UFOO_CODEX_INTERNAL_THREAD_TOOLS = "worker-tier01";
    const EventBus = require("../../../src/coordination/bus");
    const eventBus = new EventBus(projectRoot);
    await eventBus.init();
    const sender = await eventBus.join("sender", "codex", "sender", { scopedNickname: "handler-sender" });
    const receiver = await eventBus.join("receiver", "claude-code", "receiver", { scopedNickname: "handler-receiver" });

    const runtime = buildWorkerThreadToolRuntime({
      projectRoot,
      subscriber: sender,
    });

    const result = await runtime.executeToolCall({
      name: "dispatch_message",
      arguments: {
        target: receiver,
        message: "worker hello",
        source: sender,
      },
    });
    expect(result).toEqual(expect.objectContaining({
      ok: true,
      target: receiver,
      source: sender,
      delivered: 0,
      queued: 1,
      delivery_status: "queued",
    }));

    const badAck = await runtime.executeToolCall({
      name: "ack_bus",
      arguments: { subscriber: receiver },
    });
    expect(badAck).toEqual({
      ok: false,
      error: {
        code: "forbidden_ack",
        message: "ack_bus can only acknowledge the caller subscriber queue",
      },
    });

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("createThreadRuntime injects worker tier tools only when the tool flag is enabled", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-sdk-tools-"));
    process.env.UFOO_CODEX_INTERNAL_THREAD_MODE = "api";
    process.env.UFOO_CODEX_INTERNAL_THREAD_TOOLS = "worker-tier01";

    createCodexThreadProvider.mockReturnValue({
      startThread: jest.fn(() => ({
        runStreamed: async function* () {},
        close: jest.fn(async () => {}),
      })),
    });

    const runtime = createThreadRuntime({
      projectRoot,
      provider: "codex-cli",
      model: "gpt-5-codex",
      extraArgs: [],
      subscriber: "codex:worker-tools",
    });

    expect(runtime.enabled).toBe(true);
    expect(runtime.toolRuntime).toEqual(expect.objectContaining({
      enabled: true,
      mode: "worker-tier01",
    }));
    expect(createCodexThreadProvider).toHaveBeenCalledWith(expect.objectContaining({
      tools: expect.arrayContaining([
        expect.objectContaining({ name: "route_agent" }),
        expect.objectContaining({ name: "dispatch_message" }),
        expect.objectContaining({ name: "ack_bus" }),
      ]),
    }));
    expect(createCodexThreadProvider.mock.calls[0][0].tools.some((tool) => tool.name === "launch_agent")).toBe(false);

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("parseInternalRawInput accepts internal view raw envelopes only", () => {
    expect(parseInternalRawInput(JSON.stringify({ raw: true, data: "h" }))).toBe("h");
    expect(parseInternalRawInput(JSON.stringify({ raw: false, data: "h" }))).toBeNull();
    expect(parseInternalRawInput("plain")).toBeNull();
  });

  test("createInteractiveInputSession echoes line editing and returns submitted prompts", () => {
    const writes = [];
    const session = createInteractiveInputSession({
      write: (text) => writes.push(text),
    });

    expect(session.handleRaw("hi")).toEqual([]);
    expect(session.getBuffer()).toBe("hi");
    expect(session.handleRaw("\u007f!")).toEqual([]);
    expect(session.getBuffer()).toBe("h!");
    expect(session.handleRaw("\r")).toEqual(["h!"]);
    session.writeResponsePrompt();

    expect(writes.join("")).toBe("hi\b \b!\r\n\r\n> ");
  });

  test("persistProviderSessionId writes session id into active agent metadata", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-provider-session-"));
    const agentsFile = getUfooPaths(projectRoot).agentsFile;
    saveAgentsData(agentsFile, {
      agents: {
        "codex:abc": { agent_type: "codex", status: "active" },
      },
    });

    expect(persistProviderSessionId(projectRoot, "codex:abc", "thread-new")).toBe(true);
    const after = loadAgentsData(agentsFile);
    expect(after.agents["codex:abc"].provider_session_id).toBe("thread-new");
    expect(after.agents["codex:abc"].provider_session_updated_at).toBeTruthy();

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("buildClaudeAuthProvider uses oauth reader config seam", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-claude-auth-"));
    resolveClaudeUpstreamCredentials.mockResolvedValue({
      provider: "claude",
      credentialKind: "oauth",
      accessToken: "oauth-token",
      tokenType: "Bearer",
    });

    const authProvider = buildClaudeAuthProvider(projectRoot);
    await expect(authProvider()).resolves.toEqual({
      headers: {
        authorization: "Bearer oauth-token",
        "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
      },
    });
    resolveClaudeUpstreamCredentials.mockResolvedValueOnce({
      provider: "claude", credentialKind: "api-key", apiKey: "provider-api-key",
    });
    await expect(authProvider()).resolves.toEqual({ apiKey: "provider-api-key" });
    expect(resolveClaudeUpstreamCredentials).toHaveBeenCalledWith(expect.objectContaining({
      profile: "",
      tokenPath: "",
      refreshWindowMs: 300000,
    }));

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("old Claude legacy flags cannot disable its SDK runtime", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-claude-legacy-"));
    process.env.UFOO_CLAUDE_INTERNAL_THREAD_MODE = "legacy";
    createClaudeThreadProvider.mockReturnValue({ startThread: jest.fn(() => ({ runStreamed: async function* () {} })) });

    const runtime = createThreadRuntime({
      projectRoot,
      provider: "claude-cli",
      model: "claude-sonnet",
      extraArgs: [],
    });

    expect(runtime.enabled).toBe(true);
    delete process.env.UFOO_CLAUDE_INTERNAL_THREAD_MODE;
    expect(createClaudeThreadProvider).toHaveBeenCalled();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("createThreadRuntime builds Claude thread provider in api mode", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-claude-api-"));
    process.env.UFOO_CLAUDE_INTERNAL_THREAD_MODE = "api";

    createClaudeThreadProvider.mockReturnValue({
      startThread: jest.fn(() => ({
        runStreamed: async function* () {},
        close: jest.fn(async () => {}),
      })),
    });

    const runtime = createThreadRuntime({
      projectRoot,
      provider: "claude-cli",
      model: "claude-sonnet",
      extraArgs: [],
    });

    expect(runtime.enabled).toBe(true);
    expect(createClaudeThreadProvider).toHaveBeenCalledWith(expect.objectContaining({
      model: "claude-sonnet",
      cwd: projectRoot,
      extraArgs: [],
    }));

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("Claude initialization failures retain their actual cause", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ir-claude-fallback-"));
    process.env.UFOO_CLAUDE_INTERNAL_THREAD_MODE = "api";
    createClaudeThreadProvider.mockImplementation(() => {
      throw new Error("sdk missing");
    });

    const runtime = createThreadRuntime({
      projectRoot,
      provider: "claude-cli",
      model: "claude-sonnet",
      extraArgs: [],
    });

    expect(runtime.enabled).toBe(false);
    expect(runtime.error.message).toBe("sdk missing");
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });
});
