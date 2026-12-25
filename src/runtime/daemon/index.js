const { resolveRequestProjectRoot } = require("../projects/registry");
const fs = require("fs");
const path = require("path");
const net = require("net");
const { spawn, spawnSync } = require("child_process");
const { launchAgent, closeAgent, getRecoverableAgents, resumeAgents } = require("./ops");
const { buildStatus } = require("./status");
const EventBus = require("../../coordination/bus");
const { AgentProcessManager } = require("./agentProcessManager");
const NicknameManager = require("../../coordination/bus/nickname");
const { generateInstanceId } = require("../../coordination/bus/utils");
const { createDaemonIpcServer } = require("./ipcServer");
const { IPC_REQUEST_TYPES, IPC_RESPONSE_TYPES, BUS_STATUS_PHASES } = require("../contracts/eventContract");
const { getUfooPaths } = require("../../coordination/state/paths");
const { loadAgentsData } = require("../../coordination/state/agentsStore");
const { isInternalAgentMeta } = require("../contracts/agentMode");
const {
  upsertProjectRuntime,
  markProjectDormant,
  markProjectStopped,
} = require("../projects");
const { scheduleProviderSessionResolve, resolveSessionFromFile, persistProviderSession, loadProviderSessionCache } = require("./providerSessions");
const { createTerminalAdapterRouter } = require("../terminal/adapterRouter");
const { createDaemonCronController } = require("./cronOps");
const { createGroupOrchestrator } = require("./groupOrchestrator");
const { createGroupRoundCoordinator } = require("./groupRoundCoordinator");
const { DeliveryScheduler } = require("./deliveryScheduler");
const { normalizeFormat, renderGroupDiagramFromTemplate, renderGroupDiagramFromRuntime } = require("../../orchestration/groups/diagram");
const { handlePromptRequest } = require("./promptRequest");
const { recordAgentReport } = require("./reporting");
const { startBusBridge } = require("./busBridge");
const { createAgentHost } = require("./agentHost");
const { isGlobalControllerProjectRoot } = require("../projects");
const {
  assignSoloRoleToExistingAgent,
  resolveSoloPromptProfile,
  buildSoloBootstrap,
  prepareSoloUcodeBootstrap,
  persistSoloRoleMetadata,
  buildSoloBootstrapFingerprint,
  rollbackLaunchAfterRoleAssignmentFailure,
} = require("./soloBootstrap");
const {
  resolveDisplayNickname,
  checkAndCleanupNickname,
} = require("./nicknameScope");
const { resolveNodeExecutable, resolveNodeSystemCaArgs } = require("../process/nodeExecutable");
const {
  createProjectRuntimeControlPlane,
} = require("./projectRuntimeControlPlane");
const { createProjectContext } = require("./projectContext");
const { createProjectRuntime } = require("./projectRuntime");
const { createChangeReviewService } = require("./changeReview");
const { createReviewCommitService } = require("./reviewCommit");
const { registerDaemonRuntimeLifecycle } = require("./processLifecycle");
const {
  createManagedProjectRuntimeGateway,
} = require("./projectRuntimeGateway");
const {
  loadConfig,
  normalizeDaemonTopology,
  normalizeMcpPort,
} = require("../../config");

const PROJECT_RUNTIME_HEARTBEAT_MS = 10 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeBusAgentType(agentType = "") {
  const value = String(agentType || "").trim().toLowerCase();
  if (!value) return "claude-code";
  if (value === "cursor") return "cursor";
  if (value === "codex") return "codex";
  if (value === "claude" || value === "claude-code") return "claude-code";
  if (value === "agy" || value === "antigravity") return "agy";
  if (value === "grok" || value === "ugrok" || value === "grok-build" || value === "xai") return "grok";
  if (value === "kimi" || value === "kimi-cli" || value === "kimi-code") return "kimi";
  if (value === "ucode") return "ucode";
  return value;
}

function normalizeLaunchAgent(agent = "") {
  const value = String(agent || "").trim().toLowerCase();
  if (value === "codex") return "codex";
  if (value === "claude" || value === "claude-code") return "claude";
  if (value === "agy" || value === "antigravity") return "agy";
  if (value === "grok" || value === "ugrok" || value === "grok-build" || value === "xai") return "grok";
  if (value === "kimi" || value === "kimi-cli" || value === "kimi-code") return "kimi";
  if (value === "ucode") return "ucode";
  return "";
}

async function renameSpawnedAgent(projectRoot, agentType, nickname, startIso) {
  if (!nickname) return null;
  const busPath = getUfooPaths(projectRoot).agentsFile;
  const targetType = normalizeBusAgentType(agentType);
  const deadline = Date.now() + 10000;
  const eventBus = new EventBus(projectRoot);
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const bus = loadAgentsData(busPath);
      let entries = Object.entries(bus.agents || {})
        .filter(([, meta]) => meta && meta.agent_type === targetType && meta.status === "active");
      if (startIso) {
        entries = entries.filter(([, meta]) => (meta.joined_at || "") >= startIso);
      }
      if (entries.length === 0) {
        await sleep(200);
        continue;
      }
      let candidates = entries.filter(([, meta]) => !resolveDisplayNickname(meta));
      if (candidates.length === 0) candidates = entries;
      candidates.sort((a, b) => (a[1].joined_at || "").localeCompare(b[1].joined_at || ""));
      const [agentId] = candidates[candidates.length - 1];
      await eventBus.rename(agentId, nickname, "ufoo-agent");
      return { ok: true, agent_id: agentId, nickname };
    } catch (err) {
      lastError = err && err.message ? err.message : String(err || "rename failed");
      // ignore and retry
    }
    await sleep(200);
  }
  return { ok: false, nickname, error: lastError || "rename timeout" };
}

function pickLaunchSubscriber(projectRoot, launchResult = {}, fallbackTarget = "") {
  if (launchResult && Array.isArray(launchResult.subscriber_ids) && launchResult.subscriber_ids.length > 0) {
    return String(launchResult.subscriber_ids[0] || "").trim();
  }
  if (launchResult && launchResult.agent_id) {
    return String(launchResult.agent_id || "").trim();
  }
  return String(fallbackTarget || "").trim();
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function socketPath(projectRoot) {
  return getUfooPaths(projectRoot).ufooSock;
}

function pidPath(projectRoot) {
  return getUfooPaths(projectRoot).ufooDaemonPid;
}

function logPath(projectRoot) {
  return getUfooPaths(projectRoot).ufooDaemonLog;
}

function appendControlLog(projectRoot, msg) {
  try {
    ensureDir(path.dirname(logPath(projectRoot)));
    fs.appendFileSync(logPath(projectRoot), `[daemon-control] ${new Date().toISOString()} ${msg}\n`);
  } catch {
    // ignore control logging errors
  }
}

function writePid(projectRoot) {
  fs.writeFileSync(pidPath(projectRoot), String(process.pid));
}

function readPid(projectRoot) {
  try {
    return parseInt(fs.readFileSync(pidPath(projectRoot), "utf8"), 10);
  } catch {
    return null;
  }
}

function checkPid(pid) {
  if (!Number.isFinite(pid) || pid <= 0) {
    return { alive: false, uncertain: false };
  }
  try {
    process.kill(pid, 0);
    return { alive: true, uncertain: false };
  } catch (err) {
    if (err && err.code === "EPERM") {
      return { alive: true, uncertain: true };
    }
    return { alive: false, uncertain: false };
  }
}

function pidAlive(pid) {
  return checkPid(pid).alive;
}

function readProcessArgs(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return "";
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "args="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res && res.error) {
      if (res.error.code === "EPERM") return "__EPERM__";
      return "";
    }
    if (res && res.status === 0) {
      return String(res.stdout || "").trim();
    }
  } catch {
    // ignore
  }
  return "";
}

function readProcessCwd(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return "";
  try {
    const res = spawnSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!res || res.status !== 0 || !res.stdout) return "";
    for (const line of String(res.stdout || "").split(/\r?\n/)) {
      if (line.startsWith("n")) return line.slice(1);
    }
  } catch {
    // ignore
  }
  return "";
}

function sameProjectRoot(a, b) {
  if (!a || !b) return false;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function matchesDaemonArgs(text) {
  const lower = typeof text === "string" ? text.toLowerCase() : "";
  if (/\bufoo\s+daemon\s+(--start|start)\b/.test(lower)) return true;
  if (/\bufoo\.js\s+daemon\s+(--start|start)\b/.test(lower)) return true;
  if (lower.includes("/src/runtime/daemon/run.js")) return true;
  return false;
}

function isLikelyDaemonProcess(pid) {
  const args = readProcessArgs(pid);
  if (!args || args === "__EPERM__") return null;
  return matchesDaemonArgs(args);
}

function isPidFileDaemonForProject(projectRoot, pid, socketOwnerPids = new Set()) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (socketOwnerPids.has(pid)) return true;
  if (looksLikeRunningDaemon(projectRoot, pid)) return true;
  if (isLikelyDaemonProcess(pid) !== true) return false;
  const cwd = readProcessCwd(pid);
  return sameProjectRoot(cwd, projectRoot);
}

