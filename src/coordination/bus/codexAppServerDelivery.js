"use strict";

const { execFile } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");
const { version: PACKAGE_VERSION } = require("../../../package.json");
const {
  readNativeReceipt,
  resolveNativeReceipt,
  submissionId,
  withNativeReceipts,
} = require("./nativeReceipts");
const { isPidAlive } = require("./utils");

const CODEX_APP_SERVER_DELIVERY = "codex_app_server";
const CODEX_APP_SERVER_ALIASES = new Set(["codex_app_server", "codex_queue"]);
const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const DEFAULT_DISCOVER_TIMEOUT_MS = 5000;
const DEFAULT_RPC_TIMEOUT_MS = 10000;
const DEFAULT_RESUME_RETRY_DELAY_MS = 250;

function nativeError(message, code = "native_not_ready", extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function normalizeCodexNativeDeliveryMode(value = "") {
  const clean = String(value || "").trim().toLowerCase();
  if (!clean || clean === "none" || clean === "off" || clean === "false") {
    return "";
  }
  if (CODEX_APP_SERVER_ALIASES.has(clean)) {
    return CODEX_APP_SERVER_DELIVERY;
  }
  return clean;
}

function isCodexThreadId(value = "") {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

function resolveCodexThreadId(meta = {}) {
  if (!meta || typeof meta !== "object") return "";
  const candidates = [
    meta.provider_session_id,
    meta.providerSessionId,
    meta.mcp_metadata && meta.mcp_metadata.provider_session_id,
    meta.mcp_metadata && meta.mcp_metadata.codex_thread_id,
    meta.codex_thread_id,
  ];
  for (const candidate of candidates) {
    const clean = typeof candidate === "string" ? candidate.trim() : "";
    if (isCodexThreadId(clean)) return clean;
  }
  return "";
}

function isCodexAppServerDeliveryMeta(meta = {}) {
  if (!meta || typeof meta !== "object" || meta.status === "inactive") {
    return false;
  }
  const mode = normalizeCodexNativeDeliveryMode(meta.native_delivery || "");
  if (mode !== CODEX_APP_SERVER_DELIVERY) return false;
  return isCodexThreadId(resolveCodexThreadId(meta));
}

function buildSocketWsUrl(socketPathOrUrl = "") {
  const raw = String(socketPathOrUrl || "").trim();
  if (!raw) throw nativeError("Codex app-server socket path is empty");
  if (/^wss?:\/\//i.test(raw) || /^ws\+unix:\/\//i.test(raw)) {
    return raw;
  }
  return `ws+unix://${raw}:/`;
}

function discoverCodexAppServerDaemon({
  command = "codex",
  execFileImpl = execFile,
  timeoutMs = DEFAULT_DISCOVER_TIMEOUT_MS,
  checkSocketExists = true,
} = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      command,
      ["app-server", "daemon", "version"],
      { encoding: "utf8", timeout: timeoutMs },
      (err, stdout = "", stderr = "") => {
        if (err) {
          const detail = String(stderr || err.message || "failed to inspect codex app-server daemon").trim();
          reject(nativeError(`Codex app-server daemon unavailable: ${detail}`, "native_not_ready"));
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(String(stdout || "").trim());
        } catch (parseErr) {
          reject(nativeError(`Invalid codex app-server daemon version output: ${parseErr.message}`, "native_not_ready"));
          return;
        }
        const status = String(parsed?.status || "").trim().toLowerCase();
        const socketPath = String(parsed?.socketPath || "").trim();
        if (status !== "running" || !socketPath) {
          reject(nativeError(
            `Codex app-server daemon is not running (status=${status || "unknown"})`,
            "native_not_ready"
          ));
          return;
        }
        if (checkSocketExists && !/^wss?:\/\//i.test(socketPath) && !fs.existsSync(socketPath)) {
          reject(nativeError(`Codex app-server socket not found: ${socketPath}`, "native_not_ready"));
          return;
        }
        resolve({
          ok: true,
          status,
          socketPath,
          appServerVersion: String(parsed?.appServerVersion || parsed?.managedCodexVersion || "").trim(),
          cliVersion: String(parsed?.cliVersion || "").trim(),
        });
      }
    );
  });
}

