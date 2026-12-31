"use strict";

const { randomUUID } = require("crypto");
const ledgerApi = require("../protocol/toolCallLedger");
const { materializeResolvedToolResults } = require("../protocol/materialize");
const { withFaultPoint } = require("../protocol/faultHarness");
const { executionDeadline, deadlineSignal } = require("./executionBudget");
const { ToolErrorGuard } = require("./toolErrorGuard");
const { ToolLoopGuard } = require("./toolLoopGuard");
const { TASK_NOTE_TOOL, createTaskNotes, isTaskNote, hideTaskNoteArguments } = require("../context/taskNotes");
const { buildWorkingContext } = require("../context/workingContext");
const { buildContextMeter, contextTokensFromUsage, isContextOverflow } = require("../context/contextWindow");
const { buildRunObservation, observationFingerprint } = require("../protocol/runObservation");
const { describeRead, projectedReads } = require("../protocol/historyObservation");

const clone = (value) => JSON.parse(JSON.stringify(value));
function clonePreservingSymbols(value) {
  const copy = clone(value);
  if (value && copy && typeof value === "object" && typeof copy === "object") {
    for (const sym of Object.getOwnPropertySymbols(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, sym);
      if (desc) Object.defineProperty(copy, sym, desc);
    }
  }
  return copy;
}
const count = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : 0;

function createExecutionGuards({ signal = null, timeoutMs = 43200000 } = {}) {
  const started = Date.now();
  return { ensureActive() {
    if (signal && signal.aborted) throw Object.assign(new Error("agent cancelled"), { code: "cancelled" });
    if (Date.now() - started > timeoutMs) throw Object.assign(new Error(`agent timeout (${timeoutMs}ms)`), { code: "timeout" });
  } };
}