function socketOwnerDaemonPids(projectRoot) {
  const sock = socketPath(projectRoot);
  const out = new Set();
  try {
    const res = spawnSync("lsof", ["-nP", "-U"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!res || res.status !== 0 || !res.stdout) return [];
    for (const line of String(res.stdout || "").split(/\r?\n/)) {
      if (!line.includes(sock)) continue;
      const parts = line.trim().split(/\s+/);
      const pid = parseInt(parts[1], 10);
      if (!Number.isFinite(pid) || pid <= 0) continue;
      if (isLikelyDaemonProcess(pid) === true) out.add(pid);
    }
  } catch {
    // ignore lsof failures; pid file fallback still applies
  }
  return Array.from(out);
}

function findAllProjectDaemonPids(projectRoot) {
  const out = new Set();
  try {
    const res = spawnSync("ps", ["-eo", "pid,args"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!res || res.status !== 0 || !res.stdout) return [];
    for (const line of String(res.stdout || "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!matchesDaemonArgs(trimmed)) continue;
      const pid = parseInt(trimmed.split(/\s+/)[0], 10);
      if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) continue;
      const cwd = readProcessCwd(pid);
      if (cwd && sameProjectRoot(cwd, projectRoot)) {
        out.add(pid);
      }
    }
  } catch {
    // ignore ps failures
  }
  return Array.from(out);
}

function looksLikeRunningDaemon(projectRoot, pid) {
  const state = checkPid(pid);
  if (!state.alive) return false;
  const sock = socketPath(projectRoot);
  if (!fs.existsSync(sock)) return false;
  try {
    const stat = fs.statSync(sock);
    if (!stat.isSocket()) return false;
  } catch {
    return false;
  }
  const procMatch = isLikelyDaemonProcess(pid);
  if (procMatch === true) return true;
  if (procMatch === false) return false;
  if (!state.uncertain) return true;
  const recordedPid = readPid(projectRoot);
  return recordedPid === pid && fs.existsSync(sock);
}

function isRunning(projectRoot) {
  const pid = readPid(projectRoot);
  if (!pid) return false;
  return looksLikeRunningDaemon(projectRoot, pid);
}

function cleanupStaleState(projectRoot) {
  try {
    fs.unlinkSync(pidPath(projectRoot));
  } catch {
    // ignore
  }
  removeSocket(projectRoot);
}

function removePidIfOwned(projectRoot, expectedPid = process.pid) {
  const pid = readPid(projectRoot);
  if (pid !== expectedPid) return;
  try {
    fs.unlinkSync(pidPath(projectRoot));
  } catch {
    // ignore cleanup errors
  }
}

function removeSocket(projectRoot) {
  const sock = socketPath(projectRoot);
  if (fs.existsSync(sock)) fs.unlinkSync(sock);
}

function connectProjectSocket(sockPath, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let timeoutHandle = null;
    const client = net.createConnection(sockPath, () => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      resolve(client);
    });
    client.on("error", (err) => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      reject(err);
    });
    timeoutHandle = setTimeout(() => {
      const err = new Error(`connect timeout after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      try {
        client.destroy(err);
      } catch {
        // ignore
      }
      reject(err);
    }, timeoutMs);
    if (typeof timeoutHandle.unref === "function") timeoutHandle.unref();
  });
}

async function connectProjectSocketWithRetry(sockPath, retries = 25, delayMs = 200, timeoutMs = 8000) {
  for (let i = 0; i < retries; i += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await connectProjectSocket(sockPath, timeoutMs);
    } catch {
      // eslint-disable-next-line no-await-in-loop
      await sleep(delayMs);
    }
  }
  return null;
}

async function sendPromptRequestToProject(targetProjectRoot, payload, timeoutMs = 12000) {
  const sock = socketPath(targetProjectRoot);
  const client = await connectProjectSocketWithRetry(sock, 25, 200, 8000);
  if (!client) {
    return { ok: false, error: "Failed to connect target project daemon" };
  }

  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        client.destroy();
      } catch {
        // ignore
      }
      resolve({ ok: false, error: "Target project daemon request timeout" });
    }, timeoutMs);
    if (typeof timeout.unref === "function") timeout.unref();

    const cleanup = () => {
      clearTimeout(timeout);
      client.removeAllListeners();
      try {
        client.end();
      } catch {
        // ignore
      }
    };

    client.on("data", (data) => {
      buffer += data.toString("utf8");
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg = null;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === IPC_RESPONSE_TYPES.RESPONSE) {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            ok: true,
            payload: msg.data || {},
            opsResults: msg.opsResults || [],
          });
          return;
        }
        if (msg.type === IPC_RESPONSE_TYPES.ERROR) {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            ok: false,
            error: msg.error || "Target project daemon error",
          });
          return;
        }
      }
    });

    client.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: false, error: err && err.message ? err.message : "Target project daemon error" });
    });

    client.write(`${JSON.stringify(payload)}\n`);
  });
}

function parseJsonLines(buffer) {
  const lines = buffer.split(/\r?\n/).filter(Boolean);
  const items = [];
  for (const line of lines) {
    try {
      items.push(JSON.parse(line));
    } catch {
      // ignore
    }
  }
  return items;
}

function readBus(projectRoot) {
  const busPath = getUfooPaths(projectRoot).agentsFile;
  try {
    return loadAgentsData(busPath);
  } catch {
    return null;
  }
}

function listSubscribers(projectRoot, agentType) {
  const bus = readBus(projectRoot);
  if (!bus) return [];
  return Object.entries(bus.agents || {})
    .filter(([, meta]) => meta && meta.agent_type === agentType)
    .map(([id]) => id);
}

async function waitForNewSubscriber(projectRoot, agentType, existing, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const current = listSubscribers(projectRoot, agentType);
    const diff = current.find((id) => !existing.includes(id));
    if (diff) return diff;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

function resolveSubscriberNickname(projectRoot, subscriberId) {
  if (!subscriberId) return "";
  try {
    const busPath = getUfooPaths(projectRoot).agentsFile;
    const bus = loadAgentsData(busPath);
    return resolveDisplayNickname(bus.agents?.[subscriberId] || {});
  } catch {
    return "";
  }
}

async function handleOps(projectRoot, ops = [], processManager = null, runtimeServices = {}) {
  const providerSessions = runtimeServices.providerSessions || null;
  const sessionResolveHandles = runtimeServices.sessionResolveHandles || new Map();
  const daemonCronController = runtimeServices.cronController || null;
  const results = [];
  for (const op of ops) {
    if (op.action === "launch") {
      const count = op.count || 1;
      const agent = normalizeLaunchAgent(op.agent);
      if (!agent) {
        results.push({
          action: "launch",
          ok: false,
          count,
          error: `unsupported launch agent: ${op.agent || "unknown"}`,
        });
        continue;
      }
      const requestedNickname = String(op.nickname || "").trim();
      const nickname = requestedNickname;
      const startTime = new Date(Date.now() - 1000);
      const startIso = startTime.toISOString();
      if (nickname && count > 1) {
        results.push({
          action: "launch",
          ok: false,
          agent,
          count,
          error: "nickname requires count=1",
        });
        continue;
      }
      try {
        // Check for existing agent with same nickname
        const { existing, cleaned } = checkAndCleanupNickname(projectRoot, nickname, { agentType: agent });
        if (existing) {
          if (op.internal_only || runtimeServices.internalOnly) {
            const meta = loadAgentsData(getUfooPaths(projectRoot).agentsFile).agents[existing];
            if (!isInternalAgentMeta(meta)) {
              results.push({ action: "launch", ok: false, agent, error: "nickname belongs to a non-internal agent; choose another nickname" });
              continue;
            }
          }
          // Agent with this nickname already exists and is active
          results.push({
            action: "launch",
            ok: true,
            agent,
            count,
            nickname: nickname || undefined,
            agent_id: existing,
            skipped: true,
            cleaned: Boolean(cleaned),
            message: `Agent '${nickname}' already exists`,
          });
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        const launchResult = await launchAgent(projectRoot, agent, count, nickname, processManager, {
          internalOnly: op.internal_only === true || runtimeServices.internalOnly === true,
          launchScope: op.launch_scope || "",
          terminalApp: op.terminal_app || "",
          tmuxTarget: op.tmux_target || op.tmuxTarget || "",
          tmuxPane: op.tmux_pane || op.tmuxPane || "",
          tmuxSession: op.tmux_session || op.tmuxSession || "",
          tmuxLayoutContext:
            op.tmux_layout_context && typeof op.tmux_layout_context === "object"
              ? op.tmux_layout_context
              : ((op.tmuxLayoutContext && typeof op.tmuxLayoutContext === "object")
                ? op.tmuxLayoutContext
                : null),
          extraEnv:
            op.extra_env && typeof op.extra_env === "object"
              ? op.extra_env
              : ((op.extraEnv && typeof op.extraEnv === "object") ? op.extraEnv : null),
          extraArgs:
            Array.isArray(op.extra_args) ? op.extra_args
              : (Array.isArray(op.extraArgs) ? op.extraArgs : []),
          hostInjectSock: op.host_inject_sock || op.hostInjectSock || "",
          hostDaemonSock: op.host_daemon_sock || op.hostDaemonSock || "",
          hostName: op.host_name || op.hostName || "",
          hostSessionId: op.host_session_id || op.hostSessionId || "",
          hostCapabilities:
            (op.host_capabilities && typeof op.host_capabilities === "object")
            ? op.host_capabilities
            : ((op.hostCapabilities && typeof op.hostCapabilities === "object")
              ? op.hostCapabilities
              : null),
          requireActivityMonitor:
            op.require_activity_monitor === true || op.requireActivityMonitor === true,
        });
        if (launchResult.mode === "internal" && launchResult.subscriberIds && launchResult.subscriberIds.length > 0) {
          const sessionResolveAgentType = agent === "codex"
            ? "codex"
            : (agent === "claude" ? "claude-code" : "");
          for (const subscriberId of launchResult.subscriberIds) {
            if (!sessionResolveAgentType) continue;
            const sessionResolveHandle = scheduleProviderSessionResolve({
              projectRoot,
              subscriberId,
              agentType: sessionResolveAgentType,
              agentCwd: projectRoot,
              onResolved: (id, resolved) => {
                if (providerSessions) {
                  providerSessions.set(id, {
                    sessionId: resolved.sessionId,
                    source: resolved.source || "",
                    updated_at: new Date().toISOString(),
                  });
                }
                sessionResolveHandles.delete(id);
              },
            });
            if (sessionResolveHandle) {
              sessionResolveHandles.set(subscriberId, sessionResolveHandle);
            }
          }
        }
        results.push({
          action: "launch",
          mode: launchResult.mode,
          ok: true,
          agent,
          count,
          nickname: nickname || undefined,
          launch_scope: launchResult.launchScope || undefined,
          subscriber_ids: Array.isArray(launchResult.subscriberIds) ? launchResult.subscriberIds.slice() : [],
        });
        if (nickname) {
          // eslint-disable-next-line no-await-in-loop
          const renameResult = await renameSpawnedAgent(projectRoot, agent, nickname, startIso);
          if (renameResult) {
            results.push({ action: "rename", ...renameResult });
          }
        }
      } catch (err) {
        results.push({ action: "launch", ok: false, agent, count, error: err.message });
      }
    } else if (op.action === "close") {
      const closeResult = await closeAgent(projectRoot, op.agent_id);
      const normalizedClose = closeResult && typeof closeResult === "object"
        ? closeResult
        : { ok: Boolean(closeResult) };
      results.push({
        action: "close",
        agent_id: op.agent_id,
        ...normalizedClose,
      });
    } else if (op.action === "rename") {
      const agentId = op.agent_id || "";
      const requestedNickname = String(op.nickname || "").trim();
      let nickname = "";
      if (!agentId || !requestedNickname) {
        results.push({
          action: "rename",
          ok: false,
          agent_id: agentId,
          nickname: requestedNickname,
          error: "rename requires agent_id and nickname",
        });
        continue;
      }
      try {
        const eventBus = new EventBus(projectRoot);
        eventBus.ensureBus();
        eventBus.loadBusData();
        let targetId = agentId;
        if (!eventBus.busData?.agents?.[targetId]) {
          const nicknameManager = new NicknameManager(eventBus.busData || { agents: {} });
          const resolved = nicknameManager.resolveNickname(agentId);
          if (resolved) targetId = resolved;
        }
        if (!eventBus.busData?.agents?.[targetId]) {
          results.push({
            action: "rename",
            ok: false,
            agent_id: agentId,
            nickname: requestedNickname,
            error: `agent not found: ${agentId}`,
          });
          continue;
        }
        nickname = requestedNickname;
        const result = await eventBus.rename(targetId, nickname, "ufoo-agent");
        results.push({
          action: "rename",
          ok: true,
          agent_id: result.subscriber,
          nickname: result.newNickname,
          old_nickname: result.oldNickname,
        });
      } catch (err) {
        results.push({
          action: "rename",
          ok: false,
          agent_id: agentId,
          nickname: nickname || requestedNickname,
          error: err && err.message ? err.message : String(err || "rename failed"),
        });
      }
    } else if (op.action === "role") {
      const roleTarget = String(op.target || op.agent_id || "").trim();
      const roleProfile = String(op.prompt_profile || op.profile || "").trim();
      if (!roleTarget || !roleProfile) {
        results.push({
          action: "role",
          ok: false,
          error: "role requires target and prompt_profile",
        });
        continue;
      }
      try {
        const roleResult = await assignSoloRoleToExistingAgent(projectRoot, roleTarget, roleProfile, {
          bootstrapOptions: {
            timeoutMs: 15000,
            retryDelayMs: 250,
            protectionMs: 3000,
            workingGraceMs: 10000,
          },
        });
        results.push({
          action: "role",
          ok: roleResult.ok !== false,
          target: roleTarget,
          prompt_profile: roleProfile,
          resolved_profile: roleResult.resolved_profile || "",
          skipped: roleResult.skipped || false,
          error: roleResult.error || "",
        });
      } catch (err) {
        results.push({
          action: "role",
          ok: false,
          target: roleTarget,
          prompt_profile: roleProfile,
          error: err && err.message ? err.message : String(err || "role assignment failed"),
        });
      }
    } else if (op.action === "cron") {
      if (!daemonCronController) {
        results.push({
          action: "cron",
          ok: false,
          error: "cron controller unavailable",
        });
        continue;
      }
      try {
        const result = daemonCronController.handleCronOp(op);
        results.push(result);
      } catch (err) {
        results.push({
          action: "cron",
          ok: false,
          error: err && err.message ? err.message : String(err || "cron failed"),
        });
      }
    }
  }
  return results;
}

async function dispatchMessages(projectRoot, dispatch = [], { strict = false } = {}) {
  const eventBus = new EventBus(projectRoot);
  const receipts = [];
  // Always use "ufoo-agent" as the publisher for daemon messages
  const defaultPublisher = "ufoo-agent";
  const resolveDispatchTarget = (target) => {
    if (target && typeof target === "object") return target;
    const raw = String(target || "").trim();
    if (!raw || raw === "broadcast") return raw;
    try {
      eventBus.ensureBus();
      eventBus.loadBusData();
      const agents = eventBus.busData && eventBus.busData.agents && typeof eventBus.busData.agents === "object"
        ? eventBus.busData.agents
        : {};
      if (agents[raw]) return raw;

      for (const [id, meta] of Object.entries(agents)) {
        if (meta?.status === "active" && meta.nickname === raw) return id;
      }

      if (eventBus.messageManager && eventBus.messageManager.resolveTarget(raw).length > 0) {
        return raw;
      }
    } catch {
      // Fall through to the original target; send will surface/log the failure below.
    }
    return raw;
  };
  for (const item of dispatch) {
    if (!item || !item.target || !item.message) continue;
    const pub = item.publisher || defaultPublisher;
    const target = resolveDispatchTarget(item.target);
    const sendOptions = {
      injectionMode: item.injection_mode,
      source: item.source,
      ...(item.task_id ? { taskId: item.task_id } : {}),
      data: { ...(item.runtime_context && { runtime_context: item.runtime_context }), ...(item.dispatch_id && { dispatch_id: item.dispatch_id }) },
    };
    try {
      if (target === "broadcast") {
        receipts.push({ ok: true, ...await eventBus.broadcast(item.message, pub, sendOptions) });
      } else {
        receipts.push({ ok: true, ...await eventBus.send(target, item.message, pub, sendOptions) });
      }
    } catch (err) {
      appendControlLog(
        projectRoot,
        `dispatch failed target=${JSON.stringify(item.target)} resolved=${JSON.stringify(target)} error=${err && err.message ? err.message : String(err)}`
      );
      if (strict) { err.receipts = receipts; throw err; }
    }
  }
  return receipts;
}

function startDaemon({
  projectRoot,
  provider,
  model,
  resumeMode = "auto",
  daemonTopology = "project",
  runtimeGeneration = 1,
  globalRuntimeRouter = null,
  beforeCleanup = null,
  manageProcessState = true,
  listenProjectSocket = true,
  registrySocketPath = "",
}) {
  const paths = getUfooPaths(projectRoot);
  if (!fs.existsSync(paths.ufooDir)) {
    throw new Error("Missing .ufoo. Run: ufoo init");
  }

  const runDir = paths.runDir;
  ensureDir(runDir);

  const lockFile = path.join(runDir, "daemon.lock");
  let lockFd;
  let recoveredStaleLock = false;
  if (manageProcessState) {
    // 文件锁机制：防止多个 daemon 同时启动
    try {
      // 尝试独占方式打开锁文件（如果已存在且被锁定则失败）
      lockFd = fs.openSync(lockFile, "wx");
      fs.writeSync(lockFd, `${process.pid}\n`);
    } catch (err) {
      if (err.code === "EEXIST") {
        // 锁文件已存在，检查是否仍有效
        let existingPid = null;
        try {
          const raw = fs.readFileSync(lockFile, "utf8").trim();
          const parsed = parseInt(raw, 10);
          if (Number.isFinite(parsed) && parsed > 0) {
            existingPid = parsed;
          }
        } catch {
          // ignore malformed lock file and treat as stale
        }

        let lockHeld = false;
        if (existingPid) {
          lockHeld = looksLikeRunningDaemon(projectRoot, existingPid);
        }

        if (lockHeld) {
          throw new Error(`Daemon already running with PID ${existingPid}`);
        }

        // 进程已死或锁文件损坏，清理旧锁后重试
        try {
          fs.unlinkSync(lockFile);
          recoveredStaleLock = true;
        } catch (unlinkErr) {
          throw new Error(`Failed to remove stale daemon lock: ${unlinkErr.message}`);
        }
        try {
          lockFd = fs.openSync(lockFile, "wx");
          fs.writeSync(lockFd, `${process.pid}\n`);
        } catch (retryErr) {
          throw new Error(`Failed to acquire daemon lock: ${retryErr.message}`);
        }
      } else {
        throw err;
      }
    }
  }

  if (listenProjectSocket) removeSocket(projectRoot);
  if (manageProcessState) writePid(projectRoot);

  const logFile = fs.createWriteStream(logPath(projectRoot), { flags: "a" });
  logFile.on("error", () => {});
  const formatLogLine = (msg) => `[daemon] ${new Date().toISOString()} ${msg}\n`;
  const log = (msg) => {
    logFile.write(formatLogLine(msg));
  };
  const logSync = (msg) => {
    const line = formatLogLine(msg);
    try {
      fs.appendFileSync(logPath(projectRoot), line);
    } catch {
      try {
        logFile.write(line);
      } catch {
        // ignore fatal logging errors
      }
    }
  };
  const runtimeConfig = loadConfig(projectRoot);
  const runtimeContext = createProjectContext({
    projectRoot,
    config: {
      ...runtimeConfig,
      daemonTopology: normalizeDaemonTopology(
        daemonTopology || process.env.UFOO_DAEMON_TOPOLOGY || runtimeConfig.daemonTopology
      ),
    },
    provider,
    model,
    runtimeGeneration,
  });
  const projectRuntime = createProjectRuntime(runtimeContext);
  void projectRuntime.activate();
  const formatFatalReason = (err) => {
    if (!err) return "unknown";
    if (err instanceof Error) return err.stack || err.message;
    return String(err);
  };
  const publishProjectRuntime = (status = "running") => {
    if (isGlobalControllerProjectRoot(projectRoot)) {
      return;
    }
    try {
      upsertProjectRuntime({
        projectRoot,
        daemonPid: process.pid,
        socketPath: registrySocketPath || socketPath(projectRoot),
        status,
        lastSeen: new Date().toISOString(),
      });
    } catch (err) {
      log(`project runtime update failed (${status}): ${err.message || err}`);
    }
  };

  // 创建进程管理器 - daemon 作为父进程监控所有 internal agents
  const processManager = projectRuntime.own(
    "processManager",
    new AgentProcessManager(projectRoot)
  );
  log(`Process manager initialized`);

  // Provider session cache (in-memory)
  const providerSessions = projectRuntime.own(
    "providerSessions",
    loadProviderSessionCache(projectRoot)
  );
  const sessionResolveHandles = projectRuntime.own(
    "sessionResolveHandles",
    new Map()
  );
  const runtimeServices = {
    providerSessions,
    sessionResolveHandles,
    cronController: null,
    groupOrchestrator: null,
  };
  const handleRuntimeOps = async (root, ops, manager = processManager) => handleOps(root, ops, manager, runtimeServices);
  let mainAgentHost = null;
  const resolveHeartbeatSessionId = (task = {}) => {
    const explicit = String(task.sessionId || "").trim();
    if (explicit) return explicit;
    if (task.missionId && mainAgentHost?.missions) {
      const m = mainAgentHost.missions.get(task.missionId);
      const owner = String(m?.mission?.owner_session_id || "").trim();
      if (owner) return owner;
    }
    const cfg = loadConfig(projectRoot);
    return String(cfg?.agentConversationId || "").trim() || "main-default";
  };
  const daemonCronController = projectRuntime.own("cronController", createDaemonCronController({
    projectRoot,
    isTargetBusy: (target, task) => {
      if (target === "ufoo-agent") {
        if (!mainAgentHost) return false;
        const targetSession = (task?.kind === "heartbeat" || task?.missionId || task?.sessionId)
          ? resolveHeartbeatSessionId(task)
          : "main-schedules";
        const snap = mainAgentHost.snapshot();
        const session = (snap.sessions || []).find((s) => s.sessionId === targetSession);
        return Boolean(session && session.tasks.some((t) => ["queued", "running"].includes(t.status)));
      }
      try {
        const agents = loadAgentsData(getUfooPaths(projectRoot).agentsFile).agents || {};
        const meta = agents[target];
        const act = String(meta?.activity_state || "").trim().toLowerCase();
        return ["working", "running", "starting", "thinking", "busy"].includes(act);
      } catch {
        return false;
      }
    },
    evaluateStopCondition: (task) => {
      if (!task?.missionId || !mainAgentHost?.missions) return { stop: false };
      const res = mainAgentHost.missions.get(task.missionId);
      if (!res?.ok || !res.mission) return { stop: true, reason: "mission_missing" };
      const st = res.mission.status;
      if (["completed", "failed", "cancelled"].includes(st)) {
        return { stop: true, reason: `mission_${st}` };
      }
      if (task.stopWhen === "mission_blocked" && ["needs_you", "paused"].includes(st)) {
        return { stop: true, reason: `mission_${st}` };
      }
      if (["needs_you", "paused"].includes(st)) {
        return { stop: false, skip: true, reason: `mission_${st}` };
      }
      return { stop: false };
    },
    dispatch: async ({ taskId, occurrenceId, target, message, kind, missionId, sessionId, tickCount, maxRuns }) => {
      const bound = missionId ? mainAgentHost?.missions?.get(missionId)?.digest : null;
      if (missionId && bound?.status !== "active") return;
      if (target === "ufoo-agent") {
        if (!mainAgentHost) return;
        const isHeartbeat = kind === "heartbeat" || Boolean(missionId) || Boolean(sessionId);
        const targetSession = isHeartbeat
          ? resolveHeartbeatSessionId({ missionId, sessionId })
          : "main-schedules";
        let finalText = message;
        if (isHeartbeat && missionId && mainAgentHost.missions) {
          const got = mainAgentHost.missions.get(missionId);
          if (got?.ok && got.digest) {
            const d = got.digest;
            const stepSummary = (d.steps || [])
              .filter((s) => ["ready", "running", "verifying", "needs_you"].includes(s.status))
              .map((s) => `- [${s.id}] ${s.title} (${s.status}, retry ${s.retry})`)
              .join("\n");
            finalText = [
              `[Mission Heartbeat · ${missionId} · tick ${tickCount || 1}${maxRuns ? `/${maxRuns}` : ""}] ${d.title} (${d.progress}, status=${d.status})`,
              stepSummary ? `Active/Ready steps:\n${stepSummary}` : "Inspect mission state via manage_mission(operation=\"get\").",
              message,
            ].join("\n\n");
          }
        }
        mainAgentHost.submit({
          requestId: `cron-${require("crypto").createHash("sha256").update(occurrenceId).digest("hex").slice(0, 32)}`,
          text: finalText,
          ...(isHeartbeat ? { runtimeEvent: true } : {}),
          requestMeta: {
            source: isHeartbeat ? "heartbeat" : "cron",
            scheduleId: taskId,
            occurrenceId,
            ...(missionId ? { mission_id: missionId, generation: bound.generation } : {}),
          },
        }, targetSession);
        return;
      }
      await mainAgentHost.management.commands.execute({ commandId: `cron-${require("crypto").createHash("sha256").update(`${occurrenceId}:${target}`).digest("hex").slice(0, 32)}`,
        kind: "cron-delivery", args: { taskId, target, message } }, () => {
          if (missionId) {
            const latest = mainAgentHost.missions.get(missionId)?.digest;
            if (latest?.status !== "active" || latest.generation !== bound.generation) {
              return { ok: false, code: "stale_mission" };
            }
          }
          return dispatchMessages(projectRoot, [{ target, message,
            ...(missionId && { runtime_context: { missionId, missionGeneration: bound.generation } }),
          }], { strict: true });
        });
      log(`cron:${taskId} -> ${target}`);
    },
    log,
  }));
  runtimeServices.cronController = daemonCronController;
  const daemonGroupOrchestrator = projectRuntime.own("groupOrchestrator", createGroupOrchestrator({
    projectRoot,
    handleOps: handleRuntimeOps,
    processManager,
  }));
  runtimeServices.groupOrchestrator = daemonGroupOrchestrator;

  const buildRuntimeStatus = () => ({
    ...buildStatus(projectRoot, {
      cronTasks: daemonCronController ? daemonCronController.listTasks() : [],
    }),
    cron_paused: daemonCronController ? daemonCronController.isGlobalPaused() : false,
    missions: mainAgentHost && mainAgentHost.missions ? mainAgentHost.missions.summarize() : null,
    runtime: projectRuntime.status(),
    agent_runtime: mainAgentHost ? mainAgentHost.snapshot() : null,
    ...(globalRuntimeRouter && typeof globalRuntimeRouter.status === "function"
      ? { global_daemon: globalRuntimeRouter.status() }
      : {}),
  });

  const cleanupInactiveSubscribers = () => {
    try {
      const syncBus = new EventBus(projectRoot);
      syncBus.ensureBus();
      syncBus.loadBusData();
      syncBus.subscriberManager.cleanupInactive();
      syncBus.saveBusData();
    } catch {
      // ignore cleanup errors
    }
  };

  let handleIpcRequest = async () => {};
  const ipcServer = createDaemonIpcServer({
    projectRoot,
    parseJsonLines,
    handleRequest: async (req, socket) => handleIpcRequest(req, socket),
    buildStatus: () => buildRuntimeStatus(),
    cleanupInactive: cleanupInactiveSubscribers,
    log,
  });
  projectRuntime.own("ipcServer", ipcServer);

  const publishAgentReportResult = (entry) => {
    ipcServer.sendToSockets({
      type: IPC_RESPONSE_TYPES.BUS,
      data: {
        event: "controller_report",
        publisher: entry.agent_id,
        message: entry.summary || entry.message || entry.task_id,
        report: entry,
      },
    });
    ipcServer.sendToSockets({
      type: IPC_RESPONSE_TYPES.STATUS,
      data: buildRuntimeStatus(),
    });
  };

  const handleAgentReport = async (report, options = {}) => {
    const source = options.source || report.source || "cli";
    const { entry } = await recordAgentReport({
      projectRoot,
      report: {
        ...report,
        source,
      },
      onStatus: (status) => {
        ipcServer.sendToSockets({
          type: IPC_RESPONSE_TYPES.STATUS,
          data: status,
        });
      },
      log,
    });
    publishAgentReportResult(entry);
    // Management validates the exact task/worker association. Communication
    // eligibility does not depend on who owns the worker's process or pane.
    await mainAgentHost.management.report(entry);
    return entry;
  };

  let groupRoundCoordinator = null;
  const busBridge = startBusBridge(projectRoot, provider, (evt) => {
    ipcServer.sendToSockets({ type: IPC_RESPONSE_TYPES.BUS, data: evt });
    if (groupRoundCoordinator) groupRoundCoordinator.notify();
  }, (status) => {
    ipcServer.sendToSockets({ type: IPC_RESPONSE_TYPES.STATUS, data: status });
  }, () => ipcServer.hasClients(), async (report, meta = {}) => {
    try {
      await handleAgentReport(report || {}, { source: (report && report.source) || "bus" });
    } catch (err) {
      log(`report bus event failed request=${meta.requestId || ""} error=${err.message || String(err)}`);
      throw err;
    }
  }, {
    internalOnly: true,
    includeExternalMessages: true,
    onMessage: (event) => mainAgentHost.receiveWorkerMessage(event),
  });
  projectRuntime.own("busBridge", busBridge);
  let deliveryScheduler = null;
  mainAgentHost = projectRuntime.own("agentHost", createAgentHost({ projectRoot, provider, model, log,
    ports: { processManager, handleOps: handleRuntimeOps,
      dispatchMessages: async (root, messages) => {
        const receipts = await dispatchMessages(root, messages, { strict: true });
        const targets = receipts.flatMap((receipt) => (Array.isArray(receipt?.targets) ? receipt.targets : []));
        if (targets.length > 0 && deliveryScheduler) {
          deliveryScheduler.deliverTargets(targets).catch((err) => {
            log(`delivery scheduler dispatch trigger failed error=${err.message || String(err)}`);
          });
        }
        return receipts;
      },
      ackBus: async (root, subscriber) => new EventBus(root).ack(subscriber),
      markPending: (target) => busBridge.markPending(target), groups: daemonGroupOrchestrator,
      onMissionTerminal: (mission) => {
        if (mission?.id && daemonCronController) daemonCronController.stopByMission(mission.id);
      },
      ...(isGlobalControllerProjectRoot(projectRoot) && globalRuntimeRouter
        ? {
          globalPortfolio: {
            getPortfolio: (opts) => globalRuntimeRouter.getPortfolio(opts),
            controlAutomation: (args) => globalRuntimeRouter.controlAutomation(args),
            dispatchProjectPrompt: (args) => globalRuntimeRouter.dispatchProjectPrompt(args),
          },
        }
        : {}),
      agentLifecycle: { inspect: (target) => getRecoverableAgents(projectRoot, target, { internalOnly: true }), resume: (target) => resumeAgents(projectRoot, target, processManager, { internalOnly: true }) } },
    onEvent: (event) => ipcServer.sendToSockets({ type: IPC_RESPONSE_TYPES.RUNTIME_EVENT, data: event }),
  }));
  void mainAgentHost.recover().catch((error) => log(`main runtime recovery failed: ${error.message}`));
  const changeReviews = isGlobalControllerProjectRoot(projectRoot) ? null
    : projectRuntime.own("changeReviews", createChangeReviewService({ projectRoot, log }));
  try { changeReviews?.recover(); } catch { log("Could not recover the last change review"); }
  const reviewCommits = !changeReviews ? null : projectRuntime.own("reviewCommits", createReviewCommitService({
    projectRoot, groups: daemonGroupOrchestrator, management: mainAgentHost.management, mainAgentHost, log,
  }));
  try { reviewCommits?.recover(); } catch { log("Could not recover the last review group"); }
  if (!isGlobalControllerProjectRoot(projectRoot)) {
    groupRoundCoordinator = projectRuntime.own("groupRoundCoordinator", createGroupRoundCoordinator({
      projectRoot,
      log,
      onGroupSettled: async (rollup) => {
        const cfg = loadConfig(projectRoot);
        const targetSessionId = (rollup.parentSessionId && rollup.parentSessionId !== "main-default")
          ? rollup.parentSessionId
          : (String(cfg?.agentConversationId || "").trim() || "main-default");
        const runtime = mainAgentHost.getSession(targetSessionId);
        const tasks = Object.values(runtime.snapshot().tasks || {});
        const parentTask = (rollup.parentTaskRunId && runtime.snapshot().tasks?.[rollup.parentTaskRunId])
          || tasks.filter((t) => t?.request?.text && !t.request.runtimeEvent).at(-1);
        const responseLanguageSource = parentTask?.request?.responseLanguageSource
          || parentTask?.request?.text
          || "";
        runtime.submit({
          requestId: rollup.requestId,
          text: rollup.prompt,
          parentTaskRunId: rollup.parentTaskRunId || parentTask?.taskRunId || "",
          runtimeEvent: true,
          responseLanguageSource,
          requestMeta: {
            source: "group_round",
            ...(rollup.missions?.length && { missions: rollup.missions.map(m => ({ mission_id: m.id, generation: m.generation })) }),
            group_id: rollup.groupId,
            group_label: rollup.groupLabel,
            round_id: rollup.roundId,
            origin: rollup.origin,
          },
        });
      },
    }));
    groupRoundCoordinator.start();
  }
  projectRuntime.canSuspendHook = () => !mainAgentHost.hasPendingHooks()
    && !changeReviews?.hasActive()
    && !reviewCommits?.hasActive()
    && !mainAgentHost.hasActiveMissions()
    && !(daemonCronController && daemonCronController.hasActiveTasks())
    && !mainAgentHost.snapshot().sessions.some((session) => session.tasks.some((task) => ["queued", "running"].includes(task.status)))
    && !mainAgentHost.snapshot().children.some((task) => ["queued", "running"].includes(task.status))
    && !(groupRoundCoordinator && groupRoundCoordinator.hasActiveRounds());
  deliveryScheduler = new DeliveryScheduler(projectRoot, {
    log,
    emitDelivery: async ({ subscriber, event, status, error, errorCode } = {}) => {
      mainAgentHost.management.delivery({ subscriber, event, status, errorCode });
      if (groupRoundCoordinator) groupRoundCoordinator.notify();
      if (status === "error") {
        log(`delivery failed subscriber=${subscriber || "unknown"} error=${error || "unknown"}`);
      }
    },
  });
  deliveryScheduler.start();
  projectRuntime.own("deliveryScheduler", deliveryScheduler);
  const runtimeControlPlane = createProjectRuntimeControlPlane({ projectRoot });
  projectRuntime.own("runtimeControlPlane", runtimeControlPlane);
  let mcpHttpServer = null;
  let globalProjectRuntimeGateway = null;
  let ownsGlobalProjectRuntimeGateway = false;
  if (isGlobalControllerProjectRoot(projectRoot) && process.env.UFOO_MCP_HTTP_DISABLED !== "1") {
    const { createGlobalMcpHttpServer } = require("./mcpHttpServer");
    const config = loadConfig(projectRoot);
    const configuredPort = process.env.UFOO_MCP_PORT || config.mcpPort;
    globalProjectRuntimeGateway =
      globalRuntimeRouter
      && globalRuntimeRouter.projectRuntimeGateway
        ? globalRuntimeRouter.projectRuntimeGateway
        : createManagedProjectRuntimeGateway({
          managerOptions: {
            authorizeProjectRoot: (targetRoot) =>
              fs.existsSync(getUfooPaths(targetRoot).ufooDir),
          },
        });
    ownsGlobalProjectRuntimeGateway =
      globalProjectRuntimeGateway !== (
        globalRuntimeRouter && globalRuntimeRouter.projectRuntimeGateway
      );
    mcpHttpServer = createGlobalMcpHttpServer({
      projectRoot,
      port: normalizeMcpPort(configuredPort),
      log,
      projectRuntimeGateway: globalProjectRuntimeGateway,
    });
    mcpHttpServer.start().catch((err) => {
      logSync(`MCP HTTP startup failed: ${formatFatalReason(err)}`);
      setImmediate(() => {
        throw err;
      });
    });
  }

  handleIpcRequest = async (req, socket) => {
    if (!req || typeof req !== "object") return;
    let routedProjectRoot;
    try {
      routedProjectRoot = resolveRequestProjectRoot(req.project_id, String(req.project_root || req.projectRoot || "").trim(), projectRoot);
      if (req.project_id && !globalRuntimeRouter && !sameProjectRoot(routedProjectRoot, projectRoot)) {
        throw new Error("Project identity mismatch");
      }
    } catch (err) {
      socket.write(JSON.stringify({ type: IPC_RESPONSE_TYPES.ERROR, code: "invalid_project", error: err.message }) + "\n");
      return;
    }
    if (
      globalRuntimeRouter
      && req.type === IPC_REQUEST_TYPES.CLOSE_PROJECT_RUNTIME
    ) {
      try {
        const result = globalRuntimeRouter.closeProject(routedProjectRoot, {
          terminateAgents:
            req.terminate_agents === true || req.terminateAgents === true,
        });
        socket.write(`${JSON.stringify({
          type: IPC_RESPONSE_TYPES.RESPONSE,
          data: result,
        })}\n`);
      } catch (err) {
        socket.write(`${JSON.stringify({
          type: IPC_RESPONSE_TYPES.ERROR,
          error: err.message || String(err),
          code: err.code || "close_project_runtime_failed",
        })}\n`);
      }
      return;
    }
    if (
      globalRuntimeRouter
      && routedProjectRoot
      && !sameProjectRoot(routedProjectRoot, projectRoot)
    ) {
      await globalRuntimeRouter.handleRequest(routedProjectRoot, req, socket);
      return;
    }
    if (globalRuntimeRouter && sameProjectRoot(projectRoot, globalRuntimeRouter.controllerRoot)) {
      globalRuntimeRouter.bindControllerClient?.(socket);
    }
    if (await runtimeControlPlane.handleRequest(req, socket)) return;
    if (req.type === IPC_REQUEST_TYPES.AGENT_RUNTIME) {
      try {
        const session = ["cancel", "resume"].includes(req.operation)
          ? mainAgentHost.findRuntime({ sessionId: req.session_id, taskRunId: req.task_run_id, interactionId: req.interaction_id })
          : ["submit", "events"].includes(req.operation) ? mainAgentHost.resolveRuntime(req.session_id || "main-default") : null;
        let result;
        if (req.operation === "submit") result = session.submit({ requestId: req.request_id, text: req.text, attachments: req.attachments || [] });
        else if (req.operation === "cancel") result = session.cancel({ taskRunId: req.task_run_id, interactionId: req.interaction_id, reason: req.reason });
        else if (req.operation === "resume") result = await session.resume({ interactionId: req.interaction_id, answer: req.answer });
        else if (req.operation === "events") {
          const events = session.events({ after: Number(req.after_sequence) || 0 });
          result = { events: events.slice(0, 1000).map(mainAgentHost.publicEvent), has_more: events.length > 1000,
            next_sequence: events[Math.min(events.length, 1000) - 1]?.sequence || Number(req.after_sequence) || 0 };
        }
        else if (req.operation === "tasks") {
          const taskArgs = req.arguments || {};
          if (taskArgs.operation === "inspect") result = mainAgentHost.inspectTask(taskArgs.task_run_id || taskArgs.task_id);
          else if (!taskArgs.operation || taskArgs.operation === "list") result = mainAgentHost.listTasks();
          else throw Object.assign(new Error("manage_tasks has been retired; use /task list|inspect|cancel or delegate_task"), { code: "unsupported_operation" });
        }
        else if (req.operation === "change_review") {
          if (!changeReviews) throw Object.assign(new Error("Select a project to review changes"), { code: "wrong_project" });
          const service = String(req.arguments?.operation || "").startsWith("commit_") ? reviewCommits : changeReviews;
          result = await service.handleOperation(req.arguments || {});
        }
        else if (req.operation === "missions") {
          if (!mainAgentHost.missions) throw Object.assign(new Error("missions are available on project runtimes only"), { code: "unsupported_operation" });
          result = await mainAgentHost.missions.handleOperation(req.arguments || {}, { sessionId: req.session_id || "main-default" });
        }
        else if (req.operation === "mission_blockers") {
          result = { ok: true, blockers: mainAgentHost.missions ? mainAgentHost.missions.listPendingBlockers() : [] };
        }
        else if (req.operation === "portfolio") {
          if (!isGlobalControllerProjectRoot(projectRoot) || !globalRuntimeRouter || typeof globalRuntimeRouter.getPortfolio !== "function") {
            throw Object.assign(new Error("portfolio is available on the global controller daemon only"), { code: "unsupported_operation" });
          }
          result = globalRuntimeRouter.getPortfolio(req.arguments || {});
        }
        else if (req.operation === "global_blockers") {
          if (!isGlobalControllerProjectRoot(projectRoot) || !globalRuntimeRouter || typeof globalRuntimeRouter.getPortfolio !== "function") {
            throw Object.assign(new Error("global_blockers is available on the global controller daemon only"), { code: "unsupported_operation" });
          }
          const portfolio = globalRuntimeRouter.getPortfolio(req.arguments || {});
          result = { ok: true, totals: portfolio.totals, needs_you: portfolio.needs_you };
        }
        else if (req.operation === "global_automation") {
          if (!isGlobalControllerProjectRoot(projectRoot) || !globalRuntimeRouter || typeof globalRuntimeRouter.controlAutomation !== "function") {
            throw Object.assign(new Error("global_automation is available on the global controller daemon only"), { code: "unsupported_operation" });
          }
          result = await globalRuntimeRouter.controlAutomation(req.arguments || {});
        }
        else if (req.operation === "status") result = mainAgentHost.snapshot();
        else if (req.operation === "trace") result = require("../../coordination/history/agentTrace").readAgentTrace(projectRoot, req.arguments || {});
        else throw new Error("unknown agent_runtime operation");
        if (!socket.destroyed) socket.write(`${JSON.stringify({ type: IPC_RESPONSE_TYPES.RUNTIME_RESULT, request_id: req.request_id, data: result })}\n`);
      } catch (error) {
        if (!socket.destroyed) socket.write(`${JSON.stringify({ type: IPC_RESPONSE_TYPES.ERROR, request_id: req.request_id, error: error.message, code: error.code || "runtime_error" })}\n`);
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.MCP_STATUS || req.type === IPC_REQUEST_TYPES.MCP_RESTART) {
      if (!isGlobalControllerProjectRoot(projectRoot)) {
        socket.write(`${JSON.stringify({
          type: IPC_RESPONSE_TYPES.ERROR,
          error: "MCP control is owned by the global controller daemon",
        })}\n`);
        return;
      }
      try {
        if (req.type === IPC_REQUEST_TYPES.MCP_RESTART) {
          if (!mcpHttpServer) {
            throw new Error("MCP HTTP listener is disabled");
          }
          await mcpHttpServer.stop();
          await mcpHttpServer.start();
        }
        socket.write(`${JSON.stringify({
          type: IPC_RESPONSE_TYPES.RESPONSE,
          data: {
            ok: true,
            operation: req.type === IPC_REQUEST_TYPES.MCP_RESTART ? "restart" : "status",
            mcp: mcpHttpServer
              ? mcpHttpServer.getStatus()
              : { running: false, disabled: true },
          },
        })}\n`);
      } catch (err) {
        socket.write(`${JSON.stringify({
          type: IPC_RESPONSE_TYPES.ERROR,
          error: err.message || String(err),
          code: err.code || "mcp_control_error",
        })}\n`);
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.STATUS) {
      cleanupInactiveSubscribers();
      const status = buildRuntimeStatus();
      socket.write(`${JSON.stringify({ type: IPC_RESPONSE_TYPES.STATUS, data: status })}
`);
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.PROMPT) {
      req.request_id = req.request_id || require("crypto").randomUUID();
      const forwardEffect = async (args, invoke) => {
        const commandId = `project-forward-${require("crypto").createHash("sha256").update(req.request_id).digest("hex").slice(0, 32)}`;
        const result = await mainAgentHost.management.commands.execute({ commandId, kind: "project-forward", args }, invoke);
        if (result?.code === "uncertain_effect") throw Object.assign(new Error("project handoff outcome is unknown; inspect its receipt before retrying"), { code: "uncertain_effect" });
        return result;
      };
      await handlePromptRequest({
        projectRoot,
        req,
        socket,
        runMainAgent: ({ originalPrompt, attachments, requestId, sessionId, requestMeta }) => mainAgentHost.runPrompt({ prompt: originalPrompt, attachments, requestId, sessionId, requestMeta }),
        forwardProjectPrompt: async ({
          targetProjectRoot,
          targetProjectName,
          prompt,
          attachments = [],
          routeReason,
          requestMeta = {},
        }) => {
          const root = String(targetProjectRoot || "").trim();
          if (!root) {
            return { ok: false, error: "target project root is required" };
          }
          return forwardEffect({ root, prompt, requestMeta }, async () => {
          if (!fs.existsSync(root)) {
            return { ok: false, error: `target project not found: ${root}` };
          }
          const targetPaths = getUfooPaths(root);
          if (!fs.existsSync(targetPaths.ufooDir)) {
            const repoRoot = path.join(__dirname, "..", "..", "..");
            const init = new (require("../../app/cli/features/init"))(repoRoot);
            await init.init({ targets: "context,bus", project: root });
          }
          if (!globalRuntimeRouter && !isRunning(root)) {
            cleanupStaleState(root);
            const daemonBin = path.join(__dirname, "..", "..", "..", "bin", "ufoo.js");
            const nodeBin = resolveNodeExecutable();
            const child = spawn(nodeBin, [...resolveNodeSystemCaArgs(nodeBin), daemonBin, "daemon", "--start"], {
              detached: true,
              stdio: "ignore",
              cwd: root,
              env: process.env,
            });
            child.on("error", () => {});
            child.unref();
          }

          const nextMeta = {
            ...(requestMeta && typeof requestMeta === "object" ? requestMeta : {}),
            via_global_router: true,
            global_controller_project_root: projectRoot,
            routed_project_root: root,
            routed_project_name: targetProjectName || path.basename(root),
            routed_reason: routeReason || "",
          };
          delete nextMeta.force_project_root;
          delete nextMeta.force_project_name;

          const routedRequest = {
            type: IPC_REQUEST_TYPES.PROMPT,
            text: String(prompt || ""),
            ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
            request_meta: nextMeta,
            request_id: req.request_id || req.message_id || req.id,
            session_id: req.session_id,
          };
          if (globalRuntimeRouter && typeof globalRuntimeRouter.request === "function") {
            return globalRuntimeRouter.request(root, routedRequest, { timeoutMs: 12000 });
          }
          return sendPromptRequestToProject(root, routedRequest);
          });
        },
        log,
      });
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.AGENT_REPORT) {
      try {
        const report = req.report && typeof req.report === "object" ? req.report : {};
        const entry = await handleAgentReport(report, { source: report.source || "cli" });
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply: `Report received (${entry.phase})`,
              report: entry,
            },
          })}
`,
        );
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "agent_report failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.BUS_SEND) {
      // Direct bus send request from chat UI
      const { target, message, injection_mode, source, attachments } = req;
      const normalizedAtts = Array.isArray(attachments) ? attachments : [];
      const steerRunId = ["ufoo-desktop-worker", "chat-direct"].includes(source) && typeof req.steer_task_run_id === "string"
        ? req.steer_task_run_id.trim() : "";
      if (!target || (!message && normalizedAtts.length === 0)) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "bus_send requires target and message",
            ...(req.request_id ? { request_id: req.request_id } : {}),
          })}
