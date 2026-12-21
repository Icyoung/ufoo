"use strict";

const fs = require("fs");
const path = require("path");
const { getUfooPaths } = require("../state/paths");
const { resolveDaemonEndpoint } = require("../../runtime/daemon/endpoint");
const { createSocketProjectRuntimeGateway } = require("../../runtime/daemon/projectRuntimeGateway");
const {
  waitTokenFilePath,
  waitForMessage,
} = require("../../runtime/daemon/controlPlaneService");

const EXIT_CODES = Object.freeze({
  MESSAGE: 0,
  SUPERSEDED: 41,
  INACTIVE: 42,
  REPLACED: 43,
  TIMEOUT: 124,
  CANCELLED: 130,
});

const TRANSIENT_IPC_CODES = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "project_runtime_unavailable",
  "project_runtime_connect_timeout",
  "project_runtime_connection_error",
  "project_runtime_connection_closed",
]);

function isTransientDaemonError(err, options = {}) {
  if (!err) return false;
  const code = String(err.code || "");
  if (TRANSIENT_IPC_CODES.has(code)) return true;
  // When the daemon shuts down gracefully, controlPlane.stop() aborts active
  // waits and replies with request_cancelled while the client's own signal is
  // NOT aborted. Treat that server-side abort as transient so the waiter
  // survives graceful daemon restarts and reconnects automatically.
  const localAborted = Boolean(options.signal && options.signal.aborted);
  if (code === "request_cancelled" && !localAborted) return true;
  if (code === "GLOBAL_DAEMON_DISPOSED" || code === "project_runtime_disposed") return true;
  const msg = String(err.message || "");
  return /ECONNREFUSED|ECONNRESET|ENOENT|connection closed|unavailable|disposed/i.test(msg);
}

function exitCodeForError(err) {
  const code = String(err?.code || "");
  if (Number.isInteger(err?.exit_code)) return err.exit_code;
  if (code === "subscriber_superseded" || code === "registration_generation_mismatch") {
    return EXIT_CODES.SUPERSEDED;
  }
  if (code === "listener_replaced" || code === "listener_already_active") {
    return EXIT_CODES.REPLACED;
  }
  if (
    code === "agent_lease_inactive"
    || code === "agent_lease_expired"
    || code === "subscriber_not_found"
    || code === "invalid_wait_token"
    || code === "wait_token_required"
    || code === "wait_token_not_available"
    || code === "invalid_agent_handle"
    || code === "agent_handle_required"
    || code === "agent_handle_not_available"
  ) {
    return EXIT_CODES.INACTIVE;
  }
  if (code === "request_cancelled") return EXIT_CODES.CANCELLED;
  return 1;
}

function statusForExitCode(exitCode, err = null) {
  if (exitCode === EXIT_CODES.SUPERSEDED) return "superseded";
  if (exitCode === EXIT_CODES.REPLACED) return "replaced";
  if (exitCode === EXIT_CODES.INACTIVE) {
    return String(err?.code || "") === "agent_lease_expired" ? "expired" : "inactive";
  }
  if (exitCode === EXIT_CODES.TIMEOUT) return "timeout";
  if (exitCode === EXIT_CODES.CANCELLED) return "cancelled";
  return "error";
}

function actionHintForExitCode(exitCode) {
  if (exitCode === EXIT_CODES.SUPERSEDED) return "do_not_rearm_old_subscriber";
  if (exitCode === EXIT_CODES.REPLACED) return "stop_duplicate_waiter";
  if (exitCode === EXIT_CODES.INACTIVE) return "reregister_if_needed";
  if (exitCode === EXIT_CODES.TIMEOUT) return "rearm_if_still_watching";
  if (exitCode === EXIT_CODES.CANCELLED) return "stopped";
  return "inspect_error";
}

