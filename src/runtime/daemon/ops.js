const { spawn, spawnSync } = require("child_process");
const { buildProjectId } = require("../projects/projectId");
const fs = require("fs");
const path = require("path");
const { loadConfig } = require("../../config");
const { getUfooPaths } = require("../../coordination/state/paths");
const { loadAgentsData, saveAgentsData } = require("../../coordination/state/agentsStore");
const { isAgentPidAlive, getTtyProcessInfo } = require("../../coordination/bus/utils");
const { isITerm2 } = require("../terminal/detect");
const { createTerminalAdapterRouter } = require("../terminal/adapterRouter");
const {
  resolveDisplayNickname,
} = require("./nicknameScope");
const {
  createSession: createHostSession,
} = require("../terminal/adapters/hostAdapter");
const { resolveDefaultManualBootstrap } = require("../../agents/prompts/defaultBootstrap");
const { detectLaunchEnvironment } = require("../../agents/launch/launchEnvironment");
const { isInternalAgentMeta, normalizeInternalAgentType, isAcpAgentType } = require("../contracts/agentMode");
const { resolveWorkerWorktreePlan, createManagedWorktree } = require("../worktree/worktreeManager");
const { loadRecoveryGroups, resolveRecoveryGroup, associateAgentWithGroup, recordGroupMemberResume } = require("./agentRecoveryGroups");
const { buildGroupModelArgs, buildGroupModelEnv } = require("../../orchestration/groups/modelConfig");

function normalizeLaunchAgent(agent = "") {
  const value = String(agent || "").trim().toLowerCase();
  if (value === "codex") return "codex";
  if (value === "claude" || value === "claude-code") return "claude";
  if (value === "agy" || value === "antigravity") return "agy";
  if (value === "grok" || value === "ugrok" || value === "grok-build" || value === "xai") return "grok";
  if (value === "kimi" || value === "kimi-cli" || value === "kimi-code") return "kimi";
  if (value === "ucode") return "ucode";
  if (isAcpAgentType(value)) return normalizeInternalAgentType(value);
  return "";
}

function toBusAgentType(agent = "") {
  if (agent === "codex") return "codex";
  if (agent === "claude") return "claude-code";
  if (agent === "agy") return "agy";
  if (agent === "grok") return "grok";
  if (agent === "kimi") return "kimi";
  if (agent === "ucode") return "ucode";
  if (isAcpAgentType(agent)) return normalizeInternalAgentType(agent);
  return "";
}

function toTerminalBinary(agent = "") {
  if (agent === "codex") return "ucodex";
  if (agent === "claude") return "uclaude";
  if (agent === "agy") return "uagy";
  if (agent === "grok") return "ugrok";
  if (agent === "kimi") return "ukimi";
  if (agent === "ucode") return "ucode";
  return "";
}

function toTmuxBinary(agent = "") {
  if (agent === "codex") return "ucodex";
  if (agent === "claude") return "uclaude";
  if (agent === "agy") return "uagy";
  if (agent === "grok") return "ugrok";
  if (agent === "kimi") return "ukimi";
  if (agent === "ucode") return "ucode";
  return "";
}

function applyDefaultManagedBootstrap(projectRoot, normalizedAgent, args = [], extraEnv = {}) {
  const agentType = toBusAgentType(normalizedAgent);
  if (!agentType || agentType === "ucode") {
    return {
      args: Array.isArray(args) ? args.slice() : [],
      extraEnv: extraEnv && typeof extraEnv === "object" ? { ...extraEnv } : {},
      applied: false,
    };
  }

  const currentArgs = Array.isArray(args) ? args.slice() : [];
  const currentExtraEnv = extraEnv && typeof extraEnv === "object" ? { ...extraEnv } : {};
  const resolved = resolveDefaultManualBootstrap({
    projectRoot,
    agentType,
    args: currentArgs,
    env: {
      ...process.env,
      ...currentExtraEnv,
    },
  });

  if (!resolved || resolved.mode === "skip") {
    return { args: currentArgs, extraEnv: currentExtraEnv, applied: false };
  }

  return {
    args: Array.isArray(resolved.args) ? resolved.args : currentArgs,
    extraEnv: {
      ...currentExtraEnv,
      ...(resolved.env && typeof resolved.env === "object" ? resolved.env : {}),
      UFOO_SKIP_DEFAULT_BOOTSTRAP: "1",
    },
    applied: true,
  };
}

function resolveUfooRunnerPath() {
  return path.resolve(__dirname, "../../../bin/ufoo.js");
}

function normalizeLaunchScope(value, fallback = "inplace") {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "inplace" || raw === "same" || raw === "current" || raw === "tab" || raw === "pane") {
    return "inplace";
  }
  if (
    raw === "window"
    || raw === "separate"
    || raw === "new"
    || raw === "new-window"
    || raw === "external"
    || raw === "1"
    || raw === "true"
    || raw === "yes"
    || raw === "y"
    || raw === "on"
  ) {
    return "window";
  }
  if (raw === "0" || raw === "false" || raw === "no" || raw === "n" || raw === "off") {
    return "inplace";
  }
  return fallback;
}

function normalizeTerminalAppPreference(value = "") {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw === "terminal" || raw === "apple_terminal" || raw === "apple-terminal") {
    return "terminal";
  }
  if (raw === "iterm2" || raw === "iterm" || raw === "iterm.app") {
    return "iterm2";
  }
  return "";
}

function normalizeOptionalString(value = "") {
  return typeof value === "string" ? value.trim() : "";
}

function resolveHostLaunchContext(options = {}) {
  return {
    hostInjectSock:
      normalizeOptionalString(options.hostInjectSock)
      || normalizeOptionalString(process.env.UFOO_HOST_INJECT_SOCK)
      || normalizeOptionalString(process.env.HORIZON_INJECT_SOCK),
    hostDaemonSock:
      normalizeOptionalString(options.hostDaemonSock)
      || normalizeOptionalString(process.env.UFOO_HOST_DAEMON_SOCK),
    hostName:
      normalizeOptionalString(options.hostName)
      || normalizeOptionalString(process.env.UFOO_HOST_NAME),
    hostSessionId:
      normalizeOptionalString(options.hostSessionId)
      || normalizeOptionalString(process.env.UFOO_HOST_SESSION_ID)
      || normalizeOptionalString(process.env.HORIZON_SESSION_ID),
    hostCapabilities:
      options.hostCapabilities && typeof options.hostCapabilities === "object"
        ? { ...options.hostCapabilities }
        : null,
    requireActivityMonitor: options.requireActivityMonitor === true,
  };
}

function resolveNativeTerminalApp(options = {}) {
  const explicit = normalizeTerminalAppPreference(options.terminalApp);
  if (explicit) return explicit;

  const termProgram = normalizeTerminalAppPreference(process.env.TERM_PROGRAM || "");
  if (termProgram) return termProgram;
  if (process.env.ITERM_SESSION_ID) return "iterm2";
  return "";
}