`,
        );
        return;
      }
      try {
        const publisher = busBridge.getSubscriber() || "ufoo-agent";
        const eventBus = new EventBus(projectRoot);
        const result = await eventBus.send(target, message || "Attached files", publisher, {
          injectionMode: injection_mode,
          source,
          ...(normalizedAtts.length || steerRunId ? { data: {
            message: message || "Attached files",
            ...(normalizedAtts.length ? { attachments: normalizedAtts } : {}),
            ...(steerRunId ? { steer_task_run_id: steerRunId } : {}),
          } } : {}),
        });
        const resolvedTargets = Array.isArray(result && result.targets) ? result.targets : [];
        for (const resolvedTarget of resolvedTargets) {
          busBridge.markPending(resolvedTarget);
        }
        if (resolvedTargets.length === 0) busBridge.markPending(target);
        deliveryScheduler.deliverTargets(resolvedTargets).catch((err) => {
          log(`delivery scheduler send trigger failed target=${target} error=${err.message || String(err)}`);
        });
        log(`bus_send target=${target} resolved=${resolvedTargets.join(",")} publisher=${publisher}`);
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.BUS_SEND_OK,
            ...(req.request_id ? { request_id: req.request_id } : {}),
          })}
`,
        );
      } catch (err) {
        log(`bus_send failed: ${err.message}`);
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "bus_send failed",
            ...(req.request_id ? { request_id: req.request_id } : {}),
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.BUS_WATCH) {
      const agentId = String(req.agent_id || "").trim();
      if (agentId) {
        busBridge.watchAgent(agentId, req.enabled !== false);
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.CRON) {
      if (!daemonCronController) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "cron controller unavailable",
          })}
