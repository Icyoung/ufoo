"use strict";

/**
 * Pure formatting helpers shared by hosts and tests.
 * No terminal widget import is allowed in this module.
 */

const chalk = require("chalk");
const pkg = require("../../../package.json");

const UCODE_BANNER_LINES = [
  "█ █ █▀▀ █▀█ █▀▄ █▀▀",
  "█ █ █   █ █ █ █ █▀ ",
  "▀▀▀ ▀▀▀ ▀▀▀ ▀▀  ▀▀▀",
];

const UCODE_VERSION = String((pkg && pkg.version) || "dev");

// Fixed-width ASCII spinner. The old 🛸 patrol used emoji + padding that many
// terminals measure differently from Ink/Yoga, so long status lines left a
// staircase of ghost glyphs (and dragged vN.N.N into the log area).
const SPINNER_FRAMES = ["-", "\\", "|", "/"];
const WAITING_FRAMES = [".  ", ".. ", "...", ".. ", ".  "];

const STATUS_INDICATORS = {
  thinking: SPINNER_FRAMES,
  typing: SPINNER_FRAMES,
  waiting: WAITING_FRAMES,
};

// Friendly labels for the tool-call events surfaced in the status line.
// Keep this list in sync with the keys handled by buildMergedToolSummaryText.
const TOOL_LABELS = {
  read: "Reading file",
  read_image: "Reading image",
  generate_image: "Generating image",
  write: "Writing file",
  edit: "Editing file",
  apply_patch: "Applying patch",
  multiedit: "Editing files",
  notebookedit: "Editing notebook",
  bash: "Running command",
  grep: "Searching code",
  glob: "Finding files",
  web_search: "Searching web",
  websearch: "Searching web",
  web_fetch: "Fetching page",
  webfetch: "Fetching page",
  agent: "Running subagent",
  task: "Running task",
  dispatch_message: "Sending message",
  report_agent_status: "Reporting status",
  artifact_read: "Reading artifact",
  recall_turn: "Recalling past turn",
  browser: "Using browser",
  mac_app: "Operating Mac app",
  mcp: "Using MCP",
  plan_graph: "Updating plan",
  task_run: "Managing task",
  ask_user: "Asking user",
};

const ANSI_PATTERN = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;

function charDisplayWidth(char = "") {
  if (!char) return 0;
  const code = char.codePointAt(0) || 0;
  if (code === 0) return 0;
  if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0;
  if ((code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe20 && code <= 0xfe2f)) {
    return 0;
  }
  if ((code >= 0x1100 && code <= 0x115f) ||
    code === 0x2329 ||
    code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff)) {
    return 2;
  }
  return 1;
}

function displayCellWidth(text = "") {
  return Array.from(String(text || "").replace(ANSI_PATTERN, "")).reduce(
    (sum, char) => sum + charDisplayWidth(char),
    0
  );
}

class StreamBuffer {
  constructor(writer, options = {}) {
    this.writer = writer;
    this.buffer = "";
    this.delay = options.delay || 8;
    this.chunkSize = options.chunkSize || 3;
    this.isStreaming = false;
    this.streamPromise = null;
  }

  async write(text) {
    this.buffer += text;
    if (!this.isStreaming) {
      this.isStreaming = true;
      this.streamPromise = this.flush();
    }
    return this.streamPromise;
  }

  async flush() {
    while (this.buffer.length > 0) {
      const chunk = this.buffer.slice(0, this.chunkSize);
      this.buffer = this.buffer.slice(this.chunkSize);
      this.writer(chunk);
      if (this.buffer.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.delay));
      }
    }
    this.isStreaming = false;
  }

  async finish() {
    if (this.isStreaming) {
      await this.streamPromise;
    }
    if (this.buffer.length > 0) {
      this.writer(this.buffer);
      this.buffer = "";
    }
  }
}

function normalizeModelLabel(model = "") {
  const text = String(model || "").trim();
  if (text) return text;
  return "default";
}

function buildUcodeBannerLines({
  model = "",
  engine = "ufoo-core",
  nickname = "",
  agentId = "",
  workspaceRoot = "",
  sessionId = "",
  width = 0,
  planMode = false,
} = {}) {
  const modelLabel = normalizeModelLabel(model);
  void width;
  void engine;
  void nickname;
  void agentId;

  const path = require("path");
  const os = require("os");
  const currentDir = workspaceRoot || process.cwd();
  const homeDir = os.homedir();

  let shortPath = currentDir;
  if (currentDir.startsWith(homeDir)) {
    shortPath = currentDir.replace(homeDir, "~");
  }
  shortPath = path.normalize(shortPath);

  // The logo is literal content. The renderer receives the completed banner
  // row as a dedicated raw entry, so the logo never goes through log styling.
  const logoLines = UCODE_BANNER_LINES;
  const infoLines = [];
  infoLines.push(`Model: ${modelLabel}`);
  if (planMode) {
    infoLines.push("Mode: PLAN");
  }
  infoLines.push(`Dictionary: ${shortPath}`);
  const normalizedSessionId = String(sessionId || "").trim();
  if (normalizedSessionId) {
    infoLines.push(`Session: ${normalizedSessionId}`);
  }
  const logoPadding = " ".repeat(
    UCODE_BANNER_LINES.reduce((max, line) => Math.max(max, String(line || "").length), 0)
  );
  const rows = Math.max(logoLines.length, infoLines.length);

  return Array.from({ length: rows }, (_, index) => {
    const logoLine = logoLines[index] || logoPadding;
    const info = infoLines[index] || "";
    return `${logoLine}  ${info}`;
  });
}

function shouldUseUcodeTui({ stdin, stdout, jsonOutput, forceTui = false, disableTui = false } = {}) {
  if (disableTui) return false;
  if (jsonOutput) return false;
  if (forceTui) return true;
  return Boolean(stdin && stdin.isTTY && stdout && stdout.isTTY);
}

function parseActiveAgentsFromBusStatus(busStatus = "") {
  const lines = String(busStatus || "").replace(ANSI_PATTERN, "").split(/\r?\n/);
  const agents = [];
  let inOnlineSection = false;

  for (const line of lines) {
    const trimmed = String(line || "").trim();
    if (!trimmed) continue;

    if (/^Online agents:\s*$/i.test(trimmed)) {
      inOnlineSection = true;
      continue;
    }
    if (!inOnlineSection) continue;

    if (/^\(none\)$/i.test(trimmed)) {
      continue;
    }

    if (/^[A-Za-z][A-Za-z ]+:\s*$/.test(trimmed)) {
      break;
    }

    const rawId = trimmed.replace(/\s+\([^)]+\)\s*$/, "");
    if (!rawId) continue;
    const [type, ...idParts] = rawId.split(":");
    const id = idParts.join(":");
    if (!type) continue;

    agents.push({
      type,
      id,
      status: "active",
      fullId: rawId,
      nickname: (trimmed.match(/\(([^)]+)\)\s*$/) || [])[1] || "",
    });
  }

  if (agents.length === 0) {
    for (const line of lines) {
      const trimmed = String(line || "").trim();
      const match = trimmed.match(/^([a-z-]+):([a-f0-9]+)\s+\((active|idle)\)$/);
      if (!match) continue;
      agents.push({
        type: match[1],
        id: match[2],
        status: match[3],
        fullId: `${match[1]}:${match[2]}`,
        nickname: "",
      });
    }
  }

  return agents;
}

