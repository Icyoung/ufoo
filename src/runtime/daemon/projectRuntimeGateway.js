"use strict";

const { buildProjectId } = require("../projects/projectId");
const crypto = require("crypto");
const net = require("net");
const { getUfooPaths } = require("../../coordination/state/paths");
const {
  IPC_REQUEST_TYPES,
  IPC_RESPONSE_TYPES,
} = require("../contracts/eventContract");
const {
  MCP_WAIT_FOR_MESSAGE_DEFAULT_TIMEOUT_SECONDS,
} = require("../contracts/mcpContract");
const {
  assertToolAllowedForCallerTier,
} = require("../../tools/registry");
const { CALLER_TIERS } = require("../../tools/types");
const { ProjectRuntimeManager } = require("./projectRuntimeManager");

const MCP_EXPOSED_SHARED_TOOLS = Object.freeze([
  "read_agent_metrics",
  "read_agent_trace",
  "read_project_registry",
  "read_bus_summary",
  "read_prompt_history",
  "read_open_decisions",
  "list_agents",
  "dispatch_message",
  "ack_bus",
]);

const CONTROL_PLANE_OPERATIONS = Object.freeze([
  "register_agent",
  "heartbeat_agent",
  "publish_activity_state",
  "update_agent_metadata",
  "poll_inbox",
  "wait_for_message",
  "report_agent_status",
  "unregister_agent",
]);

function stripRoutingArgs(args = {}) {
  const next = { ...(args || {}) };
  delete next.project_root;
  delete next.projectRoot;
  delete next.project_id;
  delete next.subscriber_id;
  delete next.subscriber;
  delete next.agent_handle;
  delete next.agentHandle;
  return next;
}

function unsupportedOperationError(operation = "") {
  const err = new Error(`unsupported project runtime operation: ${operation}`);
  err.code = "unsupported_project_runtime_operation";
  return err;
}

function createControlPlaneHandlers(service = null, options = {}) {
  const resolvedService = service || require("./controlPlaneService");
  const notificationOptions = {
    notifyDaemon: options.notifyDaemonRefresh !== false,
    ...(typeof options.probeCodexThread === "function" ? { probeCodexThread: options.probeCodexThread } : {}),
  };
  return {
    register_agent: (projectRoot, args) =>
      resolvedService.registerAgent(projectRoot, args, notificationOptions),
    heartbeat_agent: (projectRoot, args) =>
      resolvedService.heartbeatAgent(projectRoot, args, notificationOptions),
    publish_activity_state: (projectRoot, args) =>
      resolvedService.publishActivityState(projectRoot, args, notificationOptions),
    update_agent_metadata: (projectRoot, args) =>
      resolvedService.updateAgentMetadata(projectRoot, args, notificationOptions),
    poll_inbox: (projectRoot, args) => resolvedService.pollInbox(projectRoot, args),
    wait_for_message: (projectRoot, args, context) => resolvedService.waitForMessage(projectRoot, args, {
      signal: context.signal,
      pollIntervalMs: context.waitPollIntervalMs,
      heartbeatIntervalMs: context.waitHeartbeatIntervalMs,
      now: context.waitNow,
      sleep: context.waitSleep,
    }),
    report_agent_status: (projectRoot, args) => resolvedService.reportAgentStatus(projectRoot, args),
    unregister_agent: (projectRoot, args) =>
      resolvedService.unregisterAgent(projectRoot, args, notificationOptions),
  };
}

async function executeProjectRuntimeOperation(
  projectRoot,
  operation,
  args = {},
  context = {},
  options = {}
) {
  if (args.project_id && args.project_id !== buildProjectId(projectRoot)) {
    throw projectRuntimeError("invalid_project", "Project identity mismatch");
  }
  const name = String(operation || "").trim();
  const handlers = options.controlPlaneHandlers
    || createControlPlaneHandlers(options.controlPlaneService, options);
  const customHandler = handlers[name];
  if (customHandler) {
    return customHandler(projectRoot, args, context);
  }

  if (!MCP_EXPOSED_SHARED_TOOLS.includes(name) || name === "read_project_registry") {
    throw unsupportedOperationError(name);
  }

  if (name === "dispatch_message" || name === "ack_bus") {
    const subscriber = String(args.subscriber_id || args.subscriber || args.source || context.subscriber || "").trim();
    const bus = resolvedBusForAgentHandle(projectRoot, options);
    assertExternalAgentHandle(bus, subscriber, args, options);
  }

  const tool = assertToolAllowedForCallerTier(name, CALLER_TIERS.WORKER, {
    tool_call_id: context.toolCallId,
  });
  const subscriber = String(args.subscriber_id || args.subscriber || args.source || context.subscriber || "").trim();
  const toolArgs = stripRoutingArgs(args);
  if (name === "dispatch_message" && !toolArgs.source && subscriber) {
    toolArgs.source = subscriber;
  }
  return tool.handler({
    projectRoot,
    subscriber,
    caller_tier: CALLER_TIERS.WORKER,
    tool_call_id: context.toolCallId,
  }, toolArgs);
}

