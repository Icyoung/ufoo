"use strict";

const { createProviderProxyServer } = require("../../../src/agents/providers/proxy");

function parseSseFrames(text) {
  const frames = [];
  const blocks = String(text || "").split(/\r?\n\r?\n/).filter((b) => b.trim());
  for (const block of blocks) {
    let event = "";
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    const rawData = dataLines.join("\n");
    let data = rawData;
    try { data = JSON.parse(rawData); } catch {}
    frames.push({ event, data });
  }
  return frames;
}

describe("cli2proxy local protocol bridge (providerProxyServer)", () => {
  let proxy;
  let capturedCalls;

  beforeEach(async () => {
    capturedCalls = [];
    proxy = createProviderProxyServer({
      projectRoot: process.cwd(),
      resolveUpstream: async ({ provider, model }) => ({
        provider,
        model: model || "mock-model",
        transport: provider === "agy-cli"
          ? "antigravity"
          : provider === "claude-cli"
            ? "anthropic-messages"
            : provider === "codex-cli"
              ? "openai-responses"
              : "openai-chat",
        baseUrl: "https://mock.upstream.local",
        auth: { apiKey: "mock-key", headers: {} },
      }),
      getTransport: (transportName) => ({
        async runTurn(opts) {
          capturedCalls.push({ transportName, opts });
          if (opts.onThinkingDelta) opts.onThinkingDelta("Let me check.");
          if (opts.onTextDelta) opts.onTextDelta("Hello from ");
          if (opts.onTextDelta) opts.onTextDelta(transportName);
          const hasToolTrigger = opts.messages.some((m) => JSON.stringify(m.content || "").includes("CALL_TOOL"));
          return {
            ok: true,
            text: `Hello from ${transportName}`,
            thinking: "Let me check.",
            toolCalls: hasToolTrigger
              ? [{ id: "call_1", name: "read_file", arguments: { path: "README.md" } }]
              : [],
            usage: { input_tokens: 42, output_tokens: 18 },
            stopReason: "end_turn",
          };
        },
      }),
    });
    await proxy.ensureStarted();
  });

  afterEach(async () => {
    if (proxy) await proxy.close();
  });

  test("rejects unauthenticated requests with 401", async () => {
    const res = await fetch(`${proxy.anthropicBaseUrl("codex-cli")}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(401);
  });

  test("bridges Anthropic /v1/messages SSE -> Codex openai-responses upstream (Claude harness on Codex API)", async () => {
    const res = await fetch(`${proxy.anthropicBaseUrl("codex-cli")}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": proxy.token,
      },
      body: JSON.stringify({
        model: "gpt-6.2-sol",
        stream: true,
        system: [{ type: "text", text: "You are a coding assistant." }],
        output_config: { effort: "xhigh" },
        tools: [{ name: "read_file", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
        messages: [{ role: "user", content: [{ type: "text", text: "CALL_TOOL please" }] }],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    const frames = parseSseFrames(body);
    const eventNames = frames.map((f) => f.event);
    expect(eventNames).toContain("message_start");
    expect(eventNames).toContain("content_block_delta");
    expect(eventNames).toContain("message_delta");
    expect(eventNames).toContain("message_stop");

    const textDeltas = frames
      .filter((f) => f.event === "content_block_delta" && f.data?.delta?.type === "text_delta")
      .map((f) => f.data.delta.text)
      .join("");
    expect(textDeltas).toBe("Hello from openai-responses");

    const thinkingDeltas = frames
      .filter((f) => f.event === "content_block_delta" && f.data?.delta?.type === "thinking_delta")
      .map((f) => f.data.delta.thinking)
      .join("");
    expect(thinkingDeltas).toBe("Let me check.");

    const toolStarts = frames.filter(
      (f) => f.event === "content_block_start" && f.data?.content_block?.type === "tool_use"
    );
    expect(toolStarts).toHaveLength(1);
    expect(toolStarts[0].data.content_block.name).toBe("read_file");

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0].transportName).toBe("openai-responses");
    expect(capturedCalls[0].opts.model).toBe("gpt-6.2-sol");
    expect(capturedCalls[0].opts.thinkingLevel).toBe("xhigh");
    expect(capturedCalls[0].opts.tools).toHaveLength(1);
  });

  test("bridges Anthropic /v1/messages -> Antigravity (AGY) upstream preserving Anthropic block shape", async () => {
    const res = await fetch(`${proxy.anthropicBaseUrl("agy-cli")}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${proxy.token}`,
      },
      body: JSON.stringify({
        model: "gemini-4-carbon-high",
        stream: false,
        thinking: { type: "enabled", budget_tokens: 16384 },
        messages: [
          { role: "user", content: [{ type: "text", text: "Hello AGY" }] },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.type).toBe("message");
    expect(json.role).toBe("assistant");
    expect(json.content.some((b) => b.type === "text" && b.text === "Hello from antigravity")).toBe(true);
    expect(json.usage).toEqual({ input_tokens: 42, output_tokens: 18 });
    expect(capturedCalls[0].transportName).toBe("antigravity");
    expect(capturedCalls[0].opts.thinkingLevel).toBe("xhigh");
  });

  test("bridges OpenAI /v1/responses SSE -> Anthropic upstream (Codex harness on Claude API)", async () => {
    const res = await fetch(`${proxy.responsesBaseUrl("claude-cli")}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${proxy.token}`,
      },
      body: JSON.stringify({
        model: "claude-opus-5-5",
        stream: true,
        instructions: "System prompt",
        reasoning: { effort: "high" },
        tools: [{ type: "function", name: "read_file", description: "Read", parameters: { type: "object" } }],
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "CALL_TOOL inspect" }] },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const frames = parseSseFrames(await res.text());
    const eventNames = frames.map((f) => f.event);
    expect(eventNames).toContain("response.created");
    expect(eventNames).toContain("response.reasoning_summary_text.delta");
    expect(eventNames).toContain("response.output_text.delta");
    expect(eventNames).toContain("response.function_call_arguments.done");
    expect(eventNames).toContain("response.completed");

    const text = frames
      .filter((f) => f.event === "response.output_text.delta")
      .map((f) => f.data.delta)
      .join("");
    expect(text).toBe("Hello from anthropic-messages");

    const completed = frames.find((f) => f.event === "response.completed");
    expect(completed.data.response.usage).toEqual({ input_tokens: 42, output_tokens: 18, total_tokens: 60 });
    expect(capturedCalls[0].transportName).toBe("anthropic-messages");
    expect(capturedCalls[0].opts.model).toBe("claude-opus-5-5");
    expect(capturedCalls[0].opts.thinkingLevel).toBe("high");
  });

  test("bridges OpenAI /v1/responses non-stream -> Antigravity (AGY) upstream (Codex harness on AGY API)", async () => {
    const res = await fetch(`${proxy.responsesBaseUrl("agy-cli")}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${proxy.token}`,
      },
      body: JSON.stringify({
        model: "gemini-4-carbon-high",
        stream: false,
        reasoning: { effort: "high" },
        input: "Explain this architecture",
      }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.object).toBe("response");
    expect(json.status).toBe("completed");
    expect(json.output.some((item) => item.type === "message" && item.content[0].text === "Hello from antigravity")).toBe(true);
    expect(capturedCalls[0].transportName).toBe("antigravity");
  });

  test("enforces tool_choice none, allowed_tools filtering, max_tokens > thinking budget, and uncached input_tokens deduction", async () => {
    const tools = [
      { type: "function", name: "read_file", description: "Read", parameters: { type: "object" } },
      { type: "function", name: "write_file", description: "Write", parameters: { type: "object" } },
    ];

    // 1. OpenAI Responses allowed_tools filters declared tools & ignores null reasoning.effort
    const resAllowed = await fetch(`${proxy.responsesBaseUrl("claude-cli")}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${proxy.token}` },
      body: JSON.stringify({
        model: "claude-opus-5-5",
        stream: false,
        reasoning: { effort: null },
        max_output_tokens: 512,
        tools,
        tool_choice: { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "read_file" }] },
        input: "Check readme",
      }),
    });
    expect(resAllowed.status).toBe(200);
    expect(capturedCalls[0].opts.tools.map((t) => t.function.name)).toEqual(["read_file"]);
    expect(capturedCalls[0].opts.thinkingLevel).toBe("");

    // 2. tool_choice: "none" drops all tools fail-closed
    const resNone = await fetch(`${proxy.anthropicBaseUrl("codex-cli")}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": proxy.token },
      body: JSON.stringify({
        model: "gpt-6.2-sol",
        stream: false,
        max_tokens: 1000,
        output_config: { effort: "high" },
        tools: [{ name: "read_file", description: "Read", input_schema: { type: "object" } }],
        tool_choice: { type: "none" },
        messages: [{ role: "user", content: "No tools please" }],
      }),
    });
    expect(resNone.status).toBe(200);
    expect(capturedCalls[1].opts.tools).toEqual([]);
    // High effort requires min budget 8192 + 1024 = 9216, bumping tiny max_tokens=1000
    expect(capturedCalls[1].opts.maxOutputTokens).toBeGreaterThanOrEqual(9216);

    // 3. Cached tokens deducted from Anthropic input_tokens when upstream inputIncludesCache=true
    const cacheProxy = createProviderProxyServer({
      projectRoot: process.cwd(),
      resolveUpstream: async ({ provider, model }) => ({
        provider,
        model: model || "gemini-4-carbon-high",
        transport: "antigravity",
        baseUrl: "https://mock.upstream.local",
        auth: { apiKey: "mock-key", headers: {} },
      }),
      getTransport: () => ({
        async runTurn(opts) {
          if (opts.onTextDelta) opts.onTextDelta("Partial ");
          if (JSON.stringify(opts.messages).includes("FAIL_MIDSTREAM")) {
            const err = new Error("rate limit exceeded");
            err.status = 429;
            throw err;
          }
          return {
            text: "Partial ",
            usage: { input: 100, output: 20, cacheRead: 60, inputIncludesCache: true },
          };
        },
      }),
    });
    await cacheProxy.ensureStarted();
    try {
      const resCache = await fetch(`${cacheProxy.anthropicBaseUrl("agy-cli")}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": cacheProxy.token },
        body: JSON.stringify({
          model: "gemini-4-carbon-high",
          stream: false,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      const cacheJson = await resCache.json();
      expect(cacheJson.usage).toEqual({
        input_tokens: 40,
        output_tokens: 20,
        cache_read_input_tokens: 60,
      });

      // 4. Mid-stream failure on Responses SSE preserves partial output item & rate_limit_exceeded error
      const resFail = await fetch(`${cacheProxy.responsesBaseUrl("agy-cli")}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cacheProxy.token}` },
        body: JSON.stringify({
          model: "gemini-4-carbon-high",
          stream: true,
          input: "FAIL_MIDSTREAM",
        }),
      });
      expect(resFail.status).toBe(200);
      const failFrames = parseSseFrames(await resFail.text());
      const failedEvt = failFrames.find((f) => f.event === "response.failed");
      expect(failedEvt).toBeDefined();
      expect(failedEvt.data.response.error.code).toBe("rate_limit_exceeded");
      expect(failedEvt.data.response.output).toHaveLength(1);
      expect(failedEvt.data.response.output[0].status).toBe("incomplete");
      expect(failedEvt.data.response.output[0].content[0].text).toBe("Partial ");
    } finally {
      await cacheProxy.close();
    }
  });
});