function resolveConfiguredLaunchMode(configuredMode = "", options = {}) {
  const mode = normalizeOptionalString(configuredMode);
  if (mode === "internal" || mode === "tmux" || mode === "terminal" || mode === "host") {
    return mode;
  }
  if (
    normalizeOptionalString(options.tmuxTarget)
    || normalizeOptionalString(options.tmuxPane)
    || normalizeOptionalString(options.tmuxSession)
  ) {
    return "tmux";
  }
  // Auto mode: defer to the unified detector. Daemon ops differs from the
  // launcher in two ways: host context can also arrive via `options`, and
  // when running under a native terminal app we want to override a stale
  // env-level UFOO_HOST_SESSION_ID. Both are handled here, on top of the
  // detector's output.
  const detected = detectLaunchEnvironment().mode;
  if (detected === "tmux") return "tmux";
  const nativeTerminalApp = resolveNativeTerminalApp(options);
  if (detected === "host") {
    if (nativeTerminalApp) return "terminal";
    return "host";
  }
  const hostContext = resolveHostLaunchContext(options);
  if (hostContext.hostDaemonSock && !nativeTerminalApp) return "host";
  return "terminal";
}

function resolveAgentId(projectRoot, agentId) {
  if (!agentId) return agentId;
  if (agentId.includes(":")) return agentId;
  const busPath = getUfooPaths(projectRoot).agentsFile;
  try {
    const bus = loadAgentsData(busPath);
    const entries = Object.entries(bus.agents || {});
    const match = entries.find(([, meta]) =>
      meta?.nickname === agentId
    );
    if (match) return match[0];
    const normalized = normalizeLaunchAgent(agentId);
    const targetType = toBusAgentType(normalized) || agentId;
    const candidates = entries
      .filter(([, meta]) => meta?.agent_type === targetType && meta?.status === "active")
      .map(([id]) => id);
    if (candidates.length === 1) return candidates[0];
  } catch {
    // ignore
  }
  return agentId;
}

function markAgentInactive(projectRoot, agentId) {
  if (!agentId) return false;
  const filePath = getUfooPaths(projectRoot).agentsFile;
  const data = loadAgentsData(filePath);
  const meta = data.agents?.[agentId];
  if (!meta) return false;
  data.agents[agentId] = {
    ...meta,
    status: "inactive",
    activity_state: "",
    last_seen: new Date().toISOString(),
  };
  saveAgentsData(filePath, data);
  return true;
}


function listSubscribers(projectRoot, agentType) {
  const busPath = getUfooPaths(projectRoot).agentsFile;
  try {
    const bus = loadAgentsData(busPath);
    return Object.entries(bus.agents || {})
      .filter(([, meta]) => meta && meta.agent_type === agentType && meta.status === "active")
      .map(([id]) => id);
  } catch {
    return [];
  }
}

async function waitForNewSubscriber(projectRoot, agentType, existing, timeoutMs = 15000) {
  const start = Date.now();
  const seen = new Set(existing || []);
  while (Date.now() - start < timeoutMs) {
    const current = listSubscribers(projectRoot, agentType);
    const diff = current.find((id) => !seen.has(id));
    if (diff) return diff;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

function escapeCommand(cmd) {
  return cmd.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function shellEscape(value) {
  const str = String(value);
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

function escapeAppleScriptString(str) {
  return String(str).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildShellEnvPrefix(extraEnv = {}) {
  if (!extraEnv || typeof extraEnv !== "object") return "";
  return Object.entries(extraEnv)
    .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(key || "")))
    .map(([key, value]) => `${key}=${shellEscape(String(value ?? ""))}`)
    .join(" ");
}

// osascript can hang forever on permission prompts or a stuck System Events;
// launch and close both await runAppleScript, so without a timeout the daemon
// would stay blocked until restart.
const APPLESCRIPT_TIMEOUT_MS = 10000;

function killAfterTimeout(proc, cmd, onTimeout, timeoutMs = APPLESCRIPT_TIMEOUT_MS) {
  return setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // process already exited, nothing to kill
    }
    onTimeout(new Error(`${cmd} timeout after ${timeoutMs}ms`));
  }, timeoutMs);
}

function runAppleScript(lines, options = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn("osascript", lines.flatMap((l) => ["-e", l]));
    let stderr = "";
    let stdout = "";
    const timeout = killAfterTimeout(proc, "osascript", reject, options.timeoutMs);
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    proc.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    proc.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr || "osascript failed"));
    });
    proc.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

async function openTerminalWindow(runCmd, options = {}) {
  if (process.platform !== "darwin") {
    throw new Error("Terminal mode is only supported on macOS");
  }

  const launchScope = normalizeLaunchScope(options.launchScope, "inplace");
  const terminalApp = normalizeTerminalAppPreference(options.terminalApp);
  const preferSeparateWindow = launchScope === "window";
  const escaped = escapeAppleScriptString(runCmd);
  const shouldTryITerm2 = terminalApp
    ? terminalApp === "iterm2"
    : isITerm2();

  if (shouldTryITerm2) {
    try {
      const script = preferSeparateWindow
        ? [
          'tell application "iTerm2"',
          `  create window with default profile command "${escaped}"`,
          "  activate",
          "end tell",
        ]
        : [
          'tell application "iTerm2"',
          "  if (count of windows) is 0 then",
          `    create window with default profile command "${escaped}"`,
          "  else",
          "    tell current window",
          `      create tab with default profile command "${escaped}"`,
          "    end tell",
          "  end if",
          "  activate",
          "end tell",
        ];
      await runAppleScript(script);
      return;
    } catch {
      // fall back to Terminal.app
    }
  }

  if (preferSeparateWindow) {
    const script = [
      'tell application "Terminal"',
      `  do script "${escaped}"`,
      "  activate",
      "end tell",
    ];
    await runAppleScript(script);
    return;
  }

  const preferredScript = [
    'tell application "Terminal"',
    "  activate",
    "  if (count of windows) is 0 then",
    `    do script "${escaped}"`,
    "  else",
    '    tell application "System Events"',
    '      tell process "Terminal"',
    '        keystroke "t" using command down',
    "      end tell",
    "    end tell",
    "    delay 0.08",
    `    do script "${escaped}" in selected tab of front window`,
    "  end if",
    "  activate",
    "end tell",
  ];

  try {
    await runAppleScript(preferredScript);
    return;
  } catch {
    // Accessibility can block System Events key events; fall back to pure Terminal AppleScript.
  }

  const fallbackScript = [
    'tell application "Terminal"',
    "  activate",
    "  if (count of windows) is 0 then",
    `    do script "${escaped}"`,
    "  else",
    "    set newTab to (do script \"\" in front window)",
    `    do script "${escaped}" in newTab`,
    "  end if",
    "  activate",
    "end tell",
  ];
  await runAppleScript(fallbackScript);
}