function resolvedBusForAgentHandle(projectRoot, options = {}) {
  const service = options.controlPlaneService || require("./controlPlaneService");
  return service.ensureBusLoaded(projectRoot);
}

function assertExternalAgentHandle(bus, subscriber, args = {}, options = {}) {
  const service = options.controlPlaneService || require("./controlPlaneService");
  return service.assertAgentHandle(bus, subscriber, args);
}

class LocalProjectRuntimeGateway {
  constructor(options = {}) {
    this.options = {
      // A local gateway is an in-process ownership boundary. It must not
      // signal or activate a separate user daemon unless the caller opts in
      // explicitly (the production global bridge uses a managed gateway).
      notifyDaemonRefresh: false,
      ...options,
    };
  }

  call(projectRoot, operation, args = {}, context = {}) {
    return executeProjectRuntimeOperation(
      projectRoot,
      operation,
      args,
      context,
      this.options
    );
  }

  cancel() {
    return false;
  }
}

class ManagedProjectRuntimeGateway {
  constructor(options = {}) {
    this.options = options;
    this.activeRequestProjects = new Map();
    if (options.manager) {
      this.manager = options.manager;
    } else {
      const managerOptions = options.managerOptions || {};
      const callerConfigureRuntime = managerOptions.configureRuntime;
      this.manager = new ProjectRuntimeManager({
        ...managerOptions,
        configureRuntime: (runtime, context) => {
          for (const operation of [
            ...CONTROL_PLANE_OPERATIONS,
            ...MCP_EXPOSED_SHARED_TOOLS.filter((name) => name !== "read_project_registry"),
          ]) {
            runtime.registerOperation(operation, (args, callContext) =>
              executeProjectRuntimeOperation(
                context.projectRoot,
                operation,
                args,
                {
                  ...callContext.requestContext,
                  signal: callContext.signal,
                },
                this.options
              ));
          }
          if (typeof callerConfigureRuntime === "function") {
            callerConfigureRuntime(runtime, context);
          }
        },
      });
    }
  }

  async call(projectRoot, operation, args = {}, context = {}) {
    const requestId = String(context.requestId || context.toolCallId || crypto.randomUUID());
    this.activeRequestProjects.set(requestId, projectRoot);
    try {
      return await this.manager.call(projectRoot, operation, args, {
        ...context,
        requestId,
      });
    } finally {
      this.activeRequestProjects.delete(requestId);
    }
  }

  cancel(requestId) {
    const id = String(requestId || "");
    const projectRoot = this.activeRequestProjects.get(id);
    return projectRoot ? this.manager.cancel(projectRoot, id) : false;
  }

  status() {
    return this.manager.status();
  }

  dispose() {
    this.manager.dispose();
    this.activeRequestProjects.clear();
  }
}

function projectRuntimeError(code, message) {
  const err = new Error(String(message || "project runtime request failed"));
  err.code = String(code || "project_runtime_error");
  return err;
}

function connectProjectRuntimeSocket(sockPath, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection(sockPath);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(projectRuntimeError(
        "project_runtime_connect_timeout",
        `project runtime connect timeout: ${sockPath}`
      ));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(projectRuntimeError(
        err && err.code ? String(err.code) : "project_runtime_unavailable",
        `failed to connect project runtime: ${err && err.message ? err.message : err}`
      ));
    });
  });
}

function resolveCallTimeoutMs(operation, args = {}, fallbackMs = 15000) {
  if (operation !== "wait_for_message") return fallbackMs;
  const timeoutSeconds = Number(
    args.timeout_seconds
      ?? args.timeoutSeconds
      ?? MCP_WAIT_FOR_MESSAGE_DEFAULT_TIMEOUT_SECONDS
  );
  if (timeoutSeconds === 0) return null;
  const waitMs = Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
    ? timeoutSeconds * 1000
    : 0;
  if (waitMs === 0) return null;
  return waitMs + 5000;
}

