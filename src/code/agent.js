const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { runToolCall } = require("./dispatch");
const { runNativeAgentTask } = require("./nativeRunner");
const { explicitFilePaths } = require("./tools/fileAccess");
const { resolveTaskTimeoutMs: resolveNlTaskTimeoutMs, DEFAULT_TASK_TIMEOUT_MS: DEFAULT_NL_TASK_TIMEOUT_MS } = require("../agents/runtime/core/executionBudget");
const { runDecomposedTask } = require("./taskDecomposer");
const { loadConfig, defaultAgentModelForProvider, sameModelProvider } = require("../config");
const { normalizeProvider: normalizeNativeProvider } = require("../agents/providers/providerId");
const { resolveRuntimeConfig } = require("../agents/providers/runtimeConfig");
const {
  resolveSessionId,
  normalizeSessionId,
  saveSessionSnapshot,
  loadSessionSnapshot,
} = require("./sessionStore");
const { createSkillsCapability } = require("../agents/capabilities/skills");
const skillContextSource = createSkillsCapability().contextSources[0];
const {
  assembleModelContext,
  applyContextSideEffects,
  ensureProjectSnapshot,
  recordToolCallInSession,
  commitAfterSegmentEnd,
} = require("./context/assembler");
const { appendTurnMessages } = require("./conversation/sessionJournal");
const { loadTranscript, transcriptEventsToMessages } = require("./context/transcript");
const { buildLayeredSystemPrompt } = require("./context/promptLayers");
const {
  createProjectPreflightContextV2,
} = require("./context/projectSnapshot");
const {
  ensureTaskContract,
  ensureStateEpoch,
  parseStructuredSideEffects,
  patchTaskContractFromUserMessage,
} = require("./context/stateCommit");
const { applyWorkingSetPlan } = require("./context/workingSet");
const {
  normalizePlanGraphCommand,
  runPlanGraphCommand,
} = require("./context/planGraphService");
const {
  shouldFrameAsUserReminder,
  buildContinuationUserPrompt,
  clearUserPrompts,
} = require("./context/userNudge");
const { hasPendingUserInteraction } = require("./context/userInteraction");
const {
  runUbusCommand,
  parseBusCheckOutput,
  extractBusMessageTask,
  runShellCapture,
  stripAnsi,
  busCheckOutputIndicatesPending,
  resolvePendingQueueFile,
  resolveUfooProjectRoot,
  countPendingQueueLines,
  getPendingBusCount,
  drainJsonlFile,
  extractTaskFromBusEvent,
  shouldAutoConsumeBus,
} = require("./busConsumer");
const {
  runUcodeCoreAgent,
  runSingleCommand,
  extractAgentNickname,
  parseAgentArgs,
} = require("./repl");

function ensureContextSessionState(state = {}) {
  if (!Array.isArray(state.workingSet)) state.workingSet = [];
  if (!state.executionState || typeof state.executionState !== "object") {
    const { emptyExecutionState } = require("./context/executionSegment");
    state.executionState = emptyExecutionState();
  }
  if (typeof state.executionState.planMode !== "boolean") {
    state.executionState.planMode = false;
  }
  if (!Array.isArray(state.executionState.pendingUserPrompts)) {
    state.executionState.pendingUserPrompts = [];
  }
  if (!state.executionState.planGraph || typeof state.executionState.planGraph !== "object") {
    state.executionState.planGraph = require("./context/planGraphService").emptyPlanGraphState();
  }
  require("./context/planProjection").ensurePlanUiState(state.executionState);
  if (!state.contextPolicy || typeof state.contextPolicy !== "object") {
    state.contextPolicy = {};
  }
  if (!Number.isFinite(state.toolCallsSinceCommit)) state.toolCallsSinceCommit = 0;
  ensureStateEpoch(state);
  return state;
}

function buildSkillBodyBlocks(skillInjections = {}) {
  const blocks = Array.isArray(skillInjections.blocks) ? skillInjections.blocks : [];
  return blocks.map((block) => {
    const text = String(block || "");
    if (text.includes("<active_skill>")) return text;
    return text.replace(/^<skill>/, "<active_skill>").replace(/<\/skill>/, "</active_skill>");
  });
}

async function runPlanGraphSteps({
  command = null,
  segment = null,
  workspaceRoot = process.cwd(),
  sessionId = "",
  state = {},
  pushToolLog = () => null,
} = {}) {
  if (!state.executionState || typeof state.executionState !== "object") {
    state.executionState = require("./context/executionSegment").emptyExecutionState();
  }

  const normalized = command
    || (segment ? normalizePlanGraphCommand(segment) : null);
  if (!normalized) {
    return { ok: false, error: "missing plan_graph command" };
  }

  const result = runPlanGraphCommand(normalized, {
    executionState: state.executionState,
    autoAdvance: true,
    parallel: true,
    runTool: ({ node, args, tool, stepId }) => {
      pushToolLog({
        tool,
        phase: "start",
        args,
        error: "",
        origin: {
          kind: "plan_graph",
          graphRevision: Number(state.executionState.planGraph && state.executionState.planGraph.revision) || 0,
          nodeId: stepId || (node && node.id) || "",
        },
      });
      const { runToolCall: dispatchToolCall } = require("./dispatch");
      const { persistToolResultToContext } = require("./context/assembler");
      const toolResult = dispatchToolCall(
        { tool, args },
        { workspaceRoot, cwd: workspaceRoot, sessionId },
      );
      if (!toolResult || toolResult.ok === false) {
        pushToolLog({
          tool,
          phase: "error",
          args,
          error: String((toolResult && toolResult.error) || "tool failed"),
          origin: {
            kind: "plan_graph",
            nodeId: stepId || (node && node.id) || "",
          },
        });
        return toolResult;
      }
      const persisted = persistToolResultToContext({
        workspaceRoot,
        sessionId,
        tool,
        args,
        rawResult: toolResult,
      });
      recordToolCallInSession(state, persisted, workspaceRoot);
      const plan = require("./context/workingSet").defaultContextPlanFromToolEvent(
        tool,
        persisted.artifactId || (persisted.modelPayload && persisted.modelPayload.artifactId),
        args,
      );
      if (plan) state.workingSet = applyWorkingSetPlan(state.workingSet, plan, state);
      if ((tool === "write" || tool === "edit") && args && args.path) {
        const filePath = String(args.path);
        const files = Array.isArray(state.executionState.modifiedFiles)
          ? state.executionState.modifiedFiles.slice()
          : [];
        if (!files.includes(filePath)) files.push(filePath);
        state.executionState.modifiedFiles = files;
      }
      return {
        ...(persisted.modelPayload || toolResult),
        origin: {
          kind: "plan_graph",
          graphRevision: Number(state.executionState.planGraph && state.executionState.planGraph.revision) || 0,
          nodeId: stepId || (node && node.id) || "",
        },
      };
    },
  });

  state.executionState = result.executionState || state.executionState;
  commitAfterSegmentEnd(state, {
    ok: result.status === "accepted",
    segmentId: result.graphId || "",
    error: result.status === "accepted" ? "" : "plan_graph rejected",
    stoppedAt: result.stoppedAt || "",
  }, workspaceRoot);
  return {
    ok: result.status === "accepted",
    graphId: result.graphId || "",
    error: result.status === "accepted"
      ? ""
      : (Array.isArray(result.errors) ? result.errors.map((e) => e.message || e.code).join("; ") : "plan_graph rejected"),
    stoppedAt: result.stoppedAt || "",
    modelPayload: result.modelPayload || result,
  };
}

