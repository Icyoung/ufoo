"use strict";

// Presentation state shared by the standalone coding TUI and embedded agents.
// Providers supply events; this module owns no model, process or terminal.
const fmt = require("./format");
const {
  toolStatus,
  statusForAgentPhase,
  normalizePlanItems,
  parsePlanItemsFromLines,
  planLinesFromItems,
} = require("./agentPresentation");

const FILE_MUTATION_TOOL_RE = /^(?:apply_patch|edit|write|multiedit|notebookedit|edit_file|write_file|write_to_file|replace_in_file|replace_file_content|multi_replace_file_content|create_file|delete_file|multi_edit|patch_file|modify_file)$/i;

const DIRECT_USER_SOURCES = new Set([
  "ufoo-desktop",
  "ufoo-desktop-worker",
  "ufoo-desktop-handoff",
  "chat-direct",
  "chat-agent-view",
  "chat-internal-agent-view",
  "rust-multi-window",
  "user",
]);

function classifyIncomingSender(event = {}) {
  const publisher = String(event.publisher || "").trim();
  const source = String(event.source || "").trim().toLowerCase();
  const requestKind = String(event.requestKind || "").trim().toLowerCase();
  if (DIRECT_USER_SOURCES.has(source)) {
    return { sender_kind: "user", sender_id: "" };
  }
  if (!publisher || publisher === "user" || publisher === "unknown") {
    return { sender_kind: "user", sender_id: "" };
  }
  if (publisher === "ufoo-agent" || publisher.endsWith(":ufoo-agent")) {
    if (
      requestKind === "worker-task"
      || source === "ufoo-agent"
      || source === "group"
      || source === "group-bootstrap"
      || source === "workflow-handoff"
    ) {
      return { sender_kind: "coordinator", sender_id: "ufoo-agent" };
    }
    return { sender_kind: "user", sender_id: "" };
  }
  return { sender_kind: "peer", sender_id: publisher };
}

function normalizeFileChangeKind(rawKind = "", toolName = "") {
  const k = String(rawKind || "").trim().toLowerCase();
  if (k === "add" || k === "added" || k === "create" || k === "created") return "added";
  if (k === "delete" || k === "deleted" || k === "remove" || k === "removed") return "deleted";
  if (k === "update" || k === "updated" || k === "modify" || k === "modified" || k === "edit") return "modified";
  const t = String(toolName || "").trim().toLowerCase();
  if (t.includes("create")) return "added";
  if (t.includes("delete") || t.includes("remove")) return "deleted";
  return "modified";
}

function extractFilePathsFromToolArgs(toolName = "", args = {}) {
  const name = String(toolName || "").trim();
  const lower = name.toLowerCase();
  const isMutation = FILE_MUTATION_TOOL_RE.test(lower)
    || /\b(?:edit|write|patch|create|delete|modify)\b/i.test(lower);
  if (!isMutation || !args || typeof args !== "object") return [];
  const rawPaths = [];
  const push = (val, kindHint = "") => {
    if (typeof val !== "string") return;
    for (const part of val.split(",")) {
      const clean = part.trim();
      if (clean && !clean.startsWith("http://") && !clean.startsWith("https://")) {
        rawPaths.push({ path: clean, kind: normalizeFileChangeKind(kindHint, name) });
      }
    }
  };
  if (args.file_path) push(args.file_path);
  if (args.path) push(args.path);
  if (args.target_file) push(args.target_file);
  if (args.TargetFile) push(args.TargetFile);
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) push(p);
  }
  if (Array.isArray(args.locations)) {
    for (const loc of args.locations) {
      if (loc && typeof loc.path === "string") push(loc.path);
    }
  }
  return rawPaths;
}

function extractFileChangesFromToolOutput(output, toolName = "") {
  if (!output || typeof output !== "object") return [];
  const out = [];
  const changes = Array.isArray(output.changes) ? output.changes : [];
  for (const item of changes) {
    if (!item || typeof item !== "object" || !item.path) continue;
    out.push({
      path: String(item.path).trim(),
      kind: normalizeFileChangeKind(item.kind || item.type || item.status, toolName),
    });
  }
  return out;
}

