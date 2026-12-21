#!/usr/bin/env node
/* eslint-disable no-console */
const { runCli } = require("../src/app/cli/run");
const { runDaemonCli } = require("../src/runtime/daemon/run");
const { runMcpServer } = require("../src/runtime/daemon/mcpServer");
const { runChat } = require("../src/app/chat");
const { runInternalRunner } = require("../src/agents/internal/internalRunner");
const { resolveGlobalControllerProjectRoot } = require("../src/runtime/projects");
const { maybeRunFirstTimeSetup } = require("../src/app/cli/setupCommands");

const rawArgv = process.argv.slice(2);

function hasGlobalModeFlag(args = []) {
  return args.includes("-g") || args.includes("--global");
}

function printMcpHelp() {
  console.log("Usage: ufoo mcp [status|restart|configure codex|list|add|remove|enable|disable|test] [options]");
  console.log("");
  console.log("Run the ufoo MCP stdio proxy, control the global MCP listener, or manage external MCP servers for ufoo & ucode.");
  console.log("");
  console.log("External MCP Client Commands (shared by ufoo & ucode):");
  console.log("  ufoo mcp list [--global|--project] [--json]");
  console.log("  ufoo mcp add <name> [--global|--project] --url <url> [--transport http|sse] [--header K=V]");
  console.log("  ufoo mcp add <name> [--global|--project] --command <cmd> [--arg <val>...] [--env K=V]");
  console.log("  ufoo mcp enable|disable|remove <name> [--global|--project]");
  console.log("  ufoo mcp test <name> [--global|--project] [--json]");
  console.log("");
  console.log("ufoo MCP Bridge Commands (for external agents):");
  console.log("  ufoo mcp [--no-auto-start]         Run the stdio compatibility proxy");
  console.log("  ufoo mcp status [--json]           Inspect the singleton listener");
  console.log("  ufoo mcp restart [--json]          Restart only the listener");
  console.log("  ufoo mcp configure codex [--dry-run]");
  console.log("  Chat diagnostics: /mcp list, /mcp test <name>, /mcp status, /mcp tools, /mcp help");
}

function parseChatFlags(args = []) {
  let project = "";
  let initialWindowMode = "";
  let initialAgentId = "";
  for (let i = 0; i < args.length; i += 1) {
    const val = String(args[i] || "");
    if ((val === "--project" || val === "-p") && args[i + 1]) {
      project = String(args[++i]);
    } else if (val === "--window" && args[i + 1]) {
      initialWindowMode = String(args[++i]).toLowerCase();
    } else if (val === "--agent" && args[i + 1]) {
      initialAgentId = String(args[++i]);
    }
  }
  return { project, initialWindowMode, initialAgentId };
}