function loadActiveAgents(workspaceRoot) {
  try {
    const { execSync } = require("child_process");
    const busStatus = execSync("ufoo bus status", {
      cwd: workspaceRoot,
      encoding: "utf8",
    });
    return parseActiveAgentsFromBusStatus(busStatus);
  } catch {
    return [];
  }
}

function renderLogLinesWithMarkdown(text = "", state = {}, escapeFn = (value) => String(value || "")) {
  const { renderMarkdownLines } = require("./markdownRenderer");
  return renderMarkdownLines(text, state, escapeFn);
}

function renderLogLinesWithMarkdownAnsi(text = "", state = {}) {
  const { renderMarkdownLinesAnsi } = require("./markdownRenderer");
  return renderMarkdownLinesAnsi(text, state);
}

function createMarkdownTableBuffer() {
  const { createMarkdownTableBuffer: create } = require("./markdownRenderer");
  return create();
}

function isTableRowLine(line = "") {
  const { isTableRowLine: check } = require("./markdownRenderer");
  return check(line);
}

const THINKING_CONTENT_TYPES = new Set([
  "thinking", "redacted_thinking", "reasoning", "reasoning_text",
  "reasoning_summary", "reasoning_summary_text", "summary_text",
]);

function messageContentText(message = {}, { hideThinking = false } = {}) {
  if (!message || typeof message !== "object") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      const type = String(part.type || "").trim().toLowerCase();
      if (hideThinking && THINKING_CONTENT_TYPES.has(type)) return "";
      if (type === "image" || type === "image_url") {
        const name = part.fileName
          || (part.path ? require("path").basename(String(part.path)) : "")
          || "image";
        return `[image: ${name}]`;
      }
      if (part.text != null) return String(part.text);
      return "";
    }).join("");
  }
  return "";
}

function toolMessagePreview(message = {}) {
  const raw = messageContentText(message).trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      if (parsed.kind === "image" || parsed.base64 || parsed.mediaType) {
        const name = require("path").basename(String(parsed.path || parsed.fileName || "image"));
        return parsed.preview || `[image: ${name}]`;
      }
      if (parsed.preview) return String(parsed.preview);
      if (parsed.artifactId) return `artifact:${parsed.artifactId}`;
      if (parsed.base64) {
        const clone = { ...parsed };
        delete clone.base64;
        return JSON.stringify(clone);
      }
    }
  } catch {
    // plain tool text
  }
  if (/data:image\/[a-zA-Z+]+;base64,/.test(raw) || /"base64"\s*:/.test(raw)) {
    return "[image]";
  }
  return raw;
}

const FRIENDLY_TOOL_NAMES = {
  mcp: "MCP",
  apply_patch: "Edit",
  multiedit: "Edit",
  web_search: "Web Search",
  websearch: "Web Search",
  web_fetch: "Web Fetch",
  webfetch: "Web Fetch",
  todowrite: "Update Plan",
  update_plan: "Update Plan",
  dispatch_message: "Send Message",
  report_agent_status: "Report Status",
  read_project_registry: "Project Registry",
  read_bus_summary: "Bus Summary",
  read_open_decisions: "Open Decisions",
  read_prompt_history: "Prompt History",
  list_agents: "List Agents",
};

function stripMcpToolPrefix(tool = "") {
  const raw = String(tool || "").trim();
  const lower = raw.toLowerCase();
  const mcpMatch = lower.match(/^mcp__([^_]+(?:_[^_]+)*)__(.+)$/);
  if (mcpMatch) return { server: mcpMatch[1], tool: mcpMatch[2] };
  const dotIdx = lower.indexOf(".");
  if (dotIdx > 0 && dotIdx < lower.length - 1) {
    return { server: lower.slice(0, dotIdx), tool: lower.slice(dotIdx + 1) };
  }
  return { server: "", tool: lower };
}

function formatToolDisplayName(tool = "") {
  const raw = String(tool || "tool").trim();
  if (!raw) return "Tool";
  const parsed = stripMcpToolPrefix(raw);
  if (FRIENDLY_TOOL_NAMES[parsed.tool]) {
    return FRIENDLY_TOOL_NAMES[parsed.tool];
  }
  const normalizedTarget = parsed.server
    ? (parsed.server === "ufoo" ? parsed.tool : `${parsed.server} ${parsed.tool}`)
    : raw;
  const words = normalizedTarget
    .split(/[_\-.\s]+/)
    .filter(Boolean);
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ") || "Tool";
}

/**
 * Collapse attached-image prompt prefixes / base64 blobs for TUI log display.
 */
function redactUserMessageForLog(text = "") {
  let out = String(text || "");
  out = out.replace(
    /\[Attached images[^\]]*\]\s*(?:-\s*.+\n?)*/gi,
    (block) => {
      const paths = [...block.matchAll(/^\s*-\s*(.+)$/gm)].map((m) => String(m[1] || "").trim());
      if (paths.length === 0) return "[image]";
      return paths
        .map((_, index) => `[Image #${index + 1}]`)
        .join(" ");
    },
  );
  out = out.replace(/data:image\/[a-zA-Z+]+;base64,[A-Za-z0-9+/=\s]+/g, "[image]");
  out = out.replace(/"base64"\s*:\s*"[^"]*"/g, '"base64":"[redacted]"');
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

const TOOL_VISION_NOTICE_END = " | Visual content is attached for this model call only; call read_image again later if needed.";
const TOOL_VISION_LOG_BODY = /^(?:\{[^\r\n]*\}\r?\n)?\[image(?:(?:: | already viewed[;:])[^\r\n]*)?\]$/;

function isToolVisionLog(text) {
  // Replayed tool attachments can carry the user role and a flattened image placeholder.
  if (!text.startsWith("Image loaded for vision: ")) return false;
  return text.split(/\r?\n(?=Image loaded for vision: )/).every((block) => {
    const noticeEnd = block.indexOf(TOOL_VISION_NOTICE_END);
    if (noticeEnd < 0 || !block.slice(0, noticeEnd).includes(" | mediaType=image/")) return false;
    return TOOL_VISION_LOG_BODY.test(block.slice(noticeEnd + TOOL_VISION_NOTICE_END.length).trim());
  });
}

/**
 * Convert persisted user and assistant text into ucode TUI rows for resume/history.
 * Applies the shared ANSI markdown renderer so restored assistant text matches
 * live streaming output.
 */
function buildUcodeSessionLogEntries(messages = [], options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const markdownState = options.markdownState && typeof options.markdownState === "object"
    ? options.markdownState
    : { inCodeBlock: false };
  const idPrefix = String(options.idPrefix || "h");
  let seq = Number.isFinite(options.startSeq) ? Math.max(0, Math.floor(options.startSeq)) : 0;
  const entries = [];

  const pushLines = (text, kind) => {
    const source = String(text == null ? "" : text);
    let lines;
    if (kind === "assistant" || kind === "error") {
      try {
        lines = renderLogLinesWithMarkdownAnsi(source, markdownState);
        if (!Array.isArray(lines) || lines.length === 0) lines = source.split(/\r?\n/);
      } catch {
        lines = source.split(/\r?\n/);
      }
    } else {
      lines = source.split(/\r?\n/);
    }
    entries.push({
      id: `${idPrefix}-${seq}`,
      text: lines.map((line) => String(line || "")).join("\n"),
      kind,
    });
    seq += 1;
  };

  for (const message of list) {
    if (!message || typeof message !== "object") continue;
    const role = String(message.role || "").trim().toLowerCase();
    if (role === "user") {
      const text = redactUserMessageForLog(messageContentText(message));
      if (!text || isToolVisionLog(text)) continue;
      const lines = text.split(/\r?\n/);
      pushLines(lines.map((line, index) => (index === 0 ? `› ${line}` : line)).join("\n"), "user");
      continue;
    }
    if (role === "assistant") {
      const text = messageContentText(message, { hideThinking: true });
      if (text) pushLines(text, "assistant");
    }
  }

  return {
    entries,
    nextSeq: seq,
    markdownState,
  };
}