function loadWaitCredentials({ projectRoot, subscriber, tokenFile = "", env = process.env }) {
  const cleanSub = String(subscriber || "").trim();
  const explicitFile = String(tokenFile || env.UFOO_WAIT_TOKEN_FILE || "").trim();
  const busDir = getUfooPaths(projectRoot).busDir;
  const candidateFile = explicitFile || (cleanSub ? waitTokenFilePath(busDir, cleanSub) : "");

  if (candidateFile && fs.existsSync(candidateFile)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(candidateFile, "utf8"));
    } catch (err) {
      const e = new Error(`Failed to parse wait token file ${candidateFile}: ${err.message}`);
      e.code = "invalid_wait_token";
      throw e;
    }
    const fileSub = String(parsed?.subscriber || "").trim();
    const resolvedSub = cleanSub || fileSub;
    if (cleanSub && fileSub && fileSub !== cleanSub) {
      const e = new Error(`Wait token file belongs to ${fileSub}, not ${cleanSub}`);
      e.code = "invalid_wait_token";
      throw e;
    }
    const waitToken = String(parsed?.wait_token || "").trim();
    if (!waitToken) {
      const e = new Error(`Wait token file is missing wait_token: ${candidateFile}`);
      e.code = "wait_token_required";
      throw e;
    }
    return {
      projectRoot: String(parsed?.project_root || projectRoot).trim() || projectRoot,
      subscriber: resolvedSub,
      waitToken,
      expectedGeneration: Number.isInteger(Number(parsed?.registration_generation))
        ? Number(parsed.registration_generation)
        : 0,
      source: "token_file",
    };
  }

  if (explicitFile) {
    const e = new Error(`Wait token file not found: ${explicitFile}`);
    e.code = "wait_token_required";
    throw e;
  }

  const envToken = String(env.UFOO_WAIT_TOKEN || "").trim();
  if (envToken) {
    return {
      projectRoot,
      subscriber: cleanSub,
      waitToken: envToken,
      expectedGeneration: Number.parseInt(env.UFOO_REGISTRATION_GENERATION || "0", 10) || 0,
      source: "env",
    };
  }

  const e = new Error(
    `No scoped wait token found for ${cleanSub || "<subscriber>"}. Register via MCP register_agent and pass --token-file <wait_token_file>.`
  );
  e.code = "wait_token_required";
  throw e;
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      const err = new Error("wait cancelled");
      err.code = "request_cancelled";
      reject(err);
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    // Keep the backoff timer ref'd: during a daemon restart the IPC socket is
    // closed, so an unref'd timer would let Node exit 0 silently mid-backoff.
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function formatWaitOutput(result, { json = false } = {}) {
  if (json) {
    return `${JSON.stringify(result)}\n`;
  }
  if (result.ok && result.status === "message") {
    const lines = [];
    for (const ev of result.messages || []) {
      lines.push(`[ufoo]<from:${ev.publisher || "unknown"}>`);
      if (Number.isInteger(Number(ev.seq)) && Number(ev.seq) > 0) {
        lines.push(`Seq: ${ev.seq}`);
      }
      lines.push(`Type: ${ev.type || "message/targeted"}/${ev.event || "message"}`);
      lines.push(`Content: ${JSON.stringify(ev.data || {})}`);
    }
    const through = Number(result.ack_through_seq || result.last_seq || 0);
    lines.push(`ACK_THROUGH_SEQ: ${through}`);
    lines.push(`After handling, call MCP ack_bus(subscriber="${result.subscriber}", through_seq=${through})`);
    return `${lines.join("\n")}\n`;
  }
  return `${JSON.stringify(result)}\n`;
}

