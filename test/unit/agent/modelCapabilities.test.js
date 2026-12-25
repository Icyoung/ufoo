"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  resolveModelCapabilities,
  clampEffortForModel,
  buildModelDetails,
  resolveCodexSubscriptionContextWindow,
} = require("../../../src/agents/providers/modelCapabilities");
const { normalizeThinkingLevel, THINKING_LEVEL_ORDER } = require("../../../src/agents/providers/thinkingLevels");

describe("thinkingLevels & modelCapabilities", () => {
  test("THINKING_LEVEL_ORDER includes minimal and ultra without collapsing ultra to max", () => {
    expect(THINKING_LEVEL_ORDER).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
    expect(normalizeThinkingLevel("minimal")).toBe("minimal");
    expect(normalizeThinkingLevel("ultra")).toBe("ultra");
    expect(normalizeThinkingLevel("xhigh")).toBe("xhigh");
    expect(normalizeThinkingLevel("max")).toBe("max");
  });

  test("Codex models expose accurate per-model effort levels including ultra and catalogMeta override", () => {
    const sol = resolveModelCapabilities({
      provider: "codex-cli",
      model: "gpt-6.2-sol",
      catalogMeta: {
        supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
        default_reasoning_level: "medium",
      },
    });
    expect(sol.supports_effort).toBe(true);
    expect(sol.effort_levels).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(sol.default_effort).toBe("medium");

    const luna = resolveModelCapabilities({
      provider: "codex-cli",
      model: "gpt-6-luna",
      catalogMeta: {
        supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
        default_reasoning_level: "medium",
      },
    });
    expect(luna.effort_levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(clampEffortForModel({
      provider: "codex-cli",
      model: "gpt-6-luna",
      effort: "ultra",
      catalogMeta: { supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"] },
    })).toBe("max");
  });

  test("Claude models accurately differentiate Opus 5.5, Opus 4.7, Opus 4.6, and Haiku 4.5", () => {
    const opus55 = resolveModelCapabilities({ provider: "claude-cli", model: "claude-opus-5-5" });
    expect(opus55.supports_effort).toBe(true);
    expect(opus55.effort_levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(clampEffortForModel({ provider: "claude-cli", model: "claude-opus-5-5", effort: "off" })).toBe("low");
    expect(clampEffortForModel({ provider: "claude-cli", model: "claude-opus-5-5", effort: "ultra" })).toBe("max");

    const opus47 = resolveModelCapabilities({ provider: "claude-cli", model: "claude-opus-4-7" });
    expect(opus47.effort_levels).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);

    const opus46 = resolveModelCapabilities({ provider: "claude-cli", model: "claude-opus-4-6" });
    expect(opus46.effort_levels).toEqual(["off", "low", "medium", "high", "max"]);
    expect(clampEffortForModel({ provider: "claude-cli", model: "claude-opus-4-6", effort: "xhigh" })).toBe("high");

    const haiku45 = resolveModelCapabilities({ provider: "claude-cli", model: "claude-haiku-4-5" });
    expect(haiku45.supports_effort).toBe(false);
    expect(haiku45.effort_levels).toEqual([]);
    expect(clampEffortForModel({ provider: "claude-cli", model: "claude-haiku-4-5", effort: "high" })).toBe("");
  });

  test("AGY models accurately reflect tier-suffixed models, Gemini 3 Pro, and Gemini 3 Flash", () => {
    const carbon = resolveModelCapabilities({ provider: "agy-cli", model: "gemini-4-carbon-high" });
    expect(carbon.effort_levels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(carbon.default_effort).toBe("high");

    const g3Pro = resolveModelCapabilities({ provider: "agy-cli", model: "gemini-3-pro" });
    expect(g3Pro.effort_levels).toEqual(["low", "high"]);
    expect(clampEffortForModel({ provider: "agy-cli", model: "gemini-3-pro", effort: "medium" })).toBe("low");

    const g3Flash = resolveModelCapabilities({ provider: "agy-cli", model: "gemini-3-flash" });
    expect(g3Flash.effort_levels).toEqual(["minimal", "low", "medium", "high"]);
  });

  test("buildModelDetails produces normalized detail objects for UI consumption", () => {
    const details = buildModelDetails({
      provider: "claude-cli",
      models: ["claude-opus-5-5", "claude-haiku-4-5"],
    });
    expect(details).toEqual([
      {
        id: "claude-opus-5-5",
        effort_levels: ["low", "medium", "high", "xhigh", "max"],
        default_effort: "medium",
        supports_effort: true,
      },
      {
        id: "claude-haiku-4-5",
        effort_levels: [],
        default_effort: "",
        supports_effort: false,
      },
    ]);
  });

  test("resolveCodexSubscriptionContextWindow validates Codex models_cache.json, enforces expiry without mtime change, and detects same-mtime replacement", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-codex-home-"));
    const cacheFile = path.join(tmpHome, "models_cache.json");
    const realNow = Date.now;
    let fakeNow = realNow();
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      // Missing file returns null.
      expect(resolveCodexSubscriptionContextWindow("gpt-6.3-astra", { codexHome: tmpHome })).toBeNull();

      // Valid observed gpt-6.3-astra metadata: 272000 * 95% = 258400 (must NOT use max_context_window 872000).
      fs.writeFileSync(cacheFile, JSON.stringify({
        fetched_at: new Date(fakeNow).toISOString(),
        models: [
          {
            slug: "gpt-6.3-astra",
            context_window: 272000,
            max_context_window: 872000,
            effective_context_window_percent: 95,
          },
          {
            slug: "bad-percent",
            context_window: 272000,
            effective_context_window_percent: 150,
          },
          {
            slug: "bool-percent",
            context_window: 272000,
            effective_context_window_percent: true,
          },
          {
            slug: "bad-window",
            context_window: 1024,
            effective_context_window_percent: 95,
          },
        ],
      }), "utf8");
      expect(resolveCodexSubscriptionContextWindow("gpt-6.3-astra", { codexHome: tmpHome })).toEqual({
        contextWindow: 258400,
        source: "codex_models_cache",
      });
      expect(resolveCodexSubscriptionContextWindow("bad-percent", { codexHome: tmpHome })).toBeNull();
      expect(resolveCodexSubscriptionContextWindow("bool-percent", { codexHome: tmpHome })).toBeNull();
      expect(resolveCodexSubscriptionContextWindow("bad-window", { codexHome: tmpHome })).toBeNull();

      // Advance clock by 31 days WITHOUT modifying file or mtime -> cache MUST expire!
      fakeNow += 31 * 24 * 60 * 60 * 1000;
      expect(resolveCodexSubscriptionContextWindow("gpt-6.3-astra", { codexHome: tmpHome })).toBeNull();

      // Restore clock and replace file preserving the exact same mtime -> stamp (size/ino/ctime) detects replacement!
      fakeNow = realNow();
      const origStat = fs.statSync(cacheFile);
      const tmpReplace = path.join(tmpHome, "models_cache.tmp.json");
      fs.writeFileSync(tmpReplace, JSON.stringify({
        fetched_at: new Date(fakeNow).toISOString(),
        models: [{ slug: "gpt-6.3-astra", context_window: 300000, effective_context_window_percent: 90 }],
      }), "utf8");
      fs.utimesSync(tmpReplace, origStat.atime, origStat.mtime);
      fs.renameSync(tmpReplace, cacheFile);
      expect(resolveCodexSubscriptionContextWindow("gpt-6.3-astra", { codexHome: tmpHome })).toEqual({
        contextWindow: 270000,
        source: "codex_models_cache",
      });

      // Malformed JSON is rejected safely.
      fs.writeFileSync(cacheFile, "{not-valid-json", "utf8");
      expect(resolveCodexSubscriptionContextWindow("gpt-6.3-astra", { codexHome: tmpHome })).toBeNull();
    } finally {
      nowSpy.mockRestore();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