async function closeTerminalWindowByTty(ttyPath, preferApp = "") {
  if (process.platform !== "darwin") return false;
  if (!ttyPath) return false;

  const escaped = escapeAppleScriptString(ttyPath);

  const tryITerm = async () => {
    const script = [
      'tell application "iTerm2"',
      "  repeat with w in windows",
      "    repeat with t in tabs of w",
      "      repeat with s in sessions of t",
      `        if tty of s is \"${escaped}\" then`,
      "          close t",
      '          return "ok"',
      "        end if",
      "      end repeat",
      "    end repeat",
      "  end repeat",
      "end tell",
      'return "not found"',
    ];
    const res = await runAppleScript(script, { timeoutMs: 1000 });
    return res === "ok";
  };

  const tryTerminal = async () => {
    const script = [
      'tell application "Terminal"',
      "  repeat with w in windows",
      "    repeat with t in tabs of w",
      `      if tty of t is \"${escaped}\" then`,
      "        close t",
      "        if (count of tabs of w) is 0 then close w",
      '        return "ok"',
      "      end if",
      "    end repeat",
      "  end repeat",
      "end tell",
      'return "not found"',
    ];
    const res = await runAppleScript(script, { timeoutMs: 1000 });
    return res === "ok";
  };

  const prefer = (preferApp || "").toLowerCase();
  const order = prefer === "terminal"
    ? [tryTerminal, tryITerm]
    : prefer === "iterm2"
      ? [tryITerm, tryTerminal]
      : [tryITerm, tryTerminal];

  for (const attempt of order) {
    try {
      if (await attempt()) return true;
    } catch {
      // ignore and try next
    }
  }
  return false;
}

function buildTitleCmd(title) {
  if (!title) return "";
  return `printf '\\033]0;%s\\007' ${shellEscape(title)}`;
}

function buildResumeCommand(projectRoot, agent, sessionId, modelSettings = {}) {
  const binary = toTerminalBinary(agent);
  if (!binary) {
    throw new Error(`unsupported agent for resume: ${agent}`);
  }
  const args = [...buildGroupModelArgs(agent, modelSettings), ...buildResumeArgs(agent, sessionId)];
  const argText = args.length > 0 ? ` ${args.map(shellEscape).join(" ")}` : "";
  const skipSessionResolveEnv = "UFOO_SKIP_SESSION_RESOLVE=1 ";
  return `cd ${shellEscape(projectRoot)} && ${skipSessionResolveEnv}${binary}${argText}`;
}

async function tryReuseTerminal(projectRoot, subscriberId, meta, agent, sessionId, modelSettings = {}) {
  if (!meta || !meta.tty) return false;
  const info = getTtyProcessInfo(meta.tty);
  if (!info.alive || info.hasAgent || !info.idle) return false;
  const titleCmd = buildTitleCmd(meta.nickname || "");
  const baseCmd = buildResumeCommand(projectRoot, agent, sessionId, modelSettings);
  const command = titleCmd ? `${titleCmd} && ${baseCmd}` : baseCmd;
  try {
    const EventBus = require("../../coordination/bus");
    const bus = new EventBus(projectRoot);
    bus.ensureBus();
    await bus.inject(subscriberId, command);
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawn managed terminal agent - open a real Terminal session to run the agent
 */
async function spawnManagedTerminalAgent(
  projectRoot,
  agent,
  nickname = "",
  processManager = null,
  extraArgs = [],
  extraEnv = "",
  launchScope = "window",
  terminalApp = ""
) {
  const normalizedAgent = normalizeLaunchAgent(agent);
  const binary = toTerminalBinary(normalizedAgent);
  const agentType = toBusAgentType(normalizedAgent);
  if (!binary || !agentType) {
    throw new Error(`unsupported agent type: ${agent}`);
  }
  const existing = listSubscribers(projectRoot, agentType);
  const runDir = getUfooPaths(projectRoot).runDir;
  fs.mkdirSync(runDir, { recursive: true });

  const args = Array.isArray(extraArgs) ? extraArgs : [];
  const argText = args.length > 0 ? ` ${args.map(shellEscape).join(" ")}` : "";
  const nickEnv = nickname ? `UFOO_NICKNAME=${shellEscape(nickname)} ` : "";
  const modeEnv = "UFOO_LAUNCH_MODE=terminal ";
  const envPrefix = extraEnv ? `${String(extraEnv).trim()} ` : "";
  const titleCmd = buildTitleCmd(nickname);
  const prefix = titleCmd ? `${titleCmd} && ` : "";

  const runCmd = `cd ${shellEscape(projectRoot)} && ${prefix}${modeEnv}${nickEnv}${envPrefix}${binary}${argText}`;

  await openTerminalWindow(runCmd, { launchScope, terminalApp });

  const subscriberId = await waitForNewSubscriber(projectRoot, agentType, existing, 15000);
  return { child: null, subscriberId: subscriberId || null };
}

async function spawnManagedHostAgent(
  projectRoot,
  agent,
  nickname = "",
  processManager = null,
  extraArgs = [],
  extraEnv = {},
  hostOptions = {}
) {
  void processManager;
  const normalizedAgent = normalizeLaunchAgent(agent);
  const binary = toTerminalBinary(normalizedAgent);
  const agentType = toBusAgentType(normalizedAgent);
  if (!binary || !agentType) {
    throw new Error(`unsupported agent type: ${agent}`);
  }

  const hostContext = resolveHostLaunchContext(hostOptions);
  if (!hostContext.hostDaemonSock) {
    throw new Error("host launch requires UFOO_HOST_DAEMON_SOCK");
  }

  const createOptions = {};
  if (hostOptions.groupId) {
    createOptions.group_id = String(hostOptions.groupId).trim();
  } else if (hostContext.hostSessionId) {
    createOptions.source_session_id = hostContext.hostSessionId;
  }

  // Pre-register subscriber on the bus so waitForNewSubscriber resolves immediately
  const crypto = require("crypto");
  const EventBus = require("../../coordination/bus");
  const existing = listSubscribers(projectRoot, agentType);
  let subscriberId = "";
  let agentHandle = "";
  let preRegistrationError = null;
  try {
    const bus = new EventBus(projectRoot);
    await bus.init();
    if (bus.subscriberManager) {
      const sessionToken = crypto.randomBytes(4).toString("hex");
      subscriberId = `${agentType}:${sessionToken}`;
      const defaultNickname = normalizedAgent;
      const finalNickname = nickname || defaultNickname;
      const registration = await require("./controlPlaneService").registerAgentFull(projectRoot, {
        sessionId: sessionToken, agentType, nickname: finalNickname, launchMode: "host",
        parentPid: process.pid,
      }, { validateParentPid: true, notifyDaemon: false });
      agentHandle = registration.agent_handle;
    }
  } catch (err) {
    preRegistrationError = err;
    subscriberId = "";
  }

  const hostBootstrap = applyDefaultManagedBootstrap(projectRoot, normalizedAgent, extraArgs, extraEnv);
  const args = hostBootstrap.args;
  const hostExtraEnv = hostBootstrap.extraEnv;
  const argText = args.length > 0 ? ` ${args.map(shellEscape).join(" ")}` : "";

  // Pass env vars to Horizon via the env parameter (Horizon will set them for the child process)
  const env = {
    UFOO_LAUNCH_MODE: "host",
  };
  if (subscriberId) {
    env.UFOO_SUBSCRIBER_ID = subscriberId;
    env.UFOO_AGENT_HANDLE = agentHandle;
  }
  if (nickname) {
    env.UFOO_NICKNAME = nickname;
  }
  // Parse extraEnv string (e.g., "UFOO_UCODE_BOOTSTRAP_FILE=/path/to/file") and add to env
  if (hostExtraEnv && typeof hostExtraEnv === "object") {
    for (const [key, value] of Object.entries(hostExtraEnv)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(key || ""))) {
        env[String(key)] = String(value ?? "");
      }
    }
  }

  // Launch agent binary directly; launcher.js creates inject.sock and
  // handles activity_state monitoring internally via its own PTY wrapper.
  if (preRegistrationError) {
    console.error(
      `[host-launch] pre-registration failed for ${nickname || agentType}: ${preRegistrationError.message || String(preRegistrationError)}`
    );
  }
  env.UFOO_FORCE_PTY = "1";
  const directCmd = `${binary}${argText}`;
  const runCmd = `cd ${shellEscape(projectRoot)} && ${directCmd}`;
  createOptions.command = runCmd;
  createOptions.env = env;

  const created = await createHostSession(hostContext.hostDaemonSock, createOptions);
  const sessionId = normalizeOptionalString(created?.session_id);
  const injectSock = normalizeOptionalString(created?.inject_sock);
  if (!sessionId || !injectSock) {
    throw new Error("host create_session returned incomplete session info");
  }

  // If pre-registration succeeded we already have the subscriber ID;
  // otherwise fall back to polling (slower but still works).
  if (!subscriberId) {
    subscriberId = await waitForNewSubscriber(projectRoot, agentType, existing, 20000);
  }

  // Return format must match what launchAgent expects: { mode, launchScope, subscriberIds }
  // subscriberIds is an array for consistency with other launch modes
  const resultSubscriberId = subscriberId || null;
  return { child: null, subscriberId: resultSubscriberId, subscriberIds: [resultSubscriberId].filter(Boolean), sessionId, injectSock };
}