function shouldEnterAgentSelection(inputValue = "") {
  const text = String(inputValue || "");
  const trimmed = text.trim();
  return !trimmed;
}

function resolveAgentSelectionOnDown({
  agentSelectionMode = false,
  selectedAgentIndex = -1,
  totalAgents = 0,
} = {}) {
  const total = Number.isFinite(totalAgents) ? Math.max(0, Math.floor(totalAgents)) : 0;
  if (total <= 0) return { action: "none", index: -1 };
  if (agentSelectionMode) {
    const keep = selectedAgentIndex >= 0 && selectedAgentIndex < total ? selectedAgentIndex : 0;
    return { action: "hold", index: keep };
  }
  const enter = selectedAgentIndex >= 0 && selectedAgentIndex < total ? selectedAgentIndex : 0;
  return { action: "enter", index: enter };
}

function cycleAgentSelectionIndex(selectedAgentIndex = -1, totalAgents = 0, direction = "right") {
  const total = Number.isFinite(totalAgents) ? Math.max(0, Math.floor(totalAgents)) : 0;
  if (total <= 0) return -1;
  const current = selectedAgentIndex >= 0 && selectedAgentIndex < total ? selectedAgentIndex : 0;
  if (direction === "left") {
    return (current - 1 + total) % total;
  }
  return (current + 1) % total;
}

function shouldClearAgentSelectionOnUp({
  agentSelectionMode = false,
  inputValue = "",
} = {}) {
  return Boolean(agentSelectionMode && shouldEnterAgentSelection(inputValue));
}

function moveCursorHorizontally(cursorPos = 0, inputValue = "", direction = "right") {
  const text = String(inputValue || "");
  const max = text.length;
  const pos = Number.isFinite(cursorPos) ? Math.max(0, Math.floor(cursorPos)) : 0;
  if (direction === "left") return Math.max(0, pos - 1);
  return Math.min(max, pos + 1);
}

function clampCursorPos(cursorPos = 0, inputValue = "") {
  const text = String(inputValue || "");
  const pos = Number.isFinite(cursorPos) ? Math.floor(cursorPos) : 0;
  return Math.max(0, Math.min(text.length, pos));
}

function findLogicalLineStart(inputValue = "", cursorPos = 0) {
  const text = String(inputValue || "");
  const pos = clampCursorPos(cursorPos, text);
  const prevNewline = text.lastIndexOf("\n", Math.max(0, pos - 1));
  return prevNewline === -1 ? 0 : prevNewline + 1;
}

function findLogicalLineEnd(inputValue = "", cursorPos = 0) {
  const text = String(inputValue || "");
  const pos = clampCursorPos(cursorPos, text);
  const nextNewline = text.indexOf("\n", pos);
  return nextNewline === -1 ? text.length : nextNewline;
}

function moveCursorToVisualLineBoundary({
  cursorPos = 0,
  inputValue = "",
  width = 80,
  boundary = "start",
  strWidth,
} = {}) {
  const inputMath = require("../../app/chat/inputMath");
  const text = String(inputValue || "");
  const normalizedWidth = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
  const pos = clampCursorPos(cursorPos, text);
  const { row } = inputMath.getCursorRowCol(text, pos, normalizedWidth, strWidth);
  if (boundary === "end") {
    return inputMath.getCursorPosForRowCol(text, row, normalizedWidth, normalizedWidth, strWidth);
  }
  return inputMath.getCursorPosForRowCol(text, row, 0, normalizedWidth, strWidth);
}

function moveCursorVertically({
  cursorPos = 0,
  inputValue = "",
  width = 80,
  direction = "down",
  preferredCol = null,
  strWidth,
} = {}) {
  const inputMath = require("../../app/chat/inputMath");
  const text = String(inputValue || "");
  const normalizedWidth = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
  const pos = clampCursorPos(cursorPos, text);
  const { row, col } = inputMath.getCursorRowCol(text, pos, normalizedWidth, strWidth);
  const totalRows = inputMath.countLines(text, normalizedWidth, strWidth);
  const targetCol = Number.isFinite(preferredCol) ? preferredCol : col;

  if (direction === "up") {
    if (row <= 0) {
      return { moved: false, nextCursorPos: pos, preferredCol: targetCol, boundary: "top" };
    }
    return {
      moved: true,
      nextCursorPos: inputMath.getCursorPosForRowCol(text, row - 1, targetCol, normalizedWidth, strWidth),
      preferredCol: targetCol,
      boundary: "",
    };
  }

  if (row >= totalRows - 1) {
    return { moved: false, nextCursorPos: pos, preferredCol: targetCol, boundary: "bottom" };
  }
  return {
    moved: true,
    nextCursorPos: inputMath.getCursorPosForRowCol(text, row + 1, targetCol, normalizedWidth, strWidth),
    preferredCol: targetCol,
    boundary: "",
  };
}

function deleteWordBeforeCursor(inputValue = "", cursorPos = 0) {
  const text = String(inputValue || "");
  const pos = clampCursorPos(cursorPos, text);
  if (pos <= 0) return { value: text, cursorPos: pos };
  const before = text.slice(0, pos);
  const after = text.slice(pos);
  const match = before.match(/\s*\S+\s*$/);
  const start = match ? pos - match[0].length : Math.max(0, pos - 1);
  return {
    value: before.slice(0, start) + after,
    cursorPos: start,
  };
}

function moveCursorByWord(inputValue = "", cursorPos = 0, direction = "forward") {
  const text = String(inputValue || "");
  const pos = clampCursorPos(cursorPos, text);
  if (direction === "backward") {
    const before = text.slice(0, pos);
    const trimmedEnd = before.search(/\S\s*$/) >= 0 ? before.replace(/\s+$/, "") : before;
    const match = trimmedEnd.match(/\S+$/);
    return match ? trimmedEnd.length - match[0].length : 0;
  }
  const after = text.slice(pos);
  const match = after.match(/^\s*\S+/);
  return match ? Math.min(text.length, pos + match[0].length) : text.length;
}

function resolveHistoryDownTransition({
  inputHistory = [],
  historyIndex = 0,
  currentValue = "",
} = {}) {
  const history = Array.isArray(inputHistory) ? inputHistory : [];
  if (history.length <= 0) {
    return {
      moved: false,
      nextHistoryIndex: Number.isFinite(historyIndex) ? Math.max(0, Math.floor(historyIndex)) : 0,
      nextValue: String(currentValue || ""),
    };
  }
  const currentIndex = Number.isFinite(historyIndex) ? Math.max(0, Math.floor(historyIndex)) : 0;
  if (currentIndex >= history.length) {
    return {
      moved: false,
      nextHistoryIndex: history.length,
      nextValue: String(currentValue || ""),
    };
  }
  const nextHistoryIndex = Math.min(history.length, currentIndex + 1);
  const nextValue = nextHistoryIndex >= history.length ? "" : String(history[nextHistoryIndex] || "");
  const moved = nextHistoryIndex !== currentIndex || nextValue !== String(currentValue || "");
  return {
    moved,
    nextHistoryIndex,
    nextValue,
  };
}