/** Shared model/tool loop. All business policies and tools are injected. */
async function runAgentLoop({
  transport, tools, catalog = null, policies = [], workspaceRoot = process.cwd(),
  prompt = "", userContent = null, systemPrompt = "", systemBlocks = null, turnSupplement = "", historyMessages = [],
  model = "", baseUrl = "", apiKey = "", provider = "", accountId = "", requestHeaders = {}, requestProfile = "", modelLimits = null,
  thinkingLevel = "", requestKind = "unknown",
  timeoutMs = 43200000, onStreamDelta = null, onThinkingDelta = null,
  onPhase = null, onToolEvent = null, onArtifactPersisted = null, onContextUsage = null,
  sessionId = "", signal = null, guards = null, executionState: initialState = null,
  resume = false, toolBudget = {}, maxAutoContinues = 24,
  sanitizeMessages = (messages) => messages, retireImages = () => {},
  providerTurnGate = null, maxRounds = Infinity, onEvent = null,
  projectId = "", agentId = "", taskId = "", taskRunId = "", attemptId = "", requestId = "",
  traceId = "", parentTaskRunId = "", parentSessionId = "",
  artifactNamespace = "ucode",
  taskDeadlineMs = null, activeWindow = false, windowHints = false,
  contextManager = null, recovery = null, historyOffset: restoredHistoryOffset = null,
  strategyVersion: pinnedStrategyVersion = null,
  indexUnavailable = false,
  onConversationUpdate = null, stepInput = null,
  runtimeHooks = null, fileAccess,
} = {}) {
  const requestModel = String(model || "").trim();
  if (!requestModel) throw new Error("agent model is not configured");
  if (!tools || typeof tools.execute !== "function") throw new Error("agent tool registry is required");
  const requestUrl = transport.resolveUrl(baseUrl);
  if (!requestUrl) throw new Error("agent baseUrl is not configured");
  const hardDeadlineMs = executionDeadline({ timeoutMs, requested: taskDeadlineMs,
    saved: resume ? initialState?.taskDeadlineMs : null });
  const deadlineMs = hardDeadlineMs ?? Date.now() + timeoutMs;
  let deadline;
  const signalGuards = createExecutionGuards({ signal, timeoutMs });
  const activeGuards = { ensureActive() {
    signalGuards.ensureActive();
    if (deadline && (signal.aborted || Date.now() >= deadlineMs)) throw deadline.timeout;
    guards?.ensureActive();
  } };
  const messages = sanitizeMessages(clone(historyMessages));
  // Keep any leading Chat system message synchronized with the authoritative
  // host prompt (including delegated/unrestricted transitions and resume),
  // without mutating caller-owned objects or duplicating system instructions.
  if (systemPrompt && messages[0]?.role === "system" && (transport.name === "openai-chat" || (resume && catalog))) {
    messages[0] = { ...messages[0], content: systemPrompt };
  }
  const historyOffset = restoredHistoryOffset ?? (resume ? 0 : messages.filter(message => message.role !== "system").length);
  if (!resume) transport.prepareMessages({ messages, systemPrompt, prompt, userContent });
  const outputStart = messages.length;
  const companionItems = new Set();
  const currentTurnItems = () => clone(messages.slice(outputStart).filter((message, index) => {
    if (String(message.role || "").toLowerCase() !== "user" || companionItems.has(index)) return true;
    const companion = Boolean(message.durableUserPrompt) || (Array.isArray(message.content)
      && message.content.some(block => ["tool_result", "image", "image_url"].includes(block.type)));
    // Keep indices stable after one-shot image bytes retire to text markers.
    if (companion) companionItems.add(index);
    return companion;
  }));
  // Keep notes out of general tool contexts and terminal results. They travel
  // with resumable execution state only, under the existing single owner.
  const notes = recovery?.taskNotes && recovery.requestId && sessionId && taskRunId
    ? createTaskNotes({ workspaceRoot, namespace: artifactNamespace, sessionId,
      requestId: recovery.requestId, redact: recovery.redact, saved: resume ? initialState?.taskNotes : null })
    : null;
  let executionState = initialState;
  if (executionState?.toolCatalog || executionState?.taskNotes || executionState?.taskDeadlineMs != null) {
    executionState = { ...executionState };
    delete executionState.toolCatalog;
    delete executionState.taskNotes;
    delete executionState.taskDeadlineMs;
  }
  const checkpoint = () => {
    const saved = notes?.checkpoint();
    if (!catalog && !saved && hardDeadlineMs == null) return executionState;
    return { ...executionState, ...(catalog && { toolCatalog: catalog.checkpoint() }), ...(saved && { taskNotes: saved }),
      ...(hardDeadlineMs != null && { taskDeadlineMs: hardDeadlineMs }) };
  };
  for (const policy of policies) if (policy.initializeState) executionState = policy.initializeState(executionState);
  if (!executionState || typeof executionState !== "object") executionState = {};
  const loopGuard = new ToolLoopGuard({ tightTools: tools.tightTools() });
  const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, lastContextTokens: 0 };
  let aggregated = "";
  let streamed = false;
  let toolCallsExecuted = 0;
  let toolErrors = 0;
  const toolErrorGuard = new ToolErrorGuard(toolBudget);
  let errorStop = null;
  let errorWarning = "";
  let emptyRetries = 0;
  let activeLedger = null;
  let lastLedger = null;
  let activePending = [];
  let flushedLedgerId = "";
  let flushAttemptedLedgerId = "";
  let autoContinues = 0;
  let lastContinueKey = "";
  let emptyContinues = 0;
  let providerMessages = messages;
  let isolatedPrefix = 0;
  let turnId = "";
  let lastContextEstimate = 0;
  let lastCalibration = null;
  let pendingCalibration = null;
  let pendingContextEstimate = 0;
  let lastContextWindow;
  let forceCompaction = false;
  let windowRequest = null;
  const notePrompts = new Set();
  // Isolated TaskFocus projections intentionally have no persistent window
  // cache. Track only the exact tool messages reduced in this invocation.
  const isolatedLimits = activeWindow ? new WeakMap() : null;
  let contextRetry = false;
  const context = () => ({ executionState, messages, renderHint: catalog?.renderHint, loopGuard, usage, toolCallsExecuted, toolErrors, turnId });
  const inputPending = () => stepInput?.hasPending() || policies.some(policy => policy.hasPendingUserInput?.(executionState));
  const event = async (type, data = {}) => {
    if (onEvent) await onEvent({ type, time: new Date().toISOString(), projectId, agentId, sessionId, taskId, taskRunId, attemptId, requestId, turnId,
      traceId: traceId || taskId || taskRunId, parentTaskRunId, parentSessionId, ...data });
  };
  const recordToolResult = async (name, result) => {
    toolCallsExecuted += 1;
    const failed = !result || result.ok === false;
    if (failed) toolErrors += 1;
    if (failed && result && result.nonFatalLookup === true) return;
    const action = toolErrorGuard.observe(failed);
    if (action) {
      await event(action.kind === "stop" ? "loop.stopped" : "loop.warning", action);
      if (action.kind === "stop") {
        const detail = [name, result && result.error].filter(Boolean).join(": ");
        errorStop = { stopReason: action.code, error: `${action.message}${detail ? `: ${detail}` : ""}` };
        errorWarning = "";
      } else errorWarning = action.message;
    } else if (!toolErrorGuard.warned) errorWarning = "";
  };
  const policyStop = async (hook, extra = {}) => {
    for (const policy of policies) {
      const stop = policy[hook] && await policy[hook]({ ...context(), ...extra });
      if (stop) return typeof stop === "string" ? { stopReason: stop } : stop;
    }
    return null;
  };
  const sanitizeResult = (result) => policies.reduce((value, policy) => policy.sanitizeResult ? policy.sanitizeResult(value) : value, result);
  const callId = (call) => String(call.source && call.source.id || "");
  const resolve = (call, result) => ledgerApi.resolveCall(activeLedger, callId(call), { result: sanitizeResult(result), isError: !result || result.ok === false });
  const mirror = () => {
    if (providerMessages === messages) return;
    messages.push(...providerMessages.slice(isolatedPrefix).map(clonePreservingSymbols));
    isolatedPrefix = providerMessages.length;
  };
  const finish = (extra = {}) => ({
    text: aggregated, finalText: "", streamed, toolCallsExecuted, messages,
    turnItems: currentTurnItems(), usage, executionState, contextWindow: lastContextWindow,
    protocolLedger: lastLedger || ledgerApi.snapshotLedger(activeLedger), historyOffset, ...extra,
  });
  let committedMessages = messages.length;
  let committedItems = [];
  const commitConversation = async () => {
    // A persistence port is awaited, unlike display/telemetry observers.
    committedMessages = messages.length;
    committedItems = currentTurnItems();
    if (onConversationUpdate) await onConversationUpdate(finish({ turnItems: committedItems, executionState: checkpoint() }));
  };
  const flush = (calls) => {
    flushAttemptedLedgerId = activeLedger.turnId;
    const pendingById = Object.fromEntries(calls.map((call) => [callId(call), call]));
    materializeResolvedToolResults(activeLedger, { transport, messages: providerMessages, pendingById });
    mirror();
    lastLedger = ledgerApi.snapshotLedger(activeLedger);
    flushedLedgerId = activeLedger.turnId;
  };
  const pendingInteraction = () => {
    for (const policy of policies) {
      const pending = policy.pendingInteraction && policy.pendingInteraction(executionState);
      if (pending) return pending;
    }
    return null;
  };
  const toolContext = (extra = {}) => ({ workspaceRoot, runtimeHooks, deadlineMs, fileAccess,
    ...(deadline && { ensureActive: activeGuards.ensureActive }), onToolEvent: typeof onToolEvent === "function" ? event => onToolEvent({ ...event,
    ...(event.origin ? { parentToolCallId: extra.toolCallId } : { toolCallId: extra.toolCallId,
      ...(extra.logicalName && { logicalName: extra.logicalName, wireName: extra.wireName, actionId: extra.actionId }) }) }) : null, sessionId, onArtifactPersisted, executionState, signal,
    projectId, agentId, taskId, taskRunId, attemptId, requestId, turnId, traceId: traceId || taskId || taskRunId, parentTaskRunId, parentSessionId, artifactNamespace, ...extra });
  if (onEvent) await event("run.config", { configuration: buildRunObservation({ provider, model: requestModel,
    transport: transport.name || transport.id || "", thinkingLevel, systemPrompt, systemBlocks, prompt,
    tools: catalog?.snapshot().definitions ?? tools.toOpenAiTools(), resume, requestKind, engineFingerprint: LOOP_IMPLEMENTATION_FINGERPRINT }) });
  if (resume) await withFaultPoint("before_provider_resume", () => {});

  if (hardDeadlineMs != null) {
    deadline = deadlineSignal(hardDeadlineMs, signal);
    signal = deadline.signal;
  }
  try { while (true) {
    activeGuards.ensureActive();
    const turnStop = errorStop ? null : await policyStop("beforeTurn", { inputPending: inputPending() });
    if (turnStop) return finish(turnStop);
    if (usage.turns >= maxRounds) return finish(errorStop || { stopReason: "budget_exceeded" });
    turnId = `turn_${randomUUID()}`;
    providerMessages = messages;
    for (const policy of errorStop ? [] : policies) {
      if (policy.prepareTurn) providerMessages = await policy.prepareTurn({ ...context(), providerMessages, recovering: Boolean(recovery) }) || providerMessages;
    }
    const isIsolatedTurn = providerMessages !== messages;
    const focus = (recovery || activeWindow) && isIsolatedTurn ? policies.find(policy => policy.recoveryFocus)?.recoveryFocus(executionState) : null;
    const noteScope = isIsolatedTurn ? focus?.scope : "root";
    const note = notes?.read(noteScope);
    const pendingWindow = windowRequest?.scope === noteScope ? windowRequest : null;
    windowRequest = null;
    const requestWindow = Boolean(pendingWindow && !pendingWindow.restore);
    isolatedPrefix = providerMessages.length;
    if (activeLedger) {
      if (providerTurnGate) providerTurnGate(activeLedger);
      else if (ledgerApi.listUnresolved(activeLedger).length || ledgerApi.listDeferred(activeLedger).length) {
        throw new Error("unresolved tool calls before provider turn");
      }
    }
    // Do not insert a user message between a model's tool calls and their
    // results. This is also the boundary for isolated task-focus windows.
    if (!errorStop && stepInput?.hasPending()) {
      const inputs = stepInput.take();
      if (inputs.length) {
        loopGuard.reset();
        emptyContinues = 0;
        for (const { content, userFilePaths } of inputs) {
          if (userFilePaths?.length) fileAccess?.include(userFilePaths);
          // Reuse the transport's normal image/text normalization.
          transport.prepareMessages({ messages: providerMessages,
            ...(Array.isArray(content) ? { userContent: content } : { prompt: content }) });
          providerMessages.at(-1).durableUserPrompt = true;
        }
        mirror();
        await commitConversation();
        await event("input.applied", { requestIds: inputs.map(input => input.id) });
        stepInput.acknowledge?.(inputs);
      }
    }
    const action = errorStop ? null : loopGuard.nextAction();
    if (action) await event(`loop.${action.kind === "stop" ? "stopped" : "warning"}`, { code: "repeated_tool_calls", repeatedSteps: loopGuard.count, toolNames: loopGuard.names });
    if (action && action.kind === "stop") return finish({ error: action.message, stopReason: "repeated_tool_calls" });
    if (action && action.kind === "warn") providerMessages.push({ role: "user", content: action.message });
    if (errorStop) {
      providerMessages.push({ role: "user", content: `Tool execution has stopped: ${errorStop.error}. No tools are available. Give one brief final response in the task user's language describing verified progress, the blocker, and the next useful action. Do not claim the task succeeded or issue further tool calls.` });
    } else if (errorWarning) {
      providerMessages.push({ role: "user", content: errorWarning });
      errorWarning = "";
    }
    mirror();
    const snapshot = catalog?.snapshot();
    const requestTools = errorStop ? [] : snapshot?.definitions ?? tools.toOpenAiTools();

    let maxOutputTokens;
    let contextWindow;
    let compressionReason = null;
    let strategyVersion = 1;
    let historyInput;
    let turnLocation;
    let ephemeralTail = null;
    if (contextManager) {
      let sysPrefix = 0;
      while (sysPrefix < providerMessages.length && String(providerMessages[sysPrefix]?.role || "").toLowerCase() === "system") sysPrefix += 1;
      const prepareHistoryOffset = isIsolatedTurn
        ? sysPrefix
        : Math.min(providerMessages.length, sysPrefix + historyOffset);
      const logicalTurnId = taskRunId || (sessionId ? `${sessionId}:${historyOffset}` : `offset_${historyOffset}`);
      let prepared;
      try { prepared = await contextManager.prepare({ messages: providerMessages, model: requestModel, systemPrompt, systemBlocks, turnSupplement,
        tools: requestTools, transport, signal, onPhase, onEvent: event,
        lastUsage: usage.lastContextTokens, lastEstimate: lastCalibration?.rawEstimate || lastContextEstimate,
        lastRawEstimate: lastCalibration?.rawEstimate || 0,
        // Forced projections are uncalibrated. Compare them with the failed
        // request's raw total (including its tail), never a successful round.
        lastAttemptTokens: forceCompaction ? pendingCalibration?.rawEstimate : 0,
        calibration: lastCalibration,
        ...(pinnedStrategyVersion ? { strategyVersion: pinnedStrategyVersion } : {}),
        ...(indexUnavailable ? { indexUnavailable: true } : {}),
        force: forceCompaction, historyOffset: prepareHistoryOffset, requestKind, turnId: logicalTurnId, resume,
        isolated: isIsolatedTurn, requestWindow, windowHints, hardDeadlineMs,
        activeWindow, catalog: snapshot, restore: pendingWindow?.restore,
        suggestNote: Boolean(notes && noteScope && !note && !notePrompts.has(noteScope) && !errorStop && !resume),
        consecutiveErrors: toolErrorGuard.consecutive,
        isolatedLimits: isIsolatedTurn ? isolatedLimits : null,
        wakeTurnId: recovery && requestKind === "system_wake" && (!parentSessionId || parentSessionId === sessionId)
          ? parentTaskRunId : "",
        hasTaskNote: Boolean(note),
        projectRecovery: recovery && sessionId && taskRunId ? (current, budget, parent) => {
          return buildWorkingContext({ ...recovery, messages: current, budget, parent, isolated: isIsolatedTurn, focus, note });
        } : null,
        request: { url: requestUrl, apiKey, provider, accountId, requestHeaders, requestProfile, sessionId, modelLimits, thinkingLevel } }); }
      catch (error) {
        if (deadline) activeGuards.ensureActive();
        // Preflight runs only after tool results are paired. Keep this complete
        // transcript even when compression is cancelled or storage is broken.
        return finish(errorStop || { error: error.message, stopReason: error.code || "context_compression_failed" });
      }
      if (prepared.meta?.noteSuggested) notePrompts.add(noteScope);
      providerMessages = prepared.messages;
      ephemeralTail = prepared.ephemeralTail || null;
      if (onEvent && prepared.historyInput) {
        historyInput = { ...prepared.historyInput, reads: projectedReads(providerMessages, prepared.historyOffset) };
        turnLocation = prepared.turnLocation;
      }
      isolatedPrefix = providerMessages.length;
      pendingContextEstimate = prepared.estimatedTokens;
      pendingCalibration = prepared.calibrationState || null;
      maxOutputTokens = prepared.maxOutputTokens;
      contextWindow = prepared.meta?.contextWindow;
      compressionReason = prepared.meta?.compressionReason || null;
      strategyVersion = prepared.meta?.strategyVersion || 1;
      forceCompaction = false;
    }
    // Only newly generated messages are mirrored into the full transcript.
    isolatedPrefix = providerMessages.length;

    try { activeGuards.ensureActive(); }
    catch (error) { return finish({ error: error.message, stopReason: error.code || "runtime_error" }); }
    // Window preparation can itself await work. Rebuild it if input arrived
    // during that step instead of sending a stale request to the provider.
    if (!errorStop && inputPending()) continue;
    const modelStarted = Date.now();
    const transportName = transport.name || transport.id || "";
    const modelRequest = { modelRequestId: randomUUID(), purpose: "foreground", provider, model: requestModel,
      transport: transportName, channel: requestProfile || transportName, compressionReason, strategyVersion };
    await event("model.started", { ...modelRequest, ...(snapshot && !errorStop && { toolCatalog: snapshot.metrics }),
      estimatedInputTokens: pendingContextEstimate || lastContextEstimate, ...(historyInput && { historyInput }) });
    const streamEvents = [];
    let streamEventError = null;
    let turnResult;
    let turnError = null;
    let cacheRequest;
    const outputBeforeTurn = aggregated.length;
    let stepStreamedText = false;
    let firstTextAt = null;
    let firstThinkingAt = null;
    let streamedCharacters = 0;
    if (deadline) activeGuards.ensureActive();
    try { turnResult = await transport.runTurn({
      url: requestUrl, apiKey, model: requestModel, provider, accountId, requestHeaders, requestProfile, thinkingLevel,
      systemPrompt, systemBlocks, messages: providerMessages, ...(ephemeralTail ? { ephemeralTail } : {}), tools: requestTools,
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      sessionId, signal, timeoutMs: deadline ? Math.max(1, deadlineMs - Date.now()) : timeoutMs, deadlineMs,
      requestScope: workspaceRoot, requestPurpose: "foreground", strategyVersion,
      onRequest(value) { cacheRequest = value; },
      onPhase(phase) {
        streamEvents.push(event("model.phase", { phase }).catch(error => { streamEventError ||= error; }));
        onPhase?.(phase);
      },
      onThinkingDelta(delta) {
        const text = String(delta || "");
        if (text) firstThinkingAt ??= new Date().toISOString();
        streamEvents.push(event("thinking.delta", { text }).catch(error => { streamEventError ||= error; }));
        onThinkingDelta?.(delta);
      },
      onTextDelta(chunk) {
        const text = String(chunk || "");
        if (!text) return;
        firstTextAt ??= new Date().toISOString();
        streamedCharacters += [...text].length;
        if (!stepStreamedText && aggregated && !aggregated.endsWith("\n") && !/^\s/.test(text)) {
          aggregated += "\n\n";
        }
        stepStreamedText = true;
        aggregated += text;
        if (onEvent) {
          streamed = true;
          streamEvents.push(event("message.delta", { text }).catch((error) => { streamEventError = streamEventError || error; }));
        }
        if (typeof onStreamDelta === "function") { streamed = true; onStreamDelta(text); }
      },
    }); } catch (error) { turnError = error; } finally {
      await Promise.all(streamEvents);
      if (streamEventError) throw streamEventError;
    }
    if (turnError && deadline && signal.reason === deadline.timeout) turnError = deadline.timeout;
    if (turnError) {
      await event("model.failed", { ...modelRequest, cacheRequest, channel: cacheRequest?.channel || modelRequest.channel,
        error: turnError.message, code: turnError.code || "provider_error", durationMs: Date.now() - modelStarted });
      if (errorStop) return finish({ ...errorStop, summaryError: turnError.message });
      if (!contextManager || !isContextOverflow(turnError)) throw turnError;
      if (contextRetry || aggregated.length !== outputBeforeTurn) return finish({ error: turnError.message, stopReason: "context_budget_exceeded" });
      contextRetry = true;
      forceCompaction = true;
      if (lastCalibration) lastCalibration = { ...lastCalibration, overflowed: true };
      await event("model.retry", { code: "context_overflow", retry: 1 });
      continue;
    }
    contextRetry = false;
    await event("model.completed", { ...modelRequest, cacheRequest, channel: cacheRequest?.channel || modelRequest.channel,
      model: turnResult?.actualModel || requestModel, usage: turnResult?.usage, providerRequestId: turnResult?.responseId, durationMs: Date.now() - modelStarted,
      ...(turnResult?.finishReason ? { finishReason: turnResult.finishReason } : {}),
      ...(firstTextAt ? { firstTextAt } : {}), ...(firstThinkingAt ? { firstThinkingAt } : {}), ...(streamedCharacters > 0 ? { streamedCharacters } : {}) });
    activeGuards.ensureActive();
    retireImages(providerMessages);
    if (providerMessages !== messages) retireImages(messages);
    usage.turns += 1;
    for (const key of ["input", "output", "cacheRead", "cacheCreation"]) usage[key] += count(turnResult && turnResult.usage && turnResult.usage[key]);
    usage.lastContextTokens = contextTokensFromUsage(turnResult && turnResult.usage);
    if (pendingContextEstimate > 0) lastContextEstimate = pendingContextEstimate;
    pendingContextEstimate = 0;
    if (pendingCalibration && usage.lastContextTokens > 0) {
      lastCalibration = {
        ...pendingCalibration,
        actualInputTokens: usage.lastContextTokens,
        overflowed: false,
      };
    } else if (pendingCalibration && !usage.lastContextTokens) {
      lastCalibration = null;
    }
    lastContextWindow = contextWindow;
    if (typeof onContextUsage === "function") {
      try { onContextUsage(buildContextMeter({ usedTokens: usage.lastContextTokens, limitTokens: contextWindow, model: requestModel })); } catch { /* observer only */ }
    }
    if (turnResult.finishReason === "length") {
      aggregated = aggregated.slice(0, outputBeforeTurn);
      return finish(errorStop || { error: "Model response reached the output token limit.", stopReason: "output_truncated" });
    }
    if (errorStop) {
      // Exactly one text-only closing attempt: never execute tool commands,
      // retry an empty response, or enter a policy auto-continuation here.
      const text = String(turnResult.text || "").trim();
      if (text) {
        transport.appendFinalAssistantMessage({ messages: providerMessages, turnResult: { text } });
        mirror();
        await commitConversation();
      }
      if (!aggregated.trim() && text) aggregated = text;
      return finish({ ...errorStop, finalText: text });
    }
    const calls = transport.getToolCalls(turnResult);
    if (!calls.length) {
      loopGuard.reset();
      const text = String(turnResult.text || "").trim();
      if (!text && inputPending()) continue;
      if (!text && toolCallsExecuted > 0) {
        if (emptyRetries >= 2) throw new Error("model returned an empty response after tool execution");
        emptyRetries += 1;
        await event("model.retry", { code: "empty_response", retry: emptyRetries });
        providerMessages.push({ role: "user", content: "Continue the current task after the tool results. Call any remaining tools, or provide a concrete final answer to the user. Do not end the turn with an empty response." });
        mirror();
        await commitConversation();
        continue;
      }
      emptyRetries = 0;
      transport.appendFinalAssistantMessage({ messages: providerMessages, turnResult });
      mirror();
      await commitConversation();
      if (inputPending()) continue;
      if (!aggregated.trim() && text) aggregated = text;
      let continuation = false;
      if (autoContinues < maxAutoContinues) {
        for (const policy of policies) {
          const key = policy.continuationKey ? policy.continuationKey(context()) : "continuation";
          if (emptyContinues >= 2 && key && key === lastContinueKey) continue;
          if (policy.continueAfterFinal && policy.continueAfterFinal(context())) {
            autoContinues += 1; emptyContinues += 1; lastContinueKey = key; continuation = true; break;
          }
        }
      }
      if (continuation) {
        await event("model.retry", { code: "auto_continue", retry: autoContinues });
        continue;
      }
      return finish({ finalText: text });
    }
    emptyContinues = 0;
    emptyRetries = 0;
    const preparedCalls = transport.prepareToolCalls({ messages: providerMessages, turnResult, toolCalls: calls, exactNames: !!snapshot });
    const pending = snapshot ? preparedCalls?.map(snapshot.decode) : preparedCalls;
    if (!pending) { mirror(); return finish(); }
    const hasWindowCall = activeWindow && pending.some(call => String(call.name).trim().toLowerCase() === "new_context");
    const hasNoteCall = pending.some(call => isTaskNote(call.name));
    if (hasNoteCall) hideTaskNoteArguments(providerMessages.at(-1));
    activePending = pending;
    loopGuard.observe(pending);
    activeLedger = ledgerApi.createToolCallLedger({ provider, sessionId, deferableTools: tools.deferableTools() });
    for (const call of pending) {
      if (!call.source) call.source = {};
      if (!call.source.id) call.source.id = `call_${randomUUID()}`;
    }
    if (new Set(pending.map(callId)).size !== pending.length) {
      throw Object.assign(new Error("duplicate tool call IDs in provider turn"), { code: "duplicate_tool_call_id" });
    }
    ledgerApi.declareCalls(activeLedger, pending.map((call) => ({ callId: callId(call), name: String(call.name || "").toLowerCase(), identity: call.identity, args: call.args })));
    lastLedger = ledgerApi.snapshotLedger(activeLedger);
    await withFaultPoint("after_prepare_tool_calls", () => {});
    await withFaultPoint("before_tool_exec", () => {});
    let batchError = hasNoteCall && pending.length > 1
      ? { ok: false, code: "TASK_NOTE_MUST_BE_ALONE", error: "Call update_task_note alone." } : null;
    if (hasWindowCall && pending.length > 1) {
      batchError = { ok: false, code: "NEW_CONTEXT_MUST_BE_ALONE", error: "Call new_context alone." };
    }
    const invalid = pending.find(call => call.catalogError);
    if (invalid) batchError = invalid.catalogError;
    else if (catalog && batchError?.error) batchError = { ...batchError, error: catalog.renderHint(batchError.error) };
    let queuedWindow = null;
    for (const policy of batchError ? [] : policies) if (policy.validateBatch) { batchError = policy.validateBatch(pending); if (batchError) break; }
    let deferred = null;
    let toolStop = null;
    let yieldingToUser = false;
    for (const call of pending) {
      const name = String(call.name || "").trim().toLowerCase();
      if (errorStop) {
        // These calls were declared but never executed; pair explicit rejections.
        const rejected = { ok: false, code: errorStop.stopReason, error: "not executed: tool failure limit reached" };
        resolve(call, rejected);
        await event("tool.rejected", { toolCallId: callId(call), toolName: name, ...call.identity, code: rejected.code, argumentFingerprint: observationFingerprint(call.args) });
        continue;
      }
      const before = toolStop || (!invalid && await policyStop("beforeTool", { call }));
      // A step already in tools.execute always settles. Pair every *unstarted*
      // call from the stale batch without starting it or charging an error.
      if (!before && !deferred && (yieldingToUser || inputPending())) {
        yieldingToUser = true;
        resolve(call, { ok: false, code: "user_input_pending", error: "Not executed. Consider the new user input before choosing the next step." });
        await event("tool.skipped", { toolCallId: callId(call), toolName: name, ...call.identity, code: "user_input_pending" });
        continue;
      }
      if (before) {
        toolStop = before;
        await event("tool.rejected", { toolCallId: callId(call), toolName: name, ...call.identity, code: before.stopReason || "stopped", argumentFingerprint: observationFingerprint(call.args) });
        resolve(call, { ok: false, code: before.stopReason || "stopped", error: "execution stopped before tool invocation" });
        continue;
      }
      let blocked = batchError;
      for (const policy of blocked ? [] : policies) if (policy.validateTool) { blocked = policy.validateTool(name, executionState); if (blocked) break; }
      if (catalog && blocked?.errors && !batchError) {
        blocked = { ...blocked, errors: blocked.errors.map(e => e.message ? { ...e, message: catalog.renderHint(e.message) } : e) };
      }
      if (blocked) {
        await event("tool.rejected", { toolCallId: callId(call), toolName: name, ...call.identity, code: blocked.code || "tool_not_allowed", argumentFingerprint: observationFingerprint(call.args) });
        resolve(call, blocked);
        await recordToolResult(name, blocked);
        continue;
      }
      const resumeCall = tools.deferableTools().includes(name) ? { toolCallId: callId(call), toolName: name, ...call.identity, call: { name: call.name, args: call.args, source: call.source } } : null;
      ledgerApi.markExecuting(activeLedger, callId(call));
      activeGuards.ensureActive();
      await event("tool.started", { toolCallId: callId(call), toolName: name, ...call.identity, args: name === TASK_NOTE_TOOL ? {} : call.args, argumentFingerprint: observationFingerprint(call.args) });
      const toolStarted = Date.now();
      let result;
      const invocation = toolContext({ resume: resumeCall, toolCallId: callId(call), ...call.identity });
      if (notes && name === TASK_NOTE_TOOL) {
        invocation.updateTaskNote = args => notes.update(noteScope, callId(call), args);
      }
      try {
        const children = [...(call.children || []), ...(catalog?.existingChildren?.(call, executionState) || [])];
        if (children.length) {
          for (const child of children) {
            if (!snapshot.allowsNested(child.name, child.args)
                || !await tools.authorizeNested(child.name, { ...invocation, ...child.identity })) {
              result = { ok: false, code: "forbidden_tool", error: "Host denied nested tool" };
              break;
            }
          }
          activeGuards.ensureActive();
        }
        if (!result) result = catalog && name === "tools__search"
          ? catalog.search(call.args) : await tools.execute(name, call.args, invocation);
      }
      catch (error) {
        await event("tool.failed", { toolCallId: callId(call), toolName: name, ...call.identity, error: error.message, code: error.code || "tool_execution_failed",
          outcome: "unknown", durationMs: Date.now() - toolStarted });
        throw error;
      }
      if (result && result.executionState) executionState = result.executionState;
      if (hasWindowCall && name === "new_context" && result?.ok) {
        if (result.status === "requested") queuedWindow = { scope: noteScope };
        if (result.status === "restore_requested" && result.restore) queuedWindow = { scope: noteScope, restore: result.restore };
      }
      await recordToolResult(name, result);
      if (resumeCall && result && result.deferToolResult) {
        for (const policy of policies) if (policy.onDeferred) policy.onDeferred({ executionState, resume: resumeCall, provider });
        ledgerApi.deferCall(activeLedger, callId(call), { reason: name });
        deferred = { interactionId: result.interactionId || "" };
        await event("interaction.requested", { toolCallId: callId(call), interactionId: deferred.interactionId });
        continue;
      }
      resolve(call, catalog?.projectResult ? catalog.projectResult(snapshot, name, result) : result);
      const historyRead = onEvent && describeRead(name, call.args, result, turnLocation);
      await event("tool.completed", { toolCallId: callId(call), toolName: name, ...call.identity, result: sanitizeResult(result), durationMs: Date.now() - toolStarted,
        ...(historyRead && { historyRead }) });
      activeGuards.ensureActive();
      toolStop = await policyStop("afterTool", { call, result, batchSize: pending.length, requestKind, taskId });
      if (toolStop) continue;
      if (toolBudget.maxToolCalls != null && toolCallsExecuted >= toolBudget.maxToolCalls) throw new Error(`tool call budget exceeded (${toolBudget.maxToolCalls})`);
    }
    flush(pending);
    if (!ledgerApi.listUnresolved(activeLedger).length && !ledgerApi.listDeferred(activeLedger).length) {
      await commitConversation();
      if (queuedWindow && !errorStop && !toolStop && noteScope) windowRequest = queuedWindow;
    }
    if (errorStop) {
      // Never send an unresolved deferred call back to the provider.
      if (ledgerApi.listDeferred(activeLedger).length) return finish(errorStop);
      continue;
    }
    if (toolStop) return finish(toolStop);
    const interaction = pendingInteraction();
    if (deferred || interaction) return finish({ waitingUserInteraction: true, executionState: checkpoint(), interactionId: deferred && deferred.interactionId || interaction && interaction.id || "" });
  } } catch (error) {
    if (deadline && signal.reason === deadline.timeout) error = deadline.timeout;
    if (!error || typeof error !== "object") error = new Error(String(error));
    if (activeLedger && activeLedger.turnId !== flushedLedgerId && activeLedger.turnId !== flushAttemptedLedgerId
      && !ledgerApi.listUnresolved(activeLedger).length && !ledgerApi.listDeferred(activeLedger).length) {
      // Cancellation/budget checks can fail immediately after the last tool
      // returned a known result. That completed batch still belongs in history.
      flush(activePending);
      try { await commitConversation(); }
      catch (persistenceError) { error = persistenceError; }
    }
    // Preserve completed units without exposing a newly declared, interrupted
    // tool batch as a valid continuation transcript. The ledger retains its
    // unresolved/unknown effects for recovery inspection.
    error.result = finish({ error: error.message, stopReason: error.code || "runtime_error",
      messages: clone(messages.slice(0, committedMessages)), turnItems: clone(committedItems),
      protocolLedger: ledgerApi.snapshotLedger(activeLedger) || lastLedger });
    throw error;
  } finally {
    deadline?.close();
  }
}

const LOOP_IMPLEMENTATION_FINGERPRINT = observationFingerprint(runAgentLoop.toString());

module.exports = { runAgentLoop, createExecutionGuards };
