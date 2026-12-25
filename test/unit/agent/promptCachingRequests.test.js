"use strict";

jest.mock("undici", () => ({
  ...jest.requireActual("undici"),
  fetch: (...args) => global.fetch(...args),
}));

const fs = require("fs");
const os = require("os");
const path = require("path");
const { runNativeAgentTask } = require("../../../src/code/nativeRunner");
const { createAgentHost } = require("../../../src/runtime/daemon/agentHost");
const { readAgentPerformance } = require("../../../src/coordination/history/agentTrace");
const { getNativeTransport } = require("../../../src/agents/providers/nativeTransport");
const { getUfooPaths } = require("../../../src/coordination/state/paths");

const model = "gpt-6.2-sol";
const auxModel = "gpt-6-luna";
const sessionId = "prompt-cache";

test("cache observations detect Claude effort and serialized tool schema reordering", () => {
  const { observeWireRequest } = require("../../../src/agents/providers/transports/requestCacheObservation");
  const observe = (effort, properties) => observeWireRequest({
    payload: { model: "claude-opus-5-5", output_config: { effort }, tools: [{ input_schema: { properties } }] },
    sessionId: "wire-order", transport: "anthropic-messages", credentials: "", startedAt: 0,
  });
  observe("low", { first: {}, second: {} });
  expect(observe("high", { first: {}, second: {} }).earliestChange.section).toBe("settings");
  expect(observe("high", { second: {}, first: {} }).earliestChange.section).toBe("tools");
});

function responsesResult(request, text, id = `resp-${request.model}`) {
  return new Response(JSON.stringify({
    id, object: "response", status: "completed", model: request.model,
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    usage: { input_tokens: 1000, output_tokens: 30, input_tokens_details: { cached_tokens: 100,
      cache_write_tokens: 300, cache_write_tokens_details: { ttl_30m_tokens: 100, ttl_12h_tokens: 200 } } },
  }), { headers: { "content-type": "application/json" } });
}

