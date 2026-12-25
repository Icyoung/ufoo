"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { THINKING_LEVEL_ORDER, normalizeThinkingLevel } = require("./thinkingLevels");

let codexCacheState = { path: "", stamp: "", fetchedAt: undefined, mtimeMs: 0, freshMap: {}, staleMap: {} };
const ASTRA_63 = /^gpt-6\.3-astra(?:-\d{4}-\d\d-\d\d)?$/i;
const ASTRA_FIXED = ["low", "medium", "high", "xhigh", "max"];

function isAstra63(model) {
  return ASTRA_63.test(String(model || "").trim());
}

function normalizeProviderFamily(provider = "") {
  const p = String(provider || "").trim().toLowerCase();
  if (!p) return "";
  if (p === "codex" || p === "codex-cli") return "codex";
  if (p === "openai") return "openai";
  if (p === "claude" || p === "claude-cli" || p === "claude-code" || p === "anthropic") return "claude";
  if (p === "agy" || p === "agy-cli" || p === "antigravity" || p === "acp:agy") return "agy";
  if (p === "kimi" || p === "kimi-cli" || p === "acp:kimi") return "kimi";
  if (p === "grok" || p === "grok-cli" || p === "grok-build" || p === "grok-shell" || p === "xai" || p === "acp:grok") return "grok";
  if (p === "custom") return "custom";
  return p;
}

function normalizeEffortList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const raw = item && typeof item === "object" ? (item.effort || item.reasoningEffort || item.level || item.id || item.value) : item;
    const norm = normalizeThinkingLevel(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out.sort((a, b) => THINKING_LEVEL_ORDER.indexOf(a) - THINKING_LEVEL_ORDER.indexOf(b));
}

const CODEX_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function parseValidatedContextMeta(item = {}, { stale = false } = {}) {
  if (stale || !item || typeof item !== "object") return null;
  const cw = item.context_window;
  if (!Number.isSafeInteger(cw) || cw < 4096 || cw > 2_000_000) return null;
  const rawPct = item.effective_context_window_percent;
  if (rawPct !== undefined && (typeof rawPct !== "number" || !Number.isFinite(rawPct))) return null;
  const pct = rawPct === undefined ? 100 : rawPct;
  if (pct <= 0 || pct > 100) return null;
  const maxCw = item.max_context_window;
  if (maxCw !== undefined && (!Number.isSafeInteger(maxCw) || maxCw < cw || maxCw > 5_000_000)) {
    return null;
  }
  const effective = Math.floor((cw * pct) / 100);
  if (!Number.isSafeInteger(effective) || effective < 4096 || effective > cw) return null;
  return {
    context_window: cw,
    effective_context_window_percent: pct,
    effective_context_window: effective,
    ...(maxCw !== undefined ? { max_context_window: maxCw } : {}),
  };
}

function isCodexCacheStale(parsed, stat, nowMs = Date.now()) {
  if (parsed && parsed.fetched_at !== undefined) {
    const fetchedMs = Date.parse(String(parsed.fetched_at || ""));
    if (!Number.isFinite(fetchedMs)) return true;
    const age = nowMs - fetchedMs;
    return age > CODEX_CACHE_MAX_AGE_MS || age < -24 * 60 * 60 * 1000;
  }
  if (stat && Number.isFinite(stat.mtimeMs)) {
    return (nowMs - stat.mtimeMs) > CODEX_CACHE_MAX_AGE_MS;
  }
  return false;
}

function fileCacheStamp(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    const mtimeMs = Number(stat.mtimeNs) / 1e6;
    return {
      stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
    };
  } catch {
    const stat = fs.statSync(file);
    return {
      stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
      mtimeMs: stat.mtimeMs,
    };
  }
}