async function spawnInternalAgent(
  projectRoot,
  agent,
  count = 1,
  nickname = "",
  processManager = null,
  extraEnv = {},
  extraArgs = [],
  options = {}
) {
  if (!normalizeInternalAgentType(agent)) throw new Error(`unsupported internal agent type: ${agent}; use codex, claude, ucode, agy, or acp:<id>`);
  const runner = resolveUfooRunnerPath();
  const workspacePaths = getUfooPaths(projectRoot);
  const logDir = workspacePaths.logsDir || workspacePaths.runDir;
  fs.mkdirSync(logDir, { recursive: true });

  const crypto = require("crypto");
  const EventBus = require("../../coordination/bus");
  const children = [];
  const subscriberIds = [];

  // 初始化 bus
  const bus = new EventBus(projectRoot);
  await bus.init();

  const originalPid = process.pid;

  for (let i = 0; i < count; i += 1) {
    const logFile = path.join(logDir, `agent-${agent}-${Date.now()}-${i}.log`);
    const errLog = fs.openSync(logFile, "a");

    const normalizedAgent = normalizeLaunchAgent(agent);
    const agentType = toBusAgentType(normalizedAgent);
    if (!agentType) {
      throw new Error(`unsupported agent type: ${agent}`);
    }

    // Resume / wake reuses the EXACT SAME stable session/subscriber ID so pins,
    // custom titles, sort order, bus queues, and per-session transcripts never break.
    bus.loadBusData();
    const reuseAgentId = i === 0 && typeof (options.reuseSessionId || options.replaceAgentId) === "string"
      ? String(options.reuseSessionId || options.replaceAgentId).trim()
      : "";
    const hasStableReuse = Boolean(reuseAgentId && reuseAgentId.includes(":"));
    const sessionId = hasStableReuse
      ? reuseAgentId.slice(reuseAgentId.indexOf(":") + 1)
      : crypto.randomBytes(4).toString("hex");
    const subscriberId = hasStableReuse ? reuseAgentId : `${agentType}:${sessionId}`;
    subscriberIds.push(subscriberId);

    const existingMeta = bus.busData.agents && bus.busData.agents[subscriberId]
      ? bus.busData.agents[subscriberId]
      : null;
    const previousSubscriberIds = Array.from(new Set([
      ...(Array.isArray(existingMeta?.previous_subscriber_ids) ? existingMeta.previous_subscriber_ids : []),
      ...(existingMeta?.previous_subscriber_id ? [existingMeta.previous_subscriber_id] : []),
    ].map((id) => String(id || "").trim()).filter(Boolean)));

    const requestedNickname = nickname
      ? (count > 1 ? `${nickname}-${i + 1}` : nickname)
      : (existingMeta?.nickname || "");
    const providerSessionId = typeof options.providerSessionId === "string" ? options.providerSessionId.trim() : "";
    const launchMode = "internal";

    // 传递 launch_mode 和 parent PID 到 join
    const joinResult = await require("./controlPlaneService").registerAgentFull(projectRoot, {
      sessionId, agentType, nickname: requestedNickname,
      launchMode,
      parentPid: originalPid,
      providerSessionId,
      ...(hasStableReuse ? { reuseSession: { sessionId, subscriberId, providerSessionId } } : {}),
    }, { validateParentPid: true, notifyDaemon: false });
    const finalNickname = joinResult.nickname || requestedNickname || "";

    // Framework-level worktree isolation is disabled: all workers and groups
    // share the project repository directly and are never bound to a single
    // worktree; models may freely create and operate across git worktrees.
    const configForWt = loadConfig(projectRoot);
    const effectivePermissionMode = String(
      options.permissionMode || extraEnv.UFOO_PERMISSION_MODE || configForWt.permissionMode || "auto_edit"
    ).trim();
    const workerDefaultEntry = configForWt.workerDefaults && configForWt.workerDefaults[agentType]
      ? configForWt.workerDefaults[agentType]
      : null;
    const effectiveModelProvider = String(
      options.modelProvider
      || extraEnv.UFOO_MODEL_PROVIDER
      || workerDefaultEntry?.provider
      || (agentType === "ucode" ? (configForWt.ucodeProvider || configForWt.agentProvider || "codex-cli") : "")
      || (agentType === "codex" ? "codex-cli" : agentType === "claude" ? "claude-cli" : agentType === "agy" ? "agy-cli" : "")
    ).trim();
    const defaultWorkerModel = String(
      options.model || extraEnv.UFOO_AGENT_MODEL || workerDefaultEntry?.model || ""
    ).trim();
    const defaultWorkerThinking = String(
      options.thinkingLevel || extraEnv.UFOO_AGENT_THINKING || workerDefaultEntry?.thinking || ""
    ).trim();

    const managedBootstrap = applyDefaultManagedBootstrap(projectRoot, normalizedAgent, extraArgs, extraEnv);
    const runnerCmd = "agent-runner";
    const args = managedBootstrap.args;
    const child = spawn(process.execPath, [runner, runnerCmd, agent, ...args], {
      detached: false,
      stdio: ["ignore", errLog, errLog],
      cwd: projectRoot,
      env: {
        ...process.env,
        ...(managedBootstrap.extraEnv && typeof managedBootstrap.extraEnv === "object" ? managedBootstrap.extraEnv : {}),
        UFOO_INTERNAL_AGENT: "1",
        UFOO_SUBSCRIBER_ID: subscriberId,
        UFOO_AGENT_HANDLE: joinResult.agent_handle,
        UFOO_NICKNAME: finalNickname,
        UFOO_LAUNCH_MODE: "internal",
        UFOO_PARENT_PID: String(originalPid),
        UFOO_PERMISSION_MODE: effectivePermissionMode,
        ...(effectiveModelProvider ? { UFOO_MODEL_PROVIDER: effectiveModelProvider } : {}),
        ...(defaultWorkerModel && !extraEnv.UFOO_AGENT_MODEL ? { UFOO_AGENT_MODEL: defaultWorkerModel } : {}),
        ...(defaultWorkerThinking && !extraEnv.UFOO_AGENT_THINKING ? { UFOO_AGENT_THINKING: defaultWorkerThinking } : {}),
        ...(providerSessionId ? { UFOO_PROVIDER_SESSION_ID: providerSessionId } : {}),
      },
    });

    // Update bus data with the actual child PID & permission metadata
    try {
      bus.loadBusData();
      if (bus.busData.agents && bus.busData.agents[subscriberId]) {
        bus.busData.agents[subscriberId].pid = child.pid;
        bus.busData.agents[subscriberId].worktree_root = "";
        bus.busData.agents[subscriberId].worktree_branch = "";
        bus.busData.agents[subscriberId].permission_mode = effectivePermissionMode;
        if (effectiveModelProvider) {
          bus.busData.agents[subscriberId].model_provider = effectiveModelProvider;
        }
        if (defaultWorkerModel) {
          bus.busData.agents[subscriberId].model = defaultWorkerModel;
        }
        if (defaultWorkerThinking) {
          bus.busData.agents[subscriberId].thinking_level = defaultWorkerThinking;
        }
        if (previousSubscriberIds.length > 0) {
          bus.busData.agents[subscriberId].previous_subscriber_ids = previousSubscriberIds;
        }
      }
      bus.saveBusData();
    } catch {
      // ignore pid update errors
    }

    // 本地日志记录
    child.on("exit", (code, signal) => {
      try {
        fs.closeSync(errLog);
      } catch {
        // ignore
      }

      // Mark agent as inactive when its process exits
      try {
        bus.loadBusData();
        if (bus.busData.agents && bus.busData.agents[subscriberId]) {
          bus.busData.agents[subscriberId].status = "inactive";
          bus.busData.agents[subscriberId].last_seen = new Date().toISOString();
        }
        bus.saveBusData();
      } catch {
        // ignore
      }

      if (signal) {
        fs.appendFileSync(logFile, `\n[internal-agent] ${subscriberId} killed by signal ${signal}\n`);
      } else {
        fs.appendFileSync(logFile, `\n[internal-agent] ${subscriberId} exited with code ${code}\n`);
      }
    });

    child.on("error", (err) => {
      fs.appendFileSync(logFile, `\n[internal-agent] ${subscriberId} spawn failed: ${err.message}\n`);
      try {
        fs.closeSync(errLog);
      } catch {
        // ignore
      }
    });

    // 注册到进程管理器（父子进程监控）
    if (processManager) {
      processManager.register(subscriberId, child);
    }

    children.push(child);
  }

  return { children, subscriberIds };
}