async function main() {
  // Let the MCP parser consume option values and the literal tail after --.
  // A child process flag must never change the config scope.
  const first = rawArgv.findIndex(arg => arg !== "-g" && arg !== "--global");
  if (rawArgv[first] === "mcp") {
    const sub = rawArgv.findIndex((arg, index) => index > first && arg !== "-g" && arg !== "--global");
    const { isExternalMcpSubcommand, runExternalMcpCli } = require("../src/app/cli/mcpExternalCommands");
    if (isExternalMcpSubcommand(rawArgv[sub])) {
      const result = await runExternalMcpCli(rawArgv.slice(sub), {
        globalFlag: hasGlobalModeFlag(rawArgv.slice(0, sub)),
      });
      if (result.help) printMcpHelp();
      return;
    }
  }
  const globalMode = hasGlobalModeFlag(rawArgv);
  const argv = rawArgv.filter((arg) => arg !== "-g" && arg !== "--global");
  const cmd = argv[0];
  const chatFlags = parseChatFlags(argv);
  const chatProjectRoot = globalMode
    ? resolveGlobalControllerProjectRoot()
    : (chatFlags.project ? require("path").resolve(chatFlags.project) : process.cwd());

  if (!cmd) {
    await maybeRunFirstTimeSetup({ surface: "ufoo", argv: rawArgv });
    await runChat(chatProjectRoot, {
      globalMode,
      initialWindowMode: chatFlags.initialWindowMode,
      initialAgentId: chatFlags.initialAgentId,
    });
    return;
  }
  if (cmd === "app") {
    const { runAppCommand } = require("../src/app/cli/appCommands");
    await runAppCommand(argv.slice(1));
    return;
  }
  if (cmd === "daemon") {
    runDaemonCli(["daemon", ...argv.slice(1)]);
    return;
  }
  if (cmd === "acp") {
    const { runUfooAcpServer } = require("../src/agents/acp/acpServer");
    const agentIdx = argv.indexOf("--agent");
    const agent = agentIdx >= 0 && argv[agentIdx + 1] ? String(argv[agentIdx + 1]).trim() : "main";
    await runUfooAcpServer({
      projectRoot: chatProjectRoot,
      agent,
    });
    return;
  }
  if (cmd === "mcp") {
    if (argv.includes("--help") || argv.includes("-h")) {
      printMcpHelp();
      return;
    }
    const operation = argv[1];
    if (operation === "status" || operation === "restart") {
      const { runMcpControlCli } = require("../src/runtime/daemon/mcpControl");
      await runMcpControlCli(operation, { json: argv.includes("--json") });
    } else if (operation === "configure") {
      const { runMcpConfigureCli } = require("../src/runtime/daemon/mcpConfigure");
      runMcpConfigureCli(argv[2], { dryRun: argv.includes("--dry-run") });
    } else {
      await runMcpServer({
        autoStart: !argv.includes("--no-auto-start"),
      });
    }
    return;
  }
  if (cmd === "agent-runner") {
    const agentType = argv[1] || "codex";
    const extraArgs = argv.slice(2);
    await runInternalRunner({ projectRoot: process.cwd(), agentType, extraArgs });
    return;
  }
  if (cmd === "chat") {
    await maybeRunFirstTimeSetup({ surface: "ufoo", argv: rawArgv });
    await runChat(chatProjectRoot, {
      globalMode,
      initialWindowMode: chatFlags.initialWindowMode,
      initialAgentId: chatFlags.initialAgentId,
    });
    return;
  }

  // Handle resume command to resume/launch agent sessions
  if (cmd === "resume") {
    const target = argv[1];
    if (!target) {
      console.error("Error: resume requires an agent type or nickname");
      console.error("Usage: ufoo resume <ucode|claude|codex|agy|acp:<id>|nickname>");
      console.error("");
      console.error("Examples:");
      console.error("  ufoo resume ucode      # Start interactive native ucode agent");
      console.error("  ufoo resume claude     # Launch managed Claude Code SDK worker");
      console.error("  ufoo resume codex      # Launch managed Codex SDK worker");
      console.error("  ufoo resume agy        # Launch managed Antigravity (agy) worker");
      process.exitCode = 1;
      return;
    }

    const path = require("path");
    const { spawn } = require("child_process");
    const targetLower = target.toLowerCase();

    if (targetLower === "ucode") {
      const scriptPath = path.join(__dirname, "ucode.js");
      console.log("Starting new ucode session...");
      const child = spawn(process.execPath, [scriptPath, ...argv.slice(2)], {
        stdio: "inherit",
        cwd: process.cwd(),
        env: process.env,
      });
      child.on("exit", (code) => {
        process.exit(code || 0);
      });
      return;
    }

    const { requestDaemon, ensureDaemonRunning } = require("../src/app/chat/transport");
    const projectRoot = process.cwd();
    await ensureDaemonRunning(projectRoot);
    const normalized = targetLower === "claude-code"
      ? "claude"
      : (targetLower === "openai"
        ? "codex"
        : (targetLower === "antigravity" || targetLower === "agy-cli" ? "agy" : targetLower));
    const isDirectEngine = normalized === "claude"
      || normalized === "codex"
      || normalized === "agy"
      || normalized.startsWith("acp:");
    const resp = await requestDaemon(projectRoot, isDirectEngine
      ? { type: "launch_agent", agent: normalized, count: 1, internal_only: true }
      : { type: "resume_agent", target }, { fullResponse: true });
    console.log(resp?.data?.reply || resp?.reply || `Resumed ${target}`);
    return;
  }

  await runCli(process.argv);
}

main().catch((err) => {
  if (err && err.code === "UFOO_TTY_REQUIRED") {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }
  const message = err && err.stack ? err.stack : String(err);
  console.error(message);
  process.exitCode = 1;
});
