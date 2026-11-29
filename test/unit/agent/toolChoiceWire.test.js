"use strict";

// Capture the serialized fetch body after each native transport has built it.
jest.mock("undici", () => ({ ...jest.requireActual("undici"), fetch: jest.fn() }));
const { fetch: upstreamFetch } = require("undici");
const { getNativeTransport } = require("../../../src/agents/providers/nativeTransport");

test.each([
  ["openai-chat", "required", { type: "function", function: { name: "edit" } }],
  ["openai-responses", "required", { type: "function", name: "edit" }],
  ["anthropic-messages", { type: "any" }, { type: "tool", name: "edit" }],
  ["antigravity", { mode: "ANY" }, { mode: "ANY", allowedFunctionNames: ["edit"] }],
])("%s serializes forced tool choices on the wire", async (transport, required, named) => {
  jest.replaceProperty(process, "env", { ...process.env, UFOO_AGY_PROJECT_ID: "mock" });
  try {
    for (const [toolChoice, expected] of [["required", required], [{ type: "tool", name: "edit" }, named]]) {
      upstreamFetch.mockResolvedValueOnce(new Response("captured", { status: 400 }));
      await expect(getNativeTransport(transport).runTurn({
        url: "https://gateway.invalid/mock", apiKey: "mock", model: "mock", messages: [],
        tools: [{ type: "function", function: { name: "edit", parameters: { type: "object" } } }],
        toolChoice,
      })).rejects.toThrow(/400/);
      const payload = JSON.parse(upstreamFetch.mock.calls.at(-1)[1].body);
      expect(payload.tool_choice || payload.request?.toolConfig.functionCallingConfig).toEqual(expected);
    }
  } finally { jest.restoreAllMocks(); }
});
