"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { THINKING_LEVEL_ORDER, normalizeThinkingLevel } = require("./thinkingLevels");

let codexCacheState = { path: "", mtimeMs: 0, map: {} };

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
    const raw = item && typeof item === "object" ? (item.effort || item.level || item.id || item.value) : item;
    const norm = normalizeThinkingLevel(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out.sort((a, b) => THINKING_LEVEL_ORDER.indexOf(a) - THINKING_LEVEL_ORDER.indexOf(b));
}

function readCodexModelsCacheMeta(codexHome = "") {
  const home = String(codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex")).trim();
  const file = path.join(home, "models_cache.json");
  try {
    const stat = fs.statSync(file);
    if (codexCacheState.path === file && codexCacheState.mtimeMs === stat.mtimeMs) {
      return codexCacheState.map;
    }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const items = Array.isArray(parsed?.models) ? parsed.models : [];
    const map = {};
    for (const item of items) {
      const id = String(item?.slug || item?.id || item?.model || "").trim();
      if (!id) continue;
      const levels = normalizeEffortList(item.supported_reasoning_levels);
      const def = normalizeThinkingLevel(item.default_reasoning_level);
      if (levels.length > 0 || def) {
        map[id] = {
          supported_reasoning_levels: levels,
          default_reasoning_level: def,
        };
      }
    }
    codexCacheState = { path: file, mtimeMs: stat.mtimeMs, map };
    return map;
  } catch {
    return {};
  }
}

function resolveCodexModelCapabilities(modelId = "", serverMeta = null) {
  const m = String(modelId || "").trim();
  const lower = m.toLowerCase();
  const fromServer = normalizeEffortList(serverMeta?.supported_reasoning_levels);
  if (fromServer.length > 0) {
    const def = normalizeThinkingLevel(serverMeta?.default_reasoning_level);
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

function resolveModelCapabilities({ provider = "", model = "", serverMeta = null, catalogMeta = null, codexHome = "" } = {}) {
  const family = normalizeProviderFamily(provider);
  const id = String(model || "").trim();
  const effectiveMeta = serverMeta || catalogMeta || null;
  if (family === "codex" || family === "openai") {
    const meta = effectiveMeta || (family === "codex" && id ? readCodexModelsCacheMeta(codexHome)[id] : null);
    return resolveCodexModelCapabilities(id, meta);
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

function clampEffortForModel({ provider = "", model = "", effort = "", serverMeta = null, catalogMeta = null, codexHome = "" } = {}) {
  const caps = resolveModelCapabilities({ provider, model, serverMeta: serverMeta || catalogMeta, codexHome });
  if (!caps.supports_effort || caps.effort_levels.length === 0) return "";
  const normalized = normalizeThinkingLevel(effort);
  if (!normalized) return caps.default_effort || caps.effort_levels[0];
  if (caps.effort_levels.includes(normalized)) return normalized;
  const targetIdx = THINKING_LEVEL_ORDER.indexOf(normalized);
  let best = caps.default_effort || caps.effort_levels[0];
  let bestDist = Infinity;
  for (const candidate of caps.effort_levels) {
    const idx = THINKING_LEVEL_ORDER.indexOf(candidate);
    const dist = Math.abs(idx - targetIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

function buildModelDetails({ provider = "", models = [], serverMetaMap = {}, catalogMeta = null, codexHome = "" } = {}) {
  const family = normalizeProviderFamily(provider);
  const codexCache = family === "codex" ? readCodexModelsCacheMeta(codexHome) : {};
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
    return resolveModelCapabilities({ provider, model: id, serverMeta, codexHome });
  });
}

module.exports = {
  normalizeProviderFamily,
  normalizeEffortList,
  readCodexModelsCacheMeta,
  resolveModelCapabilities,
  clampEffortForModel,
  buildModelDetails,
};
