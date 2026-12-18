"use strict";

/**
 * Chat / input history persistence (Phase 0B extraction from ChatApp).
 */

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const TRANSIENT_CONNECTION_PATTERNS = Object.freeze([
  /\bfailed to reconnect to daemon\b/i,
  /\breconnecting to daemon\b/i,
  /\bdaemon offline\b/i,
  /\bdaemon reconnected\b/i,
  /\bdaemon restarted\b/i,
  /\bdaemon switched\b/i,
  /\bdaemon disconnected\b/i,
  /\bdisconnected from daemon\b/i,
  /\bswitching daemon connection\b/i,
  /\bswitch connection timed out\b/i,
  /\bswitch failed\b/i,
  /\bfailed to connect target daemon\b/i,
  /\bconnecting to (?:global)?daemon\b/i,
  /\brestarting daemon\b/i,
  /\bdaemon did not start in time\b/i,
  /\bconnection lost\b/i,
]);

const OPERATIONAL_LIFECYCLE_PATTERNS = Object.freeze([
  /^(?:launched|closed|resumed)\s+(?:a\s+|an\s+|\d+\s+)?[a-z0-9_.:-]+/i,
  /^resuming\s+(?:agents?|group|worker|\S+)/i,
  /^(?:launching|closing|stopping|starting|restarting)\s+(?:project\b|daemon\b|group\b|solo\b|agent\b|[a-z0-9_.:-]+)/i,
  /^(?:switching|switched|opening|opened)\s+project(?::|\s)/i,
  /^(?:running\s+(?:health|context)\s+check|initializing\s+ufoo\b|installing\s+skills\b)/i,
  /^daemon\s+(?:already running|started|stopped|restarted|is running|is not running)\b/i,
  /^project\s+\S+\s+daemon\s+already\s+stopped\b/i,
  /^stopped\s+(?:\d+\s+(?:agent|cron\s+task)\(s\)|cron\s+task\s+\S+)/i,
  /^cron\s+(?:scheduled|started)\s+\S+/i,
  /^closed project\b/i,
  /^found\s+\d+\s+recoverable agent\(s\)/i,
  /^(?:entered|exited)\s+(?:multi|side)-window\b/i,
  /^no active agents for multi-window mode$/i,
  /^entering agent\s+\S+/i,
  /^returned from agent\b/i,
  /^window layouts unavailable\b/i,
  /^launch mode:\s*\S+/i,
  /^message delivered$/i,
  /^(?:delivered to|message sent to)\s+\S+/i,
  /^[a-z0-9_.:-]+\s+done$/i,
  /^handed off to ufoo desktop\b/i,
  /^task queued for:\s*/i,
  /^(?:activated|renamed)\s+\S+/i,
  /^choose an agent or group from the \/resume menu\b/i,
  /^settings:$/i,
  /^ucode\s+config(?::|\s+(?:updated|cleared)\b)/i,
  /^(?:ufoo-agent|assistant-engine|gate router)\s*(?:config\s+(?:updated|cleared)|:\s+\S+)/i,
  /^thinking:\s*(?:off|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i,
  /^\/(?:model|settings|multi|window|close|launch|provider|daemon|project|open|resume|answer)\b/i,
  /^(?:settings saved|model set to|thinking set to|provider set to)\b/i,
  /^(?:recoverable agents:|no recoverable agents|skipped:)$/i,
  /^group started\b/i,
  /^group:\s+\S+\s+\[(?:active|stopped|dry_run|completed)\]/i,
]);

const OPERATIONAL_BULLET_PATTERNS = Object.freeze([
  /^•\s*(?:agent|router|ucode|use|provider|model|url|transport|key|tip|thinking|controllerMode|allowed modes|defaults):\s+/i,
  /^•\s*\S+\s+\[[^\]]+\]\s+\([^)]+\)\s*->\s*\S+/i,
]);

