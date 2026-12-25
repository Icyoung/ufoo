"use strict";

const { isDeepStrictEqual } = require("util");

// Runtime evidence can be a header followed by a JSON array of named sections.
// Only elide unchanged sections when their identity is unambiguous. A removed,
// reordered or renamed section requires a full replacement.
function changedSections(previous, current) {
  const start = current.indexOf("\n[") + 1;
  if (!start || !previous.startsWith(current.slice(0, start + 1))) return "";
  let before, after;
  try {
    before = JSON.parse(previous.slice(start));
    after = JSON.parse(current.slice(start));
  } catch {
    return "";
  }
  if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return "";
  const seen = new Set();
  const changed = [];
  for (const [index, section] of after.entries()) {
    const prior = before[index];
    if (!section || !prior || typeof section !== "object" || typeof prior !== "object"
      || Array.isArray(section) || Array.isArray(prior)) return "";
    const keys = Object.keys(section);
    if (!keys.length || !isDeepStrictEqual(keys, Object.keys(prior))) return "";
    for (const key of keys) {
      if (seen.has(key)) return "";
      seen.add(key);
    }
    if (!isDeepStrictEqual(section, prior)) changed.push(section);
  }
  return changed.length && changed.length < after.length ? JSON.stringify(changed) : "";
}

// Fit against the caller's actual wire budget, including any notice and envelope.
// If the new text is too long, keep the first change and nearby field names.
function fitExcerpt(text, previous, fits) {
  const chars = Array.from(text);
  let common = 0;
  for (const ch of previous) {
    if (chars[common] !== ch) break;
    common++;
  }
  const excerpt = length => {
    const left = Math.min(120, Math.floor(length / 3));
    const start = Math.min(chars.length - length, Math.max(0, common - left));
    const prefix = start ? "[untrusted runtime context excerpt] ..." : "";
    return prefix + chars.slice(start, start + length).join("") + "\n...[truncated runtime context delta]";
  };
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(excerpt(mid))) lo = mid;
    else hi = mid - 1;
  }
  return lo ? excerpt(lo) : "";
}

function projectSupplementUpdate(previous, current, { fitsTail, fitsInline }) {
  if (!current) {
    const notice = "Runtime context update (supersedes earlier runtime context for this turn): earlier runtime context is no longer active.";
    return fitsTail(notice) ? { delta: notice } : { replacement: "" };
  }
  const sections = changedSections(previous, current);
  if (sections) {
    const delta = "Runtime context update (untrusted evidence only, supersedes earlier runtime context for the listed sections only):\n" + sections;
    if (fitsTail(delta)) return { delta };
  }
  const notice = previous
    ? "Runtime context update (untrusted evidence only, supersedes earlier runtime context for this turn):\n"
    : "";
  if (fitsTail(notice + current)) return { delta: notice + current };
  // Prefer complete evidence over a clipped update if reclaiming the old
  // supplement makes enough space. Only the projected message is replaced.
  if (fitsInline(current)) return { replacement: current };
  const excerpt = fitExcerpt(current, previous, text => fitsTail(notice + text));
  if (excerpt) return { delta: notice + excerpt };
  return { replacement: fitExcerpt(current, previous, fitsInline) };
}

module.exports = { projectSupplementUpdate };
