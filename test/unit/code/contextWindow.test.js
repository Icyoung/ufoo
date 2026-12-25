"use strict";

const {
  contextTokensFromUsage,
  resolveModelContextLimit,
  formatTokensK,
  formatContextMeter,
  buildContextMeter,
} = require("../../../src/code/contextWindow");

describe("contextWindow", () => {
  test("sums Anthropic-style exclusive cache fields", () => {
    expect(contextTokensFromUsage({
      input: 1200,
      cacheRead: 800,
      cacheCreation: 300,
    })).toBe(2300);
  });

  test("does not double-count OpenAI cached subset of prompt_tokens", () => {
    expect(contextTokensFromUsage({
      input: 5000,
      cacheRead: 2000,
      cacheCreation: 1000,
      inputIncludesCache: true,
    })).toBe(5000);
  });

  test("resolves model context limits from id heuristics", () => {
    expect(resolveModelContextLimit("claude-opus-4-6")).toBe(200000);
    expect(resolveModelContextLimit("gpt-4o")).toBe(128000);
    expect(resolveModelContextLimit("gemini-2.5-pro")).toBe(1000000);
    expect(resolveModelContextLimit("kimi-k2.5")).toBe(256000);
    expect(resolveModelContextLimit("moonshot-v1-128k")).toBe(128000);
  });

  test("formats token counts in K", () => {
    expect(formatTokensK(0)).toBe("0");
    expect(formatTokensK(850)).toBe("850");
    expect(formatTokensK(12300)).toBe("12.3K");
    expect(formatTokensK(200000)).toBe("200K");
    expect(formatContextMeter({ usedTokens: 12300, limitTokens: 200000 })).toBe("12.3K / 200K");
  });

  test("buildContextMeter uses last usage occupancy and model limit", () => {
    const meter = buildContextMeter({
      usage: { input: 1500, cacheRead: 500, cacheCreation: 200 },
      model: "claude-sonnet-4-5",
    });
    expect(meter.usedTokens).toBe(2200);
    expect(meter.limitTokens).toBe(200000);
    expect(meter.label).toBe("2.2K / 200K");
  });

  test("resolves official subscription 258,400 window, public API 1,050,000/922,000, and proxy 200,000 fallback", async () => {
    const { resolveModelInputLimits } = require("../../../src/agents/runtime/context/contextWindow");
    const { createSlidingWindowManager } = require("../../../src/agents/runtime/context/slidingWindowManager");

    const subReq = {
      url: "https://chatgpt.com/backend-api/codex/responses",
      transport: "openai-responses",
      requestProfile: "codex-subscription",
      modelLimits: { contextWindow: 258400, source: "codex_models_cache" },
    };
    expect(resolveModelInputLimits("gpt-6.3-astra", subReq)).toEqual({ contextWindow: 258400 });
    expect(resolveModelContextLimit("gpt-6.3-astra", subReq)).toBe(258400);

    // Public API limits unchanged.
    const pubReq = {
      url: "https://api.openai.com/v1/responses",
      transport: "openai-responses",
      requestProfile: "openai-responses",
    };
    expect(resolveModelInputLimits("gpt-6.3-astra", pubReq)).toEqual({
      contextWindow: 1050000,
      maxInputTokens: 922000,
    });

    // Unknown compatible proxy ignores subscription modelLimits and falls back to 200,000.
    const proxyReq = {
      url: "https://proxy.example/backend-api/codex/responses",
      transport: "openai-responses",
      requestProfile: "codex-subscription",
      modelLimits: { contextWindow: 258400, source: "codex_models_cache" },
    };
    expect(resolveModelInputLimits("gpt-6.3-astra", proxyReq)).toBeNull();
    expect(resolveModelContextLimit("gpt-6.3-astra", proxyReq)).toBe(200000);

    // Verify exact slidingWindowManager budget numbers & provenance for official subscription (258400 -> 225632 hard, 191787 soft).
    const manager = createSlidingWindowManager();
    const prepared = await manager.prepare({
      model: "gpt-6.3-astra",
      transport: { name: "openai-responses" },
      request: subReq,
      messages: [{ role: "user", content: "hello" }],
      historyOffset: 0,
    });
    expect(prepared.meta.contextWindow).toBe(258400);
    expect(prepared.meta.hardInputLimit).toBe(225632);
    expect(prepared.meta.maxInputTokens).toBe(191787);
    expect(prepared.meta.contextWindowSource).toBe("codex_models_cache");

    // Public API provenance
    const pubPrepared = await manager.prepare({
      model: "gpt-6.3-astra",
      transport: { name: "openai-responses" },
      request: pubReq,
      messages: [{ role: "user", content: "hello" }],
      historyOffset: 0,
    });
    expect(pubPrepared.meta.contextWindowSource).toBe("openai_public_api");

    // Unknown proxy falls back to heuristic 200,000
    const proxyPrepared = await manager.prepare({
      model: "gpt-6.3-astra",
      transport: { name: "openai-responses" },
      request: proxyReq,
      messages: [{ role: "user", content: "hello" }],
      historyOffset: 0,
    });
    expect(proxyPrepared.meta.contextWindow).toBe(200000);
    expect(proxyPrepared.meta.contextWindowSource).toBe("heuristic");

    // Smaller explicit policy override wins over 258,400 and reports "configured".
    const capped = await createSlidingWindowManager({ policy: { contextWindowTokens: 120000 } }).prepare({
      model: "gpt-6.3-astra",
      transport: { name: "openai-responses" },
      request: subReq,
      messages: [{ role: "user", content: "hello" }],
      historyOffset: 0,
    });
    expect(capped.meta.contextWindow).toBe(120000);
    expect(capped.meta.contextWindowSource).toBe("configured");
  });
});
