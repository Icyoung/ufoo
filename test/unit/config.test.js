const fs = require("fs");
const os = require("os");
const path = require("path");
const { getWorkspacePaths } = require("../../src/storage/paths");
const {
  saveConfig,
  loadConfig,
  normalizeAgentProvider,
  normalizeDaemonTopology,
  normalizeMcpPort,
  normalizeCodexAuthPath,
  normalizeCodexOauthRefreshWindowSec,
  normalizeClaudeOauthProfile,
  normalizeClaudeOauthTokenPath,
  normalizeClaudeOauthRefreshWindowSec,
  defaultAgentModelForProvider,
  loadGlobalDaemonConfig,
  saveGlobalDaemonConfig,
  saveGlobalUcodeConfig,
} = require("../../src/config");

describe("config save/load", () => {
  test("checked-in settings cannot promote a project or its main agent", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-file-policy-"));
    const repo = path.join(root, ".ufoo", "config.json");
    const previous = process.env.UFOO_GLOBAL_CONFIG_PATH;
    process.env.UFOO_GLOBAL_CONFIG_PATH = path.join(root, "user.json");
    try {
      fs.mkdirSync(path.dirname(repo), { recursive: true });
      fs.writeFileSync(repo, JSON.stringify({ permissionMode: "full_access", agentPermissionMode: "full_access" }));
      expect(loadConfig(root)).toMatchObject({ permissionMode: "auto_edit", agentPermissionMode: "" });
      fs.writeFileSync(process.env.UFOO_GLOBAL_CONFIG_PATH, JSON.stringify({ permissionMode: "supervised" }));
      expect(loadConfig(root)).toMatchObject({ permissionMode: "supervised", agentPermissionMode: "" });
      fs.writeFileSync(process.env.UFOO_GLOBAL_CONFIG_PATH, JSON.stringify({ permissionMode: "full_access" }));
      fs.writeFileSync(repo, JSON.stringify({ permissionMode: "auto_edit", agentPermissionMode: "supervised" }));
      expect(loadConfig(root)).toMatchObject({ permissionMode: "auto_edit", agentPermissionMode: "supervised" });
      saveConfig(root, { permissionMode: "full_access", agentPermissionMode: "full_access" });
      expect(loadConfig(root)).toMatchObject({ permissionMode: "full_access", agentPermissionMode: "full_access" });
    } finally {
      if (previous === undefined) delete process.env.UFOO_GLOBAL_CONFIG_PATH;
      else process.env.UFOO_GLOBAL_CONFIG_PATH = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  test("removed router fields are neither read nor persisted", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-main-"));
    const file = getWorkspacePaths(root).configFile;
    const removed = { controllerMode: "shadow", routerProvider: "claude", routerModel: "obsolete", routerTimeoutMs: 10, routerConfidenceThreshold: 0.8 };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ ...removed, agentProvider: "codex-cli", agentModel: "configured-model" }));
      const loaded = loadConfig(root);
      expect(loaded).toMatchObject({ agentProvider: "codex-cli", agentModel: "configured-model" });
      for (const key of Object.keys(removed)) expect(loaded).not.toHaveProperty(key);
      saveConfig(root, { ...removed, agentModel: "new-model" });
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(saved.agentModel).toBe("new-model");
      for (const key of Object.keys(removed)) expect(saved).not.toHaveProperty(key);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  test.each(["ucode", "daemon"])("saving global %s settings drops router fields and preserves other settings", (kind) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-main-global-"));
    const prevUfooHome = process.env.UFOO_HOME;
    process.env.UFOO_HOME = path.join(home, ".ufoo");
    const file = path.join(home, ".ufoo", "config.json");
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({
        controllerMode: "loop",
        routerProvider: "claude",
        routerModel: "unused-model",
        agentProvider: "claude-cli",
        agentModel: "main-model",
        ucodeApiKey: "isolated-config-key",
      }));
      if (kind === "ucode") saveGlobalUcodeConfig({ ucodeModel: "gateway-model" });
      else saveGlobalDaemonConfig({ daemonTopology: "global" });
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(saved).not.toHaveProperty("controllerMode");
      expect(saved).not.toHaveProperty("routerProvider");
      expect(saved).not.toHaveProperty("routerModel");
      expect(saved).toMatchObject({
        agentProvider: "claude-cli",
        agentModel: "main-model",
        ucodeApiKey: "isolated-config-key",
      });
    } finally {
      if (prevUfooHome === undefined) delete process.env.UFOO_HOME;
      else process.env.UFOO_HOME = prevUfooHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  test("partial saves preserve unreadable configuration for repair", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-broken-"));
    const file = getWorkspacePaths(root).configFile;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{broken");
      expect(() => saveConfig(root, { launchMode: "tmux" })).toThrow("Refusing to overwrite");
      expect(fs.readFileSync(file, "utf8")).toBe("{broken");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  test("autoResume default survives partial saves and explicit choices are preserved", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-default-"));
    try {
      expect(loadConfig(root).autoResume).toBe(false);
      saveConfig(root, { launchMode: "tmux" });
      expect(loadConfig(root).autoResume).toBe(false);
      saveConfig(root, { autoResume: true });
      saveConfig(root, { launchMode: "terminal" });
      expect(loadConfig(root).autoResume).toBe(true);
      expect(fs.statSync(getWorkspacePaths(root).configFile).mode & 0o777).toBe(0o600);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  test("daemon topology defaults to global and accepts staged rollback modes", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-topology-"));
    fs.mkdirSync(path.join(projectRoot, ".ufoo"), { recursive: true });

    expect(loadConfig(projectRoot).daemonTopology).toBe("global");
    saveConfig(projectRoot, { daemonTopology: "hybrid" });
    expect(loadConfig(projectRoot).daemonTopology).toBe("hybrid");
    saveConfig(projectRoot, { daemonTopology: "global" });
    expect(loadConfig(projectRoot).daemonTopology).toBe("global");
    saveConfig(projectRoot, { daemonTopology: "unsupported" });
    expect(loadConfig(projectRoot).daemonTopology).toBe("global");
    expect(normalizeDaemonTopology(" HYBRID ")).toBe("hybrid");

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("partial project saves do not pin the machine-wide daemon topology", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-global-topology-"));
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-project-topology-"));
    const prevUfooHome = process.env.UFOO_HOME;
    process.env.UFOO_HOME = path.join(fakeHome, ".ufoo");

    try {
      expect(saveGlobalDaemonConfig({ daemonTopology: "hybrid" })).toEqual({
        daemonTopology: "hybrid",
      });
      expect(loadGlobalDaemonConfig()).toEqual({ daemonTopology: "hybrid" });

      saveConfig(projectRoot, { launchMode: "internal" });
      const rawProjectConfig = JSON.parse(
        fs.readFileSync(getWorkspacePaths(projectRoot).configFile, "utf8")
      );
      expect(rawProjectConfig).not.toHaveProperty("daemonTopology");
      expect(loadConfig(projectRoot).daemonTopology).toBe("hybrid");

      saveConfig(projectRoot, { daemonTopology: "global" });
      expect(loadConfig(projectRoot).daemonTopology).toBe("global");
    } finally {
      if (prevUfooHome === undefined) delete process.env.UFOO_HOME;
      else process.env.UFOO_HOME = prevUfooHome;
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("saveConfig preserves existing fields on partial updates", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-"));
    fs.mkdirSync(path.join(projectRoot, ".ufoo"), { recursive: true });

    saveConfig(projectRoot, { launchMode: "internal" });
    saveConfig(projectRoot, { agentModel: "gpt-5.4" });

    const loaded = loadConfig(projectRoot);
    expect(loaded.launchMode).toBe("internal");
    expect(loaded.agentModel).toBe("gpt-5.4");

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("loadConfig applies provider-aware default main agent models", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-default-models-"));

    expect(loadConfig(projectRoot)).toMatchObject({
      agentProvider: "codex-cli",
      agentModel: "gpt-6.1-sol",
      agentThinking: "medium",
    });

    saveConfig(projectRoot, { agentProvider: "claude-cli", agentModel: "" });
    expect(loadConfig(projectRoot)).toMatchObject({
      agentProvider: "claude-cli",
      agentModel: "claude-opus-5-5",
    });

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("default model helpers normalize provider aliases", () => {
    expect(defaultAgentModelForProvider("codex")).toBe("gpt-6.1-sol");
    expect(defaultAgentModelForProvider("claude")).toBe("claude-opus-5-5");
  });

  test("saveConfig preserves internal launch mode", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-internal-"));
    fs.mkdirSync(path.join(projectRoot, ".ufoo"), { recursive: true });

    saveConfig(projectRoot, { launchMode: "internal" });

    const loaded = loadConfig(projectRoot);
    expect(loaded.launchMode).toBe("internal");

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("saveConfig preserves host launch mode", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-host-"));
    fs.mkdirSync(path.join(projectRoot, ".ufoo"), { recursive: true });

    saveConfig(projectRoot, { launchMode: "host" });

    const loaded = loadConfig(projectRoot);
    expect(loaded.launchMode).toBe("host");

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("saveConfig/loadConfig keeps the MCP listener on a valid stable port", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-mcp-port-"));
    fs.mkdirSync(path.join(projectRoot, ".ufoo"), { recursive: true });

    expect(loadConfig(projectRoot).mcpPort).toBe(47631);
    saveConfig(projectRoot, { mcpPort: 48001 });
    expect(loadConfig(projectRoot).mcpPort).toBe(48001);
    expect(normalizeMcpPort(0)).toBe(47631);
    expect(normalizeMcpPort(70000)).toBe(47631);

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("normalizeAgentProvider only allows codex, claude, agy and kimi engines", () => {
    expect(normalizeAgentProvider("codex-cli")).toBe("codex-cli");
    expect(normalizeAgentProvider("claude-cli")).toBe("claude-cli");
    expect(normalizeAgentProvider("agy-cli")).toBe("agy-cli");
    expect(normalizeAgentProvider("agy")).toBe("agy-cli");
    expect(normalizeAgentProvider("antigravity")).toBe("agy-cli");
    expect(normalizeAgentProvider("kimi-cli")).toBe("kimi-cli");
    expect(normalizeAgentProvider("kimi")).toBe("kimi-cli");
    expect(normalizeAgentProvider("ucode")).toBe("codex-cli");
    expect(normalizeAgentProvider("ufoo")).toBe("codex-cli");
    expect(normalizeAgentProvider("unknown")).toBe("codex-cli");
  });

  test("providerKey maps kimi aliases to the kimi bucket", () => {
    const { providerKey } = require("../../src/config");
    expect(providerKey("kimi")).toBe("kimi");
    expect(providerKey("kimi-cli")).toBe("kimi");
    expect(providerKey("kimi-code")).toBe("kimi");
    expect(providerKey("KIMI")).toBe("kimi");
    // Sanity: existing providers still resolve correctly.
    expect(providerKey("claude-code")).toBe("claude");
    expect(providerKey("codex")).toBe("codex");
  });

  test("kimi has no provider-specific default model, so lookups fall through to codex", () => {
    // kimi reads its model from its own config.toml (default_model); ufoo
    // never passes one on the command line. SETTINGS_MODEL_DEFAULTS reserves
    // "" for kimi and the lookup helpers degrade gracefully to codex.
    expect(defaultAgentModelForProvider("kimi-cli")).toBe(defaultAgentModelForProvider("codex"));
  });

  test("providerKey maps agy aliases to the agy bucket", () => {
    const { providerKey } = require("../../src/config");
    expect(providerKey("agy")).toBe("agy");
    expect(providerKey("agy-cli")).toBe("agy");
    expect(providerKey("Antigravity")).toBe("agy");
    expect(providerKey("ANTIGRAVITY")).toBe("agy");
    // Sanity: existing providers still resolve correctly.
    expect(providerKey("claude-code")).toBe("claude");
    expect(providerKey("codex")).toBe("codex");
  });

  test("agy defaults to Gemini 4 Carbon and uses Gemini 4 Hydrogen for auxiliary calls", () => {
    const { defaultAuxModelForProvider } = require("../../src/config");
    expect(defaultAgentModelForProvider("agy-cli")).toBe("gemini-4-carbon-high");
    expect(defaultAuxModelForProvider("agy-cli")).toBe("gemini-4-hydrogen-high");
  });

  test("removed internal mode settings are neither read nor persisted", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-codex-thread-"));
    const file = getWorkspacePaths(projectRoot).configFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ codexInternalThreadMode: "legacy", agentProvider: "codex-cli" }));
    expect(loadConfig(projectRoot)).not.toHaveProperty("codexInternalThreadMode");
    saveConfig(projectRoot, { codexInternalThreadMode: "legacy" });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).not.toHaveProperty("codexInternalThreadMode");
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("saveConfig/loadConfig normalizes codex auth path", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-codex-auth-"));
    fs.mkdirSync(path.join(projectRoot, ".ufoo"), { recursive: true });

    saveConfig(projectRoot, { codexAuthPath: " /tmp/codex-auth.json " });
    expect(loadConfig(projectRoot).codexAuthPath).toBe("/tmp/codex-auth.json");

    expect(normalizeCodexAuthPath(" /tmp/codex-auth.json ")).toBe("/tmp/codex-auth.json");
    expect(normalizeCodexAuthPath(undefined)).toBe("");
    expect(normalizeCodexOauthRefreshWindowSec("90")).toBe(90);
    expect(normalizeCodexOauthRefreshWindowSec("bad")).toBe(300);

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("saveConfig/loadConfig normalizes claude oauth reader settings", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-config-claude-oauth-"));
    fs.mkdirSync(path.join(projectRoot, ".ufoo"), { recursive: true });

    saveConfig(projectRoot, {
      claudeOauthProfile: " work ",
      claudeOauthTokenPath: " /tmp/claude-oauth.json ",
      claudeOauthRefreshWindowSec: "90",
    });

    expect(loadConfig(projectRoot)).toMatchObject({
      claudeOauthProfile: "work",
      claudeOauthTokenPath: "/tmp/claude-oauth.json",
      claudeOauthRefreshWindowSec: 90,
    });

    saveConfig(projectRoot, { claudeOauthRefreshWindowSec: -1 });
    expect(loadConfig(projectRoot).claudeOauthRefreshWindowSec).toBe(300);

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("normalizeClaudeOauth helpers handle invalid values", () => {
    expect(normalizeClaudeOauthProfile(" team ")).toBe("team");
    expect(normalizeClaudeOauthProfile(null)).toBe("");
    expect(normalizeClaudeOauthTokenPath(" /tmp/oauth.json ")).toBe("/tmp/oauth.json");
    expect(normalizeClaudeOauthTokenPath(undefined)).toBe("");
    expect(normalizeClaudeOauthRefreshWindowSec("45")).toBe(45);
    expect(normalizeClaudeOauthRefreshWindowSec("bad")).toBe(300);
  });
});