async function runExecutionSegmentSteps({
  segment = {},
  workspaceRoot = process.cwd(),
  sessionId = "",
  state = {},
  pushToolLog = () => null,
} = {}) {
  return runPlanGraphSteps({
    command: normalizePlanGraphCommand(segment) || normalizePlanGraphCommand({
      type: "execution_segment",
      ...segment,
    }),
    workspaceRoot,
    sessionId,
    state,
    pushToolLog,
  });
}


function readTextOrFile(value = "") {
  const raw = String(value || "").trim();
  if (!raw) return "";
  // Only read from disk when the value clearly looks like a path; otherwise a
  // prompt that happens to match an existing file would be silently replaced
  // by that file's contents.
  const looksLikePath = !/[\r\n]/.test(raw)
    && (raw.startsWith("./") || raw.startsWith("/") || raw.startsWith("~")
      || /\.(?:md|txt)$/i.test(raw));
  if (looksLikePath) {
    try {
      if (fs.existsSync(raw)) return String(fs.readFileSync(raw, "utf8") || "");
    } catch {
      // ignore
    }
  }
  return raw;
}

function resolveUcodeProviderModel({
  workspaceRoot = process.cwd(),
  provider = "",
  model = "",
} = {}) {
  const root = path.resolve(workspaceRoot || process.cwd());
  const config = loadConfig(root);
  const fallbackProviderFromAgent = resolvePlannerProvider(String(config.agentProvider || "").trim());
  const explicitProvider = String(
    provider
      || process.env.UFOO_UCODE_PROVIDER
      || config.ucodeProvider
      || ""
  ).trim();
  const resolvedProvider = resolvePlannerProvider(explicitProvider || fallbackProviderFromAgent);
  if (resolvedProvider === "agy") {
    const runtime = resolveRuntimeConfig({ workspaceRoot: root, provider: resolvedProvider, model });
    return { provider: runtime.provider, model: runtime.model };
  }
  const configuredModel = sameModelProvider(config.ucodeProvider || config.agentProvider, resolvedProvider)
    ? (config.ucodeModel || config.agentModel)
    : "";
  const resolvedModel = String(
    model
      || process.env.UFOO_UCODE_MODEL
      || configuredModel
      || defaultAgentModelForProvider(resolvedProvider)
  ).trim();
  return {
    provider: resolvedProvider,
    model: resolvedModel || "default",
  };
}