function filterSelectableAgents(agents = [], selfSubscriberId = "") {
  const selfId = String(selfSubscriberId || "").trim();
  const list = Array.isArray(agents) ? agents : [];
  if (!selfId) {
    return list.filter((agent) => {
      const fullId = String(agent && agent.fullId ? agent.fullId : "").trim();
      const type = String(agent && agent.type ? agent.type : "").trim();
      if (fullId === "ufoo-agent") return false;
      if (type === "ufoo-agent") return false;
      return true;
    });
  }
  return list.filter((agent) => {
    const fullId = String(agent && agent.fullId ? agent.fullId : "").trim();
    const type = String(agent && agent.type ? agent.type : "").trim();
    if (!fullId) return true;
    if (fullId === "ufoo-agent") return false;
    if (type === "ufoo-agent") return false;
    return fullId !== selfId;
  });
}

function stripLeakedEscapeTags(text = "") {
  const source = String(text == null ? "" : text);
  const withoutClosedTags = source.replace(/\{[^{}\n]*escape[^{}\n]*\}/gi, "");
  const withoutDanglingEscape = withoutClosedTags.replace(/\{\s*\/?\s*escape[\s\S]*$/gi, "");
  return withoutDanglingEscape.replace(/\{\s*\/?\s*e?s?c?a?p?e?[^{}\n]*$/gi, "");
}

function findTrailingEscapeTagPrefix(text = "") {
  const raw = String(text == null ? "" : text);
  if (!raw) return "";
  const windowSize = 40;
  const tail = raw.slice(Math.max(0, raw.length - windowSize));
  const braceIndex = tail.lastIndexOf("{");
  if (braceIndex < 0) return "";
  const suffix = tail.slice(braceIndex);
  if (suffix.includes("}")) return "";

  const compact = suffix.toLowerCase().replace(/\s+/g, "");
  if (!compact.startsWith("{")) return "";
  if (/^\{\/?e?s?c?a?p?e?[^}]*$/.test(compact)) {
    return suffix;
  }
  return "";
}

function createEscapeTagStripper() {
  let carry = "";

  return {
    write(chunk = "") {
      const incoming = String(chunk == null ? "" : chunk);
      if (!incoming && !carry) return "";
      const combined = `${carry}${incoming}`;
      const trailing = findTrailingEscapeTagPrefix(combined);
      const safeText = trailing
        ? combined.slice(0, combined.length - trailing.length)
        : combined;
      carry = trailing;
      return stripLeakedEscapeTags(safeText);
    },
    flush() {
      if (!carry) return "";
      const rest = "";
      carry = "";
      return rest;
    },
  };
}

function formatPendingElapsed(ms = 0) {
  const totalSeconds = Math.max(0, Math.floor(Number(ms) / 1000));
  return `${totalSeconds} s`;
}

function unwrapShellCommand(raw = "") {
  let cmd = String(raw || "").trim();
  if (!cmd) return "";
  // Unwrap Codex/agent shell wrappers like `/bin/zsh -lc "..."` or `/bin/bash -c '...'`
  const wrapper = cmd.match(/^(?:\/usr\/bin\/env\s+)?(?:\/bin\/|\/usr\/bin\/)?(?:zsh|bash|sh)\s+-(?:lc|cl|c)\s+([\s\S]+)$/);
  if (wrapper) {
    let inner = wrapper[1].trim();
    if (
      (inner.startsWith("\"") && inner.endsWith("\"") && inner.length >= 2)
      || (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2)
    ) {
      const quote = inner[0];
      inner = inner.slice(1, -1);
      if (quote === "\"") {
        inner = inner.replace(/\\(["\\$`])/g, "$1");
      }
    }
    cmd = inner.trim();
  }
  return cmd;
}

function summarizeCommandLine(raw = "", maxChars = 110) {
  const unwrapped = unwrapShellCommand(raw);
  if (!unwrapped) return "";
  const lines = unwrapped.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let single = lines[0] || "";
  if (lines.length > 1) {
    single = `${single} … (+${lines.length - 1} lines)`;
  }
  single = single.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 1))}…`;
}

function normalizeBashToolCommand(args = {}, payload = {}) {
  const argObj = args && typeof args === "object" ? args : {};
  const resObj = payload && typeof payload === "object" ? payload : {};
  const action = String(argObj.action || resObj.action || "run").trim().toLowerCase() || "run";
  const bgId = String(argObj.backgroundId || resObj.backgroundId || "").trim();
  if (action === "list") {
    const countPart = Number.isFinite(resObj.runningCount) && Number.isFinite(resObj.count)
      ? `${resObj.runningCount}/${resObj.count} running`
      : "";
    return ["bg list", countPart].filter(Boolean).join(" · ");
  }
  if (action === "logs" || action === "status" || action === "stop") {
    const statusPart = resObj.status ? String(resObj.status) : "";
    const offsetPart = action === "logs" && Number.isFinite(argObj.offset) ? `@${argObj.offset}` : "";
    return [`bg ${action}`, bgId, offsetPart, statusPart].filter(Boolean).join(" · ");
  }
  const command = summarizeCommandLine(argObj.command || argObj.cmd || "");
  if (argObj.background || resObj.kind === "background_bash") {
    const statusPart = resObj.status
      ? String(resObj.status)
      : (Number.isFinite(resObj.code) ? `exit ${resObj.code}` : "");
    return ["bg", command, bgId, statusPart].filter(Boolean).join(" · ");
  }
  const code = Number.isFinite(resObj.code) ? `exit ${resObj.code}` : "";
  return [command, code].filter(Boolean).join(" · ");
}

function shortenPathDetail(value = "", maxChars = 72) {
  const text = String(value || "").trim().replace(/\\/g, "/");
  if (!text) return "";
  const limit = Number.isFinite(maxChars) && maxChars > 8 ? Math.floor(maxChars) : 72;
  if (text.length <= limit) return text;
  return `…${text.slice(-(limit - 1))}`;
}

function compactSingleLine(value = "", maxChars = 72) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function generatedImagePreview(result) {
  if (result?.ok !== true || result.kind !== "generated_image" || !["image/png", "image/jpeg"].includes(result.mediaType)) return null;
  return imagePreviewMetadata(result);
}

function imagePreviewMetadata(value) {
  const { path, width, height, bytes, revision } = value || {};
  if (typeof path !== "string" || !/\.(png|jpe?g)$/i.test(path) || typeof revision !== "string" || !revision
    || ![width, height, bytes].every(n => Number.isSafeInteger(n) && n > 0)
    || width * height > 32 * 1024 * 1024 || bytes > 24 * 1024 * 1024) return null;
  return { path, width, height, bytes, revision };
}

function normalizeToolLogDetail(tool = "", args = {}, payload = {}) {
  const rawName = String(tool || "").trim().toLowerCase();
  const parsedTool = stripMcpToolPrefix(rawName);
  const name = parsedTool.tool || rawName;
  const argObj = args && typeof args === "object" ? args : {};
  const resObj = payload && typeof payload === "object" ? payload : {};

  if (name === "bash") return normalizeBashToolCommand(argObj, resObj);

  if (name === "read" || name === "write" || name === "edit" || name === "apply_patch" || name === "multiedit" || name === "notebookedit") {
    const pathText = String(argObj.path || argObj.file_path || argObj.notebook_path || resObj.path || "").trim();
    return shortenPathDetail(pathText);
  }

  if (name === "grep" || name === "glob") {
    const pattern = compactSingleLine(argObj.pattern || argObj.query || "", 44);
    const pathText = shortenPathDetail(argObj.path || "", 40);
    return [pattern, pathText].filter(Boolean).join(" · ");
  }

  if (name === "web_search" || name === "websearch") {
    return compactSingleLine(argObj.query || argObj.q || "", 80);
  }

  if (name === "web_fetch" || name === "webfetch") {
    return compactSingleLine(argObj.url || "", 80);
  }

  if (name === "agent" || name === "task") {
    const sub = compactSingleLine(argObj.subagent_type || "", 24);
    const desc = compactSingleLine(argObj.description || argObj.prompt || "", 60);
    return [sub, desc].filter(Boolean).join(" · ");
  }

  if (name === "dispatch_message") {
    const target = String(argObj.target || argObj.recipient || "").trim();
    const msg = compactSingleLine(argObj.message || argObj.text || "", 60);
    return [target ? `@${target.replace(/^@/, "")}` : "", msg].filter(Boolean).join(" · ");
  }

  if (name === "report_agent_status") {
    const phase = String(argObj.phase || argObj.status || "").trim();
    const summary = compactSingleLine(argObj.summary || argObj.message || "", 64);
    return [phase, summary].filter(Boolean).join(" · ");
  }

  if (name === "generate_image") {
    return compactSingleLine(resObj.path || argObj.path || "", 100);
  }

  if (name === "read_image") {
    const pathText = String(argObj.path || argObj.file_path || resObj.path || resObj.fileName || "").trim();
    const base = pathText ? require("path").basename(pathText) : "image";
    return `[image: ${base}]`;
  }

  if (name === "artifact_read") {
    const artifactId = String(argObj.artifactId || argObj.id || resObj.artifactId || "").trim();
    const rangeBits = [];
    if (argObj.startLine != null) rangeBits.push(`L${argObj.startLine}`);
    if (argObj.endLine != null) rangeBits.push(`L${argObj.endLine}`);
    const range = rangeBits.length > 0 ? rangeBits.join("-") : "";
    return [artifactId, range].filter(Boolean).join(" · ");
  }

  if (name === "recall_turn") {
    const turnId = String(argObj.turn_id || argObj.turnId || resObj.turnId || "").trim();
    const mode = String(argObj.mode || (turnId && !argObj.query ? "detail" : "search")).trim().toLowerCase();
    if (mode === "detail") {
      const pageBit = argObj.page != null ? `p${argObj.page}` : "";
      return ["detail", turnId, pageBit].filter(Boolean).join(" · ");
    }
    const queryText = shortenPathDetail(String(argObj.query || argObj.topic || "").trim(), 48);
    return ["search", queryText].filter(Boolean).join(" · ");
  }

  if (name === "mcp") {
    const op = String(argObj.operation || "").trim().toLowerCase();
    const server = String(argObj.server || resObj.server || "").trim();
    const mcpTool = String(argObj.tool || resObj.tool || "").trim();
    const target = mcpTool
      ? (server ? `${server}.${mcpTool}` : mcpTool)
      : (server || String(argObj.uri || argObj.prompt || "").trim());
    return compactSingleLine([op, target].filter(Boolean).join(" · "), 88);
  }

  if (name === "mac_app") {
    const op = String(argObj.operation || "").trim().toLowerCase();
    const target = String(
      argObj.ref
      || argObj.app
      || argObj.bundleId
      || (argObj.windowId ? `win#${argObj.windowId}` : "")
      || (argObj.key ? `key:${argObj.key}` : "")
      || (argObj.x != null && argObj.y != null ? `(${argObj.x}, ${argObj.y})` : "")
      || resObj.app
      || "",
    ).trim();
    return [op, shortenPathDetail(target, 42)].filter(Boolean).join(" · ");
  }

  const fallback = String(
    argObj.path
    || argObj.file_path
    || argObj.command
    || argObj.cmd
    || argObj.query
    || argObj.pattern
    || argObj.url
    || argObj.target
    || argObj.summary
    || argObj.description
    || "",
  ).trim();
  return shortenPathDetail(fallback);
}

