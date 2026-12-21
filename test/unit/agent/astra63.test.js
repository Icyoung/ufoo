"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveModelCapabilities, buildModelDetails, clampEffortForModel } = require("../../../src/agents/providers/modelCapabilities");
const { listProviderModels } = require("../../../src/agents/providers/modelsCatalog");
const { buildResponsesPayload, attachResponsesReasoningItems, parseResponsesEvents } = require("../../../src/agents/providers/transports/responsesProtocol");
const { resolveModelInputLimits } = require("../../../src/agents/runtime/context/contextWindow");
const { estimateModelInputCost } = require("../../../src/coordination/history/modelInputCost");
const { CodexSdkThread } = require("../../../src/agents/providers/codexThreadProvider");
const { saveConfig, loadConfig } = require("../../../src/config");
const { createAgentSettingsController } = require("../../../src/ui/agentSettingsController");
const { applySettingsPatch } = require("../../../src/ui/settingsBridge");
const { buildGroupModelArgs, validateModelConfig } = require("../../../src/orchestration/groups/modelConfig");

const model = "gpt-6.3-astra";
const provider = "codex-cli";
const fixed = ["low", "medium", "high", "xhigh", "max"];
const levels = [...fixed, "ultra", "persistent"];
const subscription = { model, provider: "codex", requestProfile: "codex-subscription" };
const api = { model, provider: "openai", requestProfile: "openai-responses" };
const details = { id: model, effort_levels: levels, supports_effort: true, default_effort: "medium" };