function clampContext(text = "", maxChars = 32000) {
  const value = String(text || "");
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n...[truncated]`;
}

function resolvePlannerProvider(value = "") {
  const text = String(value || "").trim().toLowerCase();
  if (!text) return "";
  // Keep the gateway selection until runtimeConfig resolves its URL and credentials.
  if (text === "custom") return text;
  return normalizeNativeProvider(text);
}

function extractJsonSummary(text = "") {
  const raw = String(text || "").trim();
  if (!raw) return "";
  const direct = (() => {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  })();
  if (direct && typeof direct === "object") {
    if (typeof direct.summary === "string" && direct.summary.trim()) return direct.summary.trim();
    if (typeof direct.reply === "string" && direct.reply.trim()) return direct.reply.trim();
  }
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.summary === "string" && parsed.summary.trim()) return parsed.summary.trim();
        if (typeof parsed.reply === "string" && parsed.reply.trim()) return parsed.reply.trim();
      }
    } catch {
      // keep scanning
    }
  }
  return raw;
}

function isCliTimeoutError(message = "") {
  const text = String(message || "").toLowerCase();
  return text.includes("cli timeout");
}

function isCliCancelledError(message = "") {
  const text = String(message || "").toLowerCase();
  return text.includes("cli cancelled")
    || text.includes("cancelled")
    || text.includes("canceled")
    || text.includes("aborted")
    || text.includes("cancellation");
}

function computeExtendedTimeout(baseTimeoutMs) {
  const base = Number.isFinite(baseTimeoutMs) ? Math.max(1000, Math.floor(baseTimeoutMs)) : 43200000;
  return Math.min(43200000, Math.max(base * 2, base + 120000));
}

function enrichNativeError(errorMessage = "") {
  const text = String(errorMessage || "").trim();
  if (!text) return "nl task failed";

  const lower = text.toLowerCase();
  if (
    lower.includes("fetch failed")
    || lower.includes("enotfound")
    || lower.includes("econnrefused")
    || lower.includes("network error")
    || lower.includes("other side closed")
  ) {
    return `${text}. Network connection to provider failed. Check VPN/proxy/network and verify endpoint/key via /settings ucode show.`;
  }
  if (lower.includes("model is not configured")) {
    return `${text}. Configure ucode with /settings ucode set provider=openai model=<id> key=<apiKey> [url=<baseUrl>]`;
  }
  if (lower.includes("baseurl is not configured")) {
    return `${text}. Configure endpoint with /settings ucode set url=<baseUrl> (and key/model if missing).`;
  }
  if (
    /provider request failed \((401|403)\)/i.test(text)
    || lower.includes("unauthorized")
    || lower.includes("invalid api key")
  ) {
    return `${text}. Check provider/url/key via /settings ucode show.`;
  }
  if (lower.includes("cli timeout")) {
    return `${text}. Task budget exceeded; raise it with --timeout-ms or UFOO_UCODE_TASK_TIMEOUT_MS.`;
  }
  return text;
}

function normalizeToolLogEvent(event = {}) {
  if (!event || typeof event !== "object") return null;
  const tool = String(event.tool || event.name || "").trim().toLowerCase();
  if (!tool) return null;
  if (tool !== "read" && tool !== "write" && tool !== "edit" && tool !== "bash" && tool !== "artifact_read" && tool !== "recall_turn") return null;
  const phase = String(event.phase || "update").trim().toLowerCase();
  const normalizedPhase = phase === "error" ? "error" : (phase === "start" ? "start" : "");
  if (!normalizedPhase) return null;
  const rawArgs = event.args && typeof event.args === "object" ? event.args : {};
  const args = { ...rawArgs };
  const error = String(event.error || "").trim();
  return {
    type: "tool",
    tool,
    ...(event.logicalName && { logicalName: event.logicalName }),
    phase: normalizedPhase,
    args,
    error,
  };
}

function createToolLogCollector(logs = [], onToolLog = null) {
  const list = Array.isArray(logs) ? logs : [];
  const callback = typeof onToolLog === "function" ? onToolLog : null;

  return (event = {}) => {
    const log = normalizeToolLogEvent(event);
    if (!log) return null;
    list.push(log);
    if (callback) {
      try {
        callback(log);
      } catch {
        // ignore callback failures
      }
    }
    return log;
  };
}

function pushSkillWarning(logs = [], onToolLog = null, warning = "") {
  const text = String(warning || "").trim();
  if (!text) return null;
  const entry = {
    type: "skills",
    phase: "warning",
    message: text,
    error: text,
  };
  if (Array.isArray(logs)) logs.push(entry);
  if (typeof onToolLog === "function") {
    try {
      onToolLog(entry);
    } catch {
      // ignore callback failures
    }
  }
  return entry;
}

function stripSkillBlocksFromText(value = "") {
  return String(value || "")
    .replace(/<(?:active_)?skill>\s*[\s\S]*?<\/(?:active_)?skill>\s*/gi, "")
    .trim();
}

function stripSkillBlocksFromMessages(messages = []) {
  if (!Array.isArray(messages)) return [];
  return messages.map((message) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) return message;
    if (typeof message.content === "string") {
      return {
        ...message,
        content: stripSkillBlocksFromText(message.content),
      };
    }
    if (Array.isArray(message.content)) {
      return {
        ...message,
        content: message.content.map((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return item;
          if (typeof item.text === "string") {
            return {
              ...item,
              text: stripSkillBlocksFromText(item.text),
            };
          }
          return item;
        }),
      };
    }
    return message;
  });
}

function isProjectAnalysisTask(task = "") {
  const text = String(task || "").trim().toLowerCase();
  if (!text) return false;
  return /(?:analy[sz]e|analysis|review|audit|status|architecture|codebase|repo|project|现状|架构|审查|分析|项目|代码库)/i.test(text);
}

function buildNlFallbackSummary(logs = []) {
  const list = Array.isArray(logs) ? logs : [];
  const started = list.filter((entry) => entry && entry.phase === "start").length;
  const failed = list.filter((entry) => entry && entry.phase === "error").length;

  if (started > 0 || failed > 0) {
    const parts = [`${started} tool step${started === 1 ? "" : "s"} started`];
    if (failed > 0) parts.push(`${failed} failed`);
    return `Done (${parts.join(", ")}).`;
  }
  if (list.length > 0) {
    return `Done (${list.length} tool events).`;
  }
  return "Done (no model text response).";
}

function commitConversationOutput(state, workspaceRoot, turnId, update = {}) {
  const items = Array.isArray(update.turnItems) ? update.turnItems : [];
  const appended = appendTurnMessages(workspaceRoot, state.sessionId, turnId, items, { scope: "output" });
  if (!appended.ok) throw Object.assign(new Error(`failed to persist conversation output: ${appended.error}`), { code: "conversation_persistence_failed" });
  if (update.executionState) state.executionState = update.executionState;
  const transcript = loadTranscript(workspaceRoot, state.sessionId);
  state.transcriptEvents = transcript.events;
  state.nlMessages = stripSkillBlocksFromMessages(transcriptEventsToMessages(transcript.events, { preferArtifact: true }));
  const saved = persistSessionState(state);
  if (saved?.ok === false) throw Object.assign(new Error(`failed to persist session progress: ${saved.error}`), { code: "conversation_persistence_failed" });
}

// Close the deferred call when a Mission invalidates the assignment. Persist
// cancellation without answering the question or invoking the model.
function dismissWorkerQuestion(state, executionId) {
  const pending = state.executionState?.pendingUserInteraction;
  if (!executionId || pending?.workerAssignment?.executionId !== executionId) return false;
  const turnItems = [];
  if (pending.resume?.call) {
    const { appendAnswerToolResult } = require("./nativeRunner");
    const result = appendAnswerToolResult(turnItems, pending.resume, {
      cancelled: true, reason: "Assignment is no longer current. No user answer was supplied.",
    });
    if (!result.ok) throw new Error(result.error);
  }
  commitConversationOutput(state, state.workspaceRoot, "cancel-" + executionId, {
    turnItems, executionState: { ...state.executionState, pendingUserInteraction: null },
  });
  return true;
}

function inputFiles(text, options) {
  // The worker host distinguishes manual UI input from the bus envelope.
  if (options.userFilePaths) return options.userFilePaths;
  const ctx = options.runtimeContext || {};
  if (ctx.managedStep || (ctx.requestKind ? ctx.requestKind !== "user" : ctx.taskRunId)) return [];
  return explicitFilePaths(text);
}

async function runNaturalLanguageTask(task = "", state = {}, options = {}) {
  const taskText = String(task || "").trim();
  if (!taskText) {
    return {
      ok: false,
      summary: "",
      artifacts: [],
      logs: [],
      error: "empty task",
      metrics: {},
      streamed: false,
      streamLastChar: "",
    };
  }

  const provider = resolvePlannerProvider(
    state.provider || process.env.UFOO_UCODE_PROVIDER || ""
  );
  const model = String(state.model || process.env.UFOO_UCODE_MODEL || "").trim();
  const timeoutMs = resolveNlTaskTimeoutMs(state.timeoutMs);
  let streamed = false;
  let streamLastChar = "";
  let toolEventsThisAttempt = 0;
  const onDelta = typeof options.onDelta === "function"
    ? options.onDelta
    : null;
  const logs = [];
  const onToolLog = typeof options.onToolLog === "function"
    ? options.onToolLog
    : null;
  const pushToolLog = createToolLogCollector(logs, onToolLog);

  // Structural / explicit upgrade to decomposed runner (not keyword "fix").
  const { shouldUpgradeToDecomposition } = require("./taskRoute");
  const routeDecision = shouldUpgradeToDecomposition(taskText, {
    // The controller already decomposed this work. Handoff bullets, checks
    // and bootstrap procedures are not additional coding objectives.
    disableDecomposition: options.disableDecomposition
      || (options.runtimeContext?.requestKind === "worker-task" && options.forceDecomposition !== true),
    forceDecomposition: options.forceDecomposition,
    forceDirect: options.forceDirect,
    failureCount: options.failureCount,
    modelRequestedUpgrade: options.modelRequestedUpgrade,
    hasPlanGraph: Boolean(
      state.executionState
      && state.executionState.planGraph
      && state.executionState.planGraph.graphId
    ),
  });
  const useDecomposition = Boolean(routeDecision.upgrade);
  state.lastRouteDecision = routeDecision;
  const analysisTask = isProjectAnalysisTask(taskText);
  const workspaceRoot = String(state.workspaceRoot || process.cwd());
  ensureContextSessionState(state);
  state.sessionId = resolveSessionId(state.sessionId);

  let projectSnapshot = state.projectSnapshot || null;
  if (analysisTask) {
    projectSnapshot = createProjectPreflightContextV2({
      workspaceRoot,
      sessionId: String(state.sessionId || ""),
      pushToolLog,
      existingSnapshot: state.projectSnapshot,
    });
    state.projectSnapshot = projectSnapshot;
  } else {
    projectSnapshot = ensureProjectSnapshot(state, workspaceRoot);
  }

  ensureTaskContract(state, taskText);
  if (options.runtimeContext?.requestKind !== "system_wake" && !shouldFrameAsUserReminder(state.executionState)) {
    state.taskContract = patchTaskContractFromUserMessage(state.taskContract, taskText);
  }

  const taskPrompt = analysisTask
    ? `${taskText}\n\nAnalysis requirements:\n- Inspect repository evidence before concluding.\n- Cite concrete file observations.\n- Keep findings concise and actionable.`
    : taskText;
  const skillInjections = skillContextSource({
    prompt: taskPrompt,
    workspaceRoot,
    sessionId: String(state.sessionId || ""),
    persistBodies: true,
    useActiveSkillTag: true,
  });
  for (const warning of skillInjections.warnings || []) {
    pushSkillWarning(logs, onToolLog, warning);
  }
  if (Array.isArray(skillInjections.activeSkills) && skillInjections.activeSkills.length > 0) {
    state.activeSkills = skillInjections.activeSkills;
  }
  const skillBodyBlocks = buildSkillBodyBlocks(skillInjections);
  // Skill body goes into turnDynamic (system layered prompt) to avoid
  // double injection and mixed system/user privilege semantics.
  let effectiveTaskPrompt = taskPrompt;
  if (shouldFrameAsUserReminder(state.executionState)) {
    effectiveTaskPrompt = buildContinuationUserPrompt(effectiveTaskPrompt, state.executionState);
  }

  const assembled = assembleModelContext(state, {
    workspaceRoot,
    model,
    provider,
    turnDynamic: skillBodyBlocks.join("\n\n"),
    latestUserMessage: effectiveTaskPrompt,
    requestKind: options.runtimeContext?.requestKind,
    managedStep: options.runtimeContext?.managedStep,
  });
  const systemContext = assembled.systemPrompt;
  state.summary = assembled.summary || state.summary;
  const turnId = `turn_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
  const inputAppend = appendTurnMessages(
    workspaceRoot,
    String(state.sessionId || ""),
    turnId,
    [{ role: "user", content: taskText }],
    { scope: "input" },
  );
  if (!inputAppend.ok) {
    return {
      ok: false,
      summary: "",
      artifacts: [],
      logs: logs.slice(),
      error: `failed to persist conversation input: ${inputAppend.error}`,
      metrics: {},
      streamed: false,
      streamLastChar: "",
    };
  }

  const onStream = onDelta
    ? (delta) => {
      const text = String(delta || "");
      if (!text) return;
      streamed = true;
      streamLastChar = text.slice(-1);
      try {
        onDelta(text);
      } catch {
        // ignore stream callback failures
      }
    }
    : null;
  const runNativeAgentImpl = typeof options.runNativeAgentImpl === "function"
    ? options.runNativeAgentImpl
    : runNativeAgentTask;
  const onPhase = typeof options.onPhase === "function" ? options.onPhase : null;
  const onThinkingDelta = typeof options.onThinkingDelta === "function" ? options.onThinkingDelta : null;
  const onContextUsage = typeof options.onContextUsage === "function" ? options.onContextUsage : null;
  const applyContextMeter = (meter = null) => {
    if (!meter || typeof meter !== "object") return null;
    state.contextMeter = {
      usedTokens: Number(meter.usedTokens) || 0,
      limitTokens: Number(meter.limitTokens) || 0,
      model: String(meter.model || state.model || "").trim(),
      label: String(meter.label || "").trim(),
      updatedAt: String(meter.updatedAt || "").trim() || new Date().toISOString(),
    };
    if (typeof onContextUsage === "function") {
      try { onContextUsage(state.contextMeter); } catch { /* ignore */ }
    }
    return state.contextMeter;
  };
  const taskDeadlineMs = Date.now() + timeoutMs;
  const invokeNative = (sessionIdValue = "", timeoutOverrideMs = timeoutMs) => {
    toolEventsThisAttempt = 0;
    const historyMessages = assembled.messages;
    return runNativeAgentImpl({
      runtimeHooks: state.runtimeHooks,
      workspaceRoot,
      provider,
      model,
      permissionMode: state.permissionMode || "",
      authorizeTool: options.authorizeTool || state.authorizeTool || null,
      prompt: effectiveTaskPrompt,
      userFilePaths: inputFiles(taskText, options),
      ...(Array.isArray(options.attachments) && options.attachments.length > 0
        ? { attachments: options.attachments }
        : {}),
      systemPrompt: systemContext,
      systemBlocks: assembled.systemBlocks || null,
      messages: historyMessages,
      sessionId: String(sessionIdValue || state.sessionId || ""),
      timeoutMs: timeoutOverrideMs,
      taskDeadlineMs,
      maxToolCalls: state.maxToolCalls,
      onStreamDelta: onStream,
      onThinkingDelta,
      onPhase,
      onContextUsage: applyContextMeter,
      executionState: state.executionState || null,
      onArtifactPersisted: (persisted) => recordToolCallInSession(
        state,
        persisted,
        workspaceRoot,
      ),
      onConversationUpdate: (update) => commitConversationOutput(state, workspaceRoot, turnId, update),
      contextPolicy: state.contextPolicy || {},
      logicalTurnId: turnId,
      runtimeContext: options.runtimeContext || {},
      stepInput: options.stepInput,
      onRuntimeEvent: options.onRuntimeEvent,
      onToolEvent: (event) => {
        toolEventsThisAttempt += 1;
        pushToolLog(event);
        if (typeof options.onToolEvent === "function") options.onToolEvent(event);
      },
      signal: options.signal,
    });
  };

  let decomposedAssignment;
  let groupStatus = "failed";
  try {
    let cliRes;

    const requestedPlan = normalizePlanGraphCommand(
      options.executionSegment || options.nextSegment || options.planGraph || null,
    );
    if (requestedPlan) {
      const planResult = await runPlanGraphSteps({
        command: requestedPlan,
        workspaceRoot,
        sessionId: String(state.sessionId || ""),
        state,
        pushToolLog,
      });
      if (!planResult.ok) {
        return {
          ok: false,
          summary: "",
          artifacts: [],
          logs: logs.slice(),
          error: planResult.error,
          metrics: {},
          streamed: false,
          streamLastChar: "",
        };
      }
    }

    // Use decomposed runner for bug fix tasks
    if (useDecomposition) {
      const parent = options.runtimeContext || {};
      const runId = parent.taskRunId || turnId;
      decomposedAssignment = { ...parent, taskRunId: runId, taskId: parent.taskId || runId,
        requestKind: parent.requestKind || "user" };
      const decomposedResult = await runDecomposedTask({
        task: effectiveTaskPrompt,
        userFilePaths: inputFiles(taskText, options),
        timeoutMs,
        onProgress: options.onProgress,
        onToolEvent: (event) => {
          pushToolLog(event);
          if (typeof options.onToolEvent === "function") options.onToolEvent(event);
        },
        signal: options.signal,
        workspaceRoot,
        provider,
        model,
        systemPrompt: systemContext,
        messages: Array.isArray(state.nlMessages) ? state.nlMessages : [],
        sessionId: String(state.sessionId || ""),
        state,
        systemBlocks: assembled.systemBlocks || null,
        runtimeContext: decomposedAssignment,
        stepInput: options.stepInput,
        onRuntimeEvent: options.onRuntimeEvent,
        onConversationUpdate: (update) => commitConversationOutput(state, workspaceRoot, turnId, update),
        onStreamDelta: onStream,
        onThinkingDelta,
        onPhase,
        onContextUsage: applyContextMeter,
        contextPolicy: state.contextPolicy || {},
        authorizeTool: options.authorizeTool || state.authorizeTool || null,
      });

      if (decomposedResult.ok) {
        cliRes = {
          ok: true,
          output: decomposedResult.summary,
          finalText: decomposedResult.finalText,
          sessionId: state.sessionId,
          turnItems: decomposedResult.turnItems,
          executionState: decomposedResult.executionState || null,
          waitingUserInteraction: Boolean(decomposedResult.waitingUserInteraction),
          interactionId: decomposedResult.interactionId || "",
          logicalTurnId: decomposedResult.logicalTurnId || "",
          historyOffset: Number.isInteger(decomposedResult.historyOffset) ? decomposedResult.historyOffset : null,
          streamed: Boolean(decomposedResult.streamed),
          usage: decomposedResult.usage || null,
          contextMeter: decomposedResult.contextMeter || null,
        };
      } else {
        cliRes = {
          ok: false,
          error: decomposedResult.error,
          turnItems: decomposedResult.turnItems,
        };
      }
    } else {
      // Original single-step execution
      cliRes = await invokeNative(String(state.sessionId || ""));

      if (!cliRes || cliRes.ok === false) {
        const errMsg = String((cliRes && cliRes.error) || "");
        // Whole-invocation retry is safe only before any execution or output.
        // A committed assistant message must keep its existing journal indices.
        const hasProgress = streamed || cliRes?.streamed || Boolean(String(cliRes?.output || "").trim())
          || Boolean(cliRes?.turnItems?.length);
        if (isCliTimeoutError(errMsg) && toolEventsThisAttempt === 0 && !hasProgress) {
          const extendedTimeoutMs = computeExtendedTimeout(timeoutMs);
          cliRes = await invokeNative(String(state.sessionId || ""), extendedTimeoutMs);
        }
      }
    }

    const outputItems = cliRes && Array.isArray(cliRes.turnItems) ? cliRes.turnItems : [];
    if (outputItems.length > 0) {
      const outputAppend = appendTurnMessages(
        workspaceRoot,
        String(state.sessionId || ""),
        turnId,
        outputItems,
        { scope: "output" },
      );
      if (!outputAppend.ok) {
        return {
          ok: false,
          summary: "",
          artifacts: [],
          logs: logs.slice(),
          error: `failed to persist conversation output: ${outputAppend.error}`,
          metrics: {},
          streamed: Boolean(streamed || (cliRes && cliRes.streamed)),
          streamLastChar,
        };
      }
    }
    const transcript = loadTranscript(workspaceRoot, String(state.sessionId || ""));
    state.transcriptEvents = transcript.events;
    state.nlMessages = stripSkillBlocksFromMessages(
      transcriptEventsToMessages(transcript.events, { preferArtifact: true }),
    );

    // The turn coordinator owns session identity. Providers/runners receive it
    // as correlation metadata but cannot redirect durable writes mid-turn.
    if (cliRes && cliRes.executionState && typeof cliRes.executionState === "object") {
      // Preserve planMode if the runner returned a fresh empty state without it.
      const priorPlanMode = Boolean(state.executionState && state.executionState.planMode);
      const priorSource = state.executionState && state.executionState.planModeSource
        ? String(state.executionState.planModeSource)
        : "";
      state.executionState = cliRes.executionState;
      if (typeof state.executionState.planMode !== "boolean") {
        state.executionState.planMode = priorPlanMode;
      }
      if (state.executionState.planMode && !state.executionState.planModeSource && priorSource) {
        state.executionState.planModeSource = priorSource;
      }
    }
    if (!cliRes || cliRes.ok === false) {
      const errMsg = String((cliRes && cliRes.error) || "");
      if (isCliCancelledError(errMsg)) groupStatus = "cancelled";
      if (isCliCancelledError(errMsg) && state.executionState) {
        clearUserPrompts(state.executionState);
      }
      return {
        ok: false,
        summary: "",
        artifacts: [],
        logs: logs.slice(),
        error: enrichNativeError(errMsg),
        cancelled: isCliCancelledError(errMsg),
        metrics: {},
        streamed: Boolean(streamed || (cliRes && cliRes.streamed)),
        streamLastChar,
      };
    }
    const normalized = String(cliRes.output || "").trim();
    const sideEffects = parseStructuredSideEffects(normalized);
    if (sideEffects) {
      applyContextSideEffects(state, sideEffects);
      const planCommand = normalizePlanGraphCommand(sideEffects);
      if (planCommand) {
        await runPlanGraphSteps({
          command: planCommand,
          workspaceRoot,
          sessionId: String(state.sessionId || ""),
          state,
          pushToolLog,
        });
      }
    }
    const summary = extractJsonSummary(normalized);
    const resolvedSummary = String(summary || "").trim() || buildNlFallbackSummary(logs);
    const artifactIds = Array.isArray(state.workingSet)
      ? state.workingSet.map((entry) => entry.artifactId).filter(Boolean)
      : [];
    if (cliRes && cliRes.contextMeter) {
      applyContextMeter(cliRes.contextMeter);
    }
    if ((cliRes && cliRes.waitingUserInteraction) || hasPendingUserInteraction(state.executionState)) {
      groupStatus = "waiting_user";
      state.pendingLogicalTurnId = String((cliRes && cliRes.logicalTurnId) || turnId).trim();
      state.pendingTurnHistoryOffset = Number.isInteger(cliRes && cliRes.historyOffset)
        ? cliRes.historyOffset
        : (Array.isArray(assembled.messages)
          ? assembled.messages.filter((m) => m && m.role !== "system").length
          : 0);
      return {
        ok: true,
        summary: resolvedSummary || "Waiting for your reply",
        finalText: typeof cliRes.finalText === "string" ? extractJsonSummary(cliRes.finalText) : undefined,
        artifacts: artifactIds,
        logs: logs.slice(),
        error: "",
        metrics: {},
        streamed: Boolean(streamed || cliRes.streamed),
        streamLastChar,
        waitingUserInteraction: true,
        interactionId: cliRes.interactionId || "",
        contextMeter: state.contextMeter || null,
        usage: cliRes.usage || null,
      };
    }
    state.pendingLogicalTurnId = "";
    state.pendingTurnHistoryOffset = null;
    groupStatus = "completed";
    return {
      ok: true,
      summary: resolvedSummary,
      finalText: typeof cliRes.finalText === "string" ? extractJsonSummary(cliRes.finalText) : undefined,
      artifacts: artifactIds,
      logs: logs.slice(),
      error: "",
      metrics: {},
      streamed: Boolean(streamed || cliRes.streamed),
      streamLastChar,
      contextMeter: state.contextMeter || null,
      usage: cliRes.usage || null,
    };
  } catch (err) {
    return {
      ok: false,
      summary: "",
      artifacts: [],
      logs: logs.slice(),
      error: enrichNativeError(err && err.message ? err.message : "nl task failed"),
      cancelled: isCliCancelledError(err && err.message ? err.message : ""),
      metrics: {},
      streamed,
      streamLastChar,
    };
  } finally {
    // A successful segment can still be followed by a failed output commit.
    // Only the coordinator knows the outcome of the enclosing execution.
    if (decomposedAssignment) {
      try {
        const { createRuntimeStore } = require("../agents/runtime/context/runtimeStore");
        const { normalizeTraceContext } = require("../agents/runtime/protocol/traceContext");
        const { redactSecrets } = require("../runtime/privacy/redactor");
        const journal = createRuntimeStore({ workspaceRoot, namespace: "ucode", sessionId: state.sessionId, redact: redactSecrets });
        if (fs.existsSync(journal.journal)) journal.append({
          type: "harness.settled", sessionId: state.sessionId, ...normalizeTraceContext(decomposedAssignment),
          agentId: process.env.UFOO_SUBSCRIBER_ID || "ucode",
          status: options.signal?.aborted ? "cancelled" : groupStatus,
        });
      } catch { /* an observation failure cannot change the task result */ }
    }
  }
}

