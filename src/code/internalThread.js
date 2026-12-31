"use strict";

// Embedded host for the same native coding runner used by standalone ucode.
const { randomUUID } = require("crypto");
const agent = require("./agent");
const { loadConfig } = require("../config");
const { buildPlanSetPayload } = require("../ui/agentPresentation");

function sanitizeMessagesForProviderSwitch(messages = []) {
  if (!Array.isArray(messages)) return [];
  return messages.map((msg) => {
    if (!msg || typeof msg !== "object") return msg;
    const copy = { ...msg };
    delete copy.reasoning_content;
    delete copy.reasoning;
    if (Array.isArray(copy.content)) {
      const filtered = copy.content.filter((b) => b && b.type !== "thinking" && b.type !== "redacted_thinking");
      copy.content = filtered.length > 0 ? filtered : [{ type: "text", text: "" }];
    }
    return copy;
  });
}

function createInternalCodingThread(options = {}) {
  const workspaceRoot = options.workspaceRoot || process.cwd();
  const reviewWorker = Boolean(process.env.UFOO_REVIEW_DIRECTORY);
  const { normalizeThinkingLevel, applyThinkingLevelToEnv } = require("./thinkingLevels");
  const { clampEffortForModel } = require("../agents/providers/modelCapabilities");
  const explicitProvider = String(options.modelProvider || options.provider || "").trim();
  const resolved = agent.resolveUcodeProviderModel({
    workspaceRoot,
    provider: explicitProvider,
    model: options.model || "",
  });
  const rawThinking = normalizeThinkingLevel(options.thinkingLevel || process.env.UFOO_UCODE_THINKING || "") || "medium";
  const initialThinking = clampEffortForModel({
    provider: resolved.provider,
    model: resolved.model,
    effort: rawThinking,
  }) || rawThinking;
  applyThinkingLevelToEnv(initialThinking, process.env);
  const state = {
    workspaceRoot, ...resolved, engine: "ufoo-core",
    thinking: initialThinking,
    permissionMode: String(options.permissionMode || process.env.UFOO_PERMISSION_MODE || loadConfig(workspaceRoot).permissionMode || "auto_edit").trim().toLowerCase(),
    ...(typeof options.authorizeTool === "function" ? { authorizeTool: options.authorizeTool } : {}),
    context: agent.buildNlContext({ workspaceRoot, ...resolved }),
    nlMessages: [], sessionId: options.sessionId || `ucode-${randomUUID()}`,
  };
  if (!reviewWorker && options.sessionId && options.resume !== false) {
    const restored = agent.resumeSessionState(state, options.sessionId, workspaceRoot);
    if (restored?.ok === false) throw new Error(restored.error || `Could not resume session: ${options.sessionId}`);
  }
  let abort = null;
  let wakeDelivery = null;
  const wakeHost = require("./runtime/backgroundWakeHost").createUcodeWakeHost({ state,
    canDeliver: () => !abort && Boolean(wakeDelivery),
    deliver: (event, claim, text) => wakeDelivery(event, claim, text),
    onError: error => options.onError?.(error),
  });

  async function* runStreamed(input, runOptions = {}) {
    if (abort) throw new Error("internal coding thread is already running");
    abort = new AbortController();
    const controller = abort;
    const queue = [];
    let wake = null;
    let done = false;
    let failure = null;
    const push = (event) => { queue.push(event); if (wake) { wake(); wake = null; } };
    const cancelled = () => controller.abort(runOptions.signal?.reason);
    if (runOptions.signal?.aborted) cancelled();
    runOptions.signal?.addEventListener("abort", cancelled, { once: true });
    const activeTools = new Map();
    let toolSequence = 0;
    const publishPlan = () => push({ type: "plan", ...buildPlanSetPayload(state.executionState) });
    const callbacks = {
      signal: controller.signal,
      userFilePaths: runOptions.userFilePaths,
      stepInput: runOptions.stepInput,
      runtimeContext: runOptions.workerAssignment?.binding?.missionId && runOptions.workerAssignment.binding.stepId
        ? { ...runOptions.runtimeContext, managedStep: true }
        : runOptions.runtimeContext || {},
      ...(Array.isArray(runOptions.attachments) && runOptions.attachments.length > 0
        ? { attachments: runOptions.attachments }
        : {}),
      onRuntimeEvent: event => push({ type: "runtime_event", event }),
      onDelta: (delta) => push({ type: "text_delta", delta }),
      onThinkingDelta: (delta) => push({ type: "thinking_delta", delta }),
      onPhase: (phase) => push({ type: "phase", phase }),
      onContextUsage: (meter) => push({ type: "context_usage", meter }),
      onToolEvent: (event) => {
        const key = JSON.stringify([event.tool, event.args || {}, event.origin || null]);
        const stack = activeTools.get(key) || [];
        if (event.phase === "start") {
          const id = String(event.callId || event.toolCallId || event.id || `native-tool-${randomUUID()}`);
          stack.push(id); activeTools.set(key, stack);
          push({ type: "tool_call", toolCallId: id, name: event.tool, ...(event.logicalName && { logicalName: event.logicalName }), args: event.args });
        } else if (event.phase === "end" || event.phase === "error") {
          const id = stack.pop() || String(event.callId || event.toolCallId || event.id || `native-tool-${++toolSequence}`);
          if (!stack.length) activeTools.delete(key);
          push({ type: "tool_result", toolCallId: id, output: event.result || event.error || "", is_error: event.phase === "error" });
          publishPlan();
        }
      },
    };
    const runTask = reviewWorker
      ? require("./reviewWorker").runReviewWorker
      : options.runTask || agent.runNaturalLanguageTask;
    const work = Promise.resolve().then(async () => {
      push({ type: "turn_started" });
      const { hasPendingUserInteraction, formatInteractionPromptLines } = require("./context/userInteraction");
      const pending = hasPendingUserInteraction(state.executionState);
      let result;
      if (pending && !options.runTask) {
        push({ type: "phase", phase: { type: "applying_reply" } });
        result = await agent.resumeAfterUserInteraction(runOptions.userInput ?? input, state, callbacks);
      } else result = await runTask(input, state, callbacks);
      if (result?.ok === false && result.waitingUserInteraction && hasPendingUserInteraction(state.executionState)) {
        // Invalid choices leave the same question open. They are not a failed worker run.
        push({ type: "text_delta", delta: String(result.error || "Please answer the pending question.") });
      } else if (result?.ok === false) {
        const error = new Error(result.error || "native coding task failed");
        if (result.cancelled || controller.signal.aborted) error.code = "cancelled";
        throw error;
      }
      if (!result?.streamed && result?.summary) push({ type: "text_delta", delta: result.summary });
      if (hasPendingUserInteraction(state.executionState)) {
        const { getPendingUserInteraction } = require("./context/userInteraction");
        const pendingInteraction = getPendingUserInteraction(state.executionState);
        // Preserve the current assignment with the native question. A literal
        // user reply resumes that execution and must not claim it a second time.
        if (pendingInteraction && runOptions.workerAssignment) pendingInteraction.workerAssignment = runOptions.workerAssignment;
        push({
          type: "interaction",
          interaction: pendingInteraction
            ? {
              id: String(pendingInteraction.id || ""),
              kind: String(pendingInteraction.kind || "chat"),
              prompt: String(pendingInteraction.prompt || ""),
              options: Array.isArray(pendingInteraction.options)
                ? pendingInteraction.options.map((opt) => ({
                  key: String(opt?.key || ""),
                  label: String(opt?.label || ""),
                  ...(opt?.description ? { description: String(opt.description) } : {}),
                }))
                : [],
              allowFreeChat: pendingInteraction.allowFreeChat !== false,
            }
            : null,
          lines: formatInteractionPromptLines(pendingInteraction, { cols: 80 }),
        });
      }
      if (!options.runTask && !reviewWorker) agent.persistSessionState(state);
      publishPlan();
      if (result?.contextMeter || state.contextMeter) push({ type: "context_usage", meter: result?.contextMeter || state.contextMeter });
      const finalText = result?.finalText ?? result?.summary;
      push({ type: "turn_completed", usage: result?.usage || result?.metrics || null,
        ...(typeof finalText === "string" ? { finalText } : {}) });
    }).catch((error) => { failure = error; }).finally(() => {
      done = true;
      if (wake) { wake(); wake = null; }
    });
    try {
      while (!done || queue.length) {
        if (queue.length) yield queue.shift();
        else await new Promise((resolve) => { wake = resolve; });
      }
      if (failure) throw failure;
    } finally {
      controller.abort();
      await work;
      runOptions.signal?.removeEventListener("abort", cancelled);
      abort = null;
    }
  }

  function configure({ provider, modelProvider, model, thinkingLevel, permissionMode } = {}) {
    let contextDirty = false;
    const nextRawProvider = modelProvider !== undefined ? modelProvider : provider;
    if (nextRawProvider !== undefined) {
      const trimmedProvider = String(nextRawProvider || "").trim();
      const resolvedNext = agent.resolveUcodeProviderModel({
        workspaceRoot,
        provider: trimmedProvider,
        model: model !== undefined ? String(model || "").trim() : "",
      });
      if (resolvedNext.provider && resolvedNext.provider !== state.provider) {
        state.provider = resolvedNext.provider;
        state.nlMessages = sanitizeMessagesForProviderSwitch(state.nlMessages);
        contextDirty = true;
      }
      if (model === undefined && resolvedNext.model && contextDirty) {
        state.model = resolvedNext.model;
      }
    }
    if (model !== undefined) {
      const nextModel = String(model || "").trim();
      if (nextModel && nextModel !== state.model) {
        state.model = nextModel;
        contextDirty = true;
      }
    }
    if (contextDirty) {
      state.context = agent.buildNlContext({ workspaceRoot, provider: state.provider, model: state.model });
    }
    if (thinkingLevel !== undefined) {
      const normalized = normalizeThinkingLevel(thinkingLevel);
      if (normalized) {
        const clamped = clampEffortForModel({
          provider: state.provider,
          model: state.model,
          effort: normalized,
        }) || normalized;
        state.thinking = clamped;
        applyThinkingLevelToEnv(clamped, process.env);
      }
    } else if (contextDirty && state.thinking) {
      const clamped = clampEffortForModel({
        provider: state.provider,
        model: state.model,
        effort: state.thinking,
      });
      if (clamped && clamped !== state.thinking) {
        state.thinking = clamped;
        applyThinkingLevelToEnv(clamped, process.env);
      }
    }
    if (permissionMode !== undefined) {
      const nextPerm = String(permissionMode || "").trim().toLowerCase();
      if (nextPerm) {
        state.permissionMode = nextPerm;
      }
    }
    return {
      modelProvider: state.provider,
      model: state.model,
      thinkingLevel: state.thinking,
      permissionMode: state.permissionMode,
    };
  }

  function clear() {
    if (abort) {
      try { abort.abort("user_cleared"); } catch {}
    }
    state.nlMessages = [];
    state.executionState = undefined;
    state.contextMeter = undefined;
    state.sessionId = `ucode-${randomUUID()}`;
    state.context = agent.buildNlContext({ workspaceRoot, provider: state.provider, model: state.model });
    return { ok: true, sessionId: state.sessionId };
  }

  return {
    privateReportsOnly: reviewWorker,
    get id() { return state.sessionId; },
    get modelProvider() { return state.provider; },
    get model() { return state.model; },
    get thinkingLevel() { return state.thinking; },
    get permissionMode() { return state.permissionMode; },
    get pendingAssignment() { return state.executionState?.pendingUserInteraction?.workerAssignment || null; },
    get pendingQuestionAt() { return state.executionState?.pendingUserInteraction?.createdAt || ""; },
    dismissWorkerQuestion(executionId) { return !abort && agent.dismissWorkerQuestion(state, executionId); },
    configure,
    clear,
    runStreamed,
    async pollWakes(deliver) { wakeDelivery = deliver; try { await wakeHost.tick(); } finally { wakeDelivery = null; } },
    close: async () => { wakeHost.close(); if (abort) abort.abort("runtime_closed"); },
  };
}

module.exports = { createInternalCodingThread };
