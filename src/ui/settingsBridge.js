"use strict";

/**
 * Dashboard settings snapshots never carry provider credentials.
 */

const PROVIDER_OPTIONS = Object.freeze([
  { label: "codex", value: "codex-cli" },
  { label: "claude", value: "claude-cli" },
  { label: "agy", value: "agy-cli" },
  { label: "kimi", value: "kimi-cli" },
  { label: "grok", value: "grok-cli" },
  { label: "custom", value: "custom" },
]);

const REVIEW_PREFERENCES = {
  change_review_enabled: "changeReviewEnabled",
  change_review_metrics: "changeReviewMetrics",
};

function hasReviewSettings(patch) {
  return !!patch && (Object.hasOwn(patch, "change_review_mode")
    || Object.keys(REVIEW_PREFERENCES).some(key => Object.hasOwn(patch, key)));
}

function buildSettingsSnapshot(settings = {}) {
  const { normalizeAgentProvider, normalizeWorkerDefaults, normalizeDefaultWorkerAgent } = require("../config");
  const agentProvider = normalizeAgentProvider(settings.agentProvider || "codex-cli");
  const workerDefaults = normalizeWorkerDefaults(settings.workerDefaults, settings);
  const defaultWorkerAgent = normalizeDefaultWorkerAgent(settings.defaultWorkerAgent);
  return {
    agent_provider: agentProvider,
    agent_model: settings.agentModel || "",
    agent_thinking: settings.agentThinking || "medium",
    custom_base_url: settings.agentBaseUrl || "",
    custom_key_set: Boolean(settings.agentApiKey),
    worktree_policy: settings.worktreePolicy || "never",
    permission_mode: settings.permissionMode || "auto_edit",
    agent_permission_mode: settings.agentPermissionMode || settings.permissionMode || "auto_edit",
    image_provider: settings.imageProvider || "auto",
    change_review_mode: settings.changeReviewMode || "ask",
    change_review_enabled: settings.changeReviewEnabled !== false,
    change_review_metrics: settings.changeReviewMetrics === true,
    default_worker_agent: defaultWorkerAgent,
    acp_agents: Array.isArray(settings.acpAgents) ? settings.acpAgents : [],
    worker_defaults: {
      ucode: { ...workerDefaults.ucode },
      codex: { ...workerDefaults.codex },
      claude: { ...workerDefaults.claude },
    },
    provider_options: PROVIDER_OPTIONS.map((opt) => ({ ...opt })),
  };
}