describe("GPT-6.3 Astra channel and effort selection", () => {
  let root;
  let prevCodexHome;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-astra-"));
    prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = root;
  });
  afterEach(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("catalog capabilities survive the second normalization in the UI host", async () => {
    for (const offered of [levels, fixed.slice(0, 3)]) {
      const result = await listProviderModels({ ...subscription, transport: "codex-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex", skipCache: true, codexHome: root,
        fetchImpl: async () => new Response(JSON.stringify({ models: [{ slug: model, visibility: "list",
          supported_reasoning_levels: offered.map(effort => ({ effort })), default_reasoning_level: "low" }] })) });
      expect(buildModelDetails({ provider, models: result.models, catalogMeta: result.modelDetails, codexHome: root }))
        .toEqual([{ ...details, effort_levels: offered, default_effort: "low" }]);
    }
    expect(resolveModelCapabilities({ provider, model, codexHome: root })).toEqual(details);
    expect(resolveModelCapabilities({ provider: "openai", model }).effort_levels).toEqual(fixed);
    expect(resolveModelCapabilities(api).effort_levels).toEqual([...fixed, "persistent"]);
    expect(resolveModelCapabilities({ provider, model: "gpt-6.2-sol", codexHome: root }).effort_levels).not.toContain("persistent");
    expect(clampEffortForModel({ provider, model: "gpt-6-luna", effort: "persistent", codexHome: root })).toBe("medium");
  });

  test("settings, main TUI, SDK and group configuration preserve the selected option", async () => {
    saveConfig(root, { agentProvider: provider, agentModel: "gpt-6.1-sol" });
    const controller = createAgentSettingsController({ getProjectRoot: () => root, publish() {},
      applyPatch: async patch => applySettingsPatch(root, patch), confirmModel: async () => ({ allowed: true }),
      listModels: async () => ({ ok: true, models: [model], modelDetails: [details] }),
    });
    const menu = await controller.completions("/model " + model + " ");
    expect(menu["/model/thinking"].map(row => row.id)).toEqual(levels);
    const sdk = new CodexSdkThread({ modelProvider: provider, model });
    for (const level of levels) {
      expect((await controller.applyModel(model, level)).ok).toBe(true);
      expect(loadConfig(root)).toMatchObject({ agentModel: model, agentThinking: level });
      expect(sdk.configure({ model, thinkingLevel: level }).thinkingLevel).toBe(level);
      const codex = { model, reasoning_effort: level };
      expect(validateModelConfig({ codex }, "model_config")).toEqual([]);
      expect(buildGroupModelArgs("codex", codex)).toContain('model_reasoning_effort="' + level + '"');
    }
    expect(sdk.configure({ model: "gpt-6-luna" }).thinkingLevel).toBe("medium");
    expect(applySettingsPatch(root, { worker_defaults: { codex: { provider, model, thinking: "persistent" } } })
      .settings.worker_defaults.codex.thinking).toBe("persistent");
  });

  test("fixed effort and the two Codex aliases match their wire protocols", () => {
    for (const request of [api, subscription]) {
      for (const effort of fixed) expect(buildResponsesPayload({ ...request, reasoningEffort: effort }).reasoning.effort).toBe(effort);
      expect(buildResponsesPayload({ ...request, reasoningEffort: "none" }).reasoning.effort).toBe("low");
    }
    expect(buildResponsesPayload({ ...subscription, reasoningEffort: "ultra" }).reasoning.effort).toBe("xhigh");
    expect(buildResponsesPayload({ ...subscription, reasoningEffort: "persistent" }).reasoning)
      .toEqual({ effort: "disabled", context: "all_turns" });
    expect(buildResponsesPayload({ ...api, reasoningEffort: "ultra" }).reasoning.effort).toBe("max");
  });

  test("provider restrictions apply to manual effort input and persistent must be explicit", async () => {
    saveConfig(root, { agentProvider: provider, agentModel: model, agentThinking: "medium" });
    const { modelForSettingsCheck } = require("../../../src/agents/providers/modelSettings");
    expect(modelForSettingsCheck({ agent_thinking: "high" }, loadConfig(root))).toBe(model);
    expect(modelForSettingsCheck({ permission_mode: "supervised" }, loadConfig(root))).toBe("");
    const controller = createAgentSettingsController({ getProjectRoot: () => root, publish() {},
      applyPatch: async patch => applySettingsPatch(root, patch),
      confirmModel: async () => ({ allowed: true, catalog: { requestProfile: "openai-responses" } }),
    });
    expect((await controller.applyModel(model, "ultra")).ok).toBe(false);
    expect(loadConfig(root).agentThinking).toBe("medium");
    const caps = { provider, model, serverMeta: { supported_reasoning_levels: ["persistent", "low"], default_reasoning_level: "persistent" } };
    expect(clampEffortForModel({ ...caps, effort: "ultra" })).toBe("low");
    expect(clampEffortForModel(caps)).toBe("low");
    expect(clampEffortForModel({ ...caps, effort: "persistent" })).toBe("persistent");
    const unavailable = await listProviderModels({ ...api, transport: "openai-responses",
      baseUrl: "https://api.openai.com/v1", skipCache: true, fetchImpl: async () => new Response(null, { status: 503 }) });
    expect(unavailable).toMatchObject({ ok: false, requestProfile: "openai-responses" });
  });

  test("subscription policies respect the local run deadline and only reference tools in scope", () => {
    const deadlineMs = Date.now() + 300000;
    const persistent = buildResponsesPayload({ ...subscription, deadlineMs, reasoningEffort: "persistent" });
    expect(persistent.input.at(-1)).toMatchObject({ role: "developer" });
    expect(persistent.input.at(-1).content[0].text).toContain(new Date(deadlineMs).toISOString());
    expect(persistent.tools).toBeUndefined();
    const ultra = buildResponsesPayload({ ...subscription, reasoningEffort: "ultra",
      tools: [{ type: "function", function: { name: "missions__create" } }] });
    expect(ultra.input.at(-1).content[0].text).toContain("bounded Mission");
    const discover = buildResponsesPayload({ ...subscription, reasoningEffort: "ultra",
      tools: [{ type: "function", function: { name: "tools__search", parameters: { type: "object",
        properties: { query: { type: "string", enum: ["missions"] } } } } }] });
    expect(discover.input.at(-1).content[0].text).toContain("tools__search");
    expect(ultra.reasoning).toEqual({ effort: "xhigh", context: "all_turns" });
    expect(buildResponsesPayload({ ...subscription, model: "gpt-6-luna", reasoningEffort: "persistent" }).reasoning.effort).toBe("medium");
    expect(validateModelConfig({ claude: { reasoning_effort: "persistent" } }, "config")).toHaveLength(1);
  });

  test("an API-key Codex profile retains public limits during settings normalization and switching", () => {
    const requestProfile = "openai-responses";
    const opts = { provider, model, requestProfile, codexHome: root };
    expect(resolveModelCapabilities(opts).effort_levels).toEqual([...fixed, "persistent"]);
    expect(resolveModelCapabilities({ ...opts, serverMeta: { supported_reasoning_levels: [] } }).supports_effort).toBe(false);
    const catalog = { requestProfile, modelDetails: [resolveModelCapabilities(opts)] };
    const result = applySettingsPatch(root, { agent_provider: provider, agent_model: model, agent_thinking: "ultra" }, { catalog });
    expect(result.settings.agent_thinking).toBe("max");
    expect(applySettingsPatch(root, { agent_thinking: "persistent" }, { catalog }).settings.agent_thinking).toBe("persistent");
    expect(applySettingsPatch(root, { agent_model: "gpt-6-luna" }).settings.agent_thinking).toBe("medium");
  });

  test("public API persistent mode keeps clock, reminders and the original deadline across tool results", () => {
    const items = [
      { type: "reasoning_deadline", deadline: "2026-12-17T00:00:00Z", reason: "activated" },
      { type: "current_time_reminder", current_time: "2026-12-16T00:00:01Z" },
      { type: "clock_call", call_id: "clock-a" }, { type: "clock_call_output", call_id: "clock-a", output: "now" },
      { type: "function_call", call_id: "call-a", name: "read", arguments: "{}" },
    ];
    const message = attachResponsesReasoningItems({ role: "assistant", tool_calls: [
      { id: "call-a", function: { name: "read", arguments: "{}" } },
    ] }, { output: items }, { model, channel: api.requestProfile });
    const args = { ...api, reasoningEffort: "persistent", messages: [message, { role: "tool", tool_call_id: "call-a", content: "ok" }],
      tools: [{ type: "function", function: { name: "read" } }] };
    const wire = buildResponsesPayload(args);
    expect(wire.reasoning).toEqual({ experimental: { persistent: { deadline: "24h" } } });
    expect(wire.tools.map(t => t.type)).toEqual(["function", "clock"]);
    expect(wire.input).toEqual([...items, { type: "function_call_output", call_id: "call-a", output: "ok" }]);
    expect(buildResponsesPayload({ ...args, reasoningEffort: "low" }).input.map(t => t.type))
      .toEqual(["function_call", "function_call_output"]);
    const parsed = parseResponsesEvents([{ data: { type: "response.incomplete", response: {
      status: "incomplete", incomplete_details: { reason: "reasoning_deadline_exceeded" },
    } } }]);
    expect(parsed.error.code).toBe("reasoning_deadline_exceeded");
  });

  test("dated API snapshots have the published context, input limits and pricing", () => {
    const dated = model + "-2026-12-01";
    const request = { url: "https://api.openai.com/v1/responses", transport: "openai-responses" };
    expect(resolveModelInputLimits(dated, request)).toEqual({ contextWindow: 1050000, maxInputTokens: 922000 });
    expect(resolveModelInputLimits(dated, { ...request, url: "https://example.test/v1/responses" })).toBeNull();
    expect(estimateModelInputCost({ channel: "openai-responses", model: dated,
      usage: { input: 2000, cacheRead: 1000, cacheCreation: 0, cacheWriteByTtl: {} } })).toBeCloseTo(0.0084);
  });
});