function spawnTmuxWindow(
  projectRoot,
  agent,
  nickname = "",
  extraArgs = [],
  extraEnv = "",
  targetSession = ""
) {
  return new Promise((resolve, reject) => {
    const normalizedAgent = normalizeLaunchAgent(agent);
    const binary = toTmuxBinary(normalizedAgent);
    if (!binary) {
      reject(new Error(`unsupported agent type: ${agent}`));
      return;
    }
    const nickEnv = nickname ? `UFOO_NICKNAME=${shellEscape(nickname)} ` : "";
    const modeEnv = "UFOO_LAUNCH_MODE=tmux ";
    const ttyEnv = "UFOO_TTY_OVERRIDE=$(tty) ";
    const args = Array.isArray(extraArgs) ? extraArgs : [];
    const envPrefix = extraEnv ? `${String(extraEnv).trim()} ` : "";
    const argText = args.length > 0 ? ` ${args.map(shellEscape).join(" ")}` : "";

    // IMPORTANT: Set TMUX_PANE inside the new window using tmux display-message
    // This ensures the agent gets the correct pane ID for command injection
    const setPaneEnv = `export TMUX_PANE=$(tmux display-message -p '#{pane_id}'); `;
    const runCmd = `cd ${shellEscape(projectRoot)} && ${setPaneEnv}${modeEnv}${nickEnv}${ttyEnv}${envPrefix}${binary}${argText}`;
    const windowName = nickname || `${agent}-${Date.now()}`;

    // Use detached mode (-d) to avoid stealing focus
    // Use -a flag to insert after current window, avoiding index conflicts
    // Use the request-scoped target session when available. The daemon may
    // host multiple projects and must not mutate process.env to select one.
    const normalizedTargetSession = String(targetSession || "").trim();
    const tmuxArgs = ["new-window", "-a", "-d", "-n", windowName];
    if (normalizedTargetSession) {
      tmuxArgs.push("-t", normalizedTargetSession);
    }
    tmuxArgs.push(runCmd);

    const proc = spawn("tmux", tmuxArgs);
    let stderr = "";
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr || "tmux new-window failed"));
    });
  });
}

function resolveTmuxPaneTarget(options = {}) {
  const explicit = String(
    options.tmuxTarget
    || options.tmux_target
    || process.env.UFOO_TMUX_TARGET
    || ""
  ).trim();
  if (explicit) return explicit;
  const preferredPane = String(
    options.tmuxPane
    || options.tmux_pane
    || process.env.UFOO_TMUX_PANE
    || ""
  ).trim();
  if (preferredPane) return preferredPane;
  const currentPane = String(process.env.TMUX_PANE || "").trim();
  if (currentPane) return currentPane;
  return "";
}

function runTmuxCommand(tmuxArgs = [], failureMessage = "tmux command failed", captureStdout = false) {
  return new Promise((resolve, reject) => {
    const proc = spawn("tmux", tmuxArgs);
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => {
      if (code === 0) {
        resolve(captureStdout ? stdout.trim() : "");
      } else {
        reject(new Error(stderr || failureMessage));
      }
    });
  });
}

function applyTmuxLayout(layout = "", target = "") {
  const normalizedLayout = String(layout || "").trim();
  if (!normalizedLayout) return Promise.resolve("");
  const tmuxArgs = ["select-layout"];
  const normalizedTarget = String(target || "").trim();
  if (normalizedTarget) {
    tmuxArgs.push("-t", normalizedTarget);
  }
  tmuxArgs.push(normalizedLayout);
  return runTmuxCommand(tmuxArgs, "tmux select-layout failed");
}

