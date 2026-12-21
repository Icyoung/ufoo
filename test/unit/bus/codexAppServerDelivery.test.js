"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

const {
  CODEX_APP_SERVER_DELIVERY,
  deliverToCodexAppServer,
  discoverCodexAppServerDaemon,
  isCodexAppServerDeliveryMeta,
  normalizeCodexNativeDeliveryMode,
  probeCodexAppServerThread,
} = require("../../../src/coordination/bus/codexAppServerDelivery");
const {
  readNativeReceipt,
  submissionId,
} = require("../../../src/coordination/bus/nativeReceipts");
const { getUfooPaths } = require("../../../src/coordination/state/paths");

const THREAD_ID = "01a287f2-bf78-7a92-92aa-945856e59e40";

async function startMockCodexServer(handlers = {}) {
  const calls = [];
  const server = http.createServer();
  const wss = new WebSocket.Server({ server });
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg.method) return;
      calls.push({ method: msg.method, params: msg.params });
      if (msg.id === undefined) return; // notification (e.g. initialized)
      const handler = handlers[msg.method];
      if (!handler) {
        if (msg.method === "initialize") {
          ws.send(JSON.stringify({ id: msg.id, result: { userAgent: "mock-codex/0.179.0" } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, error: { code: -32601, message: `Unknown method ${msg.method}` } }));
        return;
      }
      Promise.resolve(handler(msg.params, ws, msg.id))
        .then((result) => {
          if (result === "__DROP_CONNECTION__") {
            ws.terminate();
            return;
          }
          if (result && result.__rpcError) {
            ws.send(JSON.stringify({ id: msg.id, error: result.__rpcError }));
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result }));
        })
        .catch((err) => {
          ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: err.message } }));
        });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const wsUrl = `ws://127.0.0.1:${port}/`;
  return {
    wsUrl,
    calls,
    discoverDaemon: async () => ({
      ok: true,
      status: "running",
      socketPath: wsUrl,
      appServerVersion: "0.179.0",
      cliVersion: "0.171.0",
    }),
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe("codexAppServerDelivery", () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-codex-deliv-"));
    fs.mkdirSync(getUfooPaths(root).busQueuesDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("normalizes aliases and recognizes valid codex app-server delivery metadata", () => {
    expect(normalizeCodexNativeDeliveryMode("codex_app_server")).toBe(CODEX_APP_SERVER_DELIVERY);
    expect(normalizeCodexNativeDeliveryMode("codex_queue")).toBe(CODEX_APP_SERVER_DELIVERY);
    expect(normalizeCodexNativeDeliveryMode("none")).toBe("");
    expect(isCodexAppServerDeliveryMeta({
      status: "active",
      mcp_bridge: true,
      native_delivery: "codex_app_server",
      provider_session_id: THREAD_ID,
    })).toBe(true);
    expect(isCodexAppServerDeliveryMeta({
      status: "active",
      mcp_bridge: true,
      native_delivery: "codex_app_server",
      provider_session_id: "not-a-uuid",
    })).toBe(false);
    expect(isCodexAppServerDeliveryMeta({
      status: "inactive",
      mcp_bridge: true,
      native_delivery: "codex_app_server",
      provider_session_id: THREAD_ID,
    })).toBe(false);
  });

  test("discoverCodexAppServerDaemon parses running daemon JSON and rejects stopped daemon", async () => {
    const running = await discoverCodexAppServerDaemon({
      checkSocketExists: false,
      execFileImpl: (_cmd, _args, _opts, cb) => cb(null, JSON.stringify({
        status: "running",
        socketPath: "/tmp/codex.sock",
        appServerVersion: "0.179.0",
        cliVersion: "0.171.0",
      }), ""),
    });
    expect(running).toMatchObject({
      ok: true,
      socketPath: "/tmp/codex.sock",
      appServerVersion: "0.179.0",
    });

    await expect(discoverCodexAppServerDaemon({
      checkSocketExists: false,
      execFileImpl: (_cmd, _args, _opts, cb) => cb(null, JSON.stringify({ status: "stopped" }), ""),
    })).rejects.toMatchObject({ code: "native_not_ready" });
  });

  test("probeCodexAppServerThread verifies existing inputtable thread and rejects invalid/ephemeral threads", async () => {
    const mock = await startMockCodexServer({
      "thread/read": ({ threadId }) => {
        if (threadId === THREAD_ID) {
          return { thread: { id: THREAD_ID, status: { type: "idle" }, ephemeral: false, canAcceptDirectInput: true, cwd: root } };
        }
        return { thread: { id: threadId, status: { type: "idle" }, ephemeral: true, canAcceptDirectInput: true } };
      },
    });
    try {
      const ok = await probeCodexAppServerThread({ threadId: THREAD_ID, discoverDaemon: mock.discoverDaemon });
      expect(ok).toMatchObject({ ok: true, ready: true, threadId: THREAD_ID, version: "0.179.0", status: "idle" });

      const badUuid = await probeCodexAppServerThread({ threadId: "bad", discoverDaemon: mock.discoverDaemon });
      expect(badUuid).toMatchObject({ ok: false, ready: false, code: "invalid_provider_session_id" });

      const ephId = "11111111-2222-3333-4444-555555555555";
      const eph = await probeCodexAppServerThread({ threadId: ephId, discoverDaemon: mock.discoverDaemon });
      expect(eph).toMatchObject({ ok: false, ready: false, code: "codex_thread_ephemeral" });
    } finally {
      await mock.close();
    }
  });

  test("delivers once to an idle ended thread via thread/queue/add + thread/resume and suppresses retries", async () => {
    const queue = [];
    const turns = [{ id: "turn-1", status: "completed", items: [] }];
    const mock = await startMockCodexServer({
      "thread/queue/list": () => ({ data: queue.slice(), nextCursor: null }),
      "thread/read": () => ({
        thread: { id: THREAD_ID, status: { type: "idle" }, ephemeral: false, canAcceptDirectInput: true, turns },
      }),
      "thread/queue/add": (params) => {
        const entry = {
          id: `sub-${queue.length + 1}`,
          input: params.input,
          clientUserMessageId: params.clientUserMessageId,
        };
        queue.push(entry);
        return { queuedSubmission: entry };
      },
      "thread/resume": () => {
        while (queue.length > 0) {
          const item = queue.shift();
          turns.push({
            id: `turn-${turns.length + 1}`,
            status: "completed",
            items: [{ type: "userMessage", id: `u-${turns.length}`, clientId: item.clientUserMessageId, content: item.input }],
          });
        }
        return { thread: { id: THREAD_ID, status: { type: "idle" } } };
      },
    });
    try {
      const first = await deliverToCodexAppServer({
        projectRoot: root,
        subscriber: "codex:ext00001",
        threadId: THREAD_ID,
        command: "[ufoo]<from:ufoo-agent>\nRun check MARKER_1",
        deliveryId: "codex:ext00001:seq:10",
        discoverDaemon: mock.discoverDaemon,
      });
      expect(first).toMatchObject({ queued: true, resumed: true, thread_id: THREAD_ID, submission_id: "sub-1" });
      expect(turns).toHaveLength(2);
      expect(mock.calls.filter((c) => c.method === "thread/queue/add")).toHaveLength(1);
      expect(mock.calls.filter((c) => c.method === "thread/resume")).toHaveLength(1);

      // Retry same deliveryId -> served directly from accepted native receipt, zero RPCs
      const beforeRpcCount = mock.calls.length;
      const retry = await deliverToCodexAppServer({
        projectRoot: root,
        subscriber: "codex:ext00001",
        threadId: THREAD_ID,
        command: "[ufoo]<from:ufoo-agent>\nRun check MARKER_1",
        deliveryId: "codex:ext00001:seq:10",
        discoverDaemon: mock.discoverDaemon,
      });
      expect(retry).toMatchObject({ queued: true, thread_id: THREAD_ID, submission_id: "sub-1" });
      expect(mock.calls.length).toBe(beforeRpcCount);
      expect(turns).toHaveLength(2);
    } finally {
      await mock.close();
    }
  });

  test("reconciles uncertain timeout outcome against Codex turns and never double-executes on retry", async () => {
    const subscriber = "codex:ext00002";
    const deliveryId = `${subscriber}:seq:22`;
    const expectedClientId = submissionId(`${subscriber}:${deliveryId}`);
    const turns = [{ id: "turn-1", status: "completed", items: [] }];
    let addAttempts = 0;

    const mock = await startMockCodexServer({
      "thread/queue/list": () => ({ data: [], nextCursor: null }),
      "thread/read": () => ({
        thread: { id: THREAD_ID, status: { type: "idle" }, ephemeral: false, canAcceptDirectInput: true, turns },
      }),
      "thread/queue/add": (params) => {
        addAttempts += 1;
        // Simulate server accepting and executing the turn, then dropping the socket before sending RPC response.
        turns.push({
          id: "turn-2",
          status: "completed",
          items: [{ type: "userMessage", id: "u-2", clientId: params.clientUserMessageId, content: params.input }],
        });
        return "__DROP_CONNECTION__";
      },
      "thread/resume": () => ({ thread: { id: THREAD_ID, status: { type: "idle" } } }),
    });

    try {
      await expect(deliverToCodexAppServer({
        projectRoot: root,
        subscriber,
        threadId: THREAD_ID,
        command: "[ufoo]<from:ufoo-agent>\nMARKER_CRASH_RECOVERY",
        deliveryId,
        discoverDaemon: mock.discoverDaemon,
      })).rejects.toMatchObject({ code: "native_outcome_unknown" });

      expect(readNativeReceipt(root, subscriber, deliveryId)?.state).toBe("unknown");
      expect(addAttempts).toBe(1);

      // Retry reconciles via thread/read, finds clientId already executed, promotes receipt to accepted, and does NOT call thread/queue/add again!
      const reconciled = await deliverToCodexAppServer({
        projectRoot: root,
        subscriber,
        threadId: THREAD_ID,
        command: "[ufoo]<from:ufoo-agent>\nMARKER_CRASH_RECOVERY",
        deliveryId,
        discoverDaemon: mock.discoverDaemon,
      });
      expect(reconciled).toMatchObject({
        queued: true,
        thread_id: THREAD_ID,
        client_message_id: expectedClientId,
        reconciled: "turn_present",
      });
      expect(addAttempts).toBe(1);
      expect(turns).toHaveLength(2);
      expect(readNativeReceipt(root, subscriber, deliveryId)?.state).toBe("accepted");
    } finally {
      await mock.close();
    }
  });

  test("reconciles uncertain receipt when message is queued-but-not-yet-resumed by calling only thread/resume", async () => {
    const subscriber = "codex:ext00003";
    const deliveryId = `${subscriber}:seq:31`;
    const queued = [];
    let addAttempts = 0;

    const mock = await startMockCodexServer({
      "thread/queue/list": () => ({ data: queued.slice(), nextCursor: null }),
      "thread/read": () => ({
        thread: { id: THREAD_ID, status: { type: "idle" }, ephemeral: false, canAcceptDirectInput: true, turns: [] },
      }),
      "thread/queue/add": (params) => {
        addAttempts += 1;
        queued.push({ id: "sub-queued-1", input: params.input, clientUserMessageId: params.clientUserMessageId });
        return "__DROP_CONNECTION__";
      },
      "thread/resume": () => ({ thread: { id: THREAD_ID, status: { type: "idle" } } }),
    });

    try {
      await expect(deliverToCodexAppServer({
        projectRoot: root,
        subscriber,
        threadId: THREAD_ID,
        command: "[ufoo]<from:ufoo-agent>\nMARKER_QUEUED_RESUME",
        deliveryId,
        discoverDaemon: mock.discoverDaemon,
      })).rejects.toMatchObject({ code: "native_outcome_unknown" });

      const reconciled = await deliverToCodexAppServer({
        projectRoot: root,
        subscriber,
        threadId: THREAD_ID,
        command: "[ufoo]<from:ufoo-agent>\nMARKER_QUEUED_RESUME",
        deliveryId,
        discoverDaemon: mock.discoverDaemon,
      });
      expect(reconciled).toMatchObject({
        queued: true,
        resumed: true,
        submission_id: "sub-queued-1",
        reconciled: "queue_present",
      });
      expect(addAttempts).toBe(1);
      expect(mock.calls.filter((c) => c.method === "thread/resume")).toHaveLength(1);
    } finally {
      await mock.close();
    }
  });

  test("retries once after uncertain receipt only when daemon proves submission is absent, and stays fail-closed when daemon is offline", async () => {
    const subscriber = "codex:ext00004";
    const deliveryId = `${subscriber}:seq:44`;
    let addAttempts = 0;
    let daemonOnline = true;

    const mock = await startMockCodexServer({
      "thread/queue/list": () => ({ data: [], nextCursor: null }),
      "thread/read": () => ({
        thread: { id: THREAD_ID, status: { type: "active" }, ephemeral: false, canAcceptDirectInput: true, turns: [] },
      }),
      "thread/queue/add": (params) => {
        addAttempts += 1;
        if (addAttempts === 1) return "__DROP_CONNECTION__"; // dropped BEFORE persistence
        return { queuedSubmission: { id: "sub-retry-ok", clientUserMessageId: params.clientUserMessageId } };
      },
      "thread/resume": () => ({ thread: { id: THREAD_ID, status: { type: "active" } } }),
    });

    const discoverDaemon = async () => {
      if (!daemonOnline) throw Object.assign(new Error("daemon down"), { code: "native_not_ready" });
      return mock.discoverDaemon();
    };

    try {
      await expect(deliverToCodexAppServer({
        projectRoot: root,
        subscriber,
        threadId: THREAD_ID,
        command: "[ufoo]<from:ufoo-agent>\nMARKER_ABSENT_RETRY",
        deliveryId,
        discoverDaemon,
      })).rejects.toMatchObject({ code: "native_outcome_unknown" });

      // While daemon is offline, reconciliation stays fail-closed
      daemonOnline = false;
      await expect(deliverToCodexAppServer({
        projectRoot: root,
        subscriber,
        threadId: THREAD_ID,
        command: "[ufoo]<from:ufoo-agent>\nMARKER_ABSENT_RETRY",
        deliveryId,
        discoverDaemon,
      })).rejects.toMatchObject({ code: "native_outcome_unknown" });
      expect(addAttempts).toBe(1);

      // Once daemon is back and proves absence, single retry succeeds without calling thread/resume on active thread
      daemonOnline = true;
      const delivered = await deliverToCodexAppServer({
        projectRoot: root,
        subscriber,
        threadId: THREAD_ID,
        command: "[ufoo]<from:ufoo-agent>\nMARKER_ABSENT_RETRY",
        deliveryId,
        discoverDaemon,
      });
      expect(delivered).toMatchObject({
        queued: true,
        alreadyActive: true,
        resumed: false,
        submission_id: "sub-retry-ok",
      });
      expect(addAttempts).toBe(2);
      expect(mock.calls.filter((c) => c.method === "thread/resume")).toHaveLength(0);
    } finally {
      await mock.close();
    }
  });
});