function applySettingsPatch(projectRoot, patch = {}, options = {}) {
  const fs = require("fs");
  const {
    configPath,
    globalConfigPath,
    loadConfig,
    saveConfig,
    saveGlobalDefaultWorkerAgent,
    IMAGE_PROVIDERS,
    saveGlobalImageProvider,
    REVIEW_MODES,
    saveGlobalReviewMode,
    normalizeAgentProvider,
    normalizeOptionalProvider,
    normalizeWorkerDefaults,
    normalizeWorkerAgentSpec,
    defaultAgentModelForProvider,
  } = require("../config");
  const { normalizeThinkingLevel, THINKING_LEVEL_ORDER } = require("../agents/providers/thinkingLevels");
  const { clampEffortForModel } = require("../agents/providers/modelCapabilities");
  const current = loadConfig(projectRoot);
  const next = {};
  const changeMode = Object.hasOwn(patch, "change_review_mode");
  const changeImages = Object.hasOwn(patch, "image_provider");
  if (changeImages && !IMAGE_PROVIDERS.includes(patch.image_provider)) return { ok: false, error: "Invalid image provider" };
  if (changeMode && !REVIEW_MODES.includes(patch.change_review_mode)) return { ok: false, error: "Invalid change review mode" };
  for (const [key, field] of Object.entries(REVIEW_PREFERENCES)) {
    if (!Object.hasOwn(patch, key)) continue;
    if (typeof patch[key] !== "boolean") return { ok: false, error: "Review settings must be booleans" };
    next[field] = patch[key];
  }
  if (patch.agent_provider != null || patch.agentProvider != null) {
    next.agentProvider = normalizeAgentProvider(patch.agent_provider || patch.agentProvider);
    if (next.agentProvider !== current.agentProvider) next.agentModel = defaultAgentModelForProvider(next.agentProvider);
  }
  for (const [snake, camel] of [["agent_model", "agentModel"], ["agent_base_url", "agentBaseUrl"], ["agent_api_key", "agentApiKey"]]) {
    if (patch[snake] != null || patch[camel] != null) next[camel] = String(patch[snake] ?? patch[camel]).trim();
  }
  if (patch.worktree_policy != null || patch.worktreePolicy != null) {
    const rawPolicy = String(patch.worktree_policy ?? patch.worktreePolicy).trim().toLowerCase();
    if (!["auto", "always", "never"].includes(rawPolicy)) {
      return { ok: false, error: "Worktree policy must be auto, always, or never" };
    }
    next.worktreePolicy = rawPolicy;
  }
  if (patch.permission_mode != null || patch.permissionMode != null) {
    const rawPerm = String(patch.permission_mode ?? patch.permissionMode).trim().toLowerCase();
    if (!["supervised", "auto_edit", "full_access"].includes(rawPerm)) {
      return { ok: false, error: "Permission mode must be supervised, auto_edit, or full_access" };
    }
    next.permissionMode = rawPerm;
  }
  if (patch.agent_permission_mode != null || patch.agentPermissionMode != null) {
    const rawAgentPerm = String(patch.agent_permission_mode ?? patch.agentPermissionMode).trim().toLowerCase();
    if (!rawAgentPerm) {
      next.agentPermissionMode = "";
    } else if (!["supervised", "auto_edit", "full_access"].includes(rawAgentPerm)) {
      return { ok: false, error: "Permission mode must be supervised, auto_edit, or full_access" };
    } else {
      next.agentPermissionMode = rawAgentPerm;
    }
  }
  let syncedGlobalDefaultWorker = false;
  if (patch.default_worker_agent != null || patch.defaultWorkerAgent != null) {
    const rawWorker = String(patch.default_worker_agent ?? patch.defaultWorkerAgent).trim();
    const normalizedWorker = normalizeWorkerAgentSpec(rawWorker);
    if (!normalizedWorker) {
      return { ok: false, error: "Default worker engine must be codex, claude, ucode, agy, or acp:<id>" };
    }
    if (options && options.syncGlobal === true) {
      saveGlobalDefaultWorkerAgent(normalizedWorker);
      syncedGlobalDefaultWorker = true;
      if (configPath(projectRoot) !== globalConfigPath() && fs.existsSync(configPath(projectRoot))) {
        next.defaultWorkerAgent = null;
      }
    } else {
      next.defaultWorkerAgent = normalizedWorker;
    }
  }
  if (Array.isArray(patch.acp_agents) || Array.isArray(patch.acpAgents)) {
    next.acpAgents = patch.acp_agents ?? patch.acpAgents;
  }
  const rawWorkerDefaults = patch.worker_defaults ?? patch.workerDefaults;
  if (rawWorkerDefaults && typeof rawWorkerDefaults === "object" && !Array.isArray(rawWorkerDefaults)) {
    const existingDefaults = normalizeWorkerDefaults(current.workerDefaults, current);
    const mergedDefaults = {
      ucode: { ...existingDefaults.ucode },
      codex: { ...existingDefaults.codex },
      claude: { ...existingDefaults.claude },
    };
    const effectiveMainProvider = next.agentProvider || current.agentProvider || "codex-cli";
    for (const engine of ["ucode", "codex", "claude"]) {
      const entry = rawWorkerDefaults[engine];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const cur = mergedDefaults[engine];
      const hasProvider = Object.prototype.hasOwnProperty.call(entry, "provider");
      const rawProv = hasProvider ? String(entry.provider ?? "").trim() : cur.provider;
      let nextProv = cur.provider;
      if (hasProvider) {
        if (!rawProv && engine === "ucode") {
          nextProv = "";
        } else if (!rawProv) {
          nextProv = engine === "claude" ? "claude-cli" : "codex-cli";
        } else {
          const normalizedProv = normalizeOptionalProvider(rawProv);
          if (!normalizedProv) {
            return { ok: false, error: `Unsupported provider for ${engine}: ${rawProv}` };
          }
          nextProv = normalizedProv;
        }
      }
      const providerChangedForEngine = nextProv !== cur.provider;
      const hasModel = Object.prototype.hasOwnProperty.call(entry, "model");
      let nextModel = hasModel
        ? String(entry.model ?? "").trim()
        : (providerChangedForEngine ? (nextProv ? defaultAgentModelForProvider(nextProv) : "") : cur.model);
      const hasThinking = Object.prototype.hasOwnProperty.call(entry, "thinking");
      let nextThinking = cur.thinking;
      if (hasThinking) {
        const rawT = String(entry.thinking ?? "").trim();
        if (!rawT) {
          nextThinking = "";
        } else {
          const normalizedT = normalizeThinkingLevel(rawT);
          if (!normalizedT) {
            return { ok: false, error: `Thinking must be ${THINKING_LEVEL_ORDER.join(", ")}` };
          }
          nextThinking = normalizedT;
        }
      }
      const effectiveProv = nextProv || effectiveMainProvider;
      if (nextThinking) {
        nextThinking = clampEffortForModel({
          provider: effectiveProv,
          model: nextModel || defaultAgentModelForProvider(effectiveProv),
          effort: nextThinking,
        }) || nextThinking;
      }
      mergedDefaults[engine] = {
        provider: nextProv,
        model: nextModel,
        thinking: nextThinking,
      };
    }
    next.workerDefaults = mergedDefaults;
  }
  if (next.agentBaseUrl) {
    try {
      const url = new URL(next.agentBaseUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
    } catch { return { ok: false, error: "API URL must be an http(s) URL without embedded credentials" }; }
  }
  if (next.agentProvider === "custom" && !(next.agentBaseUrl ?? current.agentBaseUrl)) {
    return { ok: false, error: "Configure the custom API URL first" };
  }
  const effectiveProvider = next.agentProvider || current.agentProvider || "codex-cli";
  const effectiveModel = next.agentModel !== undefined ? next.agentModel : current.agentModel;
  const modelCapabilities = {
    provider: effectiveProvider,
    model: effectiveModel || defaultAgentModelForProvider(effectiveProvider),
    requestProfile: options.catalog?.requestProfile,
    catalogMeta: options.catalog?.modelDetails?.find(item => item.id === effectiveModel),
  };
  if (patch.agent_thinking != null || patch.agentThinking != null) {
    const normalized = normalizeThinkingLevel(patch.agent_thinking ?? patch.agentThinking);
    if (!normalized) return { ok: false, error: `Thinking must be ${THINKING_LEVEL_ORDER.join(", ")}` };
    next.agentThinking = clampEffortForModel({
      ...modelCapabilities,
      effort: normalized,
    }) || normalized;
  } else if (next.agentProvider !== undefined || next.agentModel !== undefined) {
    const clamped = clampEffortForModel({
      ...modelCapabilities,
      effort: current.agentThinking || "medium",
    });
    if (clamped && clamped !== current.agentThinking) {
      next.agentThinking = clamped;
    }
  }
  const providerChanged = Boolean(next.agentProvider && next.agentProvider !== current.agentProvider);
  const modelChanged = next.agentModel != null && next.agentModel !== current.agentModel;
  if (providerChanged || modelChanged) next.agentModelRevision = (Number(current.agentModelRevision) || 0) + 1;
  if (Object.keys(next).length === 0 && !syncedGlobalDefaultWorker && !changeMode && !changeImages) {
    return { ok: false, error: "empty settings patch" };
  }
  const saved = Object.keys(next).length > 0 ? saveConfig(projectRoot, next) : loadConfig(projectRoot);
  if (changeMode) saveGlobalReviewMode(patch.change_review_mode);
  if (changeImages) saveGlobalImageProvider(patch.image_provider);
  return { ok: true, providerChanged: current.agentProvider !== saved.agentProvider, settings: buildSettingsSnapshot(loadConfig(projectRoot)) };
}

module.exports = {
  PROVIDER_OPTIONS,
  hasReviewSettings,
  buildSettingsSnapshot,
  applySettingsPatch,
};
