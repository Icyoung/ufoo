"use strict";

const { saveGlobalUcodeConfig, loadGlobalUcodeConfig } = require("../config");
const { resolveModelCapabilities, clampEffortForModel, isAstra63 } = require("../agents/providers/modelCapabilities");
const {
  listProviderModels,
  confirmModelSupported,
} = require("./providers/modelsCatalog");
const {
  normalizeThinkingLevel,
  suggestThinkingLevels,
  applyThinkingLevelToEnv,
  resolveThinkingFromEnvAndConfig,
  DEFAULT_THINKING_LEVEL,
} = require("./thinkingLevels");

function resolveModelRuntime(state = {}, options = {}) {
  // Resolve the same refreshed auth used for inference, including Codex OAuth.
  const { resolveAuthenticatedRuntime } = require("../agents/providers/runtimeConfig");
  return resolveAuthenticatedRuntime({
    workspaceRoot: options.workspaceRoot || process.cwd(),
    provider: options.provider || (state && state.provider) || "",
    model: options.model || (state && state.model) || "",
    fetchImpl: options.fetchImpl,
  });
}

function currentThinkingLevel(state = {}) {
  let configLevel = "";
  try {
    configLevel = String((loadGlobalUcodeConfig() || {}).ucodeThinking || "").trim();
  } catch {
    configLevel = "";
  }
  const fromState = normalizeThinkingLevel(state && state.thinking);
  const resolved = resolveThinkingFromEnvAndConfig({
    env: process.env,
    configLevel: fromState || configLevel,
  });
  return resolved.level || DEFAULT_THINKING_LEVEL;
}

function persistThinkingLevel(state = {}, level = "") {
  const normalized = normalizeThinkingLevel(level);
  if (!normalized) return "";
  if (state && typeof state === "object") state.thinking = normalized;
  try {
    saveGlobalUcodeConfig({ ucodeThinking: normalized });
  } catch {
    // best-effort
  }
  applyThinkingLevelToEnv(normalized, process.env);
  return normalized;
}

/**
 * Fetch models from the configured provider's /models route.
 */
async function listUcodeModels(state = {}, options = {}) {
  const runtime = await resolveModelRuntime(state, options);
  const listed = await listProviderModels({
    ...runtime,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    skipCache: options.skipCache === true,
  });
  return {
    ...listed,
    provider: runtime.provider,
    transport: runtime.transport,
    baseUrl: runtime.baseUrl,
  };
}

/**
 * Apply /model show|set against the live session state.
 * Persists ucodeModel / ucodeThinking so the next launch keeps them.
 * Set validates against the provider models route when available.
 *
 * result.shape:
 *   { action: "show" }
 *   { action: "set", model, thinking? }
 */
