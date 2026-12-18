"use strict";

const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { getUfooPaths } = require("../../coordination/state/paths");
const {
  parseIntervalMs,
  formatIntervalMs,
} = require("../../app/chat/cronScheduler");

const MAX_TIMER_DELAY_MS = 2147483647;
const CRON_ALIASES = Object.freeze({
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
});

function splitTargets(value = "") {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeCronTargets(op = {}) {
  const fromArray = Array.isArray(op.targets)
    ? op.targets.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  if (fromArray.length > 0) return Array.from(new Set(fromArray));

  const merged = [
    op.target,
    op.agent,
    op.to,
  ]
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .join(",");

  return Array.from(new Set(splitTargets(merged)));
}

function resolveCronOperation(op = {}) {
  const raw = String(op.operation || op.op || op.command || "").trim().toLowerCase();
  if (raw) return raw;
  if (op.list === true) return "list";
  if (op.stop === true) return "stop";
  if (op.pause === true) return "pause";
  if (op.resume === true) return "resume";
  if (op.id || op.task_id || op.taskId) return "stop";
  return "start";
}

function resolveCronKind(op = {}) {
  const raw = String(op.kind || op.schedule_kind || op.scheduleKind || "").trim().toLowerCase();
  if (raw === "heartbeat") return "heartbeat";
  if (raw === "schedule") return "schedule";
  if (String(op.mission_id || op.missionId || "").trim()) return "heartbeat";
  return "schedule";
}

function resolveCronExpression(op = {}) {
  const raw = String(op.cron || op.cron_expr || op.cronExpr || op.expression || "").trim();
  if (!raw) return "";
  return CRON_ALIASES[raw.toLowerCase()] || raw;
}

function parseCronField(fieldRaw, min, max, { wrapSeven = false } = {}) {
  const text = String(fieldRaw || "").trim();
  if (!text) return null;
  const values = new Set();
  const segments = text.split(",");
  for (const segRaw of segments) {
    const seg = segRaw.trim();
    if (!seg) return null;
    const stepParts = seg.split("/");
    if (stepParts.length > 2) return null;
    const rangePart = stepParts[0];
    const step = stepParts.length === 2 ? Number.parseInt(stepParts[1], 10) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;

    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const bounds = rangePart.split("-");
        if (bounds.length !== 2) return null;
        start = Number.parseInt(bounds[0], 10);
        end = Number.parseInt(bounds[1], 10);
        if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
        if (wrapSeven && end === 7) end = 7;
        if (start < min || end > (wrapSeven ? 7 : max) || start > end) return null;
      } else {
        const single = Number.parseInt(rangePart, 10);
        if (!Number.isInteger(single)) return null;
        if (single < min || single > (wrapSeven ? 7 : max)) return null;
        start = single;
        end = stepParts.length === 2 ? (wrapSeven ? 7 : max) : single;
      }
    }
    for (let v = start; v <= end; v += step) {
      values.add(wrapSeven && v === 7 ? 0 : v);
    }
  }
  return values.size > 0 ? values : null;
}

function parseCronExpression(exprRaw = "") {
  const expr = CRON_ALIASES[String(exprRaw || "").trim().toLowerCase()] || String(exprRaw || "").trim();
  if (!expr) return null;
  const parts = expr.split(/\s+/);
  if (parts.length !== 5) return null;
  const minute = parseCronField(parts[0], 0, 59);
  const hour = parseCronField(parts[1], 0, 23);
  const dayOfMonth = parseCronField(parts[2], 1, 31);
  const month = parseCronField(parts[3], 1, 12);
  const dayOfWeek = parseCronField(parts[4], 0, 6, { wrapSeven: true });
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) return null;
  return {
    expression: expr,
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
    domWildcard: parts[2] === "*",
    dowWildcard: parts[4] === "*",
  };
}

function computeNextCronTimeMs(exprOrParsed, afterMs) {
  const parsed = typeof exprOrParsed === "string" ? parseCronExpression(exprOrParsed) : exprOrParsed;
  if (!parsed) return 0;
  const startMinuteMs = (Math.floor(Number(afterMs) / 60000) + 1) * 60000;
  const maxMinutes = 366 * 24 * 60;
  for (let i = 0; i < maxMinutes; i += 1) {
    const candidateMs = startMinuteMs + i * 60000;
    const d = new Date(candidateMs);
    if (!parsed.month.has(d.getMonth() + 1)) continue;
    const domMatch = parsed.dayOfMonth.has(d.getDate());
    const dowMatch = parsed.dayOfWeek.has(d.getDay());
    const dayMatch = (!parsed.domWildcard && !parsed.dowWildcard)
      ? (domMatch || dowMatch)
      : (domMatch && dowMatch);
    if (!dayMatch) continue;
    if (!parsed.hour.has(d.getHours())) continue;
    if (!parsed.minute.has(d.getMinutes())) continue;
    return candidateMs;
  }
  return 0;
}