`,
        );
        return;
      }

      try {
        const result = daemonCronController.handleCronOp(req);
        let reply = "";
        if (!result.ok) {
          reply = `Cron failed: ${result.error || "unknown error"}`;
        } else if (result.operation === "list") {
          reply = result.count > 0
            ? `Cron ${result.count} task(s)`
            : "Cron none";
        } else if (result.operation === "stop") {
          if (result.id === "all") {
            reply = `Stopped ${result.stopped || 0} cron task(s)`;
          } else {
            reply = `Stopped cron task ${result.id}`;
          }
        } else if (result.operation === "start" && result.task) {
          if (result.task.mode === "once") {
            reply = `Cron scheduled ${result.task.id}: ${result.task.label || result.task.onceAt || result.task.onceAtMs}`;
          } else {
            reply = `Cron started ${result.task.id}: ${result.task.label || result.task.interval || result.task.intervalMs}`;
          }
        } else {
          reply = "Cron updated";
        }

        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply,
              cron: result,
              ops: [{ action: "cron", operation: result.operation || String(req.operation || "") }],
            },
          })}
`,
        );
        ipcServer.sendToSockets({
          type: IPC_RESPONSE_TYPES.STATUS,
          data: buildRuntimeStatus(),
        });
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "cron request failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.CLOSE_AGENT) {
      const { agent_id } = req;
      if (!agent_id) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "close_agent requires agent_id",
          })}
