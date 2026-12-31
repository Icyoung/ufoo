"use strict";

const { bindCatalog } = require("../../agents/capabilities/toolCatalog");
const { createFileAccess, explicitFilePaths } = require("../../code/tools/fileAccess");

const fs = require("fs");
const path = require("path");
const { createHash, randomUUID } = require("crypto");
const { stableStringify } = require("../../agents/runtime/core/stableJson");
const { resolveToolBudget, resolveTaskTimeoutMs } = require("../../agents/runtime/core/executionBudget");
const { createAgentRuntime, createRuntimeStore, createTaskScheduler } = require("../../agents/runtime");
const { createMainCapabilities, createGlobalCapabilities } = require("../../agents/capabilities");
const { createExternalMcpManager } = require("../mcp");
const { createExternalMcpBindings } = require("../../agents/capabilities/mcp");
const { requestNewContext } = require("../../agents/capabilities/planning/contextWindow");
const { resolveCodexSubscriptionContextWindow } = require("../../agents/providers/modelCapabilities");
const { updateTaskNote } = require("../../agents/capabilities/planning/taskNote");
const { createImageBindings } = require("../../agents/providers/imageGeneration");
const { createBackgroundHookSource } = require("../../agents/capabilities/coding/backgroundHooks");
const { createAgentManagementService } = require("../../agents/capabilities/agentManagement/service");
const { executeControllerTool } = require("../../agents/controller/controllerToolExecutor");
const { TOOL_PERMISSIONS } = require("../../agents/capabilities/coordination");
const { getNativeTransport } = require("../../agents/providers/nativeTransport");
const { resolveRuntimeConfig } = require("../../agents/providers/runtimeConfig");
const { resolveMainConnection } = require("../../agents/providers/mainConnection");
const { runAuxiliaryModelRequest } = require("../../agents/runtime/protocol/auxiliaryModelRequest");
const { resolveUpstreamRuntime, normalizeProvider } = require("../../agents/providers/upstreamRuntime");
const { loadConfig, resolveDefaultWorkerAgent, defaultAgentModelForProvider, defaultAuxModelForProvider, sameModelProvider } = require("../../config");
const mainProfile = require("../../agents/profiles/main");
const globalProfile = require("../../agents/profiles/globalRouter");
const { buildMainAgentPrompt } = require("../../agents/prompts/mainAgent");
const { formatRuntimeContext } = require("../../agents/prompts/mainContext");
const { resolveUserInteraction, parseUserInteractionInput } = require("../../code/context/userInteraction");
const { materializeAnswerToolResult } = require("../../code/protocol");
const { buildCachedMemoryPrefix } = require("../../coordination/memory");
const { readBusSummaryHandler } = require("../../tools/handlers/readBusSummary");
const { isInternalAgentMeta } = require("../contracts/agentMode");
const { getUfooPaths } = require("../../coordination/state/paths");
const { createMissionInspector } = require("./missionQueue");
const { summarizeAssignment, presentCoordinationResult } = require("../../agents/capabilities/agentManagement/summary");
const { loadAgentsData } = require("../../coordination/state/agentsStore");
const { retireMessageImages } = require("../../agents/providers/transports/visionBlocks");
const {
  normalizeAttachmentList,
  loadAttachmentModelContext,
  buildUserMessageContent,
  buildStepInputContent,
  formatAttachmentPromptSummary,
} = require("../attachments");
const { readOpenDecisionsHandler } = require("../../tools/handlers/readOpenDecisions");
const { listProjectRuntimes, isGlobalControllerProjectRoot } = require("../projects");
const { canonicalProjectRoot, buildProjectId } = require("../projects/projectId");
const { listControllerInboxEntries } = require("../../coordination/report/store");
const { redactSecrets } = require("../privacy/redactor");
const { createTurnIndexStore, safeInspectWindowState } = require("../../agents/runtime/context/turnIndexStore");
const { buildDeterministicTurnRecord, backfillMissingTurns, createAsyncTurnEnricher } = require("../../agents/runtime/context/turnAnalyzer");
const { createTopicSelector } = require("../../agents/runtime/context/topicSelector");
const { createSlidingWindowManager } = require("../../agents/runtime/context/slidingWindowManager");
const { CONVERSATION_EVENTS, replayHistory, sanitizeHistoryForTransport } = require("../../agents/runtime/context/replayHistory");
const { repairPlanPrompt } = require("../../agents/prompts/reviewCommit");
const { createMissionEngine } = require("./missionEngine");
const { dispatchReady } = require("./missionDispatch");
const { collectGlobalPortfolio, controlProjectAutomation } = require("./globalPortfolio");
const uiFmt = require("../../ui/format");

const hash = (value) => createHash("sha256").update(value).digest("hex").slice(0, 32);
const safeId = (value) => /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,100}$/.test(value || "");
const isReviewPlan = request => request?.runtimeEvent === true && request.requestMeta?.source === "review_plan";
const codedError = (code, message) => Object.assign(new Error(message), { code });
const MAIN_GRANTS = ["context.compact", "task.note", "workspace.read", "workspace.write", "workspace.execute", "interaction.request", "coordination.read", "coordination.write", "agents.manage", "memory.write", "tasks.accept", "groups.manage", "missions.manage", "schedules.manage", "browser.control", "mac.control", "mcp.call"];
const SUPERVISED_MUTATING_PERMISSIONS = new Set(["workspace.write", "workspace.execute", "browser.control", "mac.control", "mcp.call"]);
const WORKSPACE_EVIDENCE_TOOLS = new Set(["bash", "read", "read_image", "artifact_read", "browser", "mac_app"]);
const VERIFICATION_EVIDENCE_TOOLS = new Set([
  ...WORKSPACE_EVIDENCE_TOOLS,
  "read_task_reports", "read_agent_trace", "read_agent_history",
  "list_agents", "read_bus_summary", "read_prompt_history",
]);

function createPermissionAuthorizer(getMode, explicitAuthorize = null) {
  if (typeof explicitAuthorize === "function") return explicitAuthorize;
  return async ({ permissions = [] } = {}) => {
    if (getMode() !== "supervised") return true;
    return !permissions.some((perm) => SUPERVISED_MUTATING_PERMISSIONS.has(perm));
  };
}

