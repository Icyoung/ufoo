const os = require("os");
const { createCommandExecutor } = require("../../../src/app/chat/commandExecutor");
const { getControllerDir, resolveControllerRoot } = require("../../../src/storage/home");

function createHarness(overrides = {}) {
  const logs = [];
  const logMessage = jest.fn((type, text) => {
    logs.push({ type, text });
  });

  const context = {
    doctor: jest.fn().mockResolvedValue(undefined),
    listDecisions: jest.fn().mockResolvedValue(undefined),
    status: jest.fn().mockResolvedValue(undefined),
  };

  const bus = {
    rename: jest.fn().mockResolvedValue(undefined),
    ensureBus: jest.fn(),
    loadBusData: jest.fn(),
    busData: { agents: {} },
  };

  const skills = {
    list: jest.fn(() => []),
    install: jest.fn().mockResolvedValue(undefined),
  };

  const doctor = {
    run: jest.fn(() => true),
  };

  const defaults = {
    projectRoot: "/tmp/ufoo",
    parseCommand: jest.fn(() => null),
    escapeBlessed: jest.fn((value) => `ESC(${value})`),
    logMessage,
    resolveStatusLine: jest.fn(),
    renderScreen: jest.fn(),
    getActiveAgents: jest.fn(() => []),
    getActiveAgentMetaMap: jest.fn(() => new Map()),
    getAgentLabel: jest.fn((id) => id),
    isDaemonRunning: jest.fn(() => false),
    startDaemon: jest.fn(),
    stopDaemon: jest.fn(),
    restartDaemon: jest.fn().mockResolvedValue(undefined),
    send: jest.fn(),
    requestStatus: jest.fn(),
    createBus: jest.fn(() => bus),
    createInit: jest.fn(() => ({ init: jest.fn().mockResolvedValue(undefined) })),
    createDoctor: jest.fn(() => doctor),
    createContext: jest.fn(() => context),
    createSkills: jest.fn(() => skills),
    activateAgent: jest.fn().mockResolvedValue(undefined),
    loadConfig: jest.fn(() => ({})),
    saveConfig: jest.fn(),
    loadUcodeConfig: jest.fn(() => ({
      ucodeProvider: "",
      ucodeModel: "",
      ucodeBaseUrl: "",
      ucodeApiKey: "",
    })),
    saveUcodeConfig: jest.fn(),
    inspectDirectAuth: jest.fn().mockResolvedValue({
      ok: true,
      provider: "codex",
      transport: "openai-chat",
      credentialKind: "api-key",
      state: "fresh",
      source: "test",
    }),
    formatDirectAuth: jest.fn(() => ["Codex API: OK · api-key/openai-chat · fresh"]),
    createCronTask: jest.fn((payload) => ({ id: "c1", ...payload, label: "codex:1:run:10s", summary: "c1 codex:1:run:10s" })),
    listCronTasks: jest.fn(() => []),
    stopCronTask: jest.fn(() => false),
    runGroupCore: jest.fn().mockResolvedValue(undefined),
    listProjects: jest.fn(() => []),
    getCurrentProject: jest.fn(() => ({ project_root: "/tmp/ufoo", project_name: "ufoo" })),
    switchProject: jest.fn(async () => ({ ok: true, project_root: "/tmp/other" })),
    resolveTerminalApp: jest.fn(() => ""),
    sleep: jest.fn(() => Promise.resolve()),
    schedule: jest.fn((fn) => fn()),
    // Keep settings ucode tests offline: pretend the models route lists common ids.
    fetchModelsImpl: jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        data: [
          { id: "gpt-5.1-codex" },
          { id: "gpt-5.4" },
          { id: "claude-opus-4-6" },
          { id: "claude-opus-4-5" },
          { id: "k3" },
        ],
      }),
    })),
  };

  const options = { ...defaults, ...overrides };
  const executor = createCommandExecutor(options);
  return { executor, options, logs, bus, context, skills, doctor };
}