function resolveCronIntervalMs(op = {}) {
  const numeric = Number(op.interval_ms ?? op.intervalMs);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.floor(numeric);
  }

  const everyRaw = String(op.every || op.interval || op.ms || "").trim();
  if (!everyRaw) return 0;
  return parseIntervalMs(everyRaw);
}

function parseCronAtMs(value = "") {
  const text = String(value || "").trim();
  if (!text) return 0;

  if (/^\d+$/.test(text)) {
    const parsed = Number.parseInt(text, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return text.length <= 10 ? parsed * 1000 : parsed;
  }

  const normalized = text.replace(/\//g, "-");
  const direct = normalized.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/);
  if (direct) {
    const seconds = direct[3] || "00";
    const parsed = Date.parse(`${direct[1]}T${direct[2]}:${seconds}`);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatCronAtMs(value = 0) {
  const ts = Number(value) || 0;
  if (ts <= 0) return "";
  const d = new Date(ts);
  const pad = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function resolveCronOnceAtMs(op = {}) {
  const numeric = Number(
    op.once_at_ms
      ?? op.onceAtMs
      ?? op.at_ms
      ?? op.atMs
      ?? op.run_at_ms
      ?? op.runAtMs
  );
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.floor(numeric);
  }

  const combined = (op.date && op.time)
    ? `${String(op.date).trim()} ${String(op.time).trim()}`
    : "";

  const raw = String(
    op.at
      || op.once
      || op.run_at
      || op.runAt
      || op.datetime
      || op.date_time
      || combined
      || ""
  ).trim();

  if (!raw) return 0;
  return parseCronAtMs(raw);
}

function resolveCronExpiresAtMs(op = {}, nowMs = Date.now()) {
  const direct = Number(op.expires_at_ms ?? op.expiresAtMs);
  if (Number.isFinite(direct) && direct > 0) return Math.floor(direct);
  const expiresAt = String(op.expires_at || op.expiresAt || "").trim();
  if (expiresAt) return parseCronAtMs(expiresAt);
  const expiresIn = String(op.expires_in || op.expiresIn || "").trim();
  if (expiresIn) {
    const delta = parseIntervalMs(expiresIn);
    if (delta > 0) return nowMs + delta;
  }
  return 0;
}

function resolveCronMaxRuns(op = {}) {
  const raw = op.max_runs ?? op.maxRuns;
  if (raw === undefined || raw === null || raw === "") return 0;
  const num = Number.parseInt(raw, 10);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function resolveCronStopWhen(op = {}, kind = "schedule", missionId = "") {
  const raw = String(op.stop_when || op.stopWhen || "").trim().toLowerCase();
  if (["mission_done", "mission_blocked", "none"].includes(raw)) return raw;
  if (missionId) return "mission_done";
  return kind === "heartbeat" ? "none" : "none";
}

function resolveCronPrompt(op = {}) {
  return String(op.prompt || op.message || op.msg || "").trim();
}

function resolveCronTaskId(op = {}) {
  return String(op.id || op.task_id || op.taskId || "").trim();
}

function sanitizeSummaryText(value = "") {
  return String(value || "")
    .replace(/[{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateCronText(value = "", maxLength = 24) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(1, maxLength - 3))}...`;
}

function normalizeCronTitle(value = "", prompt = "") {
  const explicitTitle = truncateCronText(
    sanitizeSummaryText(value || "").replace(/:/g, "-"),
    24
  );
  if (explicitTitle) return explicitTitle;
  const fallbackTitle = truncateCronText(
    sanitizeSummaryText(prompt || "").replace(/:/g, "-"),
    24
  );
  return fallbackTitle || "(empty)";
}

function buildCronLabel(task = {}) {
  const targets = Array.isArray(task.targets) && task.targets.length > 0
    ? task.targets.join("+")
    : "unknown";
  const title = normalizeCronTitle(task.title || "", task.prompt || "");
  const schedule = task.cronExpr
    ? task.cronExpr
    : (Number(task.onceAtMs) > 0
      ? formatCronAtMs(task.onceAtMs)
      : formatIntervalMs(task.intervalMs || 0));
  return `${targets}:${title}:${schedule || "0s"}`;
}

function summarizeCronTask(task = {}) {
  const id = String(task.id || "");
  const label = buildCronLabel(task);
  const pausedTag = task.paused ? " [paused]" : "";
  const kindTag = task.kind === "heartbeat" ? " [heartbeat]" : "";
  return `${id ? `${id} ${label}` : label}${kindTag}${pausedTag}`;
}

function formatCronTask(task = {}) {
  const onceAtMs = Number(task.onceAtMs) || 0;
  const cronExpr = String(task.cronExpr || "").trim();
  const mode = cronExpr ? "cron" : (onceAtMs > 0 ? "once" : "interval");
  return {
    id: String(task.id || ""),
    kind: task.kind === "heartbeat" ? "heartbeat" : "schedule",
    mode,
    cronExpr,
    intervalMs: Number(task.intervalMs) || 0,
    interval: Number(task.intervalMs) > 0 ? formatIntervalMs(task.intervalMs) : "",
    onceAtMs,
    onceAt: onceAtMs > 0 ? formatCronAtMs(onceAtMs) : "",
    targets: Array.isArray(task.targets) ? task.targets.slice() : [],
    prompt: String(task.prompt || ""),
    title: normalizeCronTitle(task.title || "", task.prompt || ""),
    label: buildCronLabel(task),
    missionId: String(task.missionId || ""),
    sessionId: String(task.sessionId || ""),
    maxRuns: Number(task.maxRuns) || 0,
    expiresAtMs: Number(task.expiresAtMs) || 0,
    expiresAt: Number(task.expiresAtMs) > 0 ? formatCronAtMs(task.expiresAtMs) : "",
    stopWhen: String(task.stopWhen || "none"),
    coalesceIfBusy: Boolean(task.coalesceIfBusy),
    paused: Boolean(task.paused),
    createdAt: Number(task.createdAt) || 0,
    lastRunAt: Number(task.lastRunAt) || 0,
    nextRunAt: Number(task.nextRunAt) || 0,
    tickCount: Number(task.tickCount) || 0,
    skippedBusyCount: Number(task.skippedBusyCount) || 0,
    summary: summarizeCronTask(task),
  };
}

function resolveCronTitle(op = {}) {
  return String(op.title || op.name || op.label || "").trim();
}

function createDaemonCronController(options = {}) {
  const {
    projectRoot = "",
    dispatch = async () => {},
    isTargetBusy = null,
    evaluateStopCondition = null,
    log = () => {},
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    nowFn = () => Date.now(),
    fsModule = fs,
    pathModule = path,
    getUfooPathsImpl = getUfooPaths,
    storageFile = "",
  } = options;

  let seq = 0;
  let globalPaused = false;
  const tasks = [];

  const persistedFile = storageFile
    || (projectRoot ? (getUfooPathsImpl(projectRoot).cronFile || pathModule.join(getUfooPathsImpl(projectRoot).ufooDir, "cron.json")) : "");

  function nextTaskId() {
    seq += 1;
    return `c${seq}`;
  }

  function persistState() {
    if (!persistedFile) return;
    const state = {
      version: 2,
      seq,
      globalPaused,
      tasks: tasks.map((task) => ({
        id: task.id,
        kind: task.kind,
        cronExpr: task.cronExpr || "",
        intervalMs: task.intervalMs,
        onceAtMs: task.onceAtMs,
        targets: task.targets.slice(),
        prompt: task.prompt,
        title: task.title,
        missionId: task.missionId || "",
        sessionId: task.sessionId || "",
        maxRuns: task.maxRuns || 0,
        expiresAtMs: task.expiresAtMs || 0,
        stopWhen: task.stopWhen || "none",
        coalesceIfBusy: Boolean(task.coalesceIfBusy),
        paused: Boolean(task.paused),
        createdAt: task.createdAt,
        lastRunAt: task.lastRunAt,
        nextRunAt: task.nextRunAt || 0,
        tickCount: task.tickCount,
        skippedBusyCount: task.skippedBusyCount || 0,
        scheduleId: task.scheduleId,
      })),
    };

    const tmpFile = `${persistedFile}.${randomUUID()}.tmp`;
    try {
      fsModule.mkdirSync(pathModule.dirname(persistedFile), { recursive: true });
      fsModule.writeFileSync(tmpFile, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
      fsModule.renameSync(tmpFile, persistedFile);
    } catch (err) {
      const detail = err && err.message ? err.message : String(err || "persist failed");
      log(`cron persist failed: ${detail}`);
      throw err;
    } finally {
      try { fsModule.unlinkSync(tmpFile); } catch {}
    }
  }

  function clearTaskTimer(task) {
    if (!task) return;
    if (task.timer) {
      if (task.timerKind === "interval") {
        clearIntervalFn(task.timer);
      } else {
        clearTimeoutFn(task.timer);
      }
      task.timer = null;
      task.timerKind = "";
    }
    if (task.catchupTimer) {
      clearTimeoutFn(task.catchupTimer);
      task.catchupTimer = null;
    }
  }

  function detachTimer(timer) {
    if (timer && typeof timer.unref === "function") {
      timer.unref();
    }
    return timer;
  }

  function removeTaskSilently(task) {
    const idx = tasks.indexOf(task);
    if (idx < 0) return false;
    tasks.splice(idx, 1);
    try {
      persistState();
    } catch (error) {
      tasks.splice(idx, 0, task);
      throw error;
    }
    clearTaskTimer(task);
    return true;
  }

  function shouldAutoStopTask(task, now) {
    if (task.expiresAtMs > 0 && now >= task.expiresAtMs) {
      return { stop: true, reason: "expired" };
    }
    if (task.maxRuns > 0 && task.tickCount >= task.maxRuns) {
      return { stop: true, reason: "max_runs_reached" };
    }
    if (typeof evaluateStopCondition === "function" && (task.missionId || (task.stopWhen && task.stopWhen !== "none"))) {
      try {
        const res = evaluateStopCondition(task);
        if (res === true || (res && res.stop === true)) {
          return { stop: true, reason: (res && res.reason) || task.stopWhen };
        }
        if (res && res.skip === true) {
          return { stop: false, skip: true, reason: res.reason || "condition_skip" };
        }
      } catch (err) {
        log(`cron stop condition error task=${task.id}: ${err?.message || err}`);
        if (task.missionId) return { stop: false, skip: true, reason: "mission_unavailable" };
      }
    }
    return { stop: false, skip: false };
  }

  function runTask(task) {
    if (!tasks.includes(task)) return;
    if (globalPaused || task.paused) return;

    const now = nowFn();
    const check = shouldAutoStopTask(task, now);
    if (check.stop) {
      log(`cron auto-stopped task=${task.id} reason=${check.reason}`);
      try { removeTaskSilently(task); } catch (err) { log(`cron auto-stop persist failed: ${err?.message || err}`); }
      return;
    }
    if (check.skip) return;

    // Coalesce if target is currently busy (primarily for heartbeats)
    if (task.coalesceIfBusy && typeof isTargetBusy === "function") {
      const allBusy = task.targets.every((target) => {
        try { return Boolean(isTargetBusy(target, task)); } catch { return false; }
      });
      if (allBusy) {
        task.skippedBusyCount = (Number(task.skippedBusyCount) || 0) + 1;
        return;
      }
    }

    const previous = { lastRunAt: task.lastRunAt, tickCount: task.tickCount };
    task.lastRunAt = now;
    task.tickCount += 1;
    // Reserve the occurrence before effects. A restart never sends this tick twice.
    try { persistState(); } catch (error) { Object.assign(task, previous); throw error; }

    const includeExtendedMeta = task.kind === "heartbeat" || Boolean(task.missionId) || Boolean(task.sessionId);

    for (const target of task.targets) {
      if (task.coalesceIfBusy && typeof isTargetBusy === "function") {
        try {
          if (isTargetBusy(target, task)) continue;
        } catch {}
      }
      const payload = includeExtendedMeta
        ? {
          taskId: task.id,
          occurrenceId: `${task.scheduleId}:${task.tickCount}`,
          target,
          message: task.prompt,
          kind: task.kind,
          missionId: task.missionId || "",
          sessionId: task.sessionId || "",
          tickCount: task.tickCount,
          maxRuns: task.maxRuns || 0,
        }
        : {
          taskId: task.id,
          occurrenceId: `${task.scheduleId}:${task.tickCount}`,
          target,
          message: task.prompt,
        };
      try {
        Promise.resolve(dispatch(payload)).catch((err) => {
          const detail = err && err.message ? err.message : String(err || "dispatch failed");
          log(`cron dispatch failed task=${task.id} target=${target}: ${detail}`);
        });
      } catch (err) {
        const detail = err && err.message ? err.message : String(err || "dispatch failed");
        log(`cron dispatch failed task=${task.id} target=${target}: ${detail}`);
      }
    }

    // Auto-clean immediately once maxRuns is reached
    if (task.maxRuns > 0 && task.tickCount >= task.maxRuns) {
      try { removeTaskSilently(task); } catch (err) { log(`cron maxRuns cleanup failed: ${err?.message || err}`); }
    }
  }

  function stopTask(taskId = "") {
    const id = String(taskId || "").trim();
    if (!id) return false;
    const idx = tasks.findIndex((task) => task.id === id);
    if (idx < 0) return false;
    return removeTaskSilently(tasks[idx]);
  }

  function armCronExprTimer(task) {
    if (!tasks.includes(task) || globalPaused || task.paused) return;
    const nextMs = computeNextCronTimeMs(task.cronExpr, nowFn());
    if (!nextMs) return;
    task.nextRunAt = nextMs;
    const rawDelay = Math.max(1000, nextMs - nowFn());
    const boundedDelay = Math.min(rawDelay, MAX_TIMER_DELAY_MS);
    task.timerKind = "timeout";
    task.timer = detachTimer(setTimeoutFn(() => {
      task.timer = null;
      task.timerKind = "";
      if (!tasks.includes(task) || globalPaused || task.paused) return;
      if (nowFn() + 500 < nextMs) {
        armCronExprTimer(task);
        return;
      }
      try { runTask(task); } catch (error) { log(`cron occurrence not dispatched: ${error.message}`); }
      if (tasks.includes(task) && !globalPaused && !task.paused) {
        armCronExprTimer(task);
      }
    }, boundedDelay));
  }

  function attachTaskTimer(task) {
    clearTaskTimer(task);
    if (globalPaused || task.paused) return;

    if (task.cronExpr) {
      armCronExprTimer(task);
      return;
    }

    if (task.onceAtMs > 0) {
      task.nextRunAt = task.onceAtMs;
      const delay = Math.min(Math.max(0, task.onceAtMs - nowFn()), MAX_TIMER_DELAY_MS);
      task.timerKind = "timeout";
      task.timer = detachTimer(setTimeoutFn(() => {
        try { runTask(task); stopTask(task.id); } catch (error) { log(`cron occurrence not dispatched: ${error.message}`); }
      }, delay));
      return;
    }

    task.nextRunAt = nowFn() + task.intervalMs;
    task.timerKind = "interval";
    task.timer = detachTimer(setIntervalFn(() => {
      task.nextRunAt = nowFn() + task.intervalMs;
      try { runTask(task); } catch (error) { log(`cron occurrence not dispatched: ${error.message}`); }
    }, task.intervalMs));
  }

  function addTask({
    kind = "schedule",
    cronExpr = "",
    intervalMs = 0,
    onceAtMs = 0,
    targets = [],
    prompt = "",
    title = "",
    missionId = "",
    sessionId = "",
    maxRuns = 0,
    expiresAtMs = 0,
    stopWhen = "none",
    coalesceIfBusy = false,
    immediate = null,
  } = {}) {
    const safeInterval = Number.parseInt(intervalMs, 10);
    const safeOnceAt = Number.parseInt(onceAtMs, 10);
    const safeCron = String(cronExpr || "").trim();
    const safeTargets = Array.isArray(targets)
      ? targets.map((item) => String(item || "").trim()).filter(Boolean)
      : [];
    const safePrompt = String(prompt || "").trim();
    const safeTitle = normalizeCronTitle(title, safePrompt);
    const safeKind = kind === "heartbeat" ? "heartbeat" : "schedule";

    if (!safePrompt || safeTargets.length === 0) return null;

    const useCron = Boolean(safeCron);
    const useOnce = !useCron && Number.isFinite(safeOnceAt) && safeOnceAt > 0;
    if (useCron) {
      if (!parseCronExpression(safeCron)) return null;
    } else if (!useOnce) {
      if (!Number.isFinite(safeInterval) || safeInterval < 1000) return null;
    }

    const task = {
      id: nextTaskId(),
      kind: safeKind,
      cronExpr: useCron ? safeCron : "",
      intervalMs: (useOnce || useCron) ? 0 : safeInterval,
      onceAtMs: useOnce ? safeOnceAt : 0,
      targets: Array.from(new Set(safeTargets)),
      prompt: safePrompt,
      title: safeTitle,
      missionId: String(missionId || "").trim(),
      sessionId: String(sessionId || "").trim(),
      maxRuns: Number.isInteger(maxRuns) && maxRuns > 0 ? maxRuns : 0,
      expiresAtMs: Number.isFinite(expiresAtMs) && expiresAtMs > 0 ? Math.floor(expiresAtMs) : 0,
      stopWhen: String(stopWhen || "none"),
      coalesceIfBusy: Boolean(coalesceIfBusy),
      paused: false,
      createdAt: nowFn(),
      lastRunAt: 0,
      nextRunAt: 0,
      tickCount: 0,
      skippedBusyCount: 0,
      scheduleId: randomUUID(),
      timer: null,
      timerKind: "",
      catchupTimer: null,
    };

    tasks.push(task);
    try { persistState(); } catch (error) { tasks.pop(); throw error; }
    attachTaskTimer(task);
    // Preserve immediate first fire for legacy interval schedules; heartbeats & cron expressions wait for first tick unless immediate=true
    const shouldFireImmediately = immediate !== null
      ? Boolean(immediate)
      : (!useOnce && !useCron && safeKind !== "heartbeat");
    if (shouldFireImmediately && !globalPaused) runTask(task);

    return formatCronTask(task);
  }

  function listTasks() {
    return tasks.map((task) => formatCronTask(task));
  }

  function pauseTask(taskId = "") {
    const id = String(taskId || "").trim();
    const task = tasks.find((item) => item.id === id);
    if (!task) return null;
    const prev = task.paused;
    task.paused = true;
    try { persistState(); } catch (error) { task.paused = prev; throw error; }
    clearTaskTimer(task);
    return formatCronTask(task);
  }

  function resumeTask(taskId = "") {
    const id = String(taskId || "").trim();
    const task = tasks.find((item) => item.id === id);
    if (!task) return null;
    const prev = task.paused;
    task.paused = false;
    try { persistState(); } catch (error) { task.paused = prev; throw error; }
    attachTaskTimer(task);
    return formatCronTask(task);
  }

  function setGlobalPaused(nextPaused) {
    const prev = globalPaused;
    globalPaused = Boolean(nextPaused);
    try { persistState(); } catch (error) { globalPaused = prev; throw error; }
    if (globalPaused) {
      tasks.forEach(clearTaskTimer);
    } else {
      tasks.forEach(attachTaskTimer);
    }
    return { globalPaused, count: tasks.length };
  }

  function stopByMission(missionId = "") {
    const targetMission = String(missionId || "").trim();
    if (!targetMission) return 0;
    const matched = tasks.filter((task) => task.missionId === targetMission);
    let stopped = 0;
    for (const task of matched) {
      try {
        if (removeTaskSilently(task)) stopped += 1;
      } catch (err) {
        log(`cron stopByMission failed (${targetMission}/${task.id}): ${err?.message || err}`);
      }
    }
    return stopped;
  }

  function hasActiveTasks() {
    if (globalPaused) return false;
    return tasks.some((task) => !task.paused);
  }

  function stopAll() {
    if (tasks.length === 0) return 0;
    const count = tasks.length;
    const removed = tasks.splice(0);
    try { persistState(); } catch (error) { tasks.push(...removed); throw error; }
    removed.forEach(clearTaskTimer);
    return count;
  }

  function recoverPersistedTasks() {
    if (!persistedFile) return;
    if (!fsModule.existsSync(persistedFile)) return;

    let payload = null;
    try {
      payload = JSON.parse(fsModule.readFileSync(persistedFile, "utf8"));
    } catch (err) {
      const detail = err && err.message ? err.message : String(err || "read failed");
      log(`cron load failed: ${detail}`);
      return;
    }

    const persistedSeq = Number(payload && payload.seq);
    if (Number.isFinite(persistedSeq) && persistedSeq > 0) {
      seq = Math.floor(persistedSeq);
    }
    globalPaused = Boolean(payload && payload.globalPaused);

    const rawTasks = Array.isArray(payload && payload.tasks) ? payload.tasks : [];
    if (rawTasks.length === 0) {
      persistState();
      return;
    }

    const now = nowFn();
    let changed = false;

    for (const item of rawTasks) {
      const rawId = String(item && item.id ? item.id : "").trim();
      const parsedId = rawId.match(/^c(\d+)$/i);
      if (parsedId) {
        const numericId = Number.parseInt(parsedId[1], 10);
        if (Number.isFinite(numericId) && numericId > seq) {
          seq = numericId;
        }
      }

      const cronExpr = String(item && item.cronExpr ? item.cronExpr : "").trim();
      const intervalMs = Number(item && item.intervalMs);
      const onceAtMs = Number(item && item.onceAtMs);
      const maxRuns = Number(item && item.maxRuns) || 0;
      const expiresAtMs = Number(item && item.expiresAtMs) || 0;
      const tickCount = Number(item && item.tickCount) || 0;
      const targets = Array.isArray(item && item.targets)
        ? item.targets.map((v) => String(v || "").trim()).filter(Boolean)
        : [];
      const prompt = String(item && item.prompt ? item.prompt : "").trim();
      const title = normalizeCronTitle(item && item.title ? item.title : "", prompt);

      if (!prompt || targets.length === 0) {
        changed = true;
        continue;
      }
      if (expiresAtMs > 0 && now >= expiresAtMs) {
        changed = true;
        continue;
      }
      if (maxRuns > 0 && tickCount >= maxRuns) {
        changed = true;
        continue;
      }

      if (cronExpr) {
        if (!parseCronExpression(cronExpr)) {
          changed = true;
          continue;
        }
      } else if (Number.isFinite(onceAtMs) && onceAtMs > 0) {
        if (tickCount > 0) {
          changed = true;
          continue;
        }
      } else if (!Number.isFinite(intervalMs) || intervalMs < 1000) {
        changed = true;
        continue;
      }

      const task = {
        id: rawId || nextTaskId(),
        kind: item.kind === "heartbeat" ? "heartbeat" : "schedule",
        cronExpr,
        intervalMs: Number.isFinite(intervalMs) ? Math.floor(intervalMs) : 0,
        onceAtMs: Number.isFinite(onceAtMs) ? Math.floor(onceAtMs) : 0,
        targets: Array.from(new Set(targets)),
        prompt,
        title,
        missionId: String(item.missionId || "").trim(),
        sessionId: String(item.sessionId || "").trim(),
        maxRuns,
        expiresAtMs,
        stopWhen: String(item.stopWhen || "none"),
        coalesceIfBusy: Boolean(item.coalesceIfBusy),
        paused: Boolean(item.paused),
        createdAt: Number(item && item.createdAt) || now,
        lastRunAt: Number(item && item.lastRunAt) || 0,
        nextRunAt: Number(item && item.nextRunAt) || 0,
        tickCount,
        skippedBusyCount: Number(item && item.skippedBusyCount) || 0,
        scheduleId: item.scheduleId || `legacy-${rawId}-${Number(item.createdAt) || now}`,
        timer: null,
        timerKind: "",
        catchupTimer: null,
      };

      tasks.push(task);
      attachTaskTimer(task);

      // Coalesce missed recurring ticks after sleep/restart into at most ONE catch-up tick
      if (!globalPaused && !task.paused && !onceAtMs) {
        const missedInterval = task.intervalMs > 0 && task.lastRunAt > 0 && (now - task.lastRunAt) >= task.intervalMs;
        const missedCron = Boolean(task.cronExpr) && task.nextRunAt > 0 && now >= task.nextRunAt;
        if (missedInterval || missedCron) {
          task.catchupTimer = detachTimer(setTimeoutFn(() => {
            task.catchupTimer = null;
            try { runTask(task); } catch (error) { log(`cron catchup failed: ${error.message}`); }
          }, 0));
        }
      }
    }

    if (changed) {
      persistState();
    }
  }

  recoverPersistedTasks();

  function handleCronOp(op = {}) {
    const operation = resolveCronOperation(op);

    if (operation === "list" || operation === "ls") {
      const listed = listTasks();
      return {
        action: "cron",
        operation: "list",
        ok: true,
        globalPaused,
        count: listed.length,
        activeCount: listed.filter((item) => !item.paused && !globalPaused).length,
        tasks: listed,
      };
    }

    if (operation === "pause_all" || operation === "pause-all") {
      const res = setGlobalPaused(true);
      return { action: "cron", operation: "pause_all", ok: true, ...res };
    }

    if (operation === "resume_all" || operation === "resume-all") {
      const res = setGlobalPaused(false);
      return { action: "cron", operation: "resume_all", ok: true, ...res };
    }

    if (operation === "pause") {
      const id = resolveCronTaskId(op);
      if (!id || id === "all") {
        const res = setGlobalPaused(true);
        return { action: "cron", operation: "pause", ok: true, id: "all", ...res };
      }
      const paused = pauseTask(id);
      if (!paused) {
        return { action: "cron", operation: "pause", ok: false, id, error: `cron task not found: ${id}` };
      }
      return { action: "cron", operation: "pause", ok: true, id, task: paused };
    }

    if (operation === "resume") {
      const id = resolveCronTaskId(op);
      if (!id || id === "all") {
        const res = setGlobalPaused(false);
        return { action: "cron", operation: "resume", ok: true, id: "all", ...res };
      }
      const resumed = resumeTask(id);
      if (!resumed) {
        return { action: "cron", operation: "resume", ok: false, id, error: `cron task not found: ${id}` };
      }
      return { action: "cron", operation: "resume", ok: true, id, task: resumed };
    }

    if (operation === "stop" || operation === "rm" || operation === "remove") {
      const id = resolveCronTaskId(op);
      if (!id) {
        return {
          action: "cron",
          operation: "stop",
          ok: false,
          error: "cron stop requires id or all",
        };
      }

      if (id === "all") {
        const stopped = stopAll();
        return {
          action: "cron",
          operation: "stop",
          ok: true,
          id: "all",
          stopped,
        };
      }

      const ok = stopTask(id);
      if (!ok) {
        return {
          action: "cron",
          operation: "stop",
          ok: false,
          id,
          error: `cron task not found: ${id}`,
        };
      }

      return {
        action: "cron",
        operation: "stop",
        ok: true,
        id,
        stopped: 1,
      };
    }

    if (operation !== "start" && operation !== "add" && operation !== "create") {
      return {
        action: "cron",
        operation,
        ok: false,
        error: `unsupported cron operation: ${operation}`,
      };
    }

    const kind = resolveCronKind(op);
    const cronExpr = resolveCronExpression(op);
    const intervalMs = resolveCronIntervalMs(op);
    const onceAtMs = resolveCronOnceAtMs(op);
    const missionId = String(op.mission_id || op.missionId || "").trim();
    const sessionId = String(op.session_id || op.sessionId || "").trim();

    const modeCount = (cronExpr ? 1 : 0) + (intervalMs > 0 ? 1 : 0) + (onceAtMs > 0 ? 1 : 0);
    if (modeCount > 1) {
      return {
        action: "cron",
        operation: "start",
        ok: false,
        error: "cron start accepts only one of every, cron, or at/once",
      };
    }

    if (cronExpr && !parseCronExpression(cronExpr)) {
      return {
        action: "cron",
        operation: "start",
        ok: false,
        error: `invalid 5-field cron expression: ${cronExpr}`,
      };
    }

    if (onceAtMs > 0 && onceAtMs <= nowFn()) {
      return {
        action: "cron",
        operation: "start",
        ok: false,
        error: "one-time cron time must be in the future",
      };
    }

    if (modeCount === 0) {
      return {
        action: "cron",
        operation: "start",
        ok: false,
        error: "cron start requires every, cron, or at/once",
      };
    }

    if (intervalMs > 0 && intervalMs < 1000) {
      return {
        action: "cron",
        operation: "start",
        ok: false,
        error: "invalid cron interval (min 1s)",
      };
    }

    let targets = normalizeCronTargets(op);
    if (targets.length === 0 && kind === "heartbeat") {
      targets = ["ufoo-agent"];
    }
    if (targets.length === 0) {
      return {
        action: "cron",
        operation: "start",
        ok: false,
        error: "cron start requires at least one target",
      };
    }

    let prompt = resolveCronPrompt(op);
    if (!prompt && kind === "heartbeat" && missionId) {
      prompt = `Check mission ${missionId} progress, verify completed work, and advance ready steps.`;
    }
    if (!prompt) {
      return {
        action: "cron",
        operation: "start",
        ok: false,
        error: "cron start requires prompt",
      };
    }

    const maxRuns = resolveCronMaxRuns(op);
    const expiresAtMs = resolveCronExpiresAtMs(op, nowFn());
    if (expiresAtMs > 0 && expiresAtMs <= nowFn()) {
      return {
        action: "cron",
        operation: "start",
        ok: false,
        error: "expires_at must be in the future",
      };
    }
    const stopWhen = resolveCronStopWhen(op, kind, missionId);
    const coalesceIfBusy = op.coalesce_if_busy !== undefined
      ? Boolean(op.coalesce_if_busy)
      : (op.coalesceIfBusy !== undefined ? Boolean(op.coalesceIfBusy) : kind === "heartbeat");
    const immediate = op.immediate !== undefined ? Boolean(op.immediate) : null;

    const task = addTask({
      kind,
      cronExpr,
      intervalMs,
      onceAtMs,
      targets,
      prompt,
      title: resolveCronTitle(op),
      missionId,
      sessionId,
      maxRuns,
      expiresAtMs,
      stopWhen,
      coalesceIfBusy,
      immediate,
    });

    if (!task) {
      return {
        action: "cron",
        operation: "start",
        ok: false,
        error: "failed to create cron task",
      };
    }

    return {
      action: "cron",
      operation: "start",
      ok: true,
      task,
    };
  }

  return {
    handleCronOp,
    listTasks,
    stopAll,
    stopByMission,
    pauseTask,
    resumeTask,
    setGlobalPaused,
    isGlobalPaused: () => globalPaused,
    hasActiveTasks,
  };
}

module.exports = {
  createDaemonCronController,
  normalizeCronTargets,
  resolveCronOperation,
  resolveCronKind,
  resolveCronExpression,
  parseCronExpression,
  computeNextCronTimeMs,
  resolveCronIntervalMs,
  resolveCronOnceAtMs,
  resolveCronTitle,
  resolveCronPrompt,
  resolveCronTaskId,
  parseCronAtMs,
  buildCronLabel,
  formatCronTask,
};