class SocketProjectRuntimeGateway {
  constructor(options = {}) {
    this.connect = options.connect || connectProjectRuntimeSocket;
    this.socketPath = options.socketPath
      || ((projectRoot) => getUfooPaths(projectRoot).ufooSock);
    this.connectTimeoutMs = Number(options.connectTimeoutMs) || 5000;
    this.callTimeoutMs = Number(options.callTimeoutMs) || 15000;
    this.activeCalls = new Map();
  }

  async call(projectRoot, operation, args = {}, context = {}) {
    if (context.signal && context.signal.aborted) {
      throw projectRuntimeError("request_cancelled", "project runtime request was cancelled");
    }
    const sockPath = this.socketPath(projectRoot);
    const socket = await this.connect(sockPath, this.connectTimeoutMs);
    const requestId = String(
      context.requestId
      || crypto.randomUUID()
    );
    const timeoutMs = resolveCallTimeoutMs(operation, args, this.callTimeoutMs);

    return new Promise((resolve, reject) => {
      let buffer = "";
      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        this.activeCalls.delete(requestId);
        if (context.signal) context.signal.removeEventListener("abort", onAbort);
        socket.removeAllListeners();
        try {
          socket.end();
        } catch {
          // ignore close errors
        }
      };

      const finishResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        if (settled) return;
        try {
          socket.write(`${JSON.stringify({
            type: IPC_REQUEST_TYPES.CONTROL_PLANE_CANCEL,
            request_id: requestId,
          })}\n`);
        } catch {
          // best-effort cancellation
        }
        try {
          socket.destroy();
        } catch {
          // ignore close errors
        }
        finishReject(projectRuntimeError(
          "request_cancelled",
          "project runtime request was cancelled"
        ));
      };

      this.activeCalls.set(requestId, { cancel: onAbort, socket });
      if (context.signal) {
        context.signal.addEventListener("abort", onAbort, { once: true });
      }

      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let payload;
          try {
            payload = JSON.parse(line);
          } catch {
            continue;
          }
          if (
            payload.type !== IPC_RESPONSE_TYPES.CONTROL_PLANE_RESULT
            || String(payload.request_id || "") !== requestId
          ) {
            continue;
          }
          if (payload.ok === false) {
            const error = payload.error && typeof payload.error === "object"
              ? payload.error
              : {};
            finishReject(projectRuntimeError(
              error.code || "project_runtime_error",
              error.message || "project runtime request failed"
            ));
            return;
          }
          finishResolve(payload.result);
          return;
        }
      });
      socket.once("error", (err) => {
        finishReject(projectRuntimeError(
          err && err.code ? String(err.code) : "project_runtime_connection_error",
          err && err.message ? err.message : String(err)
        ));
      });
      socket.once("close", () => {
        finishReject(projectRuntimeError(
          "project_runtime_connection_closed",
          "project runtime connection closed before a result was returned"
        ));
      });

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          onAbort();
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }

      socket.write(`${JSON.stringify({
        type: IPC_REQUEST_TYPES.CONTROL_PLANE_CALL,
        request_id: requestId,
        operation,
        project_id: buildProjectId(projectRoot),
        project_root: projectRoot,
        arguments: args.subscriber ? { ...args, subscriber_id: args.subscriber } : args,
        tool_call_id: context.toolCallId,
      })}\n`);
    });
  }

  cancel(requestId) {
    const active = this.activeCalls.get(String(requestId || ""));
    if (!active) return false;
    active.cancel();
    return true;
  }
}

function createLocalProjectRuntimeGateway(options = {}) {
  return new LocalProjectRuntimeGateway(options);
}

function createSocketProjectRuntimeGateway(options = {}) {
  return new SocketProjectRuntimeGateway(options);
}

function createManagedProjectRuntimeGateway(options = {}) {
  return new ManagedProjectRuntimeGateway(options);
}

module.exports = {
  MCP_EXPOSED_SHARED_TOOLS,
  CONTROL_PLANE_OPERATIONS,
  stripRoutingArgs,
  executeProjectRuntimeOperation,
  LocalProjectRuntimeGateway,
  ManagedProjectRuntimeGateway,
  SocketProjectRuntimeGateway,
  createLocalProjectRuntimeGateway,
  createManagedProjectRuntimeGateway,
  createSocketProjectRuntimeGateway,
  connectProjectRuntimeSocket,
  resolveCallTimeoutMs,
};
