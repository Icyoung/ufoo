"use strict";

/**
 * Native ucode slash-command registry (shared by REPL help + TUI completions).
 */

const UCODE_COMMAND_REGISTRY = [
  { cmd: "/help", desc: "Show available commands", order: 10 },
  { cmd: "/status", desc: "Show session / usage status", order: 20 },
  { cmd: "/queue", desc: "Inspect or control the task queue", order: 22 },
  { cmd: "/model", desc: "Show or switch model (+ thinking intensity)", order: 25 },
  { cmd: "/plan", desc: "Show plan progress or set plan mode", order: 27 },
  { cmd: "/ubus", desc: "Check pending bus messages", order: 30 },
  { cmd: "/resume", desc: "Resume a saved session", order: 40 },
  { cmd: "/skills", desc: "List or show skills", order: 50 },
  { cmd: "/mcp", desc: "List or test external MCP servers", order: 55 },
  { cmd: "/bg", desc: "Run a task in the background", order: 60 },
  { cmd: "/exit", desc: "Exit ucode", order: 90 },
];

const UCODE_COMMAND_TREE = {
  "/help": { desc: "Show available commands" },
  "/status": { desc: "Show session / usage status" },
  "/queue": {
    desc: "Inspect or control the task queue",
    hasArguments: true,
    optionalArguments: true,
    children: {
      status: { desc: "Show active and queued tasks", order: 1 },
      clear: { desc: "Clear pending tasks", order: 2 },
      cancel: { desc: "Cancel the active task", order: 3 },
      stop: { desc: "Cancel active and clear pending tasks", order: 4 },
    },
  },
  "/model": {
    desc: "Show or switch model, then pick thinking intensity",
    hasArguments: true,
  },
  "/plan": {
    desc: "Show plan progress or set plan mode",
    hasArguments: true,
    optionalArguments: true,
    children: {
      on: { desc: "Enable plan mode", order: 1 },
      off: { desc: "Disable plan mode", order: 2 },
      show: { desc: "Show plan band and status", order: 3 },
      hide: { desc: "Hide plan band", order: 4 },
      focus: { desc: "Expand plan band with task detail", order: 5 },
      debug: { desc: "Show raw graph debug band", order: 6 },
      clear: { desc: "Clear plan graph (stay in mode)", order: 7 },
    },
  },
  "/ubus": { desc: "Check pending bus messages" },
  "/resume": { desc: "Resume a saved session", hasArguments: true },
  "/skills": {
    desc: "List or show skills",
    children: {
      list: { desc: "List available skills", order: 1 },
      show: { desc: "Show a skill by name", order: 2, hasArguments: true },
      refresh: { desc: "Rescan project skills" },
      market: { desc: "Browse or search skills.sh: /skills market [query]", hasArguments: true, optionalArguments: true },
    },
  },
  "/mcp": {
    desc: "List or test external MCP servers",
    children: {
      list: { desc: "List configured external MCP servers (project + global)", order: 1 },
      test: { desc: "Test connection to an external MCP server", order: 2, hasArguments: true },
    },
  },
  "/bg": { desc: "Run a task in the background", hasArguments: true },
  "/exit": { desc: "Exit ucode" },
  "/quit": { desc: "Exit ucode" },
  "/ufoo": { desc: "Legacy session marker" },
};

function listUcodeCommandsForHelp() {
  return [
    "Commands:",
    "  /help",
    "  /exit|/quit",
    "  /ubus",
    "  /status",
    "  /queue [status|clear|cancel|stop]",
    "  /model [model-id] [off|minimal|low|medium|high|xhigh|max|ultra|persistent]",
    "  /plan [on|off|show|hide|focus|debug|clear]",
    "  /skills [list]",
    "  /skills show <name>",
    "  /mcp [list]",
    "  /mcp test <name>",
    "  /bg <task>",
    "  /resume <session-id>",
    "  tool <read|write|edit|bash> <args-json>",
    "  run <read|write|edit|bash> <args-json>",
  ].join("\n");
}

module.exports = {
  UCODE_COMMAND_REGISTRY,
  UCODE_COMMAND_TREE,
  listUcodeCommandsForHelp,
};
