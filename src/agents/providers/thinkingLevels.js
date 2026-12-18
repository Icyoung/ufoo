"use strict";

/**
 * Shared thinking/reasoning effort levels across all providers and harnesses.
 *
 * Individual models advertise the exact subset they support via
 * `modelCapabilities.js` (`effort_levels` / `default_effort`).
 */

const THINKING_LEVELS = Object.freeze([
  {
    id: "off",
    desc: "disable extended thinking",
    reasoningEffort: "",
  },
  {
    id: "minimal",
    desc: "minimal thinking",
    reasoningEffort: "minimal",
  },
  {
    id: "low",
    desc: "light thinking",
    reasoningEffort: "low",
  },
  {
    id: "medium",
    desc: "default thinking",
    reasoningEffort: "medium",
  },
  {
    id: "high",
    desc: "deeper thinking",
    reasoningEffort: "high",
  },
  {
    id: "xhigh",
    desc: "extra high thinking",
    reasoningEffort: "xhigh",
  },
  {
    id: "max",
    desc: "maximum thinking",
    reasoningEffort: "max",
  },
  {
    id: "ultra",
    desc: "ultra thinking",
    reasoningEffort: "ultra",
  },
  {
    id: "persistent",
    desc: "keep working on a long-running task",
    reasoningEffort: "persistent",
  },
]);

const DEFAULT_THINKING_LEVEL = "medium";
const THINKING_LEVEL_IDS = new Set(THINKING_LEVELS.map((item) => item.id));
const THINKING_LEVEL_ORDER = Object.freeze(THINKING_LEVELS.map((item) => item.id));

function normalizeThinkingLevel(value = "") {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw === "none" || raw === "disable" || raw === "disabled" || raw === "0") return "off";
  if (raw === "min") return "minimal";
  if (raw === "med" || raw === "default") return "medium";
  if (raw === "maximum") return "max";
  if (THINKING_LEVEL_IDS.has(raw)) return raw;
  return "";
}

function getThinkingLevel(id = "") {
  const normalized = normalizeThinkingLevel(id) || DEFAULT_THINKING_LEVEL;
  return THINKING_LEVELS.find((item) => item.id === normalized) || THINKING_LEVELS[3];
}

function suggestThinkingLevels(options = {}) {
  const allowed = Array.isArray(options.levels) && options.levels.length > 0
    ? options.levels.map((lvl) => normalizeThinkingLevel(lvl)).filter(Boolean)
    : null;
  const list = allowed
    ? THINKING_LEVELS.filter((item) => allowed.includes(item.id))
    : THINKING_LEVELS.filter(item => item.id !== "persistent");
  const current = normalizeThinkingLevel(options.current || "") || DEFAULT_THINKING_LEVEL;
  return list.map((item) => ({
    id: item.id,
    desc: item.id === current ? `${item.desc} · current` : item.desc,
  }));
}

function resolveThinkingFromEnvAndConfig({
  env = process.env,
  configLevel = "",
} = {}) {
  const fromEnv = normalizeThinkingLevel(env && env.UFOO_UCODE_THINKING);
  const fromConfig = normalizeThinkingLevel(configLevel);
  const level = fromEnv || fromConfig || DEFAULT_THINKING_LEVEL;
  const spec = getThinkingLevel(level);
  return {
    level: spec.id,
    reasoningEffort: spec.reasoningEffort,
    source: fromEnv ? "env" : (fromConfig ? "config" : "default"),
  };
}

function applyThinkingLevelToEnv(level = "", env = process.env) {
  const normalized = normalizeThinkingLevel(level);
  if (!normalized) return "";
  const spec = getThinkingLevel(normalized);
  try {
    env.UFOO_UCODE_THINKING = spec.id;
  } catch {
    // ignore env write failures
  }
  return spec.id;
}

module.exports = {
  THINKING_LEVELS,
  THINKING_LEVEL_IDS,
  THINKING_LEVEL_ORDER,
  DEFAULT_THINKING_LEVEL,
  normalizeThinkingLevel,
  getThinkingLevel,
  suggestThinkingLevels,
  resolveThinkingFromEnvAndConfig,
  applyThinkingLevelToEnv,
};
