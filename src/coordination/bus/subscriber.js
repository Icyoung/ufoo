const { buildProjectId } = require("../../runtime/projects/projectId");
const fs = require("fs");
const path = require("path");
const { getTimestamp, isAgentPidAlive, isMetaActive, isValidTty, getTtyProcessInfo, normalizeAgentTypeAlias } = require("./utils");
const { isWakeMeta, removeWakeEndpoint, writeWakeEndpoint } = require("./wakeEndpoint");
const NicknameManager = require("./nickname");
const { isMismatchedAutoNickname } = require("./nickname");
const { spawnSync } = require("child_process");
const { appendAgentRegistryDiagnostic } = require("../state/agentRegistryDiagnostics");

function detectTerminalAppFromEnv() {
  const termProgram = process.env.TERM_PROGRAM || "";
  if (process.env.ITERM_SESSION_ID || termProgram === "iTerm.app") return "iterm2";
  if (termProgram === "Apple_Terminal") return "terminal";
  return termProgram || "";
}

/**
 * 获取当前终端的 tty 路径
 */
function resolveTtyFromPath(fdPath) {
  try {
    const real = fs.realpathSync(fdPath);
    if (real && real.startsWith("/dev/")) {
      return real;
    }
  } catch {
    // ignore
  }
  return "";
}

function normalizeTty(ttyPath) {
  if (!ttyPath) return "";
  const trimmed = String(ttyPath).trim();
  if (!trimmed || trimmed === "not a tty") return "";
  if (trimmed === "/dev/tty") return "";
  return trimmed;
}

function tryTtyWithStdin(fd) {
  try {
    const res = spawnSync("tty", {
      stdio: [fd, "pipe", "ignore"],
      encoding: "utf8",
    });
    if (res && res.status === 0) {
      const out = normalizeTty(res.stdout || "");
      if (out) return out;
    }
  } catch {
    // ignore
  }
  return "";
}

function getTtyPath() {
  // 0) Honor explicit ttyPath from node stdio if present (useful for tests)
  const stdinTtyPath = normalizeTty(process.stdin?.ttyPath || "");
  if (stdinTtyPath) return stdinTtyPath;

  // 1) Try stdin directly (inherits real tty if present)
  let ttyPath = tryTtyWithStdin(0);
  if (ttyPath) return ttyPath;

  // 2) Try controlling tty explicitly (works even if stdin is detached)
  try {
    const fd = fs.openSync("/dev/tty", "r");
    ttyPath = tryTtyWithStdin(fd);
    fs.closeSync(fd);
    if (ttyPath) return ttyPath;
  } catch {
    // ignore
  }

  // 3) Fallback to stdout/stderr device paths
  if (process.stdout.isTTY) {
    ttyPath = normalizeTty(resolveTtyFromPath("/dev/stdout"));
    if (ttyPath) return ttyPath;
  }
  if (process.stderr.isTTY) {
    ttyPath = normalizeTty(resolveTtyFromPath("/dev/stderr"));
    if (ttyPath) return ttyPath;
  }

  // Final fallback to controlling tty path (may be /dev/tty)
  return normalizeTty(resolveTtyFromPath("/dev/tty"));
}

function getJoinedPid() {
  const raw = process.env.UFOO_PARENT_PID || "";
  const parsed = parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return process.pid;
}

function isInternalLaunchMode(meta) {
  const mode = String(meta?.launch_mode || "").trim();
  return mode === "internal";
}

function hasProviderSession(meta) {
  return typeof meta?.provider_session_id === "string" && meta.provider_session_id.trim() !== "";
}

function isManagedMcpRegistration(meta) {
  return Boolean(meta && meta.mcp_bridge === true && meta.mcp_agent_handle_hash);
}

function isRecentMcpHeartbeat(meta, nowMs = Date.now()) {
  const lastSeenMs = Date.parse(String(meta?.last_seen || ""));
  return Number.isFinite(lastSeenMs) && nowMs - lastSeenMs <= 30 * 1000;
}

/**
 * 订阅者管理
 */
class SubscriberManager {
  constructor(busData, queueManager, options = {}) {
    this.projectId = options.projectRoot ? buildProjectId(options.projectRoot) : null;
    this.busData = busData;
    this.queueManager = queueManager;
    this.agentsFile = options.agentsFile || "";
  }

  logRegistry(event, payload = {}) {
    appendAgentRegistryDiagnostic(this.agentsFile, event, payload);
  }