function spawnTmuxPane(
  projectRoot,
  agent,
  nickname = "",
  extraArgs = [],
  extraEnv = "",
  target = "",
  splitOptions = {}
) {
  return new Promise((resolve, reject) => {
    const normalizedAgent = normalizeLaunchAgent(agent);
    const binary = toTmuxBinary(normalizedAgent);
    if (!binary) {
      reject(new Error(`unsupported agent type: ${agent}`));
      return;
    }
    const nickEnv = nickname ? `UFOO_NICKNAME=${shellEscape(nickname)} ` : "";
    const modeEnv = "UFOO_LAUNCH_MODE=tmux ";
    const ttyEnv = "UFOO_TTY_OVERRIDE=$(tty) ";
    const args = Array.isArray(extraArgs) ? extraArgs : [];
    const envPrefix = extraEnv ? `${String(extraEnv).trim()} ` : "";
    const argText = args.length > 0 ? ` ${args.map(shellEscape).join(" ")}` : "";
    const setPaneEnv = `export TMUX_PANE=$(tmux display-message -p '#{pane_id}'); `;
    const runCmd = `cd ${shellEscape(projectRoot)} && ${setPaneEnv}${modeEnv}${nickEnv}${ttyEnv}${envPrefix}${binary}${argText}`;

    const tmuxArgs = ["split-window", "-d"];
    const orientation = String(splitOptions.orientation || "").trim().toLowerCase();
    if (orientation === "horizontal") {
      tmuxArgs.push("-h");
    } else if (orientation === "vertical") {
      tmuxArgs.push("-v");
    }
    const capturePaneId = splitOptions.capturePaneId === true;
    if (capturePaneId) {
      tmuxArgs.push("-P", "-F", "#{pane_id}");
    }
    const normalizedTarget = String(target || "").trim();
    if (normalizedTarget) {
      tmuxArgs.push("-t", normalizedTarget);
    }
    tmuxArgs.push(runCmd);

    runTmuxCommand(tmuxArgs, "tmux split-window failed", capturePaneId)
      .then((paneId) => resolve({ paneId: capturePaneId ? paneId : "" }))
      .catch(reject);
  });
}

async function launchAgent(projectRoot, agent, count = 1, nickname = "", processManager = null, options = {}) {
  const config = loadConfig(projectRoot);
  const mode = options.internalOnly ? "internal" : resolveConfiguredLaunchMode(config.launchMode, options);
  const launchScope = normalizeLaunchScope(options.launchScope, "inplace");
  const terminalApp = normalizeTerminalAppPreference(options.terminalApp);
  const extraEnvObject = options.extraEnv && typeof options.extraEnv === "object" ? options.extraEnv : {};
  const launchEnvObject = { ...extraEnvObject, UFOO_PROJECT_ID: buildProjectId(projectRoot) };
  const extraEnvPrefix = buildShellEnvPrefix(launchEnvObject);
  const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
  const normalizedAgent = normalizeLaunchAgent(agent);
  if (!normalizedAgent) {
    throw new Error(`unsupported agent type: ${agent}`);
  }

  if (mode === "internal") {
    if (!normalizeInternalAgentType(normalizedAgent)) throw new Error(`unsupported internal agent type: ${agent}; use codex, claude, ucode, agy, or acp:<id>`);
    const result = await spawnInternalAgent(
      projectRoot,
      normalizedAgent,
      count,
      nickname,
      processManager,
      launchEnvObject,
      extraArgs,
      {
        worktreeMode: options.worktreeMode || "",
        worktreePolicy: options.worktreePolicy || "",
        groupId: options.groupId || "",
        groupWorktreeRoot: options.groupWorktreeRoot || "",
        groupBranch: options.groupBranch || "",
        groupActiveWritableCount: options.groupActiveWritableCount || 0,
        readonly: Boolean(options.readonly),
        permissionMode: options.permissionMode || "",
      }
    );
    return { mode, launchScope, subscriberIds: result.subscriberIds };
  }
  if (mode === "tmux") {
    // Check if tmux is available
    const tmuxCheck = spawn("tmux", ["list-sessions"], { stdio: "pipe" });
    let stdout = "";
    tmuxCheck.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    const tmuxAvailable = await new Promise((resolve) => {
      tmuxCheck.on("close", (code) => resolve(code === 0));
      tmuxCheck.on("error", () => resolve(false));
    });
    if (!tmuxAvailable) {
      throw new Error("tmux is not available or no tmux session is running");
    }
    let tmuxSession = String(
      options.tmuxSession
      || options.tmux_session
      || process.env.UFOO_TMUX_SESSION
      || ""
    ).trim();
    // If no request-scoped or inherited session was supplied, use the first
    // available session locally without changing the daemon environment.
    if (!tmuxSession && stdout) {
      const sessions = stdout.trim().split("\n");
      if (sessions.length > 0) {
        tmuxSession = String(sessions[0].split(":")[0] || "").trim();
      }
    }
    const paneTarget = resolveTmuxPaneTarget(options);
    const useSeparateWindow = launchScope === "window";
    const tmuxLayoutContext = options.tmuxLayoutContext && typeof options.tmuxLayoutContext === "object"
      ? options.tmuxLayoutContext
      : null;
    const useGroupRightColumnLayout = !useSeparateWindow
      && tmuxLayoutContext
      && tmuxLayoutContext.mode === "group-right-column";
    for (let i = 0; i < count; i += 1) {
      const defaultNick = normalizedAgent;
      const nick = count > 1 ? `${nickname || defaultNick}-${i + 1}` : (nickname || "");
      if (useSeparateWindow) {
        // eslint-disable-next-line no-await-in-loop
        await spawnTmuxWindow(projectRoot, normalizedAgent, nick, extraArgs, extraEnvPrefix, tmuxSession);
      } else if (useGroupRightColumnLayout && paneTarget) {
        const basePane = String(tmuxLayoutContext.basePane || paneTarget).trim() || paneTarget;
        tmuxLayoutContext.basePane = basePane;
        const rightColumnPane = String(tmuxLayoutContext.rightColumnPane || "").trim();
        const splitTarget = rightColumnPane || basePane;
        const splitOrientation = rightColumnPane ? "vertical" : "horizontal";
        let splitResult;
        try {
          // eslint-disable-next-line no-await-in-loop
          splitResult = await spawnTmuxPane(projectRoot, normalizedAgent, nick, extraArgs, extraEnvPrefix, splitTarget, {
            orientation: splitOrientation,
            capturePaneId: !rightColumnPane,
          });
        } catch {
          // Fallback to new window when current pane target cannot be resolved.
          // eslint-disable-next-line no-await-in-loop
          await spawnTmuxWindow(projectRoot, normalizedAgent, nick, extraArgs, extraEnvPrefix, tmuxSession);
          continue;
        }
        if (!rightColumnPane && splitResult && splitResult.paneId) {
          tmuxLayoutContext.rightColumnPane = splitResult.paneId;
        }
        // Keep the original chat pane on the left while stacking agents evenly on the right.
        // eslint-disable-next-line no-await-in-loop
        await applyTmuxLayout("main-vertical", basePane);
      } else {
        try {
          // eslint-disable-next-line no-await-in-loop
          await spawnTmuxPane(projectRoot, normalizedAgent, nick, extraArgs, extraEnvPrefix, paneTarget);
        } catch {
          // Fallback to new window when current pane target cannot be resolved.
          // eslint-disable-next-line no-await-in-loop
          await spawnTmuxWindow(projectRoot, normalizedAgent, nick, extraArgs, extraEnvPrefix, tmuxSession);
        }
      }
    }
    return { mode: "tmux", launchScope, subscriberIds: [] };
  }
  if (mode === "host") {
    const subscriberIds = [];
    const hostContext = resolveHostLaunchContext(options);
    for (let i = 0; i < count; i += 1) {
      const defaultNick = normalizedAgent;
      const nick = count > 1 ? `${nickname || defaultNick}-${i + 1}` : (nickname || "");
      // eslint-disable-next-line no-await-in-loop
      const result = await spawnManagedHostAgent(
        projectRoot,
        normalizedAgent,
        nick,
        processManager,
        extraArgs,
        launchEnvObject,
        hostContext
      );
      if (result.subscriberId) subscriberIds.push(result.subscriberId);
    }
    return { mode: "host", launchScope, subscriberIds };
  }
  // terminal mode - daemon 作为父进程，输出到终端窗口
  if (process.platform !== "darwin") {
    throw new Error("launchAgent with terminal mode is only supported on macOS Terminal.app");
  }

  const subscriberIds = [];
  for (let i = 0; i < count; i += 1) {
    const defaultNick = normalizedAgent;
    const nick = count > 1 ? `${nickname || defaultNick}-${i + 1}` : (nickname || "");
    // eslint-disable-next-line no-await-in-loop
    const result = await spawnManagedTerminalAgent(
      projectRoot,
      normalizedAgent,
      nick,
      processManager,
      extraArgs,
      extraEnvPrefix,
      launchScope,
      terminalApp
    );
    if (result.subscriberId) subscriberIds.push(result.subscriberId);
  }

  return { mode: "terminal", launchScope, subscriberIds };
}