const OPERATIONAL_USER_ECHO_PATTERNS = Object.freeze([
  /^›\s*(?:showing settings|updating settings|showing agent provider|setting agent provider to\b|toggling multi-pane view|setting launch mode to\b|launching\s+(?:a\s+|an\s+|\d+\s+|group\b|solo\b|agent\b|codex\b|claude\b|ucode\b|agy\b|antigravity\b|ufoo\b)|closing\s+|stopping\s+(?:group\b|the ufoo daemon|cron task\b)|starting the ufoo daemon|restarting the ufoo daemon|checking daemon status|switching to project\b|opening project\b|showing current project|listing running projects|resuming\s+|choose an agent or group to resume|opening\s+settings|switching\s+window|clearing the chat log|activating\s+)/i,
  /^[›→]\s*\/(?:model|settings|multi|window|close|launch|provider|daemon|project|open|resume|answer|clear)\b/i,
]);

function stripFormattingTags(text = "") {
  return String(text || "")
    .replace(/\{\/?[a-z0-9_#-]+(?:-[a-z0-9_-]+)*\}/gi, "")
    .trim();
}

function normalizeOperationalText(text = "") {
  return stripFormattingTags(text)
    .replace(/^(?:ufoo(?:-agent)?\s*·\s*)/i, "")
    .replace(/^[✓✗⚙⚠•›←→]\s*/, "")
    .trim();
}

function isTransientConnectionHistoryEntry(type = "", text = "", meta = {}) {
  if (meta && typeof meta === "object") {
    if (meta.transient === true || meta.ephemeral === true || meta.persist === false) {
      return true;
    }
  }
  const normalizedType = String(type || "").trim().toLowerCase();
  if (normalizedType === "user" || normalizedType === "assistant" || normalizedType === "bus" || normalizedType === "tool" || normalizedType === "thinking" || normalizedType === "turn_meta") {
    return false;
  }
  const cleaned = stripFormattingTags(text);
  if (!cleaned) return false;
  return TRANSIENT_CONNECTION_PATTERNS.some((pattern) => pattern.test(cleaned));
}

function isOperationalUiHistoryEntry(type = "", text = "", meta = {}) {
  if (meta && typeof meta === "object") {
    if (meta.operational === true || meta.ui_event === true) return true;
  }
  const normalizedType = String(type || "").trim().toLowerCase();
  if (normalizedType === "status") {
    return true;
  }
  if (normalizedType === "tool" || normalizedType === "thinking" || normalizedType === "assistant" || normalizedType === "turn_meta") {
    return false;
  }
  const cleaned = stripFormattingTags(text);
  if (!cleaned) return false;
  if (normalizedType === "bus") {
    return /^↔?\s*[^:\n]+:\s*$/.test(cleaned);
  }
  if (normalizedType === "user") {
    return OPERATIONAL_USER_ECHO_PATTERNS.some((pattern) => pattern.test(cleaned));
  }
  if (normalizedType === "reply" && cleaned.includes("\n")) {
    return false;
  }
  if (normalizedType === "system" && /(?:^|\n)\/answer\s+\S+\s+<reply>\s*$/i.test(cleaned)) {
    return true;
  }
  if (OPERATIONAL_BULLET_PATTERNS.some((pattern) => pattern.test(cleaned))) {
    return true;
  }
  const normalized = normalizeOperationalText(cleaned);
  if (!normalized) return false;
  return OPERATIONAL_LIFECYCLE_PATTERNS.some((pattern) => pattern.test(normalized));
}

function shouldSkipChatHistoryEntry(type = "", text = "", meta = {}) {
  return isTransientConnectionHistoryEntry(type, text, meta)
    || isOperationalUiHistoryEntry(type, text, meta);
}

function projectRootToId(projectRoot) {
  try {
    const { buildProjectId } = require("../../runtime/projects");
    return buildProjectId(projectRoot || process.cwd());
  } catch {
    return crypto.createHash("sha256").update(String(projectRoot || "")).digest("hex").slice(0, 16);
  }
}

function inputHistoryFilePath(projectRoot, options = {}) {
  const { getUfooPaths } = require("../../coordination/state/paths");
  const { getControllerDir } = require("../../storage/home");
  const { globalMode } = options || {};
  if (globalMode) {
    const globalDir = path.join(getControllerDir(), "chat", "global-input-history");
    const projectId = projectRootToId(projectRoot);
    return path.join(globalDir, `${projectId}.jsonl`);
  }
  return path.join(getUfooPaths(projectRoot || process.cwd()).chatDir, "input-history.jsonl");
}

function chatHistoryFilePath(projectRoot, options = {}) {
  const { getUfooPaths } = require("../../coordination/state/paths");
  const { getControllerDir } = require("../../storage/home");
  const { globalMode } = options || {};
  if (globalMode) {
    const globalDir = path.join(getControllerDir(), "chat", "global-history");
    const projectId = projectRootToId(projectRoot);
    return path.join(globalDir, `${projectId}.jsonl`);
  }
  return path.join(getUfooPaths(projectRoot || process.cwd()).chatDir, "history.jsonl");
}

function loadChatHistory(projectRoot, cap = 200, options = {}) {
  const file = chatHistoryFilePath(projectRoot, options);
  try {
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (!entry || typeof entry !== "object") continue;
        const sourceType = String(entry.type || entry.kind || "system");
        const isMeta = sourceType === "turn_meta";
        const text = (sourceType === "spacer" || isMeta) ? "" : String(entry.text || "").replace(/\r\n?/g, "\n");
        if (!text && sourceType !== "spacer" && !isMeta) continue;
        if (shouldSkipChatHistoryEntry(sourceType, text, entry.meta)) continue;
        if (!isMeta && !text.trim() && (!out.length || !out[out.length - 1].text.trim())) continue;
        // A transcript block is the persistence unit. Splitting it into lines
        // loses tool/thinking folds, speakers, paragraphs and fenced code.
        out.push({ ...entry, text, sourceType,
          meta: entry.meta && typeof entry.meta === "object" ? entry.meta : {},
        });
      } catch {
        // ignore malformed lines
      }
    }
    while (out.length > 0 && out[out.length - 1].sourceType !== "turn_meta" && !out[out.length - 1].text.trim()) out.pop();
    const capped = out.slice(-cap);
    while (capped.length > 0 && capped[0].sourceType !== "turn_meta" && !capped[0].text.trim()) capped.shift();
    return capped;
  } catch {
    return [];
  }
}

function loadInputHistory(projectRoot, cap = 200, options = {}) {
  const file = inputHistoryFilePath(projectRoot, options);
  try {
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        const value = String((obj && obj.value) || "").trim();
        if (value) out.push(value);
      } catch {
        // ignore malformed entries
      }
    }
    return out.slice(-cap);
  } catch {
    return [];
  }
}

