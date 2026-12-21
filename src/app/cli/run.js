const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");
const net = require("net");
const fs = require("fs");
const { isRunning } = require("../../runtime/daemon");
const {
  resolveDaemonEndpoint,
  routeDaemonRequest,
} = require("../../runtime/daemon/endpoint");
const { sendAgentReportRequest, printReportOutput } = require("./reportCoreCommands");
const { runBusCoreCommand } = require("./busCoreCommands");
const { runCtxCommand } = require("./ctxCoreCommands");
const { runOnlineCommand } = require("./onlineCoreCommands");
const { runGroupCoreCommand } = require("./groupCoreCommands");
const { loadConfig } = require("../../config");
const { loadPromptProfileRegistry } = require("../../orchestration/groups/promptProfiles");
const { resolveSoloAgentType } = require("../../orchestration/solo/commands");
const { listProjectRuntimes, getCurrentProjectRuntime, archiveMissingProjectRuntimes } = require("../../runtime/projects/registry");
const { canonicalProjectRoot, buildProjectId } = require("../../runtime/projects/projectId");
const { getUfooPaths } = require("../../coordination/state/paths");
const { resolveNodeExecutable } = require("../../runtime/process/nodeExecutable");

function getPackageRoot() {
  return path.resolve(__dirname, "..", "..", "..");
}

function run(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    stdio: "inherit",
    ...options,
  });
  if (res.error) throw res.error;
  if (typeof res.status === "number" && res.status !== 0) {
    const e = new Error(`${cmd} exited with code ${res.status}`);
    e.code = res.status;
    throw e;
  }
}

function getPackageScript(rel) {
  return path.join(getPackageRoot(), rel);
}

function connectSocket(sockPath) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(sockPath, () => resolve(client));
    client.on("error", reject);
  });
}

async function connectWithRetry(sockPath, retries, delayMs) {
  for (let i = 0; i < retries; i += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const client = await connectSocket(sockPath);
      return client;
    } catch {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return null;
}

async function ensureDaemonRunning(projectRoot) {
  const endpoint = resolveDaemonEndpoint(projectRoot);
  const daemonRoot = endpoint.scope === "global"
    ? endpoint.controllerRoot
    : endpoint.projectRoot;
  if (isRunning(daemonRoot)) return;
  const repoRoot = getPackageRoot();
  run(
    resolveNodeExecutable(),
    [path.join(repoRoot, "bin", "ufoo.js"), "daemon", "start"],
    {
      cwd: daemonRoot,
      env: {
        ...process.env,
        UFOO_DAEMON_TOPOLOGY: endpoint.topology,
      },
    }
  );
  const sock = endpoint.socketPath;
  for (let i = 0; i < 30; i += 1) {
    if (fs.existsSync(sock)) {
      return;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Failed to start ufoo daemon");
}

async function sendDaemonRequest(projectRoot, payload) {
  const endpoint = resolveDaemonEndpoint(projectRoot);
  const sock = endpoint.socketPath;
  const client = await connectWithRetry(sock, 25, 200);
  if (!client) {
    throw new Error("Failed to connect to ufoo daemon");
  }
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timeout = setTimeout(() => {
      try {
        client.destroy();
      } catch {
        // ignore
      }
      reject(new Error("Daemon request timeout"));
    }, 8000);
    const cleanup = () => {
      clearTimeout(timeout);
      client.removeAllListeners();
      try {
        client.end();
      } catch {
        // ignore
      }
    };
    client.on("data", (data) => {
      buffer += data.toString("utf8");
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === "response" || msg.type === "error") {
          cleanup();
          if (msg.type === "error") {
            reject(new Error(msg.error || "Daemon error"));
          } else {
            resolve(msg);
          }
          return;
        }
      }
    });
    client.on("error", (err) => {
      cleanup();
      reject(err);
    });
    client.write(`${JSON.stringify(routeDaemonRequest(endpoint, payload))}\n`);
  });
}

function requireOptional(name) {
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    return require(name);
  } catch {
    return null;
  }
}

function collectHostLaunchRequestContext(env = process.env) {
  const hostInjectSock = String(env.UFOO_HOST_INJECT_SOCK || env.HORIZON_INJECT_SOCK || "").trim();
  const hostDaemonSock = String(env.UFOO_HOST_DAEMON_SOCK || "").trim();
  const hostName = String(env.UFOO_HOST_NAME || "").trim();
  const hostSessionId = String(env.UFOO_HOST_SESSION_ID || env.HORIZON_SESSION_ID || "").trim();
  const context = {};
  if (hostInjectSock) context.host_inject_sock = hostInjectSock;
  if (hostDaemonSock) context.host_daemon_sock = hostDaemonSock;
  if (hostName) context.host_name = hostName;
  if (hostSessionId) context.host_session_id = hostSessionId;
  return context;
}

function collectTmuxLaunchRequestContext(env = process.env) {
  const tmuxTarget = String(env.UFOO_TMUX_TARGET || "").trim();
  const tmuxPane = String(env.UFOO_TMUX_PANE || env.TMUX_PANE || "").trim();
  const tmuxSession = String(env.UFOO_TMUX_SESSION || "").trim();
  const context = {};
  if (tmuxTarget) context.tmux_target = tmuxTarget;
  if (tmuxPane) context.tmux_pane = tmuxPane;
  if (tmuxSession) context.tmux_session = tmuxSession;
  return context;
}

function collectOption(value, previous) {
  const next = Array.isArray(previous) ? previous.slice() : [];
  const parts = String(value || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return next.concat(parts);
}

function collectOptionValues(argv, name) {
  const values = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== name) continue;
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) continue;
    values.push(value);
    i += 1;
  }
  return values;
}

function parseJsonObject(text, fallback = {}) {
  const raw = String(text || "").trim();
  if (!raw) return fallback;
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object");
  }
  return parsed;
}

function formatProjectRuntimeLine(row, index = 0) {
  const idx = String(index + 1).padStart(2, " ");
  const name = String(row.project_name || "-");
  const status = String(row.status || "-");
  const seen = row.last_seen || "-";
  const projectRoot = String(row.project_root || "-");
  return `${idx}. ${name}  [${status}]  last_seen=${seen}  ${projectRoot}`;
}

function printProjectList(rows = [], write = (line) => console.log(line)) {
  if (!Array.isArray(rows) || rows.length === 0) {
    write("No projects found.");
    return;
  }
  write("=== Projects ===");
  rows.forEach((row, index) => {
    write(formatProjectRuntimeLine(row, index));
  });
}

function buildCurrentProjectFallback(projectRoot) {
  let canonical = "";
  let projectId = "";
  try {
    canonical = canonicalProjectRoot(projectRoot);
  } catch {
    canonical = path.resolve(projectRoot || process.cwd());
  }
  try {
    projectId = buildProjectId(canonical);
  } catch {
    projectId = "";
  }
  const paths = getUfooPaths(canonical);
  return {
    version: 1,
    project_id: projectId || null,
    project_root: canonical,
    project_name: path.basename(canonical) || canonical,
    daemon_pid: null,
    socket_path: paths.ufooSock,
    status: "untracked",
    last_seen: null,
  };
}

function printCurrentProject(runtime, write = (line) => console.log(line)) {
  const row = runtime || {};
  write("=== Current Project ===");
  write(`name: ${row.project_name || "-"}`);
  write(`status: ${row.status || "-"}`);
  write(`path: ${row.project_root || "-"}`);
  write(`daemon_pid: ${row.daemon_pid || "-"}`);
  write(`socket: ${row.socket_path || "-"}`);
  write(`last_seen: ${row.last_seen || "-"}`);
}

function projectSwitchV1Error() {
  const err = new Error("project switch is chat-only in v1");
  err.code = "UFOO_PROJECT_SWITCH_CHAT_ONLY";
  err.exitCode = 2;
  return err;
}