  /**
   * 检查订阅者的 pending.jsonl 或在途 processing.* 文件中是否仍有未投递/在途消息
   * 读取失败时保守返回 true，避免误删未投递或在途消息
   */
  hasUndeliveredPending(subscriber) {
    try {
      const queueDir = this.queueManager.getQueueDir
        ? this.queueManager.getQueueDir(subscriber)
        : "";
      const pendingPath = this.queueManager.getPendingPath
        ? this.queueManager.getPendingPath(subscriber)
        : (queueDir ? path.join(queueDir, "pending.jsonl") : "");
      if (pendingPath && fs.existsSync(pendingPath)) {
        if (fs.readFileSync(pendingPath, "utf8").trim().length > 0) return true;
      }
      const dir = queueDir || (pendingPath ? path.dirname(pendingPath) : "");
      if (dir && fs.existsSync(dir)) {
        const entries = fs.readdirSync(dir);
        if (entries.some((name) => name.startsWith("pending.jsonl.processing."))) {
          return true;
        }
      }
      return false;
    } catch {
      return true;
    }
  }

  cleanupSubscriberArtifacts(subscriber) {
    if (!subscriber || !this.queueManager) return;
    // pending.jsonl 里还有未投递消息时绝不能删队列目录和 offset 文件，
    // 保留给订阅者复活或重新激活后继续投递；长期清理由其他机制负责。
    if (this.hasUndeliveredPending(subscriber)) return;
    try {
      const queueDir = this.queueManager.getQueueDir
        ? this.queueManager.getQueueDir(subscriber)
        : "";
      if (queueDir) {
        fs.rmSync(queueDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup errors
    }
    try {
      const offsetPath = this.queueManager.getOffsetPath
        ? this.queueManager.getOffsetPath(subscriber)
        : "";
      if (offsetPath) {
        fs.rmSync(offsetPath, { force: true });
      }
    } catch {
      // ignore cleanup errors
    }
  }

  async cleanupDuplicateTty(currentSubscriber, ttyPath, options = {}) {
    if (!ttyPath) return null;
    if (!this.busData.agents) return null;

    const currentAgentType = String(options.agentType || "").trim();
    let inheritedNickname = null;
    const entries = Object.entries(this.busData.agents);
    for (const [id, meta] of entries) {
      if (id === currentSubscriber) continue;
      const metaTtyRaw = meta?.tty || "";
      const metaTty = isValidTty(metaTtyRaw)
        ? metaTtyRaw
        : (typeof this.queueManager?.readTty === "function" ? await this.queueManager.readTty(id) : "");
      if (!metaTty) continue;
      if (metaTty === ttyPath) {
        const sameAgentType = !currentAgentType || normalizeAgentTypeAlias(meta?.agent_type) === normalizeAgentTypeAlias(currentAgentType);
        // Inherit user-set nickname only when replacing the same agent type.
        if (
          sameAgentType
          && meta.nickname
          && !inheritedNickname
          && !isMismatchedAutoNickname(meta.nickname, currentAgentType)
        ) {
          inheritedNickname = meta.nickname;
        }
        // Remove stale subscriber using same tty
        this.logRegistry("cleanup_duplicate_tty", {
          source: "bus.subscriber.cleanupDuplicateTty",
          subscriber: id,
          replacement: currentSubscriber,
          tty: ttyPath,
          same_agent_type: sameAgentType,
          status: meta?.status || "",
          nickname: meta?.nickname || "",
        });
        delete this.busData.agents[id];
        // Migrate undelivered messages to the replacement subscriber before
        // removing the stale queue, so a tty takeover does not drop them.
        try {
          const dq = this.queueManager.getDeliveryQueue && this.queueManager.getDeliveryQueue(id);
          const undelivered = dq && typeof dq.readPending === "function" ? dq.readPending() : [];
          for (const event of undelivered) {
            await this.queueManager.appendPending(currentSubscriber, event);
          }
          if (undelivered.length > 0 && typeof this.queueManager.clearPending === "function") {
            await this.queueManager.clearPending(id);
          }
        } catch {
          // best-effort migration; the guard below keeps the queue if it failed
        }
        this.cleanupSubscriberArtifacts(id);
      }
    }
    return inheritedNickname;
  }

  /**
   * 加入总线
   */
  async join(sessionId, agentType, nickname = null, options = {}) {
    if (normalizeAgentTypeAlias(agentType) === "ucode") agentType = "ucode";
    // Special case: ufoo-agent uses fixed ID without suffix; honor explicit
    // stable subscriberId when resuming an existing session (e.g. acp:gemini:id).
    const explicitSubscriberId = typeof options.subscriberId === "string" ? options.subscriberId.trim() : "";
    const subscriber = (sessionId === "ufoo-agent")
      ? "ufoo-agent"
      : (explicitSubscriberId || `${agentType}:${sessionId}`);

    if (!this.busData.agents) {
      this.busData.agents = {};
    }

    const nicknameManager = new NicknameManager(this.busData);

    // 检查是否是重新加入（rejoin）
    const existingMeta = this.busData.agents[subscriber];
    const existingNicknameMismatched = Boolean(
      existingMeta
      && existingMeta.nickname
      && isMismatchedAutoNickname(existingMeta.nickname, agentType)
    );
    let finalNickname = nickname;

    if (nickname) {
      // 新昵称，检查冲突
      if (nicknameManager.nicknameExists(nickname, subscriber)) {
        throw new Error(`Nickname "${nickname}" already exists`);
      }
      finalNickname = nickname;
    } else if (
      existingMeta
      && existingMeta.nickname
      && !existingNicknameMismatched
    ) {
      // 重新加入，保留原昵称
      finalNickname = existingMeta.nickname;
    } else {
      // 自动生成昵称（并标记占用，避免并发重复）
      finalNickname = nicknameManager.generateAutoNickname(agentType);
      nicknameManager.setNickname(subscriber, finalNickname);
    }


    const wakeJoin = options.wake && typeof options.wake === "object";
    const processlessJoin = options.processless === true || wakeJoin;
    const explicitLaunchMode = wakeJoin
      ? "wake"
      : (typeof options.launchMode === "string" ? options.launchMode.trim() : "");
    const envLaunchMode = typeof process.env.UFOO_LAUNCH_MODE === "string"
      ? process.env.UFOO_LAUNCH_MODE.trim()
      : "";
    const preservedLaunchMode = existingMeta?.launch_mode || "";
    const inferredLaunchMode = processlessJoin ? "" : (process.env.TMUX_PANE ? "tmux" : "");
    const launchMode = explicitLaunchMode || envLaunchMode || preservedLaunchMode || inferredLaunchMode;
    const overridePid = Number.isFinite(options.parentPid) && options.parentPid > 0
      ? options.parentPid
      : null;
    const hasOverrideTty = Object.prototype.hasOwnProperty.call(options, "tty");
    const overrideTty = (typeof options.tty === "string" && isValidTty(options.tty.trim()))
      ? options.tty.trim()
      : "";
    const detectedTty = (processlessJoin || launchMode === "internal") ? "" : (hasOverrideTty ? overrideTty : getTtyPath());
    const tty = overrideTty || (isValidTty(detectedTty) ? detectedTty : "");
    const preservedTty = !tty && !processlessJoin && launchMode !== "internal" && isValidTty(existingMeta?.tty)
      ? existingMeta.tty
      : "";
    const finalTty = processlessJoin ? "" : (tty || preservedTty);
    const ttyInfo = finalTty ? getTtyProcessInfo(finalTty) : null;

    // 清理同一 tty 的旧订阅者（避免重复启动污染）
    // Inherit nickname from displaced entry when this is a new subscriber
    // with no explicit nickname (e.g. session restart on same TTY)
    const inheritedNickname = processlessJoin ? null : await this.cleanupDuplicateTty(subscriber, finalTty, { agentType });
    if (inheritedNickname && !nickname && !existingMeta) {
      finalNickname = inheritedNickname;
    }

    // 更新订阅者信息（保留已有字段，如 provider_session_*）
    const preserved = existingMeta && typeof existingMeta === "object"
      ? { ...existingMeta }
      : {};
    if (options.clearSuperseded === true) {
      delete preserved.mcp_superseded_by;
      delete preserved.mcp_revoked_at;
    }
    const explicitTmuxPane = typeof options.tmuxPane === "string" ? options.tmuxPane.trim() : "";
    const envTmuxPane = typeof process.env.TMUX_PANE === "string" ? process.env.TMUX_PANE.trim() : "";
    const preservedTmuxPane = typeof existingMeta?.tmux_pane === "string" ? existingMeta.tmux_pane.trim() : "";
    const tmuxPane = processlessJoin ? "" : (explicitTmuxPane || envTmuxPane || preservedTmuxPane);

    const hostInjectSock = typeof options.hostInjectSock === "string"
      ? options.hostInjectSock.trim()
      : "";
    const hostDaemonSock = typeof options.hostDaemonSock === "string"
      ? options.hostDaemonSock.trim()
      : "";
    const hostName = typeof options.hostName === "string"
      ? options.hostName.trim()
      : "";
    const hostSessionId = typeof options.hostSessionId === "string"
      ? options.hostSessionId.trim()
      : "";
    const hostCapabilities = options.hostCapabilities && typeof options.hostCapabilities === "object"
      ? { ...options.hostCapabilities }
      : null;

    this.busData.agents[subscriber] = {
      ...preserved,
      agent_type: agentType,
      nickname: finalNickname,
      project_id: this.projectId,
      subscriber_id: subscriber,
      status: "active",
      runtime_status: "running",
      activity_state: "starting",
      activity_since: getTimestamp(),
      joined_at: existingMeta?.joined_at || getTimestamp(),
      last_seen: getTimestamp(),
      pid: processlessJoin ? 0 : (overridePid || getJoinedPid()),
      tty: processlessJoin ? "" : finalTty,
      tty_shell_pid: processlessJoin ? 0 : (ttyInfo?.shellPid || 0),
      tmux_pane: tmuxPane,
      launch_mode: launchMode,
      ...(wakeJoin ? { activity_state: "idle" } : {}),
    };
    if (wakeJoin) {
      try {
        const saved = writeWakeEndpoint(options.projectRoot, subscriber, options.wake);
        this.busData.agents[subscriber].wake_adapter = saved.adapter;
      } catch (error) {
        if (existingMeta) this.busData.agents[subscriber] = existingMeta;
        else delete this.busData.agents[subscriber];
        throw error;
      }
    }

    if (hostInjectSock) {
      this.busData.agents[subscriber].host_inject_sock = hostInjectSock;
    }
    if (hostDaemonSock) {
      this.busData.agents[subscriber].host_daemon_sock = hostDaemonSock;
    }
    if (hostName) {
      this.busData.agents[subscriber].host_name = hostName;
    }
    if (hostSessionId) {
      this.busData.agents[subscriber].host_session_id = hostSessionId;
    }
    if (hostCapabilities) {
      this.busData.agents[subscriber].host_capabilities = hostCapabilities;
    }

    const terminalApp = options.terminalApp || detectTerminalAppFromEnv();
    if (terminalApp) {
      this.busData.agents[subscriber].terminal_app = terminalApp;
    }

    // 如果传入了 providerSessionId（从旧 session 恢复），设置它
    if (options.providerSessionId) {
      this.busData.agents[subscriber].provider_session_id = options.providerSessionId;
    }

    // 保存 tty 信息
    if (this.busData.agents[subscriber].tty) {
      await this.queueManager.saveTty(
        subscriber,
        this.busData.agents[subscriber].tty
      );
    } else {
      // 清理旧 tty 文件，避免错误注入
      try {
        const ttyPath = this.queueManager.getTtyPath(subscriber);
        if (ttyPath && fs.existsSync(ttyPath)) {
          fs.rmSync(ttyPath, { force: true });
        }
      } catch {
        // ignore
      }
    }

    // 创建队列目录
    this.queueManager.ensureQueueDir(subscriber);

    return {
      subscriber,
      nickname: finalNickname,
    };
  }

  /**
   * 离开总线
   */
  async leave(subscriber, options = {}) {
    if (!this.busData.agents || !this.busData.agents[subscriber]) {
      return false;
    }

    this.busData.agents[subscriber].status = "inactive";
    this.busData.agents[subscriber].activity_state = "";
    this.busData.agents[subscriber].last_seen = getTimestamp();
    if (options.projectRoot) removeWakeEndpoint(options.projectRoot, subscriber);
    this.cleanupSubscriberArtifacts(subscriber);

    return true;
  }

  /**
   * 重命名订阅者
   */
  async rename(subscriber, newNickname, options = {}) {
    if (!this.busData.agents || !this.busData.agents[subscriber]) {
      throw new Error(`Subscriber "${subscriber}" not found`);
    }

    const nicknameManager = new NicknameManager(this.busData);

    // 检查昵称冲突
    if (nicknameManager.nicknameExists(newNickname, subscriber)) {
      throw new Error(`Nickname "${newNickname}" already exists`);
    }

    const oldNickname = this.busData.agents[subscriber].nickname;
    this.busData.agents[subscriber].nickname = newNickname;

    return { subscriber, oldNickname, newNickname };
  }

  /**
   * 获取所有在线订阅者
   */
  getActiveSubscribers() {
    if (!this.busData.agents) return [];

    return Object.entries(this.busData.agents)
      .filter(([, meta]) => isMetaActive(meta))
      .map(([id, meta]) => ({ id, ...meta }));
  }

  /**
   * 获取订阅者信息
   */
  getSubscriber(subscriber) {
    return this.busData.agents?.[subscriber] || null;
  }

  /**
   * 更新订阅者的最后活动时间（不触碰已失活、撤销或被取代的订阅者）
   */
  updateLastSeen(subscriber) {
    const meta = this.busData.agents && this.busData.agents[subscriber];
    if (!meta) return;
    if (meta.status === "inactive" || meta.mcp_revoked_at || meta.mcp_superseded_by) return;
    meta.last_seen = getTimestamp();
  }

  /**
   * 清理不活跃的订阅者
   */
  cleanupInactive() {
    if (!this.busData.agents) return;

    for (const [id, meta] of Object.entries(this.busData.agents)) {
      if (isWakeMeta(meta)) continue;
      if (isManagedMcpRegistration(meta)) {
        const revoked = Boolean(meta.mcp_revoked_at || meta.mcp_superseded_by);
        const expiresAtMs = Date.parse(String(meta.mcp_lease_expires_at || ""));
        const expired = revoked || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now();
        if (!expired) {
          continue;
        }
        if (meta.status === "active") {
          this.logRegistry("cleanup_inactive_mark", {
            source: "bus.subscriber.cleanupInactive",
            subscriber: id,
            reason: revoked ? "mcp_agent_revoked_or_superseded" : "mcp_agent_lease_expired",
            status: meta.status || "",
            launch_mode: meta.launch_mode || "",
            last_seen: meta.last_seen || "",
            lease_expires_at: meta.mcp_lease_expires_at || "",
          });
          meta.status = "inactive";
          meta.activity_state = "";
          if (!meta.mcp_revoked_at) meta.mcp_revoked_at = getTimestamp();
          this.cleanupSubscriberArtifacts(id);
        }
        continue;
      }
      if (isInternalLaunchMode(meta)) {
        const recoverable = hasProviderSession(meta);
        if (meta.status === "inactive") {
          if (!recoverable) {
            this.logRegistry("cleanup_inactive_delete", {
              source: "bus.subscriber.cleanupInactive",
              subscriber: id,
              reason: "internal_already_inactive_without_provider_session",
              status: meta.status || "",
              launch_mode: meta.launch_mode || "",
              pid: meta.pid || 0,
              tty: meta.tty || "",
              last_seen: meta.last_seen || "",
            });
            delete this.busData.agents[id];
            this.cleanupSubscriberArtifacts(id);
          }
          continue;
        }
        if (!isMetaActive(meta)) {
          if (recoverable) {
            this.logRegistry("cleanup_inactive_mark", {
              source: "bus.subscriber.cleanupInactive",
              subscriber: id,
              reason: "internal_inactive_but_recoverable_provider_session",
              status: meta.status || "",
              launch_mode: meta.launch_mode || "",
              pid: meta.pid || 0,
              tty: meta.tty || "",
              last_seen: meta.last_seen || "",
            });
            meta.status = "inactive";
            meta.activity_state = "";
            meta.last_seen = getTimestamp();
            this.cleanupSubscriberArtifacts(id);
          } else {
            this.logRegistry("cleanup_inactive_delete", {
              source: "bus.subscriber.cleanupInactive",
              subscriber: id,
              reason: "internal_inactive_without_provider_session",
              status: meta.status || "",
              launch_mode: meta.launch_mode || "",
              pid: meta.pid || 0,
              tty: meta.tty || "",
              last_seen: meta.last_seen || "",
            });
            delete this.busData.agents[id];
            this.cleanupSubscriberArtifacts(id);
          }
        }
        continue;
      }
      if (meta.status === "active" && !isMetaActive(meta)) {
        this.logRegistry("cleanup_inactive_mark", {
          source: "bus.subscriber.cleanupInactive",
          subscriber: id,
          reason: "active_meta_failed_liveness",
          status: meta.status || "",
          launch_mode: meta.launch_mode || "",
          pid: meta.pid || 0,
          tty: meta.tty || "",
          tty_shell_pid: meta.tty_shell_pid || 0,
          last_seen: meta.last_seen || "",
        });
        meta.status = "inactive";
        meta.activity_state = "";
        meta.last_seen = getTimestamp();
        this.cleanupSubscriberArtifacts(id);
      }
    }
  }
}

module.exports = SubscriberManager;