function normalizeToolMergeEntry(entry = {}) {
  const source = entry && typeof entry === "object" ? entry : {};
  const tool = String(source.tool || "").trim().toLowerCase() || "tool";
  const logicalName = String(source.logicalName || "").trim();
  const detail = String(source.detail || "").trim();
  const isError = Boolean(source.isError);
  const errorText = String(source.errorText || "").trim();
  const summary = [logicalName || tool, detail].filter(Boolean).join(" · ");
  return {
    tool,
    ...(logicalName && { logicalName }),
    detail,
    isError,
    errorText,
    summary,
  };
}

function appendToolMergeEntry(currentMerge = null, entry = {}, scope = 0, nextId = 1) {
  const toolEntry = normalizeToolMergeEntry(entry);
  const current = currentMerge && typeof currentMerge === "object" ? currentMerge : null;
  const normalizedScope = Number.isFinite(Number(scope)) ? Number(scope) : 0;
  if (current && current.scope === normalizedScope && Array.isArray(current.entries)) {
    return {
      ...current,
      entries: current.entries.concat([toolEntry]),
    };
  }
  return {
    id: Number.isFinite(Number(nextId)) ? Number(nextId) : 1,
    scope: normalizedScope,
    entries: [toolEntry],
    expanded: false,
  };
}

function buildMergedToolSummaryText(entries = []) {
  const list = Array.isArray(entries)
    ? entries.map((item) => normalizeToolMergeEntry(item))
    : [];
  const count = list.length;
  if (count <= 0) return "Ran tool";
  const first = list[0];
  if (count === 1) return `Ran ${first.summary}`;
  const errorCount = list.filter((item) => item.isError).length;
  const errorSuffix = errorCount > 0 ? ` · ${errorCount} error${errorCount === 1 ? "" : "s"}` : "";
  return `Ran ${first.summary} · … +${count - 1} calls${errorSuffix}`;
}

function toolRowLabel({ tool, logicalName, detail }) {
  if (!logicalName) return `${formatToolDisplayName(tool)}${detail ? ` ${detail}` : ""}`;
  // MCP and Mac details include the operation already present in the public name.
  if (tool === "mcp" || tool === "mac_app") {
    const operation = logicalName.split(".").at(-1);
    if (detail === operation) return logicalName;
    const prefix = operation + " · ";
    if (detail.startsWith(prefix)) detail = detail.slice(prefix.length);
  }
  return [logicalName, detail].filter(Boolean).join(" · ");
}

function buildMergedToolExpandedLines(entries = []) {
  const list = Array.isArray(entries)
    ? entries.map((item) => normalizeToolMergeEntry(item))
    : [];
  const maxLength = 120;
  return list.map((item) => {
    const base = toolRowLabel(item)
      .replace(/\s+/g, " ")
      .trim();
    let line;
    if (!item.isError) {
      line = base;
    } else {
      line = item.errorText ? `${base} · error: ${item.errorText}` : `${base} · error`;
    }
    if (line.length > maxLength) {
      return line.slice(0, maxLength - 3) + "...";
    }
    return line;
  });
}

function splitStreamingLogChunk(buffer = "", chunk = "", options = {}) {
  const previous = String(buffer || "");
  const text = String(chunk || "");
  const combined = `${previous}${text}`;
  const parts = combined.split(/\r?\n/);
  const lines = parts.slice(0, -1);
  const dropLeadingBlank = Boolean(options.dropLeadingBlank) && previous === "";

  if (dropLeadingBlank) {
    while (lines.length > 0 && lines[0] === "") {
      lines.shift();
    }
  }

  return {
    lines,
    buffer: parts[parts.length - 1] || "",
    sawVisible: /[^\s]/.test(text),
  };
}