function formatNlResult(result, asJson = false) {
  if (asJson) {
    return JSON.stringify(result && typeof result === "object" ? result : {
      ok: false,
      summary: "",
      artifacts: [],
      logs: [],
      error: "invalid nl result",
      metrics: {},
    });
  }
  if (result && result.cancelled) {
    return "Cancelled.";
  }
  if (!result || result.ok === false) {
    return `Error: ${(result && result.error) || "task failed"}`;
  }
  const summary = String(result.summary || "").trim();
  if (summary) return summary;
  const artifacts = Array.isArray(result.artifacts) ? result.artifacts.filter(Boolean) : [];
  if (artifacts.length > 0) return artifacts.join("\n");
  return buildNlFallbackSummary(result && Array.isArray(result.logs) ? result.logs : []);
}

function buildNlContext({
  appendSystemPrompt = "",
  systemPrompt = "",
  workspaceRoot = "",
  model = "",
  provider = "",
} = {}) {
  // Legacy override: if caller passes a raw systemPrompt string/file, honor it
  const override = readTextOrFile(systemPrompt);
  if (override) return clampContext(override);

  // Resolve append from args or env
  const append = readTextOrFile(appendSystemPrompt)
    || readTextOrFile(process.env.UFOO_UCODE_APPEND_SYSTEM_PROMPT)
    || readTextOrFile(process.env.UFOO_UCODE_BOOTSTRAP_FILE)
    || readTextOrFile(process.env.UFOO_UCODE_PROMPT_FILE)
    || "";

  return clampContext(resolveWireSystemPrompt({
    workspaceRoot: workspaceRoot || process.cwd(),
    model,
    provider,
    appendSystemPrompt: append,
  }));
}

