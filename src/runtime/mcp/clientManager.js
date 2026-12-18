"use strict";

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport, getDefaultEnvironment } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { SSEClientTransport } = require("@modelcontextprotocol/sdk/client/sse.js");
const { AjvJsonSchemaValidator } = require("@modelcontextprotocol/sdk/validation/ajv-provider.js");
const { redactSecrets } = require("../privacy/redactor");
const {
  DEFAULT_TIMEOUT_MS,
  loadScopedMcpConfig,
  resolveEffectiveMcpServers,
  serverConfigFingerprint,
} = require("./configStore");

const DEFAULT_IDLE_MS = 10 * 60_000;
const MAX_INLINE_TEXT_CHARS = 24_000;
const MAX_STDERR_CHARS = 2_048;
const MAX_FULL_SCHEMA_TOOLS = 12;
const PASSTHROUGH_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
];

function expandEnvValue(raw = "", hostEnv = process.env) {
  return String(raw ?? "").replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => {
    if (hostEnv && Object.prototype.hasOwnProperty.call(hostEnv, name) && hostEnv[name] != null) {
      return String(hostEnv[name]);
    }
    return "";
  });
}

function resolveStdioEnv(serverEnv = {}, hostEnv = process.env) {
  const base = getDefaultEnvironment();
  for (const key of PASSTHROUGH_ENV_KEYS) {
    if (hostEnv && hostEnv[key]) base[key] = String(hostEnv[key]);
  }
  if (serverEnv && typeof serverEnv === "object") {
    for (const [key, value] of Object.entries(serverEnv)) {
      if (!key) continue;
      base[key] = expandEnvValue(value, hostEnv);
    }
  }
  return base;
}

function resolveHeaders(serverHeaders = {}, hostEnv = process.env) {
  const out = {};
  if (!serverHeaders || typeof serverHeaders !== "object") return out;
  for (const [key, value] of Object.entries(serverHeaders)) {
    const trimmed = String(key || "").trim();
    if (!trimmed) continue;
    out[trimmed] = expandEnvValue(value, hostEnv);
  }
  return out;
}

function resolveWorkspaceKey(workspaceRoot = "") {
  const raw = String(workspaceRoot || "").trim();
  if (!raw) return "__global__";
  const resolved = path.resolve(raw);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function resolveWorkingDirectory(server, workspaceRoot) {
  const base = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
  if (server.cwd) {
    return path.isAbsolute(server.cwd) ? server.cwd : path.resolve(base, server.cwd);
  }
  return base;
}

function formatErrorMessage(error, stderrTail = "") {
  const raw = error && error.message ? String(error.message) : String(error || "MCP request failed");
  const tail = String(stderrTail || "").trim();
  const combined = tail && !raw.includes(tail) ? `${raw} (stderr: ${tail.slice(-400)})` : raw;
  return redactSecrets(combined);
}

function isUnsupportedMethodError(error) {
  const code = Number(error?.code);
  const msg = String(error?.message || "");
  return code === -32601 || /method not found|not implemented|does not support/i.test(msg);
}

// One absolute budget covers initialization, discovery (including pagination)
// and the final request. A child signal lets the SDK cancel an in-flight RPC.
function operationBudget(server, { signal, deadlineMs } = {}) {
  return {
    signal,
    deadlineMs: Math.min(Date.now() + (server.timeoutMs || DEFAULT_TIMEOUT_MS),
      Number.isFinite(deadlineMs) ? deadlineMs : Infinity),
  };
}

function remainingMs({ signal, deadlineMs }, label) {
  if (signal?.aborted) throw Object.assign(new Error(`${label} cancelled`), { code: "cancelled" });
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) throw Object.assign(new Error(`${label} timed out`), { code: "mcp_timeout" });
  return remaining;
}