// Composed live-row text for an in-flight tool group: shows the merged
// summary, plus a "(Ctrl+O expand)" hint once at least two entries are
// present.
function buildToolMergeRowText(entries = []) {
  const list = Array.isArray(entries) ? entries : [];
  const summary = buildMergedToolSummaryText(list);
  if (list.length >= 2) return `· ${summary} (Ctrl+O expand)`;
  return `· ${summary}`;
}

function buildUcodeToolRowText(entries = []) {
  const list = Array.isArray(entries)
    ? entries.map((item) => normalizeToolMergeEntry(item))
    : [];
  if (list.length === 0) return "• Tool";
  const first = list[0];
  const firstLine = `• ${toolRowLabel(first)}`;
  if (list.length === 1) return firstLine;
  const errorCount = list.filter((item) => item.isError).length;
  const errorSuffix = errorCount > 0 ? ` · ${errorCount} error${errorCount === 1 ? "" : "s"}` : "";
  return `${firstLine} · +${list.length - 1} calls${errorSuffix}`;
}

/**
 * Lay out the global-mode project rail inside a single line. Like
 * planAgentsFooter, but with two differences:
 *   - the caller provides `windowStart` so the rail can scroll horizontally
 *     under cursor control rather than dropping items at the end;
 *   - we normally avoid truncating individual labels, but the selected
 *     project is always represented by at least one visible chip.
 *
 * Returns { items, windowStart, leftMore, rightMore } where items is the
 * sub-array of `labels` that fits and windowStart is the (possibly
 * adjusted) starting index after clamping for the selection cursor.
 */
function planProjectsRail({
  labels = [],
  selectedIndex = -1,
  windowStart = 0,
  maxCells = 80,
} = {}) {
  const items = Array.isArray(labels) ? labels.map(String) : [];
  if (items.length === 0) {
    return { items: [], windowStart: 0, leftMore: false, rightMore: false };
  }
  const budget = Math.max(1, Math.floor(Number(maxCells) || 0));
  const sepWidth = displayCellWidth("  ");
  const moreLeft = "< ";
  const moreRight = " >";
  const moreLeftWidth = displayCellWidth(moreLeft);
  const moreRightWidth = displayCellWidth(moreRight);
  const overflowMarker = "...";

  const truncateToCells = (label = "", cells = 1) => {
    const limit = Math.max(1, Math.floor(Number(cells) || 0));
    const text = String(label || "");
    if (displayCellWidth(text) <= limit) return text;
    const markerWidth = displayCellWidth(overflowMarker);
    if (limit <= markerWidth) return overflowMarker.slice(0, limit);
    let out = "";
    let used = 0;
    const bodyLimit = limit - markerWidth;
    for (const ch of text) {
      const width = displayCellWidth(ch);
      if (used + width > bodyLimit) break;
      out += ch;
      used += width;
    }
    return `${out || text.slice(0, 1)}${overflowMarker}`;
  };

  // Clamp the requested windowStart so the cursor is visible.
  let start = Math.max(0, Math.min(items.length - 1, Math.floor(Number(windowStart) || 0)));
  if (selectedIndex >= 0 && selectedIndex < items.length && selectedIndex < start) {
    start = selectedIndex;
  }

  // Greedy fit forward from `start`, reserving room for the < and > arrows
  // when we can't fit everything.
  const tryFit = (s) => {
    const out = [];
    let used = 0;
    for (let i = s; i < items.length; i += 1) {
      const label = items[i];
      const labelWidth = displayCellWidth(label);
      const lead = out.length === 0 ? 0 : sepWidth;
      const reserveLeft = s > 0 ? moreLeftWidth : 0;
      const reserveRight = i < items.length - 1 ? moreRightWidth : 0;
      if (used + lead + labelWidth + reserveLeft + reserveRight > budget) break;
      out.push({ index: i, label });
      used += lead + labelWidth;
    }
    return out;
  };

  let visible = tryFit(start);
  // If the selected index would fall past the end of the visible window,
  // slide forward until it's covered.
  if (selectedIndex >= 0) {
    while (visible.length > 0 && visible[visible.length - 1].index < selectedIndex && start < items.length - 1) {
      start += 1;
      visible = tryFit(start);
    }
  }
  // Never let the window slide so far that the selection drops off.
  if (selectedIndex >= 0 && visible.length > 0 && visible[0].index > selectedIndex) {
    start = selectedIndex;
    visible = tryFit(start);
  }

  if (visible.length === 0) {
    const fallbackIndex = selectedIndex >= 0 && selectedIndex < items.length ? selectedIndex : start;
    start = fallbackIndex;
    const reserveLeft = start > 0 ? moreLeftWidth : 0;
    const reserveRight = fallbackIndex < items.length - 1 ? moreRightWidth : 0;
    const labelBudget = Math.max(1, budget - reserveLeft - reserveRight);
    visible = [{
      index: fallbackIndex,
      label: truncateToCells(items[fallbackIndex], labelBudget),
    }];
  }

  return {
    items: visible.map((v) => ({ label: v.label, absoluteIndex: v.index })),
    windowStart: start,
    leftMore: start > 0,
    rightMore: visible.length > 0 && visible[visible.length - 1].index < items.length - 1,
  };
}

/**
 * Lay out the Agents footer inside a fixed cell budget. Returns:
 *   { items: [{ label, selected, truncated }], overflowed, hint }
 *
 * `hint` is the rendered "+N more" suffix (or "" when nothing was dropped),
 * already including its leading separator. Callers should render
 * items[0..n-1] separated by "  " then append hint with no extra spacing.
 *
 * The planner reserves room for the worst-case hint width up front so the
 * trailing label never has to be removed once we decide to print "+N more".
 *
 * `labels` is the array of strings to render (already prefixed with "@").
 * `selectedIndex` is the agent under the selection cursor (or -1).
 * `maxCells` is the total visual width available for the agent strip,
 * separators included.
 */
function planAgentsFooter(labels = [], selectedIndex = -1, maxCells = 80) {
  const items = Array.isArray(labels) ? labels.map(String) : [];
  const budget = Math.max(1, Math.floor(Number(maxCells) || 0));
  const sepText = " ";
  const sepWidth = displayCellWidth(sepText);
  const overflowMarker = "...";
  const overflowMarkerWidth = displayCellWidth(overflowMarker);

  // Reserve worst-case "+N more" width once, where N can be at most
  // labels.length. We treat this as a hard upper bound so we never have
  // to backtrack and pop a label after committing to it.
  const worstCaseHint = items.length > 0
    ? ` +${items.length} more`
    : "";
  const worstCaseHintWidth = displayCellWidth(worstCaseHint);

  const out = [];
  let used = 0;
  let firstOverflowAt = -1;

  for (let i = 0; i < items.length; i += 1) {
    const label = items[i];
    const labelWidth = displayCellWidth(label);
    const lead = out.length === 0 ? 0 : sepWidth;
    const remainingItems = items.length - i - 1;
    // Always keep room for the hint when there's at least one item that
    // might not fit later. When this is the last label, the hint is empty
    // so no reservation is needed.
    const reserveHint = remainingItems > 0 ? worstCaseHintWidth : 0;

    if (used + lead + labelWidth + reserveHint <= budget) {
      out.push({ label, selected: i === selectedIndex, truncated: false });
      used += lead + labelWidth;
      continue;
    }

    // Try to fit a truncated version: room for "..." + at least 1 cell.
    const reserveForCurrent = remainingItems > 0 ? worstCaseHintWidth : 0;
    const remaining = budget - used - lead - overflowMarkerWidth - reserveForCurrent;
    if (remaining > 0) {
      let acc = "";
      let accWidth = 0;
      for (const ch of label) {
        const w = displayCellWidth(ch);
        if (accWidth + w > remaining) break;
        acc += ch;
        accWidth += w;
      }
      if (acc) {
        out.push({
          label: `${acc}${overflowMarker}`,
          selected: i === selectedIndex,
          truncated: true,
        });
        used += lead + accWidth + overflowMarkerWidth;
        firstOverflowAt = i + 1;
        break;
      }
    }
    firstOverflowAt = i;
    break;
  }

  const overflowed = firstOverflowAt < 0 ? 0 : items.length - firstOverflowAt;
  const hint = overflowed > 0 ? ` +${overflowed} more` : "";
  return { items: out, overflowed, hint };
}