/**
 * Single wire entry for system prompt assembly (layered Context Manager).
 */
function resolveWireSystemPrompt({
  workspaceRoot = process.cwd(),
  model = "",
  provider = "",
  appendSystemPrompt = "",
  overrideSystemPrompt = "",
  epochDynamic = "",
  turnDynamic = "",
  sessionStableExtras = "",
} = {}) {
  if (overrideSystemPrompt) return String(overrideSystemPrompt);

  return buildLayeredSystemPrompt({
    workspaceRoot,
    model,
    provider,
    appendSystemPrompt,
    epochDynamic,
    turnDynamic,
    sessionStableExtras,
  }).flatText;
}

function buildSessionSnapshotFromState(state = {}) {
  const source = state && typeof state === "object" ? state : {};
  return {
    sessionId: resolveSessionId(source.sessionId),
    workspaceRoot: String(source.workspaceRoot || process.cwd()).trim() || process.cwd(),
    provider: String(source.provider || "").trim(),
    model: String(source.model || "").trim(),
    context: String(source.context || ""),
    nlMessages: Array.isArray(source.nlMessages) ? source.nlMessages : [],
    createdAt: String(source.sessionCreatedAt || "").trim(),
    summary: String(source.summary || "").trim(),
    projectSnapshot: source.projectSnapshot && typeof source.projectSnapshot === "object"
      ? source.projectSnapshot
      : null,
    taskContract: source.taskContract && typeof source.taskContract === "object"
      ? source.taskContract
      : null,
    stateEpoch: source.stateEpoch && typeof source.stateEpoch === "object"
      ? source.stateEpoch
      : null,
    workingSet: Array.isArray(source.workingSet) ? source.workingSet : [],
    executionState: source.executionState && typeof source.executionState === "object"
      ? source.executionState
      : null,
    contextPolicy: source.contextPolicy && typeof source.contextPolicy === "object"
      ? source.contextPolicy
      : null,
    pendingLogicalTurnId: String(source.pendingLogicalTurnId || "").trim(),
    pendingTurnHistoryOffset: Number.isInteger(source.pendingTurnHistoryOffset)
      ? source.pendingTurnHistoryOffset
      : null,
    toolCallsSinceCommit: Number.isFinite(source.toolCallsSinceCommit)
      ? Math.max(0, Math.floor(source.toolCallsSinceCommit))
      : 0,
    activeSkills: Array.isArray(source.activeSkills) ? source.activeSkills : [],
    contextMeter: source.contextMeter && typeof source.contextMeter === "object"
      ? source.contextMeter
      : null,
  };
}