describe("prompt caching across both native entry points", () => {
  let root;
  let host;
  let oldEnv;
  let oldFetch;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-cache-requests-"));
    oldEnv = process.env;
    oldFetch = global.fetch;
    process.env = { ...oldEnv, UFOO_GLOBAL_CONFIG_PATH: path.join(root, "global.json") };
    for (const name of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "UFOO_CODEX_BASE_URL", "UFOO_UCODE_BASE_URL", "UFOO_UCODE_API_KEY"]) delete process.env[name];
    const authPath = path.join(root, "auth.json");
    fs.mkdirSync(path.join(root, ".ufoo"));
    fs.writeFileSync(path.join(root, ".ufoo", "config.json"), JSON.stringify({ codexAuthPath: authPath, agentProvider: "codex-cli", agentModel: model }));
    fs.writeFileSync(authPath, JSON.stringify({ tokens: { access_token: "test-oauth-token", account_id: "test-account" },
      expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
  });
  afterEach(async () => {
    if (host) await host.close();
    host = null;
    global.fetch = oldFetch;
    process.env = oldEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function entryPoint(entry, contextPolicy) {
    if (entry === "main") {
      host = createAgentHost({ projectRoot: root, provider: "codex", model, contextPolicy });
      return async (prompt, requestId) => (await host.runPrompt({ prompt, requestId, sessionId })).payload.runtime.taskRunId;
    }
    let messages = [];
    return async (prompt, logicalTurnId) => {
      const result = await runNativeAgentTask({ workspaceRoot: root, provider: "codex", model, prompt, sessionId,
        systemPrompt: "You are ucode.", logicalTurnId, contextPolicy, messages });
      expect(result.ok).toBe(true);
      messages = result.messages;
      return logicalTurnId;
    };
  }

  test.each([[{}, 1_050_000], [{ contextWindowTokens: 48000 }, 48000]])("reports the effective window in live and final ucode meters with %j", async (contextPolicy, expected) => {
    process.env.OPENAI_API_KEY = "test-api-key";
    global.fetch = jest.fn(async (_url, { body }) => responsesResult(JSON.parse(body), "done"));
    const onContextUsage = jest.fn();
    const result = await runNativeAgentTask({ workspaceRoot: root, provider: "codex", model, prompt: "continue", sessionId,
      contextPolicy, onContextUsage });
    expect(result.ok).toBe(true);
    expect(result.contextMeter.limitTokens).toBe(expected);
    expect(onContextUsage).toHaveBeenCalledWith(expect.objectContaining({ limitTokens: expected }));
  });

  test("a managed worker keeps its assignment and tools across a question, then releases them", async () => {
    const { createInternalCodingThread } = require("../../../src/code/internalThread");
    const calls = [];
    global.fetch = jest.fn(async (_url, { body }) => {
      const request = JSON.parse(body);
      calls.push(request);
      if (calls.length > 1) return responsesResult(request, "done");
      return new Response(JSON.stringify({ object: "response", status: "completed", model, output: [
        { type: "function_call", call_id: "question", name: "request_user_input",
          arguments: JSON.stringify({ kind: "choice", prompt: "Which module?", options: ["parser", "lexer"] }) },
      ] }), { headers: { "content-type": "application/json" } });
    });
    const assignment = { taskId: "job", binding: { missionId: "m1", stepId: "s1" } };
    const worker = { runtimeContext: { requestKind: "worker-task", taskId: "job", taskRunId: "run-job" }, workerAssignment: assignment };
    const thread = createInternalCodingThread({ workspaceRoot: root, modelProvider: "codex", model });
    const run = async (prompt, options) => {
      for await (const event of thread.runStreamed(prompt, options)) expect(event).toBeDefined();
    };
    try {
      await run("Inspect one module.", worker);
      expect(thread.pendingAssignment).toEqual(assignment);
      await run("parser", worker);
      expect(thread.pendingAssignment).toBeNull();
      await run("New independent request.");
    } finally {
      await thread.close();
    }
    const requests = calls.filter(req => req.tools?.length);
    expect(requests).toHaveLength(3);
    const systemText = (req) => [
      req.input?.[0]?.role === "developer" ? req.input[0].content?.[0]?.text : "",
      req.instructions,
    ].filter(Boolean).join("\n\n");
    for (const req of requests.slice(0, 2)) {
      const tools = req.tools.map(tool => tool.name);
      expect(systemText(req)).toContain("ufoo delegated assignment");
      expect(tools).toEqual(expect.arrayContaining(["request_user_input", "history__read_turn", "exec_command", "edit_file"]));
      expect(tools).not.toContain("tasks__start");
      expect(req.tools.find(t => t.name === "tools__search").parameters.properties.query.enum).not.toContain("plans");
    }
    expect(systemText(requests[2])).not.toContain("ufoo delegated assignment");
    expect(requests[2].tools.find(t => t.name === "tools__search").parameters.properties.query.enum).toContain("plans");
    expect(requests[2].tools.map(t => t.name)).toEqual(expect.arrayContaining(["tools__search", "tasks__start"]));
  });

  test("empty native sessions skip shell checks and pick up a new legacy decision", async () => {
    delete process.env.AI_CONTEXT_DECISIONS_DIR;
    const { buildSessionStablePrefix } = require("../../../src/code/context/promptLayers");
    const prefix = () => buildSessionStablePrefix({ workspaceRoot: root, provider: "codex", model });
    expect(prefix()).not.toContain("ufoo ctx decisions -l");
    const dir = path.join(getUfooPaths(root).contextDir, "DECISIONS");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "001.md"), "# Decision");
    expect(prefix()).toContain("ufoo ctx decisions -l");
  });

  describe.each(["main", "ucode"])("%s", entry => {
    test.each(["sliding", "stable-prefix"])("observes a real off-window transcript page only once after the model receives it (%s)", async cacheStrategy => {
      process.env.OPENAI_API_KEY = "test-api-key";
      const { createTurnIndexStore } = require("../../../src/agents/runtime/context/turnIndexStore");
      const { runNaturalLanguageTask } = require("../../../src/code/agent");
      const contextPolicy = { rawTurnCount: 2, hardMaxTurns: 2, minKeepTurns: 1, cacheStrategy, maxInputTokens: 30000 };
      const state = { workspaceRoot: root, provider: "codex", model, contextPolicy, sessionId, nlMessages: [] };
      const run = entry === "main" ? entryPoint(entry, contextPolicy) : async prompt => {
        const result = await runNaturalLanguageTask(prompt, state, { forceDirect: true });
        expect(result.ok).toBe(true);
      };
      const marker = "the ledger closes at garden gate forty two";
      const calls = [];
      const steps = [];
      global.fetch = jest.fn(async (_url, { body }) => {
        const request = JSON.parse(body);
        calls.push(request);
        const args = steps.shift();
        const filler = cacheStrategy === "stable-prefix" && calls.length <= 8 ? " more".repeat(2400) : "ok";
        if (!args) return responsesResult(request, calls.length === 1 ? "ordinary words ".repeat(360) + marker + " the rest".repeat(50) : filler);
        return new Response(JSON.stringify({ object: "response", status: "completed",
          output: [{ type: "function_call", name: args.mode === "search" ? "history__search_contents" : "history__read_turn", call_id: "read-" + calls.length, arguments: JSON.stringify({ ...args, mode: undefined }) }] }),
        { headers: { "content-type": "application/json" } });
      });
      await run("Remember the Rivermill table.", "first");
      for (let i = 0; i < 7; i++) await run(`Look at change ${i} for search.`, "other-" + i);
      const store = createTurnIndexStore({ workspaceRoot: root, namespace: entry, sessionId });
      const turnId = store.listTurns()[0].turnId;
      steps.push({ mode: "search", query: "Rivermill" }, { mode: "detail", query: "the ledger closes",
        ...(cacheStrategy === "stable-prefix" && { turn_id: turnId }) },
        { mode: "search", query: "wwvvzzzqqq" });
      await run("Recall the Rivermill table exactly.", "last");
      expect(calls).toHaveLength(12);
      expect(JSON.stringify(calls[8].input)).not.toContain(marker);
      expect(JSON.stringify(calls[9].input)).not.toContain(marker);
      expect(JSON.stringify(calls[10].input)).toContain(marker);
      const report = readAgentPerformance(root).harness;
      const engine = entry === "main" ? "ufoo" : "ucode";
      expect(report[engine]).toMatchObject({ tasks: 9, execution: { completed: 9 },
        history: { withRawRead: 1, withOutsideRead: 1, completedAfterOutsideRead: 1,
          observedInputs: 12, searches: 2, searchHits: 1, emptySearches: 1, details: 1,
          literalLookups: 1, literalDelivered: 1, rawPages: 1, rawDelivered: 1, outsideDelivered: 1, errors: 0, unconfirmed: 0 } });
      const latest = report.recent[0].history;
      if (cacheStrategy === "stable-prefix") expect(report[engine].history.budgetShrinks).toBeGreaterThan(0);
      expect(report[engine].history.overflowRetries).toBe(0);
      expect(latest.included).toBeGreaterThan(0);
      expect(latest.included).toBeLessThanOrEqual(latest.candidates);
      expect(latest.reads[1]).toMatchObject({ mode: "detail", turnId, page: 2, lookup: "matched", delivery: "intact",
        source: entry === "main" ? "runtime" : "journal", location: "outside" });
      expect(JSON.stringify(report)).not.toMatch(/the ledger closes|Rivermill|wwvvzzz/);
    });

    test("unconfigured auxiliary model makes only foreground requests", async () => {
      process.env.OPENAI_API_KEY = "test-api-key";
      const models = [];
      global.fetch = jest.fn(async (_url, { body }) => {
        const request = JSON.parse(body);
        models.push(request.model);
        return responsesResult(request, "done");
      });
      const run = entryPoint(entry, { rawTurnCount: 2, hardMaxTurns: 3, awaitEnrich: true });
      for (let i = 0; i < 9; i++) await run(`Inspect module step ${i}.`, `check-${i}`);
      expect(models).toEqual(Array(9).fill(model));
    });

    test.each([
      ["API key", "https://api.openai.com/v1/responses", "openai-responses"],
      ["subscription", "https://chatgpt.com/backend-api/codex/responses", "codex-subscription"],
      ["proxy override", "https://proxy.example/backend-api/codex/responses", "responses-compatible"],
    ])("routes the foreground and enrichment through %s", async (credential, url, channel) => {
      if (credential === "API key") process.env.OPENAI_API_KEY = "test-api-key";
      if (credential === "proxy override") process.env.UFOO_CODEX_BASE_URL = "https://proxy.example/backend-api/codex";
      global.fetch = jest.fn(async (_url, { body }) => {
        const payload = JSON.parse(body);
        return responsesResult(payload, payload.model === auxModel ? '{"topic":"summary"}' : "done");
      });
      const run = entryPoint(entry, { auxModel, awaitEnrich: true });
      const taskRunId = await run("Complete the caching task.", "cache-request");
      expect(global.fetch).toHaveBeenCalledTimes(2);
      for (const [sentUrl, options] of global.fetch.mock.calls) {
        expect(sentUrl).toBe(url);
        const body = JSON.parse(options.body);
        const headers = new Headers(options.headers);
        expect(body.model).toMatch(/^gpt-6/);
        expect(body.prompt_cache_options).toBeUndefined();
        if (channel === "codex-subscription") {
          expect(body.max_output_tokens).toBeUndefined();
          expect(headers.get("session-id")).toContain(sessionId);
          expect(headers.get("chatgpt-account-id")).toBe("test-account");
        } else {
          expect(body.max_output_tokens).toBeGreaterThan(0);
          expect(headers.get("session-id")).toBeNull();
          expect(headers.get("chatgpt-account-id")).toBeNull();
        }
      }
      const { modelRequests, modelCost } = readAgentPerformance(root, { task_id: taskRunId }).runs[0];
      expect(modelRequests.map(request => [request.purpose, request.model, request.channel])).toEqual([
        ["foreground", model, channel], ["turn_enrich", auxModel, channel],
      ]);
      expect(modelCost.pricedRequests).toBe(channel === "openai-responses" ? 2 : 0);
    });

    test.each([
      ["sliding", 1],
      ["stable-prefix", 2],
    ])("attributes retrieval and a late enrichment to their originating foreground task (%s)", async (cacheStrategy, expectedStrategy) => {
      process.env.OPENAI_API_KEY = "test-api-key";
      let blockEnrichment = false;
      let unblockEnrichment;
      const enrichmentGate = new Promise(resolve => { unblockEnrichment = resolve; });
      let foregroundCount = 0;
      const foregroundBodies = [];
      global.fetch = jest.fn(async (_url, { body }) => {
        const payload = JSON.parse(body);
        const sysText = String(payload.instructions || payload.input?.find(i => i.role === "developer")?.content?.[0]?.text || "");
        if (sysText.startsWith("Select relevant")) return responsesResult(payload, '{"isNewTopic":true}', "resp-topic");
        if (payload.model === auxModel) {
          if (blockEnrichment) await enrichmentGate;
          return responsesResult(payload, '{"topic":"summary"}', "resp-enrichment");
        }
        foregroundCount += 1;
        foregroundBodies.push(payload);
        const reply = cacheStrategy === "stable-prefix" && foregroundCount <= 8 ? " filler".repeat(2200) : "done";
        return responsesResult(payload, reply, "resp-foreground");
      });
      const policy = cacheStrategy === "stable-prefix"
        ? { auxModel, cacheStrategy, rawTurnCount: 2, hardMaxTurns: 3, maxInputTokens: 28000, enableModelSelector: true, backgroundEnrich: true }
        : { auxModel, cacheStrategy, rawTurnCount: 2, hardMaxTurns: 3, enableModelSelector: true, backgroundEnrich: true };
      const run = entryPoint(entry, policy);
      for (let index = 0; index < 8; index++) await run(`Please inspect the current module step ${index}.`, `primer-${index}`);
      blockEnrichment = true;
      const taskRunId = await run("Where did things stand on this question?", "cost-task");
      const metrics = () => readAgentPerformance(root, { task_id: taskRunId }).runs[0];
      const pending = metrics();
      expect(pending.status).toBe("completed");
      expect(pending.modelRequests.map(request => [request.purpose, request.status])).toEqual([
        ["topic_select", "completed"], ["foreground", "completed"], ["turn_enrich", "started"],
      ]);
      expect(pending.modelCost.inputCostUsd).toBeNull();
      expect(pending.timings.firstTextMs).not.toBeNull();
      unblockEnrichment();
      await new Promise(resolve => setImmediate(resolve));
      const settled = metrics();
      expect(settled.modelRequests.map(request => request.providerRequestId)).toEqual(["resp-topic", "resp-foreground", "resp-enrichment"]);
      expect(new Set(settled.modelRequests.map(request => request.modelRequestId)).size).toBe(3);
      expect(settled.modelCost).toMatchObject({ requests: 3, pricedRequests: 3, cacheRead: 300, cacheCreation: 900 });
      expect(settled.modelCost.inputCostUsd).toBeCloseTo(0.002707, 8);
      expect(settled.timings.firstTextMs).toBe(pending.timings.firstTextMs);
      expect(settled.modelRequests[1].cache).toMatchObject({ channel: "openai-responses", strategyVersion: expectedStrategy,
        startIntervalMs: expect.any(Number), prefixDigest: expect.stringMatching(/^[a-f0-9]{64}$/), commonPrefixEstimatedTokens: expect.any(Number) });
      expect(settled.modelRequests[1].cache.earliestChange).toMatchObject({ section: expect.any(String), index: expect.any(Number) });
      if (cacheStrategy === "stable-prefix") {
        expect(foregroundBodies.at(-1).instructions).toBeUndefined();
        expect(foregroundBodies.at(-1).input[0].role).toBe("developer");
      }
    });
  });

  test("selects at most four Claude wire breakpoints and records both usage TTLs", async () => {
    let captured;
    global.fetch = jest.fn(async (_url, { body }) => {
      captured = JSON.parse(body);
      return new Response(JSON.stringify({ id: "msg-claude", model: "claude-opus-5-5", content: [{ type: "text", text: "done" }],
        usage: { input_tokens: 200, output_tokens: 11, cache_read_input_tokens: 400, cache_creation_input_tokens: 300,
          cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } },
      }), { headers: { "content-type": "application/json" } });
    });
    const ephemeral = { type: "ephemeral" };
    const historical = { role: "assistant", content: [{ type: "text", text: "historical text", cache_control: ephemeral },
      { type: "thinking", thinking: "private thought", signature: "sig", cache_control: ephemeral }] };
    Object.defineProperty(historical, Symbol.for("ufoo.stableHistoryBoundary"), { value: true });
    const messages = [historical, { role: "user", content: [{ type: "tool_result", tool_use_id: "old-call", content: "result" },
      { type: "text", text: "", cache_control: ephemeral }] }];
    const result = await getNativeTransport("anthropic-messages").runTurn({ url: "https://api.anthropic.com/v1/messages", apiKey: "test-key",
      systemBlocks: ["permanent", "project", "epoch"].map(text => ({ text, cacheable: true })), messages, model: "claude-opus-5-5",
      tools: [{ cache_control: ephemeral, function: { name: "read", description: "Read", parameters: { type: "object" } } }],
    });
    const marked = [...captured.tools, ...captured.system, ...captured.messages.flatMap(message => message.content)].filter(block => block.cache_control);
    expect(marked.map(block => block.text || block.type)).toEqual(["project", "epoch", "historical text", "tool_result"]);
    expect(historical.content[1].cache_control).toBe(ephemeral);
    expect(result.usage).toMatchObject({ input: 200, output: 11, cacheRead: 400, cacheCreation: 300,
      inputIncludesCache: false, cacheWriteByTtl: { "5m": 100, "1h": 200 } });
  });

  test.each(["codex", "claude"])("a paused %s turn switches provider with the tool question and answer paired", async start => {
    const { applySettingsPatch } = require("../../../src/ui/settingsBridge");
    const next = start === "claude" ? "codex" : "claude";
    const models = { codex: model, claude: "claude-two" };
    const settings = provider => ({ agent_provider: provider + "-cli", agent_model: models[provider] });
    applySettingsPatch(root, settings(start));
    const resolveProvider = async ({ provider, model }) => ({
      provider, model, transport: provider === "claude" ? "anthropic-messages" : "openai-responses",
      baseUrl: "https://runtime.invalid/v1", auth: { apiKey: "test-api-key" },
    });
    host = createAgentHost({ projectRoot: root, resolveProvider });
    const input = { kind: "choice", prompt: "Which module?", options: ["parser", "lexer"] };
    const json = body => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    const question = start === "codex"
      ? { object: "response", status: "completed", model, output: [
          { type: "reasoning", id: "prior", encrypted_content: "previous-cipher", summary: [] },
          { type: "function_call", call_id: "question", name: "request_user_input", arguments: JSON.stringify(input) },
        ] }
      : { content: [{ type: "tool_use", id: "question", name: "request_user_input", input }], usage: {} };
    global.fetch = jest.fn().mockResolvedValueOnce(json(question)).mockResolvedValueOnce(next === "claude"
      ? json({ content: [{ type: "text", text: "Continuing." }], usage: {} })
      : responsesResult({ model }, "Continuing."));
    const first = await host.runPrompt({ prompt: "Choose the module.", sessionId });
    expect(first.payload.runtime.status).toBe("waiting_user");
    expect(applySettingsPatch(root, settings(next)).ok).toBe(true);
    const runtime = host.getSession(sessionId);
    const resumed = await runtime.resume({ interactionId: first.payload.runtime.interaction.id, answer: "1" });
    expect((await runtime.wait(resumed.taskRunId)).status).toBe("completed");
    const request = JSON.parse(global.fetch.mock.calls[1][1].body);
    if (next === "claude") {
      expect(request.messages.flatMap(message => message.content)).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "tool_use", id: "question", name: "request_user_input" }),
        expect.objectContaining({ type: "tool_result", tool_use_id: "question", content: expect.stringContaining("parser") }),
      ]));
      expect(JSON.stringify(request.messages)).not.toContain("previous-cipher");
    } else {
      expect(request.input).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "function_call", call_id: "question", name: "request_user_input" }),
        expect.objectContaining({ type: "function_call_output", call_id: "question", output: expect.stringContaining("parser") }),
      ]));
    }
  });

  test("Responses retains ordered encrypted items and pairs the answer after ask_user and restart", async () => {
    process.env.OPENAI_API_KEY = "test-api-key";
    const captures = {};
    const createHost = () => createAgentHost({ projectRoot: root, provider: "codex", model,
      contextPolicy: { cacheStrategy: "stable-prefix", backgroundEnrich: false, enableModelSelector: false } });
    const read = { type: "function_call", call_id: "read-one", name: "read_file", arguments: '{"path":"report.txt"}' };
    const ask = { type: "function_call", call_id: "ask-one", name: "request_user_input", arguments: '{"kind":"choice","prompt":"Which file?","options":["a","b"]}' };
    fs.writeFileSync(path.join(root, "report.txt"), "review report");
    for (const restart of [false, true]) {
      const comparisonSession = restart ? "reopened" : "continuous";
      let callNumber = 0;
      global.fetch = jest.fn(async (_url, { body }) => {
        const request = JSON.parse(body);
        const current = callNumber++;
        if (current === 2) {
          captures[comparisonSession] = request;
          return responsesResult(request, "done");
        }
        const output = [
          { type: "reasoning", id: `rs-${current}`, encrypted_content: `cipher-${current}`, summary: [] },
          { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: `Progress ${current}` }] },
          current === 0 ? read : ask,
        ];
        return new Response(JSON.stringify({ object: "response", status: "completed", model, output }), { headers: { "content-type": "application/json" } });
      });
      host = createHost();
      const run = await host.runPrompt({ prompt: "Review the report and ask before choosing.", requestId: "question", sessionId: comparisonSession });
      expect(run.payload.runtime.status).toBe("waiting_user");
      const interactionId = run.payload.runtime.interaction.id;
      if (restart) { await host.close(); host = createHost(); await host.recover(); }
      const runtime = host.findRuntime({ interactionId });
      const accepted = await runtime.resume({ interactionId, answer: "1" });
      expect((await runtime.wait(accepted.taskRunId)).status).toBe("completed");
      expect(runtime.events().filter(event => event.type === "tool.started" && event.toolName === "read")).toHaveLength(1);
      await host.close();
      host = null;
    }
    const normalize = body => body.input.filter(item => item.type === "reasoning" || item.type?.startsWith("function_call") || item.phase)
      .map(item => {
        if (item.type !== "function_call_output") return item;
        const { interactionId, artifactId, ...output } = JSON.parse(item.output);
        return { ...item, output };
      });
    expect(normalize(captures.reopened)).toEqual(normalize(captures.continuous));
    expect(captures.reopened.input[0].role).toBe("developer");
    expect(captures.reopened.input.filter(item => item.type === "reasoning").map(item => item.encrypted_content)).toEqual(["cipher-0", "cipher-1"]);
    expect(captures.reopened.input.filter(item => item.type === "function_call_output").map(item => item.call_id)).toEqual(["read-one", "ask-one"]);
  });
});
