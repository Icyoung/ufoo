"use strict";

const { composeCapabilities } = require("./composeCapabilities");
const { withoutTaskNotes } = require("./context/taskNotes");
const { runAgentLoop } = require("./core/agentLoop");
const { assertTransport } = require("../providers/transports/transportContract");
const { randomUUID, createHash } = require("crypto");
const { createCommandStore } = require("./context/commandStore");
const { stableStringify } = require("./core/stableJson");
const { createRuntimeHooks, formatWakeEvent } = require("./tasks/hooks");
const { createToolRegistry } = require("./tools/registry");

const noTools = createToolRegistry();
const terminal = new Set(["completed", "failed", "cancelled", "interrupted", "waiting_user"]);
const EPHEMERAL_EVENTS = new Set(["model.phase", "message.delta", "thinking.delta"]);
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; } };

function terminalResult(result) {
  if (!Array.isArray(result?.messages) || !Number.isInteger(result.historyOffset)) return result;
  // Persist this invocation once, rather than repeating all preceding turns.
  // Paused invocations retain their full input separately for tool resume.
  return { ...result, messages: result.messages.filter(message => message.role !== "system").slice(result.historyOffset), historyOffset: 0 };
}

/** A host injects persistence and preparation; core owns accepted invocation lifecycle. */
function createAgentRuntime({ profile, transport, capabilities, host = {}, defaults = {} } = {}) {
  assertTransport(transport);
  const composition = composeCapabilities({ profile, capabilities, host, providerFeatures: transport.features || [] });
  let running = false;
  let closed = false;
  let pumpPromise = null;
  let controller = null;
  let activeTask = "";
  let activeTaskMeta = null;
  let activeInputs = null;
  let activeRun = null;
  let runController = null;
  let closePromise = null;
  let hooks = host.runtimeHooks || null;
  const ownsHooks = !hooks && Boolean(host.hookSources && host.sessionStore);
  const ownerId = randomUUID();
  const waiters = new Map();
  const storage = host.sessionStore;
  const store = storage && Object.freeze({ ...storage,
    transaction(mutator) {
      return storage.transaction((state) => {
        const additions = mutator(state) || [];
        const events = [];
        for (const event of additions) {
          events.push(event);
          for (const update of composition.reduceState(state.capabilityState, event)) {
            events.push({ type: "capability.state_committed", ...update });
            state.capabilityState[update.capabilityId] = { version: update.version, value: update.value };
          }
        }
        return events;
      });
    },
    append(event) { return this.transaction(() => [event]); },
  });
  const commandStore = store && createCommandStore(store);
  const requireStore = () => { if (!store) throw new Error("durable runtime requires host.sessionStore"); };
  const notify = (snapshot) => {
    if (!store || !waiters.size) return;
    const state = snapshot || store.read();
    for (const [id, listeners] of waiters) {
      const task = state.tasks[id];
      if (task && terminal.has(task.status)) { listeners.forEach((resolve) => resolve(withoutTaskNotes(task))); waiters.delete(id); }
    }
  };
  let interruptedTasks = [];
  if (store) store.transaction((state) => {
    if (state.profile && state.profile !== (profile && profile.id || "custom")) throw new Error("session profile is pinned; use a new session or explicit checkpoint migration");
    if (state.owner && pidAlive(state.owner.pid)) throw Object.assign(new Error("runtime session already owned"), { code: "runtime_busy" });
    const selectedCapabilities = composition.capabilities.map((capability) => capability.id);
    interruptedTasks = Object.values(state.tasks).filter((task) => task.status === "running");
    const interruptedAtMs = Date.now();
    const interruptedAtIso = new Date(interruptedAtMs).toISOString();
    return [...interruptedTasks.map((task) => {
      const startedMs = task.startedAt ? Date.parse(task.startedAt) : NaN;
      return {
        type: "task.interrupted",
        taskRunId: task.taskRunId,
        error: "owner stopped; inspect effects before resubmitting",
        ...(Number.isFinite(startedMs) ? { durationMs: Math.max(0, interruptedAtMs - startedMs) } : {}),
        endedAt: interruptedAtIso,
      };
    }), { type: "runtime.opened", owner: { id: ownerId, pid: process.pid, profile: profile && profile.id || "custom", capabilities: selectedCapabilities } }];
  });
  if (interruptedTasks.length && typeof host.onTasksInterrupted === "function") {
    try { host.onTasksInterrupted(interruptedTasks); } catch {}
  }
  const record = async (event) => {
    if (EPHEMERAL_EVENTS.has(event.type)) {
      const meta = activeTaskMeta && (!event.taskRunId || activeTaskMeta.taskRunId === event.taskRunId)
        ? activeTaskMeta
        : (() => {
          const before = store.read();
          const task = before.tasks[event.taskRunId];
          return {
            sessionId: before.sessionId,
            requestId: task?.request.requestId || "",
            taskId: task?.request.taskId || event.taskRunId || "",
            attemptId: task?.attemptId || "",
            traceId: task?.request.traceId || task?.request.taskId || event.taskRunId || "",
            parentTaskRunId: task?.request.parentTaskRunId || "",
            parentSessionId: task?.request.parentSessionId || "",
          };
        })();
      const transient = {
        version: 1,
        ephemeral: true,
        sequence: 0,
        time: new Date().toISOString(),
        projectId: host.projectId || "",
        agentId: host.agentId || "",
        ...meta,
        ...event,
      };
      if (host.eventSink) {
        try { await host.eventSink(transient); }
        catch (error) { if (host.onObserverError) host.onObserverError(error); }
      }
      return null;
    }
    let sequence;
    const snapshot = store.transaction((state) => {
      const task = state.tasks[event.taskRunId];
      sequence = state.sequence + 1;
      return [{ version: 1, projectId: host.projectId || "", agentId: host.agentId || "", sessionId: state.sessionId,
        requestId: task?.request.requestId || "", taskId: task?.request.taskId || event.taskRunId || "", attemptId: task?.attemptId || "",
        traceId: task?.request.traceId || task?.request.taskId || event.taskRunId || "",
        parentTaskRunId: task?.request.parentTaskRunId || "", parentSessionId: task?.request.parentSessionId || "", ...event }];
    });
    const committed = withoutTaskNotes(store.events({ after: sequence - 1 }).find((entry) => entry.sequence === sequence));
    notify(snapshot);
    if (host.eventSink) {
      try { await host.eventSink(committed); }
      catch (error) { if (host.onObserverError) host.onObserverError(error); }
    }
    const proposals = await composition.handleEvent(committed);
    for (let index = 0; index < proposals.length; index += 1) {
      const command = proposals[index];
      if (!host.commandExecutor) throw new Error("host.commandExecutor is required for capability commands");
      if ((command.permissions || []).some((permission) => !(host.grantedPermissions || []).includes(permission))) throw new Error("capability command exceeds host permissions");
      const commandId = `event-${createHash("sha256").update(`${sequence}:${command.capabilityId}:${index}`).digest("hex").slice(0, 32)}`;
      await commandStore.execute({ commandId, kind: command.name, args: command.args }, () => host.commandExecutor(command));
    }
    return snapshot;
  };
  async function pump() {
    while (!closed) {
      const snapshot = store.read();
      const waitingUser = Object.values(snapshot.tasks).some(item => item.status === "waiting_user");
      const task = Object.values(snapshot.tasks).filter((item) => item.status === "queued" && (!item.request.runtimeEvent || !waitingUser))
        .sort((a, b) => Number(Boolean(a.request.runtimeEvent)) - Number(Boolean(b.request.runtimeEvent)) || a.sequence - b.sequence)[0];
      if (!task) return;
      activeTask = task.taskRunId;
      controller = new AbortController();
      const attemptId = `attempt_${randomUUID()}`;
      activeTaskMeta = {
        sessionId: snapshot.sessionId,
        taskRunId: task.taskRunId,
        requestId: task.request.requestId || "",
        taskId: task.request.taskId || task.taskRunId,
        attemptId,
        traceId: task.request.traceId || task.request.taskId || task.taskRunId,
        parentTaskRunId: task.request.parentTaskRunId || "",
        parentSessionId: task.request.parentSessionId || "",
      };
      let attemptStartedAt = Date.now();
      try {
        const execute = async (signal) => {
          // Bind steering to one invocation. A pause keeps undelivered inputs
          // on this task until the actual interaction has been answered.
          if (host.canSteerRequest?.(task.request)) {
            activeInputs = (task.inputs || []).filter(input => !input.applied);
          }
          attemptStartedAt = Date.now();
          await record({ type: "task.started", taskRunId: activeTask, attemptId });
          const prepared = task.answer !== undefined && task.result && host.resumeRequest
            ? await host.resumeRequest(task, task.answer)
            : host.prepareRequest ? await host.prepareRequest(task.request, task) : { prompt: task.request.text };
          const stepInput = activeInputs && {
            hasPending: () => activeInputs.length > 0,
            take: () => activeInputs.splice(0).map(input => ({
              id: input.requestId, content: host.prepareStepInput ? host.prepareStepInput(input) : input.text,
              ...(input.userFilePaths?.length ? { userFilePaths: input.userFilePaths } : {}),
            })),
          };
          try {
            return await runtime.run({ ...prepared, stepInput, requestId: task.request.requestId,
              requestKind: task.request.requestKind || prepared.requestKind,
              taskId: task.request.taskId || task.taskRunId, taskRunId: task.taskRunId, attemptId,
              traceId: task.request.traceId || task.request.taskId || task.taskRunId,
              parentTaskRunId: task.request.parentTaskRunId || "", parentSessionId: task.request.parentSessionId || "",
              signal, onEvent: record });
          } finally { activeInputs = null; }
        };
        const result = host.taskScheduler
          ? await host.taskScheduler.schedule({ id: task.taskRunId, resourceKey: task.request.resourceKey || "", signal: controller.signal }, execute)
          : await execute(controller.signal);
        if (controller.signal.aborted) throw Object.assign(new Error("agent cancelled"), { code: "cancelled" });
        if (result.error || result.stopReason) throw Object.assign(new Error(result.error || `agent stopped: ${result.stopReason}`), { code: result.stopReason || "runtime_error", result });
        const terminal = result.waitingUserInteraction ? result : terminalResult(result);
        const slicedTurnMessages = Array.isArray(result.messages) && Number.isInteger(result.historyOffset)
          ? result.messages.filter((message) => message.role !== "system").slice(result.historyOffset)
          : (terminal.messages || []);
        if (typeof host.onTurnSettled === "function") {
          try {
            const settledEvent = await host.onTurnSettled({
              task,
              outcome: result.waitingUserInteraction ? "paused" : "completed",
              result,
              messages: slicedTurnMessages,
              historyOffset: Number.isInteger(result.historyOffset) ? result.historyOffset : 0,
            });
            if (settledEvent && settledEvent.type) await record(settledEvent);
          } catch {}
        }
        const settledAtMs = Date.now();
        await record({ type: result.waitingUserInteraction ? "task.paused" : "task.completed", taskRunId: activeTask,
          durationMs: Math.max(0, settledAtMs - attemptStartedAt), endedAt: new Date(settledAtMs).toISOString(),
          result: terminal });
      } catch (error) {
        if (store.read().tasks[activeTask]?.status === "completed") {
          if (host.onError) host.onError(error);
          continue;
        }
        const cancelled = controller.signal.aborted || error.code === "cancelled";
        const errTerminal = error.result ? terminalResult(error.result) : null;
        if (typeof host.onTurnSettled === "function") {
          try {
            const settledEvent = await host.onTurnSettled({
              task,
              outcome: cancelled ? "cancelled" : "failed",
              error: error.message,
              code: error.code || "runtime_error",
              result: error.result || null,
              messages: errTerminal && Array.isArray(errTerminal.messages) ? errTerminal.messages : [],
              historyOffset: Number.isInteger(error.result?.historyOffset) ? error.result.historyOffset : 0,
            });
            if (settledEvent && settledEvent.type) await record(settledEvent);
          } catch {}
        }
        const settledAtMs = Date.now();
        await record({ type: cancelled ? "task.cancelled" : "task.failed",
          taskRunId: activeTask, error: error.message, code: error.code || "runtime_error",
          durationMs: Math.max(0, settledAtMs - attemptStartedAt), endedAt: new Date(settledAtMs).toISOString(),
          ...(error.result ? { result: errTerminal } : {}) });
      } finally { activeTask = ""; activeTaskMeta = null; activeInputs = null; controller = null; }
    }
  }
  function startPump() {
    if (pumpPromise || closed) return;
    pumpPromise = Promise.resolve().then(pump).catch((error) => {
      if (host.onError) host.onError(error);
    }).finally(() => {
      pumpPromise = null;
      const state = store.read();
      notify(state);
      const tasks = Object.values(state.tasks);
      if (!closed && tasks.some(task => task.status === "queued" && (!task.request.runtimeEvent || !tasks.some(item => item.status === "waiting_user")))) startPump();
    });
  }
  const runtime = Object.freeze({
    tools: composition.tools,
    capabilities: composition.capabilities,
    buildContext: composition.buildContext,
    promptSections: composition.promptSections,
    get hooks() { return hooks; },
    async run(input = {}) {
      if (closed) throw Object.assign(new Error("agent runtime is closed"), { code: "runtime_closed" });
      if (running) throw Object.assign(new Error("agent runtime is already running"), { code: "runtime_busy" });
      running = true;
      runController = new AbortController();
      const externalSignal = input.signal || defaults.signal;
      const forwardAbort = () => runController && runController.abort(externalSignal.reason);
      if (externalSignal) {
        if (externalSignal.aborted) forwardAbort();
        else externalSignal.addEventListener("abort", forwardAbort, { once: true });
      }
      try {
        const activeTransport = input.transport || transport;
        assertTransport(activeTransport);
        // A host may restrict one invocation without mutating the session's
        // tools. Omit capability policies (including legacy command parsing)
        // and reject even unsolicited provider tool calls.
        const restricted = input.allowTools === false;
        const tools = restricted ? noTools
          : input.toolBindings ? composition.tools.withBindings(input.toolBindings) : composition.tools;
        activeRun = runAgentLoop({
          ...defaults, ...input, transport: activeTransport,
          runtimeHooks: restricted ? null : hooks,
          catalog: restricted ? null : input.catalog,
          tools, policies: restricted ? [] : composition.policies,
          signal: runController.signal,
        });
        return await activeRun;
      } finally {
        if (runController.signal.aborted && runController.signal.reason !== "runtime_closed") {
          hooks?.cancelOwner(input.taskRunId);
          if (input.requestKind === "system_wake" && input.parentTaskRunId) hooks?.cancelOwner(input.parentTaskRunId);
        }
        running = false;
        activeRun = null;
        runController = null;
        if (externalSignal) externalSignal.removeEventListener("abort", forwardAbort);
      }
    },
    submit(input = {}) {
      requireStore();
      if (closed) throw new Error("agent runtime is closed");
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(input.requestId || "")) throw new Error("requestId is required and must be a safe identifier");
      if (typeof input.text !== "string" || !input.text.trim()) throw new Error("request text is required");
      const request = JSON.parse(JSON.stringify(input));
      if (Array.isArray(request.attachments) && !request.attachments.length) delete request.attachments;
      if (request.requestMeta && !Object.keys(request.requestMeta).length) delete request.requestMeta;
      const fingerprint = createHash("sha256").update(stableStringify(request)).digest("hex");
      let id, steering = false, inserted = false;
      const state = store.transaction((current) => {
        id = Object.prototype.hasOwnProperty.call(current.requests, request.requestId) ? current.requests[request.requestId] : "";
        if (id) {
          const previous = current.tasks[id];
          steering = previous.request.requestId !== request.requestId;
          const receipt = steering ? previous.inputs?.find(item => item.requestId === request.requestId) : previous.request;
          if (receipt?.fingerprint !== fingerprint) throw Object.assign(new Error("requestId reused with different content"), { code: "request_conflict" });
          return [];
        }
        // When the addressed turn already settled, use the regular queue.
        // Never redirect a late message into a different running task.
        if (request.steerTaskRunId && activeInputs && !controller.signal.aborted
          && (request.steerTaskRunId === activeTask || request.steerTaskRunId === "current")) {
          if (activeInputs.length >= (host.maxQueuedTasks || 128)) throw Object.assign(new Error("runtime queue is full"), { code: "queue_full" });
          id = activeTask;
          steering = inserted = true;
          return [{ type: "request.steered", taskRunId: id, request: { ...request, fingerprint } }];
        }
        if (Object.values(current.tasks).filter((task) => task.status === "queued").length >= (host.maxQueuedTasks || 128)) throw Object.assign(new Error("runtime queue is full"), { code: "queue_full" });
        id = `task_${randomUUID()}`;
        const parent = request.runtimeEvent && current.tasks[request.parentTaskRunId]?.request;
        const description = request.taskTitle || parent?.taskTitle || parent?.text || request.title || request.text;
        const taskTitle = description.trim().split(/[。！？\n]/u)[0].slice(0, 72);
        return [{ type: "request.accepted", taskRunId: id, request: { ...request, taskTitle, fingerprint } }];
      });
      if (inserted) activeInputs.push(state.tasks[id].inputs.at(-1));
      if (!steering) startPump();
      return { accepted: true, requestId: request.requestId, taskRunId: id, status: state.tasks[id].status, sequence: state.sequence,
        ...(steering ? { steering: true } : {}) };
    },
    wake(event) {
      const original = store.read().tasks[event.ownerTaskRunId]?.request.text || "";
      return runtime.submit({ requestId: event.id, text: `${formatWakeEvent(event)}\nOriginal task (historical context; preserve its language): ${JSON.stringify(original)}`, runtimeEvent: event.id,
        parentTaskRunId: event.ownerTaskRunId, requestKind: "system_wake" });
    },
    async resume({ interactionId, answer } = {}) {
      requireStore();
      if (closed) throw new Error("agent runtime is closed");
      if (typeof host.resumeRequest !== "function") throw new Error("host.resumeRequest is required for interactions");
      const state = store.read();
      const task = Object.values(state.tasks).find((item) => item.status === "waiting_user" && item.interactionId === interactionId);
      if (!task) {
        const previous = Object.values(state.tasks).find((item) => item.answeredInteractionId === interactionId);
        if (previous && stableStringify(previous.answer) === stableStringify(answer)) return { accepted: true, taskRunId: previous.taskRunId, status: previous.status };
        throw new Error("interaction is not pending or its answer conflicts");
      }
      if (host.validateAnswer) await host.validateAnswer(task, answer);
      store.transaction((current) => {
        const pending = current.tasks[task.taskRunId];
        if (pending?.status !== "waiting_user" || pending.interactionId !== interactionId) throw new Error("interaction already answered");
        return [{ type: "interaction.answered", taskRunId: task.taskRunId, interactionId, answer }];
      });
      startPump();
      return { accepted: true, taskRunId: task.taskRunId };
    },
    cancel({ taskRunId, interactionId, reason = "user_cancel" } = {}) {
      requireStore();
      const snapshotTasks = store.read().tasks;
      let task = taskRunId ? snapshotTasks[taskRunId] : null;
      if (!task && interactionId) {
        task = Object.values(snapshotTasks).find(
          (item) => item.status === "waiting_user" && item.interactionId === interactionId
        ) || Object.values(snapshotTasks).find(
          (item) => [item.interactionId, item.answeredInteractionId].includes(interactionId)
        ) || null;
      }
      if (!task) throw new Error("task not found");
      if (reason === "interaction_dismissed" && (task.status !== "waiting_user" || task.interactionId !== interactionId)) {
        throw new Error("interaction is no longer pending");
      }
      const targetId = task.taskRunId;
      hooks?.cancelOwner(targetId);
      const cancelAtIso = new Date().toISOString();
      const cancelled = store.transaction(state => Object.values(state.tasks).filter(item => item.request.runtimeEvent && item.request.parentTaskRunId === targetId && item.status === "queued")
        .map(item => ({ type: "task.cancelled", taskRunId: item.taskRunId, error: reason, durationMs: 0, endedAt: cancelAtIso })));
      const activeRequest = cancelled.tasks[activeTask]?.request;
      if (controller && activeRequest?.runtimeEvent && activeRequest.parentTaskRunId === targetId) controller.abort(reason);
      notify(cancelled);
      if (terminal.has(task.status) && task.status !== "waiting_user") return { taskRunId: targetId, status: task.status };
      if (activeTask === targetId && controller) {
        store.append({ type: "task.cancel_requested", taskRunId: targetId, reason });
        controller.abort(reason);
      } else store.append({ type: "task.cancelled", taskRunId: targetId, error: reason, durationMs: 0, endedAt: cancelAtIso });
      notify();
      return { taskRunId: targetId, status: activeTask === targetId ? "cancelling" : "cancelled" };
    },
    snapshot() {
      if (!store) return { running, closed };
      const snapshot = store.read();
      const tasks = Object.fromEntries(Object.entries(snapshot.tasks).map(([id, task]) => [id, withoutTaskNotes(task)]));
      return { ...snapshot, tasks };
    },
    events(input) { requireStore(); return store.events(input).map(withoutTaskNotes); },
    wait(taskRunId) {
      requireStore();
      const task = store.read().tasks[taskRunId];
      if (!task) return Promise.reject(new Error("task not found"));
      if (terminal.has(task.status)) return Promise.resolve(withoutTaskNotes(task));
      return new Promise((resolve) => { const listeners = waiters.get(taskRunId) || []; listeners.push(resolve); waiters.set(taskRunId, listeners); });
    },
    async close() {
      if (closePromise) return closePromise;
      closed = true;
      if (ownsHooks) hooks?.close();
      if (controller) controller.abort("runtime_closed");
      if (runController) runController.abort("runtime_closed");
      closePromise = (async () => {
        if (activeRun) await activeRun.catch(() => {});
        if (pumpPromise) await pumpPromise;
        let disposalError;
        for (const capability of composition.capabilities.slice().reverse()) if (capability.dispose) {
          try { await capability.dispose(); } catch (error) { disposalError = disposalError || error; }
        }
        if (typeof host.onClose === "function") {
          try { await host.onClose(); } catch (error) { disposalError = disposalError || error; }
        }
        if (store) store.transaction((state) => state.owner && state.owner.id === ownerId ? [{ type: "runtime.closed" }] : []);
        notify();
        if (disposalError) throw disposalError;
      })();
      return closePromise;
    },
  });
  if (ownsHooks) {
    hooks = createRuntimeHooks({ store, sources: host.hookSources, deliver: event => runtime.wake(event),
      canDeliver: () => !closed && !running && !Object.values(store.read().tasks).some(task => ["running", "queued", "waiting_user"].includes(task.status)),
      onError: error => host.onError?.(error) });
    hooks.start();
  }
  if (store) startPump();
  return runtime;
}

module.exports = { createAgentRuntime };