function persistSessionState(state = {}) {
  const snapshot = buildSessionSnapshotFromState(state);
  if (!state.sessionId && snapshot.sessionId) {
    state.sessionId = snapshot.sessionId;
  }
  // Skip writing sessions that carry no messages yet; otherwise every launch
  // (even an immediate quit) leaves an empty session file behind and the
  // sessions directory grows without bound.
  if (!Array.isArray(snapshot.nlMessages) || snapshot.nlMessages.length === 0) {
    return {
      ok: true,
      skipped: true,
      error: "",
      sessionId: snapshot.sessionId,
      filePath: "",
    };
  }
  const saved = saveSessionSnapshot(snapshot.workspaceRoot, snapshot);
  if (saved && saved.ok) {
    state.sessionId = saved.sessionId;
    const savedSnapshot = saved.snapshot && typeof saved.snapshot === "object"
      ? saved.snapshot
      : {};
    const createdAt = String(savedSnapshot.createdAt || "").trim();
    if (createdAt) {
      state.sessionCreatedAt = createdAt;
    }
  }
  return saved;
}

function resumeSessionState(state = {}, sessionId = "", workspaceRoot = (state && state.workspaceRoot) || process.cwd()) {
  const targetId = normalizeSessionId(sessionId);
  if (!targetId) {
    return {
      ok: false,
      error: "invalid session id",
      sessionId: "",
      restoredMessages: 0,
    };
  }

  const loaded = loadSessionSnapshot(workspaceRoot, targetId);
  if (!loaded || loaded.ok === false || !loaded.snapshot) {
    return {
      ok: false,
      error: String((loaded && loaded.error) || `session not found: ${targetId}`),
      sessionId: targetId,
      restoredMessages: 0,
    };
  }

  const snapshot = loaded.snapshot;
  state.sessionId = String(snapshot.sessionId || targetId);
  state.workspaceRoot = String(snapshot.workspaceRoot || workspaceRoot || process.cwd());
  state.provider = String(snapshot.provider || "");
  state.model = String(snapshot.model || "");
  state.context = String(snapshot.context || "");
  state.nlMessages = Array.isArray(snapshot.nlMessages) ? snapshot.nlMessages : [];
  state.sessionCreatedAt = String(snapshot.createdAt || "").trim();
  state.summary = String(snapshot.summary || "").trim();
  state.projectSnapshot = snapshot.projectSnapshot || null;
  state.taskContract = snapshot.taskContract || null;
  state.stateEpoch = snapshot.stateEpoch || null;
  state.workingSet = Array.isArray(snapshot.workingSet) ? snapshot.workingSet : [];
  state.executionState = snapshot.executionState || null;
  state.contextPolicy = snapshot.contextPolicy || null;
  state.pendingLogicalTurnId = String(snapshot.pendingLogicalTurnId || "").trim();
  state.pendingTurnHistoryOffset = Number.isInteger(snapshot.pendingTurnHistoryOffset)
    ? snapshot.pendingTurnHistoryOffset
    : null;
  state.toolCallsSinceCommit = Number.isFinite(snapshot.toolCallsSinceCommit)
    ? snapshot.toolCallsSinceCommit
    : 0;
  state.activeSkills = Array.isArray(snapshot.activeSkills) ? snapshot.activeSkills : [];
  state.contextMeter = snapshot.contextMeter && typeof snapshot.contextMeter === "object"
    ? snapshot.contextMeter
    : null;
  // A resume is a pure projection rebuild. Never reuse events belonging to
  // the session that happened to be active before /resume.
  state.transcriptEvents = [];
  ensureContextSessionState(state);
  const { ensureTranscript } = require("./context/assembler");
  ensureTranscript(state, state.workspaceRoot);
  if (Array.isArray(state.transcriptEvents) && state.transcriptEvents.length > 0) {
    const { transcriptEventsToMessages } = require("./context/transcript");
    state.nlMessages = transcriptEventsToMessages(state.transcriptEvents, { preferArtifact: true });
  }

  return {
    ok: true,
    error: "",
    sessionId: state.sessionId,
    restoredMessages: Array.isArray(state.nlMessages) ? state.nlMessages.length : 0,
  };
}

