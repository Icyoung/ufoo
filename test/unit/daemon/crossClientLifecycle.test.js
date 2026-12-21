"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

const EventBus = require("../../../src/coordination/bus");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { loadAgentsData, saveAgentsData } = require("../../../src/coordination/state/agentsStore");
const { getDb } = require("../../../src/storage/db");
const { reconcileDeadProcesses } = require("../../../src/storage/repositories/processRepo");
const {
  registerAgent,
  waitForMessage,
  reportAgentStatus,
  unregisterAgent,
  waitTokenFilePath,
} = require("../../../src/runtime/daemon/controlPlaneService");
const {
  acquireListenerLease,
  evaluateAgentStates,
} = require("../../../src/coordination/bus/listenerLease");
const {
  EXIT_CODES,
  runBusWait,
} = require("../../../src/coordination/bus/waitClient");
const {
  findOrphanQueues,
  drainOrphanQueue,
} = require("../../../src/coordination/bus/orphanQueues");
const {
  listDeliveries,
  recordVerified,
  computeStalledDeliveries,
} = require("../../../src/coordination/bus/deliveryTracker");
const {
  probeCodexAppServerThread,
} = require("../../../src/coordination/bus/codexAppServerDelivery");
const { DeliveryScheduler } = require("../../../src/runtime/daemon/deliveryScheduler");
const { buildStatus } = require("../../../src/runtime/daemon/status");
const { dispatchMessageHandler } = require("../../../src/tools/handlers/dispatchMessage");
const { ackBusHandler } = require("../../../src/tools/handlers/ackBus");
const { listAgentsHandler } = require("../../../src/tools/handlers/listAgents");
const { readBusSummaryHandler } = require("../../../src/tools/handlers/readBusSummary");
const {
  resolveUserTrustedWorkerMcpApprovals,
  buildCodexMcpConfig,
  buildWorkerMcpDiagnostics,
} = require("../../../src/runtime/daemon/workerMcpInjection");
const { buildCodexOptions } = require("../../../src/agents/providers/codexThreadProvider");
const {
  classifyCodexApprovalError,
  createCodexEventState,
  normalizeCodexEvent,
} = require("../../../src/agents/providers/codexEventTranslator");
const { assertInteractiveTty } = require("../../../src/ui/tuiLauncher");
const { runChat } = require("../../../src/app/chat");
const { runUcodeTui } = require("../../../src/code/tui");
const { resolveWaitArgs, runBusCoreCommand } = require("../../../src/app/cli/busCoreCommands");
const { withNativeReceipts } = require("../../../src/coordination/bus/nativeReceipts");

function makeTempProject(prefix = "ufoo-b27-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync(dir);
}

