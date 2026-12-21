const fs = require("fs");
const path = require("path");
const {
  getTimestamp,
  getDate,
  readJSONL,
  appendJSONL,
  readLastLine,
  isPidAlive,
  normalizeAgentTypeAlias,
  logWarn,
} = require("./utils");
const NicknameManager = require("./nickname");
const { buildMessageData } = require("./messageMeta");
const { getUfooPaths } = require("../state/paths");
const { buildProjectId } = require("../../runtime/projects/projectId");
const { QUEUE_TYPES, normalizeQueueEnvelope } = require("./deliveryQueue");
const { isInternalAgentMeta } = require("../../runtime/contracts/agentMode");
const { isWakeMeta } = require("./wakeEndpoint");
const { resolveRegistrationState } = require("./listenerLease");
const { touchSessionActivity } = require("../../storage/repositories/sessionRepo");
const { touchProjectActivity } = require("../../storage/repositories/projectRepo");

const SEQ_LOCK_TIMEOUT_MS = 5000;
const SEQ_LOCK_POLL_MS = 25;
const SEQ_LOCK_STALE_MS = 30000;

/**
 * 消息管理器
 */
class MessageManager {
  constructor(busDir, busData, queueManager, options = {}) {
    this.busDir = busDir;
    this.busData = busData;
    this.queueManager = queueManager;
    this.eventsDir = path.join(busDir, "events");
    this.seqFile = path.join(busDir, "seq.counter");
    this.seqLockFile = path.join(busDir, "seq.counter.lock");
    this.projectRoot = typeof options.projectRoot === "string" && options.projectRoot.trim()
      ? options.projectRoot
      : "";
    this.warn = typeof options.warn === "function" ? options.warn : logWarn;
    this.preSendHooks = Array.isArray(options.preSendHooks) ? options.preSendHooks.slice() : [];
    if (options.enableGroupPolicyHook === true && this.projectRoot) {
      this.preSendHooks.push((context) => this.checkGroupSoftPolicy(context));
    }
  }