describe("proxy wire contracts", () => {
  let proxy, runTurn;
  const rawInput = '{"preserve":"the entire freeform string"}\n';
  const tools = [{ type: "custom", name: "edit" }];
  beforeEach(async () => {
    runTurn = jest.fn(async () => ({ text: "ok" }));
    proxy = createProviderProxyServer({
      resolveUpstream: async () => ({ transport: "openai-chat", model: "mock" }),
      getTransport: () => ({ runTurn }),
    });
    await proxy.ensureStarted();
  });
  afterEach(() => proxy.close());

  function post(wire, body, signal) {
    const url = wire === "responses" ? proxy.responsesBaseUrl("mock") + "/responses"
      : proxy.anthropicBaseUrl("mock") + "/v1/messages";
    return fetch(url, { method: "POST", headers: { authorization: "Bearer " + proxy.token },
      body: JSON.stringify(body), signal });
  }

  test.each(["responses", "anthropic"])("%s only streams on explicit request", async wire => {
    for (const stream of [undefined, false, true]) {
      const response = await post(wire, { stream });
      expect(response.headers.get("content-type")).toContain(stream ? "text/event-stream" : "application/json");
      if (stream) expect(parseSseFrames(await response.text()).length).toBeGreaterThan(0);
      else expect(await response.json()).toHaveProperty("id");
    }
  });

  test.each(["responses", "anthropic"])("%s cancels the upstream on SSE disconnect", async wire => {
    let confirmAbort;
    const aborted = new Promise(resolve => { confirmAbort = resolve; });
    runTurn.mockImplementation(async ({ signal, onTextDelta }) => {
      onTextDelta("first");
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      confirmAbort();
      return {};
    });
    const controller = new AbortController();
    const response = await post(wire, { stream: true }, controller.signal);
    await response.body.getReader().read();
    controller.abort();
    await aborted;
  });

  test.each([true, false])("custom tool round trip preserves raw input (stream=%s)", async stream => {
    runTurn.mockResolvedValueOnce({ toolCalls: [{ id: "call1", name: "edit", args: { input: rawInput } }] });
    const response = await post("responses", { stream, tools, tool_choice: { type: "custom", name: "edit" }, input: "Edit" });
    expect(runTurn.mock.calls[0][0]).toMatchObject({
      tools: [{ function: { name: "edit", parameters: { required: ["input"] } } }],
      toolChoice: { type: "tool", name: "edit" },
    });
    let output;
    if (stream) {
      const frames = parseSseFrames(await response.text());
      expect(frames.map(f => f.data)).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "response.custom_tool_call_input.delta", delta: rawInput }),
        expect.objectContaining({ type: "response.custom_tool_call_input.done", input: rawInput }),
      ]));
      output = frames.at(-1).data.response.output;
    } else output = (await response.json()).output;
    expect(output[0]).toMatchObject({ type: "custom_tool_call", call_id: "call1", input: rawInput });
    const next = await post("responses", { tools, input: [...output, {
      type: "custom_tool_call_output", call_id: "call1", output: "applied",
    }] });
    await next.json();
    expect(runTurn.mock.calls[1][0].messages).toMatchObject([
      { tool_calls: [{ id: "call1", function: { arguments: JSON.stringify({ input: rawInput }) } }] },
      { role: "tool", tool_call_id: "call1", content: "applied" },
    ]);
  });

  test("Anthropic any requires an upstream tool call", async () => {
    const response = await post("anthropic", { tools: [{ name: "edit", input_schema: { type: "object" } }],
      tool_choice: { type: "any" } });
    await response.json();
    expect(runTurn.mock.calls[0][0].toolChoice).toBe("required");
  });
});

test("custom proxy discovery queries the configured worker gateway with a Codex main agent", async () => {
  const http = require("http");
  const fs = require("fs");
  const path = require("path");
  const os = require("os");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-custom-models-"));
  const requests = [];
  const upstream = http.createServer((req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "local-model" }] }));
  });
  const proxy = createProviderProxyServer({ projectRoot: root });
  try {
    await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
    fs.mkdirSync(path.join(root, ".ufoo"));
    fs.writeFileSync(path.join(root, ".ufoo/config.json"), JSON.stringify({
      agentProvider: "codex-cli", agentBaseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
      agentApiKey: "local-test-key",
    }));
    await proxy.ensureStarted();
    const res = await fetch(proxy.responsesBaseUrl("custom") + "/models", {
      headers: { authorization: "Bearer " + proxy.token },
    });
    expect(await res.json()).toMatchObject({ data: [{ id: "local-model" }] });
    expect(requests).toEqual([{ path: "/v1/models", authorization: "Bearer local-test-key" }]);
  } finally {
    await proxy.close();
    await new Promise(resolve => {
      upstream.close(resolve);
      upstream.closeAllConnections();
    });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
