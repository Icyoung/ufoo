"use strict";

const { buildProjectId } = require("../projects/projectId");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const path = require("path");
const EventBus = require("../../coordination/bus");
const {
  acquireListenerLease,
  evaluateAgentStates,
  heartbeatListenerLease,
  invalidateListenerLeases,
  registerInProcessListenerHook,
  releaseListenerLease,
  verifyListenerLease,
} = require("../../coordination/bus/listenerLease");
const {
  recordMessagesReceived,
  recordReportPhase,
} = require("../../coordination/bus/deliveryTracker");
const {
  CODEX_APP_SERVER_DELIVERY,
  isCodexThreadId,
  normalizeCodexNativeDeliveryMode,
  probeCodexAppServerThread,
  resolveCodexThreadId,
} = require("../../coordination/bus/codexAppServerDelivery");
const { subscriberToSafeName, writeFileAtomic } = require("../../coordination/bus/utils");
const { updateAgentsData } = require("../../coordination/state/agentsStore");
const { enqueueAgentReport } = require("./reportControlBus");
const { isRunning } = require("./index");
const {
  resolveDaemonEndpoint,
  routeDaemonRequest,
} = require("./endpoint");
const { IPC_REQUEST_TYPES } = require("../contracts/eventContract");
const {
  MCP_WAIT_FOR_MESSAGE_DEFAULT_TIMEOUT_SECONDS,
  MCP_WAIT_FOR_MESSAGE_MAX_TIMEOUT_SECONDS,
} = require("../contracts/mcpContract");
const {
  checkAndCleanupNickname,
} = require("./nicknameScope");

const WAIT_FOR_MESSAGE_DEFAULT_TIMEOUT_SECONDS = MCP_WAIT_FOR_MESSAGE_DEFAULT_TIMEOUT_SECONDS;
const WAIT_FOR_MESSAGE_MAX_TIMEOUT_SECONDS = MCP_WAIT_FOR_MESSAGE_MAX_TIMEOUT_SECONDS;
const WAIT_FOR_MESSAGE_POLL_INTERVAL_MS = 1000;
const WAIT_FOR_MESSAGE_HEARTBEAT_INTERVAL_MS = 15000;
const MCP_AGENT_LEASE_TTL_MS = 24 * 60 * 60 * 1000;
const MCP_AGENT_RECENT_HEARTBEAT_MS = 30 * 1000;

function nowIso() {
  return new Date().toISOString();
}

function normalizeBusAgentType(agentType = "") {
  const value = String(agentType || "").trim().toLowerCase();
  if (!value) return "mcp-agent";
  if (value === "claude") return "claude-code";
  if (value === "ucode") return "ucode";
  return value;
}

function assertServerOwnedExternalIdentity(args = {}, fields = [], operation = "register_agent") {
  const field = fields.find((name) => Object.prototype.hasOwnProperty.call(args, name));
  if (!field) return;
  const err = new Error(
    `${operation} ${field} is server-assigned; use the subscriber and nickname returned by ufoo`
  );
  err.code = "external_identity_field_forbidden";
  throw err;
}

function ensureBusLoaded(projectRoot) {
  const bus = new EventBus(projectRoot);
  bus.ensureBus();
  bus.loadBusData();
  return bus;
}

function assertSubscriberExists(bus, subscriber) {
  const meta = bus.subscriberManager.getSubscriber(subscriber);
  if (!meta) {
    const err = new Error(`subscriber not found: ${subscriber}`);
    err.code = "subscriber_not_found";
    throw err;
  }
  return meta;
}

function resolveSubscriberArg(args, projectRoot) {
  if (args.project_id && args.project_id !== buildProjectId(projectRoot)) throw Error("Project identity mismatch");
  const subscriber = String(args.subscriber_id || args.subscriber || args.source || "").trim();
  if (!subscriber) {
    const err = new Error("subscriber is required");
    err.code = "invalid_subscriber";
    throw err;
  }
  return subscriber;
}

function createCryptoSessionId() {
  return crypto.randomBytes(4).toString("hex");
}

function isServerAllocatedExternalSessionId(sessionId = "") {
  return /^[0-9a-f]{8}$/.test(String(sessionId || ""));
}

function createAgentHandle() {
  return crypto.randomBytes(32).toString("base64url");
}

function createWaitToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function hashAgentHandle(handle = "") {
  return crypto.createHash("sha256").update(String(handle || ""), "utf8").digest("hex");
}

function waitTokenFilePath(busDir, subscriber) {
  return path.join(busDir, "wait-tokens", `${subscriberToSafeName(subscriber)}.json`);
}