class CodexAppServerClient {
  constructor(socketPathOrUrl, { WebSocketImpl = WebSocket, timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = {}) {
    this.url = buildSocketWsUrl(socketPathOrUrl);
    this.WebSocketImpl = WebSocketImpl;
    this.timeoutMs = timeoutMs;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new this.WebSocketImpl(this.url, { handshakeTimeout: this.timeoutMs });
    this.ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) {
        const msg = message.error.message || JSON.stringify(message.error);
        pending.reject(nativeError(msg, "native_not_ready", {
          remoteRejected: true,
          rpcCode: message.error.code,
        }));
      } else {
        pending.resolve(message.result);
      }
    });
    this.ws.on("error", () => {});
    this.ws.on("close", () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(nativeError("Codex app-server connection closed", pending.disconnectCode));
      }
      this.pending.clear();
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { this.ws.terminate(); } catch { /* ignore */ }
        reject(nativeError("Codex app-server connection timed out", "native_not_ready"));
      }, this.timeoutMs);
      this.ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.once("error", (err) => {
        clearTimeout(timer);
        reject(nativeError(`Codex app-server connect failed: ${err.message || err}`, "native_not_ready"));
      });
    });
    await this.call("initialize", {
      clientInfo: { name: "ufoo", version: PACKAGE_VERSION },
      capabilities: { experimentalApi: true },
    }, { disconnectCode: "native_not_ready" });
    this.ws.send(JSON.stringify({ method: "initialized", params: {} }));
  }

  call(method, params = {}, { disconnectCode = "native_outcome_unknown" } = {}) {
    if (!this.ws || this.ws.readyState !== this.WebSocketImpl.OPEN) {
      return Promise.reject(nativeError("Codex app-server client is disconnected", "native_not_ready"));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(nativeError(`Codex ${method} response timed out`, disconnectCode));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, disconnectCode });
      this.ws.send(JSON.stringify({ id, method, params }), (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(nativeError(err.message || String(err), disconnectCode));
      });
    });
  }

  close() {
    if (!this.ws) return;
    try {
      this.ws.close();
    } catch {
      try { this.ws.terminate(); } catch { /* ignore */ }
    }
  }
}

function threadStatusType(thread = {}) {
  const status = thread && thread.status;
  if (typeof status === "string") return status.trim().toLowerCase();
  if (status && typeof status === "object" && typeof status.type === "string") {
    return status.type.trim().toLowerCase();
  }
  return "";
}

function itemMatchesClientMessageId(item = {}, clientMsgId = "") {
  if (!item || typeof item !== "object" || !clientMsgId) return false;
  const type = String(item.type || "").toLowerCase();
  if (type !== "usermessage" && type !== "user_message") return false;
  return item.clientId === clientMsgId
    || item.client_id === clientMsgId
    || item.clientUserMessageId === clientMsgId
    || item.client_user_message_id === clientMsgId;
}

function queuedEntryMatchesClientMessageId(entry = {}, clientMsgId = "") {
  if (!entry || typeof entry !== "object" || !clientMsgId) return false;
  return entry.clientUserMessageId === clientMsgId
    || entry.client_user_message_id === clientMsgId
    || entry.clientId === clientMsgId
    || entry.client_id === clientMsgId;
}

async function listAllQueuedSubmissions(client, threadId) {
  const all = [];
  let cursor = null;
  for (let page = 0; page < 10; page += 1) {
    const params = cursor ? { threadId, cursor } : { threadId };
    // eslint-disable-next-line no-await-in-loop
    const res = await client.call("thread/queue/list", params, { disconnectCode: "native_not_ready" });
    const items = Array.isArray(res?.data) ? res.data : (Array.isArray(res?.items) ? res.items : []);
    all.push(...items);
    cursor = res?.nextCursor || null;
    if (!cursor) break;
  }
  return all;
}

