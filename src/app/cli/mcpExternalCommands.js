"use strict";

const path = require("path");
const {
  resolveEffectiveMcpServers,
  saveScopedMcpServer,
  toggleScopedMcpServer,
  removeScopedMcpServer,
  sanitizeMcpServerForView,
  getExternalMcpManager,
  probeExternalMcpServer,
} = require("../../runtime/mcp");

const EXTERNAL_MCP_SUBCOMMANDS = new Set(["list", "add", "remove", "rm", "enable", "disable", "test"]);

function isExternalMcpSubcommand(sub = "") {
  return EXTERNAL_MCP_SUBCOMMANDS.has(String(sub || "").trim().toLowerCase());
}

function parseKeyValuePairs(values = []) {
  const out = {};
  for (const raw of values) {
    const str = String(raw || "");
    const idx = str.indexOf("=");
    if (idx <= 0) throw new Error(`Expected KEY=VALUE, received: ${str}`);
    const key = str.slice(0, idx).trim();
    const val = str.slice(idx + 1);
    if (!key) throw new Error(`Empty key in: ${str}`);
    out[key] = val;
  }
  return out;
}

function parseExternalMcpArgs(argv = [], { globalFlag = false, cwd = process.cwd() } = {}) {
  const op = String(argv[0] || "").trim().toLowerCase();
  let scope = globalFlag ? "global" : "";
  let projectRoot = cwd;
  let json = false;
  let transport = "";
  let url = "";
  let command = "";
  let cwdOpt = "";
  let description = "";
  let timeoutMs = 0;
  const args = [];
  const headers = [];
  const envPairs = [];
  const positionals = [];

  for (let i = 1; i < argv.length; i += 1) {
    const token = String(argv[i] || "");
    if (token === "--help" || token === "-h") return { help: true };
    if (token === "--") {
      args.push(...argv.slice(i + 1));
      break;
    }
    if (token === "--global" || token === "-g") {
      scope = "global";
    } else if (token === "--project" || token === "-p") {
      if (argv[i + 1] && !String(argv[i + 1]).startsWith("-")) {
        projectRoot = path.resolve(String(argv[++i]));
      }
      scope = "project";
    } else if (token === "--json") {
      json = true;
    } else if ((token === "--transport" || token === "--type") && argv[i + 1]) {
      transport = String(argv[++i]);
    } else if (token === "--url" && argv[i + 1]) {
      url = String(argv[++i]);
    } else if ((token === "--command" || token === "--cmd") && argv[i + 1]) {
      command = String(argv[++i]);
    } else if (token === "--arg" && argv[i + 1]) {
      args.push(String(argv[++i]));
    } else if (token === "--args" && argv[i + 1]) {
      args.push(...String(argv[++i]).split(/\s+/).filter(Boolean));
    } else if ((token === "--header" || token === "-H") && argv[i + 1]) {
      headers.push(String(argv[++i]));
    } else if ((token === "--env" || token === "-e") && argv[i + 1]) {
      envPairs.push(String(argv[++i]));
    } else if (token === "--cwd" && argv[i + 1]) {
      cwdOpt = String(argv[++i]);
    } else if ((token === "--desc" || token === "--description") && argv[i + 1]) {
      description = String(argv[++i]);
    } else if (token === "--timeout" && argv[i + 1]) {
      timeoutMs = Number(argv[++i]) || 0;
    } else if (!token.startsWith("-")) {
      positionals.push(token);
    }
  }

  return {
    op,
    scope,
    projectRoot,
    json,
    transport,
    url,
    command,
    args,
    headers,
    envPairs,
    cwdOpt,
    description,
    timeoutMs,
    positionals,
  };
}

function formatExternalMcpListText(resolved, filterScope = "") {
  const lines = [];
  const items = filterScope === "global"
    ? resolved.globalServers.map((s) => ({ ...s, effectiveScope: "global" }))
    : filterScope === "project"
      ? resolved.projectServers.map((s) => ({ ...s, effectiveScope: "project" }))
      : resolved.effectiveServers;
  const scopeTitle = filterScope ? `${filterScope} scope` : "effective (project + global)";
  lines.push(`External MCP servers (${scopeTitle}): ${items.length}`);
  if (resolved.projectPath) lines.push(`  Project config: ${resolved.projectPath}`);
  lines.push(`  Global config:  ${resolved.globalPath}`);
  if (items.length === 0) {
    lines.push("  (none configured — add one in Settings → Plugins or via `ufoo mcp add <name> ...`)");
    return lines.join("\n");
  }
  for (const server of items) {
    const status = server.enabled === false ? "disabled" : "enabled";
    const target = server.transport === "stdio"
      ? `${server.command}${server.args?.length ? ` ${server.args.join(" ")}` : ""}`
      : server.url;
    const override = server.overridesGlobal ? ", overrides global" : "";
    lines.push(`  • ${server.id} [${server.effectiveScope || server.scope}, ${server.transport}, ${status}${override}] ${target}`);
    if (server.description) lines.push(`    ${server.description}`);
  }
  return lines.join("\n");
}