function writeWaitTokenFile(busDir, {
  projectRoot,
  projectId,
  subscriber,
  registrationGeneration,
  waitToken,
  expiresAt,
}) {
  const filePath = waitTokenFilePath(busDir, subscriber);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const payload = JSON.stringify({
    project_root: projectRoot,
    project_id: projectId,
    subscriber,
    registration_generation: registrationGeneration,
    wait_token: waitToken,
    expires_at: expiresAt,
    scope: "wait_only",
  }, null, 2);
  writeFileAtomic(filePath, `${payload}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best-effort POSIX permissions
  }
  return filePath;
}

function removeWaitTokenFile(busDir, subscriber) {
  try {
    const filePath = waitTokenFilePath(busDir, subscriber);
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
  } catch {
    // ignore cleanup errors
  }
}

function assertWaitToken(bus, subscriber, args = {}) {
  const meta = assertSubscriberExists(bus, subscriber);
  if (meta.mcp_superseded_by) {
    const err = new Error(`subscriber ${subscriber} was superseded by ${meta.mcp_superseded_by}`);
    err.code = "subscriber_superseded";
    err.superseded_by = meta.mcp_superseded_by;
    throw err;
  }
  if (!meta.mcp_wait_token_hash) {
    const err = new Error(`subscriber has no scoped wait token: ${subscriber}`);
    err.code = "wait_token_not_available";
    throw err;
  }
  const token = String(args.wait_token || args.waitToken || "").trim();
  if (!token) {
    const err = new Error("wait_token is required");
    err.code = "wait_token_required";
    throw err;
  }
  const actual = Buffer.from(hashAgentHandle(token), "hex");
  const expected = Buffer.from(String(meta.mcp_wait_token_hash || ""), "hex");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    const err = new Error("wait_token does not match this subscriber registration");
    err.code = "invalid_wait_token";
    throw err;
  }
  if (meta.status !== "active" || meta.mcp_revoked_at) {
    const err = new Error(`Agent registration is inactive: ${subscriber}`);
    err.code = "agent_lease_inactive";
    throw err;
  }
  const expiresAtMs = Date.parse(String(meta.mcp_lease_expires_at || ""));
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    const err = new Error(`Agent lease expired: ${subscriber}`);
    err.code = "agent_lease_expired";
    throw err;
  }
  const expectedGen = Number(args.expected_generation ?? args.expectedGeneration);
  const currentGen = Number(meta.registration_generation) || 1;
  if (Number.isInteger(expectedGen) && expectedGen > 0 && expectedGen !== currentGen) {
    const err = new Error(`wait_token generation mismatch (expected=${expectedGen}, current=${currentGen})`);
    err.code = "subscriber_superseded";
    err.current_generation = currentGen;
    throw err;
  }
  return meta;
}

function assertWaitAuth(bus, subscriber, args = {}) {
  const hasHandle = Boolean(String(args.agent_handle || args.agentHandle || "").trim());
  const hasWaitToken = Boolean(String(args.wait_token || args.waitToken || "").trim());
  if (hasHandle) {
    const meta = assertAgentHandle(bus, subscriber, args);
    return { meta, authKind: "agent_handle" };
  }
  if (hasWaitToken) {
    const meta = assertWaitToken(bus, subscriber, args);
    return { meta, authKind: "wait_token" };
  }
  const meta = assertAgentHandle(bus, subscriber, args);
  return { meta, authKind: "agent_handle" };
}

function leaseExpiryIso(nowMs = Date.now()) {
  return new Date(nowMs + MCP_AGENT_LEASE_TTL_MS).toISOString();
}

function extendMcpAgentLease(meta, nowMs = Date.now()) {
  meta.mcp_lease_expires_at = leaseExpiryIso(nowMs);
  delete meta.mcp_revoked_at;
  return meta.mcp_lease_expires_at;
}

function assertAgentHandle(bus, subscriber, args = {}, options = {}) {
  const meta = assertSubscriberExists(bus, subscriber);
  if (!meta.mcp_agent_handle_hash) {
    const err = new Error(`subscriber has no MCP capability: ${subscriber}`);
    err.code = "agent_handle_not_available";
    throw err;
  }
  const handle = String(args.agent_handle || args.agentHandle || "").trim();
  if (!handle) {
    const err = new Error("agent_handle is required");
    err.code = "agent_handle_required";
    throw err;
  }
  const actual = Buffer.from(hashAgentHandle(handle), "hex");
  const expected = Buffer.from(String(meta.mcp_agent_handle_hash || ""), "hex");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    const err = new Error("agent_handle does not own this subscriber");
    err.code = "invalid_agent_handle";
    throw err;
  }
  if (options.allowInactive !== true && meta.status !== "active") {
    const err = new Error(`Agent registration is inactive: ${subscriber}`);
    err.code = "agent_lease_inactive";
    throw err;
  }
  const expiresAtMs = Date.parse(String(meta.mcp_lease_expires_at || ""));
  if (
    meta.mcp_bridge === true && options.allowExpired !== true
    && (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now())
  ) {
    const err = new Error(`Agent lease expired: ${subscriber}`);
    err.code = "agent_lease_expired";
    throw err;
  }
  return meta;
}

function hasOwn(obj, key) {
  return Boolean(obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key));
}

function readExplicitNativeDeliveryArg(args = {}) {
  if (hasOwn(args, "native_delivery")) return { provided: true, raw: args.native_delivery };
  if (hasOwn(args, "nativeDelivery")) return { provided: true, raw: args.nativeDelivery };
  if (hasOwn(args.metadata, "native_delivery")) return { provided: true, raw: args.metadata.native_delivery };
  if (hasOwn(args.metadata, "nativeDelivery")) return { provided: true, raw: args.metadata.nativeDelivery };
  if (hasOwn(args.capabilities, "native_delivery")) return { provided: true, raw: args.capabilities.native_delivery };
  if (hasOwn(args.capabilities, "nativeDelivery")) return { provided: true, raw: args.capabilities.nativeDelivery };
  return { provided: false, raw: undefined };
}

function readExplicitProviderSessionIdArg(args = {}) {
  const candidates = [
    args.provider_session_id,
    args.providerSessionId,
    args.metadata && args.metadata.provider_session_id,
    args.metadata && args.metadata.providerSessionId,
    args.metadata && args.metadata.codex_thread_id,
    args.capabilities && args.capabilities.provider_session_id,
    args.capabilities && args.capabilities.providerSessionId,
    args.capabilities && args.capabilities.codex_thread_id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return { provided: true, value: candidate.trim() };
    }
  }
  return { provided: false, value: "" };
}

function formatNativeDeliverySummary(meta = {}) {
  const mode = normalizeCodexNativeDeliveryMode(meta.native_delivery || "");
  if (!mode) {
    return {
      mode: "",
      ready: false,
      thread_id: String(meta.provider_session_id || ""),
      version: "",
      diagnostic: "",
    };
  }
  return {
    mode,
    ready: meta.native_delivery_ready === true,
    thread_id: resolveCodexThreadId(meta) || String(meta.provider_session_id || ""),
    version: String(meta.native_delivery_version || ""),
    diagnostic: String(meta.native_delivery_diagnostic || ""),
  };
}

function validateExternalNativeDeliveryArgs(args = {}, existingMeta = null) {
  const modeArg = readExplicitNativeDeliveryArg(args);
  const currentMode = normalizeCodexNativeDeliveryMode(existingMeta?.native_delivery || "");
  const providerArg = readExplicitProviderSessionIdArg(args);
  if (!modeArg.provided && !(providerArg.provided && currentMode === CODEX_APP_SERVER_DELIVERY)) {
    return;
  }
  const targetMode = modeArg.provided
    ? normalizeCodexNativeDeliveryMode(modeArg.raw)
    : currentMode;
  if (!targetMode) return;
  if (targetMode !== CODEX_APP_SERVER_DELIVERY) {
    const err = new Error(`Unsupported external native_delivery mode: ${String(modeArg.raw || targetMode)}`);
    err.code = "invalid_native_delivery";
    throw err;
  }
  const candidateThreadId = providerArg.provided
    ? providerArg.value
    : resolveCodexThreadId(existingMeta || {});
  if (!isCodexThreadId(candidateThreadId)) {
    const err = new Error("native_delivery codex_app_server requires a valid UUID provider_session_id");
    err.code = "invalid_provider_session_id";
    throw err;
  }
}

async function probeExternalNativeDeliveryIfNeeded(projectRoot, existingMeta, args = {}, options = {}) {
  const providerArg = readExplicitProviderSessionIdArg(args);
  const modeArg = readExplicitNativeDeliveryArg(args);
  const currentMode = normalizeCodexNativeDeliveryMode(existingMeta?.native_delivery || "");
  if (!modeArg.provided && !(providerArg.provided && currentMode === CODEX_APP_SERVER_DELIVERY)) {
    return { apply: false, clear: false, providerArg };
  }
  const targetMode = modeArg.provided
    ? normalizeCodexNativeDeliveryMode(modeArg.raw)
    : currentMode;
  if (!targetMode) {
    return { apply: true, clear: true, providerArg };
  }
  if (targetMode !== CODEX_APP_SERVER_DELIVERY) {
    const err = new Error(`Unsupported external native_delivery mode: ${String(modeArg.raw || targetMode)}`);
    err.code = "invalid_native_delivery";
    throw err;
  }
  const threadId = providerArg.provided
    ? providerArg.value
    : resolveCodexThreadId(existingMeta || {});
  if (!isCodexThreadId(threadId)) {
    const err = new Error("native_delivery codex_app_server requires a valid UUID provider_session_id");
    err.code = "invalid_provider_session_id";
    throw err;
  }
  const probeImpl = typeof options.probeCodexThread === "function"
    ? options.probeCodexThread
    : probeCodexAppServerThread;
  const probe = await probeImpl({ threadId, projectRoot });
  return {
    apply: true,
    clear: false,
    providerArg,
    threadId,
    probe,
    checkedAt: nowIso(),
  };
}

function applyNativeDeliveryProbeResultToMeta(meta, probePlan) {
  if (!probePlan) return null;
  if (probePlan.providerArg && probePlan.providerArg.provided) {
    meta.provider_session_id = probePlan.providerArg.value;
    meta.mcp_metadata = {
      ...(meta.mcp_metadata && typeof meta.mcp_metadata === "object" ? meta.mcp_metadata : {}),
      provider_session_id: probePlan.providerArg.value,
    };
  }
  if (!probePlan.apply) {
    const currentMode = normalizeCodexNativeDeliveryMode(meta.native_delivery || "");
    return currentMode ? formatNativeDeliverySummary(meta) : null;
  }
  if (probePlan.clear) {
    meta.native_delivery = "";
    meta.native_delivery_ready = false;
    meta.native_delivery_resume_failed = false;
    meta.native_delivery_version = "";
    meta.native_delivery_diagnostic = "";
    meta.native_delivery_checked_at = nowIso();
    return formatNativeDeliverySummary(meta);
  }
  const probe = probePlan.probe || {};
  meta.provider_session_id = probePlan.threadId;
  meta.mcp_metadata = {
    ...(meta.mcp_metadata && typeof meta.mcp_metadata === "object" ? meta.mcp_metadata : {}),
    provider_session_id: probePlan.threadId,
  };
  meta.native_delivery = CODEX_APP_SERVER_DELIVERY;
  meta.native_delivery_ready = probe.ready === true;
  meta.native_delivery_resume_failed = false;
  meta.native_delivery_version = String(probe.version || "");
  meta.native_delivery_checked_at = probePlan.checkedAt || nowIso();
  meta.native_delivery_diagnostic = probe.ready === true
    ? ""
    : String(probe.error || "Codex app-server thread probe failed");
  return formatNativeDeliverySummary(meta);
}

async function applyExternalNativeDeliveryBinding(meta, args = {}, options = {}) {
  const plan = await probeExternalNativeDeliveryIfNeeded(options.projectRoot || "", meta, args, options);
  return applyNativeDeliveryProbeResultToMeta(meta, plan);
}

function assertExternalLifecycle(meta, operation) {
  if (meta.mcp_bridge === true) return;
  const err = new Error(`${operation} is owned by this Agent's wrapper or host`);
  err.code = "managed_agent_lifecycle";
  throw err;
}

function notifyDaemonRefresh(projectRoot) {
  const endpoint = resolveDaemonEndpoint(projectRoot);
  const daemonRoot = endpoint.scope === "global"
    ? endpoint.controllerRoot
    : endpoint.projectRoot;
  if (!isRunning(daemonRoot)) return;
  try {
    const client = net.createConnection(endpoint.socketPath, () => {
      client.write(`${JSON.stringify(routeDaemonRequest(endpoint, {
        type: IPC_REQUEST_TYPES.REFRESH_STATUS,
      }))}\n`);
      client.end();
    });
    client.on("error", () => {});
  } catch {
    // fire-and-forget
  }
}

function notifyDaemonRefreshIfEnabled(projectRoot, options = {}) {
  if (options.notifyDaemon === false) return;
  const notify = typeof options.notifyDaemonRefresh === "function"
    ? options.notifyDaemonRefresh
    : notifyDaemonRefresh;
  notify(projectRoot);
}

function selectRecoveredExternalEntry(agents = {}, clientInstanceId = "", agentType = "") {
  if (!clientInstanceId) return { entries: [], recovered: null };
  const entries = Object.entries(agents || {}).filter(([, meta]) => (
    meta
    && meta.mcp_bridge === true
    && meta.mcp_client_instance_id === clientInstanceId
  ));
  // Exclude explicitly superseded entries and sort deterministically by
  // registration_generation DESC, then active status, then last_seen DESC.
  const eligible = entries
    .filter(([subscriber, meta]) => (
      !meta.mcp_superseded_by
      && meta.agent_type === agentType
      && subscriber.startsWith(`${agentType}:`)
      && isServerAllocatedExternalSessionId(subscriber.slice(agentType.length + 1))
    ))
    .sort(([, a], [, b]) => {
      const genDiff = (Number(b.registration_generation) || 0) - (Number(a.registration_generation) || 0);
      if (genDiff !== 0) return genDiff;
      const activeDiff = (b.status === "active" ? 1 : 0) - (a.status === "active" ? 1 : 0);
      if (activeDiff !== 0) return activeDiff;
      return String(b.last_seen || "").localeCompare(String(a.last_seen || ""));
    });
  return { entries, recovered: eligible[0] || null };
}

async function registerAgentFull(projectRoot, args = {}, options = {}) {
  const {
    validateParentPid = false,
    checkNicknameConflicts = false,
  } = options;

  const agentType = normalizeBusAgentType(args.agent_type || args.agentType || "mcp-agent");
  const nickname = String(args.nickname || "").trim();
  const launchMode = String(args.launch_mode || args.launchMode || "mcp").trim();
  const capabilities = args.capabilities && typeof args.capabilities === "object"
    ? args.capabilities
    : null;
  const hostCapabilities = args.hostCapabilities && typeof args.hostCapabilities === "object"
    ? args.hostCapabilities
    : capabilities;
  const clientInstanceId = String(
    args.client_instance_id || args.clientInstanceId || ""
  ).trim();
  const bus = ensureBusLoaded(projectRoot);

  // Wrapper launches may provide resume metadata. External MCP registrations
  // recover only through client_instance_id; otherwise the server owns the
  // short session id so subscriber shapes stay consistent across launch modes.
  let sessionId;
  const explicitSessionId = String(args.session_id || args.sessionId || "").trim();
  const reuseSession = args.reuseSession && typeof args.reuseSession === "object"
    ? args.reuseSession
    : null;
  const reuseSessionId = typeof reuseSession?.sessionId === "string"
    ? reuseSession.sessionId.trim() : "";
  const reuseSubscriberId = typeof reuseSession?.subscriberId === "string"
    ? reuseSession.subscriberId.trim() : "";
  const reuseProviderSessionId = typeof reuseSession?.providerSessionId === "string"
    ? reuseSession.providerSessionId.trim() : "";

  const { entries: clientInstanceEntries, recovered: recoveredEntry } = !validateParentPid
    ? selectRecoveredExternalEntry(bus.busData.agents, clientInstanceId, agentType)
    : { entries: [], recovered: null };

  if (!validateParentPid) {
    validateExternalNativeDeliveryArgs(args, recoveredEntry ? recoveredEntry[1] : null);
  }
  const recoveredSubscriber = recoveredEntry ? recoveredEntry[0] : "";
  const recoveredSessionId = recoveredSubscriber.startsWith(`${agentType}:`)
    ? recoveredSubscriber.slice(agentType.length + 1)
    : "";

  // Perform any async external native-delivery probe BEFORE mutating state so
  // the final registration write commits atomically with generation CAS.
  const nativeProbePlan = !validateParentPid
    ? await probeExternalNativeDeliveryIfNeeded(
      projectRoot,
      recoveredEntry ? recoveredEntry[1] : null,
      args,
      options
    )
    : null;

  // Reload after async probe to avoid stale-snapshot overwrites under concurrent registration.
  if (nativeProbePlan && nativeProbePlan.apply) {
    bus.loadBusData();
  }
  const refreshedLookup = !validateParentPid
    ? selectRecoveredExternalEntry(bus.busData.agents, clientInstanceId, agentType)
    : { entries: [], recovered: null };
  const activeRecoveredEntry = refreshedLookup.recovered || recoveredEntry;
  const activeClientEntries = refreshedLookup.entries.length > 0 ? refreshedLookup.entries : clientInstanceEntries;
  const finalRecoveredSubscriber = activeRecoveredEntry ? activeRecoveredEntry[0] : "";
  const finalRecoveredSessionId = finalRecoveredSubscriber.startsWith(`${agentType}:`)
    ? finalRecoveredSubscriber.slice(agentType.length + 1)
    : "";

  if (finalRecoveredSessionId) {
    sessionId = finalRecoveredSessionId;
  } else if (validateParentPid && explicitSessionId) {
    sessionId = explicitSessionId;
  } else if (
    validateParentPid
    && reuseSessionId
    && reuseSubscriberId === `${agentType}:${reuseSessionId}`
  ) {
    sessionId = reuseSessionId;
  } else {
    sessionId = createCryptoSessionId();
  }

  // parentPid validation
  const parentPid = Number.parseInt(args.parentPid, 10);
  if (validateParentPid) {
    if (!Number.isFinite(parentPid) || parentPid <= 0) {
      const err = new Error("register_agent requires valid parentPid");
      err.code = "invalid_parent_pid";
      throw err;
    }
  }

  // Nickname scope and conflict check
  let finalNickname = nickname;
  if (checkNicknameConflicts && finalNickname) {
    const nickCheck = checkAndCleanupNickname(projectRoot, finalNickname, {
      tty: String(args.tty || ""),
      agentType,
    });
    if (nickCheck.existing) {
      finalNickname = "";
    }
  }

  // Bus join: external MCP registrations are processless (pid = NULL in SQLite),
  // never inheriting the global daemon's PID.
  const joinOptions = {
    processless: !validateParentPid,
    clearSuperseded: !validateParentPid,
    ...(validateParentPid ? { parentPid } : {}),
    launchMode,
    ...(validateParentPid && reuseSubscriberId ? { subscriberId: reuseSubscriberId } : {}),
    tmuxPane: String(args.tmuxPane || ""),
    tty: String(args.tty || ""),
    hostInjectSock: String(args.hostInjectSock || ""),
    hostDaemonSock: String(args.hostDaemonSock || ""),
    hostName: String(args.host_name || args.hostName || "ufoo-mcp"),
    hostSessionId: String(args.hostSessionId || `mcp-${process.pid}`),
    hostCapabilities: hostCapabilities,
    providerSessionId: String(args.provider_session_id || args.providerSessionId || ""),
  };
  if (args.skipSessionResolve) joinOptions.skipSessionResolve = true;
  if (reuseSessionId) joinOptions.reuseSessionId = reuseSessionId;
  if (reuseProviderSessionId) joinOptions.reuseProviderSessionId = reuseProviderSessionId;

  const candidateSubscriber = `${agentType}:${sessionId}`;
  const existingCandidate = bus.subscriberManager.getSubscriber(candidateSubscriber);
  if (
    !validateParentPid
    && existingCandidate
    && existingCandidate.mcp_agent_handle_hash
    && (!clientInstanceId || existingCandidate.mcp_client_instance_id !== clientInstanceId)
  ) {
    const err = new Error(`subscriber is already registered: ${candidateSubscriber}`);
    err.code = "subscriber_already_registered";
    throw err;
  }
  const result = await bus.subscriberManager.join(sessionId, agentType, finalNickname, joinOptions);
  const subscriber = result.subscriber;
  if (finalNickname) {
    await bus.subscriberManager.rename(subscriber, finalNickname);
  }

  const agentHandle = createAgentHandle();
  const waitToken = !validateParentPid ? createWaitToken() : "";
  const supersededSubscribers = [];
  let nativeDeliverySummary = null;
  let committedMeta = null;

  // Persist registration atomically inside a SQLite transaction with monotonic
  // registration_generation CAS and cooperative listener invalidation.
  const committed = updateAgentsData(bus.agentsFile, (data) => {
    const agents = data.agents || (data.agents = {});
    const joinedMeta = bus.subscriberManager.getSubscriber(subscriber) || {};
    const diskMeta = agents[subscriber] || {};
    const prevGeneration = Math.max(
      Number(diskMeta.registration_generation) || 0,
      Number(joinedMeta.registration_generation) || 0
    );
    const nextGeneration = prevGeneration + 1;

    const meta = {
      ...diskMeta,
      ...joinedMeta,
      status: "active",
      runtime_status: "running",
      activity_state: String(args.activity_state || (validateParentPid ? "starting" : "idle")),
      activity_since: nowIso(),
      mcp_bridge: !validateParentPid,
      mcp_agent_handle_hash: hashAgentHandle(agentHandle),
      registration_generation: nextGeneration,
      listener_epoch: (Number(diskMeta.listener_epoch) || 0) + 1,
    };
    delete meta.mcp_revoked_at;
    delete meta.mcp_superseded_by;
    delete meta.listener;

    if (!validateParentPid) {
      meta.pid = 0;
      meta.mcp_client_instance_id = clientInstanceId;
      meta.mcp_registered_at = diskMeta.mcp_registered_at || nowIso();
      meta.mcp_wait_token_hash = hashAgentHandle(waitToken);
      extendMcpAgentLease(meta);
    }
    if (hostCapabilities) meta.mcp_capabilities = hostCapabilities;

    if (!validateParentPid && clientInstanceId) {
      for (const [previousSubscriber, previousMeta] of Object.entries(agents)) {
        if (previousSubscriber === subscriber || !previousMeta) continue;
        if (previousMeta.mcp_bridge !== true || previousMeta.mcp_client_instance_id !== clientInstanceId) {
          continue;
        }
        const revokedAt = nowIso();
        previousMeta.mcp_revoked_at = revokedAt;
        previousMeta.mcp_lease_expires_at = revokedAt;
        previousMeta.mcp_superseded_by = subscriber;
        previousMeta.status = "inactive";
        previousMeta.runtime_status = "offline";
        previousMeta.activity_state = "";
        previousMeta.listener_epoch = (Number(previousMeta.listener_epoch) || 0) + 1;
        delete previousMeta.listener;
        delete previousMeta.mcp_wait_token_hash;
        if (!supersededSubscribers.includes(previousSubscriber)) {
          supersededSubscribers.push(previousSubscriber);
        }
      }
    }

    if (!validateParentPid && nativeProbePlan) {
      nativeDeliverySummary = applyNativeDeliveryProbeResultToMeta(meta, nativeProbePlan);
    }

    agents[subscriber] = meta;
    committedMeta = { ...meta };
    return true;
  }, { source: "daemon.controlPlane.registerAgent" });
  void committed;

  // Clean up artifacts and token files for superseded entries (in-flight queues preserved).
  for (const prevSub of supersededSubscribers) {
    bus.subscriberManager.cleanupSubscriberArtifacts(prevSub);
    removeWaitTokenFile(bus.busDir, prevSub);
  }
  // Cooperatively abort any in-process listeners on this or superseded subscribers (never SIGTERM).
  invalidateListenerLeases(bus.agentsFile, {
    subscribers: [subscriber, ...supersededSubscribers],
    reason: "superseded",
  });

  const projectId = buildProjectId(projectRoot);
  const waitTokenFile = !validateParentPid && waitToken
    ? writeWaitTokenFile(bus.busDir, {
      projectRoot,
      projectId,
      subscriber,
      registrationGeneration: committedMeta.registration_generation,
      waitToken,
      expiresAt: committedMeta.mcp_lease_expires_at,
    })
    : "";

  const states = evaluateAgentStates(committedMeta, { busDir: bus.busDir, subscriber });
  notifyDaemonRefreshIfEnabled(projectRoot, options);
  return {
    ok: true,
    project_root: projectRoot,
    subscriber_id: subscriber,
    subscriber,
    session_id: sessionId,
    agent_type: agentType,
    nickname: committedMeta.nickname || result.nickname || finalNickname || "",
    project_id: projectId,
    launch_mode: launchMode,
    registration_generation: committedMeta.registration_generation,
    registration_state: states.registration_state,
    wake_state: states.wake_state,
    ...(committedMeta.provider_session_id ? { provider_session_id: committedMeta.provider_session_id } : {}),
    ...(nativeDeliverySummary ? { native_delivery: nativeDeliverySummary } : {}),
    ...(agentHandle ? {
      agent_handle: agentHandle,
      ...(waitTokenFile ? { wait_token_file: waitTokenFile } : {}),
      lease_expires_at: committedMeta.mcp_bridge === true ? committedMeta.mcp_lease_expires_at : null,
      client_instance_id: clientInstanceId,
      recovered: Boolean(finalRecoveredSubscriber),
      ...(supersededSubscribers.length > 0 ? { superseded_subscribers: supersededSubscribers } : {}),
    } : {}),
    reuseProviderSessionId,
    skipSessionResolve: !!args.skipSessionResolve,
  };
}

async function registerAgent(projectRoot, args = {}, options = {}) {
  if (!String(args.agent_type || args.agentType || "").trim()) {
    const err = new Error("register_agent requires agent_type for canonical identity allocation");
    err.code = "external_agent_type_required";
    throw err;
  }
  assertServerOwnedExternalIdentity(args, [
    "session_id",
    "sessionId",
    "nickname",
    "scoped_nickname",
    "scopedNickname",
  ]);
  return registerAgentFull(projectRoot, args, {
    validateParentPid: false,
    checkNicknameConflicts: false,
    notifyDaemon: options.notifyDaemon,
    notifyDaemonRefresh: options.notifyDaemonRefresh,
    probeCodexThread: options.probeCodexThread,
  });
}

async function heartbeatAgent(projectRoot, args = {}, options = {}) {
  const subscriber = resolveSubscriberArg(args, projectRoot);
  const bus = ensureBusLoaded(projectRoot);
  const meta = assertAgentHandle(bus, subscriber, args);
  bus.subscriberManager.updateLastSeen(subscriber);
  meta.status = "active";
  const leaseExpiresAt = meta.mcp_bridge === true ? extendMcpAgentLease(meta) : null;
  bus.saveBusData();
  notifyDaemonRefreshIfEnabled(projectRoot, options);
  return {
    ok: true,
    project_root: projectRoot,
    subscriber,
    last_seen: meta.last_seen,
    lease_expires_at: leaseExpiresAt,
  };
}

async function publishActivityState(projectRoot, args = {}, options = {}) {
  const subscriber = resolveSubscriberArg(args, projectRoot);
  const activityState = String(args.activity_state || args.activityState || "").trim();
  if (!activityState) {
    const err = new Error("activity_state is required");
    err.code = "invalid_activity_state";
    throw err;
  }
  const bus = ensureBusLoaded(projectRoot);
  const meta = assertAgentHandle(bus, subscriber, args);
  assertExternalLifecycle(meta, "publish_activity_state");
  bus.subscriberManager.updateLastSeen(subscriber);
  meta.status = "active";
  meta.activity_state = activityState;
  meta.activity_detail = String(args.detail || "").trim();
  meta.activity_since = String(args.since || "").trim() || nowIso();
  bus.saveBusData();
  notifyDaemonRefreshIfEnabled(projectRoot, options);
  return {
    ok: true,
    project_root: projectRoot,
    subscriber,
    activity_state: meta.activity_state,
    activity_detail: meta.activity_detail,
    activity_since: meta.activity_since,
  };
}

async function updateAgentMetadata(projectRoot, args = {}, options = {}) {
  assertServerOwnedExternalIdentity(args, [
    "nickname",
    "scoped_nickname",
    "scopedNickname",
  ], "update_agent_metadata");
  const subscriber = resolveSubscriberArg(args, projectRoot);
  const bus = ensureBusLoaded(projectRoot);
  const initialMeta = assertAgentHandle(bus, subscriber, args);
  const expectedGeneration = Number(initialMeta.registration_generation) || 0;
  const metadata = args.metadata && typeof args.metadata === "object" ? args.metadata : {};

  // Perform async probe outside the SQLite transaction, then apply with CAS generation check.
  const nativeProbePlan = initialMeta.mcp_bridge === true
    ? await probeExternalNativeDeliveryIfNeeded(projectRoot, initialMeta, args, options)
    : null;

  let nativeDeliverySummary = null;
  const nextMeta = updateAgentsData(bus.agentsFile, (data) => {
    const meta = data.agents?.[subscriber];
    if (!meta) {
      const err = new Error(`subscriber not found: ${subscriber}`);
      err.code = "subscriber_not_found";
      throw err;
    }
    const currentGen = Number(meta.registration_generation) || 0;
    if (expectedGeneration > 0 && currentGen !== expectedGeneration) {
      const err = new Error(`registration changed during update_agent_metadata for ${subscriber}`);
      err.code = "registration_generation_mismatch";
      throw err;
    }
    if (Object.keys(metadata).length > 0) {
      meta.mcp_metadata = {
        ...(meta.mcp_metadata && typeof meta.mcp_metadata === "object" ? meta.mcp_metadata : {}),
        ...metadata,
      };
    }
    if (meta.mcp_bridge === true) {
      nativeDeliverySummary = applyNativeDeliveryProbeResultToMeta(meta, nativeProbePlan);
      extendMcpAgentLease(meta);
    }
    meta.last_seen = nowIso();
    return { ...meta };
  }, { source: "daemon.controlPlane.updateAgentMetadata" });

  notifyDaemonRefreshIfEnabled(projectRoot, options);
  return {
    ok: true,
    project_root: projectRoot,
    subscriber,
    nickname: nextMeta.nickname || "",
    project_id: buildProjectId(projectRoot),
    registration_generation: Number(nextMeta.registration_generation) || 0,
    metadata: nextMeta.mcp_metadata || {},
    ...(nextMeta.provider_session_id ? { provider_session_id: nextMeta.provider_session_id } : {}),
    ...(nativeDeliverySummary ? { native_delivery: nativeDeliverySummary } : {}),
  };
}

async function pollInbox(projectRoot, args = {}) {
  const subscriber = resolveSubscriberArg(args, projectRoot);
  const limit = Number.isFinite(Number(args.limit)) && Number(args.limit) > 0
    ? Math.floor(Number(args.limit))
    : 50;
  const bus = ensureBusLoaded(projectRoot);
  assertAgentHandle(bus, subscriber, args);
  bus.subscriberManager.updateLastSeen(subscriber);
  bus.saveBusData();
  const pending = await bus.messageManager.check(subscriber);
  return {
    ok: true,
    project_root: projectRoot,
    subscriber,
    count: pending.length,
    messages: pending.slice(0, limit),
    truncated: pending.length > limit,
  };
}

function waitForMessageCancelledError() {
  const err = new Error("wait_for_message was cancelled");
  err.code = "request_cancelled";
  return err;
}

function throwIfWaitCancelled(signal) {
  if (signal && signal.aborted) {
    throw waitForMessageCancelledError();
  }
}

function waitWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(waitForMessageCancelledError());
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeWaitForMessageArgs(args = {}) {
  const rawAfterSeq = args.after_seq ?? args.afterSeq ?? 0;
  const afterSeq = Number(rawAfterSeq);
  if (!Number.isInteger(afterSeq) || afterSeq < 0) {
    const err = new Error("wait_for_message after_seq must be a non-negative integer");
    err.code = "invalid_after_seq";
    throw err;
  }

  const rawTimeout = args.timeout_seconds
    ?? args.timeoutSeconds
    ?? WAIT_FOR_MESSAGE_DEFAULT_TIMEOUT_SECONDS;
  const timeoutSeconds = Number(rawTimeout);
  if (
    !Number.isFinite(timeoutSeconds)
    || timeoutSeconds < 0
    || (timeoutSeconds > 0 && timeoutSeconds < 1)
    || timeoutSeconds > WAIT_FOR_MESSAGE_MAX_TIMEOUT_SECONDS
  ) {
    const err = new Error(
      `wait_for_message timeout_seconds must be 0 (until message) or between 1 and ${WAIT_FOR_MESSAGE_MAX_TIMEOUT_SECONDS}`
    );
    err.code = "invalid_timeout";
    throw err;
  }

  const rawLimit = args.limit ?? 50;
  const limit = Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    const err = new Error("wait_for_message limit must be an integer between 1 and 100");
    err.code = "invalid_limit";
    throw err;
  }

  return {
    afterSeq,
    timeoutSeconds,
    limit,
  };
}