async function applyUcodeModelCommand(state = {}, result = {}, options = {}) {
  const action = String((result && result.action) || "").trim().toLowerCase();
  if (action === "show") {
    const model = String((state && state.model) || "").trim() || "(unset)";
    const provider = String((state && state.provider) || "").trim() || "(unset)";
    const thinking = currentThinkingLevel(state);
    const lines = [
      `model: ${model}`,
      `provider: ${provider}`,
      `thinking: ${thinking}`,
      "usage: /model <model-id> [off|minimal|low|medium|high|xhigh|max|ultra|persistent]",
    ];
    try {
      const listed = await listUcodeModels(state, options);
      if (listed.ok && listed.models.length > 0) {
        const sample = listed.models.slice(0, 12);
        lines.push(`models route: ${listed.url}`);
        lines.push(`available (${listed.models.length}): ${sample.join(", ")}${listed.models.length > 12 ? "…" : ""}`);
      } else if (listed.error) {
        lines.push(`models route: ${listed.error}`);
      }
    } catch (err) {
      lines.push(`models route: ${err && err.message ? err.message : "unavailable"}`);
    }
    return {
      ok: true,
      error: "",
      output: lines.join("\n"),
      model: String((state && state.model) || "").trim(),
      thinking,
    };
  }
  if (action === "set") {
    const next = String((result && result.model) || "").trim();
    const thinkingRaw = String((result && result.thinking) || "").trim();
    let thinkingNext = normalizeThinkingLevel(thinkingRaw);
    if (!next) {
      return {
        ok: false,
        error: "usage: /model [model-id] [off|minimal|low|medium|high|xhigh|max|ultra|persistent]",
        output: "usage: /model [model-id] [off|minimal|low|medium|high|xhigh|max|ultra|persistent]",
      };
    }
    if (thinkingRaw && !thinkingNext) {
      return {
        ok: false,
        error: `unknown thinking level "${thinkingRaw}" (use off|minimal|low|medium|high|xhigh|max|ultra|persistent)`,
        output: `unknown thinking level "${thinkingRaw}" (use off|minimal|low|medium|high|xhigh|max|ultra|persistent)`,
      };
    }

    const runtime = await resolveModelRuntime(state, { ...options, model: next });
    const confirmation = await confirmModelSupported({
      ...runtime,
      model: next,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      skipCache: options.skipCache === true,
      strict: options.strict === true,
    });
    if (!confirmation.allowed) {
      return {
        ok: false,
        error: confirmation.error || `model "${next}" is not supported`,
        output: confirmation.error || `model "${next}" is not supported`,
        models: confirmation.models,
      };
    }

    const previous = String((state && state.model) || "").trim();
    const previousThinking = currentThinkingLevel(state);
    if (isAstra63(next) || (thinkingNext || previousThinking) === "persistent") {
      const effort = thinkingNext || previousThinking;
      const resolved = clampEffortForModel({ provider: runtime.provider, model: next,
        requestProfile: runtime.requestProfile, effort,
        catalogMeta: confirmation.catalog?.modelDetails?.find(detail => detail.id === next) });
      if (thinkingNext && resolved !== thinkingNext) {
        const error = `Thinking level "${thinkingNext}" is not available for ${next} on this provider.`;
        return { ok: false, error, output: error };
      }
      if (resolved !== previousThinking) thinkingNext = resolved || DEFAULT_THINKING_LEVEL;
    }
    if (state && typeof state === "object") state.model = next;
    try {
      saveGlobalUcodeConfig({ ucodeModel: next });
    } catch {
      // best-effort persistence
    }
    try {
      process.env.UFOO_UCODE_MODEL = next;
    } catch {
      // ignore env write failures
    }

    const lines = [];
    const modelOutput = previous && previous !== next
      ? `model switched: ${previous} → ${next}`
      : `model set: ${next}`;
    lines.push(modelOutput);

    let appliedThinking = "";
    if (thinkingNext) {
      appliedThinking = persistThinkingLevel(state, thinkingNext);
      if (previousThinking && previousThinking !== appliedThinking) {
        lines.push(`thinking: ${previousThinking} → ${appliedThinking}`);
      } else {
        lines.push(`thinking: ${appliedThinking}`);
      }
    }

    if (confirmation.warning) lines.push(`note: ${confirmation.warning}`);
    if (confirmation.ok && confirmation.models.length > 0) {
      lines.push(`confirmed via models route (${confirmation.models.length} available)`);
    }
    return {
      ok: true,
      error: "",
      output: lines.join("\n"),
      model: next,
      previous,
      thinking: appliedThinking || previousThinking,
      warning: confirmation.warning || "",
      models: confirmation.models,
    };
  }
  return {
    ok: false,
    error: "usage: /model [model-id] [off|minimal|low|medium|high|xhigh|max|ultra|persistent]",
    output: "usage: /model [model-id] [off|minimal|low|medium|high|xhigh|max|ultra|persistent]",
  };
}

/**
 * Build /model completion rows. Prefer a live models-route catalog when
 * provided; otherwise retain only the current model for manual selection.
 * Models are marked hasChildren so the TUI opens a thinking-intensity
 * secondary menu after the id is chosen.
 */
function suggestUcodeModels(state = {}, options = {}) {
  const current = String((state && state.model) || "").trim();
  const remote = Array.isArray(options.models)
    ? options.models.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  const ids = [];
  if (current) ids.push(current);
  for (const id of remote) {
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids.map((id) => ({
    id,
    desc: id === current
      ? "current · pick thinking next"
      : (remote.length > 0 ? "models route · pick thinking next" : "pick thinking next"),
    hasChildren: true,
  }));
}

function suggestUcodeThinkingLevels(state = {}, { model = state.model, catalogMeta } = {}) {
  const current = currentThinkingLevel(state);
  if (!catalogMeta && !isAstra63(model)) return suggestThinkingLevels({ current });
  const caps = catalogMeta || resolveModelCapabilities({ provider: state.provider, model });
  return caps.supports_effort ? suggestThinkingLevels({ current, levels: caps.effort_levels }) : [];
}

module.exports = {
  applyUcodeModelCommand,
  suggestUcodeModels,
  suggestUcodeThinkingLevels,
  listUcodeModels,
  currentThinkingLevel,
  persistThinkingLevel,
};