  /**
   * 从 events 日志中恢复最大序号（仅用于 counter 缺失时）
   */
  readMaxSeqFromEvents() {
    let maxSeq = 0;
    if (!fs.existsSync(this.eventsDir)) {
      return maxSeq;
    }

    const files = fs.readdirSync(this.eventsDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .reverse(); // 从最新的文件开始读

    for (const file of files) {
      const filePath = path.join(this.eventsDir, file);
      const lastLine = readLastLine(filePath);

      if (lastLine) {
        try {
          const event = JSON.parse(lastLine);
          if (event.seq && event.seq > maxSeq) {
            maxSeq = event.seq;
            break; // 找到最大 seq 后立即退出
          }
        } catch {
          // 忽略解析错误
        }
      }
    }

    return maxSeq;
  }

  readSeqCounter() {
    try {
      const raw = fs.readFileSync(this.seqFile, "utf8").trim();
      const parsed = parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    } catch {
      // ignore
    }
    return 0;
  }

  writeSeqCounter(seq) {
    fs.mkdirSync(path.dirname(this.seqFile), { recursive: true });
    fs.writeFileSync(this.seqFile, `${seq}\n`, "utf8");
  }

  cleanupStaleSeqLock() {
    if (!fs.existsSync(this.seqLockFile)) return;
    let shouldRemove = false;

    try {
      const raw = fs.readFileSync(this.seqLockFile, "utf8").trim();
      const pid = parseInt(raw, 10);
      if (!Number.isFinite(pid) || pid <= 0) {
        shouldRemove = true;
      } else if (!isPidAlive(pid)) {
        shouldRemove = true;
      }
    } catch {
      shouldRemove = true;
    }

    if (!shouldRemove) {
      try {
        const stat = fs.statSync(this.seqLockFile);
        if (Date.now() - stat.mtimeMs > SEQ_LOCK_STALE_MS) {
          shouldRemove = true;
        }
      } catch {
        shouldRemove = true;
      }
    }

    if (shouldRemove) {
      try {
        fs.unlinkSync(this.seqLockFile);
      } catch {
        // ignore stale lock cleanup errors
      }
    }
  }

  async acquireSeqLock() {
    const deadline = Date.now() + SEQ_LOCK_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const fd = fs.openSync(this.seqLockFile, "wx");
        fs.writeSync(fd, `${process.pid}\n`);
        return fd;
      } catch (err) {
        if (err && err.code === "EEXIST") {
          this.cleanupStaleSeqLock();
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => setTimeout(resolve, SEQ_LOCK_POLL_MS));
          continue;
        }
        throw err;
      }
    }
    throw new Error("Failed to acquire sequence lock");
  }

  releaseSeqLock(lockFd) {
    try {
      if (typeof lockFd === "number") {
        fs.closeSync(lockFd);
      }
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(this.seqLockFile)) {
        fs.unlinkSync(this.seqLockFile);
      }
    } catch {
      // ignore
    }
  }

  /**
   * 获取下一个全局序号（文件锁保证跨进程原子递增）
   */
  async getNextSeq() {
    const lockFd = await this.acquireSeqLock();
    try {
      let current = this.readSeqCounter();
      if (current === 0) {
        current = this.readMaxSeqFromEvents();
      }
      const next = current + 1;
      this.writeSeqCounter(next);
      return next;
    } finally {
      this.releaseSeqLock(lockFd);
    }
  }

  /**
   * 解析目标（支持昵称、代理类型、订阅者 ID）
   */
  resolveTarget(target) {
    if (target && typeof target === "object") {
      return this.projectRoot && target.project_id === buildProjectId(this.projectRoot)
        && Object.hasOwn(this.busData.agents || {}, target.subscriber_id) ? [target.subscriber_id] : [];
    }
    const nicknameManager = new NicknameManager(this.busData);
    const normalizedTarget = normalizeAgentTypeAlias(target);
    const controllerTarget = target === "ufoo-agent";

    // 0. Exact subscriber ID match (allows ids without ":" e.g. "ufoo-agent")
    const subscribers = this.busData.agents || {};
    if (target && typeof target === "string" && subscribers[target]) {
      return [target];
    }

    // Reserved controller ID should never fan out to legacy typed aliases.
    if (controllerTarget) {
      try {
        const queueDir = this.queueManager && this.queueManager.getQueueDir
          ? this.queueManager.getQueueDir(target)
          : path.join(this.busDir, "queues", target);
        if (queueDir && fs.existsSync(queueDir)) {
          return [target];
        }
      } catch {
        // ignore queue lookup errors
      }
      return [];
    }

    // 1. 尝试作为订阅者 ID
    if (target.includes(":")) {
      return [target];
    }

    // 2. 尝试作为昵称
    const byNickname = nicknameManager.resolveNickname(target);
    if (byNickname) {
      return [byNickname];
    }

    // 4. 尝试作为代理类型（匹配所有该类型的订阅者）
    const isActive = (meta) => !meta || meta.status === "active";

    const byType = Object.entries(subscribers)
      .filter(([, meta]) => normalizeAgentTypeAlias(meta.agent_type) === normalizedTarget && isActive(meta))
      .map(([id]) => id);

    if (byType.length > 0) {
      return byType;
    }

    // 5. 通配符（所有活跃订阅者）
    if (target === "*") {
      return Object.entries(subscribers)
        .filter(([, meta]) => isActive(meta))
        .map(([id]) => id);
    }

    // 未找到目标
    return [];
  }

  /**
   * 检查目标是否匹配订阅者
   */
  targetMatches(target, subscriber) {
    const normalizedTarget = normalizeAgentTypeAlias(target);
    // 精确匹配
    if (target === subscriber) return true;

    // 代理类型匹配
    const meta = this.busData.agents?.[subscriber];
    if (meta && normalizedTarget === normalizeAgentTypeAlias(meta.agent_type)) return true;

    // 昵称匹配
    if (meta?.nickname === target) return true;

    // 通配符
    if (target === "*") return true;

    return false;
  }

  readActiveGroupStates() {
    if (!this.projectRoot) return [];
    const groupsDir = getUfooPaths(this.projectRoot).groupsDir;
    if (!fs.existsSync(groupsDir)) return [];

    const groups = [];
    let files = [];
    try {
      files = fs.readdirSync(groupsDir, { withFileTypes: true })
        .filter((item) => item.isFile() && item.name.endsWith(".json"))
        .map((item) => path.join(groupsDir, item.name))
        .sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
    } catch {
      return [];
    }

    for (const filePath of files) {
      try {
        const runtime = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const status = typeof runtime.status === "string" ? runtime.status : "";
        if (status === "active" || status === "starting") {
          groups.push(runtime);
        }
      } catch {
        // Ignore malformed runtime files; policy warnings must never block send.
      }
    }
    return groups;
  }

  findGroupMember(runtime = {}, subscriberId = "") {
    const members = Array.isArray(runtime.members) ? runtime.members : [];
    const target = typeof subscriberId === "string" ? subscriberId.trim() : "";
    if (!target) return null;

    return members.find((member) => {
      if (!member || typeof member !== "object") return false;
      return member.subscriber_id === target
        || member.bootstrapped_subscriber_id === target
        || member.nickname === target;
    }) || null;
  }

  checkGroupSoftPolicy({ publisher, targets } = {}) {
    const resolvedTargets = Array.isArray(targets) ? targets : [];
    if (!publisher || resolvedTargets.length === 0) return [];

    const groups = this.readActiveGroupStates();
    if (groups.length === 0) return [];

    const warnings = [];
    const seen = new Set();

    for (const runtime of groups) {
      const publisherMember = this.findGroupMember(runtime, publisher);
      if (!publisherMember) continue;

      const publisherNickname = publisherMember.nickname
        || publisher;
      for (const targetSubscriber of resolvedTargets) {
        const targetMember = this.findGroupMember(runtime, targetSubscriber);
        if (!targetMember || targetMember === publisherMember) continue;

        const acceptFrom = Array.isArray(targetMember.accept_from)
          ? targetMember.accept_from.filter((item) => typeof item === "string" && item.trim())
          : [];
        const allowed = acceptFrom.includes(publisherNickname)
          || acceptFrom.includes(publisher);

        if (allowed) continue;

        const groupId = runtime.group_id || "unknown-group";
        const targetNickname = targetMember.nickname
          || targetSubscriber;
        const key = `${groupId}:${publisherNickname}:${targetNickname}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const allowedText = acceptFrom.length > 0 ? acceptFrom.join(", ") : "none";
        warnings.push(
          `group policy warning: ${publisherNickname} -> ${targetNickname} violates accept_from for group ${groupId}; allowed: ${allowedText}`
        );
      }
    }

    return warnings;
  }

  async runPreSendHooks(context) {
    if (!Array.isArray(this.preSendHooks) || this.preSendHooks.length === 0) {
      return [];
    }

    const warnings = [];
    for (const hook of this.preSendHooks) {
      if (typeof hook !== "function") continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        const result = await hook(context);
        if (Array.isArray(result)) {
          warnings.push(...result.filter(Boolean).map((item) => String(item)));
        } else if (typeof result === "string" && result) {
          warnings.push(result);
        } else if (result && typeof result.message === "string") {
          warnings.push(result.message);
        }
      } catch (err) {
        warnings.push(`preSendHook failed: ${err && err.message ? err.message : err}`);
      }
    }

    for (const warning of warnings) {
      this.warn(warning);
    }
    return warnings;
  }

  /**
   * 派单准入检查（与目标解析分离，避免全局破坏离线留言/可恢复 worker）
   */
  validateDispatchAdmission(target, targets = [], options = {}) {
    const subscribers = this.busData.agents || {};
    const strictAdmission = options.strictAdmission === true;
    const allowOffline = options.allowOffline === true;
    const isWildcard = target === "*";
    const exactId = typeof target === "string" ? target : (target && typeof target === "object" ? target.subscriber_id : "");

    for (const sub of targets) {
      const meta = subscribers[sub];
      // Explicitly superseded targets must always be rejected with replacement guidance.
      if (meta && meta.mcp_superseded_by) {
        const err = new Error(`Target "${sub}" was superseded by ${meta.mcp_superseded_by}`);
        err.code = "target_superseded";
        err.superseded_by = meta.mcp_superseded_by;
        throw err;
      }
      if (!strictAdmission || isWildcard) continue;
      if (!meta && exactId && exactId !== "ufoo-agent" && exactId.includes(":")) {
        const err = new Error(`Target "${sub}" not found`);
        err.code = "invalid_target";
        throw err;
      }
      if (meta && meta.mcp_bridge === true && !allowOffline) {
        const regState = resolveRegistrationState(meta);
        if (regState === "expired" || regState === "revoked" || regState === "inactive") {
          const err = new Error(`Target "${sub}" registration is ${regState}; pass allow_offline=true to queue anyway`);
          err.code = regState === "expired" ? "target_expired" : "target_inactive";
          err.registration_state = regState;
          throw err;
        }
      }
    }
  }

  /**
   * 发送消息
   */
  async send(target, message, publisher = "unknown", options = {}) {
    const seq = await this.getNextSeq();
    const timestamp = getTimestamp();
    const date = getDate();

    // 解析目标
    const targets = this.resolveTarget(target);
    if (targets.length === 0) {
      throw new Error(`Target "${target}" not found`);
    }
    this.validateDispatchAdmission(target, targets, options);

    const warnings = await this.runPreSendHooks({
      publisher,
      target,
      targets,
      message,
      options,
      busData: this.busData,
      projectRoot: this.projectRoot,
    });

    const data = buildMessageData(message, options);

    // 构建事件
    const event = {
      seq,
      timestamp,
      project_id: this.projectRoot ? buildProjectId(this.projectRoot) : null,
      subscriber_ids: targets,
      type: "message/targeted",
      event: "message",
      publisher,
      target: targets.length === 1 && target !== "*" ? targets[0] : target,
      data,
    };
    const queueEvent = normalizeQueueEnvelope(event, {
      queueType: QUEUE_TYPES.AGENT_MESSAGE,
      delivery: { mode: "inject", max_inflight: 1 },
      ack: { policy: "on_delivery" },
    });

    // 写入事件日志
    const eventFile = path.join(this.eventsDir, `${date}.jsonl`);
    appendJSONL(eventFile, queueEvent);

    // 为每个目标订阅者添加到待处理队列（写入前二次校验未在并发窗口中被 supersede）
    for (const targetSubscriber of targets) {
      const latestMeta = this.busData.agents?.[targetSubscriber];
      if (latestMeta && latestMeta.mcp_superseded_by) {
        const err = new Error(`Target "${targetSubscriber}" was superseded by ${latestMeta.mcp_superseded_by}`);
        err.code = "target_superseded";
        err.superseded_by = latestMeta.mcp_superseded_by;
        throw err;
      }
      // 检查订阅者的 offset，如果已经消费过这个 seq，不再添加
      const offset = await this.queueManager.getOffset(targetSubscriber);
      if (seq > offset) {
        const wakeTarget = isWakeMeta(latestMeta);
        const queued = wakeTarget
          ? normalizeQueueEnvelope(event, {
            queueType: QUEUE_TYPES.AGENT_MESSAGE,
            delivery: { mode: "wake", gate: "none", max_inflight: 1 },
            ack: { policy: "on_consume" },
          })
          : queueEvent;
        await this.queueManager.appendPending(targetSubscriber, { ...queued, subscriber_id: targetSubscriber });
      }
    }

    if (this.projectRoot) {
      try {
        const isWorkerId = (id) => {
          const clean = String(id || "").trim();
          return Boolean(clean)
            && clean !== "ufoo-agent"
            && !clean.endsWith(":ufoo-agent")
            && clean !== "controller"
            && clean !== "user"
            && clean !== "unknown"
            && Boolean(this.busData.agents?.[clean]);
        };
        let touchedAny = false;
        for (const targetSubscriber of targets) {
          if (isWorkerId(targetSubscriber)) {
            touchSessionActivity(this.projectRoot, targetSubscriber, timestamp);
            touchedAny = true;
          }
        }
        if (isWorkerId(publisher)) {
          touchSessionActivity(this.projectRoot, publisher, timestamp);
          touchedAny = true;
        }
        if (!touchedAny) {
          touchProjectActivity(this.projectRoot, timestamp);
        }
      } catch {
        // Best-effort recency tracking; never block bus delivery.
      }
    }

    return { seq, targets, warnings };
  }

  /**
   * 广播消息
   */
  async broadcast(message, publisher = "unknown") {
    return this.send("*", message, publisher);
  }

  /**
   * 发送系统事件（非消息）
   */
  async emit(target, eventName, data = {}, publisher = "unknown", type = "status/agent") {
    const seq = await this.getNextSeq();
    const timestamp = getTimestamp();
    const date = getDate();

    // 解析目标
    const targets = this.resolveTarget(target);
    if (targets.length === 0) {
      throw new Error(`Target "${target}" not found`);
    }

    const event = {
      seq,
      timestamp,
      project_id: this.projectRoot ? buildProjectId(this.projectRoot) : null,
      subscriber_ids: targets,
      type,
      event: eventName,
      publisher,
      target: targets.length === 1 && target !== "*" ? targets[0] : target,
      data,
    };
    const queueEvent = normalizeQueueEnvelope(event);

    const eventFile = path.join(this.eventsDir, `${date}.jsonl`);
    appendJSONL(eventFile, queueEvent);

    for (const targetSubscriber of targets) {
      const offset = await this.queueManager.getOffset(targetSubscriber);
      if (seq > offset) {
        await this.queueManager.appendPending(targetSubscriber, { ...queueEvent, subscriber_id: targetSubscriber });
      }
    }

    return { seq, targets };
  }

  /**
   * 检查待处理消息
   */
  async check(subscriber) {
    const pending = await this.queueManager.readPending(subscriber);
    return pending;
  }

  /**
   * Internal runners own delivery claims and complete them after execution.
   * Model-issued acknowledgements must never claim future internal tasks.
   */
  isRunnerManaged(subscriber) {
    return isInternalAgentMeta(this.busData?.agents?.[subscriber]);
  }

  async ack(subscriber) {
    if (this.isRunnerManaged(subscriber)) return 0;
    return this.queueManager.ackPending(subscriber);
  }

  async ackThrough(subscriber, throughSeq) {
    if (this.isRunnerManaged(subscriber)) {
      const limit = Number(throughSeq);
      if (!Number.isFinite(limit) || limit <= 0) {
        throw new Error("ack --through requires a positive sequence");
      }
      return 0;
    }
    return this.queueManager.ackPendingThrough(subscriber, throughSeq);
  }

  /**
   * 消费事件（从 offset 开始）
   */
  async consume(subscriber, fromBeginning = false) {
    let offset = fromBeginning ? 0 : await this.queueManager.getOffset(subscriber);
    const consumed = [];

    // 读取所有事件文件
    if (!fs.existsSync(this.eventsDir)) {
      return { consumed, newOffset: offset };
    }

    const files = fs.readdirSync(this.eventsDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort(); // 按日期排序

    for (const file of files) {
      const filePath = path.join(this.eventsDir, file);
      const events = readJSONL(filePath);

      for (const event of events) {
        if (event.seq <= offset) continue;

        // 检查是否针对此订阅者
        if (
          Array.isArray(event.subscriber_ids) ? event.subscriber_ids.includes(subscriber)
            : this.targetMatches(event.target, subscriber)
        ) {
          consumed.push(event);
          offset = Math.max(offset, event.seq);
        }
      }
    }

    // 更新 offset
    if (consumed.length > 0) {
      await this.queueManager.setOffset(subscriber, offset);
    }

    return { consumed, newOffset: offset };
  }

  /**
   * 智能路由解析（找出所有匹配的候选者）
   */
  async resolve(myId, target) {
    const subscribers = this.busData.agents || {};
    const candidates = this.resolveTarget(target)
      .filter((id) => id !== myId)
      .map((id) => [id, subscribers[id]])
      .filter(([, meta]) => meta && meta.status === "active")
      .map(([id, meta]) => {
        const nickname = meta.nickname;
        return {
          id,
          ...(nickname ? { nickname } : {}),
          agent_type: meta.agent_type,
          last_seen: meta.last_seen,
        };
      });

    // 如果只有一个候选者，直接返回
    if (candidates.length === 1) {
      return { single: candidates[0].id, candidates };
    }

    // 多个候选者，返回列表供调用者选择
    return { single: null, candidates };
  }
}

module.exports = MessageManager;