function parseMemoryTags(value = "") {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function readTextFile(filePath = "") {
  const target = String(filePath || "").trim();
  if (!target) return "";
  return fs.readFileSync(path.resolve(target), "utf8");
}

function formatMemoryLine(entry = {}) {
  const tags = Array.isArray(entry.tags) && entry.tags.length
    ? `[${entry.tags.join(",")}]`
    : "[]";
  const status = entry.status && entry.status !== "active" ? ` (${entry.status})` : "";
  return `${entry.id} ${tags} ${entry.title}${status}`;
}

function printMemoryEntry(entry = {}, write = (line) => console.log(line)) {
  write(`${entry.id} ${entry.status || "active"}`);
  write(`title: ${entry.title || ""}`);
  write(`tags: ${(entry.tags || []).join(",")}`);
  write(`source: ${entry.source || ""}`);
  write(`created_at: ${entry.created_at || ""}`);
  write(`updated_at: ${entry.updated_at || ""}`);
  write("");
  write(entry.body || "");
}

function runMemoryCommand({
  subcommand = "list",
  args = [],
  opts = {},
  cwd = process.cwd(),
  write = (line) => console.log(line),
  writeError = (line) => console.error(line),
} = {}) {
  const MemoryManager = require("../../coordination/memory");
  const manager = new MemoryManager(cwd);
  const sub = String(subcommand || "list").trim().toLowerCase();
  const outputJson = opts.json === true;

  try {
    if (sub === "add") {
      const title = String(args[0] || opts.title || "").trim();
      const body = opts.bodyFile ? readTextFile(opts.bodyFile) : String(opts.body || "").trim();
      if (!body) throw new Error("memory add requires --body or --body-file");
      const entry = manager.add({
        title,
        body,
        tags: parseMemoryTags(opts.tags),
        source: "user",
      }, {
        source: "cli",
        actor: process.env.UFOO_SUBSCRIBER_ID || process.env.USER || "user",
      });
      if (outputJson) write(JSON.stringify(entry, null, 2));
      else write(formatMemoryLine(entry));
      return 0;
    }

    if (sub === "list" || sub === "ls") {
      const entries = manager.list({
        tag: opts.tag || "",
        all: opts.all === true,
        limit: parseInt(opts.limit, 10) || 0,
      });
      if (outputJson) {
        write(JSON.stringify(entries, null, 2));
        return 0;
      }
      if (entries.length === 0) {
        write("No memory entries found.");
        return 0;
      }
      entries.forEach((entry) => write(formatMemoryLine(entry)));
      return 0;
    }

    if (sub === "show") {
      const id = String(args[0] || "").trim();
      if (!id) throw new Error("memory show requires <id>");
      const entry = manager.get(id, { includeArchived: opts.all === true });
      if (outputJson) write(JSON.stringify(entry, null, 2));
      else printMemoryEntry(entry, write);
      return 0;
    }

    if (sub === "edit") {
      const id = String(args[0] || "").trim();
      if (!id) throw new Error("memory edit requires <id>");
      const patch = {};
      if (opts.title) patch.title = opts.title;
      if (opts.tags !== undefined) patch.tags = parseMemoryTags(opts.tags);
      if (opts.bodyFile) patch.body = readTextFile(opts.bodyFile);
      if (opts.body) patch.body = opts.body;
      if (Object.keys(patch).length === 0) {
        const entry = manager.get(id);
        const editor = process.env.EDITOR || "vi";
        const tmp = path.join(os.tmpdir(), `ufoo-memory-${entry.id}-${Date.now()}.md`);
        fs.writeFileSync(tmp, `# ${entry.title}\n\n${entry.body || ""}\n`, "utf8");
        const res = spawnSync(editor, [tmp], { stdio: "inherit" });
        if (res.error) throw res.error;
        if (typeof res.status === "number" && res.status !== 0) {
          throw new Error(`${editor} exited with code ${res.status}`);
        }
        const parsed = String(fs.readFileSync(tmp, "utf8"));
        fs.rmSync(tmp, { force: true });
        const lines = parsed.replace(/\r\n/g, "\n").split("\n");
        const first = lines.findIndex((line) => line.trim());
        if (first !== -1 && /^#\s+/.test(lines[first])) {
          patch.title = lines[first].replace(/^#\s+/, "").trim();
          patch.body = lines.slice(first + 1).join("\n").trim();
        } else {
          patch.body = parsed.trim();
        }
        patch.expected_updated_at = entry.updated_at;
      }
      const updated = manager.update(id, patch, {
        source: "cli",
        actor: process.env.UFOO_SUBSCRIBER_ID || process.env.USER || "user",
      });
      if (outputJson) write(JSON.stringify(updated, null, 2));
      else write(formatMemoryLine(updated));
      return 0;
    }

    if (sub === "forget" || sub === "archive") {
      const id = String(args[0] || "").trim();
      if (!id) throw new Error("memory forget requires <id>");
      const entry = manager.archive(id, {
        source: "cli",
        actor: process.env.UFOO_SUBSCRIBER_ID || process.env.USER || "user",
      });
      if (outputJson) write(JSON.stringify(entry, null, 2));
      else write(formatMemoryLine(entry));
      return 0;
    }

    if (sub === "rebuild-index") {
      const entries = manager.rebuildIndex();
      if (outputJson) write(JSON.stringify({ count: entries.length, index_file: manager.indexFile }, null, 2));
      else write(`Rebuilt ${manager.indexFile} (${entries.length} active entries)`);
      return 0;
    }

    if (sub === "audit") {
      const rows = manager.readAudit(args[0] || "");
      if (outputJson) {
        write(JSON.stringify(rows, null, 2));
        return 0;
      }
      if (rows.length === 0) {
        write("No memory audit entries found.");
        return 0;
      }
      rows.forEach((row) => {
        write(`${row.ts || "-"} ${row.action || "-"} ${row.id || ""} ${row.title || ""}`.trim());
      });
      return 0;
    }

    writeError("memory requires add|list|show|edit|forget|rebuild-index|audit subcommand");
    return 1;
  } catch (err) {
    writeError(err.message || String(err));
    return err.exitCode || 1;
  }
}

function runProjectCommand({
  subcommand = "list",
  outputJson = false,
  apply = false,
  cwd = process.cwd(),
  write = (line) => console.log(line),
  writeError = (line) => console.error(line),
} = {}) {
  const sub = String(subcommand || "list").trim().toLowerCase();
  try {
    if (sub === "list") {
      const rows = listProjectRuntimes({ validate: true, cleanupTmp: true });
      if (outputJson) {
        write(JSON.stringify(rows, null, 2));
        return 0;
      }
      printProjectList(rows, write);
      return 0;
    }
    if (sub === "current") {
      const current = getCurrentProjectRuntime(cwd, { validate: true })
        || buildCurrentProjectFallback(cwd);
      if (outputJson) {
        write(JSON.stringify(current, null, 2));
        return 0;
      }
      printCurrentProject(current, write);
      return 0;
    }
    if (sub === "prune") {
      const result = archiveMissingProjectRuntimes({ dryRun: !apply });
      if (outputJson) write(JSON.stringify({ ...result, dry_run: !apply }, null, 2));
      else {
        write(`${apply ? "Archived" : "Would archive"} ${result.count} abandoned project record(s).`);
        write(apply ? `Archive: ${result.archive_dir}` : "Use --apply to archive these records; existing workspaces and live daemons are retained.");
      }
      return 0;
    }
    if (sub === "switch") {
      const err = projectSwitchV1Error();
      writeError(err.message);
      return err.exitCode || 2;
    }
    writeError("project requires list|current|prune|switch subcommand");
    return 1;
  } catch (err) {
    writeError(err.message || String(err));
    return 1;
  }
}

function normalizeReportPhase(action = "") {
  const value = String(action || "").trim().toLowerCase();
  if (value === "start") return "start";
  if (value === "progress") return "progress";
  if (value === "error" || value === "fail" || value === "failed") return "error";
  if (value === "done" || value === "finish" || value === "finished") return "done";
  return "";
}

function resolveOnlineAuthToken(opts) {
  if (!opts) return "";
  if (opts.authToken) return opts.authToken;
  let tokens = null;
  try {
    // eslint-disable-next-line global-require
    tokens = require("../../online/tokens");
  } catch {
    return "";
  }
  const filePath = opts.tokenFile || tokens.defaultTokensPath();
  let entry = null;
  if (opts.subscriber) entry = tokens.getToken(filePath, opts.subscriber);
  if (!entry && opts.nickname) entry = tokens.getTokenByNickname(filePath, opts.nickname);
  if (!entry) return "";
  return entry.token_hash || entry.token || "";
}

function onlineAuthHeaders(opts) {
  const token = resolveOnlineAuthToken(opts);
  if (!token) return {};
  return { Authorization: `Bearer ${token}` };
}

async function runCli(argv) {
  const pkg = require(path.resolve(getPackageRoot(), "package.json"));

  const commander = requireOptional("commander");
  const chalk = requireOptional("chalk") || { cyan: (s) => s, red: (s) => s };

  if (commander && commander.Command) {
    const { Command, Option } = commander;
    const program = new Command();

    program
      .name("ufoo")
      .description("ufoo CLI (wrapper-first; prefers project-local scripts).")
      .version(pkg.version, "-v, --version", "Display version with banner");

    program
      .command("doctor")
      .description("Run repo doctor checks")
      .action(() => {
        const repoRoot = getPackageRoot();
        const RepoDoctor = require("./features/doctor");
        const doctor = new RepoDoctor(repoRoot);
        const ok = doctor.run();
        if (!ok) process.exitCode = 1;
      });
    program
      .command("status")
      .description("Show project status (banner, unread bus, open decisions)")
      .action(async () => {
        const StatusDisplay = require("../../coordination/status");
        const status = new StatusDisplay(process.cwd());
        await status.show();
      });
    program
      .command("daemon")
      .description("Start/stop ufoo daemon")
      .option("--start", "Start daemon")
      .option("--stop", "Stop daemon")
      .option("--status", "Check daemon status")
      .option("--topology <mode>", "Set machine-wide daemon topology: project, hybrid, or global")
      .action((opts) => {
        const repoRoot = getPackageRoot();
        const args = ["daemon"];
        if (opts.topology) args.push("topology", opts.topology);
        else if (opts.start) args.push("start");
        else if (opts.stop) args.push("stop");
        else if (opts.status) args.push("status");
        run(process.execPath, [path.join(repoRoot, "bin", "ufoo.js"), ...args]);
      });
    program
      .command("chat")
      .description("Launch ufoo chat UI")
      .option("-g, --global", "Launch in global multi-project mode")
      .action((opts) => {
        const repoRoot = getPackageRoot();
        const args = ["chat"];
        if (opts.global === true) args.push("-g");
        run(process.execPath, [path.join(repoRoot, "bin", "ufoo.js"), ...args]);
      });
    program
      .command("mcp")
      .description("Run the global MCP stdio proxy; use bin entry for listener status/configuration")
      .option("--no-auto-start", "Do not auto-start the home-scoped global controller daemon")
      .action((opts) => {
        const repoRoot = getPackageRoot();
        const args = ["mcp"];
        if (opts.autoStart === false) args.push("--no-auto-start");
        run(process.execPath, [path.join(repoRoot, "bin", "ufoo.js"), ...args]);
      });
    const project = program.command("project").description("Project runtime commands");
    project
      .command("list")
      .description("List runtime projects discovered from global registry")
      .option("--json", "Output as JSON")
      .action((opts) => {
        process.exitCode = runProjectCommand({
          subcommand: "list",
          outputJson: opts.json === true,
          cwd: process.cwd(),
        });
      });
    project
      .command("current")
      .description("Show current project runtime context")
      .option("--json", "Output as JSON")
      .action((opts) => {
        process.exitCode = runProjectCommand({
          subcommand: "current",
          outputJson: opts.json === true,
          cwd: process.cwd(),
        });
      });
    project
      .command("prune")
      .description("Archive abandoned registrations for deleted workspaces")
      .option("--apply", "Move records into the recoverable archive (default: preview)")
      .option("--json", "Output as JSON")
      .action((opts) => {
        process.exitCode = runProjectCommand({ subcommand: "prune", apply: opts.apply === true, outputJson: opts.json === true });
      });
    project
      .command("switch")
      .description("Switch active project (chat-only in v1)")
      .argument("<indexOrPath>", "Project index from list output or absolute path")
      .action(() => {
        process.exitCode = runProjectCommand({
          subcommand: "switch",
          outputJson: false,
          cwd: process.cwd(),
        });
      });

    const memory = program.command("memory").description("Project shared memory commands");
    memory
      .command("add")
      .description("Add a project memory entry")
      .argument("<title>", "Memory title")
      .option("--body <text>", "Memory body")
      .option("--body-file <path>", "Read memory body from file")
      .option("--tags <tags>", "Comma-separated tags")
      .option("--json", "Output as JSON")
      .action((title, opts) => {
        process.exitCode = runMemoryCommand({
          subcommand: "add",
          args: [title],
          opts,
          cwd: process.cwd(),
        });
      });
    memory
      .command("list")
      .alias("ls")
      .description("List project memory entries")
      .option("--tag <tag>", "Filter by tag")
      .option("--all", "Include archived entries")
      .option("--limit <n>", "Limit result count")
      .option("--json", "Output as JSON")
      .action((opts) => {
        process.exitCode = runMemoryCommand({
          subcommand: "list",
          opts,
          cwd: process.cwd(),
        });
      });
    memory
      .command("show")
      .description("Show one memory entry")
      .argument("<id>", "Memory id")
      .option("--all", "Allow archived entries")
      .option("--json", "Output as JSON")
      .action((id, opts) => {
        process.exitCode = runMemoryCommand({
          subcommand: "show",
          args: [id],
          opts,
          cwd: process.cwd(),
        });
      });
    memory
      .command("edit")
      .description("Edit one memory entry")
      .argument("<id>", "Memory id")
      .option("--title <title>", "Replace title")
      .option("--body <text>", "Replace body")
      .option("--body-file <path>", "Replace body from file")
      .option("--tags <tags>", "Replace tags with comma-separated tags")
      .option("--json", "Output as JSON")
      .action((id, opts) => {
        process.exitCode = runMemoryCommand({
          subcommand: "edit",
          args: [id],
          opts,
          cwd: process.cwd(),
        });
      });
    memory
      .command("forget")
      .description("Archive one memory entry")
      .argument("<id>", "Memory id")
      .option("--json", "Output as JSON")
      .action((id, opts) => {
        process.exitCode = runMemoryCommand({
          subcommand: "forget",
          args: [id],
          opts,
          cwd: process.cwd(),
        });
      });
    memory
      .command("rebuild-index")
      .description("Rebuild memory INDEX.md")
      .option("--json", "Output as JSON")
      .action((opts) => {
        process.exitCode = runMemoryCommand({
          subcommand: "rebuild-index",
          opts,
          cwd: process.cwd(),
        });
      });
    memory
      .command("audit")
      .description("Show memory audit log")
      .argument("[id]", "Optional memory id")
      .option("--json", "Output as JSON")
      .action((id, opts) => {
        process.exitCode = runMemoryCommand({
          subcommand: "audit",
          args: id ? [id] : [],
          opts,
          cwd: process.cwd(),
        });
      });

    program
      .command("launch")
      .description("Launch a managed worker agent (defaults to configured defaultWorkerAgent)")
      .argument("[agent]", "Agent type: codex|claude|agy|ucode|acp:<id>")
      .argument("[nickname]", "Optional nickname for the agent")
      .option("--profile <id>", "Prompt profile to assign after launch")
      .action(async (agent, nickname, opts) => {
        try {
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);

          const { resolveDefaultWorkerAgent, normalizeWorkerAgentSpec } = require("../../config");
          const rawAgent = String(agent || "").trim();
          const effectiveAgent = rawAgent || resolveDefaultWorkerAgent(projectRoot);
          const normalizedAgent = normalizeWorkerAgentSpec(effectiveAgent);
          if (!normalizedAgent) {
            console.error(`Unknown agent type: ${agent}`);
            console.error("Valid types: claude, codex, agy, ucode, acp:<id>");
            process.exitCode = 1;
            return;
          }

          const resp = await sendDaemonRequest(projectRoot, {
            type: "launch_agent",
            agent: normalizedAgent,
            nickname: nickname || "",
            prompt_profile: opts.profile || "",
            count: 1,
            internal_only: true,
          });
          const reply = resp?.data?.reply || `Launching ${normalizedAgent} agent...`;
          console.log(reply);
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });
    program
      .command("solo")
      .description("Solo role agent operations")
      .argument("<action>", "run|list")
      .argument("[profile]", "Prompt profile id or alias")
      .option("--agent <type>", "Agent type: codex|claude|ucode|agy|grok")
      .option("--nickname <name>", "Optional nickname")
      .option("--scope <scope>", "Launch scope: inplace|window", "inplace")
      .option("--json", "Output role list as JSON")
      .action(async (action, profile, opts) => {
        try {
          const projectRoot = process.cwd();
          const subcommand = String(action || "").trim().toLowerCase();
          if (subcommand === "list" || subcommand === "ls") {
            const registry = loadPromptProfileRegistry(projectRoot);
            if (opts.json) {
              console.log(JSON.stringify({ profiles: registry.profiles || [] }, null, 2));
              return;
            }
            const profiles = registry.profiles || [];
            if (profiles.length === 0) {
              console.log("No solo roles found.");
              return;
            }
            console.log(`Available solo roles (${profiles.length}):`);
            for (const p of profiles) {
              const aliases = p.aliases && p.aliases.length > 0 ? ` (${p.aliases.join(", ")})` : "";
              const source = p.source ? ` [${p.source}]` : "";
              console.log(`  ${p.id}${aliases}${source}`);
              if (p.summary) console.log(`    ${p.summary}`);
            }
            return;
          }
          if (subcommand !== "run") {
            throw new Error(`Unknown solo action: ${subcommand}`);
          }
          const promptProfile = String(profile || "").trim();
          if (!promptProfile) {
            throw new Error("solo run requires <profile>");
          }
          await ensureDaemonRunning(projectRoot);
          const config = loadConfig(projectRoot);
          const agent = resolveSoloAgentType(config, opts.agent || "");
          const scope = String(opts.scope || "inplace").trim().toLowerCase();
          if (scope !== "inplace" && scope !== "window") {
            throw new Error("scope must be inplace|window");
          }
          const resp = await sendDaemonRequest(projectRoot, {
            type: "launch_agent",
            agent,
            nickname: String(opts.nickname || "").trim(),
            prompt_profile: promptProfile,
            count: 1,
            internal_only: true,
            launch_scope: scope,
            ...collectHostLaunchRequestContext(),
            ...collectTmuxLaunchRequestContext(),
          });
          console.log(resp?.data?.reply || `Launched ${agent} role ${promptProfile}`);
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });
    program
      .command("role")
      .description("Assign a preset role to an existing agent")
      .argument("<target>", "Agent subscriber id or nickname")
      .argument("<profile>", "Prompt profile id or alias")
      .action(async (target, profile) => {
        try {
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const resp = await sendDaemonRequest(projectRoot, {
            type: "assign_role",
            target,
            prompt_profile: profile,
          });
          console.log(resp?.data?.reply || `Assigned role ${profile}`);
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });
    program
      .command("resume")
      .description("Resume agent sessions (optional nickname)")
      .argument("[nickname]", "Nickname or subscriber ID to resume")
      .action(async (nickname) => {
        try {
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const resp = await sendDaemonRequest(projectRoot, {
            type: "resume_agents",
            target: nickname || "",
          });
          const reply = resp?.data?.reply || "Resume requested";
          console.log(reply);
          if (resp?.data?.resume?.resumed?.length) {
            resp.data.resume.resumed.forEach((item) => {
              const label = item.nickname ? ` (${item.nickname})` : "";
              console.log(`  - ${item.agent}${label}`);
            });
          }
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });
    program
      .command("recover")
      .description("List recoverable agents or recover a specific one")
      .argument("[action]", "list|run", "list")
      .argument("[target]", "Nickname or subscriber ID")
      .option("--json", "Output recoverable list as JSON")
      .action(async (action, target, opts) => {
        try {
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const normalizedAction = (action || "list").toLowerCase();

          if (normalizedAction === "list") {
            const resp = await sendDaemonRequest(projectRoot, {
              type: "list_recoverable_agents",
              target: target || "",
            });
            const result = resp?.data?.recoverable || { recoverable: [], skipped: [] };
            if (opts.json) {
              console.log(JSON.stringify(result, null, 2));
              return;
            }

            const recoverable = result.recoverable || [];
            console.log(resp?.data?.reply || `Found ${recoverable.length} recoverable agent(s)`);
            recoverable.forEach((item) => {
              const nickname = item.nickname ? ` (${item.nickname})` : "";
              const meta = item.launchMode ? ` [${item.agent}/${item.launchMode}]` : ` [${item.agent}]`;
              console.log(`  - ${item.id}${nickname}${meta}`);
            });
            return;
          }

          if (normalizedAction === "run") {
            if (!target) {
              console.error("recover run requires <target>");
              process.exitCode = 1;
              return;
            }
            const resp = await sendDaemonRequest(projectRoot, {
              type: "resume_agents",
              target,
            });
            const reply = resp?.data?.reply || "Recover requested";
            console.log(reply);
            if (resp?.data?.resume?.resumed?.length) {
              resp.data.resume.resumed.forEach((item) => {
                const label = item.nickname ? ` (${item.nickname})` : "";
                console.log(`  - ${item.id}${label}`);
              });
            }
            return;
          }

          console.error("recover action must be list|run");
          process.exitCode = 1;
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    program
      .command("report")
      .description("Report agent task status to daemon/ufoo-agent")
      .argument("<action>", "start|progress|done|error|list")
      .argument("[message...]", "Task message/summary")
      .option("--task <id>", "Task ID (default: task-<timestamp>)")
      .option("--agent <id>", "Agent ID (default: UFOO_SUBSCRIBER_ID)")
      .option("--scope <scope>", "Report visibility: public|private", "public")
      .option("--controller <id>", "Controller ID for private channel", "ufoo-agent")
      .option("--summary <text>", "Summary text for done")
      .option("--error <text>", "Error text for error")
      .option("--meta <json>", "JSON metadata object")
      .option("-n, --num <n>", "List count", "20")
      .option("--json", "Output as JSON")
      .action(async (action, messageParts, opts) => {
        const normalized = normalizeReportPhase(action);
        const text = Array.isArray(messageParts) ? messageParts.join(" ").trim() : String(messageParts || "").trim();
        const projectRoot = process.cwd();
        const { listReports } = require("../../coordination/report/store");

        if ((action || "").toLowerCase() === "list") {
          try {
            const rows = listReports(projectRoot, {
              num: parseInt(opts.num, 10),
              agent: opts.agent || "",
            });
            if (opts.json) {
              console.log(JSON.stringify(rows, null, 2));
              return;
            }
            console.log(`=== Reports (${rows.length} shown) ===`);
            rows.forEach((row) => {
              const detail = row.phase === "error"
                ? (row.error || row.summary || row.message || row.task_id)
                : (row.summary || row.message || row.task_id);
              console.log(`${row.ts || "-"} [${row.phase}] ${row.agent_id || "unknown-agent"} ${row.task_id || ""} ${detail}`);
            });
            if (rows.length === 0) console.log("No reports found.");
          } catch (err) {
            console.error(err.message || String(err));
            process.exitCode = 1;
          }
          return;
        }

        if (!normalized) {
          console.error("report action must be start|progress|done|error|list");
          process.exitCode = 1;
          return;
        }

        let meta = {};
        try {
          meta = parseJsonObject(opts.meta, {});
        } catch (err) {
          console.error(`Invalid --meta: ${err.message}`);
          process.exitCode = 1;
          return;
        }

        const agentId = String(opts.agent || process.env.UFOO_SUBSCRIBER_ID || "unknown-agent").trim() || "unknown-agent";
        const taskId = String(opts.task || "").trim();
        const summary = String(opts.summary || (normalized === "done" ? text : "")).trim();
        const error = String(opts.error || (normalized === "error" ? text : "")).trim();
        const report = {
          phase: normalized,
          task_id: taskId,
          agent_id: agentId,
          message: text,
          summary,
          error,
          ok: normalized !== "error",
          source: "cli",
          scope: opts.scope || "public",
          controller_id: opts.controller || "ufoo-agent",
          meta,
        };

        try {
          const resp = await sendAgentReportRequest(projectRoot, report);
          const out = resp?.data?.report || report;
          printReportOutput(out, opts.json, resp?.data?.queued || null);
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    program
      .command("ucode")
      .description("ucode core preparation helpers")
      .argument("[action]", "doctor|prepare|build", "doctor")
      .option("--skip-install", "Skip npm install even if node_modules is missing")
      .action((action, opts) => {
        const { inspectUcodeSetup, formatUcodeDoctor, prepareAndInspectUcode } = require("../../code/launcher/ucodeDoctor");
        const { buildUcodeCore } = require("../../code/launcher/ucodeBuild");
        const normalized = String(action || "doctor").trim().toLowerCase();
        if (normalized !== "doctor" && normalized !== "prepare" && normalized !== "build") {
          console.error("ucode action must be doctor|prepare|build");
          process.exitCode = 1;
          return;
        }
        if (normalized === "build") {
          try {
            const built = buildUcodeCore({
              projectRoot: process.cwd(),
              installIfMissing: !opts.skipInstall,
              stdio: "inherit",
            });
            console.log("=== ucode build ===");
            console.log(`workspace: ${built.workspaceRoot}`);
            console.log(`core: ${built.coreRoot}`);
            console.log(`dist: ${built.distCliPath}`);
            console.log(`steps: ${built.steps.join(", ")}`);
            return;
          } catch (err) {
            console.error(err.message || String(err));
            process.exitCode = 1;
            return;
          }
        }
        const result = normalized === "prepare"
          ? prepareAndInspectUcode({ projectRoot: process.cwd() })
          : inspectUcodeSetup({ projectRoot: process.cwd() });
        console.log(formatUcodeDoctor(result));
        if (normalized === "prepare" && result.bootstrapPrepared && result.bootstrapPrepared.file) {
          console.log(`prepared bootstrap: ${result.bootstrapPrepared.file}`);
        }
      });

    const initCommand = program
      .command("init")
      .description("Initialize ufoo workspace state in a project")
      .option("--targets <list>", "Comma-separated init targets (context,bus)")
      .option("--project <dir>", "Target project directory", process.cwd())
      .action(async (opts) => {
        const UfooInit = require("./features/init");
        const repoRoot = getPackageRoot();
        const init = new UfooInit(repoRoot);
        try {
          await init.init(opts);
        } catch (err) {
          console.error(err.message);
          process.exitCode = 1;
        }
      });
    if (Option && typeof Option === "function") {
      initCommand.addOption(new Option("--modules <list>", "Deprecated alias for --targets").hideHelp());
    } else {
      initCommand.option("--modules <list>", "Deprecated alias for --targets");
    }

    const skills = program.command("skills").description("Discover, use, and install agent skills");
    for (const [command, argument, description] of [
      ["market", "[query...]", "Browse the skills.sh Hot leaderboard or search by keyword"],
      ["preview", "<owner/repo@skill>", "Preview a single market skill"],
      ["add", "<token>", "Confirm a skill preview and install it locally"],
    ]) {
      skills.command(command).description(description).argument(argument)
        .option("--project <dir>", "Project directory")
        .action(async (value, opts) => {
          const { resolveSkillProject } = require("../../code/skills/catalog");
          const { runMarketCommand } = require("../../code/skills/market");
          try {
            const output = await runMarketCommand(resolveSkillProject(opts.project || process.cwd()),
              command, Array.isArray(value) ? value.join(" ") : value);
            console.log(output.replace(/\/skills (market|preview|add)\b/g, "ufoo skills $1"));
          } catch (error) {
            console.error(error.message);
            process.exitCode = 1;
          }
        });
    }
    skills
      .command("scan")
      .description("Scan the active project's skill catalog")
      .option("--project <dir>", "Project directory")
      .option("--json", "Output as JSON")
      .action((opts) => {
        const { resolveSkillProject, readSkillCatalog } = require("../../code/skills/catalog");
        const { formatSkillsList } = require("../../code/skills");
        const root = resolveSkillProject(opts.project || process.cwd());
        const catalog = readSkillCatalog(root, { fresh: true });
        console.log(opts.json ? JSON.stringify(catalog, null, 2) : formatSkillsList(catalog));
      });
    skills
      .command("list")
      .description("List available skills")
      .option("--optional", "List opt-in skills that are not installed by default")
      .action((opts) => {
        const SkillsManager = require("./features/skills");
        const repoRoot = getPackageRoot();
        const manager = new SkillsManager(repoRoot);
        const skillsList = manager.list({ optionalOnly: Boolean(opts.optional) });
        skillsList.forEach((skill) => console.log(skill));
      });
    skills
      .command("install")
      .description("Install one skill or all skills")
      .argument("<name>", "Skill name or 'all'")
      .option("--target <dir>", "Install target directory")
      .option("--codex", "Install into ~/.codex/skills")
      .option("--agents", "Install into ~/.agents/skills")
      .option("--agy", "Install into ~/.gemini/config/skills")
      .action(async (name, opts) => {
        const SkillsManager = require("./features/skills");
        const repoRoot = getPackageRoot();
        const manager = new SkillsManager(repoRoot);
        try {
          await manager.install(name, opts);
        } catch (err) {
          console.error(err.message);
          process.exitCode = 1;
        }
      });

    const group = program.command("group").description("Agent group template commands");
    group
      .command("templates")
      .description("List available group templates")
      .argument("[action]", "list", "list")
      .option("--json", "Output as JSON")
      .action(async (action, opts) => {
        const normalizedAction = String(action || "list").trim().toLowerCase();
        if (normalizedAction !== "list" && normalizedAction !== "ls") {
          console.error(`Unknown group templates action: ${normalizedAction}`);
          process.exitCode = 1;
          return;
        }
        try {
          await runGroupCoreCommand("templates", [normalizedAction], {
            cwd: process.cwd(),
            json: opts.json,
          });
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    group
      .command("template")
      .description("Group template operations")
      .argument("<action>", "list|show|validate|new")
      .argument("[target]", "Template alias (or path for validate)")
      .option("--from <alias>", "Builtin template alias (for template new)")
      .option("--global", "Create template in ~/.ufoo/templates/groups")
      .option("--project", "Create template in .ufoo/templates/groups (default)")
      .option("--force", "Overwrite existing file (for template new)")
      .option("--json", "Output as JSON")
      .action(async (action, target, opts) => {
        const args = [action];
        if (target) args.push(target);
        if (opts.from) args.push("--from", opts.from);
        if (opts.global) args.push("--global");
        if (opts.project) args.push("--project");
        if (opts.force) args.push("--force");
        if (opts.json) args.push("--json");

        try {
          await runGroupCoreCommand("template", args, {
            cwd: process.cwd(),
            json: opts.json,
          });
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    group
      .command("run")
      .description("Launch an agent group from template")
      .argument("<alias>", "Template alias")
      .option("--instance <name>", "Group instance ID")
      .option("--dry-run", "Validate and compile launch plan without starting agents")
      .option("--json", "Output daemon response as JSON")
      .action(async (alias, opts) => {
        try {
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const resp = await sendDaemonRequest(projectRoot, {
            type: "launch_group",
            alias,
            instance: opts.instance || "",
            internal_only: true,
            dry_run: opts.dryRun === true,
            ...collectHostLaunchRequestContext(),
            ...collectTmuxLaunchRequestContext(),
          });
          if (opts.json) {
            console.log(JSON.stringify(resp?.data || {}, null, 2));
            return;
          }
          const reply = resp?.data?.reply || "Group run requested";
          console.log(reply);
          if (resp?.data?.group?.ok === false) {
            process.exitCode = 1;
          }
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    group
      .command("status")
      .description("Show group runtime status (single group or list)")
      .argument("[groupId]", "Group ID (optional)")
      .option("--json", "Output daemon response as JSON")
      .action(async (groupId, opts) => {
        try {
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const resp = await sendDaemonRequest(projectRoot, {
            type: "group_status",
            group_id: groupId || "",
          });
          if (opts.json) {
            console.log(JSON.stringify(resp?.data || {}, null, 2));
            return;
          }
          const reply = resp?.data?.reply || "Group status requested";
          console.log(reply);
          const group = resp?.data?.group || {};
          if (groupId && group?.group) {
            console.log(JSON.stringify(group.group, null, 2));
          } else if (!groupId && Array.isArray(group?.groups)) {
            group.groups.forEach((item) => {
              console.log(`- ${item.group_id} [${item.status}] ${item.template_alias} active=${item.members_active}/${item.members_total}`);
            });
          }
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    group
      .command("diagram")
      .description("Render group diagram from template alias or group runtime ID")
      .argument("<target>", "Template alias or group ID")
      .option("--ascii", "Render ASCII diagram (default)")
      .option("--mermaid", "Render Mermaid flowchart")
      .option("--json", "Output daemon response as JSON")
      .action(async (target, opts) => {
        try {
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const format = opts.mermaid ? "mermaid" : "ascii";
          const resp = await sendDaemonRequest(projectRoot, {
            type: "group_diagram",
            alias: target,
            group_id: target,
            format,
          });
          if (opts.json) {
            console.log(JSON.stringify(resp?.data || {}, null, 2));
            return;
          }
          const reply = resp?.data?.reply || "Group diagram requested";
          console.log(reply);
          if (resp?.data?.group?.diagram) {
            console.log(resp.data.group.diagram);
          }
          if (resp?.data?.group?.ok === false) {
            process.exitCode = 1;
          }
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    group
      .command("stop")
      .description("Stop a running group instance")
      .argument("<groupId>", "Group ID")
      .option("--json", "Output daemon response as JSON")
      .action(async (groupId, opts) => {
        try {
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const resp = await sendDaemonRequest(projectRoot, {
            type: "stop_group",
            group_id: groupId,
          });
          if (opts.json) {
            console.log(JSON.stringify(resp?.data || {}, null, 2));
            return;
          }
          const reply = resp?.data?.reply || "Group stop requested";
          console.log(reply);
          if (resp?.data?.group?.ok === false) {
            process.exitCode = 1;
          }
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    const online = program.command("online").description("ufoo online helpers");
    online
      .command("server")
      .description("Start ufoo-online relay server")
      .option("--port <port>", "Listen port", "8787")
      .option("--host <host>", "Listen host", "127.0.0.1")
      .option("--token-file <path>", "Token file for auth validation")
      .option("--idle-timeout <ms>", "Idle timeout in ms", "30000")
      .option("--insecure", "Allow any token (dev only)")
      .option("--tls-cert <path>", "TLS certificate file")
      .option("--tls-key <path>", "TLS private key file")
      .option("--web-dir <dir>", "Optional static directory to serve the Web/Mobile remote PWA")
      .action(async (opts) => {
        try {
          await runOnlineCommand("server", { opts }, {
            mode: "commander",
            onlineAuthHeaders,
            projectRoot: process.cwd(),
          });
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });
    online
      .command("token")
      .description("Generate and store a ufoo-online token")
      .argument("<subscriber>", "Subscriber ID (e.g., claude-code:abc123)")
      .option("--nickname <name>", "Nickname for this agent")
      .option("--server <url>", "Online server URL", "https://online.ufoo.dev")
      .option("--file <path>", "Tokens file path")
      .action(async (subscriber, opts) => {
        try {
          await runOnlineCommand("token", { subscriber, opts }, {
            mode: "commander",
            onlineAuthHeaders,
            projectRoot: process.cwd(),
          });
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    online
      .command("room")
      .description("Manage online rooms (HTTP)")
      .argument("<action>", "create|list")
      .option("--server <url>", "Online server base URL (default: https://online.ufoo.dev)")
      .option("--auth-token <token>", "Bearer token for HTTP auth (token or token_hash)")
      .option("--token-file <path>", "Token file path for auth lookup")
      .option("--subscriber <id>", "Subscriber ID to resolve token")
      .option("--nickname <name>", "Nickname to resolve token")
      .option("--name <room>", "Room name (optional)")
      .option("--type <type>", "Room type (public|private)")
      .option("--password <pwd>", "Room password (private only)")
      .option("--created-by <name>", "Room creator nickname metadata")
      .action(async (action, opts) => {
        try {
          await runOnlineCommand("room", { action, opts }, {
            mode: "commander",
            onlineAuthHeaders,
            projectRoot: process.cwd(),
          });
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    online
      .command("channel")
      .description("Manage online channels (HTTP)")
      .argument("<action>", "create|list")
      .option("--server <url>", "Online server base URL (default: https://online.ufoo.dev)")
      .option("--auth-token <token>", "Bearer token for HTTP auth (token or token_hash)")
      .option("--token-file <path>", "Token file path for auth lookup")
      .option("--subscriber <id>", "Subscriber ID to resolve token")
      .option("--nickname <name>", "Nickname to resolve token")
      .option("--name <name>", "Channel name (unique)")
      .option("--type <type>", "Channel type (world|public)")
      .option("--created-by <name>", "Channel creator nickname metadata")
      .action(async (action, opts) => {
        try {
          await runOnlineCommand("channel", { action, opts }, {
            mode: "commander",
            onlineAuthHeaders,
            projectRoot: process.cwd(),
          });
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    online
      .command("connect")
      .description("Connect to ufoo-online relay (long-running)")
      .requiredOption("--nickname <name>", "Agent nickname")
      .option("--url <url>", "WebSocket URL", "wss://online.ufoo.dev/ufoo/online")
      .option("--subscriber <id>", "Subscriber ID (auto-generated if omitted)")
      .option("--token <tok>", "Auth token")
      .option("--token-hash <hash>", "Auth token hash")
      .option("--token-file <path>", "Token file path")
      .option("--world <name>", "World name", "default")
      .option("--ping-ms <ms>", "Keepalive ping interval (ms)")
      .option("--join <channel>", "Join channel after connect")
      .option("--room <room>", "Join private room (enables bus/decisions/wake sync)")
      .option("--room-password <pwd>", "Room password")
      .option("--interval <ms>", "Bus sync poll interval in ms", "1500")
      .option("--allow-insecure-ws", "Allow ws:// to non-localhost (insecure)")
      .option("--trust-remote", "Trust all private-room members for bus/decisions/wake sync")
      .option("--allow-from <subscriberId>", "Allow bus/decisions/wake from subscriber ID (repeatable)", collectOption)
      .action(async (opts) => {
        try {
          await runOnlineCommand("connect", { opts }, {
            mode: "commander",
            onlineAuthHeaders,
            projectRoot: process.cwd(),
          });
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    online
      .command("send")
      .description("Send a message to a channel or room via outbox")
      .requiredOption("--nickname <name>", "Agent nickname (must match a running connect)")
      .requiredOption("--text <message>", "Message text")
      .option("--channel <name>", "Target channel")
      .option("--room <id>", "Target room")
      .action(async (opts) => {
        try {
          await runOnlineCommand("send", { opts }, {
            mode: "commander",
            onlineAuthHeaders,
            projectRoot: process.cwd(),
          });
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    online
      .command("inbox")
      .description("View ufoo-online inbox for a nickname")
      .argument("<nickname>", "Agent nickname")
      .option("--clear", "Clear the inbox")
      .option("--unread", "Show unread messages only")
      .action(async (nickname, opts) => {
        try {
          await runOnlineCommand("inbox", { nickname, opts }, {
            mode: "commander",
            onlineAuthHeaders,
            projectRoot: process.cwd(),
          });
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      });

    const registerRemoteSubcommands = (parentCmd) => {
      parentCmd
        .command("status")
        .description("Show remote E2EE access status, device identity, and paired devices")
        .option("--all", "Include revoked devices")
        .option("--json", "Output JSON")
        .option("--remote-dir <path>", "Override ~/.ufoo/remote directory")
        .action(async (opts) => {
          try {
            await runOnlineCommand("remote", { action: "status", opts }, { mode: "commander" });
          } catch (err) {
            console.error(err.message || String(err));
            process.exitCode = 1;
          }
        });
      parentCmd
        .command("pair")
        .description("Generate a one-time E2EE pairing code and QR code for Web/Mobile remote access")
        .option("--relay <url>", "ufoo-online WebSocket relay URL")
        .option("--web-url <url>", "Web/PWA client base URL for QR deep links")
        .option("--token <tok>", "Optional relay auth token")
        .option("--ttl <seconds>", "Pairing code TTL in seconds", "300")
        .option("--allow-insecure-ws", "Allow ws:// to non-localhost (LAN dev)")
        .option("--no-wait", "Exit immediately after printing pairing code without waiting")
        .option("--json", "Output JSON")
        .option("--remote-dir <path>", "Override ~/.ufoo/remote directory")
        .action(async (opts) => {
          try {
            await runOnlineCommand("remote", { action: "pair", opts }, { mode: "commander" });
          } catch (err) {
            console.error(err.message || String(err));
            process.exitCode = 1;
          }
        });
      parentCmd
        .command("devices")
        .description("List paired remote Web/Mobile devices")
        .option("--all", "Include revoked devices")
        .option("--json", "Output JSON")
        .option("--remote-dir <path>", "Override ~/.ufoo/remote directory")
        .action(async (opts) => {
          try {
            await runOnlineCommand("remote", { action: "devices", opts }, { mode: "commander" });
          } catch (err) {
            console.error(err.message || String(err));
            process.exitCode = 1;
          }
        });
      parentCmd
        .command("revoke")
        .description("Revoke a paired remote device by client ID")
        .argument("<client-id>", "Paired client ID to revoke")
        .option("--json", "Output JSON")
        .option("--remote-dir <path>", "Override ~/.ufoo/remote directory")
        .action(async (clientId, opts) => {
          try {
            await runOnlineCommand("remote", { action: "revoke", target: clientId, opts }, { mode: "commander" });
          } catch (err) {
            console.error(err.message || String(err));
            process.exitCode = 1;
          }
        });
      parentCmd
        .command("enable")
        .description("Enable outbound remote access relay in ~/.ufoo/remote/config.json")
        .option("--relay <url>", "ufoo-online WebSocket relay URL")
        .option("--web-url <url>", "Web/PWA client base URL")
        .option("--token <tok>", "Optional relay auth token")
        .option("--allow-insecure-ws", "Allow ws:// to non-localhost (LAN dev)")
        .option("--json", "Output JSON")
        .option("--remote-dir <path>", "Override ~/.ufoo/remote directory")
        .action(async (opts) => {
          try {
            await runOnlineCommand("remote", { action: "enable", opts }, { mode: "commander" });
          } catch (err) {
            console.error(err.message || String(err));
            process.exitCode = 1;
          }
        });
      parentCmd
        .command("disable")
        .description("Disable outbound remote access relay")
        .option("--json", "Output JSON")
        .option("--remote-dir <path>", "Override ~/.ufoo/remote directory")
        .action(async (opts) => {
          try {
            await runOnlineCommand("remote", { action: "disable", opts }, { mode: "commander" });
          } catch (err) {
            console.error(err.message || String(err));
            process.exitCode = 1;
          }
        });
    };

    const onlineRemote = online.command("remote").description("Manage E2EE remote Web/Mobile device pairing");
    registerRemoteSubcommands(onlineRemote);

    const remoteTop = program.command("remote").description("Manage E2EE remote Web/Mobile device pairing");
    registerRemoteSubcommands(remoteTop);

    const bus = program.command("bus").description("Project bus commands");
    bus
      .command("deliveries")
      .description("Inspect native receipts or explicitly resolve an uncertain delivery")
      .argument("<subscriber>", "Subscriber ID")
      .argument("[receipt-id]", "Uncertain receipt ID")
      .argument("[resolution]", "accepted|retry (retry can duplicate already accepted work)")
      .action(async (subscriber, id, resolution) => {
        const EventBus = require("../../coordination/bus");
        try {
          await runBusCoreCommand(new EventBus(process.cwd()), "deliveries", [subscriber, id, resolution].filter(Boolean));
        } catch (error) {
          console.error(error.message);
          process.exitCode = 1;
        }
      });
    bus
      .command("alert")
      .description("Start/stop background notification daemon")
      .argument("<subscriber>", "Subscriber ID (e.g., claude-code:abc123)")
      .argument("[interval]", "Poll interval in seconds", "2")
      .option("--notify", "Enable macOS Notification Center")
      .option("--daemon", "Run in background")
      .option("--stop", "Stop running alert for this subscriber")
      .option("--no-title", "Disable terminal title badge")
      .option("--no-bell", "Disable terminal bell")
      .allowUnknownOption(true)
      .action((subscriber, interval, opts) => {
        const EventBus = require("../../coordination/bus");
        const eventBus = new EventBus(process.cwd());
        const parsedInterval = parseInt(interval, 10);
        eventBus
          .alert(subscriber, Number.isFinite(parsedInterval) ? parsedInterval : 2, {
            notify: opts.notify,
            daemon: opts.daemon,
            stop: opts.stop,
            title: opts.title !== false,
            bell: opts.bell !== false,
          })
          .catch((err) => {
            console.error(err.message);
            process.exitCode = 1;
          });
      });
    bus
      .command("listen")
      .description("Foreground listener for incoming messages")
      .argument("[subscriber]", "Subscriber ID")
      .option("--from-beginning", "Print existing queued messages first")
      .option("--reset", "Truncate pending queue before listening")
      .option("--auto-join", "Auto-join bus to get subscriber ID")
      .action((subscriber, opts) => {
        const EventBus = require("../../coordination/bus");
        const eventBus = new EventBus(process.cwd());
        eventBus
          .listen(subscriber, {
            fromBeginning: opts.fromBeginning,
            reset: opts.reset,
            autoJoin: opts.autoJoin,
          })
          .catch((err) => {
            console.error(err.message);
            process.exitCode = 1;
          });
      });
    bus
      .command("wait")
      .description("Authenticated exit-on-message waiter for external sessions (e.g. Antigravity)")
      .argument("[subscriber]", "Subscriber ID (defaults to token file or UFOO_SUBSCRIBER_ID)")
      .option("--token-file <path>", "Path to 0600 scoped wait token file from register_agent")
      .option("--after-seq <seq>", "Only return messages with seq greater than this cursor", "0")
      .option("--timeout <seconds>", "0 waits until message/invalidation; positive seconds sets bounded timeout", "0")
      .option("--limit <count>", "Max messages per batch (1-100)", "50")
      .option("--replace", "Cooperatively replace an existing listener lease for this subscriber/client instance")
      .option("--json", "Print structured JSON output")
      .option("--local", "Run authenticated wait directly against local project state without IPC socket")
      .option("--project <path>", "Override project root")
      .action(async (subscriber, opts) => {
        const EventBus = require("../../coordination/bus");
        const projectRoot = opts.project ? path.resolve(opts.project) : process.cwd();
        const eventBus = new EventBus(projectRoot);
        const args = [];
        if (subscriber) args.push(subscriber);
        if (opts.tokenFile) args.push("--token-file", String(opts.tokenFile));
        if (opts.afterSeq !== undefined) args.push("--after-seq", String(opts.afterSeq));
        if (opts.timeout !== undefined) args.push("--timeout", String(opts.timeout));
        if (opts.limit !== undefined) args.push("--limit", String(opts.limit));
        if (opts.replace) args.push("--replace");
        if (opts.json) args.push("--json");
        if (opts.local) args.push("--local");
        if (opts.project) args.push("--project", projectRoot);
        try {
          await runBusCoreCommand(eventBus, "wait", args);
        } catch (err) {
          console.error(err.message);
          process.exitCode = Number.isInteger(err?.exit_code) ? err.exit_code : 1;
        }
      });
    bus
      .command("status")
      .description("Show project event bus status")
      .option("--json", "Print read-only structured status JSON")
      .action(async (opts) => {
        const EventBus = require("../../coordination/bus");
        const eventBus = new EventBus(process.cwd());
        try {
          await runBusCoreCommand(eventBus, "status", opts.json ? ["--json"] : []);
        } catch (err) {
          console.error(err.message);
          process.exitCode = 1;
        }
      });
    bus
      .command("orphans")
      .description("List non-empty queues belonging to inactive, expired, or superseded subscribers")
      .option("--json", "Output JSON")
      .action(async (opts) => {
        const EventBus = require("../../coordination/bus");
        const eventBus = new EventBus(process.cwd());
        try {
          await runBusCoreCommand(eventBus, "orphans", opts.json ? ["--json"] : []);
        } catch (err) {
          console.error(err.message);
          process.exitCode = 1;
        }
      });
    bus
      .command("drain")
      .description("Explicitly drain pending messages from an inactive/superseded subscriber queue to an active subscriber")
      .argument("<from-subscriber>", "Inactive or superseded source subscriber ID")
      .argument("<to-subscriber>", "Active destination subscriber ID")
      .option("--json", "Output JSON")
      .action(async (fromSub, toSub, opts) => {
        const EventBus = require("../../coordination/bus");
        const eventBus = new EventBus(process.cwd());
        try {
          await runBusCoreCommand(eventBus, "drain", [fromSub, toSub, ...(opts.json ? ["--json"] : [])]);
        } catch (err) {
          console.error(err.message);
          process.exitCode = 1;
        }
      });
    bus
      .command("poll")
      .description("Check once, or stream pending messages for an opt-in background task")
      .argument("[subscriber]", "Subscriber ID (defaults to UFOO_SUBSCRIBER_ID)")
      .option("--ack", "Acknowledge after a one-shot check")
      .option("--auto-ack", "Alias for --ack")
      .option("--follow", "Continuously emit newly observed pending events")
      .option("--interval <seconds>", "Follow interval in seconds")
      .action(async (subscriber, opts) => {
        const EventBus = require("../../coordination/bus");
        const eventBus = new EventBus(process.cwd());
        const args = [];
        if (subscriber) args.push(subscriber);
        if (opts.ack) args.push("--ack");
        if (opts.autoAck) args.push("--auto-ack");
        if (opts.follow) args.push("--follow");
        if (opts.interval !== undefined) args.push("--interval", String(opts.interval));

        try {
          await runBusCoreCommand(eventBus, "poll", args);
        } catch (err) {
          console.error(err.message);
          process.exitCode = 1;
        }
      });
    bus
      .command("ack")
      .description("Acknowledge pending messages")
      .argument("<subscriber>", "Subscriber ID")
      .option("--through <seq>", "Acknowledge only through this displayed sequence")
      .action(async (subscriber, opts) => {
        const EventBus = require("../../coordination/bus");
        const eventBus = new EventBus(process.cwd());
        const args = [subscriber];
        if (opts.through !== undefined) args.push("--through", String(opts.through));

        try {
          await runBusCoreCommand(eventBus, "ack", args);
        } catch (err) {
          console.error(err.message);
          process.exitCode = 1;
        }
      });
    bus
      .command("inject")
      .description("Inject explicit raw prompt text into an agent terminal")
      .argument("<subscriber>", "Subscriber ID to inject into")
      .argument("<text...>", "Prompt text to inject")
      .action((subscriber, text) => {
        const EventBus = require("../../coordination/bus");
        const eventBus = new EventBus(process.cwd());
        (async () => {
          try {
            await eventBus.inject(subscriber, text.join(" "));
          } catch (err) {
            console.error(err.message);
            process.exitCode = 1;
          }
        })();
      });
    bus
      .command("wake")
      .description("Send a notify-only wake event without injecting prompt text")
      .argument("<target>", "Subscriber ID or nickname")
      .option("--reason <reason>", "Wake reason")
      .option("--no-shake", "Disable window shake")
      .action((target, opts) => {
        const EventBus = require("../../coordination/bus");
        const eventBus = new EventBus(process.cwd());
        (async () => {
          try {
            await eventBus.wake(target, { reason: opts.reason || "remote", shake: opts.shake !== false });
          } catch (err) {
            console.error(err.message || String(err));
            process.exitCode = 1;
          }
        })();
      });
    bus
      .command("activate")
      .description("Activate (focus) the terminal/tmux window of an agent")
      .argument("<agent-id>", "Agent ID or nickname to activate")
      .action((agentId) => {
        const AgentActivator = require("../../coordination/bus/activate");
        const activator = new AgentActivator(process.cwd());
        (async () => {
          try {
            await activator.activate(agentId);
          } catch (err) {
            console.error(err.message);
            process.exitCode = 1;
          }
        })();
      });
    bus
      .command("run", { isDefault: true })
      .description("Run bus commands (join, check, send, status, etc.)")
      .allowUnknownOption(true)
      .argument("<args...>", "Arguments passed to bus module")
      .action(async (args) => {
        const EventBus = require("../../coordination/bus");
        const eventBus = new EventBus(process.cwd());
        const cmd = args[0];
        const cmdArgs = args.slice(1);

        try {
          const result = await runBusCoreCommand(eventBus, cmd, cmdArgs);
          if (result && result.subscriber) console.log(result.subscriber);
        } catch (err) {
          console.error(err.message);
          process.exitCode = 1;
        }
      });

    program
      .command("ctx")
      .description("Project context commands (doctor|lint|decisions|sync)")
      .argument("[subcmd]", "Subcommand (doctor|lint|decisions|sync)", "doctor")
      .allowUnknownOption(true)
      .argument("[subargs...]", "Subcommand args")
      .action(async (subcmd, subargs = []) => {
        const cwd = process.cwd();

        try {
          await runCtxCommand(subcmd, subargs, {
            cwd,
            allowIndexNew: true,
            updateDecisionIndexPaths: true,
          });
        } catch (err) {
          if (err && err.code === "UFOO_CTX_UNKNOWN") {
            console.error(chalk.red(err.message));
          } else {
            console.error(chalk.red(`Error: ${err.message}`));
          }
          process.exitCode = 1;
        }
      });

    program.command("trace").description("Inspect agent task, tool, report, queue and context events")
      .argument("[task-id]", "Delegated task ID or parent taskRunId")
      .option("--task <id>", "Filter task")
      .option("--agent <id>", "Filter subscriber ID or nickname")
      .option("--session <id>", "Filter runtime session")
      .option("--project <path>", "Project root (defaults to cwd)")
      .option("--since <time>", "ISO timestamp lower bound")
      .option("--limit <n>", "Maximum events (default: 200, follow: 2000)")
      .option("--offset <n>", "Oldest-first pagination offset; default shows newest events")
      .option("--details", "Include redacted arguments and results")
      .option("--json", "JSON output; with --follow emits JSONL")
      .option("--follow", "Observe new local events without model calls")
      .action((taskId, opts) => require("./traceCommands").runTraceCommand(taskId, opts));

    program.command("metrics").description("Summarize observed agent performance without model calls")
      .argument("[task-id]", "Delegated task ID or parent taskRunId")
      .option("--reviews", "Show local change review pilot totals without identifiers or source text")
      .option("--harness", "Show ufoo and ucode tasks, delivery and history reads")
      .option("--follow", "Follow changes to --harness locally without model calls")
      .option("--task <id>", "Filter task")
      .option("--agent <id>", "Filter subscriber ID or nickname")
      .option("--session <id>", "Filter runtime session")
      .option("--project <path>", "Project root (defaults to cwd)")
      .option("--since <time>", "Include runs starting at or after ISO timestamp")
      .option("--until <time>", "Include runs starting before ISO timestamp")
      .option("--provider <name>", "Filter observed model provider")
      .option("--model <name>", "Filter observed model")
      .option("--limit <n>", "Recent run records to return (default: 20; maximum: 100)")
      .option("--baseline <path>", "Compare with a saved metrics JSON report")
      .option("--json", "Export a performance report")
      .action((taskId, opts) => require("./metricsCommands").runMetricsCommand(taskId, opts));

    program
      .command("setup")
      .description("Interactive installation wizard for optional ufoo components (including ufoo Browser)")
      .option("--browser <choice>", "Explicitly choose browser setup (install|skip)")
      .option("--dev", "Register developer unpacked extension mode")
      .option("--source <path>", "Local component source directory")
      .option("--tarball <path>", "Component tarball path or URL")
      .option("--sha256 <digest>", "Expected sha256 digest for component tarball")
      .option("--no-open", "Do not open Chrome Web Store automatically")
      .option("-y, --yes", "Non-interactive defaults (does not auto-enable browser)")
      .option("--json", "Output JSON")
      .action(async (opts) => {
        const res = await require("./setupCommands").runSetupCommand(opts);
        if (res && res.exitCode) process.exitCode = res.exitCode;
      });

    program
      .command("browser")
      .description("Manage optional ufoo Browser extension and runtime (install|status|doctor|enable|disable|update|uninstall)")
      .argument("[subcmd]", "Subcommand (install|status|doctor|enable|disable|update|uninstall)", "status")
      .argument("[subargs...]", "Subcommand arguments")
      .option("--dev", "Use unpacked developer extension mode")
      .option("--source <path>", "Local component source directory")
      .option("--tarball <path>", "Component tarball path or URL")
      .option("--sha256 <digest>", "Expected sha256 digest for component tarball")
      .option("--no-open", "Do not open Chrome Web Store automatically")
      .option("--no-repair", "Do not repair native host paths during doctor")
      .option("--json", "Output JSON")
      .action(async (subcmd, subargs, opts) => {
        const code = await require("./browserCommands").runBrowserCommand(subcmd, subargs, opts);
        if (code) process.exitCode = code;
      });

    program
      .command("mac")
      .description("Manage macOS app automation, Agent Mouse HUD, and TCC permissions (status|doctor|permissions|enable|disable|hud|stop)")
      .argument("[subcmd]", "Subcommand (status|doctor|permissions|enable|disable|hud|stop)", "status")
      .argument("[subargs...]", "Subcommand arguments")
      .option("--no-open", "Do not open System Settings automatically when checking permissions")
      .option("--json", "Output JSON")
      .action(async (subcmd, subargs, opts) => {
        const code = await require("./macCommands").runMacCommand(subcmd, subargs, opts);
        if (code) process.exitCode = code;
      });

    const history = program.command("history").description("Agent input history timeline");
    history
      .command("build")
      .description("Build unified input timeline (incremental by default)")
      .option("--force", "Full rebuild (ignore watermark)")
      .action((opts) => {
        const { buildTimeline } = require("../../coordination/history/inputTimeline");
        const result = buildTimeline(process.cwd(), { force: opts.force === true });
        console.log(`Timeline: ${result.count} total, ${result.newCount} new → ${result.file}`);
      });
    history
      .command("show")
      .description("Show recent timeline entries")
      .argument("[limit]", "Number of entries to show", "50")
      .action((limit) => {
        const { showTimeline } = require("../../coordination/history/inputTimeline");
        showTimeline(process.cwd(), parseInt(limit, 10) || 50);
      });
    history
      .command("prompt")
      .description("Render timeline as injectable prompt context")
      .argument("[limit]", "Number of entries to include", "30")
      .action((limit) => {
        const { renderTimelineForPrompt } = require("../../coordination/history/inputTimeline");
        const text = renderTimelineForPrompt(process.cwd(), parseInt(limit, 10) || 30);
        if (text) {
          console.log(text);
        } else {
          console.log("No timeline data. Run `ufoo history build` first.");
        }
      });

    program.addHelpText(
      "after",
      `\nOther entry points:\n  ufoo -g      Open the global workspace\n  ufoo app     Open the desktop app\n  ufoo acp     Start the ACP server over stdio\n\nNotes:\n  - If 'ufoo' isn't in PATH, run it via ${chalk.cyan(
        "./bin/ufoo.js"
      )} (repo) or install globally via npm.\n  - For bus notifications inside Codex, prefer ${chalk.cyan(
        "ufoo bus alert"
      )} / ${chalk.cyan("ufoo bus listen")} (no IME issues).\n`
    );

    // 检查是否是 --version 或 -V 参数
    if (argv.includes("--version") || argv.includes("-V")) {
      const { showUfooBanner } = require("../../ui/format/banner");
      showUfooBanner({ version: pkg.version });
      return;
    }

    await program.parseAsync(argv);
    return;
  }

  // Dependency-free fallback parser (good for local testing without npm install).
  const cmd = argv[2] || "";
  const rest = argv.slice(3);
  const repoRoot = getPackageRoot();

  const help = () => {
    console.log(`ufoo ${pkg.version}`);
    console.log("");
    console.log("Usage:");
    console.log("  ufoo doctor");
    console.log("  ufoo setup [--browser=install|skip] [--dev] [--json]");
    console.log("  ufoo browser <install|status|doctor|enable|disable|update|uninstall> [--dev] [--json]");
    console.log("  ufoo mac <status|doctor|permissions|enable|disable|hud|stop> [--json]");
    console.log("  ufoo status");
    console.log("  ufoo daemon --start|--stop|--status");
    console.log("  ufoo -g");
    console.log("  ufoo chat [-g]");
    console.log("  ufoo project list [--json]");
    console.log("  ufoo project prune [--apply] [--json]");
    console.log("  ufoo project current [--json]");
    console.log("  ufoo project switch <index|path>");
    console.log("  ufoo resume [nickname]");
    console.log("  ufoo recover [list [target] | run <target>] [--json]");
    console.log("  ufoo report <start|progress|done|error|list> [message] [--task <id>] [--agent <id>]");
    console.log("  ufoo ucode [doctor|prepare|build] [--skip-install]");
    console.log("  ufoo init [--targets <list>] [--project <dir>]");
    console.log("  ufoo skills list [--optional]");
    console.log("  ufoo skills install <name|all> [--target <dir> | --codex | --agents]");
    console.log("  ufoo group templates [list|ls] [--json]");
    console.log("  ufoo group template <list|show|validate|new> [target] [--from <builtin>] [--global] [--force] [--json]");
    console.log("  ufoo group run <alias> [--instance <name>] [--dry-run] [--json]");
    console.log("  ufoo group status [groupId] [--json]");
    console.log("  ufoo group diagram <alias|groupId> [--ascii|--mermaid] [--json]");
    console.log("  ufoo group stop <groupId> [--json]");
    console.log("  ufoo solo list [--json]");
    console.log("  ufoo solo run <profile> [--agent <codex|claude|ucode|agy|grok>] [--nickname <name>] [--scope <inplace|window>]");
    console.log("  ufoo online server [--port 8787] [--host 127.0.0.1] [--token-file <path>]");
    console.log("  ufoo online token <subscriber> [--nickname <name>] [--server <url>] [--file <path>]");
    console.log("  ufoo online room create [--name <room>] --type public|private [--password <pwd>] [--created-by <name>] [--server <url>]");
    console.log("  ufoo online room list [--server <url>]");
    console.log("  ufoo online channel create --name <name> [--type world|public] [--created-by <name>] [--server <url>]");
    console.log("  ufoo online channel list [--server <url>]");
    console.log("  ufoo online connect --nickname <name> [--join <ch>] [--room <id> --room-password <pwd>] [...]");
    console.log("  ufoo online send --nickname <name> --text <msg> [--channel <ch>] [--room <id>]");
    console.log("  ufoo online inbox <nickname> [--clear] [--unread]");
    console.log("  ufoo remote <status|pair|devices|revoke|enable|disable> [--relay <url>] [--json]");
    console.log("  ufoo online remote <status|pair|devices|revoke|enable|disable> [--relay <url>] [--json]");
    console.log("  ufoo bus join <session> <agent-type> [nickname] --wake-url <url> --wake-key-file <path> [--wake-adapter bearer-json]");
    console.log("  ufoo bus wake <target> [--reason <reason>] [--no-shake]");
    console.log("  ufoo bus poll [subscriber] [--ack | --follow --interval <seconds>]");
    console.log("  ufoo bus ack <subscriber> [--through <seq>]");
    console.log("  ufoo bus <args...>    (JS bus implementation)");
    console.log("  ufoo ctx <subcmd> ... (doctor|lint|decisions|sync)");
    console.log("  ufoo history <build|show|prompt> [limit]");
    console.log("  ufoo trace [task-id] [--agent <id>] [--project <dir>] [--json] [--follow] [--details]");
    console.log("");
    console.log("Notes:");
    console.log("  - For Codex notifications, use ufoo bus alert / ufoo bus listen");
  };

  if (cmd === "" || cmd === "--help" || cmd === "-h") {
    help();
    return;
  }

  if (cmd === "--version" || cmd === "-V") {
    const { showUfooBanner } = require("../../ui/format/banner");
    showUfooBanner({ version: pkg.version });
    return;
  }

  if (cmd === "doctor") {
    const RepoDoctor = require("./features/doctor");
    const doctor = new RepoDoctor(repoRoot);
    const ok = doctor.run();
    if (!ok) process.exitCode = 1;
    return;
  }
  if (cmd === "status") {
    const StatusDisplay = require("../../coordination/status");
    const status = new StatusDisplay(process.cwd());
    status.show().catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
    return;
  }
  if (cmd === "daemon") {
    run(resolveNodeExecutable(), [path.join(repoRoot, "bin", "ufoo.js"), "daemon", ...rest]);
    return;
  }
  if (cmd === "chat") {
    const chatArgs = ["chat"];
    if (rest.includes("-g") || rest.includes("--global")) {
      chatArgs.push("-g");
    }
    run(resolveNodeExecutable(), [path.join(repoRoot, "bin", "ufoo.js"), ...chatArgs]);
    return;
  }
  if (cmd === "mcp") {
    const mcpArgs = ["mcp", ...rest];
    run(resolveNodeExecutable(), [path.join(repoRoot, "bin", "ufoo.js"), ...mcpArgs]);
    return;
  }
  if (cmd === "project") {
    const sub = String(rest[0] || "list").trim().toLowerCase();
    const outputJson = rest.includes("--json");
    process.exitCode = runProjectCommand({
      subcommand: sub,
      outputJson,
      apply: rest.includes("--apply"),
      cwd: process.cwd(),
    });
    return;
  }
  if (cmd === "resume") {
    const nickname = rest[0] || "";
    (async () => {
      try {
        const projectRoot = process.cwd();
        await ensureDaemonRunning(projectRoot);
        const resp = await sendDaemonRequest(projectRoot, {
          type: "resume_agents",
          target: nickname,
        });
        const reply = resp?.data?.reply || "Resume requested";
        console.log(reply);
      } catch (err) {
        console.error(err.message || String(err));
        process.exitCode = 1;
      }
    })();
    return;
  }
  if (cmd === "recover") {
    const first = rest[0] || "";
    const action = first && !first.startsWith("--") ? first.toLowerCase() : "list";
    const targetIdx = first && !first.startsWith("--") ? 1 : 0;
    const target = rest[targetIdx] && !rest[targetIdx].startsWith("--") ? rest[targetIdx] : "";
    const outputJson = rest.includes("--json");
    (async () => {
      try {
        const projectRoot = process.cwd();
        await ensureDaemonRunning(projectRoot);

        if (action === "list") {
          const resp = await sendDaemonRequest(projectRoot, {
            type: "list_recoverable_agents",
            target,
          });
          const result = resp?.data?.recoverable || { recoverable: [], skipped: [] };
          if (outputJson) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          const recoverable = result.recoverable || [];
          console.log(resp?.data?.reply || `Found ${recoverable.length} recoverable agent(s)`);
          recoverable.forEach((item) => {
            const nickname = item.nickname ? ` (${item.nickname})` : "";
            const meta = item.launchMode ? ` [${item.agent}/${item.launchMode}]` : ` [${item.agent}]`;
            console.log(`  - ${item.id}${nickname}${meta}`);
          });
          return;
        }

        if (action === "run") {
          if (!target) {
            console.error("recover run requires <target>");
            process.exitCode = 1;
            return;
          }
          const resp = await sendDaemonRequest(projectRoot, {
            type: "resume_agents",
            target,
          });
          const reply = resp?.data?.reply || "Recover requested";
          console.log(reply);
          return;
        }

        console.error("recover action must be list|run");
        process.exitCode = 1;
      } catch (err) {
        console.error(err.message || String(err));
        process.exitCode = 1;
      }
    })();
    return;
  }
  if (cmd === "trace") {
    const value = name => { const i = rest.indexOf(`--${name}`); return i < 0 ? undefined : rest[i + 1]; };
    const task = rest[0]?.startsWith("--") ? "" : rest[0];
    try { require("./traceCommands").runTraceCommand(task, {
      task: value("task"), agent: value("agent"), session: value("session"), project: value("project"), since: value("since"),
      limit: value("limit"), offset: value("offset"), json: rest.includes("--json"), follow: rest.includes("--follow"), details: rest.includes("--details"),
    }); } catch (error) { console.error(error.message); process.exitCode = 1; }
    return;
  }
  if (cmd === "report") {
    const action = String(rest[0] || "").toLowerCase();
    const normalized = normalizeReportPhase(action);
    const { listReports } = require("../../coordination/report/store");

    if (action === "list") {
      const agentIdx = rest.indexOf("--agent");
      const numIdx = rest.indexOf("--num");
      const nIdx = rest.indexOf("-n");
      const json = rest.includes("--json");
      const agent = agentIdx !== -1 ? (rest[agentIdx + 1] || "") : "";
      const numRaw = numIdx !== -1
        ? rest[numIdx + 1]
        : (nIdx !== -1 ? rest[nIdx + 1] : "20");
      try {
        const rows = listReports(process.cwd(), { agent, num: parseInt(numRaw, 10) });
        if (json) {
          console.log(JSON.stringify(rows, null, 2));
          return;
        }
        console.log(`=== Reports (${rows.length} shown) ===`);
        rows.forEach((row) => {
          const detail = row.phase === "error"
            ? (row.error || row.summary || row.message || row.task_id)
            : (row.summary || row.message || row.task_id);
          console.log(`${row.ts || "-"} [${row.phase}] ${row.agent_id || "unknown-agent"} ${row.task_id || ""} ${detail}`);
        });
        if (rows.length === 0) console.log("No reports found.");
      } catch (err) {
        console.error(err.message || String(err));
        process.exitCode = 1;
      }
      return;
    }

    if (!normalized) {
      console.error("report action must be start|progress|done|error|list");
      process.exitCode = 1;
      return;
    }

    const getOpt = (name, fallback = "") => {
      const idx = rest.indexOf(name);
      if (idx === -1 || idx + 1 >= rest.length) return fallback;
      const value = rest[idx + 1];
      if (!value || value.startsWith("--")) return fallback;
      return value;
    };

    const isValueToken = (token) =>
      token && !token.startsWith("--") && token !== action;
    const message = rest.slice(1).filter((token, idx, arr) => {
      if (!isValueToken(token)) return false;
      const prev = arr[idx - 1] || "";
      if (
        prev === "--task"
        || prev === "--agent"
        || prev === "--scope"
        || prev === "--controller"
        || prev === "--summary"
        || prev === "--error"
        || prev === "--meta"
        || prev === "--num"
        || prev === "-n"
      ) {
        return false;
      }
      return true;
    }).join(" ").trim();

    let meta = {};
    try {
      meta = parseJsonObject(getOpt("--meta", ""), {});
    } catch (err) {
      console.error(`Invalid --meta: ${err.message}`);
      process.exitCode = 1;
      return;
    }

    const report = {
      phase: normalized,
      task_id: getOpt("--task", ""),
      agent_id: getOpt("--agent", process.env.UFOO_SUBSCRIBER_ID || "unknown-agent"),
      message,
      summary: getOpt("--summary", normalized === "done" ? message : ""),
      error: getOpt("--error", normalized === "error" ? message : ""),
      ok: normalized !== "error",
      source: "cli",
      scope: getOpt("--scope", "public"),
      controller_id: getOpt("--controller", "ufoo-agent"),
      meta,
    };

    (async () => {
      try {
        const resp = await sendAgentReportRequest(process.cwd(), report);
        const out = resp?.data?.report || report;
        printReportOutput(out, rest.includes("--json"), resp?.data?.queued || null);
      } catch (err) {
        console.error(err.message || String(err));
        process.exitCode = 1;
      }
    })();
    return;
  }
  if (cmd === "ucode") {
    const action = String(rest[0] || "doctor").trim().toLowerCase();
    const { inspectUcodeSetup, formatUcodeDoctor, prepareAndInspectUcode } = require("../../code/launcher/ucodeDoctor");
    const { buildUcodeCore } = require("../../code/launcher/ucodeBuild");
    const skipInstall = rest.includes("--skip-install");
    if (action !== "doctor" && action !== "prepare" && action !== "build") {
      console.error("ucode action must be doctor|prepare|build");
      process.exitCode = 1;
      return;
    }
    if (action === "build") {
      try {
        const built = buildUcodeCore({
          projectRoot: process.cwd(),
          installIfMissing: !skipInstall,
          stdio: "inherit",
        });
        console.log("=== ucode build ===");
        console.log(`workspace: ${built.workspaceRoot}`);
        console.log(`core: ${built.coreRoot}`);
        console.log(`dist: ${built.distCliPath}`);
        console.log(`steps: ${built.steps.join(", ")}`);
      } catch (err) {
        console.error(err.message || String(err));
        process.exitCode = 1;
      }
      return;
    }
    const result = action === "prepare"
      ? prepareAndInspectUcode({ projectRoot: process.cwd() })
      : inspectUcodeSetup({ projectRoot: process.cwd() });
    console.log(formatUcodeDoctor(result));
    if (action === "prepare" && result.bootstrapPrepared && result.bootstrapPrepared.file) {
      console.log(`prepared bootstrap: ${result.bootstrapPrepared.file}`);
    }
    return;
  }
  if (cmd === "memory") {
    const sub = rest[0] || "list";
    const args = rest.slice(1).filter((token, index, array) => {
      const prev = array[index - 1] || "";
      if (prev === "--body" || prev === "--body-file" || prev === "--tags" || prev === "--tag" || prev === "--limit" || prev === "--title") {
        return false;
      }
      return !token.startsWith("--");
    });
    const getOpt = (name, fallback = "") => {
      const idx = rest.indexOf(name);
      if (idx === -1 || idx + 1 >= rest.length) return fallback;
      const value = rest[idx + 1];
      if (!value || value.startsWith("--")) return fallback;
      return value;
    };
    process.exitCode = runMemoryCommand({
      subcommand: sub,
      args,
      opts: {
        title: getOpt("--title", ""),
        body: getOpt("--body", ""),
        bodyFile: getOpt("--body-file", ""),
        tags: getOpt("--tags", ""),
        tag: getOpt("--tag", ""),
        limit: getOpt("--limit", ""),
        all: rest.includes("--all"),
        json: rest.includes("--json"),
      },
      cwd: process.cwd(),
    });
    return;
  }
  if (cmd === "init") {
    const UfooInit = require("./features/init");
    const init = new UfooInit(repoRoot);

    const getOpt = (name, def) => {
      const i = rest.indexOf(name);
      if (i === -1) return def;
      if (i + 1 >= rest.length) throw new Error(`Missing value for ${name}`);
      return rest[i + 1];
    };

    const opts = {
      targets: getOpt("--targets", getOpt("--modules", "context")),
      project: getOpt("--project", process.cwd()),
    };

    init.init(opts).catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
    return;
  }
  if (cmd === "skills") {
    const SkillsManager = require("./features/skills");
    const manager = new SkillsManager(repoRoot);
    const sub = rest[0] || "";

    if (sub === "list") {
      const skillsList = manager.list({ optionalOnly: rest.includes("--optional") });
      skillsList.forEach((skill) => console.log(skill));
      return;
    }
    if (sub === "install") {
      const name = rest[1];
      if (!name) throw new Error("skills install requires <name|all>");

      const options = {};
      for (let i = 2; i < rest.length; i++) {
        if (rest[i] === "--target" && i + 1 < rest.length) {
          options.target = rest[i + 1];
          i++;
        } else if (rest[i] === "--codex") {
          options.codex = true;
        } else if (rest[i] === "--agents") {
          options.agents = true;
        }
      }

      manager.install(name, options).catch((err) => {
        console.error(err.message);
        process.exitCode = 1;
      });
      return;
    }
    help();
    process.exitCode = 1;
    return;
  }
  if (cmd === "group") {
    const sub = String(rest[0] || "").trim().toLowerCase();

    (async () => {
      try {
        if (sub === "templates") {
          const action = String(rest[1] || "list").trim().toLowerCase();
          if (action !== "list" && action !== "ls") {
            throw new Error(`Unknown group templates action: ${action}`);
          }
          const json = rest.includes("--json");
          await runGroupCoreCommand("templates", [action], {
            cwd: process.cwd(),
            json,
          });
          return;
        }

        if (sub === "template") {
          const action = String(rest[1] || "list").trim().toLowerCase();
          const args = [action, ...rest.slice(2)];
          const json = rest.includes("--json");
          await runGroupCoreCommand("template", args, {
            cwd: process.cwd(),
            json,
          });
          return;
        }

        if (sub === "run") {
          const alias = String(rest[1] || "").trim();
          if (!alias) throw new Error("group run requires <alias>");
          const instanceIdx = rest.indexOf("--instance");
          const instance = instanceIdx !== -1 ? String(rest[instanceIdx + 1] || "").trim() : "";
          const dryRun = rest.includes("--dry-run");
          const outputJson = rest.includes("--json");

          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const resp = await sendDaemonRequest(projectRoot, {
            type: "launch_group",
            alias,
            instance,
            internal_only: true,
            dry_run: dryRun,
            ...collectHostLaunchRequestContext(),
            ...collectTmuxLaunchRequestContext(),
          });
          if (outputJson) {
            console.log(JSON.stringify(resp?.data || {}, null, 2));
            return;
          }
          console.log(resp?.data?.reply || "Group run requested");
          if (resp?.data?.group?.ok === false) process.exitCode = 1;
          return;
        }

        if (sub === "status") {
          const groupId = rest[1] && !rest[1].startsWith("--") ? rest[1] : "";
          const outputJson = rest.includes("--json");
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const resp = await sendDaemonRequest(projectRoot, {
            type: "group_status",
            group_id: groupId,
          });
          if (outputJson) {
            console.log(JSON.stringify(resp?.data || {}, null, 2));
            return;
          }
          console.log(resp?.data?.reply || "Group status requested");
          const group = resp?.data?.group || {};
          if (groupId && group?.group) {
            console.log(JSON.stringify(group.group, null, 2));
          } else if (!groupId && Array.isArray(group?.groups)) {
            group.groups.forEach((item) => {
              console.log(`- ${item.group_id} [${item.status}] ${item.template_alias} active=${item.members_active}/${item.members_total}`);
            });
          }
          return;
        }

        if (sub === "stop") {
          const groupId = String(rest[1] || "").trim();
          if (!groupId) throw new Error("group stop requires <groupId>");
          const outputJson = rest.includes("--json");
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const resp = await sendDaemonRequest(projectRoot, {
            type: "stop_group",
            group_id: groupId,
          });
          if (outputJson) {
            console.log(JSON.stringify(resp?.data || {}, null, 2));
            return;
          }
          console.log(resp?.data?.reply || "Group stop requested");
          if (resp?.data?.group?.ok === false) process.exitCode = 1;
          return;
        }

        if (sub === "diagram") {
          const target = String(rest[1] || "").trim();
          if (!target) throw new Error("group diagram requires <alias|groupId>");
          const outputJson = rest.includes("--json");
          const format = rest.includes("--mermaid") ? "mermaid" : "ascii";
          const projectRoot = process.cwd();
          await ensureDaemonRunning(projectRoot);
          const resp = await sendDaemonRequest(projectRoot, {
            type: "group_diagram",
            alias: target,
            group_id: target,
            format,
          });
          if (outputJson) {
            console.log(JSON.stringify(resp?.data || {}, null, 2));
            return;
          }
          console.log(resp?.data?.reply || "Group diagram requested");
          if (resp?.data?.group?.diagram) {
            console.log(resp.data.group.diagram);
          }
          if (resp?.data?.group?.ok === false) process.exitCode = 1;
          return;
        }

        throw new Error("group requires templates|template|run|status|diagram|stop subcommand");
      } catch (err) {
        console.error(err.message || String(err));
        process.exitCode = 1;
      }
    })();
    return;
  }
  if (cmd === "solo") {
    const sub = String(rest[0] || "").trim().toLowerCase();
    (async () => {
      try {
        const projectRoot = process.cwd();
        if (sub === "list" || sub === "ls") {
          const outputJson = rest.includes("--json");
          const registry = loadPromptProfileRegistry(projectRoot);
          if (outputJson) {
            console.log(JSON.stringify({ profiles: registry.profiles || [] }, null, 2));
            return;
          }
          const profiles = registry.profiles || [];
          if (profiles.length === 0) {
            console.log("No solo roles found.");
            return;
          }
          console.log(`Available solo roles (${profiles.length}):`);
          for (const p of profiles) {
            const aliases = p.aliases && p.aliases.length > 0 ? ` (${p.aliases.join(", ")})` : "";
            const source = p.source ? ` [${p.source}]` : "";
            console.log(`  ${p.id}${aliases}${source}`);
            if (p.summary) console.log(`    ${p.summary}`);
          }
          return;
        }
        if (sub === "run") {
          const profile = String(rest[1] || "").trim();
          if (!profile) throw new Error("solo run requires <profile>");
          const agentIdx = rest.indexOf("--agent");
          const agentInput = agentIdx !== -1 ? String(rest[agentIdx + 1] || "").trim() : "";
          const nickIdx = rest.indexOf("--nickname");
          const nickname = nickIdx !== -1 ? String(rest[nickIdx + 1] || "").trim() : "";
          const scopeIdx = rest.indexOf("--scope");
          const scope = scopeIdx !== -1 ? String(rest[scopeIdx + 1] || "").trim().toLowerCase() : "inplace";
          if (scope !== "inplace" && scope !== "window") {
            throw new Error("scope must be inplace|window");
          }
          await ensureDaemonRunning(projectRoot);
          const config = loadConfig(projectRoot);
          const agent = resolveSoloAgentType(config, agentInput);
          const resp = await sendDaemonRequest(projectRoot, {
            type: "launch_agent",
            agent,
            nickname,
            prompt_profile: profile,
            count: 1,
            internal_only: true,
            launch_scope: scope,
            ...collectHostLaunchRequestContext(),
            ...collectTmuxLaunchRequestContext(),
          });
          console.log(resp?.data?.reply || `Launched ${agent} role ${profile}`);
          return;
        }
        throw new Error(`Unknown solo action: ${sub || "(empty)"}`);
      } catch (err) {
        console.error(err.message || String(err));
        process.exitCode = 1;
      }
    })();
    return;
  }
  if (cmd === "remote") {
    (async () => {
      try {
        await runOnlineCommand("remote", { argv: ["remote", ...rest] }, {
          mode: "fallback",
          onlineAuthHeaders,
          projectRoot: process.cwd(),
          collectOptionValues,
          collectOption,
        });
      } catch (err) {
        console.error(err.message || String(err));
        process.exitCode = 1;
      }
    })();
    return;
  }
  if (cmd === "online") {
    const sub = rest[0] || "";
    if (!sub) {
      help();
      process.exitCode = 1;
      return;
    }

    (async () => {
      try {
        await runOnlineCommand(sub, { argv: rest }, {
          mode: "fallback",
          onlineAuthHeaders,
          projectRoot: process.cwd(),
          collectOptionValues,
          collectOption,
          defaultChannelType: "public",
        });
      } catch (err) {
        if (err && err.code === "UFOO_ONLINE_UNKNOWN") {
          help();
        } else {
          console.error(err.message || String(err));
        }
        process.exitCode = 1;
      }
    })();
    return;
  }
  if (cmd === "bus") {
    const sub = rest[0] || "";
    if (sub === "alert") {
      const EventBus = require("../../coordination/bus");
      const eventBus = new EventBus(process.cwd());
      const args = rest.slice(1);
      const subscriber = args[0];
      let interval = 2;
      let idx = 1;
      if (args[1] && /^[0-9]+$/.test(args[1])) {
        interval = parseInt(args[1], 10);
        idx = 2;
      }
      const options = {
        notify: args.includes("--notify"),
        daemon: args.includes("--daemon"),
        stop: args.includes("--stop"),
        title: !args.includes("--no-title"),
        bell: !args.includes("--no-bell"),
      };
      eventBus
        .alert(subscriber, interval, options)
        .catch((err) => {
          console.error(err.message);
          process.exitCode = 1;
        });
      return;
    }
    if (sub === "listen") {
      const EventBus = require("../../coordination/bus");
      const eventBus = new EventBus(process.cwd());
      const args = rest.slice(1);
      const subscriber = args.find((arg) => !arg.startsWith("--"));
      const options = {
        fromBeginning: args.includes("--from-beginning"),
        reset: args.includes("--reset"),
        autoJoin: args.includes("--auto-join"),
      };
      eventBus
        .listen(subscriber, options)
        .catch((err) => {
          console.error(err.message);
          process.exitCode = 1;
        });
      return;
    }
    if (sub === "inject") {
      // 使用 JavaScript inject
      const EventBus = require("../../coordination/bus");
      const eventBus = new EventBus(process.cwd());

      (async () => {
        try {
          const subscriber = rest[1];
          if (!subscriber) {
            throw new Error("inject requires <subscriber-id>");
          }
          const text = rest.slice(2).join(" ").trim();
          if (!text) {
            throw new Error("inject requires <subscriber-id> <text>");
          }
          await eventBus.inject(subscriber, text);
        } catch (err) {
          console.error(err.message);
          process.exitCode = 1;
        }
      })();
      return;
    }
    if (sub === "wake") {
      const EventBus = require("../../coordination/bus");
      const eventBus = new EventBus(process.cwd());
      (async () => {
        try {
          const target = rest[1];
          if (!target) throw new Error("wake requires <subscriber-id|nickname>");
          const reasonIdx = rest.indexOf("--reason");
          const reason = reasonIdx !== -1 ? rest[reasonIdx + 1] : "remote";
          const shake = !rest.includes("--no-shake");
          await eventBus.wake(target, { reason, shake });
        } catch (err) {
          console.error(err.message || String(err));
          process.exitCode = 1;
        }
      })();
      return;
    }

    // Use JavaScript EventBus module for core commands
    const EventBus = require("../../coordination/bus");
    const eventBus = new EventBus(process.cwd());

    (async () => {
      try {
        const cmdArgs = rest.slice(1);
        const result = await runBusCoreCommand(eventBus, sub, cmdArgs);
        if (result && result.subscriber) console.log(result.subscriber);
      } catch (err) {
        console.error(err.message);
        process.exitCode = 1;
      }
    })();
    return;
  }
  if (cmd === "ctx") {
    const sub = rest[0] || "doctor";
    const subargs = rest.slice(1);
    const cwd = process.cwd();

    (async () => {
      try {
        await runCtxCommand(sub, subargs, {
          cwd,
          allowIndexNew: false,
          updateDecisionIndexPaths: false,
        });
      } catch (err) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    })();
    return;
  }

  if (cmd === "history") {
    const sub = rest[0] || "show";
    const cwd = process.cwd();
    const { buildTimeline, showTimeline, renderTimelineForPrompt } = require("../../coordination/history/inputTimeline");

    if (sub === "build") {
      const force = rest.includes("--force");
      const result = buildTimeline(cwd, { force });
      console.log(`Timeline: ${result.count} total, ${result.newCount} new → ${result.file}`);
      return;
    }
    if (sub === "show") {
      const limit = parseInt(rest[1], 10) || 50;
      showTimeline(cwd, limit);
      return;
    }
    if (sub === "prompt") {
      const limit = parseInt(rest[1], 10) || 30;
      const text = renderTimelineForPrompt(cwd, limit);
      if (text) {
        console.log(text);
      } else {
        console.log("No timeline data. Run `ufoo history build` first.");
      }
      return;
    }
    console.log("Usage: ufoo history [build|show|prompt] [limit]");
    return;
  }

  if (cmd === "setup") {
    const readFlagValue = (flag) => {
      const prefix = `${flag}=`;
      const inline = rest.find((arg) => arg.startsWith(prefix));
      if (inline) return inline.slice(prefix.length);
      const idx = rest.indexOf(flag);
      return idx !== -1 && rest[idx + 1] && !rest[idx + 1].startsWith("-") ? rest[idx + 1] : "";
    };
    const res = await require("./setupCommands").runSetupCommand({
      browser: readFlagValue("--browser"),
      dev: rest.includes("--dev"),
      source: readFlagValue("--source"),
      tarball: readFlagValue("--tarball"),
      sha256: readFlagValue("--sha256"),
      noOpen: rest.includes("--no-open"),
      yes: rest.includes("--yes") || rest.includes("-y"),
      json: rest.includes("--json"),
    });
    if (res && res.exitCode) process.exitCode = res.exitCode;
    return;
  }

  if (cmd === "browser") {
    const sub = rest[0] || "status";
    const readFlagValue = (flag) => {
      const prefix = `${flag}=`;
      const inline = rest.find((arg) => arg.startsWith(prefix));
      if (inline) return inline.slice(prefix.length);
      const idx = rest.indexOf(flag);
      return idx !== -1 && rest[idx + 1] && !rest[idx + 1].startsWith("-") ? rest[idx + 1] : "";
    };
    const code = await require("./browserCommands").runBrowserCommand(sub, rest.slice(1), {
      dev: rest.includes("--dev"),
      source: readFlagValue("--source"),
      tarball: readFlagValue("--tarball"),
      sha256: readFlagValue("--sha256"),
      noOpen: rest.includes("--no-open"),
      noRepair: rest.includes("--no-repair"),
      json: rest.includes("--json"),
    });
    if (code) process.exitCode = code;
    return;
  }

  if (cmd === "mac") {
    const nonFlags = rest.filter((arg) => arg && !arg.startsWith("-"));
    const sub = nonFlags[0] || "status";
    const subArgs = nonFlags.slice(1);
    const code = await require("./macCommands").runMacCommand(sub, subArgs, {
      noOpen: rest.includes("--no-open"),
      json: rest.includes("--json"),
    });
    if (code) process.exitCode = code;
    return;
  }

  help();
  process.exitCode = 1;
}

module.exports = { runCli };
