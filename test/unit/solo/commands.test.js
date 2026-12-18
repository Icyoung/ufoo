"use strict";

const {
  resolveSoloAgentType,
  buildPromptProfileCandidates,
} = require("../../../src/orchestration/solo/commands");

describe("solo commands helpers", () => {
  test("resolveSoloAgentType respects explicit aliases", () => {
    expect(resolveSoloAgentType({}, "uclaude")).toBe("claude");
    expect(resolveSoloAgentType({}, "openai")).toBe("codex");
    expect(resolveSoloAgentType({}, "ugrok")).toBe("grok");
    expect(resolveSoloAgentType({}, "xai")).toBe("grok");
    expect(resolveSoloAgentType({}, "ucode")).toBe("ucode");
    expect(resolveSoloAgentType({}, "ufoo")).toBe("");
  });

  test("resolveSoloAgentType falls back to defaultWorkerAgent independently of agentProvider", () => {
    expect(resolveSoloAgentType({ agentProvider: "claude-cli" }, "")).toBe("codex");
    expect(resolveSoloAgentType({ agentProvider: "codex-cli", defaultWorkerAgent: "claude" }, "")).toBe("claude");
    expect(resolveSoloAgentType({ agentProvider: "codex-cli", defaultWorkerAgent: "ucode" }, "")).toBe("ucode");
    expect(resolveSoloAgentType({ agentProvider: "codex-cli", defaultWorkerAgent: "acp:cursor" }, "")).toBe("acp:cursor");
  });

  test("buildPromptProfileCandidates includes id and summary", () => {
    const rows = buildPromptProfileCandidates({
      profiles: [
        { id: "design-critic", summary: "Audit the interface", source: "builtin" },
      ],
    });
    expect(rows).toEqual([
      { cmd: "design-critic", desc: "Audit the interface · builtin", source: "builtin" },
    ]);
  });
});