`,
        );
        return;
      }
      try {
        const op = { action: "close", agent_id };
        const opsResults = await handleRuntimeOps(projectRoot, [op], processManager);
        const closeResult = opsResults.find((r) => r.action === "close");
        const ok = closeResult ? closeResult.ok !== false : true;
        const reply = ok
          ? (closeResult && closeResult.already_stopped
            ? `Closed ${agent_id} (already stopped)`
            : `Closed ${agent_id}`)
          : `Close failed: ${closeResult?.error || "unknown error"}`;
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: { reply, dispatch: [], ops: [op] },
            opsResults,
          })}
`,
        );
        cleanupInactiveSubscribers();
        ipcServer.sendToSockets({
          type: IPC_RESPONSE_TYPES.STATUS,
          data: buildRuntimeStatus(),
        });
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "close_agent failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.LAUNCH_AGENT) {
      log(`launch_agent received: agent=${req.agent} count=${req.count}`);
      const {
        agent,
        count,
        nickname,
        prompt_profile,
        launch_scope,
        terminal_app,
        tmux_target,
        tmux_pane,
        tmux_session,
        host_inject_sock,
        host_daemon_sock,
        host_name,
        host_session_id,
        host_capabilities,
      } = req;
      const normalizedAgent = normalizeLaunchAgent(agent);
      if (!normalizedAgent) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "launch_agent requires agent=codex|claude|agy|grok|kimi|ucode",
          })}