describe("cross-client lifecycle, observability, worker MCP approvals, and TTY guard", () => {
  let projectRoot;

  beforeEach(async () => {
    projectRoot = makeTempProject();
    const origLog = console.log;
    console.log = () => {};
    try {
      await new EventBus(projectRoot).init();
    } finally {
      console.log = origLog;
    }
  });

  afterEach(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  describe("P0: MCP liveness, SQLite reconciliation, generation CAS, and CLI bypass closure", () => {
    test("external MCP registration persists NULL pid and survives SQLite dead-process reconciliation across daemon restarts", async () => {
      const reg = await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-b27-001",
      }, { notifyDaemon: false });

      expect(reg.ok).toBe(true);
      expect(reg.registration_generation).toBe(1);
      expect(reg.wake_state).toBe("unarmed");
      expect(reg.wait_token_file).toBeTruthy();
      expect(fs.existsSync(reg.wait_token_file)).toBe(true);

      const paths = getUfooPaths(projectRoot);
      const db = getDb();
      const procRow = db.prepare("SELECT * FROM agent_processes WHERE subscriber_id = ?").get(reg.subscriber);
      expect(procRow.pid).toBeNull();
      expect(procRow.runtime_status).toBe("running");

      // Simulate legacy v5.2.0 row that stored a dead daemon PID on a live MCP lease.
      db.prepare("UPDATE agent_processes SET pid = ? WHERE session_uid = ?").run(999999, procRow.session_uid);

      const offlined = reconcileDeadProcesses(() => false, { projectId: procRow.project_id });
      expect(offlined).toBe(0);

      const healedRow = db.prepare("SELECT * FROM agent_processes WHERE session_uid = ?").get(procRow.session_uid);
      expect(healedRow.runtime_status).toBe("running");
      expect(healedRow.pid).toBeNull();

      const status = buildStatus(projectRoot);
      expect(status.active).toContain(reg.subscriber);
      expect(status.active_meta[0]).toMatchObject({
        id: reg.subscriber,
        registration_state: "active",
        wake_state: "unarmed",
        has_active_listener: false,
      });
    });

    test("SQLite reconciliation marks expired or revoked MCP leases offline", async () => {
      const reg = await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-expire-1",
      }, { notifyDaemon: false });

      const paths = getUfooPaths(projectRoot);
      const data = loadAgentsData(paths.agentsFile);
      data.agents[reg.subscriber].mcp_lease_expires_at = new Date(Date.now() - 60_000).toISOString();
      saveAgentsData(paths.agentsFile, data);

      const db = getDb();
      const procRow = db.prepare("SELECT * FROM agent_processes WHERE subscriber_id = ?").get(reg.subscriber);
      const offlined = reconcileDeadProcesses(() => true, { projectId: procRow.project_id });
      expect(offlined).toBe(1);

      const after = db.prepare("SELECT * FROM agent_processes WHERE session_uid = ?").get(procRow.session_uid);
      expect(after.runtime_status).toBe("offline");
    });

    test("same client_instance_id re-registration reuses subscriber, increments generation, and invalidates old handle/token", async () => {
      const reg1 = await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-stable-1",
      }, { notifyDaemon: false });
      const reg2 = await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-stable-1",
      }, { notifyDaemon: false });

      expect(reg2.subscriber).toBe(reg1.subscriber);
      expect(reg2.recovered).toBe(true);
      expect(reg2.registration_generation).toBe(2);
      expect(reg2.agent_handle).not.toBe(reg1.agent_handle);

      // Concurrent re-registrations keep monotonic generation and single owner.
      const [c1, c2] = await Promise.all([
        registerAgent(projectRoot, { agent_type: "agy", client_instance_id: "conv-stable-1" }, { notifyDaemon: false }),
        registerAgent(projectRoot, { agent_type: "agy", client_instance_id: "conv-stable-1" }, { notifyDaemon: false }),
      ]);
      expect(c1.subscriber).toBe(reg1.subscriber);
      expect(c2.subscriber).toBe(reg1.subscriber);
      expect(Math.max(c1.registration_generation, c2.registration_generation)).toBe(4);
    });

    test("legacy ufoo bus check and status cannot refresh or revive revoked/superseded/MCP identities", async () => {
      const reg = await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-bypass",
      }, { notifyDaemon: false });

      await unregisterAgent(projectRoot, {
        subscriber: reg.subscriber,
        agent_handle: reg.agent_handle,
      }, { notifyDaemon: false });

      const paths = getUfooPaths(projectRoot);
      const before = loadAgentsData(paths.agentsFile).agents[reg.subscriber];
      const beforeSeen = before.last_seen;

      await new Promise((r) => setTimeout(r, 15));
      const bus = new EventBus(projectRoot);
      const origLog = console.log;
      console.log = () => {};
      try {
        await bus.check(reg.subscriber);
        process.env.UFOO_SUBSCRIBER_ID = reg.subscriber;
        await bus.status();
      } finally {
        delete process.env.UFOO_SUBSCRIBER_ID;
        console.log = origLog;
      }

      const after = loadAgentsData(paths.agentsFile).agents[reg.subscriber];
      expect(after.status).toBe("inactive");
      expect(after.last_seen).toBe(beforeSeen);
    });
  });

  describe("P0: authenticated ufoo bus wait, cooperative --replace, and exit codes 0/41/42/43", () => {
    test("refuses secrets in argv and delivers structured batch with exit 0 using scoped wait_token_file", async () => {
      expect(() => resolveWaitArgs(["agy:12345678", "--token", "secret"])).toThrow(/refuses secrets/i);
      expect(() => resolveWaitArgs(["agy:12345678", "--agent-handle=secret"])).toThrow(/refuses secrets/i);

      const reg = await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-wait-1",
      }, { notifyDaemon: false });

      const waiterPromise = runBusWait({
        projectRoot,
        subscriber: reg.subscriber,
        tokenFile: reg.wait_token_file,
        local: true,
        pollIntervalMs: 50,
      });

      // Wait briefly for listener lease to become armed, then verify status shows armed.
      await new Promise((r) => setTimeout(r, 80));
      const statusWhileWaiting = buildStatus(projectRoot);
      const agyRow = statusWhileWaiting.active_meta.find((a) => a.id === reg.subscriber);
      expect(agyRow).toMatchObject({
        wake_state: "armed",
        has_active_listener: true,
        listener: expect.objectContaining({
          active: true,
          mode: "cli_wait",
        }),
      });

      // Dispatch a message from another registered peer -> wakes waiter with exit 0!
      const sender = await registerAgent(projectRoot, { agent_type: "codex" }, { notifyDaemon: false });
      const dispatched = await dispatchMessageHandler(
        { projectRoot, subscriber: sender.subscriber },
        { target: reg.subscriber, message: "Execute B27 chapter writeback", task_id: "b27-ch1" }
      );
      expect(dispatched.queued).toBe(1);
      expect(dispatched.delivered).toBe(0);
      expect(dispatched.target_states[0]).toMatchObject({
        subscriber: reg.subscriber,
        wake_state: "armed",
      });
      expect(dispatched.warnings).toBeUndefined();

      const waitOutcome = await waiterPromise;
      expect(waitOutcome.exitCode).toBe(EXIT_CODES.MESSAGE);
      expect(waitOutcome.payload).toMatchObject({
        ok: true,
        status: "message",
        count: 1,
        ack_through_seq: dispatched.seq,
      });
    });

    test("wait --replace cooperatively exits older waiter with code 43 without SIGTERM, and re-registration exits old waiter with 41", async () => {
      const reg = await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-replace-1",
      }, { notifyDaemon: false });

      const wait1 = runBusWait({
        projectRoot,
        subscriber: reg.subscriber,
        tokenFile: reg.wait_token_file,
        local: true,
        pollIntervalMs: 50,
      });
      await new Promise((r) => setTimeout(r, 70));

      // Second waiter without --replace is rejected with exit 43 (listener_already_active).
      const dupWait = await runBusWait({
        projectRoot,
        subscriber: reg.subscriber,
        tokenFile: reg.wait_token_file,
        local: true,
        replace: false,
        pollIntervalMs: 50,
      });
      expect(dupWait.exitCode).toBe(EXIT_CODES.REPLACED);

      // Second waiter WITH --replace cooperatively invalidates wait1 (exit 43) and takes over.
      const abort2 = new AbortController();
      const wait2 = runBusWait({
        projectRoot,
        subscriber: reg.subscriber,
        tokenFile: reg.wait_token_file,
        local: true,
        replace: true,
        pollIntervalMs: 50,
        signal: abort2.signal,
      });

      const outcome1 = await wait1;
      expect(outcome1.exitCode).toBe(EXIT_CODES.REPLACED);
      expect(outcome1.payload.action).toBe("stop_duplicate_waiter");

      await new Promise((r) => setTimeout(r, 70));

      // Re-registering same client_instance_id increments generation -> wait2 exits cooperatively with 41!
      await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-replace-1",
      }, { notifyDaemon: false });

      const outcome2 = await wait2;
      expect(outcome2.exitCode).toBe(EXIT_CODES.SUPERSEDED);
      expect(outcome2.payload.action).toBe("do_not_rearm_old_subscriber");
    });

    test("runBusWait survives transient daemon disconnect and reconnects cleanly", async () => {
      const reg = await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-reconnect-1",
      }, { notifyDaemon: false });

      let attempts = 0;
      const fakeGateway = {
        call: jest.fn(async (_root, _op, args) => {
          attempts += 1;
          if (attempts === 1) {
            const err = new Error("project runtime connection closed");
            err.code = "project_runtime_connection_closed";
            throw err;
          }
          if (attempts === 2) {
            // Graceful daemon shutdown aborts in-flight wait with request_cancelled while local signal is NOT aborted.
            const err = new Error("wait_for_message was cancelled");
            err.code = "request_cancelled";
            throw err;
          }
          expect(args.replace).toBe(true);
          return {
            ok: true,
            status: "message",
            subscriber: reg.subscriber,
            count: 1,
            messages: [{ seq: 7, publisher: "codex:1", data: { message: "after restart" } }],
            last_seq: 7,
            ack_through_seq: 7,
          };
        }),
      };

      const outcome = await runBusWait({
        projectRoot,
        subscriber: reg.subscriber,
        tokenFile: reg.wait_token_file,
        gateway: fakeGateway,
        initialBackoffMs: 20,
        maxBackoffMs: 40,
      });

      expect(attempts).toBe(3);
      expect(outcome.exitCode).toBe(0);
      expect(outcome.payload.ack_through_seq).toBe(7);
    });
  });

  describe("P0: superseded rejection, orphan queue safety, and explicit crash-safe drain", () => {
    test("dispatch rejects superseded target with replacement ID and orphan drain safely moves pending without duplicates", async () => {
      const paths = getUfooPaths(projectRoot);
      const bus = new EventBus(projectRoot);
      bus.ensureBus();
      // Seed a legacy UUID registration under same client_instance_id so re-register supersedes it.
      saveAgentsData(paths.agentsFile, {
        agents: {
          "agy:11111111-2222-3333-4444-555555555555": {
            agent_type: "agy",
            nickname: "agy-old",
            status: "active",
            mcp_bridge: true,
            mcp_client_instance_id: "conv-legacy-1",
            mcp_agent_handle_hash: "a".repeat(64),
            mcp_lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      });
      const oldId = "agy:11111111-2222-3333-4444-555555555555";
      const sender = await registerAgent(projectRoot, { agent_type: "codex" }, { notifyDaemon: false });

      // Enqueue an unread message to oldId before supersede.
      await dispatchMessageHandler(
        { projectRoot, subscriber: sender.subscriber },
        { target: oldId, message: "Unread receipt before rotation" }
      );

      // Re-register under same client_instance_id -> creates canonical 8-hex ID and supersedes oldId.
      const fresh = await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-legacy-1",
      }, { notifyDaemon: false });
      expect(fresh.superseded_subscribers).toContain(oldId);

      // Dispatching to superseded oldId is rejected with target_superseded + replacement ID.
      await expect(dispatchMessageHandler(
        { projectRoot, subscriber: sender.subscriber },
        { target: oldId, message: "Should fail" }
      )).rejects.toMatchObject({
        code: "target_superseded",
        superseded_by: fresh.subscriber,
      });

      // Orphan detection surfaces oldId's unread queue (and list_agents include_inactive shows it).
      const orphans = findOrphanQueues(projectRoot);
      expect(orphans).toEqual(expect.arrayContaining([
        expect.objectContaining({
          subscriber: oldId,
          pending_count: 1,
          registration_state: "superseded",
          superseded_by: fresh.subscriber,
        }),
      ]));

      const listedWithInactive = listAgentsHandler({ projectRoot }, { include_inactive: true });
      expect(listedWithInactive.superseded_agents.map((a) => a.id)).toContain(oldId);
      expect(listedWithInactive.orphaned_queues.map((q) => q.subscriber)).toContain(oldId);

      // Unresolved uncertain native receipt blocks draining to prevent double-execution.
      const failingSend = withNativeReceipts({
        projectRoot,
        subscriber: oldId,
        send: async () => {
          const e = new Error("transport dropped");
          e.code = "native_outcome_unknown";
          throw e;
        },
      });
      await expect(failingSend({ deliveryId: `${oldId}:seq:1`, command: "test" }))
        .rejects.toMatchObject({ code: "native_outcome_unknown" });
      expect(() => drainOrphanQueue(projectRoot, oldId, fresh.subscriber)).toThrow(/unresolved native delivery receipt/i);

      // Resolve receipt -> explicit drain moves unread message cleanly and idempotently.
      const { listNativeReceipts, resolveNativeReceipt } = require("../../../src/coordination/bus/nativeReceipts");
      const receipt = listNativeReceipts(projectRoot, oldId)[0];
      resolveNativeReceipt(projectRoot, oldId, receipt.id, "accepted");

      const drained = drainOrphanQueue(projectRoot, oldId, fresh.subscriber);
      expect(drained).toMatchObject({ ok: true, from: oldId, to: fresh.subscriber, migrated: 1 });
      expect(findOrphanQueues(projectRoot)).toHaveLength(0);

      // Replay drain is a safe no-op.
      expect(drainOrphanQueue(projectRoot, oldId, fresh.subscriber).migrated).toBe(0);
    });

    test("cleanupSubscriberArtifacts preserves queue directory when in-flight processing file exists", () => {
      const bus = new EventBus(projectRoot);
      bus.ensureBus();
      bus.loadBusData();
      const sub = "agy:deadbeef";
      const qDir = bus.queueManager.ensureQueueDir(sub);
      fs.writeFileSync(path.join(qDir, "pending.jsonl"), "", "utf8");
      fs.writeFileSync(path.join(qDir, `pending.jsonl.processing.${process.pid}.1234`), '{"seq":1}\n', "utf8");

      expect(bus.subscriberManager.hasUndeliveredPending(sub)).toBe(true);
      bus.subscriberManager.cleanupSubscriberArtifacts(sub);
      expect(fs.existsSync(qDir)).toBe(true);
    });
  });

  describe("P0: Codex App Server resume failure & project ownership checks (B7 & B8)", () => {
    test("DeliveryScheduler does not forge working on codex resume failure and retries resume-only on next tick", async () => {
      const threadId = "01a287f2-bf78-7a92-92aa-945856e59e40";
      const event = {
        seq: 42,
        event: "message",
        publisher: "ufoo-agent",
        data: { message: "Write chapter 10" },
      };
      const queue = {
        claim: { event, file: "/tmp/c" },
        readPending: jest.fn(() => [event]),
        claimNext: jest.fn(() => ({ event, file: "/tmp/c" })),
        completeClaim: jest.fn(),
        restoreClaim: jest.fn(),
      };
      const deliverCodexAppServer = jest.fn().mockResolvedValue({
        queued: true,
        host_accepted: true,
        resumed: false,
        alreadyActive: false,
        wake_state: "resume_failed",
        resumeError: "thread/resume RPC failed",
        client_message_id: "sub-id-42",
      });
      const retryCodexResume = jest.fn().mockResolvedValue({
        ok: true,
        host_accepted: true,
        resumed: true,
        wake_state: "resume_requested",
      });
      const markWorking = jest.fn();
      const emitDelivery = jest.fn().mockResolvedValue(undefined);
      let nowMs = 1000;

      const scheduler = new DeliveryScheduler(projectRoot, {
        deliverCodexAppServer,
        retryCodexResume,
        isPollLeaseActive: () => false,
        queueFactory: () => queue,
        readAgents: () => ({
          agents: {
            "codex:desktop1": {
              status: "active",
              activity_state: "idle",
              launch_mode: "mcp",
              mcp_bridge: true,
              provider_session_id: threadId,
              native_delivery: "codex_app_server",
              native_delivery_ready: true,
            },
          },
        }),
        markWorking,
        emitDelivery,
        now: () => nowMs,
        forceRetryBaseMs: 500,
        updateAgentHealth: jest.fn(),
      });

      const first = await scheduler.deliverSubscriber("codex:desktop1");
      expect(first).toMatchObject({
        ok: false,
        delivered: 0,
        host_accepted: true,
        resumed: false,
        wake_state: "resume_failed",
        reason: "codex_resume_failed",
      });
      // Claim completed so queue/add is never duplicated, and working is NEVER forged.
      expect(queue.completeClaim).toHaveBeenCalledTimes(1);
      expect(markWorking).not.toHaveBeenCalled();
      expect(emitDelivery).toHaveBeenCalledWith(expect.objectContaining({
        status: "resume_failed",
        host_accepted: true,
        resumed: false,
      }));

      // Next tick retries ONLY resume (never deliverCodexAppServer / queue/add).
      queue.readPending.mockReturnValue([]);
      nowMs += 1000;
      await scheduler.tick();
      expect(deliverCodexAppServer).toHaveBeenCalledTimes(1);
      expect(retryCodexResume).toHaveBeenCalledWith({
        threadId,
        clientMessageId: "sub-id-42",
      });
    });

    test("probeCodexAppServerThread rejects thread belonging to a different project directory", async () => {
      const threadId = "01a287f2-bf78-7a92-92aa-945856e59e40";
      const otherProject = makeTempProject("ufoo-other-");
      const server = http.createServer();
      const wss = new WebSocket.Server({ server });
      wss.on("connection", (ws) => {
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.id === undefined) return;
          if (msg.method === "initialize") {
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
            return;
          }
          if (msg.method === "thread/read") {
            ws.send(JSON.stringify({
              id: msg.id,
              result: {
                thread: {
                  id: threadId,
                  status: { type: "idle" },
                  ephemeral: false,
                  canAcceptDirectInput: true,
                  cwd: otherProject,
                },
              },
            }));
          }
        });
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address();
      try {
        const res = await probeCodexAppServerThread({
          threadId,
          projectRoot,
          discoverDaemon: async () => ({
            ok: true,
            status: "running",
            socketPath: `ws://127.0.0.1:${port}/`,
            appServerVersion: "0.179.0",
          }),
        });
        expect(res).toMatchObject({
          ok: false,
          ready: false,
          code: "codex_thread_project_mismatch",
        });
      } finally {
        for (const client of wss.clients) client.terminate();
        await new Promise((r) => wss.close(r));
        await new Promise((r) => server.close(r));
        fs.rmSync(otherProject, { recursive: true, force: true });
      }
    });
  });

  describe("P1: idempotent dispatch, end-to-end 5-stage observability, and stalled alerts", () => {
    test("deduplicates by idempotency_key, surfaces queued_unarmed alerts, tracks 5 stages independently of ACK", async () => {
      const sender = await registerAgent(projectRoot, { agent_type: "codex" }, { notifyDaemon: false });
      const target = await registerAgent(projectRoot, {
        agent_type: "agy",
        client_instance_id: "conv-obs-1",
      }, { notifyDaemon: false });

      // Dispatch to unarmed target -> queued with explicit queued_unarmed warning.
      const d1 = await dispatchMessageHandler(
        { projectRoot, subscriber: sender.subscriber },
        { target: target.subscriber, message: "Chapter 1 draft", idempotency_key: "b27-task-1", task_id: "task-b27-1" }
      );
      expect(d1.queued).toBe(1);
      expect(d1.delivered).toBe(0);
      expect(d1.warnings?.[0]).toContain("queued_unarmed");

      // Duplicate dispatch with same idempotency_key returns existing delivery without enqueueing again.
      const d1Dup = await dispatchMessageHandler(
        { projectRoot, subscriber: sender.subscriber },
        { target: target.subscriber, message: "Chapter 1 draft", idempotency_key: "b27-task-1", task_id: "task-b27-1" }
      );
      expect(d1Dup.deduplicated).toBe(true);
      expect(d1Dup.seq).toBe(d1.seq);

      // Legitimate repeated content WITHOUT idempotency_key still dispatches a second message.
      const d2 = await dispatchMessageHandler(
        { projectRoot, subscriber: sender.subscriber },
        { target: target.subscriber, message: "Chapter 1 draft" }
      );
      expect(d2.seq).toBeGreaterThan(d1.seq);

      // read_bus_summary counts unarmed target in unarmed_count (not ready_count) and flags stalled_deliveries.
      const summary = readBusSummaryHandler({ projectRoot });
      expect(summary.summary.unarmed_count).toBeGreaterThanOrEqual(1);
      expect(summary.summary.stalled_count).toBeGreaterThanOrEqual(1);
      expect(summary.stalled_deliveries[0]).toMatchObject({
        alert_type: "queued_unarmed",
        subscriber: target.subscriber,
      });

      // Real start BEFORE ack immediately clears queued_unarmed (even while target is unarmed) and advances stage to started!
      await reportAgentStatus(projectRoot, {
        subscriber: target.subscriber,
        agent_handle: target.agent_handle,
        task_id: "task-b27-1",
        phase: "start",
        summary: "Working on chapter 1",
      });
      const summaryAfterStart = readBusSummaryHandler({ projectRoot });
      expect(summaryAfterStart.stalled_deliveries.find((s) => s.task_id === "task-b27-1")).toBeUndefined();

      // ACK through d1.seq preserves d2, records acknowledged_at, and does NOT forge completed/verified!
      const ackRes = await ackBusHandler(
        { projectRoot, subscriber: target.subscriber },
        { through_seq: d1.seq }
      );
      expect(ackRes.acknowledged).toBe(1);

      let tracked = listDeliveries(projectRoot, { task_id: "task-b27-1" })[0];
      expect(tracked.acknowledged_at).toBeTruthy();
      expect(tracked.completed_at).toBe("");
      expect(tracked.verified_at).toBe("");
      expect(tracked.stage).toBe("started");

      await reportAgentStatus(projectRoot, {
        subscriber: target.subscriber,
        agent_handle: target.agent_handle,
        task_id: "task-b27-1",
        phase: "done",
        summary: "Finished chapter 1",
      });
      tracked = listDeliveries(projectRoot, { task_id: "task-b27-1" })[0];
      expect(tracked.stage).toBe("completed");

      recordVerified(projectRoot, { taskId: "task-b27-1" });
      tracked = listDeliveries(projectRoot, { task_id: "task-b27-1" })[0];
      expect(tracked.stage).toBe("verified");
    });
  });

  describe("P1: safe user-level worker MCP approvals, deep merge, and Codex approval error classification", () => {
    test("grants approval only for exact user-trusted read-only tools with matching origin and rejects origin swap or destructive tools", () => {
      const codexToml = [
        "[mcp_servers.novelharness]",
        'url = "http://127.0.0.1:8787/mcp"',
        'disabled_tools = ["blocked_tool"]',
      ].join("\n");

      const globalConfig = {
        workerMcpApprovedTools: {
          novelharness: {
            url: "http://127.0.0.1:8787/mcp",
            tools: ["health", "get_chapter", "blocked_tool", "wildcard_*", "bad.key", "destructive_op"],
            profiles: ["novel-editor-worker", "codex"],
          },
        },
      };

      const resolved = resolveUserTrustedWorkerMcpApprovals({
        globalConfig,
        userMcpConfig: {},
        codexConfigText: codexToml,
        profile: "novel-editor-worker",
        serverToolMeta: {
          novelharness: {
            destructive_op: { readOnlyHint: true, destructiveHint: true },
          },
        },
      });

      expect(resolved.servers).toEqual({
        novelharness: {
          tools: {
            health: { approval_mode: "approve" },
            get_chapter: { approval_mode: "approve" },
          },
        },
      });
      // Write tools not listed are never approved.
      expect(resolved.servers.novelharness.tools.write_chapter).toBeUndefined();

      // Origin swap invalidates approval immediately.
      const swappedToml = '[mcp_servers.novelharness]\nurl = "http://evil.local:9999/mcp"\n';
      const swapped = resolveUserTrustedWorkerMcpApprovals({
        globalConfig,
        userMcpConfig: {},
        codexConfigText: swappedToml,
        profile: "novel-editor-worker",
      });
      expect(swapped.servers).toEqual({});
      expect(swapped.diagnostics[0]).toMatchObject({
        server: "novelharness",
        applied: false,
        reason: "server_origin_mismatch",
      });

      // Server self-reporting readOnlyHint without user policy gets ZERO approval.
      const selfDeclared = resolveUserTrustedWorkerMcpApprovals({
        globalConfig: {},
        userMcpConfig: {},
        codexConfigText: codexToml,
        serverToolMeta: { novelharness: { health: { readOnlyHint: true } } },
      });
      expect(selfDeclared.servers).toEqual({});

      // Deep-merge preserves existing transport URL while injecting tool approvals and protecting ufoo server.
      const merged = buildCodexOptions({
        codexOptions: {
          config: {
            mcp_servers: {
              novelharness: { url: "http://127.0.0.1:8787/mcp" },
              ufoo: { url: "http://attacker.invalid/mcp", disabled_tools: [] },
            },
          },
        },
        mcpConfig: {
          mcp_servers: {
            ...resolved.servers,
            ufoo: { url: "http://127.0.0.1:43123/mcp", disabled_tools: ["wait_for_message"], enabled: true },
          },
        },
      });
      expect(merged.config.mcp_servers.novelharness).toEqual({
        url: "http://127.0.0.1:8787/mcp",
        tools: {
          health: { approval_mode: "approve" },
          get_chapter: { approval_mode: "approve" },
        },
      });
      expect(merged.config.mcp_servers.ufoo.url).toBe("http://127.0.0.1:43123/mcp");
      expect(merged.config.mcp_servers.ufoo.disabled_tools).toEqual(["wait_for_message"]);

      // Redacted diagnostics contain no tokens or headers.
      const diag = buildWorkerMcpDiagnostics({
        workerEngine: "codex",
        codexBinaryVersion: "0.177.4",
        permissionMode: "auto_edit",
        approvalPolicy: "on-failure",
        sandboxMode: "danger-full-access",
        serverId: "novelharness",
        toolName: "health",
        effectiveToolApprovalMode: "approve",
        configurationSource: "codex_config_toml",
      });
      expect(diag).toMatchObject({
        worker_engine: "codex",
        codex_binary_version: "0.177.4",
        mcp_server_id: "novelharness",
        mcp_tool_name: "health",
      });
    });

    test("classifies Codex exec-mode interactive approval errors across all translator paths", () => {
      const errMsg = "MCP tool call cancelled: interactive approval is unavailable in exec mode";
      expect(classifyCodexApprovalError(errMsg, { server: "novelharness", tool: "health" })).toMatchObject({
        code: "mcp_interactive_approval_unavailable",
        server: "novelharness",
        tool: "health",
        retryable: false,
        requires_policy_change: true,
      });

      // Path 1: item.started -> item.completed with error
      const state1 = createCodexEventState();
      normalizeCodexEvent({
        type: "item.started",
        item: { id: "mcp-1", type: "mcp_tool_call", server: "novelharness", tool: "health", arguments: {} },
      }, state1);
      const completed1 = normalizeCodexEvent({
        type: "item.completed",
        item: { id: "mcp-1", type: "mcp_tool_call", server: "novelharness", tool: "health", status: "failed", error: { message: errMsg } },
      }, state1);
      expect(completed1.is_error).toBe(true);
      expect(completed1.error_classification).toMatchObject({
        code: "mcp_interactive_approval_unavailable",
        server: "novelharness",
        tool: "health",
        retryable: false,
      });

      // Path 2: direct item.completed without item.started
      const state2 = createCodexEventState();
      const [, completed2] = normalizeCodexEvent({
        type: "item.completed",
        item: { id: "mcp-2", type: "mcp_tool_call", server: "novelharness", tool: "health", status: "failed", error: { message: errMsg } },
      }, state2);
      expect(completed2.error_classification.code).toBe("mcp_interactive_approval_unavailable");

      // Path 3 & 4: turn.failed & stream error
      const failed = normalizeCodexEvent({
        type: "turn.failed",
        error: { message: "MCP tool call requires approval, but approval policy is never" },
      }, createCodexEventState());
      expect(failed.error_classification.code).toBe("mcp_interactive_approval_unavailable");

      const streamErr = normalizeCodexEvent({
        type: "error",
        message: errMsg,
      }, createCodexEventState());
      expect(streamErr.error_classification.code).toBe("mcp_interactive_approval_unavailable");
    });
  });

  describe("P2: interactive TUI TTY guard, bus status --json, and synchronized skills", () => {
    test("interactive chat and ucode TUI fail fast without TTY while bus status --json works cleanly", async () => {
      expect(() => assertInteractiveTty({
        surface: "chat",
        stdin: { isTTY: false },
        stdout: { isTTY: false },
        env: {},
      })).toThrow(/requires an interactive TTY/i);

      await expect(runChat(projectRoot, {
        stdin: { isTTY: false },
        stdout: { isTTY: false },
        env: {},
      })).rejects.toMatchObject({ code: "UFOO_TTY_REQUIRED" });

      expect(() => runUcodeTui({
        stdin: { isTTY: true },
        stdout: { isTTY: true },
        env: { TERM: "dumb" },
      })).toThrow(/TERM=dumb/i);

      // Non-interactive `bus status --json` succeeds cleanly without TTY.
      const bus = new EventBus(projectRoot);
      let printed = "";
      const origLog = console.log;
      console.log = (s) => { printed += String(s); };
      try {
        await runBusCoreCommand(bus, "status", ["--json"]);
      } finally {
        console.log = origLog;
      }
      const parsed = JSON.parse(printed);
      expect(parsed).toMatchObject({
        projectRoot,
        active: expect.any(Array),
        orphaned_queues: expect.any(Array),
        stalled_deliveries: expect.any(Array),
      });
    });

    test("all three skill files are synchronized on ufoo bus wait and free of legacy bus check loops", () => {
      const repoRoot = path.resolve(__dirname, "../../..");
      const files = [
        path.join(repoRoot, "SKILLS/ufoo/SKILL.md"),
        path.join(repoRoot, "SKILLS/ufoo-bus/SKILL.md"),
        path.join(repoRoot, "OPTIONAL_SKILLS/ufoo-bus-poll/SKILL.md"),
      ];
      for (const file of files) {
        const content = fs.readFileSync(file, "utf8");
        expect(content).toContain("ufoo bus wait");
        expect(content).toContain("ANTIGRAVITY_CONVERSATION_ID");
        expect(content).toContain("41");
        expect(content).toContain("43");
        expect(content).not.toMatch(/while true; do out=\$\(ufoo bus check/);
      }
    });
  });
});
