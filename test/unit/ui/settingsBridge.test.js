"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { getWorkspacePaths } = require("../../../src/storage/paths");
const {
  PROVIDER_OPTIONS,
  buildSettingsSnapshot,
  applySettingsPatch,
} = require("../../../src/ui/settingsBridge");

describe("settingsBridge", () => {
  test("image routing is a machine preference that cannot be overridden by a checkout", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-image-settings-"));
    const root = path.join(temp, "one"), other = path.join(temp, "two");
    const old = process.env.UFOO_GLOBAL_CONFIG_PATH;
    const file = path.join(temp, "global.json");
    process.env.UFOO_GLOBAL_CONFIG_PATH = file;
    try {
      const { loadConfig, saveConfig, loadGlobalImageProvider } = require("../../../src/config");
      fs.writeFileSync(file, JSON.stringify({ changeReviewMode: "manual", ucodeApiKey: "never-in-snapshot" }));
      fs.mkdirSync(path.join(root, ".ufoo"), { recursive: true });
      const projectFile = path.join(root, ".ufoo/config.json");
      fs.writeFileSync(projectFile, JSON.stringify({ agentProvider: "claude-cli", imageProvider: "grok" }));
      expect(buildSettingsSnapshot(loadConfig(root)).image_provider).toBe("auto");
      const result = applySettingsPatch(root, { image_provider: "codex" });
      expect(result).toMatchObject({ ok: true, providerChanged: false, settings: { agent_provider: "claude-cli", image_provider: "codex" } });
      expect(JSON.stringify(result)).not.toContain("never-in-snapshot");
      expect(loadGlobalImageProvider()).toBe("codex");
      expect(loadConfig(other).imageProvider).toBe("codex");
      expect(applySettingsPatch(root, { image_provider: "https://untrusted.invalid", agent_provider: "custom" }).ok).toBe(false);
      saveConfig(root, { ...loadConfig(root), imageProvider: "openai" });
      expect(JSON.parse(fs.readFileSync(getWorkspacePaths(root).configFile, "utf8"))).not.toHaveProperty("imageProvider");
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ changeReviewMode: "manual", ucodeApiKey: "never-in-snapshot", imageProvider: "codex" });
    } finally {
      if (old === undefined) delete process.env.UFOO_GLOBAL_CONFIG_PATH;
      else process.env.UFOO_GLOBAL_CONFIG_PATH = old;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  test("review preferences are local and preserve inherited permissions and worker settings", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-review-settings-"));
    const root = path.join(temp, "a");
    const other = path.join(temp, "b");
    const globalCfg = path.join(temp, "global.json");
    const previous = process.env.UFOO_GLOBAL_CONFIG_PATH;
    process.env.UFOO_GLOBAL_CONFIG_PATH = globalCfg;
    try {
      const { loadConfig } = require("../../../src/config");
      const inherited = {
        permissionMode: "supervised", worktreePolicy: "always",
        workerDefaults: { codex: { provider: "codex-cli", model: "inherited" } },
      };
      fs.writeFileSync(globalCfg, JSON.stringify(inherited));
      const defaults = { change_review_enabled: true, change_review_metrics: false };
      expect(buildSettingsSnapshot(loadConfig(root))).toMatchObject(defaults);
      for (const invalid of [null, 1, "true", {}]) {
        expect(applySettingsPatch(root, { change_review_metrics: invalid, permission_mode: "full_access" }).ok).toBe(false);
        expect(applySettingsPatch(root, { change_review_enabled: invalid }).ok).toBe(false);
      }
      expect(fs.existsSync(path.join(root, ".ufoo", "config.json"))).toBe(false);
      const patch = { change_review_enabled: false, change_review_metrics: true };
      const res = applySettingsPatch(root, patch, { syncGlobal: true });
      expect(res).toMatchObject({ ok: true, providerChanged: false, settings: patch });
      expect(loadConfig(root)).toMatchObject(inherited);
      expect(buildSettingsSnapshot(loadConfig(other))).toMatchObject(defaults);
      expect(JSON.parse(fs.readFileSync(globalCfg, "utf8"))).toEqual(inherited);
      expect(applySettingsPatch(root, { change_review_metrics: false }).settings)
        .toMatchObject({ change_review_enabled: false, change_review_metrics: false });
      expect(applySettingsPatch(root, { permission_mode: "supervised", worktree_policy: "never" }).ok).toBe(true);
      fs.writeFileSync(globalCfg, JSON.stringify({ permissionMode: "full_access", worktreePolicy: "always" }));
      expect(applySettingsPatch(root, { change_review_enabled: true }).settings)
        .toMatchObject({ ...defaults, permission_mode: "supervised", worktree_policy: "never" });
    } finally {
      if (previous === undefined) delete process.env.UFOO_GLOBAL_CONFIG_PATH;
      else process.env.UFOO_GLOBAL_CONFIG_PATH = previous;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  test("buildSettingsSnapshot exposes provider settings and worker_defaults without launch modes", () => {
    const snap = buildSettingsSnapshot({
      launchMode: "terminal",
      agentProvider: "claude-cli",
    });
    expect(PROVIDER_OPTIONS.some((opt) => opt.value === "claude-cli")).toBe(true);
    expect(snap).not.toHaveProperty("launch_mode");
    expect(snap.agent_provider).toBe("claude-cli");
    expect(snap.default_worker_agent).toBe("codex");
    expect(snap).not.toHaveProperty("mode_options");
    expect(snap.provider_options[0]).toHaveProperty("label");
    expect(snap.worker_defaults).toEqual({
      ucode: { provider: "", model: "", thinking: "" },
      codex: { provider: "codex-cli", model: "", thinking: "" },
      claude: { provider: "claude-cli", model: "", thinking: "" },
    });
  });

  test("applySettingsPatch persists cross-provider worker_defaults and clamps effort to model capabilities", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-settings-bridge-"));
    try {
      const res = applySettingsPatch(root, {
        agent_provider: "claude-cli",
        agent_model: "claude-opus-5-5",
        agent_thinking: "off",
        worker_defaults: {
          ucode: { provider: "agy-cli", model: "gemini-3-pro", thinking: "medium" },
          codex: { provider: "claude-cli", model: "claude-opus-5-5", thinking: "ultra" },
          claude: { provider: "codex-cli", model: "gpt-6.2-sol", thinking: "ultra" },
        },
      });
      expect(res.ok).toBe(true);
      // Opus 5.5 clamps "off" -> "low"
      expect(res.settings.agent_thinking).toBe("low");
      expect(res.settings.worker_defaults).toEqual({
        ucode: { provider: "agy-cli", model: "gemini-3-pro", thinking: "low" },
        codex: { provider: "claude-cli", model: "claude-opus-5-5", thinking: "max" },
        claude: { provider: "codex-cli", model: "gpt-6.2-sol", thinking: "ultra" },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("applySettingsPatch syncs default_worker_agent globally and keeps it independent of agent_provider", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-settings-worker-"));
    const globalCfg = path.join(tmp, "global-config.json");
    const projectA = path.join(tmp, "project-a");
    const projectB = path.join(tmp, "project-b");
    fs.mkdirSync(projectA, { recursive: true });
    fs.mkdirSync(projectB, { recursive: true });
    const prevGlobal = process.env.UFOO_GLOBAL_CONFIG_PATH;
    process.env.UFOO_GLOBAL_CONFIG_PATH = globalCfg;
    try {
      const { loadConfig } = require("../../../src/config");
      expect(loadConfig(projectA).defaultWorkerAgent).toBe("codex");

      const bad = applySettingsPatch(projectA, { default_worker_agent: "kimi" }, { syncGlobal: true });
      expect(bad.ok).toBe(false);

      const saved = applySettingsPatch(
        projectA,
        { agent_provider: "codex-cli", default_worker_agent: "claude" },
        { syncGlobal: true }
      );
      expect(saved.ok).toBe(true);
      expect(saved.settings.agent_provider).toBe("codex-cli");
      expect(saved.settings.default_worker_agent).toBe("claude");
      expect(loadConfig(projectB).defaultWorkerAgent).toBe("claude");

      const acpSaved = applySettingsPatch(projectB, { default_worker_agent: "acp:cursor" }, { syncGlobal: true });
      expect(acpSaved.ok).toBe(true);
      expect(acpSaved.settings.default_worker_agent).toBe("acp:cursor");
      expect(loadConfig(projectA).defaultWorkerAgent).toBe("acp:cursor");
    } finally {
      if (prevGlobal === undefined) delete process.env.UFOO_GLOBAL_CONFIG_PATH;
      else process.env.UFOO_GLOBAL_CONFIG_PATH = prevGlobal;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("change review mode is a global preference with a safe default, independent of projects", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-global-review-"));
    const file = path.join(temp, "global.json");
    const previous = process.env.UFOO_GLOBAL_CONFIG_PATH;
    process.env.UFOO_GLOBAL_CONFIG_PATH = file;
    try {
      const { loadConfig, saveConfig } = require("../../../src/config");
      const a = path.join(temp, "a");
      const b = path.join(temp, "b");
      fs.writeFileSync(file, JSON.stringify({ existing: "keep" }));
      expect(buildSettingsSnapshot(loadConfig(a)).change_review_mode).toBe("ask");
      for (const invalid of [false, null, "always", true, ""]) {
        expect(applySettingsPatch(a, { change_review_mode: invalid }).ok).toBe(false);
      }
      for (const mode of ["manual", "automatic", "ask"]) {
        expect(applySettingsPatch(a, { change_review_mode: mode }).settings.change_review_mode).toBe(mode);
        expect(loadConfig(b).changeReviewMode).toBe(mode);
        expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ existing: "keep", changeReviewMode: mode });
        expect(fs.existsSync(path.join(a, ".ufoo"))).toBe(false);
      }
      saveConfig(b, { changeReviewMode: "automatic", permissionMode: "supervised" });
      expect(JSON.parse(fs.readFileSync(getWorkspacePaths(b).configFile, "utf8"))).not.toHaveProperty("changeReviewMode");
      expect(loadConfig(b).changeReviewMode).toBe("ask");
    } finally {
      if (previous === undefined) delete process.env.UFOO_GLOBAL_CONFIG_PATH;
      else process.env.UFOO_GLOBAL_CONFIG_PATH = previous;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
