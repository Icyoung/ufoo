"use strict";

const DEFAULT_TASK_TIMEOUT_MS = 43200000;
// Legacy setting name: now limits consecutive failures, not lifetime errors.
const DEFAULT_MAX_TOOL_ERRORS = 5;

function parseMaxToolCalls(value) {
  if (value == null || String(value).trim().toLowerCase() === "none") return null;
  const text = String(value).trim();
  const count = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(count) || count <= 0) {
    throw new Error("max tool calls must be a positive integer or none");
  }
  return count;
}

function resolveMaxToolCalls(value, env = process.env) {
  if (value !== undefined) return parseMaxToolCalls(value);
  const configured = env.UFOO_UCODE_MAX_TOOL_CALLS;
  return configured == null || String(configured).trim() === "" ? null : parseMaxToolCalls(configured);
}

function resolveToolBudget(maxToolCalls, env = process.env) {
  const errors = Number.parseInt(String(env.UFOO_UCODE_MAX_TOOL_ERRORS || ""), 10);
  return {
    maxToolCalls: resolveMaxToolCalls(maxToolCalls, env),
    maxToolErrors: Number.isFinite(errors) && errors > 0 ? errors : DEFAULT_MAX_TOOL_ERRORS,
  };
}

function resolveTaskTimeoutMs(value, env = process.env) {
  if (Number.isFinite(value) && value > 0) return Math.max(1000, Math.floor(value));
  const configured = Number(env.UFOO_UCODE_TASK_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? Math.max(1000, Math.floor(configured)) : DEFAULT_TASK_TIMEOUT_MS;
}

// A resumed task cannot acquire a later deadline by restarting, changing
// providers, refreshing model reasoning time or raising the host timeout.
function executionDeadline({ timeoutMs, requested, saved, now = Date.now() }) {
  const limits = [requested, saved].filter(value => value != null);
  if (!limits.length) return null;
  if (limits.some(value => !Number.isSafeInteger(value) || value < 0)) {
    throw Object.assign(new Error("invalid task deadline"), { code: "invalid_task_deadline" });
  }
  return Math.min(now + timeoutMs, ...limits);
}

function deadlineSignal(deadlineMs, parent) {
  const controller = new AbortController();
  const timeout = Object.assign(new Error("agent timeout: task deadline reached"), { code: "timeout" });
  let timer;
  function schedule() {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) return controller.abort(timeout);
    timer = setTimeout(schedule, Math.min(remaining, 2147483647));
    timer.unref?.();
  }
  schedule();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  return { signal, timeout, close: () => clearTimeout(timer) };
}

module.exports = { executionDeadline, deadlineSignal, DEFAULT_TASK_TIMEOUT_MS, DEFAULT_MAX_TOOL_ERRORS, parseMaxToolCalls, resolveMaxToolCalls, resolveToolBudget, resolveTaskTimeoutMs };