/**
 * Continue after TUI resolves approval/choice/chat.
 * ask_user: answer is written as the deferred tool_result (contiguous, no question echo).
 * checkpoint: short answer-only user message referencing interaction/node.
 */
async function resumeAfterUserInteraction(answerText = "", state = {}, options = {}) {
  ensureContextSessionState(state);
  state.sessionId = resolveSessionId(state.sessionId);
  const { resolveUserInteraction } = require("./context/userInteraction");
  const { appendAnswerToolResult } = require("./nativeRunner");
  const resolved = resolveUserInteraction(state.executionState, answerText);
  if (!resolved.ok) {
    return {
      ok: false,
      error: resolved.error || "failed to resolve user interaction",
      code: resolved.code || "",
      waitingUserInteraction: true,
    };
  }

  const logs = [];
  const pushToolLog = (event) => {
    try {
      logs.push(normalizeToolLogEvent(event));
    } catch { /* ignore */ }
  };

  let messages = Array.isArray(state.nlMessages) ? state.nlMessages.slice() : [];
  const inputStart = messages.length;
  if (resolved.continueMode === "tool_result" && resolved.resume && resolved.resume.call) {
    const appended = appendAnswerToolResult(messages, resolved.resume, resolved.answer);
    if (!appended.ok) {
      return { ok: false, error: appended.error || "failed to append answer tool_result" };
    }
  } else {
    // Checkpoint / non-tool path: answer-only contiguous user message (no question).
    messages.push({
      role: "user",
      content: JSON.stringify(resolved.answer),
    });
  }
  const workspaceRoot = state.workspaceRoot || process.cwd();
  const turnId = `turn_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
  const interactionItems = messages.slice(inputStart);
  const interactionAppend = appendTurnMessages(
    workspaceRoot,
    String(state.sessionId || ""),
    turnId,
    interactionItems,
    { scope: "interaction" },
  );
  if (!interactionAppend.ok) {
    return {
      ok: false,
      error: `failed to persist interaction answer: ${interactionAppend.error}`,
    };
  }
  let transcript = loadTranscript(workspaceRoot, String(state.sessionId || ""));
  state.transcriptEvents = transcript.events;
  state.nlMessages = stripSkillBlocksFromMessages(
    transcriptEventsToMessages(transcript.events, { preferArtifact: true }),
  );

  const assembled = assembleModelContext(state, {
    workspaceRoot,
    provider: state.provider,
    model: state.model,
    requestKind: options.runtimeContext?.requestKind,
    managedStep: options.runtimeContext?.managedStep,
  });
  const systemContext = assembled.systemPrompt || "";

  let streamLastChar = "";
  const onDelta = typeof options.onDelta === "function" ? options.onDelta : null;
  const trackingOnDelta = onDelta
    ? (delta) => {
      const text = String(delta || "");
      if (text) streamLastChar = text.slice(-1);
      return onDelta(delta);
    }
    : null;

  const logicalTurnId = String(state.pendingLogicalTurnId || turnId).trim();
  const cliRes = await runNativeAgentTask({
    runtimeHooks: state.runtimeHooks,
    workspaceRoot,
    provider: state.provider,
    model: state.model,
    permissionMode: state.permissionMode || "",
    authorizeTool: options.authorizeTool || state.authorizeTool || null,
    prompt: "",
    userFilePaths: inputFiles(answerText, options),
    systemPrompt: systemContext,
    systemBlocks: assembled.systemBlocks || null,
    messages,
    sessionId: String(state.sessionId || ""),
    onToolEvent: (event) => {
      pushToolLog(event);
      if (typeof options.onToolLog === "function") {
        const log = normalizeToolLogEvent(event);
        if (log) options.onToolLog(log);
      }
      if (typeof options.onToolEvent === "function") options.onToolEvent(event);
    },
    maxToolCalls: state.maxToolCalls,
    onStreamDelta: trackingOnDelta,
    contextPolicy: state.contextPolicy || {},
    logicalTurnId,
    historyOffset: Number.isInteger(state.pendingTurnHistoryOffset) ? state.pendingTurnHistoryOffset : null,
    runtimeContext: options.runtimeContext || {},
    stepInput: options.stepInput,
    onRuntimeEvent: options.onRuntimeEvent,
    onConversationUpdate: (update) => commitConversationOutput(state, workspaceRoot, turnId, update),
    onThinkingDelta: typeof options.onThinkingDelta === "function" ? options.onThinkingDelta : null,
    onPhase: typeof options.onPhase === "function" ? options.onPhase : null,
    onContextUsage: (meter) => {
      if (!meter || typeof meter !== "object") return;
      state.contextMeter = meter;
      if (typeof options.onContextUsage === "function") {
        try { options.onContextUsage(meter); } catch { /* ignore */ }
      }
    },
    executionState: state.executionState,
    signal: options.signal,
    resume: true,
  });

  if (cliRes && cliRes.waitingUserInteraction) {
    if (cliRes.logicalTurnId) state.pendingLogicalTurnId = String(cliRes.logicalTurnId).trim();
    if (Number.isInteger(cliRes.historyOffset)) state.pendingTurnHistoryOffset = cliRes.historyOffset;
  } else if (cliRes && !cliRes.waitingUserInteraction) {
    state.pendingLogicalTurnId = "";
    state.pendingTurnHistoryOffset = null;
  }
  if (cliRes && cliRes.executionState) {
    state.executionState = cliRes.executionState;
  }
  if (cliRes && Array.isArray(cliRes.turnItems) && cliRes.turnItems.length > 0) {
    const outputAppend = appendTurnMessages(
      workspaceRoot,
      String(state.sessionId || ""),
      turnId,
      cliRes.turnItems,
      { scope: "output" },
    );
    if (!outputAppend.ok) {
      return {
        ok: false,
        error: `failed to persist interaction output: ${outputAppend.error}`,
        logs,
        waitingUserInteraction: false,
        streamed: Boolean(cliRes.streamed),
        streamLastChar,
      };
    }
  }
  transcript = loadTranscript(workspaceRoot, String(state.sessionId || ""));
  state.transcriptEvents = transcript.events;
  state.nlMessages = stripSkillBlocksFromMessages(
    transcriptEventsToMessages(transcript.events, { preferArtifact: true }),
  );
  if (cliRes && cliRes.contextMeter) {
    state.contextMeter = cliRes.contextMeter;
  }

  if (!cliRes || cliRes.ok === false) {
    return {
      ok: false,
      error: (cliRes && cliRes.error) || "resume failed",
      logs,
      waitingUserInteraction: false,
      streamed: false,
      streamLastChar: "",
      contextMeter: state.contextMeter || null,
    };
  }

  if (cliRes.waitingUserInteraction) {
    return {
      ok: true,
      summary: "Waiting for your reply",
      logs,
      waitingUserInteraction: true,
      interactionId: cliRes.interactionId || "",
      streamed: Boolean(cliRes.streamed),
      streamLastChar,
      contextMeter: state.contextMeter || null,
    };
  }

  return {
    ok: true,
    summary: String(cliRes.output || "").trim() || "continued",
    finalText: typeof cliRes.finalText === "string" ? extractJsonSummary(cliRes.finalText) : undefined,
    logs,
    waitingUserInteraction: false,
    streamed: Boolean(cliRes.streamed),
    streamLastChar,
    contextMeter: state.contextMeter || null,
  };
}

module.exports = {
  runUcodeCoreAgent,
  runSingleCommand,
  runNaturalLanguageTask,
  resumeAfterUserInteraction,
  dismissWorkerQuestion,
  submitUserInteractionAnswer: (...args) => require("./protocol/suspension").submitUserInteractionAnswer(...args),
  formatNlResult,
  normalizeToolLogEvent,
  isProjectAnalysisTask,
  buildNlFallbackSummary,
  buildNlContext,
  resolveWireSystemPrompt,
  stripSkillBlocksFromMessages,
  stripSkillBlocksFromText,
  resolvePlannerProvider,
  extractJsonSummary,
  enrichNativeError,
  resolveNlTaskTimeoutMs,
  DEFAULT_NL_TASK_TIMEOUT_MS,
  resolveUcodeProviderModel,
  buildSessionSnapshotFromState,
  persistSessionState,
  resumeSessionState,
  parseBusCheckOutput,
  extractBusMessageTask,
  runUbusCommand,
  runShellCapture,
  readTextOrFile,
  stripAnsi,
  busCheckOutputIndicatesPending,
  resolvePendingQueueFile,
  extractAgentNickname,
  resolveUfooProjectRoot,
  countPendingQueueLines,
  getPendingBusCount,
  drainJsonlFile,
  extractTaskFromBusEvent,
  shouldAutoConsumeBus,
  parseAgentArgs,
};

if (require.main === module) {
  const parsed = parseAgentArgs(process.argv.slice(2));
  runUcodeCoreAgent({
    workspaceRoot: parsed.workspaceRoot || process.cwd(),
    provider: parsed.provider,
    model: parsed.model,
    appendSystemPrompt: parsed.appendSystemPrompt,
    systemPrompt: parsed.systemPrompt,
    sessionId: parsed.sessionId,
    timeoutMs: parsed.timeoutMs,
    maxToolCalls: parsed.maxToolCalls,
    jsonOutput: parsed.jsonOutput,
    forceTui: parsed.forceTui,
    disableTui: parsed.disableTui,
  }).then((res) => {
    process.exit(typeof res.code === "number" ? res.code : 0);
  }).catch((err) => {
    process.stderr.write(`${err && err.message ? err.message : "ucode agent failed"}\n`);
    process.exit(1);
  });
}
