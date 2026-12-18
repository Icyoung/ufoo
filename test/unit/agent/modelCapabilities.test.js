"use strict";

const {
  resolveModelCapabilities,
  clampEffortForModel,
  buildModelDetails,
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
});