`,
        );
        return;
      }
      const parsedCount = parseInt(count, 10);
      const finalCount = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 1;
      const requestedProfile = String(prompt_profile || "").trim();
      const explicitNickname = String(nickname || "").trim();
      if (requestedProfile && finalCount > 1) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "prompt_profile requires count=1",
          })}
`,
        );
        return;
      }
      const op = {
        action: "launch",
        internal_only: req.internal_only === true,
        agent: normalizedAgent,
        count: finalCount,
        nickname: explicitNickname,
        launch_scope: launch_scope || "",
        terminal_app: terminal_app || "",
        tmux_target: tmux_target || req.tmuxTarget || "",
        tmux_pane: tmux_pane || req.tmuxPane || "",
        tmux_session: tmux_session || req.tmuxSession || "",
        host_inject_sock: host_inject_sock || "",
        host_daemon_sock: host_daemon_sock || "",
        host_name: host_name || "",
        host_session_id: host_session_id || "",
        host_capabilities:
          host_capabilities && typeof host_capabilities === "object"
            ? host_capabilities
            : null,
      };
      let soloLaunchBootstrap = null;
      if (requestedProfile && (normalizedAgent === "ucode" || normalizedAgent === "claude" || normalizedAgent === "codex" || normalizedAgent === "agy" || normalizedAgent === "grok" || normalizedAgent === "kimi")) {
        const agentTypeMap = { ucode: "ucode", claude: "claude-code", codex: "codex", agy: "agy", grok: "grok", kimi: "kimi" };
        const defaultNickMap = { ucode: "ucode", claude: "claude", codex: "codex", agy: "agy", grok: "grok", kimi: "kimi" };
        const agentTypeForBootstrap = agentTypeMap[normalizedAgent];
        const soloNickname = explicitNickname || defaultNickMap[normalizedAgent];
        const profileResult = resolveSoloPromptProfile(projectRoot, requestedProfile);
        if (!profileResult.ok) {
          socket.write(
            `${JSON.stringify({
              type: IPC_RESPONSE_TYPES.ERROR,
              error: profileResult.error || "prompt profile resolution failed",
            })}
`,
          );
          return;
        }
        const built = buildSoloBootstrap({
          nickname: soloNickname,
          agentType: agentTypeForBootstrap,
          requestedProfile: profileResult.requested_profile,
          profile: profileResult.profile,
        });
        if (built.required) {
          try {
            if (normalizedAgent === "ucode") {
              // ucode: bootstrap via env var pointing to file
              const prepared = prepareSoloUcodeBootstrap(projectRoot, soloNickname, built.promptText);
              op.extra_env = {
                ...(op.extra_env && typeof op.extra_env === "object" ? op.extra_env : {}),
                UFOO_UCODE_BOOTSTRAP_FILE: prepared.file,
              };
            } else if (normalizedAgent === "claude") {
              // claude-code: bootstrap via --append-system-prompt file
              const bootstrapDir = path.join(getUfooPaths(projectRoot).agentDir, "claude-code", "solo");
              fs.mkdirSync(bootstrapDir, { recursive: true });
              const bootstrapFile = path.join(bootstrapDir, `${soloNickname}.bootstrap.md`);
              fs.writeFileSync(bootstrapFile, built.promptText, "utf8");
              op.extra_args = [
                ...(Array.isArray(op.extra_args) ? op.extra_args : []),
                "--append-system-prompt", bootstrapFile,
              ];
            } else if (normalizedAgent === "codex") {
              // codex: bootstrap via initial prompt argument
              op.extra_args = [
                ...(Array.isArray(op.extra_args) ? op.extra_args : []),
                built.promptText,
              ];
            } else if (normalizedAgent === "agy") {
              // agy: bootstrap via -i (alias for --prompt-interactive)
              op.extra_args = [
                ...(Array.isArray(op.extra_args) ? op.extra_args : []),
                "-i", built.promptText,
              ];
            } else if (normalizedAgent === "grok") {
              // grok: bootstrap via --rules.
              op.extra_args = [
                ...(Array.isArray(op.extra_args) ? op.extra_args : []),
                "--rules", built.promptText,
              ];
            } else if (normalizedAgent === "kimi") {
              // kimi: no initial-prompt flag — deliver the bootstrap through
              // the launcher's post-launch PTY injection instead.
              op.extra_env = {
                ...(op.extra_env && typeof op.extra_env === "object" ? op.extra_env : {}),
                UFOO_STARTUP_BOOTSTRAP_TEXT: built.promptText,
              };
            }
            soloLaunchBootstrap = {
              requested_profile: profileResult.requested_profile,
              resolved_profile: profileResult.profile.id,
              promptText: built.promptText,
            };
          } catch (err) {
            socket.write(
              `${JSON.stringify({
                type: IPC_RESPONSE_TYPES.ERROR,
                error: err.message || "failed to prepare solo bootstrap",
              })}
`,
            );
            return;
          }
        }
      }
      if (requestedProfile) {
        op.extra_env = {
          ...(op.extra_env && typeof op.extra_env === "object" ? op.extra_env : {}),
          UFOO_SKIP_DEFAULT_BOOTSTRAP: "1",
        };
      }
      try {
        const opsResults = await handleRuntimeOps(projectRoot, [op], processManager);
        const launchResult = opsResults.find((r) => r.action === "launch");
        if (soloLaunchBootstrap && launchResult && launchResult.ok !== false) {
          const subscriberId = pickLaunchSubscriber(projectRoot, launchResult, explicitNickname || "");
          if (subscriberId) {
            persistSoloRoleMetadata(projectRoot, subscriberId, {
              requested_profile: soloLaunchBootstrap.requested_profile,
              resolved_profile: soloLaunchBootstrap.resolved_profile,
              bootstrap_fingerprint: buildSoloBootstrapFingerprint({
                subscriberId,
                requestedProfile: soloLaunchBootstrap.requested_profile,
                resolvedProfile: soloLaunchBootstrap.resolved_profile,
                promptText: soloLaunchBootstrap.promptText,
              }),
              bootstrapped_subscriber_id: subscriberId,
            });
          }
        } else if (requestedProfile && launchResult && launchResult.ok !== false) {
          const roleTarget = pickLaunchSubscriber(projectRoot, launchResult, explicitNickname || "");
          const roleResult = await assignSoloRoleToExistingAgent(projectRoot, roleTarget, requestedProfile, {
            bootstrapOptions: {
              timeoutMs: 15000,
              retryDelayMs: 250,
              protectionMs: 3000,
              workingGraceMs: 10000,
            },
          });
          if (!roleResult.ok) {
            const rollback = await rollbackLaunchAfterRoleAssignmentFailure(
              projectRoot,
              launchResult,
              roleTarget,
              handleRuntimeOps,
              processManager
            );
            const roleError = roleResult.error || "role assignment failed";
            const error = rollback.skipped
              ? roleError
              : (rollback.ok
                ? `${roleError}; launched agent rolled back: ${rollback.target}`
                : `${roleError}; rollback failed for ${rollback.target || "unknown"}: ${rollback.error || "close failed"}`);
            socket.write(
              `${JSON.stringify({
                type: IPC_RESPONSE_TYPES.ERROR,
                error,
              })}
`,
            );
            return;
          }
        }
        const ok = launchResult ? launchResult.ok !== false : true;
        const reply = ok
          ? `Launched ${op.count} ${agent} agent(s)`
          : `Launch failed: ${launchResult?.error || "unknown error"}`;
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply,
              dispatch: [],
              ops: [op],
            },
            opsResults,
          })}
`,
        );
        cleanupInactiveSubscribers();
        ipcServer.sendToSockets({
          type: IPC_RESPONSE_TYPES.STATUS,
          data: buildRuntimeStatus(),
        });
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "launch_agent failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.ASSIGN_ROLE) {
      const target = String(req.target || "").trim();
      const promptProfile = String(req.prompt_profile || req.profile || "").trim();
      if (!target || !promptProfile) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "assign_role requires target and prompt_profile",
          })}
`,
        );
        return;
      }
      try {
        const result = await assignSoloRoleToExistingAgent(projectRoot, target, promptProfile, {
          bootstrapOptions: {
            timeoutMs: 15000,
            retryDelayMs: 250,
            protectionMs: 3000,
            workingGraceMs: 10000,
          },
        });
        if (!result.ok) {
          socket.write(
            `${JSON.stringify({
              type: IPC_RESPONSE_TYPES.ERROR,
              error: result.error || "role assignment failed",
            })}
`,
          );
          return;
        }
        const reply = result.skipped
          ? `Role already applied: ${result.resolved_profile}`
          : `Assigned role ${result.resolved_profile} to ${result.subscriber_id}`;
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply,
              role: result,
            },
          })}