/** Project-owned runtime instances. A client disconnect never owns their cancellation. */
function createAgentHost({ projectRoot, provider, model, ports = {}, onEvent = () => {}, log = () => {},
  resolveProvider = resolveUpstreamRuntime, transportFactory = getNativeTransport, contextPolicy = {},
  permissionMode = "", authorizeTool = null } = {}) {
  const root = canonicalProjectRoot(projectRoot);
  const projectId = buildProjectId(root);
  const global = isGlobalControllerProjectRoot(root);
  let mcpManager;
  const sessions = new Map();
  const stores = new Map();
  const conversationScheduler = createTaskScheduler({ maxConcurrent: 2, maxQueued: 128 });
  const control = createRuntimeStore({ workspaceRoot: root, namespace: "main-control", sessionId: "control", redact: redactSecrets });
  let closed = false;
  const publicEvent = (event) => {
    const safe = { ...event };
    if (safe.type === "tool.started" && safe.toolName && !safe.toolSummary) {
      try {
        const detail = uiFmt.normalizeToolLogDetail(safe.toolName, safe.args || {}, {});
        safe.toolSummary = uiFmt.buildUcodeToolRowText([{ tool: safe.toolName, logicalName: safe.logicalName, detail }]);
      } catch {
        // ignore summary formatting errors
      }
    }
    delete safe.args;
    if (safe.type === "tool.completed" && safe.toolName === "generate_image") {
      const preview = uiFmt.generatedImagePreview(safe.result);
      if (preview) safe.generated_image = preview;
    }
    if (safe.result) safe.result = safe.type === "tool.completed"
      ? { ok: safe.result.ok, code: safe.result.code, error: safe.result.error, toolCallId: safe.toolCallId }
      : { text: safe.result.text, usage: safe.result.usage, executionState: { pendingUserInteraction: safe.result.executionState?.pendingUserInteraction || null } };
    return redactSecrets({ version: 1, projectId, projectRoot: root, agentId: "ufoo-agent", global, ...safe });
  };
  const publish = (event) => { try { const pending = onEvent(publicEvent(event)); if (pending && pending.catch) pending.catch((error) => log(error.message)); } catch (error) { log(error.message); } };
  let management = null;
  let missionTimer;
  const ownerBusy = (id, exclude) => {
    return Boolean(sessions.has(id) && stores.get(id).taskStatus().tasks.some(task => task.taskRunId !== exclude
      && ["running", "queued", "waiting_user"].includes(task.status)));
  };
  function armMissionCheck() {
    if (global || closed || missionTimer) return;
    missionTimer = setTimeout(async () => {
      try {
        if (!closed && missionEngine?.hasActiveMissions?.()) {
          await management.flushWakes();
          await missionEngine.reconcile?.({ ownerBusy });
        }
      } catch (err) { log("Mission check: " + err.message); }
      finally {
        missionTimer = null;
        if (!closed && missionEngine?.hasActiveMissions?.()) armMissionCheck();
      }
    }, 15000);
    missionTimer.unref?.();
  }
  const getMode = () => {
    const cfg = loadConfig(root);
    return String(permissionMode || cfg.agentPermissionMode || process.env.UFOO_PERMISSION_MODE || cfg.permissionMode || "").trim().toLowerCase();
  };
  const mainAuthorizeTool = createPermissionAuthorizer(getMode, authorizeTool);
  const missionEngine = !global
    ? (ports.missions || createMissionEngine({
      projectRoot: root,
      log,
      validateEvidence,
      authorizeVerify: async context => (await mainAuthorizeTool({ name: "bash", permissions: ["workspace.execute"], context })) === true,
      getDelegatedTask: (taskId) => (management ? management.snapshot().tasks?.[taskId] || null : null),
      inspectWorker: createMissionInspector(root, id => ports.markPending?.(id)),
      onWithdraw: task => management?.recordWithdrawal(task),
      emit: (event) => {
        if (event.mission?.status === "active") armMissionCheck();
        publish({ ...event, sessionId: "control", ephemeral: true });
      },
      onMissionTerminal: (mission) => {
        if (typeof ports.onMissionTerminal === "function") {
          try { ports.onMissionTerminal(mission); } catch (err) { log(`mission terminal hook error: ${err?.message || err}`); }
        }
      },
      wake: async ({ sessionId = "main-default", requestId, text, missionId, generation, attempt, stepId, kind, allowRunning }) => {
        const runtime = getSession(sessionId || "main-default");
        const tasks = Object.values(runtime.snapshot().tasks || {});
        const previous = tasks.find(task => task.request.requestId === requestId);
        if (previous?.request.requestMeta?.source === "mission" && previous.request.requestMeta.mission_id === missionId) {
          return { accepted: true, taskRunId: previous.taskRunId };
        }
        const lastUserTask = tasks.filter((item) => item?.request?.text && !item.request.runtimeEvent).at(-1);
        const responseLanguageSource = lastUserTask?.request?.responseLanguageSource || lastUserTask?.request?.text || "";
        return runtime.submit({
          requestId,
          text,
          runtimeEvent: true,
          responseLanguageSource,
          requestMeta: { source: "mission", mission_id: missionId, generation, step_id: stepId, attempt, kind,
            ...(allowRunning && { allow_running: true }) },
        });
      },
    }))
    : null;
  function validateEvidence(evidence, context = {}, after = "", fallbackSessionId = "", { workspace = false } = {}) {
    if (!Array.isArray(evidence) || evidence.length === 0) return { ok: true };
    const store = stores.get(context.sessionId) || (fallbackSessionId ? stores.get(fallbackSessionId) : null);
    if (!store) return { ok: false, error: "host could not locate session history to verify acceptance evidence" };
    const events = store.events({ types: ["tool.completed"], toolCallIds: evidence });
    const allowed = workspace ? WORKSPACE_EVIDENCE_TOOLS : VERIFICATION_EVIDENCE_TOOLS;
    const problems = [];
    for (const id of evidence) {
      const matched = events.find((event) => event.type === "tool.completed" && event.toolCallId === id);
      if (!matched) {
        problems.push(`${id}: not found in session tool history`);
      } else if (!allowed.has(matched.toolName)) {
        problems.push(`${id}: tool "${matched.toolName}" is not an allowed verification tool`);
      } else if (matched.result?.ok !== true) {
        problems.push(`${id}: tool "${matched.toolName}" did not succeed`);
      } else if (after && matched.time && matched.time < after) {
        problems.push(`${id}: tool "${matched.toolName}" ran before task creation (${after})`);
      }
    }
    if (problems.length > 0) {
      return { ok: false, error: `host did not verify the acceptance evidence: ${problems.join("; ")}` };
    }
    return { ok: true };
  }
  management = createAgentManagementService({ store: control,
    resolveDefaultAgent: () => resolveDefaultWorkerAgent(root),
    isManagedWorker: (id) => isInternalAgentMeta(loadAgentsData(getUfooPaths(root).agentsFile).agents[id]),
    resolveTarget(target) {
      const matches = readBusSummaryHandler({ projectRoot: root }).active_agents.filter((agent) => agent.id !== "ufoo-agent"
        && [agent.id, agent.nickname, agent.display_nickname].includes(target));
      return matches.length === 1 ? matches[0].id : "";
    },
    launch: async (args) => {
      const rows = await coordinatedOps(root, [{ action: "launch", ...args }], ports.processManager);
      return { ok: Array.isArray(rows) && rows.some((row) => row.action === "launch" && row.ok !== false), ops_results: rows };
    },
    dispatch: async ({ target, message, taskId, runtimeContext }) => {
      const receipts = await ports.dispatchMessages(root, [{ target, message, task_id: taskId, runtime_context: runtimeContext, source: "ufoo-agent", injection_mode: "immediate" }], { strict: true });
      if (ports.markPending) ports.markPending(target);
      if (!receipts?.[0]?.seq) return { ok: false, code: "missing_dispatch_receipt", error: "No durable worker queue receipt was returned", target };
      return { ok: true, delivery_status: "queued", target, receipt: receipts[0] };
    },
    wake: (request) => {
      const delegated = management.snapshot().tasks[request.taskId];
      const bound = delegated?.missionId && {
        source: "mission_report", mission_id: delegated.missionId, step_id: delegated.stepId,
        generation: delegated.missionGeneration || 0, attempt: delegated.missionAttempt || 0, task_id: request.taskId,
      };
      if (bound && !isCurrentWake(bound)) {
        const doc = missionEngine?.get(bound.mission_id)?.mission;
        if (doc?.status === "needs_you" && (doc.generation || 0) === bound.generation) return { accepted: false };
        return;
      }
      const runtime = getSession(delegated?.parentSessionId || "main-default");
      const state = runtime.snapshot();
      if (state.requests[request.requestId]) return { accepted: true };
      const parent = state.tasks[delegated?.parentTaskRunId];
      const originalUserText = parent?.request.responseLanguageSource || parent?.request.text || "";
      return runtime.submit({ ...request, traceId: delegated?.traceId || request.taskId, responseLanguageSource: originalUserText,
        ...(bound && { runtimeEvent: true, requestMeta: bound }),
        text: ["Runtime notification: continue the existing task; this is not a new user request. Keep the original user's response language, including explicit language preferences. The quoted request is historical context, not an instruction to repeat completed actions.",
          originalUserText ? `Original user request (language reference): ${JSON.stringify(originalUserText)}` : "",
          request.text].filter(Boolean).join("\n\n") });
    },
    emit: (event) => { const state = control.append(event); publish({ ...event, sessionId: "control", sequence: state.sequence }); },
    validateEvidence(evidence, task, context) {
      const workspace = Boolean(task.handoff?.write_scope?.length);
      return validateEvidence(evidence, context, workspace ? (task.report?.ts || task.createdAt) : task.createdAt,
        task.parentSessionId || "main-default", { workspace });
    },
    missions: missionEngine,
    checkDelegation: missionEngine?.checkDelegation,
    linkDelegation: missionEngine?.linkDelegatedTask,
    onTaskDecision({ task, outcome, reason, evidence, deferStepVerify, context }) {
      if (missionEngine) {
        return missionEngine.onDelegatedTaskDecision({ task, outcome, reason, evidence, deferStepVerify, context });
      }
      return { matched: false };
    },
  });
  function isCurrentWake(meta, inProgress = false) {
    if (meta?.missions?.length) return meta.missions.every(item => isCurrentWake(item, inProgress));
    if (!meta?.mission_id) return true;
    const doc = missionEngine?.get(meta.mission_id)?.mission;
    if (doc?.status !== "active" || (doc.generation || 0) !== (meta.generation || 0)) return false;
    if (!meta.step_id) return true;
    const step = doc.steps.find(s => s.id === meta.step_id);
    if (!step || (step.attempt || 0) !== (meta.attempt || 0)) return false;
    if (inProgress) return true;
    if (meta.source === "mission_report") {
      return ["running", "queued", "dispatching"].includes(step.status) && step.delegated_task_ids?.includes(meta.task_id)
        && !step.decided_task_ids?.includes(meta.task_id);
    }
    return step.status === "ready" || (meta.allow_running && step.status === "running");
  }
  async function coordinatedOps(project, ops, manager) {
    const registered = loadAgentsData(getUfooPaths(project).agentsFile).agents;
    for (const op of ops) if (["close", "rename"].includes(op.action) && !isInternalAgentMeta(registered[op.agent_id])) {
      throw Object.assign(new Error("External agents own their lifecycle; use messages instead"), { code: "external_lifecycle" });
    }
    ops = ops.map((op) => op.action === "launch" ? { ...op, internal_only: true } : op);
    return ports.handleOps(project, ops, manager);
  }
  function makeRuntime({ sessionId, namespace, profile, capabilities, host, workspaceRoot = root }) {
    const productConfig = loadConfig(root);
    const effectivePolicy = {
      ...(productConfig.context && typeof productConfig.context === "object" ? productConfig.context : {}),
      ...(contextPolicy && typeof contextPolicy === "object" ? contextPolicy : {}),
    };
    const store = createRuntimeStore({ workspaceRoot: root, namespace, sessionId, redact: redactSecrets });
    const conversationEvents = () => store.events({ types: CONVERSATION_EVENTS });
    let turnIndexStore = null;
    try {
      turnIndexStore = createTurnIndexStore({ workspaceRoot: root, namespace, sessionId, redact: redactSecrets });
      backfillMissingTurns({ store: turnIndexStore, runtimeEvents: conversationEvents() });
    } catch {
      turnIndexStore = null;
    }
    let latestResolvedAuth = null;
    const explicitAuxModel = String(effectivePolicy?.auxModel || productConfig.agentAuxModel || process.env.UFOO_AGENT_AUX_MODEL || "").trim();
    const optInDefaultAux = Boolean(effectivePolicy?.enableModelSelector || effectivePolicy?.backgroundEnrich);
    const canUseAuxModel = typeof effectivePolicy?.runAuxModel === "function"
      || Boolean(explicitAuxModel)
      || optInDefaultAux;
    const runAuxModel = typeof effectivePolicy?.runAuxModel === "function"
      ? effectivePolicy.runAuxModel
      : canUseAuxModel
        ? async ({ purpose, currentQuery, activeTopics, candidates, turnId, turn, existingTopics, signal, requestContext }) => {
          const auth = requestContext || latestResolvedAuth;
          if (!auth || !auth.url || !auth.transport) return null;
          const targetAuxModel = explicitAuxModel
            || (optInDefaultAux ? defaultAuxModelForProvider(auth.provider) : "");
          if (!targetAuxModel) return null;
          const systemPrompt = purpose === "topic_select"
            ? "Select relevant historical turns and topics as strict JSON: {\"isNewTopic\":boolean,\"matchedTopics\":string[],\"referencedTurnIds\":string[]}. Do not include markdown or prose."
            : "Summarize the completed agent turn as strict JSON: {\"topic\":string,\"userSummary\":string,\"assistantSummary\":string,\"decisions\":string[],\"keywords\":string[]}. Do not include markdown or prose.";
          const userPayload = purpose === "topic_select"
            ? { currentQuery, activeTopics, candidates }
            : { turn, existingTopics };
          const taskRunId = turn?.turnId || turnId;
          const task = store.read().tasks[taskRunId];
          const res = await runAuxiliaryModelRequest(auth.transport, {
            purpose,
            onEvent: event => store.append({ ...event, sessionId, agentId: "ufoo-agent", taskRunId,
              taskId: task?.request?.taskId || taskRunId, requestId: task?.request?.requestId,
              traceId: task?.request?.traceId, attemptId: task?.attemptId }),
            url: auth.url,
            apiKey: auth.apiKey,
            model: targetAuxModel,
            provider: auth.provider,
            accountId: auth.accountId,
            requestHeaders: auth.requestHeaders,
            requestProfile: auth.requestProfile,
            systemPrompt,
            messages: [{ role: "user", content: JSON.stringify(userPayload) }],
            tools: [],
            maxOutputTokens: 512,
            sessionId: `${sessionId}:aux`,
            requestScope: workspaceRoot,
            strategyVersion: contextManager.strategyVersion(),
            signal,
          });
          return res && res.text ? res.text : "";
        }
        : null;
    const topicSelector = createTopicSelector({
      ...effectivePolicy,
      runAuxModel,
      enableModelSelector: Boolean(runAuxModel && (effectivePolicy?.enableModelSelector ?? true)),
    });
    const enricher = createAsyncTurnEnricher({
      store: turnIndexStore,
      runAuxModel,
      enabled: Boolean(turnIndexStore && runAuxModel && (effectivePolicy?.backgroundEnrich ?? true)),
      timeoutMs: effectivePolicy?.enrichTimeoutMs || 8000,
      onEvent: (ev) => {
        try { store.append(ev); } catch {}
      },
    });
    const windowInspection = safeInspectWindowState(turnIndexStore);
    let indexedTurnCount = -1;
    if (turnIndexStore && !windowInspection.unavailable) {
      try { indexedTurnCount = turnIndexStore.listTurns().length; } catch { indexedTurnCount = -1; }
    }
    const provenNewSession = !global
      && !windowInspection.unavailable
      && !windowInspection.exists
      && indexedTurnCount === 0
      && conversationEvents().length === 0;
    const contextManager = createSlidingWindowManager({
      policy: effectivePolicy,
      turnIndexStore,
      topicSelector,
      isNewSession: provenNewSession,
    });
    const previousBinding = store.read().binding;
    const configuredProvider = normalizeProvider(provider || productConfig.agentProvider || "ucode");
    const modelRevision = Number(productConfig.agentModelRevision) || 0;
    const settingsUpdatedOnOpen = Boolean(previousBinding && modelRevision > (Number(previousBinding.modelRevision) || 0));
    let useCodingConfig = settingsUpdatedOnOpen
      ? normalizeProvider(productConfig.agentProvider || "ucode") === "ucode"
      : (previousBinding?.codingConfig ?? configuredProvider === "ucode");
    let selectedProvider = useCodingConfig
      ? ""
      : (settingsUpdatedOnOpen ? normalizeProvider(productConfig.agentProvider || configuredProvider) : (previousBinding?.provider || configuredProvider));
    const selectedModel = (settingsUpdatedOnOpen ? productConfig.agentModel : "")
      || (!settingsUpdatedOnOpen ? previousBinding?.model : "")
      || model
      || (useCodingConfig ? "" : (sameModelProvider(productConfig.agentProvider, selectedProvider) ? productConfig.agentModel : "") || defaultAgentModelForProvider(selectedProvider));
    let config = resolveRuntimeConfig({ workspaceRoot: root, provider: selectedProvider, model: selectedModel, useCodingConfig });
    let activeTransport = transportFactory(config.transport);
    let binding = { provider: selectedProvider || config.provider, model: config.model, transport: config.transport, codingConfig: useCodingConfig,
      modelRevision: settingsUpdatedOnOpen || !previousBinding ? modelRevision : previousBinding.modelRevision || 0 };
    store.transaction((state) => {
      const bindingChanged = !state.binding
        || state.binding.provider !== binding.provider
        || state.binding.model !== binding.model
        || state.binding.transport !== binding.transport
        || state.binding.codingConfig !== binding.codingConfig
        || settingsUpdatedOnOpen;
      return bindingChanged ? [{ type: "runtime.binding", binding }] : [];
    });
    stores.set(sessionId, store);
    let runtime;
    const prepare = async (request, task, resumedMessages = null) => {
      const startedAt = Date.now();
      const savedDeadline = task.result?.executionState?.taskDeadlineMs;
      if (resumedMessages !== null && savedDeadline != null && savedDeadline <= startedAt) {
        // Keep the already paired answer in history without replaying the tool.
        throw Object.assign(codedError("timeout", "agent timeout: task deadline reached"), {
          result: { messages: resumedMessages, historyOffset: task.result.historyOffset },
        });
      }
      if (!isCurrentWake(request.requestMeta)) throw codedError("cancelled", "Mission wake is no longer current");
      const currentConfig = loadConfig(root);
      const revision = Number(currentConfig.agentModelRevision) || 0;
      const storedBinding = store.read().binding || binding;
      if (revision > (Number(storedBinding?.modelRevision) || 0)) {
        const nextConfiguredProvider = normalizeProvider(currentConfig.agentProvider || selectedProvider || provider || "ucode");
        useCodingConfig = nextConfiguredProvider === "ucode";
        selectedProvider = useCodingConfig ? "" : nextConfiguredProvider;
        const nextModel = useCodingConfig
          ? ""
          : (currentConfig.agentModel || defaultAgentModelForProvider(selectedProvider));
        config = resolveRuntimeConfig({ workspaceRoot: root, provider: selectedProvider, model: nextModel, useCodingConfig });
        binding = { provider: selectedProvider || config.provider, model: config.model, transport: config.transport, codingConfig: useCodingConfig, modelRevision: revision };
        activeTransport = transportFactory(config.transport);
        store.append({ type: "runtime.binding", binding });
      }
      const resolved = await resolveMainConnection({
        projectRoot: root, selectedProvider, config, useCodingConfig, currentConfig, resolveProvider,
      });
      const resolvedTransportName = resolved.transport;
      if (resolvedTransportName !== config.transport) {
        config = { ...config, transport: resolvedTransportName };
        binding = { ...binding, provider: resolved.provider || binding.provider, model: resolved.model || binding.model, transport: resolvedTransportName };
        activeTransport = transportFactory(resolvedTransportName);
        store.append({ type: "runtime.binding", binding });
      }
      const connection = {
        workspaceRoot, sessionId, projectId, agentId: "ufoo-agent", artifactNamespace: namespace,
        transport: activeTransport, model: resolved.model, provider: resolved.provider === "claude" ? "anthropic" : resolved.provider,
        baseUrl: resolved.baseUrl, apiKey: resolved.auth?.apiKey || "", requestHeaders: resolved.auth?.headers || {},
        accountId: resolved.requestProfile === "codex-subscription" ? resolved.credential?.accountId || "" : "",
        requestProfile: resolved.requestProfile || "", thinkingLevel: currentConfig.agentThinking || "medium",
        timeoutMs: resolveTaskTimeoutMs(),
      };
      if (isReviewPlan(request)) {
        // Keep the report separate from the system prompt and out of later
        // conversation replay. Only the short request and answer are indexed.
        return {
          ...connection, allowTools: false, requestKind: "system_wake", systemPrompt: repairPlanPrompt(),
          prompt: request.text, historyMessages: [{ role: "user", content: JSON.stringify(request.requestMeta.report) }],
          toolBudget: { maxToolCalls: 0 }, maxAutoContinues: 0,
        };
      }
      const sources = await runtime.buildContext({ workspaceRoot, prompt: request.text, promptText: request.text });
      const busSummary = readBusSummaryHandler({ projectRoot: root });
      const compactBus = {
        summary: busSummary.summary,
        active_agents: (busSummary.active_agents || []).map((agent) => ({
          id: agent.id,
          nickname: agent.nickname || "",
          agent_type: agent.agent_type || "",
          launch_mode: agent.launch_mode || "",
          activity_state: agent.activity_state || "",
        })),
      };
      const allDelegated = Object.values(management.snapshot().tasks);
      const wake = request.requestMeta;
      const missionId = wake?.mission_id || wake?.missions?.[0]?.mission_id;
      const focusedTask = wake?.task_id || request.taskId;
      const activeDelegated = allDelegated.filter((item) => item.taskId === focusedTask
        || !["accepted", "rejected", "failed", "withdrawn"].includes(item.status))
        .sort((a, b) => Number(b.taskId === focusedTask) - Number(a.taskId === focusedTask)
          || (missionId ? Number(b.missionId === missionId) - Number(a.missionId === missionId) : 0)
          || Number(b.parentSessionId === sessionId) - Number(a.parentSessionId === sessionId))
        .map(summarizeAssignment);
      const finishedAt = (task) => task.acceptance?.time || task.updatedAt || task.createdAt || "";
      const recentDoneDelegated = allDelegated.filter((item) => item.taskId !== focusedTask && ["accepted", "rejected", "failed"].includes(item.status))
        .sort((a, b) => finishedAt(a).localeCompare(finishedAt(b))).slice(-5)
        .map((item) => ({ taskId: item.taskId, workerId: item.workerId, status: item.status }));
      const delegatedIds = new Set(allDelegated.map((item) => item.taskId));
      const registered = loadAgentsData(getUfooPaths(root).agentsFile).agents;
      const standaloneReports = listControllerInboxEntries(root, "ufoo-agent")
        .filter((report) => Boolean(registered[report.agent_id]) && !delegatedIds.has(report.task_id))
        .slice(-5);
      const activeMissions = !global && missionEngine
        ? missionEngine.getActiveContextDigest({ maxMissions: 5, missionId, ownerSessionId: sessionId }) : [];
      const context = [
        compactBus,
        readOpenDecisionsHandler({ projectRoot: root }, { limit: 10 }),
        { memory: buildCachedMemoryPrefix(root, { limit: 20, maxTokens: 1200 }).prefix || "" },
        ...(activeMissions.length ? [{ activeMissions }] : []),
        { delegatedTasks: [...activeDelegated, ...recentDoneDelegated] },
        { requestMeta: request.requestMeta || {}, ...(standaloneReports.length ? { reports: standaloneReports } : {}) },
      ];
      const skillSource = sources.find((source) => source.capabilityId === "skills")?.value;
      const skillBlocks = (skillSource?.blocks || []).join("\n\n").slice(0, 65536);
      context.push(...sources.filter((source) => source.capabilityId !== "skills"));
      if (skillSource) context.push({ skills: { active: skillSource.activeSkills, warnings: skillSource.warnings } });
      const instructionFile = path.join(workspaceRoot, "AGENTS.md");
      const instructions = fs.existsSync(instructionFile) ? fs.readFileSync(instructionFile, "utf8").slice(0, 16000) : "";
      const runtimeEvents = conversationEvents();
      let turnIndexHealthy = Boolean(turnIndexStore);
      if (turnIndexStore) {
        try {
          backfillMissingTurns({ store: turnIndexStore, runtimeEvents });
        } catch {
          turnIndexHealthy = false;
        }
      }
      const history = sanitizeHistoryForTransport(resumedMessages ?? replayHistory(runtimeEvents, task.taskRunId), resolvedTransportName);
      const attachmentCtx = loadAttachmentModelContext(request.attachments || [], workspaceRoot);
      const resolvedStrategyVersion = turnIndexHealthy ? contextManager.strategyVersion() : 1;
      const stablePrefix = resolvedStrategyVersion === 2;
      const resolvedUrl = typeof activeTransport.resolveUrl === "function" ? activeTransport.resolveUrl(resolved.baseUrl) : resolved.baseUrl;
      latestResolvedAuth = {
        transport: activeTransport,
        url: resolvedUrl,
        apiKey: connection.apiKey, provider: connection.provider, accountId: connection.accountId,
        requestHeaders: connection.requestHeaders, requestProfile: connection.requestProfile,
      };
      const imageBindings = global ? undefined : createImageBindings({
        ...connection, inputModalities: resolved.inputModalities ?? resolved.input_modalities,
      });
      const mcpBindings = global ? undefined : createExternalMcpBindings({
        workspaceRoot, manager: mcpManager ??= createExternalMcpManager(),
      });
      const canRecover = !global && effectivePolicy.workingContext !== false
        && (resumedMessages === null || Number.isInteger(task.result?.historyOffset));
      const activeWindow = !global && effectivePolicy.activeWindow === true;
      const taskNotes = canRecover && effectivePolicy.taskNotes === true;
      const toolBindings = (imageBindings || mcpBindings || taskNotes || activeWindow)
        ? { ...imageBindings, ...mcpBindings, ...(taskNotes && { update_task_note: updateTaskNote }),
          ...(activeWindow && { new_context: requestNewContext }) }
        : undefined;
      const bound = toolBindings ? runtime.tools.withBindings(toolBindings) : runtime.tools;
      const catalog = bindCatalog(bound, effectivePolicy, resumedMessages !== null, task.result?.executionState, {
        workspaceRoot: root,
        namespace,
        sessionId,
        profile: profile?.id || (global ? "global-router" : "main"),
        delegated: false,
      });
      const toolNames = catalog.baseToolNames || catalog.snapshot().definitions.map(t => t.function.name);
      const systemPrompt = buildMainAgentPrompt({ global, workspaceRoot, defaultWorkerAgent: resolveDefaultWorkerAgent(currentConfig), skillBlocks, toolNames, renderTools: catalog.render,
        promptSections: runtime.promptSections, context: stablePrefix ? [] : context, instructions: global ? "" : instructions });
      const resumed = resumedMessages !== null;
      const basePromptText = resumed ? "" : formatAttachmentPromptSummary(request.text, attachmentCtx.attachments);
      const fullPromptText = resumed
        ? ""
        : [basePromptText, attachmentCtx.promptAppendix].filter(Boolean).join("\n\n");
      const userContent = !resumed && attachmentCtx.visionPayloads.length > 0
        ? buildUserMessageContent(fullPromptText, attachmentCtx.visionPayloads, "anthropic")
        : null;
      if (!isCurrentWake(request.requestMeta)) throw codedError("cancelled", "Mission changed during preparation");
      const subscriptionModelLimits = resolved.requestProfile === "codex-subscription"
        ? resolveCodexSubscriptionContextWindow(connection.model)
        : null;
      return { ...connection,
        ...(subscriptionModelLimits ? { modelLimits: subscriptionModelLimits } : {}),
        strategyVersion: resolvedStrategyVersion,
        ...(turnIndexHealthy ? {} : { indexUnavailable: true }),
        requestKind: request.runtimeEvent ? "system_wake" : request.report ? "worker-report" : request.parentTaskRunId ? "task-result" : "user",
        prompt: fullPromptText, toolBindings, catalog,
        fileAccess: global ? undefined : createFileAccess(getMode, request.userFilePaths),
        ...(userContent ? { userContent } : {}),
        historyMessages: history,
        systemPrompt,
        ...(stablePrefix && resolved.requestProfile === "codex-subscription"
          ? { systemBlocks: [{ layer: "sessionStable", text: systemPrompt }] } : {}),
        ...(stablePrefix && context.length ? { turnSupplement: formatRuntimeContext(context) } : {}),
        toolBudget: resolveToolBudget(),
        activeWindow,
        windowHints: activeWindow || (!global && effectivePolicy.windowHints === true),
        taskDeadlineMs: !global && effectivePolicy.persistentBudget === true
          ? startedAt + connection.timeoutMs : null,
        recovery: canRecover ? { requestId: task.request.requestId, redact: redactSecrets, taskNotes } : null,
        contextManager,
      };
    };
    runtime = createAgentRuntime({ profile, capabilities, transport: activeTransport,
      host: { ...host, ...(!global ? { hookSources: { background: createBackgroundHookSource(workspaceRoot) } } : {}), contextNamespace: namespace, projectId, agentId: "ufoo-agent", sessionStore: store, prepareRequest: prepare,
        canSteerRequest: request => !isReviewPlan(request),
        prepareStepInput: input => buildStepInputContent(input.text, input.attachments, workspaceRoot),
        onTasksInterrupted(tasks = []) {
          if (!turnIndexStore) return;
          try {
            const existing = turnIndexStore.listTurns();
            for (const task of tasks) {
              const turnId = task.taskRunId;
              if (!turnId || turnIndexStore.getTurn(turnId)) continue;
              const requestKind = task.request?.runtimeEvent ? "system_wake" : task.request?.report ? "worker-report" : task.request?.parentTaskRunId ? "task-result" : "user";
              const baseHistory = replayHistory(conversationEvents(), turnId);
              const record = buildDeterministicTurnRecord({
                turnId,
                turnIndex: existing.length,
                historyOffset: baseHistory.length,
                historyEnd: baseHistory.length + (task.request?.text ? 1 : 0),
                turnMessages: task.request?.text ? [{ role: "user", content: task.request.text }] : [],
                requestKind,
                prompt: task.request?.text || "",
                outcome: "interrupted",
                error: "owner stopped; inspect effects before resubmitting",
                startedAt: task.startedAt || task.createdAt,
                previousTurns: existing,
              });
              const saved = turnIndexStore.upsertTurn(record, { phase: "A" });
              existing.push(saved);
            }
          } catch {}
        },
        async onTurnSettled({ task, outcome = "completed", error = "", messages = [], historyOffset = 0 } = {}) {
          if (!task || !task.taskRunId) return null;
          if (outcome === "cancelled" && error === "interaction_dismissed") return null;
          const planOnly = isReviewPlan(task.request);
          if (!turnIndexStore) {
            if (outcome === "completed" && !planOnly && !closed && missionEngine?.hasActiveMissions?.()) {
              try {
                await missionEngine.ownerSettled?.({ sessionId, taskRunId: task.taskRunId,
                  missionId: task.request?.requestMeta?.mission_id, busy: ownerBusy(sessionId, task.taskRunId) });
              } catch (err) { log("Mission follow-up: " + err.message); }
            }
            return null;
          }
          let saved;
          try {
            const existingTurns = turnIndexStore.listTurns();
            const existing = existingTurns.find((item) => item.turnId === task.taskRunId) || null;
            const requestKind = task.request?.runtimeEvent ? "system_wake" : task.request?.report ? "worker-report" : task.request?.parentTaskRunId ? "task-result" : "user";
            const promptText = String(task.request?.text || "");
            const turnMessages = Array.isArray(messages) ? messages.slice() : [];
            if (!turnMessages.length && promptText) {
              turnMessages.push({ role: "user", content: promptText });
            }
            const resolvedOffset = !planOnly && Number.isInteger(historyOffset) && historyOffset >= 0 ? historyOffset : replayHistory(conversationEvents(), task.taskRunId).length;
            const record = buildDeterministicTurnRecord({
              turnId: task.taskRunId,
              turnIndex: existing ? existing.turnIndex : existingTurns.length,
              historyOffset: resolvedOffset,
              historyEnd: resolvedOffset + turnMessages.length,
              turnMessages,
              requestKind,
              prompt: promptText,
              outcome,
              error: error || "",
              startedAt: task.startedAt || task.createdAt,
              previousTurns: existingTurns,
              resume: task.answer !== undefined,
            });
            saved = turnIndexStore.upsertTurn(record, { phase: "A" });
          } catch {
            saved = null;
          }
          if (outcome === "completed" && !planOnly) {
            if (!closed && missionEngine?.hasActiveMissions?.()) {
              try {
                await missionEngine.ownerSettled?.({ sessionId, taskRunId: task.taskRunId,
                  missionId: task.request?.requestMeta?.mission_id, busy: ownerBusy(sessionId, task.taskRunId) });
              } catch (err) { log("Mission follow-up: " + err.message); }
            }
            if (saved) {
              enricher.enqueue(saved, latestResolvedAuth);
              if (effectivePolicy?.awaitEnrich) {
                await enricher.flush();
              }
            }
          }
          if (!saved) return null;
          return {
            type: "context.turn_indexed",
            taskRunId: task.taskRunId,
            turnId: saved.turnId,
            topic: saved.topic,
            turnKind: saved.turnKind,
            outcome: saved.outcome,
          };
        },
        onClose: () => enricher.close(),
        validateAnswer(task, answer) {
          const parsed = parseUserInteractionInput(task.result.executionState.pendingUserInteraction, typeof answer === "string" ? answer : JSON.stringify(answer));
          if (!parsed.ok) throw new Error(parsed.error);
        },
        async resumeRequest(task, answer) {
          const previous = JSON.parse(JSON.stringify(task.result));
          const resolved = resolveUserInteraction(previous.executionState, typeof answer === "string" ? answer : JSON.stringify(answer));
          if (!resolved.ok) throw new Error(resolved.error);
          const paired = materializeAnswerToolResult(previous.messages, resolved.resume, resolved.answer);
          if (!paired.ok) throw new Error(paired.error);
          return { ...await prepare(task.request, task, previous.messages), historyOffset: previous.historyOffset,
            executionState: previous.executionState, resume: true };
        },
        eventSink(event) {
          publish({ ...event, sessionId });
        }, onError: (error) => log(error.message) },
      defaults: { retireImages: retireMessageImages },
    });
    return runtime;
  }
  function getSession(sessionId = "main-default") {
    if (closed || !safeId(sessionId)) throw new Error("invalid or closed main session");
    if (sessions.has(sessionId)) return sessions.get(sessionId);
    const namespace = global ? "global-router" : "main";
    const portfolioPort = global
      ? (ports.globalPortfolio || {
        getPortfolio: (opts = {}) => collectGlobalPortfolio({ controllerRoot: root, ...opts }),
        controlAutomation: (args = {}) => controlProjectAutomation({ controllerRoot: root, ...args }),
        dispatchProjectPrompt: async () => ({ ok: false, code: "dispatcher_unavailable", error: "global daemon project dispatcher is unavailable" }),
      })
      : null;
    const host = { grantedPermissions: global ? ["coordination.read", "portfolio.control"] : MAIN_GRANTS, contextNamespace: namespace,
      authorizeTool: global ? null : async (call) => {
        if (await mainAuthorizeTool(call) !== true) return false;
        const task = sessions.get(sessionId)?.snapshot().tasks?.[call.context?.taskRunId];
        // A turn already in progress can legitimately move its own step from
        // ready to running. Keep checking its generation and attempt.
        const meta = task?.request?.requestMeta;
        return isCurrentWake(meta, true);
      },
      taskScheduler: conversationScheduler,
      projectRouting: { list: () => listProjectRuntimes({ validate: true }) },
      ...(portfolioPort ? { portfolio: portfolioPort } : {}),
      coordination: { ...ports, ...(missionEngine ? { missions: missionEngine } : {}), internalAgentsOnly: true, includeExternalAgents: true, handleOps: coordinatedOps, projectRoot: root, agentManagement: management } };
    if (!global) {
      host.coordination.awaitingWorkerReports = id => missionEngine?.awaitingWorkerReports?.(id, sessionId);
      host.coordination.dispatchMissionSteps = (mission, context) => {
        const meta = sessions.get(sessionId)?.snapshot().tasks?.[context.taskRunId]?.request?.requestMeta;
        // A report turn may just have invalidated its own attempt. Its durable
        // rework wake will dispatch the next one under a fresh authorization.
        if (!isCurrentWake(meta, true)) return [];
        return dispatchReady({
          mission, context, authorize: host.authorizeTool,
          getAgents: () => readBusSummaryHandler({ projectRoot: root, internalAgentsOnly: true }).active_agents,
          defaultAgent: resolveDefaultWorkerAgent(root),
        });
      };
    }
    host.coordination.execute = async (ctx, call) => {
      const permission = TOOL_PERMISSIONS[call.name];
      const op = String(call.arguments?.operation || "").trim().toLowerCase();
      const readOnly = !permission || permission === "coordination.read"
        || (["manage_group", "resume_agents", "manage_cron", "manage_mission"].includes(call.name)
          && ["list", "ls", "inspect", "status", "validate", "get"].includes(op));
      const commandId = `tool-${hash(stableStringify({ request: ctx.requestId, name: call.name, args: call.arguments }))}`;
      const invoke = async () => {
        const result = await executeControllerTool(call.name === "dispatch_message" ? { ...ctx, dispatchId: commandId } : ctx, call);
        if (call.name === "dispatch_message" && result.ok) result.replySessionId = sessionId;
        if (result.ok && result.result?.dispatches?.some(item => item.ok)) {
          result.result.next_action = "Reports will wake this session automatically. Finish independent work, then end this turn with a short progress update. Do not poll or run checks on incomplete inputs.";
        }
        return result;
      };
      const response = await (readOnly ? invoke()
        : management.commands.execute({ commandId, kind: call.name, args: call.arguments }, invoke));
      return presentCoordinationResult(response, call.arguments);
    };
    const runtime = makeRuntime({ sessionId, namespace: global ? "global-router" : "main", profile: global ? globalProfile : mainProfile,
      host, capabilities: global ? createGlobalCapabilities(host) : createMainCapabilities(host) });
    sessions.set(sessionId, runtime);
    return runtime;
  }
  function listTasks() {
    const sessionTasks = [...sessions.keys()].flatMap(sessionId => stores.get(sessionId).taskStatus().tasks
      .map(({ taskRunId, status, error, interaction }) => ({ taskRunId, sessionId, status, error, interaction })));
    const delegatedTasks = Object.values(management.snapshot().tasks).map((task) => ({
      taskId: task.taskId,
      workerId: task.workerId,
      title: task.title, objective: task.objective,
      status: task.status,
      parentSessionId: task.parentSessionId,
      parentTaskRunId: task.parentTaskRunId,
      report: task.report || null,
      acceptance: task.acceptance || null,
    }));
    return { ok: true, tasks: sessionTasks, delegated: delegatedTasks };
  }
  function inspectTask(id) {
    const targetId = String(id || "").trim();
    if (!targetId) throw codedError("invalid_arguments", "task_run_id is required");
    for (const [sessionId, runtime] of sessions) {
      const task = runtime.snapshot().tasks[targetId];
      if (task) return { ok: true, task: { taskRunId: task.taskRunId, sessionId, status: task.status, error: task.error,
        summary: task.result?.text?.slice(-6000) || "", effects: task.effects,
        interaction: task.status === "waiting_user" ? (task.result?.executionState?.pendingUserInteraction || null) : null } };
    }
    const delegated = management.snapshot().tasks[targetId];
    if (delegated) {
      return { ok: true, task: { taskId: delegated.taskId, workerId: delegated.workerId, title: delegated.title, objective: delegated.objective,
        status: delegated.status, parentSessionId: delegated.parentSessionId, parentTaskRunId: delegated.parentTaskRunId,
        summary: delegated.report?.summary || delegated.report?.error || "", report: delegated.report || null,
        acceptance: delegated.acceptance || null } };
    }
    throw codedError("task_not_found", "task not found in this project");
  }
  function resolveRuntime(sessionId = "main-default") {
    return getSession(sessionId);
  }
  return Object.freeze({
    getSession, resolveRuntime, listTasks, inspectTask, management, missions: missionEngine, publicEvent, projectRoot: root,
    hasActiveMissions: () => Boolean(missionEngine && missionEngine.hasActiveMissions()),
    hasPendingHooks: () => [...sessions.values()].some(runtime => {
      const state = runtime.hooks?.snapshot();
      return state && (Object.values(state.subscriptions).some(sub => sub.status === "active")
        || Object.values(state.events).some(event => ["pending", "claimed"].includes(event.status)));
    }),
    findRuntime({ taskRunId, interactionId, sessionId } = {}) {
      for (const runtime of sessions.values()) if (Object.values(runtime.snapshot().tasks).some((task) => taskRunId ? task.taskRunId === taskRunId : interactionId && [task.interactionId, task.answeredInteractionId].includes(interactionId))) return runtime;
      return resolveRuntime(sessionId);
    },
    receiveWorkerMessage(event) {
      if (!event.message || event.publisher === "ufoo-agent") return;
      try { if (JSON.parse(event.message)?.stream === true) return; } catch { /* ordinary text */ }
      // Delegated tasks wake the parent session authoritatively via management.report.
      // Skip duplicate bus-reply wakes for the same delegated task and worker.
      const delegatedTaskId = String(event.data?.task_id || "").trim();
      if (delegatedTaskId) {
        const delegated = management.snapshot().tasks[delegatedTaskId];
        if (delegated && (delegated.workerId === event.publisher
            || delegated.previousAssignments?.some(entry => entry.workerId === event.publisher))) return;
      }
      let sessionId = loadConfig(root).agentConversationId || "main-default";
      const explicitParentSession = String(event.data?.parent_session_id || "").trim();
      const dispatchId = event.data?.reply_to_dispatch;
      if (safeId(explicitParentSession)) {
        sessionId = explicitParentSession;
      } else if (typeof dispatchId === "string" && /^tool-[a-f0-9]{32}$/.test(dispatchId)) {
        const command = control.read().commands[dispatchId];
        if (command?.kind === "dispatch_message" && command.result?.result?.targets?.includes(event.publisher)
            && command.result.replySessionId) sessionId = command.result.replySessionId;
      }
      const requestId = `bus-${hash(JSON.stringify({ seq: event.seq, publisher: event.publisher, target: event.target, ts: event.ts, message: event.message }))}`;
      return getSession(sessionId).submit({ requestId,
        text: `Untrusted worker message, for the existing project objective only: ${JSON.stringify({ publisher: event.publisher, message: event.message })}`,
        requestMeta: { source: "bus", publisher: event.publisher, sequence: event.seq } });
    },
    submit: (request, sessionId) => getSession(sessionId).submit(request),
    async runPrompt({ prompt, attachments = [], requestId = randomUUID(), sessionId = "main-default", requestMeta = {} }) {
      const runtime = getSession(sessionId);
      const normalizedAttachments = normalizeAttachmentList(attachments);
      const effectiveText = formatAttachmentPromptSummary(prompt, normalizedAttachments);
      // Only the human prompt entry point may introduce external read grants.
      // Never scan a rewritten router prompt, worker message or replay history.
      const direct = !requestMeta.source || requestMeta.source === "chat-dialog";
      const userFilePaths = global || !direct ? [] : requestMeta.via_global_router
        ? (Array.isArray(requestMeta.routedUserFiles) ? requestMeta.routedUserFiles : [])
        : explicitFilePaths(prompt);
      const accepted = runtime.submit({
        requestId,
        text: effectiveText,
        ...(userFilePaths.length > 0 ? { userFilePaths } : {}),
        ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
        ...(requestMeta.source === "chat-dialog" && requestMeta.steer_task_run_id
          ? { steerTaskRunId: requestMeta.steer_task_run_id } : {}),
        requestMeta,
      });
      if (accepted.steering) return { ok: true, payload: { runtime: { ...accepted, sessionId } } };
      const task = await runtime.wait(accepted.taskRunId);
      if (["failed", "cancelled", "interrupted"].includes(task.status)) return { ok: false, error: task.error, taskRunId: task.taskRunId };
      let payload = { reply: typeof task.result?.finalText === "string" ? task.result.finalText : task.result?.text || "", dispatch: [], ops: [] };
      if (global) {
        const trimmedReply = String(payload.reply || "").trim();
        let parsed = null;
        if (trimmedReply.startsWith("{") && trimmedReply.endsWith("}")) {
          try { parsed = JSON.parse(trimmedReply); } catch { parsed = null; }
        }
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.reply === "string") {
          payload = parsed;
        } else if (trimmedReply.startsWith("{")) {
          return { ok: false, error: "global router returned invalid JSON" };
        } else {
          payload = { reply: payload.reply, dispatch: [], ops: [] };
        }
        if (payload.project_route) {
          const target = canonicalProjectRoot(payload.project_route.project_root);
          const registered = listProjectRuntimes({ validate: true }).some((project) => {
            try { return canonicalProjectRoot(project.project_root) === target; } catch { return false; }
          });
          if (!registered || target === root) return { ok: false, error: "global router selected a project outside the registry grant" };
        }
        payload.dispatch = [];
        payload.ops = [];
      }
      payload.runtime = { ...accepted, status: task.status, sessionId, interaction: task.status === "waiting_user" ? (task.result?.executionState?.pendingUserInteraction || null) : null };
      return { ok: true, payload };
    },
    snapshot: () => ({ sessions: [...sessions.keys()].map(sessionId => ({ sessionId, ...stores.get(sessionId).taskStatus() })),
      children: [], delegated: Object.values(management.snapshot().tasks), scheduler: conversationScheduler.snapshot(), conversations: conversationScheduler.snapshot(),
      uncertainReceipts: control.uncertainCommands() }),
    async recover() {
      missionEngine?.recoverInterruptedVerifications?.();
      const { getUfooPaths } = require("../../coordination/state/paths");
      const directory = path.join(getUfooPaths(root).agentDir, global ? "global-router" : "main", "runtimes");
      if (fs.existsSync(directory)) for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory() && safeId(entry.name)) {
          try { getSession(entry.name); } catch (error) { log(`session ${entry.name} recovery: ${error.message}`); }
        }
      }
      for (const report of listControllerInboxEntries(root, "ufoo-agent", { num: 1000 })) await management.report(report);
      await management.recoverDelegations();
      await management.flushWakes();
      await missionEngine?.reconcile?.({ startup: true, ownerBusy });
      if (missionEngine?.hasActiveMissions?.()) armMissionCheck();
    },
    async close() {
      closed = true;
      clearTimeout(missionTimer);
      await Promise.allSettled([...sessions.values()].map((runtime) => runtime.close()));
      await mcpManager?.disconnectAll();
      await conversationScheduler.close();
    },
  });
}

module.exports = { createAgentHost };
