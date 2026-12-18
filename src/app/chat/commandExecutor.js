const { normalizeInternalAgentType } = require("../../runtime/contracts/agentMode");
const path = require("path");
const EventBus = require("../../coordination/bus");
const { IPC_REQUEST_TYPES } = require("../../runtime/contracts/eventContract");
const UfooInit = require("../cli/features/init");
const { runGroupCoreCommand } = require("../cli/groupCoreCommands");
const {
  loadConfig: loadProjectConfig,
  saveConfig: saveProjectConfig,
  loadGlobalUcodeConfig,
  saveGlobalUcodeConfig,
  saveGlobalDefaultWorkerAgent,
  resolveDefaultWorkerAgent,
  normalizeWorkerAgentSpec,
  SETTINGS_MODEL_DEFAULTS,
  defaultAgentModelForProvider,
} = require("../../config");
const { DEFAULT_THINKING_LEVEL } = require("../../agents/providers/thinkingLevels");

const AGENT_PROVIDER_OPTIONS = Object.freeze([
  { label: "codex", value: "codex-cli" },
  { label: "claude", value: "claude-cli" },
  { label: "agy", value: "agy-cli" },
  { label: "kimi", value: "kimi-cli" },
  { label: "grok", value: "grok-cli" },
  { label: "custom", value: "custom" },
]);
const { resolveTransport } = require("../../code/nativeRunner");
const { resolveDisplayNickname } = require("../../runtime/daemon/nicknameScope");
const { parseIntervalMs, formatIntervalMs } = require("./cronScheduler");
const { isGlobalControllerProjectRoot, resolveGlobalControllerUfooDir } = require("../../runtime/projects");
const { loadPromptProfileRegistry } = require("../../orchestration/groups/promptProfiles");
const { resolveSoloAgentType } = require("../../orchestration/solo/commands");
const { restartDaemonLifecycle } = require("../../runtime/daemon/restart");
const {
  inspectDirectAuthStatus,
  formatDirectAuthStatus,
} = require("../../agents/providers/directAuthStatus");
const {
  buildToolList: defaultBuildMcpToolList,
  createUfooMcpServer: defaultCreateMcpServer,
} = require("../../runtime/daemon/mcpServer");

function defaultCreateDoctor(projectRoot) {
  const UfooDoctor = require("../cli/features/doctor");
  return new UfooDoctor(projectRoot);
}

function defaultCreateContext(projectRoot) {
  const UfooContext = require("../../coordination/context");
  return new UfooContext(projectRoot);
}

function defaultCreateSkills() {
  const UfooSkills = require("../cli/features/skills");
  return new UfooSkills(require("path").resolve(__dirname, "../../.."));
}

function normalizeSettingsProvider(value = "", fallback = "codex-cli") {
  const text = String(value || "").trim().toLowerCase();
  if (text === "custom") return "custom";
  if (text === "claude" || text === "claude-cli" || text === "claude-code" || text === "anthropic") {
    return "claude-cli";
  }
  if (text === "agy" || text === "agy-cli" || text === "antigravity") {
    return "agy-cli";
  }
  if (text === "kimi" || text === "kimi-cli" || text === "kimi-code" || text === "ukimi") {
    return "kimi-cli";
  }
  if (text === "grok" || text === "grok-cli" || text === "grok-build" || text === "grok-shell" || text === "xai") {
    return "grok-cli";
  }
  if (text === "codex" || text === "codex-cli" || text === "codex-code" || text === "openai") {
    return "codex-cli";
  }
  return fallback;
}

function agentProviderKey(value = "") {
  const provider = normalizeSettingsProvider(value);
  if (provider === "claude-cli") return "claude";
  if (provider === "agy-cli") return "agy";
  if (provider === "kimi-cli") return "kimi";
  if (provider === "grok-cli") return "grok";
  if (provider === "custom") return "custom";
  return "codex";
}