`,
        );
        ipcServer.sendToSockets({
          type: IPC_RESPONSE_TYPES.STATUS,
          data: buildRuntimeStatus(),
        });
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "assign_role failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.LAUNCH_GROUP) {
      if (!daemonGroupOrchestrator) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "group orchestrator unavailable",
          })}
`,
        );
        return;
      }
      const alias = req.alias || req.template || "";
      const instance = req.instance || req.group_id || "";
      const dryRun = req.dry_run === true || req.dryRun === true;
      const hostInjectSock = req.host_inject_sock || req.hostInjectSock || "";
      const hostDaemonSock = req.host_daemon_sock || req.hostDaemonSock || "";
      const hostName = req.host_name || req.hostName || "";
      const hostSessionId = req.host_session_id || req.hostSessionId || "";
      const terminalApp = req.terminal_app || req.terminalApp || "";
      const tmuxTarget = req.tmux_target || req.tmuxTarget || "";
      const tmuxPane = req.tmux_pane || req.tmuxPane || "";
      const tmuxSession = req.tmux_session || req.tmuxSession || "";
      const hostCapabilities =
        req.host_capabilities && typeof req.host_capabilities === "object"
          ? req.host_capabilities
          : ((req.hostCapabilities && typeof req.hostCapabilities === "object")
            ? req.hostCapabilities
            : null);
      try {
        const result = await daemonGroupOrchestrator.runGroup({
          alias,
          instance,
          internal_only: req.internal_only === true,
          dry_run: dryRun,
          host_inject_sock: hostInjectSock,
          host_daemon_sock: hostDaemonSock,
          host_name: hostName,
          host_session_id: hostSessionId,
          terminal_app: terminalApp,
          tmux_target: tmuxTarget,
          tmux_pane: tmuxPane,
          tmux_session: tmuxSession,
          host_capabilities: hostCapabilities,
        });
        const ok = result && result.ok !== false;
        let reply = "";
        if (!ok) {
          reply = `Group run failed: ${result?.error || "unknown error"}`;
        } else if (result.dry_run) {
          reply = `Group dry-run ${result.group_id}: ${Array.isArray(result.members) ? result.members.length : 0} member(s)`;
        } else {
          reply = `Group started ${result.group_id}`;
        }
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply,
              group: result,
            },
          })}
`,
        );
        if (!dryRun) {
          cleanupInactiveSubscribers();
          ipcServer.sendToSockets({
            type: IPC_RESPONSE_TYPES.STATUS,
            data: buildRuntimeStatus(),
          });
        }
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "launch_group failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.STOP_GROUP) {
      if (!daemonGroupOrchestrator) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "group orchestrator unavailable",
          })}
`,
        );
        return;
      }
      const groupId = req.group_id || req.groupId || req.instance || "";
      try {
        const result = await daemonGroupOrchestrator.stopGroup({ group_id: groupId });
        const ok = result && result.ok !== false;
        const reply = ok
          ? `Stopped group ${result.group_id}`
          : `Group stop failed: ${result?.error || "unknown error"}`;
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply,
              group: result,
            },
          })}
`,
        );
        cleanupInactiveSubscribers();
        ipcServer.sendToSockets({
          type: IPC_RESPONSE_TYPES.STATUS,
          data: buildRuntimeStatus(),
        });
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "stop_group failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.GROUP_STATUS) {
      if (!daemonGroupOrchestrator) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "group orchestrator unavailable",
          })}
`,
        );
        return;
      }
      const groupId = req.group_id || req.groupId || req.instance || "";
      try {
        const result = daemonGroupOrchestrator.getStatus({ group_id: groupId });
        const ok = result && result.ok !== false;
        const reply = ok
          ? (groupId
            ? `Group ${groupId}: ${result.group?.status || "unknown"}`
            : `Group instances: ${result.count || 0}`)
          : `Group status failed: ${result?.error || "unknown error"}`;
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply,
              group: result,
            },
          })}
`,
        );
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "group_status failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.GROUP_TEMPLATE_VALIDATE) {
      if (!daemonGroupOrchestrator) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "group orchestrator unavailable",
          })}
`,
        );
        return;
      }
      const target = req.alias || req.path || req.target || "";
      try {
        const result = daemonGroupOrchestrator.validateTemplateTarget(target);
        const reply = result.ok
          ? `Template valid: ${result.entry?.alias || target}`
          : `Template invalid: ${result.error || "unknown error"}`;
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply,
              group: {
                ok: result.ok,
                target,
                alias: result.entry?.alias || "",
                source: result.entry?.source || "",
                filePath: result.entry?.filePath || "",
                errors: result.errors || [],
                prompt_profiles: result.promptProfiles || [],
              },
            },
          })}
`,
        );
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "group_template_validate failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.GROUP_DIAGRAM) {
      if (!daemonGroupOrchestrator) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "group orchestrator unavailable",
          })}
`,
        );
        return;
      }
      let target = req.group_id || req.groupId || req.instance || req.alias || req.target || "";
      const format = normalizeFormat(req.format || (req.mermaid ? "mermaid" : "ascii"));
      try {
        if (!target || target === "current") {
          const latest = daemonGroupOrchestrator.getStatus({});
          if (latest && latest.ok && Array.isArray(latest.groups) && latest.groups.length > 0) {
            target = latest.groups[0].group_id || "";
          }
        }
        if (!target) {
          socket.write(
            `${JSON.stringify({
              type: IPC_RESPONSE_TYPES.RESPONSE,
              data: {
                reply: "Group diagram failed: no running groups and no template alias provided",
                group: {
                  ok: false,
                  mode: "runtime",
                  target: "",
                  format,
                  error: "no running groups",
                },
              },
            })}
`,
          );
          return;
        }
        const runtimeState = daemonGroupOrchestrator.getStatus({ group_id: target });
        if (runtimeState && runtimeState.ok === false && runtimeState.error === "invalid group_id") {
          socket.write(
            `${JSON.stringify({
              type: IPC_RESPONSE_TYPES.RESPONSE,
              data: {
                reply: "Group diagram failed: invalid group_id",
                group: {
                  ok: false,
                  mode: "runtime",
                  target,
                  format,
                  error: "invalid group_id",
                },
              },
            })}
`,
          );
          return;
        }
        if (runtimeState && runtimeState.ok && runtimeState.group) {
          const diagram = renderGroupDiagramFromRuntime(runtimeState.group, { format });
          socket.write(
            `${JSON.stringify({
              type: IPC_RESPONSE_TYPES.RESPONSE,
              data: {
                reply: `Group diagram (${format}) for runtime ${target}`,
                group: {
                  ok: true,
                  mode: "runtime",
                  target,
                  format,
                  diagram,
                  group_id: runtimeState.group.group_id || target,
                  status: runtimeState.group.status || "",
                },
              },
            })}
`,
          );
          return;
        }

        const templateState = daemonGroupOrchestrator.validateTemplateTarget(target, { allowPath: false });
        if (!templateState || !templateState.ok || !templateState.entry) {
          socket.write(
            `${JSON.stringify({
              type: IPC_RESPONSE_TYPES.RESPONSE,
              data: {
                reply: `Group diagram failed: ${templateState?.error || "template not found"}`,
                group: {
                  ok: false,
                  mode: "template",
                  target,
                  format,
                  error: templateState?.error || "template not found",
                  errors: templateState?.errors || [],
                },
              },
            })}
`,
          );
          return;
        }

        const diagram = renderGroupDiagramFromTemplate(templateState.entry.data, { format });
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply: `Group diagram (${format}) for template ${templateState.entry.alias || target}`,
              group: {
                ok: true,
                mode: "template",
                target,
                format,
                diagram,
                alias: templateState.entry.alias || "",
                source: templateState.entry.source || "",
                filePath: templateState.entry.filePath || "",
              },
            },
          })}
`,
        );
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "group_diagram failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.RESUME_AGENTS) {
      const target = req.target || "";
      try {
        const result = await resumeAgents(projectRoot, target, processManager, { internalOnly: req.internal_only === true });
        const resumedCount = result.resumed.length;
        const skippedCount = result.skipped.length;
        const reply = resumedCount > 0
          ? `Resumed ${resumedCount} agent(s)` + (skippedCount ? `, skipped ${skippedCount}` : "")
          : (skippedCount ? `No agents resumed (skipped ${skippedCount})` : "No agents resumed");
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply,
              resume: result,
            },
          })}
`,
        );
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "resume_agents failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.LIST_RECOVERABLE_AGENTS) {
      const target = req.target || "";
      try {
        const result = getRecoverableAgents(projectRoot, target, { internalOnly: req.internal_only === true });
        const count = result.recoverable.length;
        const reply = count > 0 ? `Found ${count} recoverable agent(s)` : "No recoverable agents";
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.RESPONSE,
            data: {
              reply,
              recoverable: result,
            },
          })}
`,
        );
      } catch (err) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "list_recoverable_agents failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.REGISTER_AGENT) {
      const {
        agentType,
        nickname,
        parentPid,
        skipSessionResolve,
      } = req;
      if (!agentType) {
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: "register_agent requires agentType",
          })}
`,
        );
        return;
      }
      try {
        const controlPlane = require("./controlPlaneService");
        const result = await controlPlane.registerAgentFull(projectRoot, {
          ...req,
          agent_type: agentType,
          parentPid,
        }, {
          validateParentPid: true,
          checkNicknameConflicts: true,
        });
        const subscriberId = result.subscriber;
        const resolvedNickname = resolveSubscriberNickname(projectRoot, subscriberId) || result.nickname || "";

        if (!skipSessionResolve && result.reuseProviderSessionId) {
          if (providerSessions) {
            providerSessions.set(subscriberId, {
              sessionId: result.reuseProviderSessionId,
              source: "reuse",
              updated_at: new Date().toISOString(),
            });
          }
        }

        if (!skipSessionResolve) {
          const sessionResolveHandle = scheduleProviderSessionResolve({
            projectRoot,
            subscriberId,
            agentType,
            agentCwd: projectRoot,
            onResolved: (id, resolved) => {
              if (providerSessions) {
                providerSessions.set(id, {
                  sessionId: resolved.sessionId,
                  source: resolved.source || "",
                  updated_at: new Date().toISOString(),
                });
              }
              sessionResolveHandles.delete(id);
            },
          });
          if (sessionResolveHandle) {
            sessionResolveHandles.set(subscriberId, sessionResolveHandle);
          }
        }
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.REGISTER_OK,
            subscriberId,
            nickname: resolvedNickname,
            agentHandle: result.agent_handle,
          })}
`,
        );
      } catch (err) {
        log(`register_agent failed: ${err.message}`);
        socket.write(
          `${JSON.stringify({
            type: IPC_RESPONSE_TYPES.ERROR,
            error: err.message || "register_agent failed",
          })}