async function runExternalMcpCli(argv = [], { globalFlag = false, cwd = process.cwd(), stdout = process.stdout } = {}) {
  const parsed = parseExternalMcpArgs(argv, { globalFlag, cwd });
  if (parsed.help) return { ok: true, help: true };
  const write = (text) => stdout.write(`${text}\n`);

  if (parsed.op === "list") {
    const resolved = resolveEffectiveMcpServers(parsed.scope === "global" ? "" : parsed.projectRoot);
    if (parsed.json) {
      write(JSON.stringify({
        ok: true,
        globalPath: resolved.globalPath,
        projectPath: resolved.projectPath,
        globalServers: resolved.globalServers.map((s) => sanitizeMcpServerForView(s)),
        projectServers: resolved.projectServers.map((s) => sanitizeMcpServerForView(s)),
        effectiveServers: resolved.effectiveServers.map((s) => sanitizeMcpServerForView(s)),
      }, null, 2));
      return { ok: true, resolved };
    }
    write(formatExternalMcpListText(resolved, parsed.scope));
    return { ok: true, resolved };
  }

  if (parsed.op === "add") {
    const id = parsed.positionals[0] || "";
    if (!id) throw new Error("Usage: ufoo mcp add <name> [--global|--project] (--url <url> | --command <cmd> [--args ...])");
    const targetScope = parsed.scope || "project";
    const env = parseKeyValuePairs(parsed.envPairs);
    const headers = parseKeyValuePairs(parsed.headers);
    const saved = saveScopedMcpServer(targetScope, parsed.projectRoot, {
      id,
      transport: parsed.transport || undefined,
      url: parsed.url || undefined,
      command: parsed.command || undefined,
      args: parsed.args,
      env,
      headers,
      cwd: parsed.cwdOpt || undefined,
      description: parsed.description || undefined,
      ...(parsed.timeoutMs > 0 ? { timeoutMs: parsed.timeoutMs } : {}),
      enabled: true,
    });
    await getExternalMcpManager().invalidateServer(parsed.projectRoot, saved.id, targetScope);
    if (parsed.json) {
      write(JSON.stringify({ ok: true, server: sanitizeMcpServerForView(saved), configPath: saved.configPath }, null, 2));
    } else {
      write(`Saved external MCP server "${saved.id}" (${saved.scope}, ${saved.transport}) -> ${saved.configPath}`);
    }
    return { ok: true, server: saved };
  }

  if (parsed.op === "remove" || parsed.op === "rm") {
    const id = parsed.positionals[0] || "";
    if (!id) throw new Error("Usage: ufoo mcp remove <name> [--global|--project]");
    const targetScope = parsed.scope || "project";
    const res = removeScopedMcpServer(targetScope, parsed.projectRoot, id);
    await getExternalMcpManager().invalidateServer(parsed.projectRoot, id, targetScope);
    if (parsed.json) {
      write(JSON.stringify({ ok: true, ...res }, null, 2));
    } else if (res.removed) {
      write(`Removed external MCP server "${id}" from ${targetScope} config (${res.configPath})`);
    } else {
      write(`MCP server "${id}" was not present in ${targetScope} config.`);
    }
    return { ok: true, ...res };
  }

  if (parsed.op === "enable" || parsed.op === "disable") {
    const id = parsed.positionals[0] || "";
    if (!id) throw new Error(`Usage: ufoo mcp ${parsed.op} <name> [--global|--project]`);
    const targetScope = parsed.scope || "project";
    const enabled = parsed.op === "enable";
    const updated = toggleScopedMcpServer(targetScope, parsed.projectRoot, id, enabled);
    await getExternalMcpManager().invalidateServer(parsed.projectRoot, id, targetScope);
    if (parsed.json) {
      write(JSON.stringify({ ok: true, server: sanitizeMcpServerForView(updated) }, null, 2));
    } else {
      write(`${enabled ? "Enabled" : "Disabled"} external MCP server "${id}" (${targetScope}).`);
    }
    return { ok: true, server: updated };
  }

  if (parsed.op === "test") {
    const id = parsed.positionals[0] || "";
    if (!id) throw new Error("Usage: ufoo mcp test <name> [--global|--project]");
    const res = await probeExternalMcpServer(parsed.projectRoot, id, { scope: parsed.scope });
    if (!res.ok) process.exitCode = 1;
    if (parsed.json) {
      write(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      write(`Connected to "${res.serverId}" (${res.scope}, ${res.transport}) in ${res.latencyMs}ms — ${res.tools.length} tool(s), ${res.resources.length} resource(s), ${res.prompts.length} prompt(s).`);
      for (const tool of res.tools.slice(0, 20)) {
        write(`  • ${tool.name}${tool.disabled ? " [disabled]" : ""}${tool.description ? ` — ${tool.description.slice(0, 100)}` : ""}`);
      }
      if (res.tools.length > 20) write(`  … +${res.tools.length - 20} more`);
    } else {
      write(`Failed to connect to "${id}": ${res.error}`);
    }
    return res;
  }

  throw new Error(`Unknown MCP subcommand: ${parsed.op}`);
}

module.exports = {
  EXTERNAL_MCP_SUBCOMMANDS,
  isExternalMcpSubcommand,
  parseExternalMcpArgs,
  formatExternalMcpListText,
  runExternalMcpCli,
};
