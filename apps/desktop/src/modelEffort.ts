import { t } from "./appearance";

// Persistent changes the run policy. Enter it only on an explicit selection.
const FIXED_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

const EFFORT_LABELS: Record<string, string> = {
  off: "Off",
  minimal: "Min",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

export function effortLabel(level: string, compact = false): string {
  return t(compact && level === "medium" ? "Med" : (EFFORT_LABELS[level] || level));
}

export function effortHint(level: string): string {
  return level === "persistent" ? "persistent · " + t("Keep working on long tasks. This may use more tokens.") : level;
}

export function clampEffortValue(levels: string[], current: string, fallback = ""): string {
  const requested = String(current || "").trim().toLowerCase();
  if (requested && levels.includes(requested)) return requested;
  const available = levels.filter(level => level !== "persistent");
  const preferred = available.includes(fallback) ? fallback : (available[0] || "");
  const index = FIXED_ORDER.indexOf(requested);
  if (index < 0) return preferred;
  let best = preferred;
  let distance = Infinity;
  for (const level of available) {
    const candidate = FIXED_ORDER.indexOf(level);
    if (candidate < 0 || Math.abs(candidate - index) >= distance) continue;
    distance = Math.abs(candidate - index);
    best = level;
  }
  return best;
}