`,
        );
      }
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.AGENT_READY) {
      const { subscriberId, agentPid } = req;
      if (!subscriberId) {
        return;
      }
      log(`agent_ready id=${subscriberId} pid=${agentPid || 0} - resolving session`);

      const parsedAgentPid = Number.parseInt(agentPid, 10);
      const agentType = subscriberId.split(":")[0] || "";

      // In _spawnDirect (host mode), AGENT_READY is sent immediately after
      // spawn() before Claude has written ~/.claude/sessions/<pid>.json.
      // Retry with short backoff to handle the race condition.
      const RETRY_DELAYS_MS = [100, 500, 1000, 2000, 3000];

      const tryResolveSession = (attempt) => {
        if (Number.isFinite(parsedAgentPid) && parsedAgentPid > 0) {
          const resolved = resolveSessionFromFile(agentType, {
            pid: parsedAgentPid,
            cwd: projectRoot,
            projectRoot,
            subscriberId,
          });
          if (resolved && resolved.sessionId && persistProviderSession(projectRoot, subscriberId, resolved)) {
            const attemptNote = attempt > 1 ? ` (attempt ${attempt})` : "";
            log(`agent_ready session resolved from file for ${subscriberId}: ${resolved.sessionId}${attemptNote}`);
            if (providerSessions) {
              providerSessions.set(subscriberId, {
                sessionId: resolved.sessionId,
                source: resolved.source || "",
                updated_at: new Date().toISOString(),
              });
            }
            // Cancel the scheduled resolver; AGENT_READY already found the session file.
            const handle = sessionResolveHandles.get(subscriberId);
            if (handle && typeof handle.cancel === "function") {
              handle.cancel();
            }
            sessionResolveHandles.delete(subscriberId);
            return;
          }

          // Session file not ready — retry if attempts remain
          const delayMs = RETRY_DELAYS_MS[attempt - 1];
          if (delayMs !== undefined) {
            setTimeout(() => tryResolveSession(attempt + 1), delayMs);
            return;
          }
        }

        // Exhausted retries or no pid — trigger the scheduled file resolver.
        const sessionResolveHandle = sessionResolveHandles.get(subscriberId);
        if (sessionResolveHandle && typeof sessionResolveHandle.triggerNow === "function") {
          log(`agent_ready triggering scheduled session resolver for ${subscriberId}`);
          sessionResolveHandle.triggerNow().catch((err) => {
            log(`agent_ready session resolver trigger failed for ${subscriberId}: ${err.message}`);
          });
        } else {
          log(`agent_ready no session resolver handle found for ${subscriberId}`);
        }
      };

      tryResolveSession(1);
      return;
    }
    if (req.type === IPC_REQUEST_TYPES.REFRESH_STATUS) {
      cleanupInactiveSubscribers();
      const status = buildRuntimeStatus();
      ipcServer.sendToSockets({ type: IPC_RESPONSE_TYPES.STATUS, data: status });
      return;
    }
  };

  if (listenProjectSocket) ipcServer.listen(socketPath(projectRoot));
  publishProjectRuntime("running");
  const runtimeHeartbeat = setInterval(() => {
    publishProjectRuntime("running");
  }, PROJECT_RUNTIME_HEARTBEAT_MS);

  log(`Started pid=${process.pid}`);

  // Legacy project daemons own internal runners as child processes. A
  // global/hybrid runtime deliberately does not: runners must survive host
  // replacement and keep consuming their durable queues.
  if (runtimeContext.daemonTopology === "project") {
    const EventBus = require("../../coordination/bus");
    const { spawnSync } = require("child_process");
    const eventBus = new EventBus(projectRoot);
    try {
    eventBus.ensureBus();
    eventBus.loadBusData();
    const agents = eventBus.busData.agents || {};

    // 查找所有 agent-runner 进程
    const psResult = spawnSync("ps", ["aux"], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
    const lines = psResult.stdout ? psResult.stdout.split("\n") : [];
    const runnerProcesses = [];

    for (const line of lines) {
      if (line.includes("agent-runner")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2) {
          const pid = parseInt(parts[1], 10);
          if (Number.isFinite(pid)) {
            runnerProcesses.push({ pid, line });
          }
        }
      }
    }

    // 检查每个 runner 的父进程
    for (const runner of runnerProcesses) {
      try {
        const ppidResult = spawnSync("ps", ["-p", String(runner.pid), "-o", "ppid="], { encoding: "utf8" });
        const ppid = parseInt(ppidResult.stdout.trim(), 10);

        if (Number.isFinite(ppid)) {
          // 检查父进程是否存在
          try {
            process.kill(ppid, 0);
            // 父进程还活着，检查是否是 daemon
            const ppidCmd = spawnSync("ps", ["-p", String(ppid), "-o", "command="], { encoding: "utf8" });
            const cmd = ppidCmd.stdout.trim();

            if (!cmd.includes("daemon start")) {
              // 父进程不是 daemon，这是孤儿进程
              log(`Found orphan agent-runner process ${runner.pid} (parent ${ppid} is not a daemon)`);
              try {
                process.kill(runner.pid, "SIGTERM");
                log(`Killed orphan agent-runner ${runner.pid}`);
              } catch {
                // ignore
              }
            }
          } catch {
            // 父进程已死，杀掉孤儿进程
            log(`Found orphan agent-runner process ${runner.pid} (parent ${ppid} is dead)`);
            try {
              process.kill(runner.pid, "SIGTERM");
              log(`Killed orphan agent-runner ${runner.pid}`);
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore
      }
    }

    // 标记对应的 agents 为 inactive
    const adapterRouter = createTerminalAdapterRouter();
    for (const [subscriberId, meta] of Object.entries(agents)) {
      const launchMode = meta.launch_mode || "";
      const adapter = adapterRouter.getAdapter({ launchMode, agentId: subscriberId });
      if (launchMode && adapter.capabilities.supportsInternalQueueLoop) {
        if (meta.pid) {
          try {
            process.kill(meta.pid, 0);
            // 父 daemon 还活着，跳过
          } catch {
            // 父 daemon 已死，标记为 inactive
            // 注意：不更新 last_seen，保持原有时间戳，这样会自动超时
            meta.status = "inactive";
            log(`Marked orphan internal agent ${subscriberId} as inactive (parent daemon ${meta.pid} is dead)`);
          }
        }
      }
    }
      eventBus.saveBusData();
    } catch (err) {
      log(`Failed to cleanup orphan agents: ${err.message}`);
    }
  }

  const shouldResume = resumeMode === "force" || (resumeMode === "auto" && recoveredStaleLock);
  if (shouldResume) {
    const reason = resumeMode === "force" ? "forced by caller" : "stale daemon state detected";
    log(`Auto-recover enabled: ${reason}`);
    setTimeout(() => {
      resumeAgents(projectRoot, "", processManager).catch((err) => {
        log(`auto resume failed: ${err.message || String(err)}`);
      });
    }, 1500);
  }

  let cleanedUp = false;
  let unregisterProcessLifecycle = () => {};
  const cleanup = (reason = "exit", options = {}) => {
    if (cleanedUp) return;
    cleanedUp = true;
    unregisterProcessLifecycle();
    const writeLog = options.sync ? logSync : log;
    writeLog(`Shutting down daemon reason=${reason} (managed agents: ${processManager.count()})`);
    if (typeof beforeCleanup === "function") {
      try {
        beforeCleanup({ reason, options, projectRoot, runtime: projectRuntime });
      } catch (err) {
        writeLog(`before cleanup hook failed: ${formatFatalReason(err)}`);
      }
    }
    clearInterval(runtimeHeartbeat);
    try {
      if (!isGlobalControllerProjectRoot(projectRoot)) {
        if (reason === "global-runtime-idle" || reason === "global-runtime-dispose") {
          markProjectDormant(projectRoot);
        } else {
          markProjectStopped(projectRoot);
        }
      }
    } catch {
      // ignore cleanup errors
    }

    if (daemonCronController) {
      daemonCronController.stopAll();
    }
    changeReviews?.close();
    reviewCommits?.close();
    void mainAgentHost.close().catch((error) => writeLog(`main runtime shutdown failed: ${error.message}`));

    runtimeControlPlane.stop();
    if (mcpHttpServer) {
      void mcpHttpServer.stop().catch((err) => {
        writeLog(`MCP HTTP shutdown failed: ${formatFatalReason(err)}`);
      });
    }
    if (globalProjectRuntimeGateway && ownsGlobalProjectRuntimeGateway) {
      globalProjectRuntimeGateway.dispose();
    }
    globalProjectRuntimeGateway = null;

    // Project topology preserves the legacy parent-owned runner contract.
    // Global/hybrid runtimes detach so daemon restart does not terminate work.
    processManager.cleanup({
      terminate: runtimeContext.daemonTopology === "project",
    });

    ipcServer.stop();
    if (groupRoundCoordinator) groupRoundCoordinator.stop();
    deliveryScheduler.stop();
    busBridge.stop();
    projectRuntime.dispose();
    if (listenProjectSocket) removeSocket(projectRoot);
    if (manageProcessState) removePidIfOwned(projectRoot);

    // 释放锁文件
    try {
      if (lockFd !== undefined) {
        fs.closeSync(lockFd);
      }
      if (manageProcessState && fs.existsSync(lockFile)) {
        fs.unlinkSync(lockFile);
      }
    } catch {
      // ignore cleanup errors
    }
    try {
      logFile.end();
    } catch {
      // ignore log stream shutdown errors
    }
  };

  unregisterProcessLifecycle = registerDaemonRuntimeLifecycle(
    `${runtimeContext.projectId}:${runtimeContext.runtimeGeneration}`,
    {
      onBeforeExit: (code) => {
        logSync(`beforeExit code=${code}`);
      },
      onFatal: ({ kind, error }) => {
        logSync(`${kind}: ${formatFatalReason(error)}`);
      },
      cleanup,
    }
  );

  return {
    context: runtimeContext,
    runtime: projectRuntime,
    cleanup,
    status: buildRuntimeStatus,
    handleRequest: handleIpcRequest,
    socket_path: listenProjectSocket
      ? socketPath(projectRoot)
      : (registrySocketPath || ""),
  };
}

function stopDaemon(projectRoot, options = {}) {
  const pid = readPid(projectRoot);
  const pids = new Set(socketOwnerDaemonPids(projectRoot));
  if (pid && isPidFileDaemonForProject(projectRoot, pid, pids)) {
    pids.add(pid);
  }
  for (const p of findAllProjectDaemonPids(projectRoot)) {
    pids.add(p);
  }
  const source = String(
    options.source
      || process.env.UFOO_DAEMON_STOP_SOURCE
      || `pid=${process.pid} cwd=${process.cwd()} argv=${process.argv.join(" ")}`
  ).slice(0, 1200);
  appendControlLog(
    projectRoot,
    `stop requested source=${JSON.stringify(source)} pid_file=${pid || ""} target_pids=[${Array.from(pids).join(",")}]`
  );
  let killed = false;
  for (const targetPid of pids) {
    try {
      process.kill(targetPid, "SIGTERM");
      killed = true;
    } catch {
      // ignore kill errors (e.g., already dead)
    }
  }
  const started = Date.now();
  while (Date.now() - started < 1500) {
    let anyAlive = false;
    for (const targetPid of pids) {
      if (pidAlive(targetPid)) {
        anyAlive = true;
      }
    }
    if (!anyAlive) break;
  }
  // Force kill if still alive.
  for (const targetPid of pids) {
    try {
      if (pidAlive(targetPid)) {
        process.kill(targetPid, "SIGKILL");
        killed = true;
      }
    } catch {
      // ignore if already dead
    }
  }

  const stillAlive = Array.from(pids).filter((targetPid) => pidAlive(targetPid));
  if (stillAlive.length > 0) {
    appendControlLog(projectRoot, `stop failed still_alive=[${stillAlive.join(",")}]`);
    return false;
  }

  try {
    fs.unlinkSync(pidPath(projectRoot));
  } catch {
    // ignore
  }
  removeSocket(projectRoot);

  // 清理锁文件
  try {
    const lockFile = path.join(getUfooPaths(projectRoot).runDir, "daemon.lock");
    if (fs.existsSync(lockFile)) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // ignore
  }

  try {
    if (!isGlobalControllerProjectRoot(projectRoot)) {
      markProjectStopped(projectRoot);
    }
  } catch {
    // ignore
  }

  const stopped = killed || pids.size === 0;
  appendControlLog(projectRoot, `stop completed stopped=${stopped} killed=${killed} target_count=${pids.size}`);
  return stopped;
}

module.exports = {
  startDaemon,
  startBusBridge,
  stopDaemon,
  isRunning,
  cleanupStaleState,
  socketPath,
  dispatchMessages,
};