async function request(budget, label, start) {
  const timeout = remainingMs(budget, label);
  const controller = new AbortController();
  const cancel = () => controller.abort(Object.assign(new Error(`${label} cancelled`), { code: "cancelled" }));
  const timer = setTimeout(() => controller.abort(Object.assign(
    new Error(`${label} timed out`), { code: "mcp_timeout" }
  )), timeout);
  timer.unref?.();
  budget.signal?.addEventListener("abort", cancel, { once: true });
  try {
    // Transport startup and shared connection promises may not observe a signal.
    const interrupted = new Promise((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    return await Promise.race([interrupted, start({ signal: controller.signal, timeout })]);
  } finally {
    clearTimeout(timer);
    budget.signal?.removeEventListener("abort", cancel);
  }
}

async function listPages(entry, kind, budget) {
  const client = entry.client;
  const capabilities = client.getServerCapabilities?.();
  if (capabilities && !capabilities[kind]) return null;
  const method = { tools: "listTools", resources: "listResources", prompts: "listPrompts" }[kind];
  const items = [];
  const seen = new Set();
  let cursor;
  do {
    let page;
    try {
      page = await request(budget, `Listing ${kind} on MCP server "${entry.serverId}"`,
        options => client[method](cursor ? { cursor } : {}, options));
    } catch (error) {
      if (!cursor && isUnsupportedMethodError(error)) return null;
      throw error;
    }
    if (Array.isArray(page?.[kind])) items.push(...page[kind]);
    cursor = page?.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error(`Repeated MCP ${kind} cursor`);
    seen.add(cursor);
  } while (cursor);
  return items;
}

function createDefaultMcpConnection({ server, workspaceRoot, env = process.env }) {
  const client = new Client(
    { name: "ufoo-mcp-client", version: "1.0.0" },
    { capabilities: {} }
  );
  let stderrTail = "";
  let transport;

  if (server.transport === "stdio") {
    const cwd = resolveWorkingDirectory(server, workspaceRoot);
    const childEnv = resolveStdioEnv(server.env, env);
    transport = new StdioClientTransport({
      command: server.command,
      args: Array.isArray(server.args) ? server.args : [],
      env: childEnv,
      cwd,
      stderr: "pipe",
    });
    if (transport.stderr && typeof transport.stderr.on === "function") {
      transport.stderr.on("data", (chunk) => {
        stderrTail = `${stderrTail}${String(chunk || "")}`.slice(-MAX_STDERR_CHARS);
      });
    }
  } else if (server.transport === "http") {
    const headers = resolveHeaders(server.headers, env);
    transport = new StreamableHTTPClientTransport(new URL(server.url), {
      ...(Object.keys(headers).length ? { requestInit: { headers } } : {}),
    });
  } else if (server.transport === "sse") {
    const headers = resolveHeaders(server.headers, env);
    transport = new SSEClientTransport(new URL(server.url), {
      ...(Object.keys(headers).length ? { requestInit: { headers } } : {}),
    });
  } else {
    throw new Error(`Unsupported MCP transport: ${server.transport}`);
  }

  return {
    client,
    transport,
    getStderr: () => stderrTail,
  };
}

function mimeToExt(mimeType = "") {
  const normalized = String(mimeType || "").toLowerCase().split(";")[0].trim();
  if (normalized === "image/png") return "png";
  if (normalized === "image/jpeg" || normalized === "image/jpg") return "jpg";
  if (normalized === "image/webp") return "webp";
  if (normalized === "image/gif") return "gif";
  if (normalized === "image/svg+xml") return "svg";
  return "bin";
}

function persistImageBlock(workspaceRoot, serverId, block) {
  if (!workspaceRoot || !block?.data) return "";
  try {
    const { getWorkspacePaths } = require("../../storage/paths");
    const dir = path.join(getWorkspacePaths(workspaceRoot).ufooDir, "mcp-outputs");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const buf = Buffer.from(String(block.data), "base64");
    const digest = createHash("sha256").update(buf).digest("hex").slice(0, 16);
    const safeServer = String(serverId || "mcp").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32);
    const filePath = path.join(dir, `${safeServer}-${digest}.${mimeToExt(block.mimeType)}`);
    fs.writeFileSync(filePath, buf, { mode: 0o600 });
    return filePath;
  } catch {
    return "";
  }
}

function persistLargeTextArtifact({ workspaceRoot, sessionId, serverId, toolName, args, rawText }) {
  if (!workspaceRoot || !sessionId) return "";
  try {
    const { saveArtifact } = require("../../code/context/artifacts");
    const saved = saveArtifact(workspaceRoot, sessionId, {
      type: "mcp_tool_output",
      tool: `mcp:${serverId}:${toolName}`,
      source: `mcp://${serverId}/${toolName}`,
      args: redactSecrets(args && typeof args === "object" ? args : {}),
      raw: { ok: true, server: serverId, tool: toolName, text: rawText },
      summary: `MCP ${serverId}.${toolName} (${rawText.length} chars)`,
      createdBy: "mcp_capability",
    });
    return saved?.artifact?.artifactId || "";
  } catch {
    return "";
  }
}

function redactText(text) {
  // MCP servers commonly echo structured content in a JSON text block.
  if (/^\s*[\[{]/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      const safe = redactSecrets(parsed);
      if (JSON.stringify(parsed) !== JSON.stringify(safe)) return JSON.stringify(safe);
    } catch { /* plain text */ }
  }
  return redactSecrets(text);
}

function formatCallToolResult(rawResult, { workspaceRoot = "", sessionId = "", serverId = "", toolName = "", args = {} } = {}) {
  const isError = Boolean(rawResult && rawResult.isError === true);
  const contentBlocks = Array.isArray(rawResult?.content) ? rawResult.content : [];
  const textParts = [];
  const images = [];
  const resources = [];

  for (const block of contentBlocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(redactText(block.text));
    } else if (block.type === "image" && block.data) {
      const savedPath = persistImageBlock(workspaceRoot, serverId, block);
      images.push({
        mimeType: block.mimeType || "image/png",
        ...(savedPath ? { path: savedPath } : {}),
        bytes: Buffer.byteLength(String(block.data), "base64"),
      });
    } else if (block.type === "resource" && block.resource) {
      const res = block.resource;
      resources.push({
        uri: res.uri || "",
        mimeType: res.mimeType || "",
        ...(typeof res.text === "string" ? { text: redactText(res.text).slice(0, 4000) } : {}),
      });
    } else if (block.type === "resource_link") {
      resources.push({
        uri: block.uri || "",
        name: block.name || "",
        description: block.description || "",
        mimeType: block.mimeType || "",
      });
    } else {
      try {
        textParts.push(JSON.stringify(redactSecrets(block)));
      } catch {
        // ignore unserializable block
      }
    }
  }

  const structuredContent = redactSecrets(rawResult?.structuredContent);
  let combinedText = textParts.join("\n\n").trim();
  if (!combinedText && structuredContent !== undefined) {
    try {
      combinedText = JSON.stringify(structuredContent, null, 2);
    } catch {
      combinedText = String(structuredContent);
    }
  }
  combinedText = redactSecrets(combinedText);

  let truncated = false;
  let artifactId = "";
  if (combinedText.length > MAX_INLINE_TEXT_CHARS) {
    artifactId = persistLargeTextArtifact({
      workspaceRoot,
      sessionId,
      serverId,
      toolName,
      args,
      rawText: combinedText,
    });
    combinedText = `${combinedText.slice(0, MAX_INLINE_TEXT_CHARS)}\n\n...[truncated ${combinedText.length - MAX_INLINE_TEXT_CHARS} chars${artifactId ? `; full output saved in artifact://${artifactId}` : ""}]`;
    truncated = true;
  }

  const out = {
    ok: !isError,
    server: serverId,
    tool: toolName,
    ...(combinedText ? { text: combinedText } : {}),
    ...(structuredContent !== undefined && !truncated ? { structuredContent } : {}),
    ...(images.length ? { images } : {}),
    ...(resources.length ? { resources: redactSecrets(resources) } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(artifactId ? { artifactId } : {}),
  };
  if (isError) {
    out.code = "mcp_tool_error";
    out.error = combinedText || `MCP tool "${toolName}" on server "${serverId}" returned an error`;
  }
  return out;
}

function createExternalMcpManager({
  createConnection = createDefaultMcpConnection,
  env = process.env,
  idleMs = DEFAULT_IDLE_MS,
} = {}) {
  const pool = new Map();
  // A global stdio command can expose different tools in each working directory.
  const toolCache = new Map();
  const statusByKey = new Map();

  function poolKey(workspaceRoot, scope, serverId) {
    return `${resolveWorkspaceKey(workspaceRoot)}\0${scope || "effective"}\0${serverId}`;
  }

  function cachedFor(key, fingerprint) {
    const cached = toolCache.get(key);
    return cached?.fingerprint === fingerprint ? cached : null;
  }

  function touchIdleTimer(key, entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (!Number.isFinite(idleMs) || idleMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      closeEntry(key, entry).catch(() => {});
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  async function closeEntry(key, entry) {
    if (!entry) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (pool.get(key) === entry) {
      pool.delete(key);
    }
    const { client, transport } = entry;
    entry.client = null;
    entry.transport = null;
    entry.state = "disconnected";
    try {
      await client?.close?.();
    } catch {
      // ignore close errors
    }
    try {
      await transport?.close?.();
    } catch {
      // ignore close errors
    }
  }

  function resolveServer(workspaceRoot, serverId, { scope = "", allowDisabled = false } = {}) {
    const id = String(serverId || "").trim();
    if (!id) throw Object.assign(new Error("server is required"), { code: "invalid_arguments" });
    if (scope === "global" || scope === "project") {
      const scoped = loadScopedMcpConfig(scope, workspaceRoot);
      const found = scoped.servers[id];
      if (!found) {
        throw Object.assign(new Error(`MCP server "${id}" is not configured in ${scope} scope`), { code: "mcp_server_not_found" });
      }
      if (!allowDisabled && found.enabled === false) {
        throw Object.assign(new Error(`MCP server "${id}" is disabled`), { code: "mcp_server_disabled" });
      }
      return { ...found, effectiveScope: scope };
    }
    const resolved = resolveEffectiveMcpServers(workspaceRoot);
    const found = resolved.effectiveServers.find((item) => item.id === id);
    if (!found) {
      const available = resolved.enabledServers.map((item) => item.id);
      const hint = available.length ? ` Available servers: ${available.join(", ")}.` : " No external MCP servers are configured.";
      throw Object.assign(new Error(`Unknown MCP server "${id}".${hint}`), { code: "mcp_server_not_found" });
    }
    if (!allowDisabled && found.enabled === false) {
      throw Object.assign(new Error(`MCP server "${id}" is disabled`), { code: "mcp_server_disabled" });
    }
    return found;
  }

  async function ensureConnected(workspaceRoot, server, budget) {
    const label = `Connecting to MCP server "${server.id}"`;
    remainingMs(budget, label);
    const scope = server.effectiveScope || server.scope || "global";
    const fingerprint = serverConfigFingerprint(server);
    const key = poolKey(workspaceRoot, scope, server.id);
    const existing = pool.get(key);

    if (existing && existing.fingerprint === fingerprint && existing.state === "connected" && existing.client) {
      touchIdleTimer(key, existing);
      return existing;
    }
    if (existing && existing.fingerprint === fingerprint && existing.connectPromise) {
      return request(budget, label, () => existing.connectPromise);
    }
    if (existing) {
      await closeEntry(key, existing);
      return ensureConnected(workspaceRoot, server, budget);
    }

    const entry = {
      key,
      serverId: server.id,
      scope,
      fingerprint,
      server,
      client: null,
      transport: null,
      getStderr: () => "",
      state: "connecting",
      tools: new Map(),
      toolsLoaded: false,
      serverInfo: null,
      idleTimer: null,
      connectPromise: null,
    };
    pool.set(key, entry);

    entry.connectPromise = (async () => {
      const started = Date.now();
      let conn;
      try {
        conn = createConnection({ server, workspaceRoot, env });
        entry.client = conn.client;
        entry.transport = conn.transport;
        entry.getStderr = typeof conn.getStderr === "function" ? conn.getStderr : () => "";
        if (conn.transport) {
          conn.transport.onclose = () => {
            if (pool.get(key) === entry) {
              entry.state = "disconnected";
              pool.delete(key);
            }
          };
        }
        await request(budget, label, options => conn.client.connect(conn.transport, options));
        if (pool.get(key) !== entry) throw new Error("MCP connection closed during initialization");
        entry.state = "connected";
        entry.serverInfo = typeof conn.client.getServerVersion === "function"
          ? conn.client.getServerVersion() || null
          : null;
        entry.connectPromise = null;
        touchIdleTimer(key, entry);
        statusByKey.set(key, {
          state: "connected",
          fingerprint,
          latencyMs: Date.now() - started,
          updatedAt: new Date().toISOString(),
          error: "",
        });
        return entry;
      } catch (error) {
        const message = formatErrorMessage(error, entry.getStderr());
        statusByKey.set(key, {
          state: "error",
          fingerprint,
          latencyMs: Date.now() - started,
          updatedAt: new Date().toISOString(),
          error: message,
        });
        await closeEntry(key, entry);
        throw Object.assign(new Error(`Failed to connect to MCP server "${server.id}": ${message}`), {
          code: error.code || "mcp_connect_failed",
        });
      }
    })();

    return entry.connectPromise;
  }

  async function refreshEntryTools(entry, budget) {
    const allTools = await listPages(entry, "tools", budget) || [];
    const disabled = new Set(entry.server.disabledTools || []);
    entry.tools.clear();
    entry.validator = null;
    const summaries = [];
    for (const tool of allTools) {
      if (!tool || !tool.name) continue;
      const isDisabled = disabled.has(tool.name);
      entry.tools.set(tool.name, { ...tool, disabled: isDisabled });
      if (!isDisabled) {
        summaries.push({
          name: tool.name,
          description: String(tool.description || "").replace(/\s+/g, " ").trim().slice(0, 160),
          readOnly: Boolean(tool.annotations?.readOnlyHint),
        });
      }
    }
    entry.toolsLoaded = true;
    if (pool.get(entry.key) === entry) toolCache.set(entry.key, {
      fingerprint: entry.fingerprint,
      tools: summaries,
      totalCount: allTools.length,
      updatedAt: new Date().toISOString(),
    });
    return allTools.map((tool) => ({
      name: tool.name,
      description: tool.description || "",
      inputSchema: tool.inputSchema || { type: "object", properties: {} },
      annotations: tool.annotations || null,
      disabled: disabled.has(tool.name),
    }));
  }

  function getCachedToolSummaries(workspaceRoot, server) {
    if (!server) return [];
    const fingerprint = serverConfigFingerprint(server);
    const cached = cachedFor(poolKey(workspaceRoot, server.effectiveScope || server.scope, server.id), fingerprint);
    if (!cached || !Array.isArray(cached.tools)) return [];
    const disabled = new Set(server.disabledTools || []);
    return cached.tools.filter((tool) => !disabled.has(tool.name));
  }

  function getServerRuntimeStatus(workspaceRoot, server) {
    if (!server) return { state: "idle", toolCount: null, error: "" };
    const scope = server.effectiveScope || server.scope || "global";
    const fingerprint = serverConfigFingerprint(server);
    const key = poolKey(workspaceRoot, scope, server.id);
    const live = pool.get(key);
    const cachedTools = cachedFor(key, fingerprint);
    const last = statusByKey.get(key);
    if (live && live.fingerprint === fingerprint && live.state === "connected") {
      return {
        state: "connected",
        toolCount: cachedTools ? cachedTools.tools.length : live.tools.size || null,
        tools: cachedTools ? cachedTools.tools : [],
        latencyMs: last?.fingerprint === fingerprint ? last.latencyMs : null,
        updatedAt: last?.fingerprint === fingerprint ? last.updatedAt : null,
        error: "",
      };
    }
    if (last && last.fingerprint === fingerprint) {
      return {
        state: last.state === "connected" ? "idle" : last.state,
        toolCount: cachedTools ? cachedTools.tools.length : null,
        tools: cachedTools ? cachedTools.tools : [],
        latencyMs: last.latencyMs ?? null,
        updatedAt: last.updatedAt || null,
        error: last.error || "",
      };
    }
    return {
      state: "idle",
      toolCount: cachedTools ? cachedTools.tools.length : null,
      tools: cachedTools ? cachedTools.tools : [],
      latencyMs: null,
      updatedAt: cachedTools?.updatedAt || null,
      error: "",
    };
  }

  function listServers(workspaceRoot) {
    const resolved = resolveEffectiveMcpServers(workspaceRoot);
    return {
      ok: true,
      servers: resolved.enabledServers.map((server) => {
        const status = getServerRuntimeStatus(workspaceRoot, server);
        return {
          id: server.id,
          scope: server.effectiveScope,
          transport: server.transport,
          description: server.description || "",
          state: status.state,
          cachedTools: getCachedToolSummaries(workspaceRoot, server),
          ...(status.error ? { lastError: status.error } : {}),
        };
      }),
    };
  }

  async function listTools(workspaceRoot, serverId, context = {}) {
    const { tool = "", forceRefresh = false } = context;
    const server = resolveServer(workspaceRoot, serverId);
    const budget = operationBudget(server, context);
    const entry = await ensureConnected(workspaceRoot, server, budget);
    if (forceRefresh || !entry.toolsLoaded) {
      await refreshEntryTools(entry, budget);
    }
    const enabledTools = [...entry.tools.values()].filter((item) => !item.disabled);
    const requestedTool = String(tool || "").trim();
    if (requestedTool) {
      const match = enabledTools.find((item) => item.name === requestedTool);
      if (!match) {
        return {
          ok: false,
          code: "mcp_tool_not_found",
          server: server.id,
          error: `Tool "${requestedTool}" is not available on MCP server "${server.id}". Available tools: ${enabledTools.map((t) => t.name).join(", ") || "(none)"}.`,
        };
      }
      return {
        ok: true,
        server: server.id,
        scope: server.effectiveScope,
        tool: {
          name: match.name,
          description: match.description || "",
          inputSchema: match.inputSchema || { type: "object", properties: {} },
          ...(match.annotations ? { annotations: match.annotations } : {}),
        },
      };
    }
    const includeFullSchemas = enabledTools.length <= MAX_FULL_SCHEMA_TOOLS;
    return {
      ok: true,
      server: server.id,
      scope: server.effectiveScope,
      toolCount: enabledTools.length,
      schemasIncluded: includeFullSchemas,
      tools: enabledTools.map((item) => ({
        name: item.name,
        description: item.description || "",
        ...(includeFullSchemas ? { inputSchema: item.inputSchema || { type: "object", properties: {} } } : {}),
        ...(item.annotations ? { annotations: item.annotations } : {}),
      })),
      ...(!includeFullSchemas
        ? { hint: "Pass tool=\"<name>\" to inspect the full inputSchema of a specific tool before calling it." }
        : {}),
    };
  }

  async function callTool(workspaceRoot, serverId, toolName, args = {}, context = {}) {
    const name = String(toolName || "").trim();
    if (!name) return { ok: false, code: "invalid_arguments", error: "tool is required for operation=call_tool" };
    const server = resolveServer(workspaceRoot, serverId);
    const disabled = new Set(server.disabledTools || []);
    if (disabled.has(name)) {
      return { ok: false, code: "mcp_tool_disabled", server: server.id, tool: name, error: `Tool "${name}" is disabled on MCP server "${server.id}".` };
    }
    const budget = operationBudget(server, context);
    let entry;
    try {
      entry = await ensureConnected(workspaceRoot, server, budget);
      if (!entry.toolsLoaded) await refreshEntryTools(entry, budget);
    } catch (error) {
      return { ok: false, code: error.code || "mcp_call_failed", server: server.id, tool: name, error: formatErrorMessage(error) };
    }
    const toolDef = entry.tools.get(name);
    if (!toolDef || toolDef.disabled) {
      return {
        ok: false,
        code: "mcp_tool_not_found",
        server: server.id,
        tool: name,
        error: `Tool "${name}" was not found on MCP server "${server.id}". Call operation="list_tools" first.`,
      };
    }
    if (context.planMode === true && toolDef.annotations?.readOnlyHint !== true) {
      return {
        ok: false,
        code: "plan_mode_blocked",
        server: server.id,
        tool: name,
        error: `MCP tool "${server.id}.${name}" is blocked while Plan Mode is active (not marked readOnlyHint).`,
      };
    }
    const callArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    if (toolDef.inputSchema && typeof toolDef.inputSchema === "object") {
      try {
        entry.validator ??= new AjvJsonSchemaValidator();
        const validate = entry.validator.getValidator(toolDef.inputSchema);
        const check = validate(callArgs);
        if (!check.valid) {
          return {
            ok: false,
            code: "invalid_tool_arguments",
            server: server.id,
            tool: name,
            error: `Invalid arguments for MCP tool "${server.id}.${name}": ${check.errorMessage}`,
          };
        }
      } catch {
        // Some third-party MCP servers emit draft schemas AJV cannot compile; defer validation to the server.
      }
    }
    try {
      const raw = await request(budget, `MCP tool "${server.id}.${name}"`,
        options => entry.client.callTool({ name, arguments: callArgs }, undefined, options));
      touchIdleTimer(entry.key, entry);
      return formatCallToolResult(raw, {
        workspaceRoot,
        sessionId: context.sessionId || "",
        serverId: server.id,
        toolName: name,
        args: callArgs,
      });
    } catch (error) {
      return {
        ok: false,
        code: error.code || "mcp_call_failed",
        server: server.id,
        tool: name,
        error: formatErrorMessage(error, entry.getStderr()),
      };
    }
  }

  async function listOptional(kind, workspaceRoot, serverId, context) {
    const server = resolveServer(workspaceRoot, serverId);
    const budget = operationBudget(server, context);
    const entry = await ensureConnected(workspaceRoot, server, budget);
    const unsupported = { ok: true, server: server.id, [kind]: [], unsupported: true };
    try {
      const items = await listPages(entry, kind, budget);
      touchIdleTimer(entry.key, entry);
      return items === null ? unsupported : { ok: true, server: server.id, [kind]: redactSecrets(items) };
    } catch (error) {
      return { ok: false, code: error.code || `mcp_list_${kind}_failed`, server: server.id, error: formatErrorMessage(error, entry.getStderr()) };
    }
  }

  async function readResource(workspaceRoot, serverId, uri, context = {}) {
    const targetUri = String(uri || "").trim();
    if (!targetUri) return { ok: false, code: "invalid_arguments", error: "uri is required for operation=read_resource" };
    const server = resolveServer(workspaceRoot, serverId);
    const budget = operationBudget(server, context);
    const entry = await ensureConnected(workspaceRoot, server, budget);
    try {
      const res = await request(budget, `Reading resource "${targetUri}" on MCP server "${server.id}"`,
        options => entry.client.readResource({ uri: targetUri }, options));
      touchIdleTimer(entry.key, entry);
      const contents = (Array.isArray(res?.contents) ? res.contents : []).map((item) => {
        if (typeof item.text === "string" && item.text.length > MAX_INLINE_TEXT_CHARS) {
          return {
            ...item,
            text: `${redactText(item.text).slice(0, MAX_INLINE_TEXT_CHARS)}\n...[truncated]`,
            truncated: true,
          };
        }
        return typeof item.text === "string" ? { ...item, text: redactText(item.text) } : item;
      });
      return { ok: true, server: server.id, uri: targetUri, contents: redactSecrets(contents) };
    } catch (error) {
      return { ok: false, code: error.code || "mcp_read_resource_failed", server: server.id, uri: targetUri, error: formatErrorMessage(error, entry.getStderr()) };
    }
  }

  async function getPrompt(workspaceRoot, serverId, promptName, args = {}, context = {}) {
    const name = String(promptName || "").trim();
    if (!name) return { ok: false, code: "invalid_arguments", error: "prompt is required for operation=get_prompt" };
    const server = resolveServer(workspaceRoot, serverId);
    const budget = operationBudget(server, context);
    const entry = await ensureConnected(workspaceRoot, server, budget);
    try {
      const stringArgs = {};
      if (args && typeof args === "object" && !Array.isArray(args)) {
        for (const [k, v] of Object.entries(args)) {
          if (v !== undefined && v !== null) stringArgs[k] = String(v);
        }
      }
      const res = await request(budget, `Fetching prompt "${name}" on MCP server "${server.id}"`,
        options => entry.client.getPrompt({ name, arguments: stringArgs }, options));
      touchIdleTimer(entry.key, entry);
      return { ok: true, server: server.id, prompt: name, description: res?.description || "", messages: redactSecrets(res?.messages || []) };
    } catch (error) {
      return { ok: false, code: error.code || "mcp_get_prompt_failed", server: server.id, prompt: name, error: formatErrorMessage(error, entry.getStderr()) };
    }
  }

  async function probeServer(workspaceRoot, serverId, context = {}) {
    const { scope = "" } = context;
    const started = Date.now();
    let server;
    try {
      server = resolveServer(workspaceRoot, serverId, { scope, allowDisabled: true });
    } catch (error) {
      return { ok: false, code: error.code || "mcp_server_not_found", serverId, error: error.message };
    }
    const fingerprint = serverConfigFingerprint(server);
    const effectiveScope = server.effectiveScope || server.scope || "global";
    try {
      const budget = operationBudget(server, context);
      const entry = await ensureConnected(workspaceRoot, server, budget);
      const tools = await refreshEntryTools(entry, budget);
      const resources = (await listPages(entry, "resources", budget) || [])
        .map(r => ({ uri: r.uri, name: r.name || "", mimeType: r.mimeType || "" }));
      const prompts = (await listPages(entry, "prompts", budget) || [])
        .map(p => ({ name: p.name, description: p.description || "" }));
      const latencyMs = Date.now() - started;
      statusByKey.set(poolKey(workspaceRoot, effectiveScope, server.id), {
        state: "connected",
        fingerprint,
        latencyMs,
        updatedAt: new Date().toISOString(),
        error: "",
      });
      return {
        ok: true,
        serverId: server.id,
        scope: effectiveScope,
        transport: server.transport,
        state: "connected",
        latencyMs,
        serverInfo: entry.serverInfo,
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description || "",
          readOnly: Boolean(t.annotations?.readOnlyHint),
          disabled: Boolean(t.disabled),
        })),
        resources,
        prompts,
      };
    } catch (error) {
      const latencyMs = Date.now() - started;
      const message = formatErrorMessage(error);
      statusByKey.set(poolKey(workspaceRoot, effectiveScope, server.id), {
        state: "error",
        fingerprint,
        latencyMs,
        updatedAt: new Date().toISOString(),
        error: message,
      });
      return {
        ok: false,
        code: error.code || "mcp_probe_failed",
        serverId: server.id,
        scope: effectiveScope,
        transport: server.transport,
        state: "error",
        latencyMs,
        error: message,
      };
    }
  }

  async function disconnect(workspaceRoot, serverId = "") {
    const id = String(serverId || "").trim();
    const wsKey = resolveWorkspaceKey(workspaceRoot);
    const targets = [];
    for (const [key, entry] of pool.entries()) {
      if (id && entry.serverId !== id) continue;
      if (!key.startsWith(`${wsKey}\0`)) continue;
      targets.push([key, entry]);
    }
    await Promise.all(targets.map(([key, entry]) => closeEntry(key, entry)));
    return { ok: true, disconnected: targets.length };
  }

  async function invalidateServer(workspaceRoot, serverId, scope = "") {
    const id = String(serverId || "").trim();
    const ws = resolveWorkspaceKey(workspaceRoot);
    // Global changes affect every workspace using that global entry, but never
    // a same-named project override. Unscoped invalidation stays local.
    const matches = key => {
      const [root, entryScope, entryId] = key.split("\0");
      return entryId === id && (!scope || scope === entryScope) && (scope === "global" || root === ws);
    };
    for (const cache of [statusByKey, toolCache]) {
      for (const key of cache.keys()) if (matches(key)) cache.delete(key);
    }
    const targets = [...pool].filter(([key]) => matches(key));
    await Promise.all(targets.map(([key, entry]) => closeEntry(key, entry)));
  }

  async function disconnectAll() {
    const entries = [...pool.entries()];
    await Promise.all(entries.map(([key, entry]) => closeEntry(key, entry)));
  }

  return Object.freeze({
    listServers,
    listTools,
    callTool,
    listResources: (root, id, context) => listOptional("resources", root, id, context),
    readResource,
    listPrompts: (root, id, context) => listOptional("prompts", root, id, context),
    getPrompt,
    probeServer,
    getCachedToolSummaries,
    getServerRuntimeStatus,
    disconnect,
    invalidateServer,
    disconnectAll,
  });
}

// Diagnostics should not keep a stdio child alive or disconnect agent sessions.
async function probeExternalMcpServer(workspaceRoot, serverId, options) {
  const manager = createExternalMcpManager();
  try {
    return await manager.probeServer(workspaceRoot, serverId, options);
  } finally {
    await manager.disconnectAll();
  }
}

let sharedManager = null;

function getExternalMcpManager() {
  if (!sharedManager) {
    sharedManager = createExternalMcpManager();
    process.once("beforeExit", () => {
      sharedManager?.disconnectAll?.().catch(() => {});
    });
  }
  return sharedManager;
}

module.exports = {
  DEFAULT_IDLE_MS,
  MAX_INLINE_TEXT_CHARS,
  expandEnvValue,
  resolveStdioEnv,
  resolveHeaders,
  formatCallToolResult,
  createDefaultMcpConnection,
  createExternalMcpManager,
  probeExternalMcpServer,
  getExternalMcpManager,
};