async function withCapturedConsole(capture, fn) {
  const originalLog = console.log;
  const originalError = console.error;

  if (capture.log) {
    console.log = (...args) => capture.log(...args);
  }
  if (capture.error) {
    console.error = (...args) => capture.error(...args);
  }

  try {
    return await fn();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

function createCommandExecutor(options = {}) {
  const shownMissionDecisions = new Map();
  const hasRestartDaemon = typeof options.restartDaemon === "function";
  const {
    projectRoot,
    getActiveProjectRoot = () => projectRoot,
    parseCommand = () => null,
    escapeBlessed = (value) => String(value || ""),
    logMessage = () => {},
    resolveStatusLine = null,
    renderScreen = () => {},
    getActiveAgents = () => [],
    getActiveAgentMetaMap = () => new Map(),
    getAgentLabel = (id) => id,
    isDaemonRunning = () => false,
    startDaemon = () => {},
    stopDaemon = () => {},
    restartDaemon = async () => {},
    send = () => {},
    requestStatus = () => {},
    createBus = (root) => new EventBus(root),
    createInit = (repoRoot) => new UfooInit(repoRoot),
    createDoctor = defaultCreateDoctor,
    createContext = defaultCreateContext,
    createSkills = defaultCreateSkills,
    activateAgent = async () => {},
    loadConfig = loadProjectConfig,
    saveConfig = saveProjectConfig,
    loadUcodeConfig = loadGlobalUcodeConfig,
    saveUcodeConfig = saveGlobalUcodeConfig,
    createCronTask = () => null,
    listCronTasks = () => [],
    stopCronTask = () => false,
    runGroupCore = runGroupCoreCommand,
    inspectDirectAuth = inspectDirectAuthStatus,
    formatDirectAuth = formatDirectAuthStatus,
    buildMcpToolList = defaultBuildMcpToolList,
    createMcpServer = defaultCreateMcpServer,
    requestCron = null,
    globalMode = false,
    listProjects = () => [],
    getCurrentProject = () => ({ projectRoot }),
    switchProject = async () => ({ ok: false, error: "project switching unavailable" }),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    schedule = (fn, ms) => setTimeout(fn, ms),
    clearLog = null,
    fetchModelsImpl = null,
    applyChatSettings = null,
    openResumeMenu = null,
  } = options;

  if (!projectRoot) {
    throw new Error("createCommandExecutor requires projectRoot");
  }

  const statusMsg = typeof resolveStatusLine === "function"
    ? resolveStatusLine
    : (text) => logMessage("status", text);

  async function handleDoctorCommand() {
    statusMsg("{white-fg}⚙{/white-fg} Running health check...");

    await withCapturedConsole(
      {
        log: (...args) => logMessage("system", args.join(" ")),
        error: (...args) => logMessage("error", args.join(" ")),
      },
      async () => {
        try {
          const doctor = createDoctor(projectRoot);
          const result = await Promise.resolve(doctor.run());

          if (result) {
            logMessage("system", "{white-fg}✓{/white-fg} System healthy");
          } else {
            logMessage("error", "{white-fg}✗{/white-fg} Health check failed");
          }
          renderScreen();
        } catch (err) {
          logMessage("error", `{white-fg}✗{/white-fg} Doctor check failed: ${escapeBlessed(err.message)}`);
          renderScreen();
        }
      }
    );
  }

  async function handleStatusCommand() {
    const activeAgents = getActiveAgents();
    const activeAgentMetaMap = getActiveAgentMetaMap();

    if (activeAgents.length === 0) {
      logMessage("system", "{cyan-fg}Status:{/cyan-fg} No active agents");
    } else {
      logMessage("system", `{cyan-fg}Status:{/cyan-fg} ${activeAgents.length} active agent(s)`);
      for (const id of activeAgents) {
        const label = getAgentLabel(id);
        const meta = activeAgentMetaMap.get(id);
        const mode = meta && meta.launch_mode ? meta.launch_mode : "unknown";
        logMessage("system", `  • {cyan-fg}${label}{/cyan-fg} {white-fg}[${mode}]{/white-fg}`);
      }
    }

    if (isDaemonRunning(projectRoot)) {
      logMessage("system", "{white-fg}✓{/white-fg} Daemon is running");
    } else {
      logMessage("system", "{white-fg}✗{/white-fg} Daemon is not running");
    }

    const authStatus = await inspectDirectAuth({
      projectRoot: getActiveProjectRoot(),
      autoRefresh: false,
    });
    for (const line of formatDirectAuth(authStatus, { compact: true })) {
      logMessage("system", escapeBlessed(line));
    }
  }

  async function handleDaemonCommand(args = []) {
    const subcommand = args[0];
    const targetRoot = getActiveProjectRoot();

    if (subcommand === "start") {
      if (isDaemonRunning(targetRoot)) {
        statusMsg("{gray-fg}⚠{/gray-fg} Daemon already running");
      } else {
        statusMsg("{gray-fg}⚙{/gray-fg} Starting daemon...");
        startDaemon(targetRoot);
        await sleep(1000);
        if (isDaemonRunning(targetRoot)) {
          statusMsg("{gray-fg}✓{/gray-fg} Daemon started");
        } else {
          statusMsg("{gray-fg}✗{/gray-fg} Failed to start daemon");
        }
      }
      return;
    }

    if (subcommand === "stop") {
      statusMsg("{gray-fg}⚙{/gray-fg} Stopping daemon...");
      stopDaemon(targetRoot, { source: "chat-command:/daemon stop" });
      await sleep(1000);
      if (!isDaemonRunning(targetRoot)) {
        statusMsg("{gray-fg}✓{/gray-fg} Daemon stopped");
      } else {
        statusMsg("{gray-fg}✗{/gray-fg} Failed to stop daemon");
      }
      return;
    }

    if (subcommand === "restart") {
      if (hasRestartDaemon) {
        statusMsg("{gray-fg}⚙{/gray-fg} Restarting daemon...");
        await restartDaemon(targetRoot);
        await sleep(500);
        if (isDaemonRunning(targetRoot)) {
          statusMsg("{gray-fg}✓{/gray-fg} Daemon restarted");
        } else {
          statusMsg("{gray-fg}✗{/gray-fg} Failed to restart daemon");
        }
        return;
      }

      statusMsg("{gray-fg}⚙{/gray-fg} Restarting daemon...");
      const result = await restartDaemonLifecycle({
        projectRoot: targetRoot,
        isRunning: isDaemonRunning,
        stopDaemon,
        startDaemon,
        stopOptions: { source: "chat-command:/daemon restart" },
        sleep,
      });
      if (result.error === "failed_to_stop") {
        statusMsg("{gray-fg}✗{/gray-fg} Failed to stop daemon");
        return;
      }
      if (result.ok) {
        statusMsg("{gray-fg}✓{/gray-fg} Daemon restarted");
      } else {
        statusMsg("{gray-fg}✗{/gray-fg} Failed to restart daemon");
      }
      return;
    }

    if (subcommand === "status") {
      if (isDaemonRunning(targetRoot)) {
        statusMsg("{gray-fg}✓{/gray-fg} Daemon is running");
      } else {
        statusMsg("{gray-fg}✗{/gray-fg} Daemon is not running");
      }
      return;
    }

    logMessage("error", "{white-fg}✗{/white-fg} Unknown daemon command. Use: start, stop, restart, status");
  }

  async function handleInitCommand(args = []) {
    statusMsg("{white-fg}⚙{/white-fg} Initializing ufoo workspace...");

    await withCapturedConsole(
      {
        log: (...logArgs) => {
          const msg = logArgs.join(" ");
          logMessage("system", msg);
        },
        error: (...errorArgs) => {
          logMessage("error", errorArgs.join(" "));
        },
      },
      async () => {
        try {
          const repoRoot = path.join(__dirname, "..", "..");
          const init = createInit(repoRoot);
          const targets = args.length > 0 ? args.join(",") : "context,bus";
          await init.init({ targets, project: projectRoot });

          logMessage("system", "{white-fg}✓{/white-fg} Initialization complete");
          renderScreen();
        } catch (err) {
          logMessage("error", `{white-fg}✗{/white-fg} Init failed: ${escapeBlessed(err.message)}`);
          if (err.stack) {
            logMessage("error", escapeBlessed(err.stack));
          }
          renderScreen();
        }
      }
    );
  }

  function logMcpHelp() {
    logMessage("system", "{cyan-fg}External MCP servers (for ufoo & ucode):{/cyan-fg}");
    logMessage("system", "  • List configured servers: /mcp list  (or ufoo mcp list)");
    logMessage("system", "  • Test a server: /mcp test <name>  (or ufoo mcp test <name>)");
    logMessage("system", "  • Manage via CLI: ufoo mcp add|enable|disable|remove <name> [--global|--project]");
    logMessage("system", "  • Desktop UI: Settings → Plugins → MCP");
    logMessage("system", "{cyan-fg}ufoo MCP bridge (for external agents):{/cyan-fg} singleton listener in the global controller daemon");
    logMessage("system", "  • Configure Codex direct HTTP: ufoo mcp configure codex");
    logMessage("system", "  • Compatibility proxy command: ufoo mcp");
    logMessage("system", "  • Listener control: ufoo mcp status | ufoo mcp restart");
    logMessage("system", "  • Chat diagnostics: /mcp list, /mcp test <name>, /mcp status, /mcp tools, /mcp help");
  }

  async function readMcpStatus() {
    const server = createMcpServer({
      autoStart: false,
      validateProjectRoot: true,
    });
    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: "chat-mcp-status",
      method: "tools/call",
      params: {
        name: "ufoo_mcp_status",
        arguments: {},
      },
    });
    if (response && response.error) {
      const message = response.error.message || "MCP status request failed";
      throw new Error(message);
    }
    return response && response.result ? response.result.structuredContent : null;
  }

  function activeMcpRoot() {
    const root = getActiveProjectRoot() || projectRoot;
    return globalMode && (root === projectRoot || isGlobalControllerProjectRoot(root)) ? "" : root;
  }

  async function handleMcpCommand(args = []) {
    const subcommand = String(args[0] || "status").trim().toLowerCase();

    if (subcommand === "help") {
      logMcpHelp();
      renderScreen();
      return;
    }

    if (subcommand === "list" || subcommand === "ls") {
      try {
        const { resolveEffectiveMcpServers } = require("../../runtime/mcp");
        const { formatExternalMcpListText } = require("../cli/mcpExternalCommands");
        const filterScope = args.includes("--global") || args.includes("-g")
          ? "global"
          : (args.includes("--project") ? "project" : "");
        const resolved = resolveEffectiveMcpServers(activeMcpRoot());
        const text = formatExternalMcpListText(resolved, filterScope);
        for (const line of text.split("\n")) {
          logMessage("system", escapeBlessed(line));
        }
      } catch (err) {
        logMessage("error", `{white-fg}✗{/white-fg} MCP list failed: ${escapeBlessed(err.message)}`);
      }
      renderScreen();
      return;
    }

    if (subcommand === "test") {
      const targetName = String(args[1] || "").trim();
      if (!targetName) {
        logMessage("error", "{white-fg}✗{/white-fg} Usage: /mcp test <server-name>");
        renderScreen();
        return;
      }
      try {
        const { probeExternalMcpServer } = require("../../runtime/mcp");
        const res = await probeExternalMcpServer(activeMcpRoot(), targetName);
        if (res.ok) {
          logMessage("system", `{green-fg}✓{/green-fg} Connected to ${escapeBlessed(res.serverId)} (${escapeBlessed(res.scope)}, ${escapeBlessed(res.transport)}) in ${res.latencyMs}ms — ${res.tools.length} tool(s)`);
          for (const tool of res.tools.slice(0, 15)) {
            const desc = tool.description ? ` - ${tool.description.slice(0, 90)}` : "";
            logMessage("system", `  • {cyan-fg}${escapeBlessed(tool.name)}{/cyan-fg}${escapeBlessed(desc)}`);
          }
          if (res.tools.length > 15) {
            logMessage("system", `  … +${res.tools.length - 15} more`);
          }
        } else {
          logMessage("error", `{white-fg}✗{/white-fg} MCP test failed for ${escapeBlessed(targetName)}: ${escapeBlessed(res.error || "unknown error")}`);
        }
      } catch (err) {
        logMessage("error", `{white-fg}✗{/white-fg} MCP test failed: ${escapeBlessed(err.message)}`);
      }
      renderScreen();
      return;
    }

    if (subcommand === "tools") {
      try {
        const tools = buildMcpToolList();
        logMessage("system", `{cyan-fg}MCP tools:{/cyan-fg} ${tools.length} exposed tool(s)`);
        for (const tool of tools) {
          const name = escapeBlessed(tool.name || "");
          const desc = escapeBlessed(tool.description || "");
          logMessage("system", `  • {cyan-fg}${name}{/cyan-fg}${desc ? ` - ${desc}` : ""}`);
        }
      } catch (err) {
        logMessage("error", `{white-fg}✗{/white-fg} MCP tools failed: ${escapeBlessed(err.message)}`);
      }
      renderScreen();
      return;
    }

    if (subcommand === "status") {
      try {
        const status = await readMcpStatus();
        if (!status) {
          throw new Error("empty MCP status response");
        }
        const projects = Array.isArray(status.projects) ? status.projects : [];
        logMessage("system", "{cyan-fg}MCP server:{/cyan-fg} global Streamable HTTP listener");
        logMessage("system", `  • listener: ${status.http?.running ? "{green-fg}running{/green-fg}" : "{yellow-fg}not running{/yellow-fg}"}`);
        if (status.http?.endpoint) {
          logMessage("system", `  • endpoint: ${escapeBlessed(status.http.endpoint)}`);
        }
        logMessage("system", "  • stdio fallback: {cyan-fg}ufoo mcp{/cyan-fg}");
        logMessage("system", `  • global controller: ${escapeBlessed(status.global_controller_root || "")}`);
        logMessage("system", `  • daemon: ${status.global_controller_running ? "{green-fg}running{/green-fg}" : "{yellow-fg}not running{/yellow-fg}"}`);
        logMessage("system", "  • client auto-start: enabled by default");
        logMessage("system", `  • status probe auto-start: ${status.auto_start ? "enabled" : "disabled"}`);
        logMessage("system", `  • registered projects: ${projects.length}`);
        for (const project of projects.slice(0, 5)) {
          const label = project.project_name || project.name || project.project_root || "";
          const root = project.project_root || "";
          logMessage("system", `    - ${escapeBlessed(label)}${root && root !== label ? ` (${escapeBlessed(root)})` : ""}`);
        }
        if (projects.length > 5) {
          logMessage("system", `    - ... ${projects.length - 5} more`);
        }
      } catch (err) {
        logMessage("error", `{white-fg}✗{/white-fg} MCP status failed: ${escapeBlessed(err.message)}`);
      }
      renderScreen();
      return;
    }

    logMessage("error", "{white-fg}✗{/white-fg} Unknown MCP command. Use: list, test, status, tools, help");
    renderScreen();
  }

  async function handleBusCommand(args = []) {
    const subcommand = args[0];

    try {
      if (subcommand === "send") {
        let injectionMode = "immediate";
        let index = 1;
        while (index < args.length) {
          const arg = args[index];
          if (arg === "--queued") {
            injectionMode = "queued";
            index += 1;
            continue;
          }
          if (arg === "--immediate") {
            injectionMode = "immediate";
            index += 1;
            continue;
          }
          break;
        }
        const positionals = args.slice(index);
        if (positionals.length < 2) {
          logMessage("error", "{white-fg}✗{/white-fg} Usage: /bus send [--queued|--immediate] <target> <message>");
          return;
        }
        const target = positionals[0];
        const message = positionals.slice(1).join(" ");
        send({
          type: IPC_REQUEST_TYPES.BUS_SEND,
          target,
          message,
          injection_mode: injectionMode,
          source: "chat-command",
        });
        logMessage("system", `{white-fg}✓{/white-fg} Message sent to ${target}`);
        return;
      }

      const bus = createBus(projectRoot);

      if (subcommand === "rename") {
        if (args.length < 3) {
          logMessage("error", "{white-fg}✗{/white-fg} Usage: /bus rename <agent> <nickname>");
          return;
        }
        const agentId = args[1];
        const nickname = args[2];
        await bus.rename(agentId, nickname);
        logMessage("system", `{white-fg}✓{/white-fg} Renamed ${agentId} to ${nickname}`);
        requestStatus();
        return;
      }

      if (subcommand === "list") {
        bus.ensureBus();
        bus.loadBusData();
        const subscribers = Object.entries((bus.busData && bus.busData.agents) || {});
        if (subscribers.length === 0) {
          logMessage("system", "{white-fg}No active agents{/white-fg}");
        } else {
          logMessage("system", "{cyan-fg}Active agents:{/cyan-fg}");
          for (const [id, meta] of subscribers) {
            const displayNickname = meta ? resolveDisplayNickname(meta) : "";
            const nickname = displayNickname ? ` (${displayNickname})` : "";
            const status = meta && meta.status ? meta.status : "unknown";
            logMessage("system", `  • ${id}${nickname} {white-fg}[${status}]{/white-fg}`);
          }
        }
        return;
      }

      if (subcommand === "status") {
        bus.ensureBus();
        bus.loadBusData();
        const count = Object.keys((bus.busData && bus.busData.agents) || {}).length;
        logMessage("system", `{cyan-fg}Bus status:{/cyan-fg} ${count} agent(s) registered`);
        return;
      }

      if (subcommand === "activate") {
        if (args.length < 2) {
          logMessage("error", "{white-fg}✗{/white-fg} Usage: /bus activate <agent>");
          return;
        }
        const target = args[1];
        await activateAgent(target);
        logMessage("system", `{white-fg}✓{/white-fg} Activated ${target}`);
        return;
      }

      logMessage("error", "{white-fg}✗{/white-fg} Unknown bus command. Use: send, rename, list, status, activate");
    } catch (err) {
      logMessage("error", `{white-fg}✗{/white-fg} Bus command failed: ${escapeBlessed(err.message)}`);
    }
  }

  async function handleCtxCommand(args = []) {
    statusMsg("{white-fg}⚙{/white-fg} Running context check...");

    await withCapturedConsole(
      {
        log: (...logArgs) => logMessage("system", logArgs.join(" ")),
        error: (...errorArgs) => logMessage("error", errorArgs.join(" ")),
      },
      async () => {
        try {
          const ctx = createContext(projectRoot);

          if (args.length === 0 || args[0] === "doctor") {
            await ctx.doctor();
          } else if (args[0] === "decisions") {
            await ctx.listDecisions();
          } else {
            await ctx.status();
          }

          renderScreen();
        } catch (err) {
          logMessage("error", `{white-fg}✗{/white-fg} Context check failed: ${escapeBlessed(err.message)}`);
          renderScreen();
        }
      }
    );
  }

  async function handleSkillsCommand(args = []) {
    const subcommand = args[0];

    if (["market", "preview", "add"].includes(subcommand)) {
      try {
        const { runMarketCommand } = require("../../code/skills/market");
        logMessage("system", await runMarketCommand(getActiveProjectRoot(), subcommand, args.slice(1).join(" ")));
      } catch (error) {
        logMessage("error", error.message);
      }
      renderScreen();
      return;
    }

    await withCapturedConsole(
      {
        log: (...logArgs) => logMessage("system", logArgs.join(" ")),
      },
      async () => {
        try {
          const skills = createSkills(projectRoot);

          if (!subcommand || subcommand === "refresh") {
            const { readSkillCatalog } = require("../../code/skills/catalog");
            const { formatSkillsList } = require("../../code/skills");
            const catalog = readSkillCatalog(getActiveProjectRoot(), { fresh: true });
            logMessage("system", formatSkillsList(catalog));
          } else if (subcommand === "list") {
            const skillList = skills.list();
            if (skillList.length === 0) {
              logMessage("system", "{white-fg}No built-in ufoo skills found{/white-fg}");
            } else {
              logMessage("system", `{cyan-fg}Available built-in ufoo skills:{/cyan-fg} ${skillList.length}`);
              for (const skill of skillList) {
                logMessage("system", `  • ${skill}`);
              }
            }
          } else if (subcommand === "install") {
            const target = args[1] || "all";
            statusMsg(`{white-fg}⚙{/white-fg} Installing skills: ${target}...`);
            await skills.install(target);
            statusMsg("{white-fg}✓{/white-fg} Skills installed");
          } else {
            logMessage("error", "{white-fg}✗{/white-fg} Unknown skills command. Use: list, refresh, market, preview, add, install");
          }

          renderScreen();
        } catch (err) {
          logMessage("error", `{white-fg}✗{/white-fg} Skills command failed: ${escapeBlessed(err.message)}`);
          renderScreen();
        }
      }
    );
  }

  async function handleLaunchCommand(args = []) {
    const firstArg = String(args[0] || "").trim();
    const firstIsOption = firstArg.includes("=");
    const rawAgent = (!firstArg || firstIsOption)
      ? resolveDefaultWorkerAgent(loadConfig(getActiveProjectRoot()) || {})
      : firstArg;
    const normalizedAgent = normalizeInternalAgentType(rawAgent);
    if (!normalizedAgent) {
      logMessage("error", "Unknown internal agent type. Use: claude, codex, ucode, agy, or acp:<id>");
      return;
    }

    const parsedOptions = {};
    const optionStart = (!firstArg || firstIsOption) ? 0 : 1;
    for (let i = optionStart; i < args.length; i += 1) {
      const arg = args[i];
      if (arg.includes("=")) {
        const [key, value] = arg.split("=", 2);
        parsedOptions[key] = value;
      }
    }

    const nickname = parsedOptions.nickname || "";
    const promptProfile = parsedOptions.profile || parsedOptions.prompt_profile || "";
    const count = parseInt(parsedOptions.count || "1", 10);
    if (nickname && count > 1) {
      logMessage("error", "{white-fg}✗{/white-fg} nickname requires count=1");
      return;
    }
    if (promptProfile && count > 1) {
      logMessage("error", "{white-fg}✗{/white-fg} profile requires count=1");
      return;
    }

    try {
      const request = {
        type: IPC_REQUEST_TYPES.LAUNCH_AGENT,
        agent: normalizedAgent,
        count: Number.isFinite(count) ? count : 1,
        nickname,
        prompt_profile: promptProfile,
        internal_only: true,
      };
      send(request);
      schedule(requestStatus, 1000);
    } catch (err) {
      logMessage("error", `{white-fg}✗{/white-fg} Launch failed: ${escapeBlessed(err.message)}`);
    }
  }

  async function handleRoleCommand(args = []) {
    const action = String(args[0] || "").trim().toLowerCase();
    if (action === "list" || action === "ls") {
      try {
        const registry = loadPromptProfileRegistry(projectRoot);
        const profiles = registry.profiles || [];
        if (profiles.length === 0) {
          logMessage("system", "{white-fg}⚙{/white-fg} No prompt profiles found.");
          return;
        }
        logMessage("system", `{white-fg}⚙{/white-fg} Available prompt profiles (${profiles.length}):`);
        for (const p of profiles) {
          const aliases = p.aliases && p.aliases.length > 0 ? ` {gray-fg}(${p.aliases.join(", ")}){/gray-fg}` : "";
          const source = p.source ? ` {cyan-fg}[${p.source}]{/cyan-fg}` : "";
          const summary = p.summary ? `  ${p.summary}` : "";
          logMessage("system", `  {bold}${escapeBlessed(p.id)}{/bold}${aliases}${source}`);
          if (summary) {
            logMessage("system", `    ${escapeBlessed(summary)}`);
          }
        }
      } catch (err) {
        logMessage("error", `{white-fg}✗{/white-fg} Failed to list profiles: ${escapeBlessed(err.message)}`);
      }
      return;
    }

    const target = action === "assign"
      ? String(args[1] || "").trim()
      : String(args[0] || "").trim();
    const profile = action === "assign"
      ? String(args[2] || "").trim()
      : String(args[1] || "").trim();
    if (!target || !profile) {
      logMessage("error", "{white-fg}✗{/white-fg} Usage: /role assign <agent-id|nickname> <prompt-profile>");
      logMessage("error", "       /role <agent-id|nickname> <prompt-profile>");
      logMessage("error", "       /role list");
      return;
    }

    try {
      send({
        type: IPC_REQUEST_TYPES.ASSIGN_ROLE,
        target,
        prompt_profile: profile,
      });
      schedule(requestStatus, 1000);
    } catch (err) {
      logMessage("error", `{white-fg}✗{/white-fg} Role assignment failed: ${escapeBlessed(err.message)}`);
    }
  }

  async function handleSoloCommand(args = []) {
    const subcommand = String(args[0] || "").trim().toLowerCase();
    if (!subcommand) {
      logMessage("error", "{white-fg}✗{/white-fg} Usage: /solo <run|list> ...");
      return;
    }

    if (subcommand === "list" || subcommand === "ls") {
      try {
        const registry = loadPromptProfileRegistry(projectRoot);
        const profiles = registry.profiles || [];
        if (profiles.length === 0) {
          logMessage("system", "{white-fg}⚙{/white-fg} No solo roles found.");
          return;
        }
        logMessage("system", `{white-fg}⚙{/white-fg} Available solo roles (${profiles.length}):`);
        for (const p of profiles) {
          const aliases = p.aliases && p.aliases.length > 0 ? ` {gray-fg}(${p.aliases.join(", ")}){/gray-fg}` : "";
          const source = p.source ? ` {cyan-fg}[${p.source}]{/cyan-fg}` : "";
          const summary = p.summary ? `  ${p.summary}` : "";
          logMessage("system", `  {bold}${escapeBlessed(p.id)}{/bold}${aliases}${source}`);
          if (summary) {
            logMessage("system", `    ${escapeBlessed(summary)}`);
          }
        }
      } catch (err) {
        logMessage("error", `{white-fg}✗{/white-fg} Failed to list solo roles: ${escapeBlessed(err.message)}`);
      }
      return;
    }

    if (subcommand !== "run") {
      logMessage("error", `{white-fg}✗{/white-fg} Unknown solo action: ${escapeBlessed(subcommand)}`);
      return;
    }

    const profile = String(args[1] || "").trim();
    if (!profile) {
      logMessage("error", "{white-fg}✗{/white-fg} Usage: /solo run <prompt-profile> [agent=codex|claude|ucode|agy] [nickname=<name>]");
      return;
    }

    const parsedOptions = {};
    for (let i = 2; i < args.length; i += 1) {
      const arg = args[i];
      if (arg.includes("=")) {
        const [key, value] = arg.split("=", 2);
        parsedOptions[key] = value;
      }
    }

    const config = loadConfig(projectRoot);
    const requested = parsedOptions.agent || parsedOptions.type || "";
    const agent = normalizeInternalAgentType(resolveSoloAgentType(config, requested));
    if (!agent) {
      logMessage("error", "Unknown internal agent type. Use: claude, codex, ucode, or agy");
      return;
    }
    const nickname = String(parsedOptions.nickname || "").trim();

    try {
      send({
        type: IPC_REQUEST_TYPES.LAUNCH_AGENT,
        agent,
        count: 1,
        nickname,
        prompt_profile: profile,
        internal_only: true,
      });
      schedule(requestStatus, 1000);
    } catch (err) {
      logMessage("error", `{white-fg}✗{/white-fg} Solo launch failed: ${escapeBlessed(err.message)}`);
    }
  }

  async function handleResumeCommand(args = []) {
    if (args.length === 0) {
      if (typeof openResumeMenu === "function") await openResumeMenu();
      else logMessage("system", "Choose an agent or group from the /resume menu.");
      return;
    }
    if (args.length !== 1 || ["list", "ls"].includes(args[0])) {
      logMessage("error", "Use /resume to select an agent or group; /resume list has been removed.");
      return;
    }
    const target = args[0] || "";
    const label = target ? ` (${target})` : "";
    statusMsg(`{white-fg}⚙{/white-fg} Resuming agents${label}...`);
    send({ type: IPC_REQUEST_TYPES.RESUME_AGENTS, target, internal_only: true });
    schedule(requestStatus, 1000);
  }

  async function handleProjectCommand(args = []) {
    const subcommand = String(args[0] || "list").trim().toLowerCase();

    if (subcommand === "list") {
      const rowsRaw = await Promise.resolve(listProjects());
      const rows = (Array.isArray(rowsRaw) ? rowsRaw : []).filter((row) => {
        if (!globalMode) return true;
        const root = row && row.project_root ? String(row.project_root) : "";
        return !isGlobalControllerProjectRoot(root);
      });
      const current = await Promise.resolve(getCurrentProject());
      const currentRoot = current && current.project_root ? String(current.project_root) : "";
      if (rows.length === 0) {
        logMessage("system", "{white-fg}No projects found{/white-fg}");
        return;
      }
      logMessage("system", `{cyan-fg}Projects:{/cyan-fg} ${rows.length}`);
      rows.forEach((item, idx) => {
        const row = item || {};
        const root = String(row.project_root || "");
        const name = String(row.project_name || root || "-");
        const status = String(row.status || "unknown");
        const marker = root && root === currentRoot ? "*" : " ";
        logMessage(
          "system",
          `${marker}${idx + 1}. {cyan-fg}${escapeBlessed(name)}{/cyan-fg} [{white-fg}${escapeBlessed(status)}{/white-fg}] ${escapeBlessed(root)}`
        );
      });
      return;
    }

    if (subcommand === "current") {
      const current = await Promise.resolve(getCurrentProject());
      if (!current || !current.project_root) {
        logMessage("error", "{white-fg}✗{/white-fg} Current project unavailable");
        return;
      }
      if (globalMode && isGlobalControllerProjectRoot(current.project_root)) {
        logMessage(
          "system",
          `{cyan-fg}Current:{/cyan-fg} global controller (${escapeBlessed(resolveGlobalControllerUfooDir())})`
        );
        return;
      }
      logMessage("system", `{cyan-fg}Current:{/cyan-fg} ${escapeBlessed(current.project_root)}`);
      return;
    }

    if (subcommand === "switch") {
      const target = args.slice(1).join(" ").trim();
      if (!target) {
        logMessage("error", "{white-fg}✗{/white-fg} Usage: /project switch <index|path>");
        return;
      }
      statusMsg(`{white-fg}⚙{/white-fg} Switching project: ${escapeBlessed(target)}`);
      const result = await Promise.resolve(switchProject({ target }));
      if (!result || result.ok !== true) {
        const reason = result && result.error ? String(result.error) : "switch failed";
        logMessage("error", `{white-fg}✗{/white-fg} Switch failed: ${escapeBlessed(reason)}`);
        return;
      }
      const nextRoot = result.project_root || result.projectRoot || "";
      statusMsg(`{white-fg}✓{/white-fg} Switched project: ${escapeBlessed(nextRoot)}`);
      return;
    }

    logMessage("error", "{white-fg}✗{/white-fg} Unknown project command. Use: list, current, switch");
  }

  async function handleOpenCommand(args = []) {
    if (!globalMode) {
      logMessage("error", "{white-fg}✗{/white-fg} /open is only available in global mode");
      return;
    }
    const target = args.join(" ").trim();
    if (!target) {
      logMessage("error", "{white-fg}✗{/white-fg} Usage: /open <path>");
      return;
    }
    statusMsg(`{white-fg}⚙{/white-fg} Opening project: ${escapeBlessed(target)}`);
    const result = await Promise.resolve(switchProject({ target }));
    if (!result || result.ok !== true) {
      const reason = result && result.error ? String(result.error) : "open failed";
      logMessage("error", `{white-fg}✗{/white-fg} Open failed: ${escapeBlessed(reason)}`);
      return;
    }
    const nextRoot = result.project_root || result.projectRoot || "";
    statusMsg(`{white-fg}✓{/white-fg} Opened project: ${escapeBlessed(nextRoot)}`);
  }

  function parseKeyValueArgs(args = []) {
    const parsed = {};
    for (const raw of args) {
      if (!raw || !String(raw).includes("=")) continue;
      const [keyRaw, ...valueParts] = String(raw).split("=");
      const key = String(keyRaw || "").trim().toLowerCase();
      const value = valueParts.join("=").trim();
      if (!key) continue;
      parsed[key] = value;
    }
    return parsed;
  }

  function parseCronTargets(raw = "") {
    return String(raw || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  function parseCronAtMs(raw = "") {
    const text = String(raw || "").trim();
    if (!text) return 0;

    if (/^\d+$/.test(text)) {
      const value = Number.parseInt(text, 10);
      if (!Number.isFinite(value) || value <= 0) return 0;
      return text.length <= 10 ? value * 1000 : value;
    }

    const normalized = text.replace(/\//g, "-");
    const directMatch = normalized.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/);
    if (directMatch) {
      const seconds = directMatch[3] || "00";
      const parsed = Date.parse(`${directMatch[1]}T${directMatch[2]}:${seconds}`);
      return Number.isFinite(parsed) ? parsed : 0;
    }

    const parsed = Date.parse(normalized);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function formatCronAt(ms = 0) {
    const ts = Number(ms) || 0;
    if (ts <= 0) return "";
    const d = new Date(ts);
    const pad = (v) => String(v).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  async function notifyChatSettings(patch = {}) {
    if (typeof applyChatSettings !== "function") return;
    try {
      await applyChatSettings(patch);
    } catch {
      // Host refresh is best-effort; config is already persisted.
    }
  }

  async function handleProviderCommand(args = []) {
    const action = String(args[0] || "").trim().toLowerCase();
    if (action === "custom" && options.openAgentSettings) return options.openAgentSettings("custom");
    const config = loadConfig(projectRoot) || {};
    const current = normalizeSettingsProvider(config.agentProvider);
    const labels = AGENT_PROVIDER_OPTIONS.map((opt) => opt.label).join(", ");

    if (!action || action === "show" || action === "status") {
      logMessage("system", "{cyan-fg}ufoo-agent provider:{/cyan-fg}");
      logMessage("system", `  • current: ${agentProviderKey(current)}`);
      logMessage("system", `  • options: ${labels}`);
      logMessage("system", "  • use: /provider <codex|claude|agy|kimi|grok>");
      return;
    }

    const next = normalizeSettingsProvider(action, "");
    const known = AGENT_PROVIDER_OPTIONS.some((opt) => opt.label === action || opt.value === next);
    if (!next || !known) {
      logMessage(
        "error",
        `{white-fg}✗{/white-fg} Unknown provider: ${action}. Use: ${AGENT_PROVIDER_OPTIONS.map((opt) => opt.label).join("|")}`
      );
      return;
    }

    if (next === current) {
      logMessage("system", `{cyan-fg}ufoo-agent:{/cyan-fg} already ${agentProviderKey(next)}`);
      return;
    }

    if (options.applyAgentSettings) {
      const result = await options.applyAgentSettings({ agentProvider: next });
      if (!result.ok) logMessage("error", result.error);
      return;
    }
    saveConfig(projectRoot, { agentProvider: next });
    logMessage("system", `{white-fg}✓{/white-fg} ufoo-agent: ${agentProviderKey(next)}`);
    await notifyChatSettings({ agentProvider: next });
    await restartDaemon(projectRoot);
  }

  async function handleCronCommand(args = []) {
    const action = String(args[0] || "").trim().toLowerCase();
    if (action === "list" || action === "ls") {
      if (typeof requestCron === "function") {
        requestCron({ operation: "list" });
        schedule(requestStatus, 200);
        return;
      }
      const tasks = Array.isArray(listCronTasks()) ? listCronTasks() : [];
      if (tasks.length === 0) {
        logMessage("system", "{cyan-fg}Cron:{/cyan-fg} none");
        return;
      }
      logMessage("system", `{cyan-fg}Cron:{/cyan-fg} ${tasks.length} task(s)`);
      for (const task of tasks) {
        logMessage("system", `  • ${task.summary || task.id}`);
      }
      return;
    }

    if (action === "pause" || action === "resume" || action === "pause-all" || action === "resume-all" || action === "pause_all" || action === "resume_all") {
      const normalizedOp = action.replace("-", "_");
      const target = String(args[1] || "").trim();
      if (typeof requestCron === "function") {
        requestCron({
          operation: normalizedOp,
          ...(target ? { id: target } : {}),
        });
        schedule(requestStatus, 200);
        return;
      }
      logMessage("error", "{white-fg}✗{/white-fg} Daemon cron control is unavailable");
      return;
    }

    if (action === "stop" || action === "rm" || action === "remove") {
      const target = String(args[1] || "").trim();
      if (!target) {
        logMessage("error", "{white-fg}✗{/white-fg} Usage: /cron stop <id|all>");
        return;
      }
      if (typeof requestCron === "function") {
        requestCron({ operation: "stop", id: target });
        schedule(requestStatus, 200);
        return;
      }
      if (target === "all") {
        const tasks = Array.isArray(listCronTasks()) ? listCronTasks() : [];
        let stopped = 0;
        for (const task of tasks) {
          if (task && task.id && stopCronTask(task.id)) stopped += 1;
        }
        logMessage("system", `{white-fg}✓{/white-fg} Stopped ${stopped} cron task(s)`);
        return;
      }
      if (!stopCronTask(target)) {
        logMessage("error", `{white-fg}✗{/white-fg} Cron task not found: ${target}`);
        return;
      }
      logMessage("system", `{white-fg}✓{/white-fg} Stopped cron task ${target}`);
      return;
    }

    const startArgs = action === "start" ? args.slice(1) : args;
    const kv = parseKeyValueArgs(startArgs);
    const nonKvParts = startArgs.filter((item) => !String(item || "").includes("="));

    const intervalRaw = String(
      kv.every || kv.interval || kv.interval_ms || kv.ms || ""
    ).trim();
    const atRaw = String(
      kv.at ||
      kv.once ||
      kv.run_at ||
      kv.runat ||
      kv.datetime ||
      kv.date_time ||
      ((kv.date && kv.time) ? `${kv.date} ${kv.time}` : "") ||
      ""
    ).trim();
    const targetsRaw = String(
      kv.target || kv.targets || kv.agent || kv.agents || ""
    ).trim();
    const title = String(
      kv.title || kv.name || kv.label || ""
    ).trim();
    const prompt = String(
      kv.prompt || kv.message || kv.msg || nonKvParts.join(" ") || ""
    ).trim();

    if ((!intervalRaw && !atRaw) || !targetsRaw || !prompt) {
      logMessage(
        "error",
        "{white-fg}✗{/white-fg} Usage: /cron start every=<10s|5m> or at=\"YYYY-MM-DD HH:mm\" target=<agent1,agent2> [title=\"...\"] prompt=\"...\""
      );
      return;
    }

    if (intervalRaw && atRaw) {
      logMessage("error", "{white-fg}✗{/white-fg} Use either every=... or at=..., not both");
      return;
    }

    const intervalMs = intervalRaw ? parseIntervalMs(intervalRaw) : 0;
    if (intervalRaw && (!Number.isFinite(intervalMs) || intervalMs < 1000)) {
      logMessage("error", "{white-fg}✗{/white-fg} Invalid interval (min 1s)");
      return;
    }

    const atMs = atRaw ? parseCronAtMs(atRaw) : 0;
    if (atRaw && (!Number.isFinite(atMs) || atMs <= 0)) {
      logMessage("error", "{white-fg}✗{/white-fg} Invalid one-time schedule, use at=\"YYYY-MM-DD HH:mm\"");
      return;
    }
    if (atMs > 0 && atMs <= Date.now()) {
      logMessage("error", "{white-fg}✗{/white-fg} One-time schedule must be in the future");
      return;
    }

    const targets = parseCronTargets(targetsRaw);
    if (targets.length === 0) {
      logMessage("error", "{white-fg}✗{/white-fg} At least one target agent is required");
      return;
    }

    if (typeof requestCron === "function") {
      const request = {
        operation: "start",
        targets,
        prompt,
      };
      if (title) request.title = title;
      if (atMs > 0) {
        request.once_at_ms = atMs;
      } else {
        request.interval_ms = intervalMs;
      }
      requestCron(request);
      schedule(requestStatus, 200);
      return;
    }

    if (atMs > 0) {
      logMessage("error", "{white-fg}✗{/white-fg} One-time cron requires daemon-backed scheduler");
      return;
    }

    const taskPayload = {
      intervalMs,
      targets,
      prompt,
    };
    if (title) taskPayload.title = title;
    const task = createCronTask(taskPayload);
    if (!task) {
      logMessage("error", "{white-fg}✗{/white-fg} Failed to create cron task");
      return;
    }

    logMessage(
      "system",
      `{white-fg}✓{/white-fg} Cron started ${task.id}: ${task.label || `${atMs > 0 ? `at ${formatCronAt(atMs)}` : `every ${formatIntervalMs(intervalMs)}`} -> ${targets.join(", ")}`}`
    );
  }

  function parseBooleanOption(value, fallback = false) {
    const text = String(value || "").trim().toLowerCase();
    if (!text) return fallback;
    if (text === "1" || text === "true" || text === "yes" || text === "y" || text === "on") return true;
    if (text === "0" || text === "false" || text === "no" || text === "n" || text === "off") return false;
    return fallback;
  }

  function logGroupCoreOutput(text) {
    const lines = String(text || "").split(/\r?\n/);
    lines.forEach((line) => {
      logMessage("system", escapeBlessed(line));
    });
  }

  async function handleGroupCommand(args = []) {
    const subcommand = String(args[0] || "").trim().toLowerCase();
    if (!subcommand) {
      logMessage(
        "error",
        "{white-fg}✗{/white-fg} Usage: /group <templates|template|run|status|stop|diagram> ..."
      );
      return;
    }

    if (subcommand === "templates") {
      const action = String(args[1] || "list").trim().toLowerCase();
      if (action !== "list" && action !== "ls") {
        logMessage("error", `{white-fg}✗{/white-fg} Unknown group templates action: ${escapeBlessed(action)}`);
        return;
      }
      try {
        await runGroupCore("templates", [action], {
          cwd: projectRoot,
          write: logGroupCoreOutput,
        });
      } catch (err) {
        logMessage("error", `{white-fg}✗{/white-fg} Group templates failed: ${escapeBlessed(err.message)}`);
      }
      return;
    }

    if (subcommand === "template") {
      const action = String(args[1] || "list").trim().toLowerCase();
      if (action === "validate") {
        const target = String(args[2] || "").trim();
        if (!target) {
          logMessage("error", "{white-fg}✗{/white-fg} Usage: /group template validate <alias|path>");
          return;
        }
        send({
          type: IPC_REQUEST_TYPES.GROUP_TEMPLATE_VALIDATE,
          target,
          alias: target,
          path: target,
        });
        return;
      }
      try {
        await runGroupCore("template", [action, ...args.slice(2)], {
          cwd: projectRoot,
          write: logGroupCoreOutput,
        });
      } catch (err) {
        logMessage("error", `{white-fg}✗{/white-fg} Group template failed: ${escapeBlessed(err.message)}`);
      }
      return;
    }

    if (subcommand === "run") {
      const alias = String(args[1] || "").trim();
      if (!alias) {
        logMessage("error", "{white-fg}✗{/white-fg} Usage: /group run <alias> [instance=<name>] [dry_run=true]");
        return;
      }
      const runArgs = args.slice(2);
      const kv = parseKeyValueArgs(runArgs);
      let instance = String(kv.instance || kv.group_id || "").trim();
      const instanceIndex = runArgs.indexOf("--instance");
      if (instanceIndex !== -1) {
        instance = String(runArgs[instanceIndex + 1] || "").trim();
      }
      let dryRun = runArgs.includes("--dry-run");
      if (!dryRun && Object.prototype.hasOwnProperty.call(kv, "dry_run")) {
        dryRun = parseBooleanOption(kv.dry_run, false);
      }
      if (!dryRun && Object.prototype.hasOwnProperty.call(kv, "dryrun")) {
        dryRun = parseBooleanOption(kv.dryrun, false);
      }
      send({
        type: IPC_REQUEST_TYPES.LAUNCH_GROUP,
        alias,
        instance,
        dry_run: dryRun,
        internal_only: true,
      });
      schedule(requestStatus, 1000);
      return;
    }

    if (subcommand === "status") {
      const statusArgs = args.slice(1);
      const kv = parseKeyValueArgs(statusArgs);
      const groupId = String(
        kv.group_id ||
        kv.group ||
        (statusArgs[0] && !String(statusArgs[0]).includes("=") ? statusArgs[0] : "")
      ).trim();
      send({
        type: IPC_REQUEST_TYPES.GROUP_STATUS,
        group_id: groupId,
      });
      return;
    }

    if (subcommand === "stop") {
      const stopArgs = args.slice(1);
      const kv = parseKeyValueArgs(stopArgs);
      const groupId = String(
        kv.group_id ||
        kv.group ||
        (stopArgs[0] && !String(stopArgs[0]).includes("=") ? stopArgs[0] : "")
      ).trim();
      if (!groupId) {
        logMessage("error", "{white-fg}✗{/white-fg} Usage: /group stop <groupId>");
        return;
      }
      send({
        type: IPC_REQUEST_TYPES.STOP_GROUP,
        group_id: groupId,
      });
      schedule(requestStatus, 1000);
      return;
    }

    if (subcommand === "diagram") {
      const diagramArgs = args.slice(1);
      const kv = parseKeyValueArgs(diagramArgs);
      const target = String(
        kv.group_id ||
        kv.group ||
        kv.alias ||
        (diagramArgs[0] && !String(diagramArgs[0]).includes("=") ? diagramArgs[0] : "current")
      ).trim();
      if (!target) {
        logMessage("error", "{white-fg}✗{/white-fg} Usage: /group diagram [current|alias|groupId] [format=ascii|mermaid]");
        return;
      }
      const format = diagramArgs.includes("--mermaid")
        ? "mermaid"
        : (diagramArgs.includes("--ascii")
          ? "ascii"
          : String(kv.format || "ascii").trim().toLowerCase());
      send({
        type: IPC_REQUEST_TYPES.GROUP_DIAGRAM,
        alias: target,
        group_id: target,
        format: format === "mermaid" ? "mermaid" : "ascii",
      });
      return;
    }

    logMessage(
      "error",
      "{white-fg}✗{/white-fg} Unknown group command. Use: templates, template, run, status, stop, diagram"
    );
  }

  async function handleSettingsCommand(args = []) {
    const section = String(args[0] || "").trim().toLowerCase();
    if (!section || section === "show" || section === "status") {
      await handleSettingsOverviewCommand();
      return;
    }

    if (section === "agent" || section === "ufoo") {
      const subArgs = args.slice(1);
      await handleAgentSettingsCommand(subArgs);
      return;
    }

    if (section === "worker" || section === "workers") {
      await handleWorkerSettingsCommand(args.slice(1));
      return;
    }

    if (section === "ucode") {
      const subArgs = args.slice(1);
      if (subArgs.length === 0) {
        await handleUcodeConfigCommand(["show"]);
      } else {
        await handleUcodeConfigCommand(subArgs);
      }
      return;
    }

    logMessage("error", "{white-fg}✗{/white-fg} Unknown settings section. Use: show, agent, worker, ucode");
  }

  async function handleWorkerSettingsCommand(args = []) {
    const first = String(args[0] || "").trim().toLowerCase();
    if (!first || first === "show" || first === "status") {
      const current = resolveDefaultWorkerAgent(loadConfig(projectRoot) || {});
      logMessage("system", "{cyan-fg}default worker engine:{/cyan-fg}");
      logMessage("system", `  • default: ${current}`);
      logMessage("system", "  • use: /settings worker <codex|claude|ucode|agy|acp:<id>>");
      return;
    }
    const candidate = first === "set" ? String(args[1] || "").trim() : String(args[0] || "").trim();
    const normalized = normalizeWorkerAgentSpec(candidate);
    if (!normalized) {
      logMessage("error", "{white-fg}✗{/white-fg} Invalid worker engine. Use: codex, claude, ucode, agy, or acp:<id>");
      return;
    }
    if (options.applyAgentSettings) {
      const res = await options.applyAgentSettings({ default_worker_agent: normalized });
      if (!res.ok) logMessage("error", `{white-fg}✗{/white-fg} ${escapeBlessed(res.error || "Failed to update default worker engine")}`);
      else logMessage("system", `{cyan-fg}✓{/cyan-fg} default worker engine set to ${normalized}`);
      return;
    }
    saveGlobalDefaultWorkerAgent(normalized);
    logMessage("system", `{cyan-fg}✓{/cyan-fg} default worker engine set to ${normalized}`);
  }

  async function handleSettingsOverviewCommand() {
    const config = loadConfig(projectRoot) || {};
    const agentProvider = normalizeSettingsProvider(config.agentProvider);
    const agentKey = agentProviderKey(agentProvider);
    const agentModel = String(config.agentModel || "").trim();
    const defaultWorker = resolveDefaultWorkerAgent(config);
    const ucodeConfig = loadUcodeConfig() || {};
    const ucodeProvider = String(ucodeConfig.ucodeProvider || "").trim();
    const ucodeModel = String(ucodeConfig.ucodeModel || "").trim();

    logMessage("system", "{cyan-fg}settings:{/cyan-fg}");
    logMessage("system", `  • agent: ${agentKey} · model ${agentModel || `(unset, recommended ${defaultAgentModelForProvider(agentProvider)})`}`);
    logMessage("system", `  • worker: default engine ${defaultWorker}`);
    logMessage("system", `  • ucode: provider ${ucodeProvider || "(unset)"} · model ${ucodeModel || "(unset)"}`);
    logMessage("system", "  • use: /settings agent | /settings worker | /settings ucode");
  }

  async function handleAgentSettingsCommand(args = []) {
    const first = String(args[0] || "").trim().toLowerCase();
    if (first === "custom" && options.openAgentSettings) return options.openAgentSettings("custom");
    if (first === "model") {
      if (args.length === 1 && options.openAgentSettings) return options.openAgentSettings("model");
      if (options.applyAgentModel) {
        const result = await options.applyAgentModel(args[1], args[2]);
        if (!result.ok) logMessage("error", result.error);
        return;
      }
    }
    if (first === "thinking") {
      if (args.length === 1 && options.openAgentSettings) return options.openAgentSettings("thinking");
      if (options.applyAgentSettings) {
        const result = await options.applyAgentSettings({ agent_thinking: args[1] });
        if (!result.ok) logMessage("error", result.error);
        return;
      }
    }
    const hasInlineKv = args.some((item) => String(item || "").includes("="));
    const action = !first ? "show" : (hasInlineKv ? "set" : first);

    if (action === "show" || action === "status") {
      const config = loadConfig(projectRoot) || {};
      const provider = normalizeSettingsProvider(config.agentProvider);
      const key = agentProviderKey(provider);
      const model = String(config.agentModel || "").trim();
      logMessage("system", "{cyan-fg}ufoo-agent config:{/cyan-fg}");
      logMessage("system", `  • provider: ${key}`);
      logMessage("system", `  • model: ${model || `(unset, recommended ${defaultAgentModelForProvider(provider)})`}`);
      logMessage("system", `  • defaults: codex=${SETTINGS_MODEL_DEFAULTS.agent.codex}, claude=${SETTINGS_MODEL_DEFAULTS.agent.claude}`);
      logMessage("system", `  • thinking: ${config.agentThinking || "medium"}`);
      if (provider === "custom") {
        logMessage("system", `  • url: ${config.agentBaseUrl || "(unset)"}`);
        logMessage("system", `  • key: ${config.agentApiKey ? "(configured)" : "(unset)"}`);
      }
      logMessage("system", "  • use: /settings agent custom | model | thinking");
      return;
    }

    if (action === "codex" || action === "claude" || action === "agy" || action === "kimi" || action === "grok") {
      const kv = parseKeyValueArgs(args.slice(1));
      const provider = action === "claude"
        ? "claude-cli"
        : (action === "agy"
          ? "agy-cli"
          : (action === "kimi" ? "kimi-cli" : (action === "grok" ? "grok-cli" : "codex-cli")));
      const model = String(kv.model || defaultAgentModelForProvider(provider)).trim();
      const patch = { agentProvider: provider, agentModel: model,
        ...(action === "codex" ? { agentThinking: DEFAULT_THINKING_LEVEL } : {}) };
      if (options.applyAgentSettings) {
        const result = await options.applyAgentSettings(patch);
        if (!result.ok) logMessage("error", result.error);
        return;
      }
      saveConfig(projectRoot, patch);
      logMessage("system", "{white-fg}✓{/white-fg} ufoo-agent config updated");
      logMessage("system", `  • provider: ${agentProviderKey(provider)}`);
      logMessage("system", `  • model: ${model}`);
      await restartDaemon(projectRoot);
      return;
    }

    if (action === "set") {
      const kvArgs = hasInlineKv ? args : args.slice(1);
      const kv = parseKeyValueArgs(kvArgs);
      const updates = {};
      let nextProvider = "";

      if (Object.prototype.hasOwnProperty.call(kv, "provider")) {
        nextProvider = normalizeSettingsProvider(kv.provider, "");
        if (!nextProvider) {
          logMessage("error", "{white-fg}✗{/white-fg} Usage: /settings agent set provider=<codex|claude|agy|kimi|grok> model=<id>");
          return;
        }
        updates.agentProvider = nextProvider;
      }
      if (Object.prototype.hasOwnProperty.call(kv, "model")) {
        updates.agentModel = String(kv.model || "").trim();
      } else if (nextProvider) {
        updates.agentModel = defaultAgentModelForProvider(nextProvider);
      }

      if (Object.keys(updates).length === 0) {
        logMessage("error", "{white-fg}✗{/white-fg} Usage: /settings agent set provider=<codex|claude|agy|kimi|grok> model=<id>");
        return;
      }

      if (options.applyAgentSettings) {
        const result = await options.applyAgentSettings(updates);
        if (!result.ok) logMessage("error", result.error);
        return;
      }

      saveConfig(projectRoot, updates);
      logMessage("system", "{white-fg}✓{/white-fg} ufoo-agent config updated");
      if (Object.prototype.hasOwnProperty.call(updates, "agentProvider")) {
        logMessage("system", `  • provider: ${agentProviderKey(updates.agentProvider)}`);
      }
      if (Object.prototype.hasOwnProperty.call(updates, "agentModel")) {
        logMessage("system", `  • model: ${updates.agentModel || "(unset)"}`);
      }
      await restartDaemon(projectRoot);
      return;
    }

    if (action === "clear") {
      const fieldsRaw = args.slice(1).map((item) => String(item || "").trim().toLowerCase()).filter(Boolean);
      const fields = fieldsRaw.length === 0 ? ["model"] : fieldsRaw;
      const updates = {};
      const clearAll = fields.includes("all");
      if (clearAll || fields.includes("provider")) updates.agentProvider = "codex-cli";
      if (clearAll || fields.includes("model")) updates.agentModel = "";
      if (Object.keys(updates).length === 0) {
        logMessage("error", "{white-fg}✗{/white-fg} Usage: /settings agent clear [provider|model|all]");
        return;
      }
      if (options.applyAgentSettings) {
        const result = await options.applyAgentSettings(updates);
        if (!result.ok) logMessage("error", result.error);
        return;
      }
      saveConfig(projectRoot, updates);
      logMessage("system", "{white-fg}✓{/white-fg} ufoo-agent config cleared");
      await restartDaemon(projectRoot);
      return;
    }

    logMessage("error", "{white-fg}✗{/white-fg} Unknown settings agent action. Use: show, set, clear, codex, claude, agy, kimi, grok");
  }

  function parseUcodeConfigKv(args = []) {
    return parseKeyValueArgs(args);
  }

  function maskSecret(value = "") {
    const text = String(value || "");
    if (!text) return "(unset)";
    if (text.length <= 8) return "***";
    return `${text.slice(0, 4)}...${text.slice(-4)}`;
  }

  function inferUcodeTransport(provider = "", url = "") {
    return resolveTransport({
      provider: String(provider || "").trim(),
      baseUrl: String(url || "").trim(),
    });
  }

  async function handleUfooCommand(args = []) {
    // Legacy /ufoo <single-token> compatibility: check pending messages silently.
    if (args.length > 0) {
      const subscriberId = process.env.UFOO_SUBSCRIBER_ID;
      if (subscriberId) {
        try {
          const bus = createBus(projectRoot);
          bus.ensureBus();
          const pendingMessages = bus.checkMessages(subscriberId);
          if (pendingMessages && pendingMessages.length > 0) {
            logMessage("system", `{cyan-fg}[bus]{/cyan-fg} ${pendingMessages.length} pending message(s)`);
          }
        } catch {
          // Ignore errors when checking messages
        }
      }
      // Do not log anything else for legacy single-token input.
      return;
    }

    // Without arguments, show ufoo protocol documentation
    logMessage("system", "{cyan-fg}ufoo Protocol{/cyan-fg}");
    logMessage("system", "");
    logMessage("system", "This project uses ufoo for agent coordination:");
    logMessage("system", "  • Context decisions: /ctx");
    logMessage("system", "  • Event bus: /bus");
    logMessage("system", "  • Initialize: /init");
    logMessage("system", "");
    logMessage("system", "For detailed documentation, see .ufoo/docs/");
  }

  async function handleUcodeConfigCommand(args = []) {
    const first = String(args[0] || "").trim().toLowerCase();
    const hasInlineKv = args.some((item) => String(item || "").includes("="));
    const action = (!first || hasInlineKv) ? "set" : first;

    if (action === "show" || action === "status") {
      const config = loadUcodeConfig() || {};
      const provider = String(config.ucodeProvider || "").trim();
      const model = String(config.ucodeModel || "").trim();
      const url = String(config.ucodeBaseUrl || "").trim();
      const key = String(config.ucodeApiKey || "").trim();
      const transport = inferUcodeTransport(provider, url);
      logMessage("system", "{cyan-fg}ucode config:{/cyan-fg}");
      logMessage("system", `  • provider: ${provider || "(unset)"}`);
      logMessage("system", `  • model: ${model || "(unset)"}`);
      logMessage("system", `  • url: ${url || "(unset)"}`);
      logMessage("system", `  • key: ${maskSecret(key)}`);
      logMessage("system", `  • transport: ${transport} (auto)`);
      try {
        const { currentThinkingLevel } = require("../../code/modelCommand");
        logMessage("system", `  • thinking: ${currentThinkingLevel({})}`);
      } catch {
        // ignore
      }
      logMessage("system", "  • tip: url supports generic gateway base, transport is auto-detected");
      try {
        const { listUcodeModels } = require("../../code/modelCommand");
        const listed = await listUcodeModels({
          provider,
          model,
        }, {
          workspaceRoot: getActiveProjectRoot() || projectRoot,
          fetchImpl: fetchModelsImpl || undefined,
        });
        if (listed.ok && listed.models.length > 0) {
          const sample = listed.models.slice(0, 10);
          logMessage("system", `  • models route: ${listed.models.length} available`);
          logMessage("system", `  • models: ${sample.join(", ")}${listed.models.length > 10 ? "…" : ""}`);
          if (model && !listed.models.includes(model)) {
            logMessage("system", `  • warning: configured model "${model}" is not in the provider catalog`);
          }
        } else if (listed.error) {
          logMessage("system", `  • models route: ${listed.error}`);
        }
      } catch (err) {
        logMessage("system", `  • models route: ${err && err.message ? err.message : "unavailable"}`);
      }
      return;
    }

    if (action === "set") {
      const kvArgs = hasInlineKv ? args : args.slice(1);
      const kv = parseUcodeConfigKv(kvArgs);
      const updates = {};
      if (Object.prototype.hasOwnProperty.call(kv, "provider")) {
        updates.ucodeProvider = String(kv.provider || "").trim();
        if (["anthropic", "anthropic-messages"].includes(updates.ucodeProvider.toLowerCase())) {
          logMessage("error", "Custom APIs use OpenAI protocol. Use provider=openai; internal Claude retains its native connection.");
          return;
        }
      }
      if (Object.prototype.hasOwnProperty.call(kv, "model")) updates.ucodeModel = String(kv.model || "").trim();
      if (Object.prototype.hasOwnProperty.call(kv, "url")) updates.ucodeBaseUrl = String(kv.url || "").trim();
      if (Object.prototype.hasOwnProperty.call(kv, "baseurl")) updates.ucodeBaseUrl = String(kv.baseurl || "").trim();
      if (Object.prototype.hasOwnProperty.call(kv, "base_url")) updates.ucodeBaseUrl = String(kv.base_url || "").trim();
      if (Object.prototype.hasOwnProperty.call(kv, "key")) updates.ucodeApiKey = String(kv.key || "").trim();
      if (Object.prototype.hasOwnProperty.call(kv, "apikey")) updates.ucodeApiKey = String(kv.apikey || "").trim();
      if (Object.prototype.hasOwnProperty.call(kv, "api_key")) updates.ucodeApiKey = String(kv.api_key || "").trim();
      if (Object.prototype.hasOwnProperty.call(kv, "token")) updates.ucodeApiKey = String(kv.token || "").trim();
      if ((updates.ucodeBaseUrl || updates.ucodeApiKey) && !updates.ucodeProvider && !(loadUcodeConfig() || {}).ucodeProvider) {
        updates.ucodeProvider = "openai";
      }

      if (Object.keys(updates).length === 0) {
        logMessage("error", "{white-fg}✗{/white-fg} Usage: /settings ucode set provider=openai model=<id> url=<baseUrl> key=<apiKey>");
        return;
      }

      // Preview the config that would apply after this set, then confirm the
      // model id against the provider /models route when a model is present.
      const preview = {
        ...(loadUcodeConfig() || {}),
        ...updates,
      };
      const modelToConfirm = String(preview.ucodeModel || "").trim();
      if (modelToConfirm) {
        try {
          const { confirmModelSupported } = require("../../code/providers/modelsCatalog");
          const { resolveRuntimeConfig } = require("../../code/nativeRunner");
          const runtime = resolveRuntimeConfig({
            workspaceRoot: getActiveProjectRoot() || projectRoot,
            provider: preview.ucodeProvider || "",
            model: modelToConfirm,
          });
          // Prefer the previewed url/key over env-only resolution so a single
          // set line that changes url+model validates against the new gateway.
          const confirmation = await confirmModelSupported({
            provider: runtime.provider,
            transport: inferUcodeTransport(preview.ucodeProvider, preview.ucodeBaseUrl || runtime.baseUrl),
            baseUrl: String(preview.ucodeBaseUrl || runtime.baseUrl || "").trim(),
            apiKey: String(preview.ucodeApiKey || runtime.apiKey || "").trim(),
            model: modelToConfirm,
            strict: false,
            fetchImpl: fetchModelsImpl || undefined,
          });
          if (!confirmation.allowed) {
            logMessage("error", `{white-fg}✗{/white-fg} ${escapeBlessed(confirmation.error || "model not supported")}`);
            if (confirmation.models && confirmation.models.length > 0) {
              const sample = confirmation.models.slice(0, 10).join(", ");
              logMessage("system", `  • available: ${escapeBlessed(sample)}${confirmation.models.length > 10 ? "…" : ""}`);
            }
            return;
          }
          if (confirmation.warning) {
            logMessage("system", `{gray-fg}note:{/gray-fg} ${escapeBlessed(confirmation.warning)}`);
          } else if (confirmation.ok) {
            logMessage("system", `{gray-fg}models route:{/gray-fg} confirmed ${escapeBlessed(modelToConfirm)}`);
          }
        } catch (err) {
          logMessage("system", `{gray-fg}note:{/gray-fg} models route check skipped (${escapeBlessed(err && err.message ? err.message : "unavailable")})`);
        }
      }

      saveUcodeConfig(updates);
      logMessage("system", "{white-fg}✓{/white-fg} ucode config updated (global)");
      if (Object.prototype.hasOwnProperty.call(updates, "ucodeProvider")) {
        logMessage("system", `  • provider: ${updates.ucodeProvider || "(unset)"}`);
      }
      if (Object.prototype.hasOwnProperty.call(updates, "ucodeModel")) {
        logMessage("system", `  • model: ${updates.ucodeModel || "(unset)"}`);
      }
      if (Object.prototype.hasOwnProperty.call(updates, "ucodeBaseUrl")) {
        logMessage("system", `  • url: ${updates.ucodeBaseUrl || "(unset)"}`);
      }
      if (Object.prototype.hasOwnProperty.call(updates, "ucodeApiKey")) {
        logMessage("system", `  • key: ${maskSecret(updates.ucodeApiKey)}`);
      }
      const nextConfig = loadUcodeConfig() || {};
      logMessage("system", `  • transport: ${inferUcodeTransport(nextConfig.ucodeProvider, nextConfig.ucodeBaseUrl)} (auto)`);
      return;
    }

    if (action === "models") {
      try {
        const { listUcodeModels } = require("../../code/modelCommand");
        const config = loadUcodeConfig() || {};
        const listed = await listUcodeModels({
          provider: config.ucodeProvider || "",
          model: config.ucodeModel || "",
        }, {
          workspaceRoot: getActiveProjectRoot() || projectRoot,
          skipCache: true,
          fetchImpl: fetchModelsImpl || undefined,
        });
        if (!listed.ok) {
          logMessage("error", `{white-fg}✗{/white-fg} ${escapeBlessed(listed.error || "models route failed")}`);
          if (listed.url) logMessage("system", `  • url: ${escapeBlessed(listed.url)}`);
          return;
        }
        logMessage("system", `{cyan-fg}ucode models:{/cyan-fg} ${listed.models.length} from ${escapeBlessed(listed.url)}`);
        if (listed.models.length === 0) {
          logMessage("system", "  • (empty catalog)");
          return;
        }
        listed.models.slice(0, 40).forEach((id) => {
          const current = String(config.ucodeModel || "").trim() === id ? " {gray-fg}(current){/gray-fg}" : "";
          logMessage("system", `  • ${escapeBlessed(id)}${current}`);
        });
        if (listed.models.length > 40) {
          logMessage("system", `  • … ${listed.models.length - 40} more`);
        }
      } catch (err) {
        logMessage("error", `{white-fg}✗{/white-fg} ${escapeBlessed(err && err.message ? err.message : "models route failed")}`);
      }
      return;
    }

    if (action === "clear") {
      const fieldsRaw = args.slice(1).map((item) => String(item || "").trim().toLowerCase()).filter(Boolean);
      const fields = fieldsRaw.length === 0 ? ["all"] : fieldsRaw;
      const updates = {};
      const clearAll = fields.includes("all");
      if (clearAll || fields.includes("provider")) updates.ucodeProvider = "";
      if (clearAll || fields.includes("model")) updates.ucodeModel = "";
      if (clearAll || fields.includes("url") || fields.includes("baseurl") || fields.includes("base_url")) updates.ucodeBaseUrl = "";
      if (clearAll || fields.includes("key") || fields.includes("apikey") || fields.includes("api_key") || fields.includes("token")) updates.ucodeApiKey = "";
      if (Object.keys(updates).length === 0) {
        logMessage("error", "{white-fg}✗{/white-fg} Usage: /settings ucode clear [provider|model|url|key|all]");
        return;
      }
      saveUcodeConfig(updates);
      logMessage("system", "{white-fg}✓{/white-fg} ucode config cleared (global)");
      return;
    }

    logMessage("error", "{white-fg}✗{/white-fg} Unknown settings ucode action. Use: show, set, models, clear");
  }

  async function executeCommand(text) {
    const parsed = parseCommand(text);
    if (!parsed) return false;

    const { command, args } = parsed;

    switch (command) {
      case "session": {
        if (args[0] === "new") options.setRuntimeSession?.(`main-${require("crypto").randomUUID()}`);
        logMessage("system", `Conversation: ${options.getRuntimeSession?.() || "main-default"}`);
        return true;
      }
      case "mission": {
        const sub = String(args[0] || "list").trim().toLowerCase();
        const missionId = String(args[1] || "").trim();
        const activeRoot = typeof options.getActiveProjectRoot === "function"
          ? options.getActiveProjectRoot()
          : projectRoot;
        const { summarizeProjectMissions, readMission, buildMissionDigest } = require("../../coordination/missions");
        const { requestMission } = require("./missionClient");
        const root = activeRoot || projectRoot;
        const missionKey = JSON.stringify([root, missionId]);
        const apply = async (payload) => {
          const result = await requestMission(root, { ...payload, mission_id: missionId }, { request: options.requestDaemon, controllerRoot: options.controllerRoot });
          if (!result.ok) {
            logMessage("error", escapeBlessed(result.error));
            return;
          }
          if (payload.action !== "note") shownMissionDecisions.delete(missionKey);
          logMessage("system", escapeBlessed(`Mission ${missionId} · ${result.action} · ${result.status}`));
          if (["cancelled", "paused"].includes(result.status)) {
            logMessage("system", "New dispatches stopped. Running commands may finish. Existing changes are kept.");
          }
          options.requestStatus?.();
        };
        if (sub === "list" || sub === "ls") {
          const summary = summarizeProjectMissions(activeRoot || projectRoot, { maxMissions: 20 });
          const rows = [...(summary.active_missions || []), ...(summary.recent_terminal || summary.recent_completed || [])];
          if (rows.length === 0) {
            logMessage("system", "{cyan-fg}Missions:{/cyan-fg} none");
          } else {
            logMessage("system", `{cyan-fg}Missions:{/cyan-fg} active=${summary.counts.active} needs_you=${summary.counts.needs_you} paused=${summary.counts.paused} done=${summary.counts.completed} failed=${summary.counts.failed} cancelled=${summary.counts.cancelled}`);
            for (const m of rows) {
              const skipped = m.counts?.skipped ? ` · skipped ${m.counts.skipped}` : "";
              logMessage("system", `  • ${escapeBlessed(m.id)} [${escapeBlessed(m.status)}] ${escapeBlessed(m.progress)}${skipped} — ${escapeBlessed(m.title)}`);
            }
          }
          return true;
        }
        if (sub === "show" || sub === "get" || sub === "inspect") {
          if (!missionId) {
            logMessage("error", "Usage: /mission show <mission-id>");
            return true;
          }
          const m = readMission(activeRoot || projectRoot, missionId);
          if (!m) {
            logMessage("error", `Mission not found: ${escapeBlessed(missionId)}`);
            return true;
          }
          shownMissionDecisions.set(missionKey, m.steps.filter(s => m.status === "needs_you" && s.status === "needs_you" && s.blocker?.id)
            .map(s => ({ step_id: s.id, blocker_id: s.blocker.id })));
          logMessage("system", `{cyan-fg}Mission ${escapeBlessed(m.id)}:{/cyan-fg} ${escapeBlessed(m.title)} [${escapeBlessed(m.status)}, ${escapeBlessed(m.autonomy_mode)}]`);
          const { formatMissionStep } = require("../../ui/format/mission");
          const digest = buildMissionDigest(m);
          if (digest.wake_retrying) logMessage("system", "  Retrying delivery to the main agent");
          for (const step of digest.steps) {
            for (const line of formatMissionStep(step)) logMessage("system", escapeBlessed(line));
          }
          return true;
        }
        if (["pause", "resume", "cancel"].includes(sub)) {
          if (!missionId) {
            logMessage("error", `Usage: /mission ${sub} <mission-id> [reason]`);
            return true;
          }
          const current = readMission(root, missionId);
          if (!current) {
            logMessage("error", `Mission not found: ${escapeBlessed(missionId)}`);
            return true;
          }
          await apply({ operation: sub, reason: args.slice(2).join(" ").trim(), expected_revision: current.revision || 0 });
          return true;
        }
        if (["approve", "retry", "skip", "note"].includes(sub)) {
          const seen = shownMissionDecisions.get(missionKey) || [];
          const decision = args[2] ? seen.find(item => item.step_id === args[2]) : seen.length === 1 ? seen[0] : null;
          if (!decision) {
            logMessage("error", `Review /mission show ${escapeBlessed(missionId || "<id>")} first, then /mission ${sub} <id> <step> [note]`);
            return true;
          }
          await apply({ operation: "resolve_blocker", ...decision, action: sub, note: args.slice(3).join(" ").trim() });
          return true;
        }
        logMessage("error", "Usage: /mission list | show <id> | pause <id> | resume <id> | approve <id> [step] | retry <id> [step] | skip <id> [step] | note <id> <step> <text> | cancel <id>");
        return true;
      }
      case "task": {
        const operation = args[0] || "list";
        if (operation === "list") send({ type: IPC_REQUEST_TYPES.AGENT_RUNTIME, operation: "status" });
        else if (operation === "cancel" && args[1]) send({ type: IPC_REQUEST_TYPES.AGENT_RUNTIME, operation: "cancel", task_run_id: args[1] });
        else if (operation === "inspect" && args[1]) send({ type: IPC_REQUEST_TYPES.AGENT_RUNTIME, operation: "tasks", arguments: { operation: "inspect", task_run_id: args[1] } });
        else logMessage("error", "Usage: /task list | inspect <run-id> | cancel <run-id>");
        return true;
      }
      case "answer": {
        if (args.length < 2) logMessage("error", "Usage: /answer <interaction-id> <reply>");
        else send({ type: IPC_REQUEST_TYPES.AGENT_RUNTIME, operation: "resume", interaction_id: args[0], answer: args.slice(1).join(" ") });
        return true;
      }
      case "clear":
        if (typeof clearLog === "function") {
          clearLog();
        } else {
          logMessage("error", "{white-fg}✗{/white-fg} /clear is not available in this view");
        }
        return true;
      case "window":
        if (typeof options.setWindowLayout === "function") {
          await options.setWindowLayout(args);
        } else {
          logMessage("error", "{white-fg}✗{/white-fg} Window layouts are not available");
        }
        return true;
      case "app": {
        if (typeof options.openDesktopApp === "function") {
          const res = await options.openDesktopApp(args);
          if (res && res.ok) {
            statusMsg(`{white-fg}✓{/white-fg} Handed off to Ufoo Desktop (${escapeBlessed(res.url || "")})`);
          } else {
            logMessage("error", `{white-fg}✗{/white-fg} ${escapeBlessed((res && res.error) || "Failed to open Ufoo Desktop")}`);
          }
        } else {
          const { openInDesktopApp } = require("../../ui/cliHandoff");
          const activeRoot = typeof options.getActiveProjectRoot === "function"
            ? options.getActiveProjectRoot()
            : projectRoot;
          const res = await openInDesktopApp({
            projectRoot: activeRoot || projectRoot,
            target: args[0] || "main",
          });
          if (res.ok) statusMsg(`{white-fg}✓{/white-fg} Handed off to Ufoo Desktop (${escapeBlessed(res.url)})`);
          else logMessage("error", `{white-fg}✗{/white-fg} ${escapeBlessed(res.error)}`);
        }
        return true;
      }
      case "mcp":
        await handleMcpCommand(args);
        return true;
      case "doctor":
        await handleDoctorCommand();
        return true;
      case "status":
        await handleStatusCommand();
        return true;
      case "daemon":
        await handleDaemonCommand(args);
        return true;
      case "init":
        await handleInitCommand(args);
        return true;
      case "bus":
        await handleBusCommand(args);
        return true;
      case "ctx":
        await handleCtxCommand(args);
        return true;
      case "skills":
        await handleSkillsCommand(args);
        return true;
      case "launch":
        await handleLaunchCommand(args);
        return true;
      case "open":
        await handleOpenCommand(args);
        return true;
      case "resume":
        await handleResumeCommand(args);
        return true;
      case "project":
        await handleProjectCommand(args);
        return true;
      case "role":
        await handleRoleCommand(args);
        return true;
      case "solo":
        await handleSoloCommand(args);
        return true;
      case "cron":
        await handleCronCommand(args);
        return true;
      case "provider":
        await handleProviderCommand(args);
        return true;
      case "group":
        await handleGroupCommand(args);
        return true;
      case "settings":
        await handleSettingsCommand(args);
        return true;
      case "model":
        await handleAgentSettingsCommand(["model", ...args]);
        return true;
      case "ufoo":
        await handleUfooCommand(args);
        return true;
      default:
        logMessage("error", `{white-fg}✗{/white-fg} Unknown command: /${command}`);
        return true;
    }
  }

  return {
    executeCommand,
    handleDoctorCommand,
    handleStatusCommand,
    handleDaemonCommand,
    handleMcpCommand,
    handleInitCommand,
    handleBusCommand,
    handleCtxCommand,
    handleSkillsCommand,
    handleLaunchCommand,
    handleOpenCommand,
    handleResumeCommand,
    handleProjectCommand,
    handleRoleCommand,
    handleSoloCommand,
    handleCronCommand,
    handleProviderCommand,
    handleGroupCommand,
    handleSettingsCommand,
    handleUcodeConfigCommand,
    handleUfooCommand,
  };
}

module.exports = {
  createCommandExecutor,
};