function eventSeq(event = {}) {
  const seq = Number(event && event.seq);
  return Number.isInteger(seq) && seq > 0 ? seq : 0;
}

function touchWaitingSubscriber(bus, subscriber, args = {}) {
  // Long waits span concurrent metadata updates from other agents. Reload
  // before writing heartbeat state so a stale in-memory registry cannot
  // overwrite those updates.
  bus.loadBusData();
  const meta = assertAgentHandle(bus, subscriber, args);
  meta.status = "active";
  bus.subscriberManager.updateLastSeen(subscriber);
  extendMcpAgentLease(meta);
  bus.saveBusData();
}

function exitCodeForInvalidationReason(reason = "") {
  if (reason === "superseded") return 41;
  if (reason === "replaced") return 43;
  return 42;
}

function invalidationError(subscriber, reason = "inactive", extra = {}) {
  const code = reason === "superseded"
    ? "subscriber_superseded"
    : (reason === "replaced"
      ? "listener_replaced"
      : (reason === "expired" ? "agent_lease_expired" : "agent_lease_inactive"));
  const detail = reason === "superseded" && extra.superseded_by
    ? `superseded by ${extra.superseded_by}`
    : reason;
  const err = new Error(`wait_for_message stopped for ${subscriber}: ${detail}`);
  err.code = code;
  err.exit_code = exitCodeForInvalidationReason(reason);
  if (extra.superseded_by) err.superseded_by = extra.superseded_by;
  return err;
}

