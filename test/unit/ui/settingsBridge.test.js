"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  PROVIDER_OPTIONS,
  buildSettingsSnapshot,
  applySettingsPatch,
} = require("../../../src/ui/settingsBridge");

describe("settingsBridge", () => {
  test("buildSettingsSnapshot exposes provider settings and worker_defaults without launch modes", () => {
    const snap = buildSettingsSnapshot({
      launchMode: "terminal",
      agentProvider: "claude-cli",
    });
    expect(PROVIDER_OPTIONS.some((opt) => opt.value === "claude-cli")).toBe(true);
    expect(snap).not.toHaveProperty("launch_mode");
    expect(snap.agent_provider).toBe("claude-cli");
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
});