/**
 * Build a list of inline-completion suggestions for the current input.
 * Returns at most `limit` items; an empty list means "no popup".
 *
 * Triggers:
 *   "/<prefix>"             top-level slash commands matching <prefix>
 *   "/<cmd> <prefix>"       sub-commands of <cmd> matching <prefix>
 *   "/<cmd> <sub> <prefix>" sub-sub-commands (e.g. /settings agent set)
 *   "@<prefix>"             known agent ids/labels matching <prefix>
 * Anything else returns no suggestions.
 */
function buildCompletions({
  text = "",
  agents = [],
  agentLabels = [],
  commands = [],
  commandTree = null,
  groupTemplates = [],
  soloProfiles = [],
  argumentLists = null,
  limit = 8,
} = {}) {
  const raw = String(text || "");
  if (!raw) return [];
  const trimmed = raw.trimStart();
  const endsWithWhitespace = /\s$/.test(trimmed);

  if (trimmed.startsWith("/")) {
    const tokenParts = trimmed.trimEnd().split(/\s+/).filter(Boolean);
    const dynamicHead = Object.keys(argumentLists || {}).filter((key) => key.includes(" ")
      && !key.endsWith("/thinking") && tokenParts.slice(0, key.split(/\s+/).length).join(" ") === key)
      .sort((a, b) => b.length - a.length)[0];
    const head = dynamicHead || tokenParts[0] || "";
    const tail = tokenParts.slice(head.split(/\s+/).length);
    const headKey = head.startsWith("/") ? head : `/${head}`;
    const headNode = commandTree && typeof commandTree === "object" ? commandTree[headKey] : null;
    const argListForHead = argumentLists && typeof argumentLists === "object"
      ? argumentLists[headKey]
      : null;

    // Dynamic argument completion for /group run <alias> and
    // /solo run <profile>. These pull from runtime sources (group
    // templates, prompt-profile registry) rather than COMMAND_TREE.
    const dynList = (head === "/group" && tail[0] === "run")
      ? groupTemplates
      : (head === "/solo" && tail[0] === "run")
          ? soloProfiles
          : null;
    if (dynList && (tail.length >= 2 || (tail[0] === "run" && endsWithWhitespace))) {
      const partial = String(tail[1] || "").toLowerCase();
      const out = [];
      for (const item of (Array.isArray(dynList) ? dynList : [])) {
        const id = String((item && (item.alias || item.cmd || item.id || item.name)) || "");
        if (!id) continue;
        if (partial && !id.toLowerCase().startsWith(partial)) continue;
        const desc = String((item && (item.desc || item.summary || item.description || item.source)) || "");
        out.push({
          kind: "argument",
          label: `${head} ${tail[0]} ${id}`,
          replace: `${head} ${tail[0]} ${id} `,
          description: desc,
          hasChildren: false,
        });
        if (out.length >= limit) break;
      }
      if (partial && out.length === 1) {
        const candidate = String(out[0].replace || "").trim().split(/\s+/).pop() || "";
        if (candidate.toLowerCase() === partial && !out[0].hasChildren) return [];
      }
      return out;
    }

    // Sub-command completion: "/cmd <prefix>" or "/cmd sub <prefix>".
    if ((tail.length >= 1 || (endsWithWhitespace && headNode && headNode.children)) && commandTree) {
      let node = headNode;
      if (!node || typeof node !== "object") {
        // fall through
      } else if (node.children && typeof node.children === "object") {
        const walkTail = endsWithWhitespace && tail.length === 0
          ? []
          : (endsWithWhitespace ? tail : tail.slice(0, -1));
        const partial = endsWithWhitespace && tail.length === 0
          ? ""
          : (endsWithWhitespace ? "" : String(tail[tail.length - 1] || "").toLowerCase());
        let walkNode = node;
        let walkOk = true;
        for (const segment of walkTail) {
          const next = walkNode.children && walkNode.children[segment];
          if (!next) {
            walkOk = false;
            break;
          }
          walkNode = next;
        }
        const children = walkOk ? (walkNode && walkNode.children) : null;
        if (children && typeof children === "object") {
          const prefixSoFar = walkTail.length > 0
            ? `${head} ${walkTail.join(" ")}`
            : head;
          const entries = Object.keys(children).map((name) => ({
            name,
            ...children[name],
          }));
          entries.sort((a, b) => {
            const orderA = Number.isFinite(a.order) ? a.order : 999;
            const orderB = Number.isFinite(b.order) ? b.order : 999;
            if (orderA !== orderB) return orderA - orderB;
            return a.name.localeCompare(b.name);
          });
          const out = [];
          for (const entry of entries) {
            if (partial && !entry.name.toLowerCase().startsWith(partial)) continue;
            const hasDynamicArguments = (head === "/group" && entry.name === "run")
              || (head === "/solo" && entry.name === "run")
              || Boolean(entry.hasArguments);
            out.push({
              kind: "subcommand",
              label: `${prefixSoFar} ${entry.name}`.trim(),
              replace: `${prefixSoFar} ${entry.name} `.replace(/^\s+/, ""),
              description: String(entry.desc || entry.summary || entry.description || ""),
              hasChildren: Boolean((entry.children && typeof entry.children === "object") || hasDynamicArguments),
            });
            if (out.length >= limit) break;
          }
          if (!endsWithWhitespace && out.length === 1) {
            const candidate = String(out[0].replace || "").trim().split(/\s+/).pop() || "";
            if (candidate.toLowerCase() === partial && !out[0].hasChildren) return [];
          }
          return out;
        }
      }
    }

    // Generic top-level argument lists (e.g. /resume <session-id>,
    // /model <id> [thinking]). /model supports a secondary intensity menu
    // and opens its candidate list immediately when `/model` is typed.
    if (
      Array.isArray(argListForHead)
      && argListForHead.length > 0
      && !(headNode && headNode.children)
      && (endsWithWhitespace || tail.length >= 1 || headKey === "/model")
    ) {
      const secondaryList = argumentLists && typeof argumentLists === "object"
        ? argumentLists[`${headKey}/thinking`] || argumentLists[`${headKey}/think`]
        : null;
      const supportsThinkingMenu = Array.isArray(secondaryList) && secondaryList.length > 0;

      // Secondary menu: "/model <id> " or "/model <id> <partial>"
      if (supportsThinkingMenu && (
        (tail.length === 1 && endsWithWhitespace)
        || tail.length >= 2
      )) {
        if (tail.length > 2) return [];
        const modelId = String(tail[0] || "").trim();
        if (!modelId) return [];
        const modelEntry = argListForHead.find((item) =>
          String((item && (item.alias || item.cmd || item.id || item.name)) || item || "") === modelId);
        if (modelEntry && modelEntry.hasChildren === false) return [];
        const partial = tail.length >= 2 && !endsWithWhitespace
          ? String(tail[1] || "").toLowerCase()
          : "";
        const out = [];
        for (const item of secondaryList) {
          const id = String((item && (item.alias || item.cmd || item.id || item.name)) || item || "");
          if (!id) continue;
          if (partial && !id.toLowerCase().startsWith(partial)) continue;
          const desc = String((item && (item.desc || item.summary || item.description || item.source)) || "");
          out.push({
            kind: "argument",
            label: `${head} ${modelId} ${id}`,
            replace: `${head} ${modelId} ${id}`,
            description: desc,
            hasChildren: false,
          });
          if (out.length >= limit) break;
        }
        if (partial && out.length === 1) {
          const candidate = String(out[0].replace || "").trim().split(/\s+/).pop() || "";
          if (candidate.toLowerCase() === partial && !out[0].hasChildren) return [];
        }
        return out;
      }

      if (tail.length > 1) return [];
      const partial = String(tail[0] || "").toLowerCase();
      const out = [];
      for (const item of argListForHead) {
        const id = String((item && (item.alias || item.cmd || item.id || item.name)) || item || "");
        if (!id) continue;
        const label = String((item && item.label) || id);
        if (partial && !id.toLowerCase().startsWith(partial) && !label.toLowerCase().startsWith(partial)) continue;
        const desc = String((item && (item.desc || item.summary || item.description || item.source)) || "");
        const hasChildren = item && typeof item.hasChildren === "boolean" ? item.hasChildren : supportsThinkingMenu;
        out.push({
          kind: "argument",
          label: `${head} ${label}`,
          // Trailing space keeps the popup open for the thinking submenu.
          replace: `${head} ${id} `,
          description: desc,
          hasChildren,
        });
        if (out.length >= limit) break;
      }
      if (partial && out.length === 1) {
        const candidate = String(out[0].replace || "").trim().split(/\s+/).pop() || "";
        // Keep the popup open when the sole match still has a submenu.
        if (candidate.toLowerCase() === partial && !out[0].hasChildren) return [];
      }
      return out;
    }

    // Top-level command completion.
    const after = trimmed.slice(1);
    const prefix = after.toLowerCase();
    const list = Array.isArray(commands) ? commands : [];
    const sorted = list.slice().sort((a, b) => {
      const orderA = Number.isFinite(a && a.order) ? a.order : 999;
      const orderB = Number.isFinite(b && b.order) ? b.order : 999;
      if (orderA !== orderB) return orderA - orderB;
      const nameA = String((a && a.cmd) || a || "");
      const nameB = String((b && b.cmd) || b || "");
      return nameA.localeCompare(nameB);
    });
    const out = [];
    for (const item of sorted) {
      // Registry entries already include the leading '/' in `cmd`. Strip
      // it before matching the user's prefix and put it back when we
      // render so we don't end up with '//cron'.
      const rawName = String((item && item.cmd) || item || "");
      const bare = rawName.startsWith("/") ? rawName.slice(1) : rawName;
      const lower = bare.toLowerCase();
      if (!bare) continue;
      if (!lower.startsWith(prefix)) continue;
      const node = commandTree && commandTree[`/${bare}`];
      const hasChildren = Boolean(
        (node && node.children && typeof node.children === "object")
        || (node && node.hasArguments)
        || (argumentLists && Array.isArray(argumentLists[`/${bare}`]) && argumentLists[`/${bare}`].length > 0),
      );
      out.push({
        kind: "command",
        label: `/${bare}`,
        replace: `/${bare} `,
        description: String((item && (item.desc || item.summary || item.description)) || ""),
        hasChildren,
        optionalArguments: Boolean(node && node.optionalArguments),
      });
      if (out.length >= limit) break;
    }
    if (!endsWithWhitespace && out.length === 1) {
      const candidate = String(out[0].replace || "").trim().replace(/^\//, "").toLowerCase();
      // Exact bare command: close the popup so Enter submits. Commands with
      // optionalArguments (e.g. /model) are valid both bare and with an arg.
      if (candidate === prefix && (!out[0].hasChildren || out[0].optionalArguments)) return [];
    }
    return out;
  }

  if (trimmed.startsWith("@")) {
    const after = trimmed.slice(1);
    if (after.includes(" ")) return [];
    const prefix = after.toLowerCase();
    const idList = Array.isArray(agents) ? agents : [];
    const labelList = Array.isArray(agentLabels) ? agentLabels : [];
    const seen = new Set();
    const out = [];
    for (let i = 0; i < idList.length; i += 1) {
      const id = String(idList[i] || "");
      const label = String((labelList[i] != null ? labelList[i] : id) || "");
      if (!id) continue;
      if (seen.has(id)) continue;
      const idMatch = id.toLowerCase().startsWith(prefix);
      const labelMatch = label.toLowerCase().startsWith(prefix);
      if (!idMatch && !labelMatch) continue;
      seen.add(id);
      out.push({
        kind: "agent",
        label: `@${label}`,
        replace: `@${label} `,
        description: id !== label ? id : "",
      });
      if (out.length >= limit) break;
    }
    if (out.length === 1) {
      const candidate = String(out[0].label || "").replace(/^@/, "").toLowerCase();
      if (candidate === prefix) return [];
    }
    return out;
  }

  return [];
}

module.exports = {
  ANSI_PATTERN,
  STATUS_INDICATORS,
  StreamBuffer,
  TOOL_LABELS,
  UCODE_BANNER_LINES,
  UCODE_VERSION,
  appendToolMergeEntry,
  buildMergedToolExpandedLines,
  buildMergedToolSummaryText,
  buildToolMergeRowText,
  buildUcodeToolRowText,
  buildCompletions,
  buildUcodeBannerLines,
  buildUcodeSessionLogEntries,
  charDisplayWidth,
  clampCursorPos,
  createEscapeTagStripper,
  cycleAgentSelectionIndex,
  deleteWordBeforeCursor,
  displayCellWidth,
  filterSelectableAgents,
  findLogicalLineEnd,
  findLogicalLineStart,
  findTrailingEscapeTagPrefix,
  formatPendingElapsed,
  formatToolDisplayName,
  loadActiveAgents,
  moveCursorByWord,
  moveCursorHorizontally,
  moveCursorToVisualLineBoundary,
  moveCursorVertically,
  normalizeBashToolCommand,
  unwrapShellCommand,
  normalizeModelLabel,
  normalizeToolLogDetail,
  generatedImagePreview,
  imagePreviewMetadata,
  normalizeToolMergeEntry,
  messageContentText,
  toolMessagePreview,
  redactUserMessageForLog,
  parseActiveAgentsFromBusStatus,
  planAgentsFooter,
  planProjectsRail,
  renderLogLinesWithMarkdown,
  renderLogLinesWithMarkdownAnsi,
  createMarkdownTableBuffer,
  isTableRowLine,
  resolveAgentSelectionOnDown,
  resolveHistoryDownTransition,
  shouldClearAgentSelectionOnUp,
  shouldEnterAgentSelection,
  shouldUseUcodeTui,
  splitStreamingLogChunk,
  stripLeakedEscapeTags,
};