function normalizeAgentType(agentType) {
  if (agentType === "claude-code") return "claude";
  if (agentType === "codex") return "codex";
  if (agentType === "agy" || agentType === "antigravity" || agentType === "agy-cli") return "agy";
  if (agentType === "grok") return "grok";
  if (agentType === "kimi") return "kimi";
  if (agentType === "ucode") return "ucode";
  if (isAcpAgentType(agentType)) return normalizeInternalAgentType(agentType);
  return agentType;
}

function buildResumeArgs(agent, sessionId) {
  if (!sessionId) return [];
  if (agent === "codex") return ["resume", sessionId];
  if (agent === "claude") return ["--session-id", sessionId];
  // Agy resumes by conversation UUID; bin/uagy.js de-duplicates if the same
  // flag is already injected via provider_session_id readback.
  if (agent === "agy") return [`--conversation=${sessionId}`];
  if (agent === "grok") return ["--resume", sessionId];
  // kimi resumes a session by id via `-S, --session <id>`.
  if (agent === "kimi") return ["--session", sessionId];
  if (agent === "ucode") return ["--session-id", sessionId];
  return [];
}

function isActiveAgent(meta) {
  if (!meta || meta.status !== "active") return false;
  if (meta.pid && !isAgentPidAlive(meta.pid)) return false;
  return true;
}

function collectRecoverableAgents(projectRoot, target = "", options = {}) {
  const config = loadConfig(projectRoot);
  const mode = config.launchMode || "terminal";
  const filePath = getUfooPaths(projectRoot).agentsFile;
  const data = loadAgentsData(filePath);
  const entries = Object.entries(data.agents || {});
  const groups = loadRecoveryGroups(projectRoot);
  const associations = new Map(entries.map(([id, meta]) => [id, resolveRecoveryGroup(groups, id, meta)]));

  let targets = entries;
  if (target) {
    if (target.startsWith("group:")) {
      targets = entries.filter(([id]) => associations.get(id).group_id === target.slice(6));
      const group = groups.find((item) => item.group_id === target.slice(6));
      if (group) targets.sort(([a], [b]) => group.members.findIndex((item) => item?.subscriber_id === a) - group.members.findIndex((item) => item?.subscriber_id === b));
    } else if (target.includes(":")) {
      targets = entries.filter(([id]) => id === target);
    } else {
      targets = entries.filter(([id, meta]) =>
        id === target
        || (meta && (meta.nickname === target))
      );
    }
  }

  const recoverableEntries = [];
  const skipped = [];

  if (target && targets.length === 0) {
    return {
      mode,
      data,
      recoverableEntries,
      skipped: [{ id: target, reason: "target not found" }],
    };
  }

  for (const [id, meta] of targets) {
    if (options.internalOnly && !isInternalAgentMeta(meta)) {
      if (target) skipped.push({ id, reason: "non-internal agent" });
      continue;
    }
    if (!meta || (!meta.provider_session_id && !(target && isInternalAgentMeta(meta)))) {
      skipped.push({ id, reason: "no provider session" });
      continue;
    }
    if (isActiveAgent(meta)) {
      skipped.push({ id, reason: "already active" });
      continue;
    }
    const agent = normalizeAgentType(meta.agent_type);
    if (
      agent !== "codex"
      && agent !== "claude"
      && agent !== "agy"
      && agent !== "grok"
      && agent !== "kimi"
      && agent !== "ucode"
      && !isAcpAgentType(agent)
    ) {
      skipped.push({ id, reason: "unsupported agent type" });
      continue;
    }

    const association = associations.get(id);
    const member = groups.find(group => group.group_id === association.group_id)?.members.find(row => row.subscriber_id === id);
    const modelSettings = member?.model_source
      ? { model: member.model, reasoning_effort: member.reasoning_effort, model_provider: member.model_provider } : {};
    recoverableEntries.push({ id, meta, agent, association, modelSettings });
  }

  return {
    mode,
    data,
    recoverableEntries,
    skipped,
  };
}

function getRecoverableAgents(projectRoot, target = "", options = {}) {
  const { mode, recoverableEntries, skipped } = collectRecoverableAgents(projectRoot, target, options);
  const recoverable = recoverableEntries.map((item) => ({
    id: item.id,
    nickname: resolveDisplayNickname(item.meta),
    display_nickname: resolveDisplayNickname(item.meta),
    agent: item.agent,
    sessionId: item.meta.provider_session_id || "",
    launchMode: item.meta.launch_mode || "",
    lastSeen: item.meta.last_seen || "",
    ...item.association,
  }));
  const groups = new Map();
  for (const item of recoverable) {
    if (!item.group_id) continue;
    if (!groups.has(item.group_id)) groups.set(item.group_id, { group_id: item.group_id, template_alias: item.group_template_alias, members: [] });
    groups.get(item.group_id).members.push(item);
  }
  return { ok: true, mode, recoverable, groups: [...groups.values()], skipped };
}

