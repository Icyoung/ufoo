"use strict";

const {
  buildResponsesPayload,
  messagesToResponsesInput,
  parseResponsesSsePayload,
  responseUsage,
} = require("../../../../src/code/providers/responsesProtocol");

describe("Responses protocol projection", () => {
  test("subscription puts only the verified stable instruction prefix before history", () => {
    const systemBlocks = [
      { layer: "immutable", text: "rules" }, { layer: "sessionStable", text: "available skills" },
      { layer: "turnDynamic", text: "plan mode is active" },
    ];
    const options = { model: "gpt-6.2-sol", requestProfile: "codex-subscription", strategyVersion: 2, systemBlocks,
      instructions: systemBlocks.map(b => b.text).join("\n\n"), messages: [{ role: "user", content: "read B" }] };
    const payload = buildResponsesPayload(options);
    expect(payload.instructions).toBe("plan mode is active");
    expect(payload.input.map(m => [m.role, m.content[0].text])).toEqual([
      ["developer", "rules\n\navailable skills"], ["user", "read B"],
    ]);
    for (const override of [{ strategyVersion: 1 }, { requestProfile: "responses-compatible" }, { instructions: "custom override" }]) {
      const original = { ...options, ...override };
      const unchanged = buildResponsesPayload(original);
      expect(unchanged.instructions).toBe(original.instructions);
      expect(unchanged.input[0].role).toBe("user");
    }
    expect(buildResponsesPayload({ ...options, systemBlocks: systemBlocks.slice(0, 1), instructions: "rules" }).instructions).toBeTruthy();
  });
  test("reads official cached and written token fields without double counting input", () => {
    const response = { usage: { input_tokens: 1000, output_tokens: 20,
      input_tokens_details: { cached_tokens: 800, cache_write_tokens: 200 } } };
    expect(responseUsage(response)).toEqual({ input: 1000, output: 20, cacheRead: 800, cacheCreation: 200, inputIncludesCache: true });
    const frames = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`;
    expect(parseResponsesSsePayload(frames).usage).toMatchObject({ cacheRead: 800, cacheCreation: 200 });
    expect(responseUsage({ usage: { ...response.usage, input_tokens_details: { cached_tokens: 0 }, cached_input_tokens: 800 } }).cacheRead).toBe(0);
  });
  test("distinguishes missing cache evidence from explicitly reported zero hits", () => {
    expect(responseUsage({ usage: { input_tokens: 100, output_tokens: 20 } }).cacheRead).toBeNull();
    expect(responseUsage({ usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 } } }).cacheRead).toBe(0);
    expect(responseUsage({ usage: {} })).toBeNull();
  });
  test("defaults output to 32K and preserves explicit overrides", () => {
    expect(buildResponsesPayload({ model: "test" }).max_output_tokens).toBe(32768);
    expect(buildResponsesPayload({ model: "test", maxOutputTokens: 8192 }).max_output_tokens).toBe(8192);
  });
  test("projects generic tool history without private response metadata", () => {
    expect(messagesToResponsesInput([
      { role: "system", content: "rules" },
      { role: "user", content: "read the file" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: { name: "read", arguments: '{"path":"README.md"}' },
        }],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
    ])).toEqual([
      { type: "message", role: "developer", content: [{ type: "input_text", text: "rules" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "read the file" }] },
      { type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"README.md"}' },
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ]);
  });

  test("parses keepalive, text, reasoning, tool calls, and incomplete terminal", () => {
    const frames = [
      "event: keepalive\ndata: {\"type\":\"keepalive\"}",
      "event: response.reasoning_text.delta\ndata: {\"type\":\"response.reasoning_text.delta\",\"delta\":\"think\"}",
      "event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"id\":\"rs_1\",\"type\":\"reasoning\",\"summary\":[],\"encrypted_content\":\"encrypted-1\"}}",
      "event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"id\":\"fc_item\",\"type\":\"function_call\",\"call_id\":\"call_1\",\"name\":\"read\",\"arguments\":\"\"}}",
      "event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"fc_item\",\"delta\":\"{\\\"path\\\":\\\"README.md\\\"}\"}",
      "event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"resp_1\",\"status\":\"incomplete\",\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"output\":[]}}",
    ].join("\n\n");
    const parsed = parseResponsesSsePayload(frames);
    expect(parsed.reasoning).toBe("think");
    expect(parsed.terminal).toBe("incomplete");
    expect(parsed.incompleteDetails).toEqual({ reason: "max_output_tokens" });
    expect(parsed.outputItems[0]).toMatchObject({
      id: "rs_1",
      type: "reasoning",
      encrypted_content: "encrypted-1",
    });
    expect(parsed.toolCalls).toEqual([{
      id: "call_1",
      type: "function",
      function: { name: "read", arguments: '{"path":"README.md"}' },
    }]);
  });

  test("builds Grok Build Responses request with encrypted reasoning enabled", () => {
    const payload = buildResponsesPayload({
      provider: "grok-build",
      model: "grok-4.6",
      instructions: "rules",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(payload).toMatchObject({
      model: "grok-4.6",
      instructions: "rules",
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
    });
  });

  test("parses SSE error and response.failed frames instead of treating them as premature EOF", () => {
    const errFrame = 'event: error\ndata: {"type":"error","error":{"message":"No tool output found for function call call_1.","type":"invalid_request_error","param":"input","code":"validation_error"}}\n\n';
    const parsedErr = parseResponsesSsePayload(errFrame);
    expect(parsedErr.terminal).toBe("failed");
    expect(parsedErr.error).toEqual({
      message: "No tool output found for function call call_1.",
      type: "invalid_request_error",
      param: "input",
      code: "validation_error",
    });

    const failedFrame = 'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_fail","status":"failed","error":{"message":"Upstream server error","code":"server_error"}}}\n\n';
    const parsedFailed = parseResponsesSsePayload(failedFrame);
    expect(parsedFailed.terminal).toBe("failed");
    expect(parsedFailed.error).toMatchObject({
      message: "Upstream server error",
      code: "server_error",
    });
  });
});