async function runBusWait(options = {}) {
  const baseProjectRoot = path.resolve(String(options.projectRoot || process.cwd()));
  const creds = loadWaitCredentials({
    projectRoot: baseProjectRoot,
    subscriber: options.subscriber,
    tokenFile: options.tokenFile,
    env: options.env || process.env,
  });
  const projectRoot = creds.projectRoot;
  const subscriber = creds.subscriber;
  if (!subscriber) {
    const err = new Error("ufoo bus wait requires <subscriber> or a token file containing subscriber");
    err.code = "invalid_subscriber";
    throw err;
  }

  const afterSeq = Number.isInteger(Number(options.afterSeq)) && Number(options.afterSeq) >= 0
    ? Number(options.afterSeq)
    : 0;
  const timeoutSeconds = Number.isFinite(Number(options.timeoutSeconds)) && Number(options.timeoutSeconds) >= 0
    ? Number(options.timeoutSeconds)
    : 0;
  const limit = Number.isInteger(Number(options.limit)) && Number(options.limit) >= 1
    ? Math.min(100, Number(options.limit))
    : 50;
  const replace = options.replace === true;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const sleep = typeof options.sleep === "function" ? options.sleep : defaultSleep;
  const signal = options.signal || null;
  const initialBackoffMs = Math.max(50, Number(options.initialBackoffMs) || 500);
  const maxBackoffMs = Math.max(initialBackoffMs, Number(options.maxBackoffMs) || 5000);
  const startedAt = now();
  const deadline = timeoutSeconds > 0 ? startedAt + timeoutSeconds * 1000 : null;

  const callArgsBase = {
    subscriber,
    wait_token: creds.waitToken,
    expected_generation: creds.expectedGeneration || undefined,
    after_seq: afterSeq,
    limit,
    mode: "cli_wait",
    replace,
    cooperative_exit: true,
    owner_pid: process.pid,
  };

  let gateway = options.gateway || null;
  if (!gateway && options.local !== true) {
    const endpoint = resolveDaemonEndpoint(projectRoot);
    gateway = createSocketProjectRuntimeGateway({
      socketPath: () => endpoint.socketPath,
    });
  }

  let attempt = 0;
  while (true) {
    if (signal && signal.aborted) {
      return {
        exitCode: EXIT_CODES.CANCELLED,
        payload: {
          ok: false,
          status: "cancelled",
          exit_code: EXIT_CODES.CANCELLED,
          subscriber,
          action: actionHintForExitCode(EXIT_CODES.CANCELLED),
        },
      };
    }

    const remainingTimeoutSec = deadline === null
      ? 0
      : Math.max(1, Math.ceil((deadline - now()) / 1000));
    if (deadline !== null && now() >= deadline) {
      return {
        exitCode: EXIT_CODES.TIMEOUT,
        payload: {
          ok: true,
          status: "timeout",
          timed_out: true,
          exit_code: EXIT_CODES.TIMEOUT,
          subscriber,
          after_seq: afterSeq,
          last_seq: afterSeq,
          ack_through_seq: afterSeq,
          count: 0,
          messages: [],
          action: actionHintForExitCode(EXIT_CODES.TIMEOUT),
        },
      };
    }

    const callArgs = {
      ...callArgsBase,
      timeout_seconds: remainingTimeoutSec,
      // On reconnect after transient daemon restart, preserve replace=true so the
      // waiter can cleanly reclaim its own expired/stale slot.
      replace: attempt > 0 ? true : replace,
    };

    try {
      // eslint-disable-next-line no-await-in-loop
      const result = options.local === true
        ? await waitForMessage(projectRoot, callArgs, {
          signal,
          pollIntervalMs: options.pollIntervalMs,
          heartbeatIntervalMs: options.heartbeatIntervalMs,
          now,
          sleep: options.waitSleep,
        })
        : await gateway.call(projectRoot, "wait_for_message", callArgs, { signal });

      if (result && result.ok === true && result.status === "message") {
        return {
          exitCode: EXIT_CODES.MESSAGE,
          payload: {
            ...result,
            exit_code: EXIT_CODES.MESSAGE,
          },
        };
      }
      if (result && result.ok === true && result.status === "timeout") {
        return {
          exitCode: EXIT_CODES.TIMEOUT,
          payload: {
            ...result,
            exit_code: EXIT_CODES.TIMEOUT,
            action: actionHintForExitCode(EXIT_CODES.TIMEOUT),
          },
        };
      }
      // Cooperative invalidation returned by daemon (41 / 42 / 43)
      const exitCode = Number.isInteger(result?.exit_code)
        ? result.exit_code
        : EXIT_CODES.INACTIVE;
      return {
        exitCode,
        payload: {
          ...result,
          ok: false,
          exit_code: exitCode,
          action: actionHintForExitCode(exitCode),
        },
      };
    } catch (err) {
      if (isTransientDaemonError(err, { signal }) && options.local !== true) {
        attempt += 1;
        const backoff = Math.min(maxBackoffMs, initialBackoffMs * (2 ** Math.min(attempt - 1, 5)));
        const sleepMs = deadline === null ? backoff : Math.max(1, Math.min(backoff, deadline - now()));
        if (deadline !== null && now() >= deadline) {
          return {
            exitCode: EXIT_CODES.TIMEOUT,
            payload: {
              ok: true,
              status: "timeout",
              timed_out: true,
              exit_code: EXIT_CODES.TIMEOUT,
              subscriber,
              action: actionHintForExitCode(EXIT_CODES.TIMEOUT),
            },
          };
        }
        try {
          // eslint-disable-next-line no-await-in-loop
          await sleep(sleepMs, signal);
        } catch {
          return {
            exitCode: EXIT_CODES.CANCELLED,
            payload: {
              ok: false,
              status: "cancelled",
              exit_code: EXIT_CODES.CANCELLED,
              subscriber,
              action: actionHintForExitCode(EXIT_CODES.CANCELLED),
            },
          };
        }
        continue;
      }

      const exitCode = exitCodeForError(err);
      const status = statusForExitCode(exitCode, err);
      return {
        exitCode,
        payload: {
          ok: false,
          status,
          exit_code: exitCode,
          subscriber,
          code: err?.code || status,
          error: err?.message || String(err),
          ...(err?.superseded_by ? { superseded_by: err.superseded_by } : {}),
          action: actionHintForExitCode(exitCode),
        },
      };
    }
  }
}

module.exports = {
  EXIT_CODES,
  isTransientDaemonError,
  exitCodeForError,
  loadWaitCredentials,
  formatWaitOutput,
  runBusWait,
};