async function resumeAgents(projectRoot, target = "", processManager = null, options = {}) {
  const { mode, recoverableEntries, skipped } = collectRecoverableAgents(projectRoot, target, options);

  if (recoverableEntries.length === 0) {
    return { ok: true, resumed: [], skipped };
  }

  const resumed = [];
  for (const item of recoverableEntries) {
    const nickname = resolveDisplayNickname(item.meta);
    const sessionId = item.meta.provider_session_id;
    const internal = options.internalOnly || isInternalAgentMeta(item.meta) || mode === "internal";
    const args = buildGroupModelArgs(item.agent, item.modelSettings);
    // Internal Claude resumes through the SDK using UFOO_PROVIDER_SESSION_ID.
    if (!(internal && item.agent === "claude")) args.push(...buildResumeArgs(item.agent, sessionId));
    let reused = false;
    let resumedId = item.id;
    if (internal) {
      // Internal agents have no terminal/pane to reattach. Start a fresh
      // daemon-managed runner and replace the old recoverable registration.
      // eslint-disable-next-line no-await-in-loop
      const priorPermissionMode = String(item.meta.permission_mode || "").trim();
      const priorModelProvider = String(item.meta.model_provider || "").trim();
      const priorModel = String(item.meta.model || "").trim();
      const priorThinking = String(item.meta.thinking_level || "").trim();
      const groupModelEnv = buildGroupModelEnv(item.agent, item.modelSettings);
      const launchResult = await spawnInternalAgent(
        projectRoot,
        item.agent,
        1,
        nickname,
        processManager,
        {
          UFOO_SKIP_SESSION_RESOLVE: "1",
          ...groupModelEnv,
          ...(priorModelProvider ? { UFOO_MODEL_PROVIDER: priorModelProvider } : {}),
          ...(!groupModelEnv.UFOO_AGENT_MODEL && priorModel ? { UFOO_AGENT_MODEL: priorModel } : {}),
          ...(priorThinking ? { UFOO_AGENT_THINKING: priorThinking } : {}),
          ...(priorPermissionMode ? { UFOO_PERMISSION_MODE: priorPermissionMode } : {}),
        },
        args,
        {
          replaceAgentId: item.id,
          providerSessionId: sessionId,
          modelProvider: priorModelProvider,
          permissionMode: priorPermissionMode,
          groupId: item.association.group_id || item.meta.group_id || "",
        }
      );
      resumedId = launchResult.subscriberIds && launchResult.subscriberIds[0]
        ? launchResult.subscriberIds[0]
        : item.id;
      associateAgentWithGroup(projectRoot, resumedId, item.association);
      recordGroupMemberResume(projectRoot, item.association, item.id, resumedId);
    } else {
      reused = await tryReuseTerminal(projectRoot, item.id, item.meta, item.agent, sessionId, item.modelSettings);
      if (!reused) {
        const envPrefix = "UFOO_SKIP_SESSION_RESOLVE=1";
        if (mode === "tmux") {
          // eslint-disable-next-line no-await-in-loop
          await spawnTmuxWindow(projectRoot, item.agent, nickname, args, envPrefix);
        } else {
          // eslint-disable-next-line no-await-in-loop
          await spawnManagedTerminalAgent(projectRoot, item.agent, nickname, processManager, args, envPrefix);
        }
      }
    }
    resumed.push({
      id: resumedId,
      previous_id: resumedId === item.id ? undefined : item.id,
      nickname,
      agent: item.agent,
      sessionId,
      reused,
      ...item.association,
    });
  }

  return { ok: true, resumed, skipped };
}

async function closeAgent(projectRoot, agentId) {
  const resolvedId = resolveAgentId(projectRoot, agentId);
  const busPath = getUfooPaths(projectRoot).agentsFile;
  let pid = 0;
  let launchMode = "";
  let tty = "";
  let terminalApp = "";
  let tmuxPane = "";
  let meta = null;
  let found = false;
  try {
    const bus = loadAgentsData(busPath);
    const entry = bus.agents?.[resolvedId];
    if (entry) {
      found = true;
      meta = entry;
      const parsedPid = Number.parseInt(entry.pid, 10);
      pid = Number.isFinite(parsedPid) && parsedPid > 0 ? parsedPid : 0;
      launchMode = entry.launch_mode || "";
      tty = entry.tty || "";
      terminalApp = entry.terminal_app || "";
      tmuxPane = entry.tmux_pane || "";
    }
  } catch {
    found = false;
  }

  if (!found) {
    return { ok: true, already_stopped: true, resolved_agent_id: resolvedId };
  }

  const adapterRouter = createTerminalAdapterRouter();
  const adapter = adapterRouter.getAdapter({ launchMode, agentId: resolvedId, meta });
  const canCloseWindow = process.platform === "darwin"
    && Boolean(adapter.capabilities.supportsWindowClose)
    && Boolean(tty);

  // Close process first for faster state transition in chat.
  let sentSignal = false;
  let killErr = null;
  if (pid > 0) {
    try {
      process.kill(pid, "SIGTERM");
      sentSignal = true;
    } catch (err) {
      killErr = err || null;
      sentSignal = false;
    }
  }

  const pidGone = pid > 0 && !sentSignal && !isAgentPidAlive(pid);
  if (sentSignal || pid === 0 || pidGone) {
    markAgentInactive(projectRoot, resolvedId);
  }

  if (canCloseWindow) {
    // Complete the bounded cleanup before returning; detached attempts can
    // outlive their project runtime and use stale terminal/agent metadata.
    await closeTerminalWindowByTty(tty, terminalApp).catch(() => false);
  }

  // Tmux pane cleanup: kill the pane after sending SIGTERM to the process.
  if (launchMode === "tmux" && tmuxPane) {
    try {
      spawnSync("tmux", ["kill-pane", "-t", tmuxPane], { stdio: "ignore", timeout: 3000 });
    } catch {
      // ignore - pane may already be gone
    }
  }

  if (sentSignal) {
    return { ok: true, resolved_agent_id: resolvedId };
  }
  if (pid === 0 || pidGone) {
    return { ok: true, already_stopped: true, resolved_agent_id: resolvedId };
  }
  const reason = killErr && killErr.message
    ? killErr.message
    : "failed to stop process";
  return {
    ok: false,
    error: reason,
    resolved_agent_id: resolvedId,
  };
}

module.exports = {
  launchAgent,
  closeAgent,
  getRecoverableAgents,
  resumeAgents,
  __private: {
    resolveConfiguredLaunchMode,
    resolveHostLaunchContext,
    resolveNativeTerminalApp,
    normalizeLaunchAgent,
    toBusAgentType,
    toTerminalBinary,
    toTmuxBinary,
    buildResumeArgs,
    runAppleScript,
  },
};