function canonicalPath(value = "") {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    return fs.realpathSync(raw);
  } catch {
    return path.resolve(raw);
  }
}

function isThreadCwdAuthorizedForProject(threadCwd = "", projectRoot = "") {
  const cleanProject = canonicalPath(projectRoot);
  const cleanThread = canonicalPath(threadCwd);
  if (!cleanProject || !cleanThread) return true;
  if (cleanThread === cleanProject) return true;
  const rel = path.relative(cleanProject, cleanThread);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function reconcileSubmissionInCodex(client, threadId, clientMsgId) {
  // Read queue BEFORE turns sequentially: a submission transitions monotonically
  // from queued -> executed turn, so checking queue first and turns second avoids
  // a false "absent" race if the transition happens mid-reconciliation.
  const queuedItems = await listAllQueuedSubmissions(client, threadId);
  const readRes = await client.call("thread/read", { threadId, includeTurns: true }, { disconnectCode: "native_not_ready" });
  const thread = readRes && readRes.thread ? readRes.thread : null;
  if (!thread || thread.id !== threadId) {
    throw nativeError(`Codex thread not found: ${threadId}`, "native_not_ready", { remoteRejected: true });
  }
  if (thread.ephemeral === true) {
    throw nativeError(`Codex thread is ephemeral and cannot accept queued delivery: ${threadId}`, "native_not_ready", { remoteRejected: true });
  }
  if (thread.canAcceptDirectInput === false) {
    throw nativeError(`Codex thread does not accept direct input: ${threadId}`, "native_not_ready", { remoteRejected: true });
  }
  const status = threadStatusType(thread);
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  for (const turn of turns) {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    if (items.some((item) => itemMatchesClientMessageId(item, clientMsgId))) {
      return { state: "executed", threadStatus: status, thread };
    }
  }
  const matchedQueued = queuedItems.find((entry) => queuedEntryMatchesClientMessageId(entry, clientMsgId));
  if (matchedQueued) {
    return {
      state: "queued",
      threadStatus: status,
      thread,
      submissionId: matchedQueued.id || "",
    };
  }
  return { state: "absent", threadStatus: status, thread };
}

async function openClient({
  discoverDaemon = discoverCodexAppServerDaemon,
  createClient = (socketPath, opts) => new CodexAppServerClient(socketPath, opts),
  command = "codex",
  execFileImpl = execFile,
  WebSocketImpl = WebSocket,
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
} = {}) {
  const daemon = await discoverDaemon({ command, execFileImpl, timeoutMs: Math.min(timeoutMs, DEFAULT_DISCOVER_TIMEOUT_MS) });
  const client = createClient(daemon.socketPath, { WebSocketImpl, timeoutMs });
  await client.connect();
  return { daemon, client };
}

async function resumeThreadIfNeeded(client, threadId, threadStatus, { retryDelayMs = DEFAULT_RESUME_RETRY_DELAY_MS } = {}) {
  if (threadStatus === "active" || threadStatus === "inprogress") {
    return { resumed: false, alreadyActive: true };
  }
  try {
    await client.call("thread/resume", { threadId }, { disconnectCode: "native_not_ready" });
    return { resumed: true, alreadyActive: false };
  } catch (firstErr) {
    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    try {
      await client.call("thread/resume", { threadId }, { disconnectCode: "native_not_ready" });
      return { resumed: true, alreadyActive: false };
    } catch (secondErr) {
      return {
        resumed: false,
        alreadyActive: false,
        resumeError: secondErr?.message || firstErr?.message || "thread/resume failed",
      };
    }
  }
}

function deriveCodexWakeState(resumeResult = {}, options = {}) {
  if (options.executed === true) return "executed";
  if (resumeResult && (resumeResult.resumed === true || resumeResult.alreadyActive === true)) {
    return "resume_requested";
  }
  return "resume_failed";
}

async function probeCodexAppServerThread({
  threadId = "",
  projectRoot = "",
  discoverDaemon = discoverCodexAppServerDaemon,
  createClient = (socketPath, opts) => new CodexAppServerClient(socketPath, opts),
  command = "codex",
  execFileImpl = execFile,
  WebSocketImpl = WebSocket,
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
} = {}) {
  const cleanThreadId = String(threadId || "").trim();
  if (!isCodexThreadId(cleanThreadId)) {
    return {
      ok: false,
      ready: false,
      threadId: cleanThreadId,
      version: "",
      code: "invalid_provider_session_id",
      error: "Codex thread binding requires a valid UUID provider_session_id",
    };
  }
  let client = null;
  let version = "";
  try {
    const opened = await openClient({
      discoverDaemon,
      createClient,
      command,
      execFileImpl,
      WebSocketImpl,
      timeoutMs,
    });
    client = opened.client;
    version = opened.daemon.appServerVersion || "";
    const readRes = await client.call(
      "thread/read",
      { threadId: cleanThreadId, includeTurns: false },
      { disconnectCode: "native_not_ready" }
    );
    const thread = readRes && readRes.thread ? readRes.thread : null;
    if (!thread || thread.id !== cleanThreadId) {
      return {
        ok: false,
        ready: false,
        threadId: cleanThreadId,
        version,
        code: "codex_thread_not_found",
        error: `Codex thread not found in local app-server daemon: ${cleanThreadId}`,
      };
    }
    if (thread.ephemeral === true) {
      return {
        ok: false,
        ready: false,
        threadId: cleanThreadId,
        version,
        code: "codex_thread_ephemeral",
        error: `Codex thread is ephemeral and cannot accept queued turns: ${cleanThreadId}`,
      };
    }
    if (thread.canAcceptDirectInput === false) {
      return {
        ok: false,
        ready: false,
        threadId: cleanThreadId,
        version,
        code: "codex_thread_not_inputtable",
        error: `Codex thread does not accept direct input: ${cleanThreadId}`,
      };
    }
    const threadCwd = String(thread.cwd || "").trim();
    if (projectRoot && threadCwd && !isThreadCwdAuthorizedForProject(threadCwd, projectRoot)) {
      return {
        ok: false,
        ready: false,
        threadId: cleanThreadId,
        version,
        cwd: threadCwd,
        code: "codex_thread_project_mismatch",
        error: `Codex thread cwd (${threadCwd}) does not match project_root (${projectRoot})`,
      };
    }
    return {
      ok: true,
      ready: true,
      threadId: cleanThreadId,
      version,
      status: threadStatusType(thread),
      cwd: threadCwd,
      error: "",
    };
  } catch (err) {
    return {
      ok: false,
      ready: false,
      threadId: cleanThreadId,
      version,
      code: err?.code || "native_not_ready",
      error: err?.message || String(err || "Codex app-server probe failed"),
    };
  } finally {
    if (client) client.close();
  }
}

async function retryCodexAppServerResume({
  threadId = "",
  clientMessageId = "",
  discoverDaemon = discoverCodexAppServerDaemon,
  createClient = (socketPath, opts) => new CodexAppServerClient(socketPath, opts),
  codexCommand = "codex",
  execFileImpl = execFile,
  WebSocketImpl = WebSocket,
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  resumeRetryDelayMs = DEFAULT_RESUME_RETRY_DELAY_MS,
} = {}) {
  const cleanThreadId = String(threadId || "").trim();
  if (!isCodexThreadId(cleanThreadId)) {
    throw nativeError("Codex app-server resume requires a valid thread UUID", "native_not_ready");
  }
  let client = null;
  try {
    const opened = await openClient({
      discoverDaemon,
      createClient,
      command: codexCommand,
      execFileImpl,
      WebSocketImpl,
      timeoutMs,
    });
    client = opened.client;
    if (clientMessageId) {
      const reconciled = await reconcileSubmissionInCodex(client, cleanThreadId, clientMessageId);
      if (reconciled.state === "executed") {
        return {
          ok: true,
          host_accepted: true,
          thread_id: cleanThreadId,
          client_message_id: clientMessageId,
          reconciled: "turn_present",
          wake_state: "executed",
          resumed: true,
        };
      }
      const resumeResult = await resumeThreadIfNeeded(client, cleanThreadId, reconciled.threadStatus, {
        retryDelayMs: resumeRetryDelayMs,
      });
      const wakeState = deriveCodexWakeState(resumeResult);
      return {
        ok: wakeState !== "resume_failed",
        host_accepted: true,
        thread_id: cleanThreadId,
        client_message_id: clientMessageId,
        wake_state: wakeState,
        ...resumeResult,
      };
    }
    const readRes = await client.call("thread/read", { threadId: cleanThreadId, includeTurns: false }, { disconnectCode: "native_not_ready" });
    const status = threadStatusType(readRes?.thread || {});
    const resumeResult = await resumeThreadIfNeeded(client, cleanThreadId, status, {
      retryDelayMs: resumeRetryDelayMs,
    });
    const wakeState = deriveCodexWakeState(resumeResult);
    return {
      ok: wakeState !== "resume_failed",
      host_accepted: true,
      thread_id: cleanThreadId,
      wake_state: wakeState,
      ...resumeResult,
    };
  } finally {
    if (client) client.close();
  }
}

async function deliverToCodexAppServer({
  projectRoot,
  subscriber,
  threadId,
  command,
  deliveryId,
  discoverDaemon = discoverCodexAppServerDaemon,
  createClient = (socketPath, opts) => new CodexAppServerClient(socketPath, opts),
  codexCommand = "codex",
  execFileImpl = execFile,
  WebSocketImpl = WebSocket,
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  resumeRetryDelayMs = DEFAULT_RESUME_RETRY_DELAY_MS,
} = {}) {
  const cleanThreadId = String(threadId || "").trim();
  const text = command === undefined || command === null ? "" : String(command);
  if (!isCodexThreadId(cleanThreadId)) {
    throw nativeError("Codex app-server delivery requires a valid thread UUID", "native_not_ready");
  }
  if (!text.trim()) {
    throw nativeError(`Codex app-server delivery requires non-empty prompt text for ${subscriber}`, "native_not_ready");
  }
  if (!deliveryId) {
    throw nativeError("Codex app-server delivery requires a stable deliveryId", "native_not_ready");
  }

  const clientMsgId = submissionId(`${subscriber}:${deliveryId}`);
  const digest = crypto.createHash("sha256").update(text).digest("hex");
  const existingReceipt = readNativeReceipt(projectRoot, subscriber, deliveryId);
  if (existingReceipt && existingReceipt.digest && existingReceipt.digest !== digest) {
    throw nativeError("Delivery ID was reused for different content", "native_not_ready");
  }
  if (existingReceipt && ["unknown", "inflight"].includes(existingReceipt.state)) {
    if (existingReceipt.state === "inflight" && isPidAlive(existingReceipt.owner_pid)) {
      throw nativeError(
        `Delivery is still in flight for ${subscriber} (${deliveryId})`,
        "native_outcome_unknown"
      );
    }
    // Fail-closed reconciliation: query Codex daemon before ever retrying an uncertain delivery.
    let reconcileClient = null;
    try {
      const opened = await openClient({
        discoverDaemon,
        createClient,
        command: codexCommand,
        execFileImpl,
        WebSocketImpl,
        timeoutMs,
      });
      reconcileClient = opened.client;
      const status = await reconcileSubmissionInCodex(reconcileClient, cleanThreadId, clientMsgId);
      if (status.state === "executed") {
        const result = {
          queued: true,
          host_accepted: true,
          wake_state: "executed",
          thread_id: cleanThreadId,
          client_message_id: clientMsgId,
          reconciled: "turn_present",
        };
        resolveNativeReceipt(projectRoot, subscriber, existingReceipt.id, "accepted", {
          resolvedBy: "codex_app_server_reconcile",
          result,
        });
        return result;
      }
      if (status.state === "queued") {
        const resumeResult = await resumeThreadIfNeeded(reconcileClient, cleanThreadId, status.threadStatus, {
          retryDelayMs: resumeRetryDelayMs,
        });
        const result = {
          queued: true,
          host_accepted: true,
          wake_state: deriveCodexWakeState(resumeResult),
          thread_id: cleanThreadId,
          submission_id: status.submissionId || "",
          client_message_id: clientMsgId,
          reconciled: "queue_present",
          ...resumeResult,
        };
        resolveNativeReceipt(projectRoot, subscriber, existingReceipt.id, "accepted", {
          resolvedBy: "codex_app_server_reconcile",
          result,
        });
        return result;
      }
      // Definitively absent from both queue and turns -> safe to allow a single retry.
      resolveNativeReceipt(projectRoot, subscriber, existingReceipt.id, "retry", {
        resolvedBy: "codex_app_server_reconcile",
      });
    } catch (reconcileErr) {
      throw nativeError(
        `Unable to reconcile uncertain Codex delivery (${deliveryId}): ${reconcileErr.message || reconcileErr}`,
        "native_outcome_unknown"
      );
    } finally {
      if (reconcileClient) reconcileClient.close();
    }
  }

  const sendWithReceipts = withNativeReceipts({
    projectRoot,
    subscriber,
    send: async (request) => {
      let client = null;
      let submitted = false;
      try {
        const opened = await openClient({
          discoverDaemon,
          createClient,
          command: codexCommand,
          execFileImpl,
          WebSocketImpl,
          timeoutMs,
        });
        client = opened.client;

        // Pre-flight check guards against duplicate execution even if local receipts were cleared.
        const preflight = await reconcileSubmissionInCodex(client, cleanThreadId, clientMsgId);
        if (preflight.state === "executed") {
          return {
            queued: true,
            host_accepted: true,
            wake_state: "executed",
            thread_id: cleanThreadId,
            client_message_id: clientMsgId,
            reconciled: "turn_present",
          };
        }
        if (preflight.state === "queued") {
          const resumeResult = await resumeThreadIfNeeded(client, cleanThreadId, preflight.threadStatus, {
            retryDelayMs: resumeRetryDelayMs,
          });
          return {
            queued: true,
            host_accepted: true,
            wake_state: deriveCodexWakeState(resumeResult),
            thread_id: cleanThreadId,
            submission_id: preflight.submissionId || "",
            client_message_id: clientMsgId,
            reconciled: "queue_present",
            ...resumeResult,
          };
        }

        submitted = true;
        const addResult = await client.call("thread/queue/add", {
          threadId: cleanThreadId,
          input: [{ type: "text", text: request.command, text_elements: [] }],
          clientUserMessageId: clientMsgId,
        }, { disconnectCode: "native_outcome_unknown" });
        const queuedId = addResult && addResult.queuedSubmission && addResult.queuedSubmission.id;
        if (!queuedId) {
          throw nativeError("Codex app-server returned no queue acceptance", "native_outcome_unknown");
        }

        const resumeResult = await resumeThreadIfNeeded(client, cleanThreadId, preflight.threadStatus, {
          retryDelayMs: resumeRetryDelayMs,
        });
        return {
          queued: true,
          host_accepted: true,
          wake_state: deriveCodexWakeState(resumeResult),
          thread_id: cleanThreadId,
          submission_id: queuedId,
          client_message_id: clientMsgId,
          ...resumeResult,
        };
      } catch (err) {
        if (!submitted && err && !err.code) {
          throw nativeError(`Codex app-server unavailable: ${err.message || err}`, "native_not_ready");
        }
        throw err;
      } finally {
        if (client) client.close();
      }
    },
  });

  return sendWithReceipts({
    deliveryId,
    command: text,
  });
}

module.exports = {
  CODEX_APP_SERVER_DELIVERY,
  CodexAppServerClient,
  buildSocketWsUrl,
  deliverToCodexAppServer,
  deriveCodexWakeState,
  discoverCodexAppServerDaemon,
  isCodexAppServerDeliveryMeta,
  isCodexThreadId,
  isThreadCwdAuthorizedForProject,
  normalizeCodexNativeDeliveryMode,
  probeCodexAppServerThread,
  reconcileSubmissionInCodex,
  resolveCodexThreadId,
  retryCodexAppServerResume,
};