async function waitForMessage(projectRoot, args = {}, options = {}) {
  const subscriber = resolveSubscriberArg(args, projectRoot);
  const { afterSeq, timeoutSeconds, limit } = normalizeWaitForMessageArgs(args);
  const signal = options.signal || null;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const sleep = typeof options.sleep === "function" ? options.sleep : waitWithSignal;
  const pollIntervalMs = Math.max(
    50,
    Number(options.pollIntervalMs) || WAIT_FOR_MESSAGE_POLL_INTERVAL_MS
  );
  const heartbeatIntervalMs = Math.max(
    1000,
    Number(options.heartbeatIntervalMs) || WAIT_FOR_MESSAGE_HEARTBEAT_INTERVAL_MS
  );
  const timeoutMs = timeoutSeconds > 0 ? timeoutSeconds * 1000 : null;
  const mode = String(args.mode || "mcp_wait").trim() || "mcp_wait";
  const replace = args.replace === true;
  const cooperativeExit = args.cooperative_exit === true;
  const ownerPid = Number.isFinite(Number(args.owner_pid)) && Number(args.owner_pid) > 0
    ? Number(args.owner_pid)
    : process.pid;

  const bus = ensureBusLoaded(projectRoot);
  const { meta, authKind } = assertWaitAuth(bus, subscriber, args);
  assertExternalLifecycle(meta, "wait_for_message");

  const expectedGen = Number(args.expected_generation ?? args.expectedGeneration);
  const lease = acquireListenerLease(bus.agentsFile, {
    subscriber,
    mode,
    operation: "wait_for_message",
    replace,
    ownerPid,
    expectedGeneration: Number.isInteger(expectedGen) && expectedGen > 0 ? expectedGen : null,
    now,
  });

  const internalAbort = new AbortController();
  let invalidatedReason = "";
  const forwardAbort = () => internalAbort.abort();
  if (signal) {
    if (signal.aborted) internalAbort.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const unregisterHook = registerInProcessListenerHook(
    bus.agentsFile,
    subscriber,
    lease.listener_id,
    (reason) => {
      invalidatedReason = String(reason || "replaced");
      internalAbort.abort();
    }
  );

  const cleanupLease = () => {
    unregisterHook();
    releaseListenerLease(bus.agentsFile, {
      subscriber,
      listenerId: lease.listener_id,
      listenerEpoch: lease.listener_epoch,
    });
  };
  process.once("exit", cleanupLease);

  const startedAt = now();
  const deadline = timeoutMs == null ? null : startedAt + timeoutMs;
  let nextHeartbeatAt = startedAt + heartbeatIntervalMs;

  const handleInvalidation = (reason, extra = {}) => {
    if (cooperativeExit) {
      return {
        ok: false,
        project_root: projectRoot,
        subscriber,
        status: reason,
        exit_code: exitCodeForInvalidationReason(reason),
        reason,
        ...(extra.superseded_by ? { superseded_by: extra.superseded_by } : {}),
        registration_generation: lease.registration_generation,
        listener_id: lease.listener_id,
        waited_ms: Math.max(0, now() - startedAt),
      };
    }
    throw invalidationError(subscriber, reason, extra);
  };

  try {
    while (true) {
      if (invalidatedReason) {
        return handleInvalidation(invalidatedReason);
      }
      throwIfWaitCancelled(signal);

      // Verify lease ownership BEFORE emitting any batch so an invalidated
      // waiter can never emit stale work after supersede/replace.
      const verified = verifyListenerLease(bus.agentsFile, {
        subscriber,
        listenerId: lease.listener_id,
        listenerEpoch: lease.listener_epoch,
        registrationGeneration: lease.registration_generation,
        now,
      });
      if (!verified.ok) {
        return handleInvalidation(verified.reason, verified);
      }

      // Queue reads are non-mutating: the Agent acknowledges only after work is
      // handled, and after_seq suppresses re-delivery within a re-armed wait.
      // eslint-disable-next-line no-await-in-loop
      const pending = await bus.queueManager.peekPending(subscriber);
      const unseen = pending.filter((event) => eventSeq(event) > afterSeq);
      if (unseen.length > 0) {
        const messages = unseen.slice(0, limit);
        const lastSeq = Math.max(afterSeq, ...messages.map(eventSeq));
        const hb = heartbeatListenerLease(bus.agentsFile, {
          subscriber,
          listenerId: lease.listener_id,
          listenerEpoch: lease.listener_epoch,
          registrationGeneration: lease.registration_generation,
          extendMcpLease: authKind === "agent_handle",
          now,
        });
        if (!hb || hb.ok !== true) {
          return handleInvalidation(hb?.reason || "replaced", hb || {});
        }
        try {
          recordMessagesReceived(projectRoot, subscriber, messages.map(eventSeq), { nowMs: now() });
        } catch {
          // observability must never break message delivery
        }
        return {
          ok: true,
          project_root: projectRoot,
          subscriber,
          status: "message",
          timed_out: false,
          count: messages.length,
          messages,
          truncated: unseen.length > messages.length,
          after_seq: afterSeq,
          last_seq: lastSeq,
          ack_through_seq: lastSeq,
          registration_generation: lease.registration_generation,
          listener_id: lease.listener_id,
          waited_ms: Math.max(0, now() - startedAt),
        };
      }

      const current = now();
      if (deadline != null && current >= deadline) {
        const hb = heartbeatListenerLease(bus.agentsFile, {
          subscriber,
          listenerId: lease.listener_id,
          listenerEpoch: lease.listener_epoch,
          registrationGeneration: lease.registration_generation,
          extendMcpLease: authKind === "agent_handle",
          now,
        });
        if (!hb || hb.ok !== true) {
          return handleInvalidation(hb?.reason || "replaced", hb || {});
        }
        return {
          ok: true,
          project_root: projectRoot,
          subscriber,
          status: "timeout",
          timed_out: true,
          count: 0,
          messages: [],
          truncated: false,
          after_seq: afterSeq,
          last_seq: afterSeq,
          ack_through_seq: afterSeq,
          registration_generation: lease.registration_generation,
          listener_id: lease.listener_id,
          waited_ms: Math.max(0, current - startedAt),
        };
      }

      if (current >= nextHeartbeatAt) {
        const hb = heartbeatListenerLease(bus.agentsFile, {
          subscriber,
          listenerId: lease.listener_id,
          listenerEpoch: lease.listener_epoch,
          registrationGeneration: lease.registration_generation,
          extendMcpLease: authKind === "agent_handle",
          now,
        });
        if (!hb || hb.ok !== true) {
          return handleInvalidation(hb?.reason || "replaced", hb || {});
        }
        nextHeartbeatAt = current + heartbeatIntervalMs;
      }

      const delayMs = deadline == null
        ? pollIntervalMs
        : Math.max(1, Math.min(pollIntervalMs, deadline - current));
      try {
        // eslint-disable-next-line no-await-in-loop
        await sleep(delayMs, internalAbort.signal);
      } catch (err) {
        if (invalidatedReason) {
          return handleInvalidation(invalidatedReason);
        }
        throw err;
      }
    }
  } finally {
    if (signal) signal.removeEventListener("abort", forwardAbort);
    process.removeListener("exit", cleanupLease);
    cleanupLease();
  }
}

async function reportAgentStatus(projectRoot, args = {}) {
  const subscriber = resolveSubscriberArg(args, projectRoot);
  const bus = ensureBusLoaded(projectRoot);
  assertAgentHandle(bus, subscriber, args);
  const reportInput = {
    ...args,
    agent_id: subscriber,
    source: "mcp",
  };
  const queued = await enqueueAgentReport(projectRoot, reportInput, { publisher: subscriber });
  const report = queued.report;
  try {
    recordReportPhase(projectRoot, {
      subscriber,
      taskId: args.task_id || report?.task_id || "",
      deliveryId: args.delivery_id || args.meta?.delivery_id || "",
      phase: args.phase || report?.phase || "",
      error: args.error || "",
    });
  } catch {
    // observability must never break report queueing
  }
  return {
    ok: true,
    project_root: projectRoot,
    status: "queued",
    request_id: queued.request_id,
    report,
    queued,
  };
}

async function unregisterAgent(projectRoot, args = {}, options = {}) {
  const subscriber = resolveSubscriberArg(args, projectRoot);
  const bus = ensureBusLoaded(projectRoot);
  const meta = assertAgentHandle(bus, subscriber, args, {
    allowExpired: true,
    allowInactive: true,
  });
  assertExternalLifecycle(meta, "unregister_agent");
  const revokedAt = nowIso();
  const ok = updateAgentsData(bus.agentsFile, (data) => {
    const target = data.agents?.[subscriber];
    if (!target) return false;
    target.mcp_revoked_at = revokedAt;
    target.mcp_lease_expires_at = revokedAt;
    target.status = "inactive";
    target.runtime_status = "offline";
    target.activity_state = "";
    target.last_seen = revokedAt;
    target.listener_epoch = (Number(target.listener_epoch) || 0) + 1;
    delete target.listener;
    delete target.mcp_wait_token_hash;
    return true;
  }, { source: "daemon.controlPlane.unregisterAgent" });
  bus.subscriberManager.cleanupSubscriberArtifacts(subscriber);
  removeWaitTokenFile(bus.busDir, subscriber);
  invalidateListenerLeases(bus.agentsFile, {
    subscribers: [subscriber],
    reason: "inactive",
  });
  notifyDaemonRefreshIfEnabled(projectRoot, options);
  return {
    ok: Boolean(ok),
    project_root: projectRoot,
    subscriber,
  };
}

module.exports = {
  normalizeBusAgentType,
  ensureBusLoaded,
  assertSubscriberExists,
  resolveSubscriberArg,
  createAgentHandle,
  createWaitToken,
  hashAgentHandle,
  assertAgentHandle,
  assertWaitToken,
  assertWaitAuth,
  waitTokenFilePath,
  extendMcpAgentLease,
  notifyDaemonRefresh,
  notifyDaemonRefreshIfEnabled,
  registerAgentFull,
  registerAgent,
  heartbeatAgent,
  publishActivityState,
  updateAgentMetadata,
  pollInbox,
  waitForMessage,
  reportAgentStatus,
  unregisterAgent,
  normalizeWaitForMessageArgs,
  WAIT_FOR_MESSAGE_DEFAULT_TIMEOUT_SECONDS,
  WAIT_FOR_MESSAGE_MAX_TIMEOUT_SECONDS,
  MCP_AGENT_LEASE_TTL_MS,
  MCP_AGENT_RECENT_HEARTBEAT_MS,
};