function eventTime(event) {
  if (Number.isFinite(event?.observed_at)) return event.observed_at;
  if (typeof event?.endedAt === "string") {
    const parsed = Date.parse(event.endedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof event?.timestamp === "string") {
    const parsed = Date.parse(event.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function parseStructuredInteraction(event = {}, fallbackId = "interaction") {
  if (event && event.interaction && typeof event.interaction === "object") {
    const src = event.interaction;
    const prompt = String(src.prompt || src.question || "").trim();
    const kind = String(src.kind || "chat").trim().toLowerCase() || "chat";
    const options = Array.isArray(src.options)
      ? src.options
        .filter(Boolean)
        .map((opt, idx) => ({
          key: String(opt.key || idx + 1).trim(),
          label: String(opt.label || opt.text || opt.key || "").trim(),
          ...(opt.description ? { description: String(opt.description).trim() } : {}),
        }))
        .filter((opt) => opt.label)
      : [];
    if (prompt || options.length > 0) {
      return {
        id: String(src.id || fallbackId).trim() || fallbackId,
        kind,
        prompt,
        options,
        allowFreeChat: src.allowFreeChat !== false,
      };
    }
  }

  const rawLines = Array.isArray(event?.lines) ? event.lines.map((l) => String(l ?? "")) : [];
  if (rawLines.length === 0) return null;

  let kind = "chat";
  const promptChunks = [];
  const options = [];
  let allowFreeChat = true;
  let inOptions = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^\(type your reply\)$/i.test(trimmed)) continue;
    if (/^or type a free-text reply$/i.test(trimmed)) {
      allowFreeChat = true;
      continue;
    }

    if (i === 0) {
      const headMatch = trimmed.match(/^(Approval|Choice|Question):\s*([\s\S]*)$/i);
      if (headMatch) {
        const tag = headMatch[1].toLowerCase();
        kind = tag === "approval" ? "approval" : (tag === "choice" ? "choice" : "chat");
        if (headMatch[2]) promptChunks.push(headMatch[2]);
        continue;
      }
    }

    if (/^\[yes\]\s+Yes\s+\[no\]\s+No/i.test(trimmed)) {
      kind = "approval";
      inOptions = true;
      if (options.length === 0) {
        options.push({ key: "yes", label: "Yes" }, { key: "no", label: "No" });
      }
      continue;
    }

    const optMatch = trimmed.match(/^\[([^\]]+)\]\s+(.+)$/);
    if (optMatch) {
      inOptions = true;
      if (kind === "chat") kind = "choice";
      options.push({ key: optMatch[1].trim(), label: optMatch[2].trim() });
      continue;
    }

    if (!inOptions) {
      // Unwrap wrapLabeledBlock's exact character slices (continuation lines start with "  ")
      if (line.startsWith("  ") && promptChunks.length > 0) {
        promptChunks.push(line.slice(2));
      } else {
        promptChunks.push(promptChunks.length > 0 ? ` ${trimmed}` : trimmed);
      }
    }
  }

  const prompt = promptChunks.join("").replace(/\s+\n/g, "\n").trim();
  if (!prompt && options.length === 0) return null;
  if (kind === "approval" && options.length === 0) {
    options.push({ key: "yes", label: "Yes" }, { key: "no", label: "No" });
  }
  return {
    id: fallbackId,
    kind,
    prompt,
    options,
    allowFreeChat,
  };
}

function createAgentSurface(options = {}) {
  const maxEntries = options.maxEntries || 1000;
  const maxText = options.maxText || 256000;
  const rawMarkdown = options.rawMarkdown === true;
  let entries = [];
  let sequence = 0;
  let turn = "turn-0";
  let taskRunId = "";
  let segment = 0;
  let status = "ready";
  let busy = false;
  let usage = "";
  let plan = [];
  let planItems = [];
  let activePlanEntryId = "";
  let idlePlanHint = "";
  let pendingInteraction = null;
  let revision = 0;
  let startedAt = 0;
  let turnStartedAt = 0;
  let lastTurnDurationMs = null;
  let lastTurnOutcome = "";
  let lastTurnEndedAt = "";
  let lastTurnId = "";
  // null means a fresh task. A resumed segment may have had 0 ms of work.
  let priorActiveMs = null;
  let pausedTurnId = "";
  let waiting = false;
  let submitted = [];
  let activityOwnsStatus = false;
  let runningTask = false;
  const background = new Map();
  let contextUsage = "";
  const tools = new Map();
  const changedFiles = new Map();
  const renderedEntries = new WeakMap();

  function recordChangedFiles(items = []) {
    for (const item of items) {
      if (!item || !item.path) continue;
      const cleanPath = String(item.path).trim();
      if (!cleanPath) continue;
      const existing = changedFiles.get(cleanPath);
      const nextKind = existing && existing.kind === "added" && item.kind === "modified"
        ? "added"
        : (item.kind || "modified");
      changedFiles.set(cleanPath, { path: cleanPath, kind: nextKind });
    }
  }

  function presentEntry(row) {
    if (rawMarkdown || !["assistant", "thinking"].includes(row.kind) || /\x1b\[/.test(row.text)) {
      return {
        ...row,
        ...(Array.isArray(row.plan_items) ? { plan_items: row.plan_items.map((item) => ({ ...item })) } : {}),
      };
    }
    let cached = renderedEntries.get(row);
    if (!cached || cached.source !== row.text) {
      cached = { source: row.text, text: fmt.renderLogLinesWithMarkdownAnsi(row.text, { inCodeBlock: false }).join("\n") };
      renderedEntries.set(row, cached);
    }
    return { ...row, text: cached.text };
  }

  function getEntry(id) {
    const row = entries.find((row) => row.id === id);
    return row ? presentEntry(row) : null;
  }

  function bound() {
    for (const entry of entries) {
      entry.text = String(entry.text || "").slice(-64000);
      entry.detail = String(entry.detail || "").slice(-64000);
    }
    let size = entries.reduce((n, e) => n + e.text.length + e.detail.length, 0);
    while (entries.length > maxEntries || (size > maxText && entries.length > 1)) {
      const removed = entries.shift();
      size -= removed.text.length + removed.detail.length;
      tools.delete(removed.id);
    }
    revision += 1;
  }

  function entry(id, kind, text = "", detail = "") {
    let row = entries.find((row) => row.id === id);
    if (!row) {
      row = { id, kind, text, detail, speaker: "", expanded: false };
      entries.push(row);
    }
    return row;
  }

  // An optimistic submission may be an answer to the same worker task.
  // Settle its visible row, but retain the timer until the task ID is known.
  function settlePausedTurn() {
    if (!pausedTurnId) return;
    const row = entries.find(item => item.kind === "turn_meta" && item.turn_id === pausedTurnId);
    if (row) row.turn_outcome = "completed";
    lastTurnOutcome = "completed";
  }

  function startSegment(id, at) {
    // A working activity notification can precede task_started for a reply.
    const resuming = id === pausedTurnId || (id === turn && priorActiveMs !== null);
    if (id === pausedTurnId) {
      priorActiveMs = lastTurnDurationMs ?? 0;
      entries = entries.filter(row => row.kind !== "turn_meta" || row.turn_id !== id);
      lastTurnOutcome = "";
      segment += 1;
    } else if (!resuming) {
      settlePausedTurn();
      priorActiveMs = null;
      segment = 0;
    }
    pausedTurnId = "";
    turnStartedAt = at;
    return resuming;
  }

  function resumeActivity(event) {
    if (pausedTurnId === turn) startSegment(turn, eventTime(event));
    else if (waiting && !turnStartedAt) turnStartedAt = eventTime(event);
    waiting = false;
    pendingInteraction = null;
  }

  function recordTurnEnd({ outcome = "completed", durationMs = null, endedAt = "", updateEntry = rawMarkdown } = {}) {
    const cleanOutcome = String(outcome || "completed");
    let effectiveDurationMs = Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : null;
    // interaction and task_paused can describe the same segment. Only advance
    // the cumulative baseline on resume, never on either pause notification.
    if (pausedTurnId === turn && !turnStartedAt) {
      effectiveDurationMs = lastTurnDurationMs ?? effectiveDurationMs;
    } else if (priorActiveMs !== null) {
      effectiveDurationMs = priorActiveMs + (effectiveDurationMs ?? 0);
    }
    pausedTurnId = cleanOutcome === "paused" ? turn : "";
    if (!pausedTurnId) priorActiveMs = null;
    if (effectiveDurationMs !== null) {
      lastTurnDurationMs = effectiveDurationMs;
    }
    lastTurnOutcome = cleanOutcome;
    if (endedAt) lastTurnEndedAt = String(endedAt);
    lastTurnId = turn;
    if (updateEntry && (effectiveDurationMs !== null || endedAt)) {
      const metaRow = entry(`${turn}-meta`, "turn_meta", "");
      metaRow.turn_id = turn;
      if (effectiveDurationMs !== null) metaRow.duration_ms = effectiveDurationMs;
      if (endedAt) metaRow.ended_at = String(endedAt);
      metaRow.turn_outcome = lastTurnOutcome;
      const idx = entries.indexOf(metaRow);
      if (idx >= 0 && idx < entries.length - 1) {
        entries.splice(idx, 1);
        entries.push(metaRow);
      }
    }
  }

  function apply(name, payload = {}) {
    if (name === "transcript.reset") {
      entries = (payload.entries || []).map((row) => ({ detail: "", speaker: "", expanded: false, ...row }));
      tools.clear();
      changedFiles.clear();
      const latestMeta = [...entries].reverse().find((row) => row.kind === "turn_meta");
      if (latestMeta) {
        lastTurnDurationMs = Number.isFinite(latestMeta.duration_ms) ? Math.max(0, Math.round(latestMeta.duration_ms)) : null;
        lastTurnOutcome = String(latestMeta.turn_outcome || "");
        lastTurnEndedAt = String(latestMeta.ended_at || latestMeta.ts || "");
        lastTurnId = String(latestMeta.turn_id || "");
      } else {
        lastTurnDurationMs = null;
        lastTurnOutcome = "";
        lastTurnEndedAt = "";
        lastTurnId = "";
      }
      priorActiveMs = null;
      pausedTurnId = lastTurnOutcome === "paused" ? lastTurnId : "";
    } else if (name === "transcript.append") {
      const row = payload.entry || payload;
      Object.assign(entry(row.id || `entry-${++sequence}`, row.kind || "system"), row);
    } else if (name === "transcript.patch") {
      const row = entries.find((row) => row.id === payload.id);
      if (row && typeof payload.text === "string") row.text = payload.text;
    } else if (name === "stream.start") {
      busy = true;
      startedAt = Number.isFinite(payload.started_at) && payload.started_at > 0 ? payload.started_at : Date.now();
    } else if (name === "stream.delta") {
      const id = payload.id || "stream";
      let row = entries.find((item) => item.id === id);
      if (!row) {
        row = { id, kind: "assistant", text: "", detail: "", speaker: "", expanded: false };
        if (payload.aboveTools) {
          let insertIdx = entries.length;
          while (insertIdx > 0 && ["tool", "thinking"].includes(entries[insertIdx - 1].kind)) {
            insertIdx -= 1;
          }
          entries.splice(insertIdx, 0, row);
        } else {
          entries.push(row);
        }
      }
      const chunk = String(payload.text || payload.delta || "");
      row.text = payload.reset ? chunk : row.text + chunk;
      busy = true;
      if (!startedAt) startedAt = Date.now();
    } else if (name === "thinking.start" || name === "thinking.delta") {
      const row = entry(payload.id || "thinking", "thinking");
      if (name === "thinking.delta") {
        const chunk = String(payload.text || "");
        row.text = payload.reset ? chunk : row.text + chunk;
      }
    } else if (name === "stream.done") {
      const { tool_group_id: toolGroupId, thinking_id: thinkingId } = payload;
      if (toolGroupId || thinkingId) {
        entries = entries.filter((row) =>
          !(row.kind === "tool" && row.id === toolGroupId)
          && !(row.kind === "thinking" && row.id === thinkingId));
      }
      for (const row of entries) {
        if (row.streaming) row.streaming = false;
        if (row.kind === "tool" && row.tool_status === "running") {
          row.tool_status = payload.reason === "error" ? "error" : "done";
        }
      }
      busy = false;
      status = payload.reason === "error" ? "error" : (payload.outcome === "cancelled" ? "cancelled" : "ready");
      if (payload.record_turn !== false && !payload.continuing) {
        const outcome = String(payload.outcome || (
          payload.reason === "error" ? "failed"
            : payload.reason === "cancelled" ? "cancelled"
              : payload.reason === "paused" ? "paused"
                : payload.reason === "interrupted" ? "interrupted"
                  : "completed"
        ));
        const durationMs = Number.isFinite(payload.duration_ms)
          ? Math.max(0, Math.round(payload.duration_ms))
          : (startedAt > 0 ? Math.max(0, Date.now() - startedAt) : null);
        const endedAt = typeof payload.ended_at === "string" && payload.ended_at
          ? payload.ended_at
          : new Date().toISOString();
        recordTurnEnd({ outcome, durationMs, endedAt, updateEntry: false });
      }
      startedAt = 0;
    } else if (["tool.start", "tool.result", "tool.group"].includes(name)) {
      const row = entry(payload.id || `tool-${++sequence}`, "tool");
      row.text = String(payload.summary || payload.text || "tool");
      row.detail = String(payload.detail || payload.expanded_text || "");
      if (payload.turn_id) row.turn_id = payload.turn_id;
      if (payload.tool_name) row.tool_name = payload.tool_name;
      if (payload.generated_image) row.generated_image = payload.generated_image;
      if (payload.tool_status) {
        row.tool_status = payload.tool_status;
      }
      if (Array.isArray(payload.changed_files) && payload.changed_files.length > 0) {
        row.changed_files = payload.changed_files;
      }
      if (Number.isFinite(payload.duration_ms)) row.duration_ms = payload.duration_ms;
      if (!rawMarkdown && row.detail && !row.text.includes("Ctrl+O") && row.detail.includes("\n")) row.text += " (Ctrl+O expand)";
    } else if (name === "status.set") {
      status = String(payload.text || "ready");
      if (typeof payload.busy === "boolean") busy = payload.busy;
      if (busy && !startedAt) startedAt = Date.now();
    } else if (name === "usage.set") {
      usage = String(payload.label || payload.text || "");
    } else if (name === "plan.set") {
      plan = (payload.lines || []).map(String);
      idlePlanHint = String(payload.idle_hint || "");
      const structuredItems = Array.isArray(payload.items) && payload.items.length > 0
        ? normalizePlanItems(payload.items)
        : (Array.isArray(payload.entries) && payload.entries.length > 0
          ? normalizePlanItems(payload.entries)
          : (plan.length > 0 ? parsePlanItemsFromLines(plan) : []));
      planItems = structuredItems;
      if (rawMarkdown) {
        if (structuredItems.length > 0) {
          const planId = String(payload.plan_id || "").trim();
          const isChildPlanId = /^child_/.test(planId);
          const hasExplicitItems = Array.isArray(payload.items) && payload.items.length > 0;
          const legacyRawFailedWhileTaskLoopRunning = !hasExplicitItems
            && !planId
            && plan.some((l) => /TaskLoop\s+(?:writing|running|starting|working)\b/i.test(String(l)))
            && plan.some((l) => /[✗✘]/.test(String(l)));
          const activeRow = activePlanEntryId
            ? entries.find((r) => r.id === activePlanEntryId && r.kind === "plan")
            : null;
          const turnParentPlanRow = (activeRow && activeRow.plan_id && !/^child_/.test(activeRow.plan_id))
            ? activeRow
            : [...entries].reverse().find(
              (r) => r.kind === "plan" && r.turn_id === turn && r.plan_id && !/^child_/.test(r.plan_id),
            );
          const turnAnyPlanRow = activeRow
            || [...entries].reverse().find((r) => r.kind === "plan" && r.turn_id === turn);
          // Never spawn a second card for an internal TaskLoop child graph when a
          // primary plan card already exists in this turn, and never let a legacy
          // worker's transient TaskLoop child-failure flash overwrite an active card.
          if (
            !(isChildPlanId && turnParentPlanRow)
            && !(legacyRawFailedWhileTaskLoopRunning && turnAnyPlanRow)
          ) {
            const cardId = planId
              ? `${turn}-plan-${planId}`
              : (activePlanEntryId && activePlanEntryId.startsWith(`${turn}-plan-`)
                ? activePlanEntryId
                : `${turn}-plan-default`);
            const row = entry(cardId, "plan");
            row.turn_id = turn;
            if (planId) row.plan_id = planId;
            const planTitle = String(payload.objective || payload.title || "").trim();
            if (planTitle) row.plan_title = planTitle;
            row.plan_items = structuredItems;
            row.text = planLinesFromItems(structuredItems).join("\n");
            activePlanEntryId = cardId;
          }
        } else if (payload.completed_plan && Array.isArray(payload.completed_plan.items) && payload.completed_plan.items.length > 0) {
          const finalItems = normalizePlanItems(payload.completed_plan.items);
          const completedId = String(payload.completed_plan.plan_id || "").trim();
          const targetRow = (completedId
            ? [...entries].reverse().find((r) => r.kind === "plan" && r.plan_id === completedId)
            : null)
            || (activePlanEntryId ? entries.find((r) => r.id === activePlanEntryId) : null)
            || [...entries].reverse().find((r) => r.kind === "plan" && r.turn_id === turn);
          if (targetRow && finalItems.length > 0) {
            targetRow.plan_items = finalItems;
            targetRow.text = planLinesFromItems(finalItems).join("\n");
          }
          activePlanEntryId = "";
        }
      }
    } else {
      return false;
    }
    bound();
    return true;
  }

  function accept(event = {}) {
    const type = event.type;
    if (type === "surface_cleared") {
      entries.length = 0;
      changedFiles.clear();
      tools.clear();
      submitted.length = 0;
      background.clear();
      plan = [];
      planItems = [];
      activePlanEntryId = "";
      idlePlanHint = "";
      pendingInteraction = null;
      usage = "";
      contextUsage = "";
      runningTask = false;
      taskRunId = "";
      waiting = false;
      busy = false;
      startedAt = 0;
      turnStartedAt = 0;
      lastTurnDurationMs = null;
      lastTurnOutcome = "";
      lastTurnEndedAt = "";
      lastTurnId = "";
      activityOwnsStatus = false;
      status = "ready";
      return apply("transcript.reset", { entries: [] });
    }
    if (type === "task_submitted") {
      settlePausedTurn();
      if (event.echo) apply("transcript.append", { kind: "user", text: event.echo, sender_kind: "user" });
      submitted.push({ message: String(event.message || ""), at: Date.now() });
      waiting = false;
      pendingInteraction = null;
      if (!busy) {
        activityOwnsStatus = false;
        startedAt = Date.now();
        return apply("status.set", { text: "Waiting for agent…", busy: true });
      }
      bound();
      return true;
    }
    if (type === "submission_failed") {
      const index = submitted.findIndex((item) => item.message === event.message);
      if (index >= 0) submitted.splice(index, 1);
      apply("transcript.append", { kind: "error", text: event.error });
      return runningTask ? true : apply("status.set", { text: "error", busy: false });
    }
    if (type === "task_started" || type === "input_applied") {
      const queued = submitted.findIndex((item) => item.message === String(event.message || ""));
      if (queued >= 0) submitted.splice(queued, 1);
      if (type === "input_applied") {
        // Keep the task, timer and in-flight tool rows. Replayed surfaces
        // have no optimistic submission and still need the user message.
        segment += 1;
        if (queued < 0 && event.message) return apply("transcript.append", {
          id: `${turn}-input-${event.queueSequence || segment}`, kind: "user", text: event.message, sender_kind: "user",
        });
        bound();
        return true;
      }
      const nextTurn = String(event.task_id || `turn-${++sequence}`);
      const startMs = eventTime(event);
      const resuming = startSegment(nextTurn, startMs);
      activityOwnsStatus = false;
      runningTask = true;
      waiting = false;
      pendingInteraction = null;
      startedAt = 0;
      lastTurnDurationMs = null;
      lastTurnOutcome = "";
      lastTurnEndedAt = "";
      turn = nextTurn;
      taskRunId = String(event.taskRunId || "");
      activePlanEntryId = "";
      tools.clear();
      const message = String(event.message || "");
      const last = entries[entries.length - 1];
      const sender = classifyIncomingSender(event);
      if (message && queued < 0 && !(last?.kind === "user" && last.text === message)) {
        apply("transcript.append", {
          id: resuming ? `${turn}-input-${event.queueSequence || segment}` : `${turn}-user`,
          kind: "user",
          text: message,
          sender_kind: sender.sender_kind,
          ...(sender.sender_id ? { sender_id: sender.sender_id } : {}),
        });
      }
      status = "Waiting for model…";
      return apply("stream.start", { started_at: startMs });
    }
    if (type === "turn_started" || type === "thread_started") {
      resumeActivity(event);
      activityOwnsStatus = false;
      return apply("status.set", { text: "Waiting for model…", busy: true });
    }
    if (type === "phase") {
      const text = statusForAgentPhase(event.phase || {});
      return text ? apply("status.set", { text, busy: true }) : false;
    }
    if (type === "status") {
      waiting = event.state === "waiting_input";
      return apply("status.set", { text: event.text || event.state, busy: event.busy ?? !waiting });
    }
    if (type === "context_usage") {
      contextUsage = String(event.meter?.label || "");
      return apply("usage.set", { text: contextUsage });
    }
    if (type === "plan") {
      const rawItems = Array.isArray(event.items) ? event.items : (Array.isArray(event.entries) ? event.entries : []);
      const normalized = rawItems.length > 0 ? normalizePlanItems(rawItems) : [];
      return apply("plan.set", {
        ...event,
        ...(normalized.length > 0 ? { items: normalized } : {}),
        lines: event.lines || planLinesFromItems(normalized),
      });
    }
    if (type === "background_task") {
      const id = String(event.task_id || "");
      if (!id) return false;
      background.set(id, { ...background.get(id), ...Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined)) });
      if (background.size > 100) background.delete(background.keys().next().value);
      bound();
      return true;
    }
    if (type === "text_delta") {
      resumeActivity(event);
      status = "Generating response…";
      return apply("stream.delta", { id: `${turn}-text-${segment}`, text: event.delta });
    }
    if (type === "thinking_delta") {
      resumeActivity(event);
      status = "Thinking…";
      busy = true;
      return apply("thinking.delta", { id: `${turn}-thinking-${segment}`, text: event.delta });
    }
    if (type === "tool_call") {
      resumeActivity(event);
      segment += 1;
      const id = `${turn}-tool-${String(event.toolCallId || segment)}`;
      const name = String(event.name || "tool");
      const args = event.args || {};
      const detail = fmt.normalizeToolLogDetail(name.toLowerCase(), { ...args, path: args.path || args.file_path }, {});
      const summary = fmt.buildUcodeToolRowText([{ tool: name, logicalName: event.logicalName, detail }]);
      const argChanges = extractFilePathsFromToolArgs(name, args);
      const toolFiles = new Map();
      for (const ch of argChanges) toolFiles.set(ch.path, ch);
      const rawCommand = typeof args.command === "string"
        ? args.command
        : (typeof args.cmd === "string" ? args.cmd : "");
      const headerContext = rawCommand ? `$ ${rawCommand}` : summary.replace(/^• /, "");
      tools.set(id, { summary, headerContext, output: "", name, startedAt: eventTime(event), files: toolFiles });
      recordChangedFiles(argChanges);
      status = toolStatus(name);
      busy = true;
      if (["plan", "TodoWrite", "update_plan"].includes(name)) {
        const rawItems = args.items || args.todos || args.plan || args.entries || [];
        const normalized = normalizePlanItems(rawItems);
        apply("plan.set", {
          items: normalized,
          lines: planLinesFromItems(normalized),
        });
      }
      return apply("tool.start", {
        id,
        summary,
        turn_id: turn,
        tool_name: name,
        tool_status: "running",
        ...(toolFiles.size > 0 ? { changed_files: [...toolFiles.values()] } : {}),
      });
    }
    if (type === "tool_result") {
      const id = `${turn}-tool-${String(event.toolCallId || "tool")}`;
      const tool = tools.get(id) || { summary: "• Tool", headerContext: "Tool", output: "", name: "tool", startedAt: 0, files: new Map() };
      const output = typeof event.output === "string" ? event.output
        : Array.isArray(event.output) ? event.output.map((block) => block?.text || "").join("\n")
        : event.output == null ? "" : typeof event.output === "object"
          ? [event.output.stdout, event.output.stderr, event.output.content, event.output.error].filter((text) => typeof text === "string" && text).join("\n") || JSON.stringify(event.output)
          : String(event.output);
      tool.output = (tool.output + output).slice(-64000);
      const outChanges = extractFileChangesFromToolOutput(event.output, tool.name);
      if (!tool.files) tool.files = new Map();
      for (const ch of outChanges) {
        const prev = tool.files.get(ch.path);
        tool.files.set(ch.path, {
          path: ch.path,
          kind: prev && prev.kind === "added" && ch.kind === "modified" ? "added" : ch.kind,
        });
      }
      tools.set(id, tool);
      recordChangedFiles(outChanges);
      const isError = Boolean(event.is_error || (Number.isFinite(event.exitCode) && event.exitCode !== 0));
      const image = !isError && tool.name === "generate_image" && fmt.generatedImagePreview(event.output);
      if (image) recordChangedFiles([{ path: image.path, kind: "added" }]);
      if (!rawMarkdown && isError && !tool.summary.startsWith("• Failed: ")) tool.summary = tool.summary.replace(/^• /, "• Failed: ");
      const exit = Number.isFinite(event.exitCode) && event.exitCode !== 0 ? `\n[exit ${event.exitCode}]` : "";
      const detailHeader = tool.headerContext || tool.summary.replace(/^• /, "");
      const detail = [detailHeader, tool.output + exit].filter(Boolean).join("\n");
      const inProgress = event.status === "in_progress";
      if (!inProgress) status = "Waiting for model…";
      const durationMs = !inProgress && tool.startedAt ? Math.max(0, eventTime(event) - tool.startedAt) : undefined;
      return apply("tool.result", {
        id,
        summary: tool.summary,
        detail,
        turn_id: turn,
        tool_name: tool.name,
        tool_status: inProgress ? "running" : (isError ? "error" : "done"),
        ...(image ? { generated_image: image } : {}),
        is_error: isError,
        ...(tool.files.size > 0 ? { changed_files: [...tool.files.values()] } : {}),
        ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      });
    }
    if (["task_completed", "task_failed", "task_cancelled", "task_paused"].includes(type)) {
      if (event.error) apply("transcript.append", { kind: "error", text: event.error });
      if (event.usage) accept({ type: "usage", usage: event.usage });
      const outcome = type === "task_failed" ? "failed"
        : type === "task_cancelled" ? "cancelled"
          : type === "task_paused" ? "paused"
            : waiting ? "paused" : "completed";
      const explicitEndedMs = typeof event.endedAt === "string" ? Date.parse(event.endedAt) : NaN;
      const endedMs = Number.isFinite(explicitEndedMs) ? explicitEndedMs : eventTime(event);
      const endedAtIso = typeof event.endedAt === "string" && event.endedAt
        ? event.endedAt
        : new Date(endedMs).toISOString();
      const durationMs = Number.isFinite(event.durationMs) && event.durationMs >= 0
        ? Math.round(event.durationMs)
        : Number.isFinite(event.duration_ms) && event.duration_ms >= 0
          ? Math.round(event.duration_ms)
          : turnStartedAt > 0
            ? Math.max(0, endedMs - turnStartedAt)
            : (lastTurnId === turn && Number.isFinite(lastTurnDurationMs))
              ? lastTurnDurationMs
              : startedAt > 0
                ? Math.max(0, endedMs - startedAt)
                : null;
      apply("stream.done", { reason: type === "task_failed" ? "error" : "complete", record_turn: false });
      recordTurnEnd({ outcome, durationMs, endedAt: endedAtIso });
      turnStartedAt = 0;
      activityOwnsStatus = false;
      runningTask = false;
      taskRunId = "";
      if (type === "task_cancelled") {
        pendingInteraction = null;
        waiting = false;
        status = "cancelled";
      } else if (type === "task_paused") {
        waiting = true;
      }
      if (waiting) status = "Waiting for reply…";
      else if (submitted.length) apply("status.set", { text: "Waiting for agent…", busy: true });
      bound();
      return true;
    }
    if (type === "interaction") {
      waiting = true;
      status = "Waiting for reply…";
      busy = false;
      const pausedMs = eventTime(event);
      if (turnStartedAt > 0) {
        recordTurnEnd({
          outcome: "paused",
          durationMs: Math.max(0, pausedMs - turnStartedAt),
          endedAt: new Date(pausedMs).toISOString(),
        });
      }
      const interactionId = `${turn}-interaction-${segment}`;
      const parsed = parseStructuredInteraction(event, interactionId);
      pendingInteraction = parsed;
      if (rawMarkdown && parsed) {
        bound();
        return true;
      }
      return apply("transcript.append", { id: interactionId, kind: "system", text: (event.lines || []).join("\n") });
    }
    if (type === "usage") {
      const u = event.usage || {};
      return apply("usage.set", { text: contextUsage || `${u.input_tokens ?? u.input ?? 0} in · ${u.output_tokens ?? u.output ?? 0} out` });
    }
    if (type === "activity") {
      if (event.authoritative !== true && (busy || waiting)) return false;
      const state = String(event.state || "ready");
      const at = Date.parse(event.ts || "");
      if (submitted.length && state !== "working" && state !== "busy" && (!at || at < submitted[0].at)) return false;
      if (["working", "busy", "processing"].includes(state)) {
        if (waiting || lastTurnOutcome === "paused") resumeActivity(event);
        if (!activityOwnsStatus && submitted.length) submitted.shift();
        activityOwnsStatus = true;
        runningTask = true;
        waiting = false;
        pendingInteraction = null;
        if (!startedAt) startedAt = Number(event.started_at) || Date.now();
        const detail = String(event.detail || "");
        const text = detail.startsWith("tool ") ? toolStatus(detail.slice(5))
          : detail === "thinking" ? "Thinking…" : detail || "Working…";
        return apply("status.set", { text, busy: true });
      }
      activityOwnsStatus = false;
      runningTask = false;
      waiting = ["waiting_input", "waiting"].includes(state);
      const text = waiting ? "Waiting for reply…" : ["blocked", "error"].includes(state)
        ? `blocked${event.detail ? ` · ${event.detail}` : ""}`
        : state === "starting" ? "Starting agent…" : "ready";
      return apply("status.set", { text, busy: state === "starting" });
    }
    return false;
  }

  function toggleExpanded() {
    const row = [...entries].reverse().find((row) => row.kind === "thinking" || (row.kind === "tool" && row.detail));
    if (!row) return false;
    row.expanded = !row.expanded;
    revision += 1;
    return true;
  }

  function snapshot() {
    const bg = [...background.values()];
    const running = bg.filter((task) => ["running", "pending"].includes(task.status)).length;
    const done = bg.filter((task) => task.status === "completed").length;
    const failed = bg.filter((task) => ["failed", "stopped", "killed"].includes(task.status)).length;
    const suffix = [running && `${running} running`, done && `${done} done`, failed && `${failed} failed`].filter(Boolean).join("/");
    const label = `${status}${!busy && status === "ready" && idlePlanHint ? ` · ${idlePlanHint}` : ""}${submitted.length > 1 || (submitted.length && runningTask) ? ` · queued ${submitted.length}` : ""}${suffix ? ` · BG ${suffix}` : ""}`;
    return {
      entries: entries.map(presentEntry),
      status: label,
      ...(taskRunId && { task_run_id: taskRunId }),
      busy,
      usage,
      plan: plan.slice(),
      plan_items: planItems.map((item) => ({ ...item })),
      pending_interaction: pendingInteraction ? { ...pendingInteraction, options: (pendingInteraction.options || []).map((o) => ({ ...o })) } : null,
      changed_files: [...changedFiles.values()],
      revision,
      started_at: startedAt,
      ...(Number.isFinite(lastTurnDurationMs) ? { last_turn_duration_ms: lastTurnDurationMs } : {}),
      ...(lastTurnOutcome ? { last_turn_outcome: lastTurnOutcome } : {}),
      ...(lastTurnEndedAt ? { last_turn_ended_at: lastTurnEndedAt } : {}),
    };
  }

  return { apply, accept, snapshot, getEntry, toggleExpanded };
}

// Keep source deltas in the surface; send the rendered entry as a replacement
// so delimiters split across chunks and multi-line tables can be re-evaluated.
function projectSurfaceEvent(surface, name, payload = {}) {
  const delta = name === "stream.delta" || name === "thinking.delta";
  const id = payload.id || (name === "thinking.delta" ? "thinking" : "stream");
  const exists = delta && Boolean(surface.getEntry(id));
  surface.apply(name, payload);
  if (delta) {
    const snapEntries = surface.snapshot().entries;
    const isLast = snapEntries.length > 0 && snapEntries[snapEntries.length - 1].id === id;
    if (!exists && !isLast) {
      return { name: "transcript.reset", payload: { entries: snapEntries } };
    }
    const row = surface.getEntry(id);
    return { name: exists ? "transcript.patch" : "transcript.append", payload: row };
  }
  if (name === "transcript.reset") return { name, payload: { ...payload, entries: surface.snapshot().entries } };
  return { name, payload };
}

module.exports = { createAgentSurface, projectSurfaceEvent };