describe("chat commandExecutor", () => {
  const originalEnv = { ...process.env };

  test("/model opens the ufoo model selector and saves a selected model and effort", async () => {
    const { parseCommand } = require("../../../src/app/chat/commands");
    const openAgentSettings = jest.fn();
    const applyAgentModel = jest.fn().mockResolvedValue({ ok: true });
    const { executor } = createHarness({ parseCommand, openAgentSettings, applyAgentModel });

    expect(await executor.executeCommand("/model")).toBe(true);
    expect(openAgentSettings).toHaveBeenCalledWith("model");
    expect(await executor.executeCommand("/model gateway-model high")).toBe(true);
    expect(applyAgentModel).toHaveBeenCalledWith("gateway-model", "high");
  });

  beforeEach(() => {
    delete process.env.UFOO_HOST_INJECT_SOCK;
    delete process.env.HORIZON_INJECT_SOCK;
    delete process.env.UFOO_HOST_DAEMON_SOCK;
    delete process.env.UFOO_HOST_NAME;
    delete process.env.UFOO_HOST_SESSION_ID;
    delete process.env.HORIZON_SESSION_ID;
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
  });

  test("requires projectRoot", () => {
    expect(() => createCommandExecutor({ projectRoot: "" })).toThrow(/requires projectRoot/);
  });

  test("executeCommand returns false when parser does not match", async () => {
    const { executor } = createHarness();
    await expect(executor.executeCommand("hello")).resolves.toBe(false);
  });

  test("executeCommand logs unknown command", async () => {
    const { executor, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "nope", args: [] })),
    });

    await expect(executor.executeCommand("/nope")).resolves.toBe(true);
    expect(logs.some((entry) => entry.text.includes("Unknown command: /nope"))).toBe(true);
  });

  test("handleStatusCommand logs active agents and daemon status", async () => {
    const { executor, options, logs } = createHarness({
      getActiveAgents: jest.fn(() => ["codex:1"]),
      getActiveAgentMetaMap: jest.fn(() => new Map([["codex:1", { launch_mode: "internal" }]])),
      getAgentLabel: jest.fn(() => "alpha"),
      isDaemonRunning: jest.fn(() => true),
    });

    await executor.handleStatusCommand();

    expect(options.getAgentLabel).toHaveBeenCalledWith("codex:1");
    expect(logs.some((entry) => entry.text.includes("1 active agent"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("alpha") && entry.text.includes("internal"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("Daemon is running"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("Codex API: OK"))).toBe(true);
    expect(options.inspectDirectAuth).toHaveBeenCalledWith({
      projectRoot: "/tmp/ufoo",
      autoRefresh: false,
    });
    expect(options.formatDirectAuth).toHaveBeenCalledWith(expect.objectContaining({
      ok: true,
      provider: "codex",
    }), { compact: true });
  });

  test("handleStatusCommand can show claude direct auth for claude agent provider", async () => {
    const { executor, options, logs } = createHarness({
      loadConfig: jest.fn(() => ({ agentProvider: "claude-cli" })),
      inspectDirectAuth: jest.fn().mockResolvedValue({
        ok: true,
        provider: "claude",
        transport: "anthropic-messages",
        credentialKind: "oauth",
        state: "fresh",
      }),
      formatDirectAuth: jest.fn(() => ["Claude API: OK · oauth/anthropic-messages · fresh"]),
    });

    await executor.handleStatusCommand();

    expect(logs.some((entry) => entry.text.includes("Claude API: OK"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("Codex API: OK"))).toBe(false);
    expect(options.formatDirectAuth).toHaveBeenCalledWith(expect.objectContaining({
      provider: "claude",
    }), { compact: true });
  });

  test("handleDaemonCommand start path invokes start and checks status", async () => {
    const isDaemonRunning = jest
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const { executor, options, logs } = createHarness({ isDaemonRunning });

    await executor.handleDaemonCommand(["start"]);

    expect(options.startDaemon).toHaveBeenCalledWith("/tmp/ufoo");
    expect(options.sleep).toHaveBeenCalledWith(1000);
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}✓{/gray-fg} Daemon started");
    expect(logs.some((entry) => entry.text.includes("Daemon started"))).toBe(false);
  });

  test("handleBusCommand send validates args and sends message", async () => {
    const { executor, options, logs } = createHarness();

    await executor.handleBusCommand(["send", "only-target"]);
    expect(logs.some((entry) => entry.text.includes("Usage: /bus send"))).toBe(true);

    await executor.handleBusCommand(["send", "codex:1", "hello", "world"]);
    expect(options.send).toHaveBeenCalledWith({
      type: "bus_send",
      target: "codex:1",
      message: "hello world",
      injection_mode: "immediate",
      source: "chat-command",
    });
  });

  test("handleBusCommand send supports queued flag", async () => {
    const { executor, options } = createHarness();

    await executor.handleBusCommand(["send", "--queued", "codex:1", "follow", "up"]);

    expect(options.send).toHaveBeenCalledWith({
      type: "bus_send",
      target: "codex:1",
      message: "follow up",
      injection_mode: "queued",
      source: "chat-command",
    });
  });

  test("handleBusCommand send keeps flag-like tokens inside message body", async () => {
    const { executor, options } = createHarness();

    await executor.handleBusCommand(["send", "codex:1", "please", "run", "--queued", "tests"]);

    expect(options.send).toHaveBeenCalledWith({
      type: "bus_send",
      target: "codex:1",
      message: "please run --queued tests",
      injection_mode: "immediate",
      source: "chat-command",
    });
  });

  test("handleBusCommand activate delegates to activateAgent", async () => {
    const { executor, options } = createHarness();
    await executor.handleBusCommand(["activate", "codex:1"]);
    expect(options.activateAgent).toHaveBeenCalledWith("codex:1");
  });

  test("handleCtxCommand routes to decisions", async () => {
    const { executor, context, options } = createHarness();

    await executor.handleCtxCommand(["decisions"]);

    expect(context.listDecisions).toHaveBeenCalled();
    expect(context.doctor).not.toHaveBeenCalled();
    expect(options.renderScreen).toHaveBeenCalled();
  });

  test("handleSkillsCommand list labels skills as built-in ufoo capabilities", async () => {
    const { executor, logs, skills, options } = createHarness();
    skills.list.mockReturnValue(["ufoo-bus", "ufoo-context"]);

    await executor.handleSkillsCommand(["list"]);

    expect(logs.some((entry) => entry.text.includes("Available built-in ufoo skills"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("ufoo-bus"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("ufoo-context"))).toBe(true);
    expect(options.renderScreen).toHaveBeenCalled();
  });

  test("handleSkillsCommand opens the local catalog for bare /skills", async () => {
    const { executor, logs, skills, options } = createHarness();

    await executor.handleSkillsCommand([]);

    expect(logs.some((entry) => entry.text.includes("Available ufoo/ucode skills"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("ufoo"))).toBe(true);
    expect(skills.list).not.toHaveBeenCalled();
    expect(options.renderScreen).toHaveBeenCalled();
  });

  test("handleLaunchCommand parses nickname/count and schedules refresh", async () => {
    const { executor, options, logs } = createHarness();

    await executor.handleLaunchCommand(["codex", "nickname=neo", "count=1"]);

    expect(options.send).toHaveBeenCalledWith({
      type: "launch_agent",
      agent: "codex",
      count: 1,
      nickname: "neo",
      prompt_profile: "",
      internal_only: true,
    });
    expect(options.schedule).toHaveBeenCalled();
    expect(options.requestStatus).toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("Launching codex"))).toBe(false);
  });

  test("internal dashboard launch and group requests cannot inherit external terminal context", async () => {
    process.env.UFOO_HOST_INJECT_SOCK = "/tmp/outside-inject.sock";
    const { executor, options } = createHarness({ internalOnly: true, resolveTerminalApp: jest.fn(() => "terminal") });
    await executor.handleLaunchCommand(["codex", "scope=window"]);
    expect(options.send).toHaveBeenCalledWith(expect.objectContaining({
      type: "launch_agent", internal_only: true,
    }));
    expect(options.send.mock.calls[0][0]).not.toHaveProperty("terminal_app");
    expect(options.send.mock.calls[0][0]).not.toHaveProperty("host_inject_sock");
    await executor.handleGroupCommand(["run", "review"]);
    expect(options.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "launch_group", internal_only: true }));
    expect(options.send.mock.calls[1][0]).not.toHaveProperty("terminal_app");
    expect(options.saveConfig).not.toHaveBeenCalled();
  });

  test("handleLaunchCommand reports send failure without scheduling refresh", async () => {
    const { executor, options, logs } = createHarness({
      send: jest.fn(() => {
        throw new Error("socket closed");
      }),
    });

    await executor.handleLaunchCommand(["codex"]);

    expect(options.schedule).not.toHaveBeenCalled();
    expect(options.requestStatus).not.toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("Launch failed: ESC(socket closed)"))).toBe(true);
  });

  test("handleLaunchCommand rejects nickname with count > 1", async () => {
    const { executor, options, logs } = createHarness();

    await executor.handleLaunchCommand(["codex", "nickname=neo", "count=2"]);

    expect(options.send).not.toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("nickname requires count=1"))).toBe(true);
  });

  test("handleLaunchCommand accepts ucode alias and sends ufoo launch", async () => {
    const { executor, options } = createHarness();

    await executor.handleLaunchCommand(["ucode", "nickname=core"]);

    expect(options.send).toHaveBeenCalledWith({
      type: "launch_agent",
      agent: "ucode",
      count: 1,
      nickname: "core",
      prompt_profile: "",
      internal_only: true,
    });
  });

  test("handleLaunchCommand rejects unknown agent types but includes supported agents in the error hint", async () => {
    const { executor, options, logs } = createHarness();
    await executor.handleLaunchCommand(["mystery"]);
    expect(options.send).not.toHaveBeenCalled();
    expect(logs.some((entry) => /Unknown internal agent type/.test(entry.text))).toBe(true);
    expect(logs.some((entry) => /claude.*codex.*ucode/.test(entry.text))).toBe(true);
  });

  test("handleLaunchCommand rejects ufoo alias input", async () => {
    const { executor, options, logs } = createHarness();

    await executor.handleLaunchCommand(["ufoo", "nickname=core2"]);

    expect(options.send).not.toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("Unknown internal agent type. Use: claude, codex, ucode, agy, or acp:<id>"))).toBe(true);
  });

  test("handleLaunchCommand uses configured defaultWorkerAgent when agent argument is omitted", async () => {
    const { executor, options } = createHarness({
      loadConfig: jest.fn(() => ({ agentProvider: "codex-cli", defaultWorkerAgent: "claude" })),
    });

    await executor.handleLaunchCommand(["nickname=helper"]);

    expect(options.send).toHaveBeenCalledWith({
      type: "launch_agent",
      agent: "claude",
      count: 1,
      nickname: "helper",
      prompt_profile: "",
      internal_only: true,
    });
  });

  test("handleLaunchCommand forwards prompt profile", async () => {
    const { executor, options } = createHarness();

    await executor.handleLaunchCommand(["codex", "nickname=neo", "profile=design-critic"]);

    expect(options.send).toHaveBeenCalledWith({
      type: "launch_agent",
      agent: "codex",
      count: 1,
      nickname: "neo",
      prompt_profile: "design-critic",
      internal_only: true,
    });
  });

  test("handleLaunchCommand rejects profile with count > 1", async () => {
    const { executor, options, logs } = createHarness();

    await executor.handleLaunchCommand(["codex", "profile=design-critic", "count=2"]);

    expect(options.send).not.toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("profile requires count=1"))).toBe(true);
  });

  test("handleRoleCommand sends assign_role request", async () => {
    const { executor, options } = createHarness();

    await executor.handleRoleCommand(["designer", "design-critic"]);

    expect(options.send).toHaveBeenCalledWith({
      type: "assign_role",
      target: "designer",
      prompt_profile: "design-critic",
    });
    expect(options.schedule).toHaveBeenCalled();
    expect(options.requestStatus).toHaveBeenCalled();
  });

  test("handleRoleCommand accepts explicit assign subcommand", async () => {
    const { executor, options } = createHarness();

    await executor.handleRoleCommand(["assign", "designer", "design-critic"]);

    expect(options.send).toHaveBeenCalledWith({
      type: "assign_role",
      target: "designer",
      prompt_profile: "design-critic",
    });
  });

  test("handleRoleCommand list shows available prompt profiles", async () => {
    const { executor, logs } = createHarness();

    await executor.handleRoleCommand(["list"]);

    const header = logs.find((entry) => entry.text.includes("Available prompt profiles"));
    expect(header).toBeTruthy();
    const ids = logs.filter((entry) => entry.text.includes("implementation-lead"));
    expect(ids.length).toBeGreaterThan(0);
  });

  test("handleRoleCommand ls is alias for list", async () => {
    const { executor, logs } = createHarness();

    await executor.handleRoleCommand(["ls"]);

    const header = logs.find((entry) => entry.text.includes("Available prompt profiles"));
    expect(header).toBeTruthy();
  });

  test("handleRoleCommand shows usage when no args", async () => {
    const { executor, logs } = createHarness();

    await executor.handleRoleCommand([]);

    const usage = logs.find((entry) => entry.text.includes("Usage:"));
    expect(usage).toBeTruthy();
    const listHint = logs.find((entry) => entry.text.includes("/role list"));
    expect(listHint).toBeTruthy();
  });

  test("handleSoloCommand list shows available roles", async () => {
    const { executor, logs } = createHarness();

    await executor.handleSoloCommand(["list"]);

    const header = logs.find((entry) => entry.text.includes("Available solo roles"));
    expect(header).toBeTruthy();
    expect(logs.some((entry) => entry.text.includes("implementation-lead"))).toBe(true);
  });

  test("handleSoloCommand run sends launch_agent with prompt profile using defaultWorkerAgent", async () => {
    const { executor, options } = createHarness({
      loadConfig: jest.fn(() => ({ agentProvider: "codex-cli", defaultWorkerAgent: "claude" })),
    });

    await executor.handleSoloCommand(["run", "design-critic", "nickname=designer"]);

    expect(options.send).toHaveBeenCalledWith({
      type: "launch_agent",
      agent: "claude",
      count: 1,
      nickname: "designer",
      prompt_profile: "design-critic",
      internal_only: true,
    });
    expect(options.schedule).toHaveBeenCalled();
    expect(options.requestStatus).toHaveBeenCalled();
  });

  test("handleSoloCommand run accepts explicit agent override", async () => {
    const { executor, options } = createHarness({
      loadConfig: jest.fn(() => ({ agentProvider: "claude-cli" })),
    });

    await executor.handleSoloCommand(["run", "design-critic", "agent=ucode", "scope=window"]);

    expect(options.send).toHaveBeenCalledWith({
      type: "launch_agent",
      agent: "ucode",
      count: 1,
      nickname: "",
      prompt_profile: "design-critic",
      internal_only: true,
    });
  });

  test("bare resume opens its menu without resuming every agent", async () => {
    const openResumeMenu = jest.fn();
    const { executor, options } = createHarness({ openResumeMenu });
    await executor.handleResumeCommand([]);
    expect(openResumeMenu).toHaveBeenCalledTimes(1);
    expect(options.send).not.toHaveBeenCalled();
  });

  test("resume list is removed from the dashboard", async () => {
    const { executor, options, logs } = createHarness();
    await executor.handleResumeCommand(["list", "codex-3"]);
    expect(options.send).not.toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("/resume list has been removed"))).toBe(true);
  });

  test.each(["ucode:old", "group:dev-team"])("resume forwards selected %s and enforces internal scope without polluting chat log", async (target) => {
    const { executor, options, logs } = createHarness({ internalOnly: true });
    await executor.handleResumeCommand([target]);
    expect(options.send).toHaveBeenCalledWith({ type: "resume_agents", target, internal_only: true });
    expect(logs.some((entry) => entry.text.includes("Resuming agents"))).toBe(false);
    expect(options.resolveStatusLine).toHaveBeenCalledWith(expect.stringContaining("Resuming agents"));
  });

  test("handleCronCommand creates cron task with interval/targets/prompt", async () => {
    const { executor, options, logs } = createHarness({
      createCronTask: jest.fn((payload) => ({ id: "c7", ...payload })),
    });

    await executor.handleCronCommand([
      "start",
      "every=10s",
      "target=codex:1,claude:2",
      "prompt=run smoke",
    ]);

    expect(options.createCronTask).toHaveBeenCalledWith({
      intervalMs: 10000,
      targets: ["codex:1", "claude:2"],
      prompt: "run smoke",
    });
    expect(logs.some((entry) => entry.text.includes("Cron started c7: every 10s"))).toBe(true);
  });

  test("handleCronCommand list and stop", async () => {
    const { executor, options, logs } = createHarness({
      listCronTasks: jest.fn(() => [
        { id: "c1", summary: "c1@10s->codex:1: run smoke" },
      ]),
      stopCronTask: jest.fn((id) => id === "c1"),
    });

    await executor.handleCronCommand(["list"]);
    await executor.handleCronCommand(["stop", "c1"]);

    expect(options.listCronTasks).toHaveBeenCalled();
    expect(options.stopCronTask).toHaveBeenCalledWith("c1");
    expect(logs.some((entry) => entry.text.includes("c1@10s->codex:1: run smoke"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("Stopped cron task c1"))).toBe(true);
  });

  test("executeCommand routes /cron", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({
        command: "cron",
        args: ["start", "every=5s", "target=codex:1", "prompt=ping"],
      })),
      createCronTask: jest.fn(() => ({ id: "c9", intervalMs: 5000, targets: ["codex:1"], prompt: "ping" })),
    });

    await expect(executor.executeCommand("/cron start every=5s target=codex:1 prompt=ping")).resolves.toBe(true);
    expect(options.createCronTask).toHaveBeenCalled();
  });

  test.each(["show", "terminal", "internal"])("removed /mode %s does not change settings or restart the daemon", async (argument) => {
    const { executor, options, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "mode", args: [argument] })),
    });
    await expect(executor.executeCommand(`/mode ${argument}`)).resolves.toBe(true);
    expect(logs.some((entry) => entry.text.includes("Unknown command: /mode"))).toBe(true);
    expect(options.saveConfig).not.toHaveBeenCalled();
    expect(options.restartDaemon).not.toHaveBeenCalled();
  });

  test("handleProviderCommand sets agent provider and notifies host", async () => {
    const applyChatSettings = jest.fn();
    const saveConfig = jest.fn();
    const restartDaemon = jest.fn().mockResolvedValue(undefined);
    const { executor, logs } = createHarness({
      loadConfig: jest.fn(() => ({ agentProvider: "codex-cli" })),
      saveConfig,
      restartDaemon,
      applyChatSettings,
    });

    await executor.handleProviderCommand(["claude"]);

    expect(saveConfig).toHaveBeenCalledWith("/tmp/ufoo", { agentProvider: "claude-cli" });
    expect(applyChatSettings).toHaveBeenCalledWith({ agentProvider: "claude-cli" });
    expect(restartDaemon).toHaveBeenCalledWith("/tmp/ufoo");
    expect(logs.some((entry) => entry.text.includes("ufoo-agent: claude"))).toBe(true);
  });

  test("executeCommand routes /provider", async () => {
    const { executor } = createHarness({
      parseCommand: jest.fn((text) => {
        if (String(text).startsWith("/provider")) return { command: "provider", args: ["show"] };
        return null;
      }),
      loadConfig: jest.fn(() => ({ launchMode: "host", agentProvider: "agy-cli" })),
    });

    await expect(executor.executeCommand("/provider show")).resolves.toBe(true);
  });

  test("handleCronCommand sends one-time request to daemon cron controller", async () => {
    const requestCron = jest.fn();
    const { executor, options } = createHarness({
      requestCron,
    });

    await executor.handleCronCommand([
      "start",
      "at=2030-02-23 22:15",
      "target=codex:1",
      "prompt=run once",
    ]);

    expect(requestCron).toHaveBeenCalledWith({
      operation: "start",
      once_at_ms: Date.parse("2030-02-23T22:15:00"),
      targets: ["codex:1"],
      prompt: "run once",
    });
    expect(options.schedule).toHaveBeenCalled();
    expect(options.requestStatus).toHaveBeenCalled();
  });

  test("handleCronCommand forwards explicit title", async () => {
    const requestCron = jest.fn();
    const { executor } = createHarness({
      requestCron,
    });

    await executor.handleCronCommand([
      "start",
      "every=30m",
      "target=codex:1",
      "title=Nightly Smoke",
      "prompt=run nightly smoke suite",
    ]);

    expect(requestCron).toHaveBeenCalledWith({
      operation: "start",
      interval_ms: 1800000,
      targets: ["codex:1"],
      title: "Nightly Smoke",
      prompt: "run nightly smoke suite",
    });
  });

  test("handleGroupCommand run sends launch_group request", async () => {
    const previousEnv = {
      UFOO_HOST_INJECT_SOCK: process.env.UFOO_HOST_INJECT_SOCK,
      UFOO_HOST_DAEMON_SOCK: process.env.UFOO_HOST_DAEMON_SOCK,
      UFOO_HOST_NAME: process.env.UFOO_HOST_NAME,
      UFOO_HOST_SESSION_ID: process.env.UFOO_HOST_SESSION_ID,
    };
    process.env.UFOO_HOST_INJECT_SOCK = "/tmp/host-inject.sock";
    process.env.UFOO_HOST_DAEMON_SOCK = "/tmp/host-daemon.sock";
    process.env.UFOO_HOST_NAME = "horizon";
    process.env.UFOO_HOST_SESSION_ID = "HS123";
    try {
      const { executor, options } = createHarness();

      await executor.handleGroupCommand(["run", "dev-basic", "instance=team-a", "dry_run=true"]);

      expect(options.send).toHaveBeenCalledWith({
        type: "launch_group",
        alias: "dev-basic",
        instance: "team-a",
        dry_run: true,
        internal_only: true,
      });
      expect(options.schedule).toHaveBeenCalled();
      expect(options.requestStatus).toHaveBeenCalled();
    } finally {
      process.env.UFOO_HOST_INJECT_SOCK = previousEnv.UFOO_HOST_INJECT_SOCK;
      process.env.UFOO_HOST_DAEMON_SOCK = previousEnv.UFOO_HOST_DAEMON_SOCK;
      process.env.UFOO_HOST_NAME = previousEnv.UFOO_HOST_NAME;
      process.env.UFOO_HOST_SESSION_ID = previousEnv.UFOO_HOST_SESSION_ID;
    }
  });

  test("handleGroupCommand status/stop/validate/diagram send daemon requests", async () => {
    const { executor, options } = createHarness();

    await executor.handleGroupCommand(["status", "dev-basic-abc"]);
    await executor.handleGroupCommand(["stop", "dev-basic-abc"]);
    await executor.handleGroupCommand(["template", "validate", "dev-basic"]);
    await executor.handleGroupCommand(["diagram", "dev-basic", "format=mermaid"]);

    expect(options.send).toHaveBeenNthCalledWith(1, {
      type: "group_status",
      group_id: "dev-basic-abc",
    });
    expect(options.send).toHaveBeenNthCalledWith(2, {
      type: "stop_group",
      group_id: "dev-basic-abc",
    });
    expect(options.send).toHaveBeenNthCalledWith(3, {
      type: "group_template_validate",
      target: "dev-basic",
      alias: "dev-basic",
      path: "dev-basic",
    });
    expect(options.send).toHaveBeenNthCalledWith(4, {
      type: "group_diagram",
      alias: "dev-basic",
      group_id: "dev-basic",
      format: "mermaid",
    });
  });

  test("handleGroupCommand diagram defaults to current runtime group", async () => {
    const { executor, options, logs } = createHarness();

    await executor.handleGroupCommand(["diagram"]);

    expect(logs.length).toBe(0);
    expect(options.send).toHaveBeenCalledWith({
      type: "group_diagram",
      alias: "current",
      group_id: "current",
      format: "ascii",
    });
  });

  test("handleGroupCommand uses group core helper for template listing", async () => {
    const runGroupCore = jest.fn(async (_sub, _args, runtime) => {
      runtime.write("line one");
      runtime.write("line two");
    });
    const { executor, options, logs } = createHarness({ runGroupCore });

    await executor.handleGroupCommand(["templates"]);

    expect(options.runGroupCore).toHaveBeenCalledWith(
      "templates",
      ["list"],
      expect.objectContaining({
        cwd: "/tmp/ufoo",
        write: expect.any(Function),
      })
    );
    expect(logs.some((entry) => entry.text.includes("ESC(line one)"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("ESC(line two)"))).toBe(true);
  });

  test("executeCommand routes /group", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "group", args: ["status", "g1"] })),
    });

    await expect(executor.executeCommand("/group status g1")).resolves.toBe(true);
    expect(options.send).toHaveBeenCalledWith({
      type: "group_status",
      group_id: "g1",
    });
  });

  test("handleProjectCommand list/current/switch", async () => {
    const { executor, options, logs } = createHarness({
      listProjects: jest.fn(() => [
        { project_root: "/tmp/ufoo", project_name: "ufoo", status: "running" },
        { project_root: "/tmp/other", project_name: "other", status: "stale" },
      ]),
      getCurrentProject: jest.fn(() => ({ project_root: "/tmp/ufoo", project_name: "ufoo" })),
      switchProject: jest.fn(async () => ({ ok: true, project_root: "/tmp/other" })),
    });

    await executor.handleProjectCommand(["list"]);
    await executor.handleProjectCommand(["current"]);
    await executor.handleProjectCommand(["switch", "2"]);

    expect(options.listProjects).toHaveBeenCalled();
    expect(options.getCurrentProject).toHaveBeenCalled();
    expect(options.switchProject).toHaveBeenCalledWith({ target: "2" });
    expect(logs.some((entry) => entry.text.includes("Projects:"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("Current:"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("Switched project:"))).toBe(false);
    expect(options.resolveStatusLine).toHaveBeenCalledWith(expect.stringContaining("Switched project:"));
  });

  test("handleProjectCommand list hides global controller row in global mode", async () => {
    const controllerRoot = resolveControllerRoot();
    const { executor, logs } = createHarness({
      globalMode: true,
      listProjects: jest.fn(() => [
        { project_root: controllerRoot, project_name: "global-controller", status: "running" },
        { project_root: "/tmp/other", project_name: "other", status: "running" },
      ]),
      getCurrentProject: jest.fn(() => ({ project_root: controllerRoot, project_name: "global-controller" })),
    });

    await executor.handleProjectCommand(["list"]);

    expect(logs.some((entry) => entry.text.includes("/tmp/other"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes(controllerRoot))).toBe(false);
  });

  test("handleProjectCommand current reports global controller in global mode", async () => {
    const controllerRoot = resolveControllerRoot();
    const { executor, logs } = createHarness({
      globalMode: true,
      getCurrentProject: jest.fn(() => ({ project_root: controllerRoot, project_name: "global-controller" })),
    });

    await executor.handleProjectCommand(["current"]);

    expect(logs.some((entry) => entry.text.includes("global controller"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes(getControllerDir()))).toBe(true);
  });

  test("handleProjectCommand switch joins spaced path arguments", async () => {
    const { executor, options } = createHarness();

    await executor.handleProjectCommand(["switch", "/tmp/with", "space"]);

    expect(options.switchProject).toHaveBeenCalledWith({ target: "/tmp/with space" });
  });

  test("handleOpenCommand requires global mode", async () => {
    const { executor, options, logs } = createHarness();

    await executor.handleOpenCommand(["/tmp/project"]);

    expect(options.switchProject).not.toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("/open is only available in global mode"))).toBe(true);
  });

  test("handleOpenCommand opens target path in global mode", async () => {
    const { executor, options, logs } = createHarness({
      globalMode: true,
      switchProject: jest.fn(async () => ({ ok: true, project_root: "/tmp/project with space" })),
    });

    await executor.handleOpenCommand(["/tmp/project", "with", "space"]);

    expect(options.switchProject).toHaveBeenCalledWith({ target: "/tmp/project with space" });
    expect(logs.some((entry) => entry.text.includes("Opened project:"))).toBe(false);
    expect(options.resolveStatusLine).toHaveBeenCalledWith(expect.stringContaining("Opened project:"));
  });

  test("executeCommand routes /project", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "project", args: ["switch", "1"] })),
      switchProject: jest.fn(async () => ({ ok: true, project_root: "/tmp/new" })),
    });

    await expect(executor.executeCommand("/project switch 1")).resolves.toBe(true);
    expect(options.switchProject).toHaveBeenCalledWith({ target: "1" });
  });

  test("executeCommand routes /open", async () => {
    const { executor, options } = createHarness({
      globalMode: true,
      parseCommand: jest.fn(() => ({ command: "open", args: ["/tmp/project"] })),
      switchProject: jest.fn(async () => ({ ok: true, project_root: "/tmp/project" })),
    });

    await expect(executor.executeCommand("/open /tmp/project")).resolves.toBe(true);
    expect(options.switchProject).toHaveBeenCalledWith({ target: "/tmp/project" });
  });

  test("handleDoctorCommand escapes thrown errors", async () => {
    const { executor, options, logs } = createHarness({
      createDoctor: jest.fn(() => ({ run: jest.fn(() => { throw new Error("boom"); }) })),
    });

    await executor.handleDoctorCommand();

    expect(options.escapeBlessed).toHaveBeenCalledWith("boom");
    expect(logs.some((entry) => entry.text.includes("Doctor check failed: ESC(boom)"))).toBe(true);
  });

  test("handleUcodeConfigCommand show prints masked values", async () => {
    const { executor, options, logs } = createHarness({
      loadUcodeConfig: jest.fn(() => ({
        ucodeProvider: "anthropic",
        ucodeModel: "claude-opus-4-6",
        ucodeBaseUrl: "https://api.example.invalid",
        ucodeApiKey: "cr_1234567890abcdef",
      })),
    });

    await executor.handleUcodeConfigCommand(["show"]);

    expect(options.loadUcodeConfig).toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("provider: anthropic"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("model: claude-opus-4-6"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("url: https://api.example.invalid"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("key: cr_1...cdef"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("transport: anthropic-messages"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("url supports generic gateway base"))).toBe(true);
  });

  test("handleUcodeConfigCommand set writes mapped fields", async () => {
    const { executor, options, logs } = createHarness();

    await executor.handleUcodeConfigCommand([
      "set",
      "provider=openai",
      "model=gpt-5.1-codex",
      "url=https://api.openai.com/v1",
      "key=sk-secret-0000",
    ]);

    expect(options.saveUcodeConfig).toHaveBeenCalledWith({
      ucodeProvider: "openai",
      ucodeModel: "gpt-5.1-codex",
      ucodeBaseUrl: "https://api.openai.com/v1",
      ucodeApiKey: "sk-secret-0000",
    });
    expect(logs.some((entry) => entry.text.includes("ucode config updated"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("key: sk-s...0000"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("transport: openai-chat"))).toBe(true);
  });

  test("handleUcodeConfigCommand set rejects model missing from models route", async () => {
    const { executor, options, logs } = createHarness({
      fetchModelsImpl: jest.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ id: "gpt-5.4" }] }),
      })),
    });

    await executor.handleUcodeConfigCommand([
      "set",
      "provider=openai",
      "model=totally-fake",
      "url=https://api.openai.com/v1",
      "key=sk-secret-0000",
    ]);

    expect(options.saveUcodeConfig).not.toHaveBeenCalled();
    expect(logs.some((entry) => entry.type === "error" && entry.text.includes("totally-fake"))).toBe(true);
  });

  test("handleUcodeConfigCommand models lists provider catalog", async () => {
    const { executor, logs } = createHarness({
      loadUcodeConfig: jest.fn(() => ({
        ucodeProvider: "openai",
        ucodeModel: "gpt-5.4",
        ucodeBaseUrl: "https://api.openai.com/v1",
        ucodeApiKey: "sk-test",
      })),
      fetchModelsImpl: jest.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ id: "gpt-5.4" }, { id: "o3" }] }),
      })),
    });

    await executor.handleUcodeConfigCommand(["models"]);

    expect(logs.some((entry) => entry.text.includes("ucode models:"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("gpt-5.4") && entry.text.includes("(current)"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("o3"))).toBe(true);
  });

  test("executeCommand does not route removed /ucodeconfig alias", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "ucodeconfig", args: ["clear", "all"] })),
    });

    await expect(executor.executeCommand("/ucodeconfig clear all")).resolves.toBe(true);

    expect(options.saveConfig).not.toHaveBeenCalled();
  });

  test("executeCommand routes /settings ucode to ucode config handler", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "settings", args: ["ucode", "set", "provider=openai", "model=gpt-5.4"] })),
    });

    await expect(executor.executeCommand("/settings ucode set provider=openai model=gpt-5.4")).resolves.toBe(true);

    expect(options.saveUcodeConfig).toHaveBeenCalledWith({
      ucodeProvider: "openai",
      ucodeModel: "gpt-5.4",
    });
  });

  test("handleSettingsCommand defaults /settings ucode to show", async () => {
    const { executor, options, logs } = createHarness({
      loadUcodeConfig: jest.fn(() => ({
        ucodeProvider: "anthropic",
        ucodeModel: "claude-opus-4-6",
        ucodeBaseUrl: "",
        ucodeApiKey: "",
      })),
    });

    await executor.handleSettingsCommand(["ucode"]);

    expect(options.loadUcodeConfig).toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("ucode config:"))).toBe(true);
  });

  test("handleSettingsCommand without section shows overview", async () => {
    const { executor, options, logs } = createHarness({
      loadConfig: jest.fn(() => ({
        agentProvider: "codex-cli",
        agentModel: "",
        controllerMode: "main",
        routerProvider: "claude",
        routerModel: "sonnet-4.7",
      })),
      loadUcodeConfig: jest.fn(() => ({
        ucodeProvider: "openai",
        ucodeModel: "gpt-5.3-codex-spark",
        ucodeBaseUrl: "",
        ucodeApiKey: "",
      })),
    });

    await executor.handleSettingsCommand([]);

    expect(options.loadConfig).toHaveBeenCalledWith("/tmp/ufoo");
    expect(logs.some((entry) => entry.text.includes("settings:"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("agent: codex"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("recommended gpt-6.1-sol"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("router"))).toBe(false);
    expect(logs.some((entry) => entry.text.includes("ucode: provider openai"))).toBe(true);
  });

  test("handleSettingsCommand manages ufoo-agent provider and model", async () => {
    const { executor, options, logs } = createHarness();

    await executor.handleSettingsCommand(["agent", "claude"]);

    expect(options.saveConfig).toHaveBeenCalledWith("/tmp/ufoo", {
      agentProvider: "claude-cli",
      agentModel: "claude-opus-5-5",
    });
    expect(options.restartDaemon).toHaveBeenCalledWith("/tmp/ufoo");
    expect(logs.some((entry) => entry.text.includes("ufoo-agent config updated"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("model: claude-opus-5-5"))).toBe(true);
  });

  test("the Codex preset restores Sol 6.1 and medium through dashboard settings", async () => {
    const applyAgentSettings = jest.fn().mockResolvedValue({ ok: true });
    const { executor, options } = createHarness({ applyAgentSettings });
    await executor.handleSettingsCommand(["agent", "codex"]);
    expect(applyAgentSettings).toHaveBeenCalledWith({
      agentProvider: "codex-cli", agentModel: "gpt-6.1-sol", agentThinking: "medium",
    });
    expect(options.restartDaemon).not.toHaveBeenCalled();
  });

  test("handleSettingsCommand sets ufoo-agent model with kv pairs", async () => {
    const { executor, options } = createHarness();

    await executor.handleSettingsCommand(["agent", "set", "provider=codex", "model=gpt-5.5"]);

    expect(options.saveConfig).toHaveBeenCalledWith("/tmp/ufoo", {
      agentProvider: "codex-cli",
      agentModel: "gpt-5.5",
    });
    expect(options.restartDaemon).toHaveBeenCalledWith("/tmp/ufoo");
  });

  test.each([[], ["loop"], ["set", "provider=claude", "model=unused"], ["clear", "all"]])("removed router settings reject arguments %j without changing config", async (...args) => {
    const { executor, options, logs } = createHarness();
    await executor.handleSettingsCommand(["router", ...args]);
    expect(options.saveConfig).not.toHaveBeenCalled();
    expect(options.restartDaemon).not.toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("Unknown settings section. Use: show, agent, worker, ucode"))).toBe(true);
  });

  test("handleSettingsCommand worker updates default_worker_agent via applyAgentSettings", async () => {
    const applyAgentSettings = jest.fn().mockResolvedValue({ ok: true });
    const { executor, logs } = createHarness({ applyAgentSettings });

    await executor.handleSettingsCommand(["worker", "ucode"]);

    expect(applyAgentSettings).toHaveBeenCalledWith({ default_worker_agent: "ucode" });
    expect(logs.some((entry) => entry.text.includes("default worker engine set to ucode"))).toBe(true);
  });

  test("handleUfooCommand with legacy single-token arg silently checks messages", async () => {
    const createBus = jest.fn(() => ({
      ensureBus: jest.fn(),
      checkMessages: jest.fn().mockReturnValue([]),
    }));
    const { executor, logs } = createHarness({ createBus });

    process.env.UFOO_SUBSCRIBER_ID = "claude-code:test123";
    await executor.handleUfooCommand(["claude-2"]);

    expect(createBus).toHaveBeenCalledWith("/tmp/ufoo");
    // Should not log anything for legacy single-token inputs.
    expect(logs.length).toBe(0);
  });

  test("handleUfooCommand without args shows protocol documentation", async () => {
    const { executor, logs } = createHarness();

    await executor.handleUfooCommand([]);

    expect(logs.some((entry) => entry.text.includes("ufoo Protocol"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("This project uses ufoo for agent coordination"))).toBe(true);
  });

  test("executeCommand routes /ufoo to ufoo handler", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "ufoo", args: ["claude-2"] })),
      createBus: jest.fn(() => ({
        ensureBus: jest.fn(),
        checkMessages: jest.fn().mockReturnValue([]),
      })),
    });

    const result = await executor.executeCommand("/ufoo claude-2");
    expect(result).toBe(true);
  });

  test("the removed /multi command no longer changes the layout", async () => {
    const setWindowLayout = jest.fn();
    const { executor, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "multi", args: [] })),
      setWindowLayout,
    });

    const result = await executor.executeCommand("/multi");

    expect(result).toBe(true);
    expect(logs.some((entry) => entry.text.includes("Unknown command: /multi"))).toBe(true);
    expect(setWindowLayout).not.toHaveBeenCalled();
  });

  test.each(["main", "side", "multi"])("/window %s passes the requested layout to the host", async (argument) => {
    const setWindowLayout = jest.fn();
    const { executor } = createHarness({
      parseCommand: jest.fn(() => ({ command: "window", args: argument.split(" ") })),
      setWindowLayout,
    });
    expect(await executor.executeCommand(`/window ${argument}`)).toBe(true);
    expect(setWindowLayout).toHaveBeenCalledWith(argument.split(" "));
  });

  test("executeCommand routes /mcp status to MCP status diagnostics", async () => {
    const handleRequest = jest.fn().mockResolvedValue({
      result: {
        structuredContent: {
          global_controller_root: "/Users/test",
          global_controller_running: true,
          auto_start: false,
          projects: [
            { project_name: "ufoo", project_root: "/tmp/ufoo" },
          ],
        },
      },
    });
    const createMcpServer = jest.fn(() => ({ handleRequest }));
    const { executor, logs, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "mcp", args: ["status"] })),
      createMcpServer,
    });

    await executor.executeCommand("/mcp status");

    expect(createMcpServer).toHaveBeenCalledWith({
      autoStart: false,
      validateProjectRoot: true,
    });
    expect(handleRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: "tools/call",
      params: expect.objectContaining({ name: "ufoo_mcp_status" }),
    }));
    expect(logs.some((entry) => entry.text.includes("MCP server"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("ufoo mcp"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("registered projects: 1"))).toBe(true);
    expect(options.renderScreen).toHaveBeenCalled();
  });

  test("executeCommand routes /mcp tools to exposed tool listing", async () => {
    const buildMcpToolList = jest.fn(() => [
      { name: "ufoo_mcp_status", description: "Read status" },
      { name: "register_agent", description: "Register agent" },
    ]);
    const { executor, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "mcp", args: ["tools"] })),
      buildMcpToolList,
    });

    await executor.executeCommand("/mcp tools");

    expect(buildMcpToolList).toHaveBeenCalled();
    expect(logs.some((entry) => entry.text.includes("2 exposed tool"))).toBe(true);
    expect(logs.some((entry) => entry.text.includes("register_agent"))).toBe(true);
  });

  test("executeCommand routes /mcp help to setup hints", async () => {
    const { executor, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "mcp", args: ["help"] })),
    });

    await executor.executeCommand("/mcp help");

    expect(logs.some((entry) => entry.text.includes("Configure Codex direct HTTP"))).toBe(true);
  });

  test("handleDaemonCommand stop path calls stopDaemon", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "daemon", args: ["stop"] })),
    });
    await executor.executeCommand("/daemon stop");
    expect(options.stopDaemon).toHaveBeenCalled();
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}⚙{/gray-fg} Stopping daemon...");
  });

  test("handleDaemonCommand restart delegates to restartDaemon", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "daemon", args: ["restart"] })),
      isDaemonRunning: jest.fn(() => true),
    });
    await executor.executeCommand("/daemon restart");
    expect(options.restartDaemon).toHaveBeenCalledWith("/tmp/ufoo");
    expect(options.stopDaemon).not.toHaveBeenCalled();
    expect(options.startDaemon).not.toHaveBeenCalled();
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}⚙{/gray-fg} Restarting daemon...");
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}✓{/gray-fg} Daemon restarted");
  });

  test("handleDaemonCommand restart keeps manual fallback when restartDaemon is unavailable", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "daemon", args: ["restart"] })),
      restartDaemon: undefined,
      isDaemonRunning: jest.fn()
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(true),
    });
    await executor.executeCommand("/daemon restart");
    expect(options.stopDaemon).toHaveBeenCalled();
    expect(options.startDaemon).toHaveBeenCalled();
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}⚙{/gray-fg} Restarting daemon...");
  });

  test("handleDaemonCommand restart fallback does not start when stop fails", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "daemon", args: ["restart"] })),
      restartDaemon: undefined,
      isDaemonRunning: jest.fn(() => true),
    });
    await executor.executeCommand("/daemon restart");
    expect(options.stopDaemon).toHaveBeenCalled();
    expect(options.startDaemon).not.toHaveBeenCalled();
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}✗{/gray-fg} Failed to stop daemon");
  });

  test("handleDaemonCommand status shows running when daemon is active", async () => {
    const { executor, options, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "daemon", args: ["status"] })),
      isDaemonRunning: jest.fn(() => true),
    });
    await executor.executeCommand("/daemon status");
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}✓{/gray-fg} Daemon is running");
    expect(logs.some((e) => e.text.includes("is running"))).toBe(false);
  });

  test("handleDaemonCommand status shows not running", async () => {
    const { executor, options, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "daemon", args: ["status"] })),
    });
    await executor.executeCommand("/daemon status");
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}✗{/gray-fg} Daemon is not running");
    expect(logs.some((e) => e.text.includes("not running"))).toBe(false);
  });

  test("handleDaemonCommand unknown subcommand shows usage", async () => {
    const { executor, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "daemon", args: ["foo"] })),
    });
    await executor.executeCommand("/daemon foo");
    expect(logs.some((e) => e.text.includes("Unknown daemon command"))).toBe(true);
  });

  test("handleDaemonCommand start when already running", async () => {
    const { executor, options, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "daemon", args: ["start"] })),
      isDaemonRunning: jest.fn(() => true),
    });
    await executor.executeCommand("/daemon start");
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}⚠{/gray-fg} Daemon already running");
    expect(logs.some((e) => e.text.includes("already running"))).toBe(false);
  });

  test("handleDaemonCommand start that fails", async () => {
    const { executor, options, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "daemon", args: ["start"] })),
      isDaemonRunning: jest.fn(() => false),
    });
    await executor.executeCommand("/daemon start");
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}✗{/gray-fg} Failed to start daemon");
    expect(logs.some((e) => e.text.includes("Failed to start"))).toBe(false);
  });

  test("handleDaemonCommand stop that fails", async () => {
    const { executor, options, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "daemon", args: ["stop"] })),
      isDaemonRunning: jest.fn(() => true),
    });
    await executor.executeCommand("/daemon stop");
    expect(options.resolveStatusLine).toHaveBeenCalledWith("{gray-fg}✗{/gray-fg} Failed to stop daemon");
    expect(logs.some((e) => e.text.includes("Failed to stop"))).toBe(false);
  });

  test("handleInitCommand runs init and logs", async () => {
    const { executor, logs, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "init", args: [] })),
    });
    await executor.executeCommand("/init");
    expect(options.createInit).toHaveBeenCalled();
    expect(logs.some((e) => e.text.includes("Initializing") || e.text.includes("complete"))).toBe(true);
  });

  test("handleInitCommand with specific targets", async () => {
    const { executor, options } = createHarness({
      parseCommand: jest.fn(() => ({ command: "init", args: ["context", "bus"] })),
    });
    await executor.executeCommand("/init context bus");
    const initMock = options.createInit.mock.results[0].value;
    expect(initMock.init).toHaveBeenCalledWith(
      expect.objectContaining({ targets: "context,bus" })
    );
  });

  test("handleInitCommand catches errors", async () => {
    const { executor, logs } = createHarness({
      parseCommand: jest.fn(() => ({ command: "init", args: [] })),
      createInit: jest.fn(() => ({
        init: jest.fn().mockRejectedValue(new Error("init boom")),
      })),
    });
    await executor.executeCommand("/init");
    expect(logs.some((e) => e.text.includes("init boom"))).toBe(true);
  });

  test.each(["kimi", "grok", "ufoo-code", "ufoo"])("dashboard rejects unsupported worker %s without sending or scheduling", async (agent) => {
    const { executor, options, logs } = createHarness();
    await executor.handleLaunchCommand([agent]);
    await executor.handleSoloCommand(["run", "reviewer", `agent=${agent}`]);
    expect(options.send).not.toHaveBeenCalled();
    expect(options.schedule).not.toHaveBeenCalled();
    expect(logs.some(({ text }) => text.includes("internal agent type"))).toBe(true);
  });
  test("solo stays internal even with an external host environment and a removed window option", async () => {
    const { executor, options } = createHarness({ loadConfig: () => ({ launchMode: "terminal", agentProvider: "codex-cli" }) });
    await executor.handleSoloCommand(["run", "reviewer", "agent=codex", "scope=window"]);
    const request = options.send.mock.calls[0][0];
    expect(request).toMatchObject({ type: "launch_agent", internal_only: true, agent: "codex" });
    for (const field of ["launch_scope", "terminal_app", "host_inject_sock", "tmux_pane"]) expect(request).not.toHaveProperty(field);
  });

});