function appendInputHistory(projectRoot, value, options = {}) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return;
  const file = inputHistoryFilePath(projectRoot, options);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ value: trimmed, ts: Date.now() })}\n`);
  } catch {
    // best-effort
  }
}

function appendChatHistory(projectRoot, type, text, meta = {}, options = {}) {
  const value = String(text || "");
  if (!value && type !== "spacer" && type !== "turn_meta") return;
  if (shouldSkipChatHistoryEntry(type, value, meta)) return;
  const file = chatHistoryFilePath(projectRoot, options);
  const ts = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({
      ts,
      type,
      text: value,
      meta: { ...meta, project_id: projectRootToId(projectRoot) },
    })}\n`);
    if (projectRoot && !(options && options.globalMode)) {
      try {
        const { touchProjectActivity } = require("../../storage/repositories/projectRepo");
        touchProjectActivity(projectRoot, ts);
      } catch {
        // best-effort sidebar recency update
      }
    }
  } catch {
    // best-effort
  }
}

function clearChatHistory(projectRoot, options = {}) {
  const file = chatHistoryFilePath(projectRoot, options);
  try {
    if (fs.existsSync(file)) {
      fs.writeFileSync(file, "", "utf8");
    }
    return true;
  } catch {
    return false;
  }
}

function chatHistoryOptionsForScope({ globalMode = false, globalScope = "controller" } = {}) {
  return {
    globalMode: Boolean(globalMode && globalScope !== "project"),
  };
}

module.exports = {
  projectRootToId,
  inputHistoryFilePath,
  chatHistoryFilePath,
  loadChatHistory,
  loadInputHistory,
  appendInputHistory,
  appendChatHistory,
  clearChatHistory,
  chatHistoryOptionsForScope,
  isTransientConnectionHistoryEntry,
  isOperationalUiHistoryEntry,
  shouldSkipChatHistoryEntry,
};