function readCodexModelsCacheMeta(codexHome = "") {
  const home = String(codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex")).trim();
  const file = path.join(home, "models_cache.json");
  try {
    const { stamp, mtimeMs } = fileCacheStamp(file);
    if (codexCacheState.path === file && codexCacheState.stamp === stamp) {
      const staleNow = isCodexCacheStale(
        codexCacheState.fetchedAt !== undefined ? { fetched_at: codexCacheState.fetchedAt } : null,
        { mtimeMs: codexCacheState.mtimeMs },
      );
      return staleNow ? codexCacheState.staleMap : codexCacheState.freshMap;
    }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const items = Array.isArray(parsed?.models) ? parsed.models : [];
    const freshMap = {};
    const staleMap = {};
    for (const item of items) {
      const id = String(item?.slug || item?.id || item?.model || "").trim();
      if (!id) continue;
      const listed = item.supported_reasoning_levels ?? item.supportedReasoningEfforts;
      const def = normalizeThinkingLevel(item.default_reasoning_level ?? item.defaultReasoningEffort);
      const base = {
        ...(Array.isArray(item.input_modalities) && { input_modalities: item.input_modalities }),
        ...(Array.isArray(listed) && { supported_reasoning_levels: normalizeEffortList(listed) }),
        default_reasoning_level: def,
        ...(item.multi_agent_reasoning_effort ? { multi_agent_reasoning_effort: normalizeThinkingLevel(item.multi_agent_reasoning_effort) } : {}),
      };
      const hasBase = Array.isArray(listed) || Boolean(def) || Array.isArray(item.input_modalities);
      const ctx = parseValidatedContextMeta(item, { stale: false });
      if (hasBase) staleMap[id] = base;
      if (hasBase || ctx) freshMap[id] = { ...base, ...(ctx || {}) };
    }
    const fetchedAt = parsed && parsed.fetched_at !== undefined ? parsed.fetched_at : undefined;
    codexCacheState = { path: file, stamp, fetchedAt, mtimeMs, freshMap, staleMap };
    const staleNow = isCodexCacheStale(
      fetchedAt !== undefined ? { fetched_at: fetchedAt } : null,
      { mtimeMs },
    );
    return staleNow ? staleMap : freshMap;
  } catch {
    return {};
  }
}

function resolveCodexSubscriptionContextWindow(modelId = "", { codexHome = "" } = {}) {
  const id = String(modelId || "").trim();
  if (!id) return null;
  const meta = readCodexModelsCacheMeta(codexHome)[id];
  if (!meta || !Number.isSafeInteger(meta.effective_context_window) || meta.effective_context_window < 4096) {
    return null;
  }
  return {
    contextWindow: meta.effective_context_window,
    source: "codex_models_cache",
  };
}

function acceptsImageInput({ provider, model, codexHome, inputModalities, input_modalities } = {}) {
  const name = String(model || "").trim();
  const family = normalizeProviderFamily(provider);
  const modalities = inputModalities ?? input_modalities
    ?? (family === "codex" ? readCodexModelsCacheMeta(codexHome)[name]?.input_modalities : null);
  if (Array.isArray(modalities)) return modalities.includes("image");
  if (/(?:^|-)(?:spark|text-only|embedding|tts|transcribe)(?:-|$)/i.test(name)) return false;
  // Some providers only return an identifier. This fallback describes input
  // capabilities. The authorized image service is resolved independently.
  const id = name.toLowerCase().split("/").pop();
  const gpt = /^(?:gpt-(?:4o|4\.1|[56](?:\.\d+)?)|o[134]|codex-mini)(?:-|$)/.test(id);
  if (family === "codex") return gpt;
  if (!["openai", "custom", "agy", "grok", "kimi", "claude"].includes(family)) return false;
  return gpt
    || /^grok-(?:4|[23]-vision)(?:[.-]|$)/.test(id)
    || /^gemini-(?:1\.5|[234])(?:[.-]|$)/.test(id)
    || /^(?:claude-[345]|(?:claude-)?(?:opus|sonnet|haiku|fable))(?:[.-]|$)/.test(id)
    || /^(?:(?:kimi-)?k(?:2\.[5-9]|3)|kimi-for-coding)(?:[.-]|$)/.test(id)
    || /^qwen[\w.-]*-vl(?:-|$)/.test(id);
}

function resolveCodexModelCapabilities(modelId = "", serverMeta = null, { subscription, responses } = {}) {
  const m = String(modelId || "").trim();
  const lower = m.toLowerCase();
  const fromServer = normalizeEffortList(serverMeta?.supported_reasoning_levels
    ?? serverMeta?.supportedReasoningEfforts ?? serverMeta?.supportedEffortLevels ?? serverMeta?.effort_levels);
  const def = normalizeThinkingLevel(serverMeta?.default_reasoning_level
    ?? serverMeta?.defaultReasoningEffort ?? serverMeta?.defaultEffortLevel ?? serverMeta?.default_effort);
  if (isAstra63(m)) {
    // Ultra is a Codex harness option. Persistent is an opt-in Responses mode,
    // never a fallback for an unsupported fixed effort.
    const allowed = subscription ? [...ASTRA_FIXED, "ultra", "persistent"]
      : responses ? [...ASTRA_FIXED, "persistent"] : ASTRA_FIXED;
    const offered = fromServer.filter(level => allowed.includes(level));
    const reported = serverMeta?.supported_reasoning_levels ?? serverMeta?.supportedReasoningEfforts
      ?? serverMeta?.supportedEffortLevels ?? serverMeta?.effort_levels;
    const levels = Array.isArray(reported) ? offered : [...allowed];
    if (serverMeta?.supports_effort === false || !levels.length) {
      return { id: m, effort_levels: [], default_effort: "", supports_effort: false };
    }
    return { id: m, effort_levels: levels, supports_effort: true,
      default_effort: def !== "persistent" && levels.includes(def) ? def
        : (levels.includes("medium") ? "medium" : levels.find(level => level !== "persistent") || "") };
  }
  if (fromServer.length > 0) {
    return {
      id: m,
      effort_levels: fromServer,
      default_effort: fromServer.includes(def) ? def : (fromServer.includes("medium") ? "medium" : fromServer[0]),
      supports_effort: true,
    };
  }
  if (/^gpt-4(?:o|\.1|-\d|$)/i.test(lower) && !/reasoning/i.test(lower)) {
    return { id: m, effort_levels: [], default_effort: "", supports_effort: false };
  }
  if (/^o[134](?:-|$)/i.test(lower)) {
    return { id: m, effort_levels: ["low", "medium", "high"], default_effort: "medium", supports_effort: true };
  }
  if (/^gpt-6-luna(?:$|-)/i.test(lower)) {
    return { id: m, effort_levels: ["low", "medium", "high", "xhigh", "max"], default_effort: "medium", supports_effort: true };
  }
  if (/^gpt-(?:5|6)/i.test(lower) || /codex/i.test(lower)) {
    return {
      id: m,
      effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
      default_effort: "medium",
      supports_effort: true,
    };
  }
  return { id: m, effort_levels: ["low", "medium", "high", "xhigh"], default_effort: "medium", supports_effort: true };
}

function resolveClaudeModelCapabilities(modelId = "", serverMeta = null) {
  const m = String(modelId || "").trim();
  const lower = m.toLowerCase();
  const fromServer = normalizeEffortList(serverMeta?.supported_reasoning_levels || serverMeta?.supportedEffortLevels);
  if (fromServer.length > 0) {
    const def = normalizeThinkingLevel(serverMeta?.default_reasoning_level || serverMeta?.defaultEffortLevel);
    return {
      id: m,
      effort_levels: fromServer,
      default_effort: fromServer.includes(def) ? def : (fromServer.includes("medium") ? "medium" : fromServer[0]),
      supports_effort: true,
    };
  }
  // Opus 5.5 always uses adaptive thinking and cannot disable thinking ("off" unsupported).
  if (/^(?:claude-)?opus-5[.-]5(?:$|-)/i.test(lower)) {
    return { id: m, effort_levels: ["low", "medium", "high", "xhigh", "max"], default_effort: "medium", supports_effort: true };
  }
  // Claude 4.7 / 4.8 / 5.x Opus & Sonnet support low..max including xhigh.
  if (/^(?:claude-)?(?:opus|sonnet)-(?:4[.-][789]|5(?:[.-]\d+)?)(?:$|-)/i.test(lower)) {
    return { id: m, effort_levels: ["off", "low", "medium", "high", "xhigh", "max"], default_effort: "medium", supports_effort: true };
  }
  // Claude 4.6 Opus & Sonnet predate xhigh effort.
  if (/^(?:claude-)?(?:opus|sonnet)-4[.-]6(?:$|-)/i.test(lower)) {
    return { id: m, effort_levels: ["off", "low", "medium", "high", "max"], default_effort: "medium", supports_effort: true };
  }
  // Haiku 5.5 supports adaptive thinking up to high.
  if (/^(?:claude-)?haiku-5[.-]5(?:$|-)/i.test(lower)) {
    return { id: m, effort_levels: ["off", "low", "medium", "high"], default_effort: "medium", supports_effort: true };
  }
  // Older Claude 4.0 / 4.5 / 3.7 Sonnet/Opus support standard thinking toggle/levels.
  if (/^(?:claude-)?(?:opus|sonnet)-(?:4(?:[.-][0-5])?|3[.-]7)(?:$|-)/i.test(lower)) {
    return { id: m, effort_levels: ["off", "low", "medium", "high"], default_effort: "medium", supports_effort: true };
  }
  // Non-reasoning Haiku 3.5 / 4.5 and Claude 3.x models.
  if (/^(?:claude-)?(?:haiku-(?:3|4[.-][0-5])|3[.-][05]|3-)/i.test(lower)) {
    return { id: m, effort_levels: [], default_effort: "", supports_effort: false };
  }
  return { id: m, effort_levels: ["off", "low", "medium", "high", "max"], default_effort: "medium", supports_effort: true };
}

function resolveAgyModelCapabilities(modelId = "", serverMeta = null) {
  const m = String(modelId || "").trim();
  const lower = m.toLowerCase();
  const fromServer = normalizeEffortList(serverMeta?.supported_reasoning_levels);
  if (fromServer.length > 0) {
    const def = normalizeThinkingLevel(serverMeta?.default_reasoning_level);
    return {
      id: m,
      effort_levels: fromServer,
      default_effort: fromServer.includes(def) ? def : fromServer[0],
      supports_effort: true,
    };
  }
  // AGY models that bake the reasoning tier into the model slug itself (e.g. gemini-4-neon-xhigh).
  const tierMatch = lower.match(/-(minimal|low|medium|high|xhigh|max)$/);
  if (tierMatch) {
    const tier = normalizeThinkingLevel(tierMatch[1]);
    return { id: m, effort_levels: ["low", "medium", "high", "xhigh"], default_effort: tier, supports_effort: true };
  }
  if (/^claude-/i.test(lower)) {
    if (/thinking/i.test(lower)) {
      return { id: m, effort_levels: ["low", "medium", "high", "max"], default_effort: "medium", supports_effort: true };
    }
    return resolveClaudeModelCapabilities(m, serverMeta);
  }
  if (/^gemini-3/i.test(lower)) {
    if (/flash/i.test(lower)) {
      return { id: m, effort_levels: ["minimal", "low", "medium", "high"], default_effort: "medium", supports_effort: true };
    }
    return { id: m, effort_levels: ["low", "high"], default_effort: "high", supports_effort: true };
  }
  if (/^gemini-2\.5|thinking/i.test(lower)) {
    return { id: m, effort_levels: ["off", "low", "medium", "high", "max"], default_effort: "medium", supports_effort: true };
  }
  if (/^gemini-/i.test(lower)) {
    return { id: m, effort_levels: ["low", "medium", "high"], default_effort: "medium", supports_effort: true };
  }
  return { id: m, effort_levels: ["low", "medium", "high"], default_effort: "medium", supports_effort: true };
}

function resolveKimiModelCapabilities(modelId = "") {
  const m = String(modelId || "").trim();
  const lower = m.toLowerCase();
  if (/^(?:kimi-k2-(?:0905|0711|turbo)|moonshot-v1)/i.test(lower)) {
    return { id: m, effort_levels: [], default_effort: "", supports_effort: false };
  }
  return { id: m, effort_levels: ["off", "low", "medium", "high"], default_effort: "medium", supports_effort: true };
}

function resolveGrokModelCapabilities(modelId = "") {
  const m = String(modelId || "").trim();
  const lower = m.toLowerCase();
  if (!lower || /^grok-(?:4|3-mini)|reasoning/i.test(lower)) {
    return { id: m, effort_levels: ["low", "medium", "high"], default_effort: "medium", supports_effort: true };
  }
  return { id: m, effort_levels: [], default_effort: "", supports_effort: false };
}

function resolveModelCapabilities({ provider = "", model = "", serverMeta = null, catalogMeta = null, codexHome = "", requestProfile = "" } = {}) {
  const family = normalizeProviderFamily(provider);
  const id = String(model || "").trim();
  const effectiveMeta = serverMeta || catalogMeta || null;
  if (family === "codex" || family === "openai" || (family === "custom" && isAstra63(id))) {
    const subscription = family === "codex" && (!requestProfile || requestProfile === "codex-subscription");
    const meta = effectiveMeta || (subscription && id ? readCodexModelsCacheMeta(codexHome)[id] : null);
    return resolveCodexModelCapabilities(id, meta, { subscription, responses: requestProfile === "openai-responses" });
  }
  if (family === "claude") return resolveClaudeModelCapabilities(id, effectiveMeta);
  if (family === "agy") return resolveAgyModelCapabilities(id, effectiveMeta);
  if (family === "kimi") return resolveKimiModelCapabilities(id);
  if (family === "grok") return resolveGrokModelCapabilities(id);
  if (family === "custom") {
    return { id, effort_levels: ["off", "low", "medium", "high", "xhigh", "max"], default_effort: "medium", supports_effort: true };
  }
  return { id, effort_levels: ["off", "low", "medium", "high"], default_effort: "medium", supports_effort: true };
}

function clampEffortForModel({ effort = "", ...options } = {}) {
  const caps = resolveModelCapabilities(options);
  if (!caps.supports_effort || caps.effort_levels.length === 0) return "";
  const normalized = normalizeThinkingLevel(effort);
  if (normalized && caps.effort_levels.includes(normalized)) return normalized;
  const fallback = caps.default_effort && caps.default_effort !== "persistent" ? caps.default_effort
    : caps.effort_levels.find(level => level !== "persistent") || "";
  if (!normalized || normalized === "persistent") return fallback;
  const targetIdx = THINKING_LEVEL_ORDER.indexOf(normalized);
  let best = fallback;
  let bestDist = Infinity;
  for (const candidate of caps.effort_levels) {
    if (candidate === "persistent") continue;
    const idx = THINKING_LEVEL_ORDER.indexOf(candidate);
    const dist = Math.abs(idx - targetIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

function buildModelDetails({ provider = "", models = [], serverMetaMap = {}, catalogMeta = null, codexHome = "", requestProfile = "" } = {}) {
  const family = normalizeProviderFamily(provider);
  const codexCache = family === "codex" && (!requestProfile || requestProfile === "codex-subscription")
    ? readCodexModelsCacheMeta(codexHome) : {};
  const metaLookup = { ...(serverMetaMap && typeof serverMetaMap === "object" ? serverMetaMap : {}) };
  if (Array.isArray(catalogMeta)) {
    for (const item of catalogMeta) {
      if (item && item.id) metaLookup[item.id] = item;
    }
  } else if (catalogMeta && typeof catalogMeta === "object") {
    Object.assign(metaLookup, catalogMeta);
  }
  return (Array.isArray(models) ? models : []).map((rawId) => {
    const id = String(rawId || "").trim();
    const serverMeta = metaLookup[id] || codexCache[id] || null;
    return resolveModelCapabilities({ provider, model: id, serverMeta, codexHome, requestProfile });
  });
}

module.exports = {
  acceptsImageInput,
  isAstra63,
  normalizeProviderFamily,
  normalizeEffortList,
  readCodexModelsCacheMeta,
  resolveCodexSubscriptionContextWindow,
  resolveModelCapabilities,
  clampEffortForModel,
  buildModelDetails,
};
