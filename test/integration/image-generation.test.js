"use strict";

jest.mock("undici", () => ({
  ...jest.requireActual("undici"),
  fetch: (...args) => global.fetch(...args),
}));

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createAgentHost } = require("../../src/runtime/daemon/agentHost");
const { createInternalCodingThread } = require("../../src/code/internalThread");
const { createAgentSurface } = require("../../src/ui/agentSurface");
const { readWorkspacePreviewChunk } = require("../../src/ui/workspaceInspector");

const model = "gpt-6.3-astra";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const json = body => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const responses = output => json({ object: "response", status: "completed", model, output });
const done = () => responses([{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Saved." }] }]);

describe("native image generation", () => {
  let root, previousEnv, previousFetch, host, thread;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-images-"));
    previousEnv = process.env;
    previousFetch = global.fetch;
    process.env = { ...previousEnv, UFOO_GLOBAL_CONFIG_PATH: path.join(root, "global.json"), CODEX_HOME: path.join(root, ".codex") };
    for (const name of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "UFOO_CODEX_BASE_URL", "UFOO_UCODE_BASE_URL",
      "UFOO_UCODE_API_KEY", "UFOO_IMAGE_MODEL", "UFOO_PERMISSION_MODE"]) delete process.env[name];
    const auth = path.join(root, "auth.json");
    fs.mkdirSync(path.join(root, ".ufoo"));
    fs.writeFileSync(path.join(root, ".ufoo", "config.json"), JSON.stringify({ codexAuthPath: auth, agentProvider: "codex-cli", agentModel: model }));
    fs.writeFileSync(auth, JSON.stringify({ tokens: { access_token: "test-image-token", account_id: "image-account" },
      expires_at: new Date(Date.now() + 3600000).toISOString() }));
  });
  afterEach(async () => {
    await thread?.close();
    await host?.close();
    thread = host = null;
    global.fetch = previousFetch;
    process.env = previousEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("ufoo uses the current Codex account, saves one PNG and exposes only its preview metadata", async () => {
    const requests = [], images = [], events = [];
    global.fetch = jest.fn(async (url, options) => {
      const body = JSON.parse(options.body);
      if (url.endsWith("/images/generations")) {
        images.push({ url, headers: options.headers, body });
        return json({ data: [{ b64_json: png, revised_prompt: "private-service-output" }] });
      }
      if (!body.tools?.length) return done();
      requests.push(body);
      if (requests.length === 1) return responses([{ type: "function_call", call_id: "draw", name: "images__generate",
        arguments: JSON.stringify({ prompt: "A monochrome landscape", size: "1536x864" }) }]);
      return done();
    });
    host = createAgentHost({ projectRoot: root, provider: "codex", model, onEvent: evt => events.push(evt) });
    const runtime = host.getSession();
    const task = await runtime.wait(runtime.submit({ requestId: "art", text: "Draw a mountain wallpaper." }).taskRunId);
    expect(task.status).toBe("completed");
    expect(requests[0].tools.find(tool => tool.name === "images__generate")).toMatchObject({ type: "function",
      parameters: { required: ["prompt"], additionalProperties: false } });
    expect(images).toEqual([expect.objectContaining({
      url: "https://chatgpt.com/backend-api/codex/images/generations",
      headers: expect.objectContaining({ authorization: "Bearer test-image-token", "chatgpt-account-id": "image-account",
        "x-codex-image-turn-id": expect.any(String) }),
      body: { model: "gpt-image-2", prompt: "A monochrome landscape", size: "1536x864", background: "opaque", quality: "auto" },
    })]);
    const saved = JSON.parse(requests[1].input.find(item => item.type === "function_call_output" && item.call_id === "draw").output);
    expect(saved).toMatchObject({ ok: true, kind: "generated_image", action: "generate", path: expect.stringMatching(/^generated-images[/\\].+\.png$/) });
    const published = events.find(evt => evt.type === "tool.completed" && evt.toolName === "generate_image");
    expect(published.generated_image).toEqual({ path: saved.path, revision: saved.revision, width: 1, height: 1, bytes: Buffer.from(png, "base64").length });
    expect(readWorkspacePreviewChunk(root, { filePath: saved.path, revision: saved.revision }).data).toBe(png);
    const recorded = JSON.stringify([runtime.events(), runtime.snapshot(), requests, events]);
    for (const secret of [png, "test-image-token", "private-service-output"]) expect(recorded).not.toContain(secret);
  });

  test("ucode edits through the current OpenAI API key and restores the preview in worker history", async () => {
    process.env.OPENAI_API_KEY = "worker-image-key";
    fs.writeFileSync(path.join(root, "original.png"), Buffer.from(png, "base64"));
    const requests = [], images = [], events = [];
    global.fetch = jest.fn(async (url, options) => {
      const body = JSON.parse(options.body);
      if (url.endsWith("/images/edits")) {
        images.push({ url, headers: options.headers, body });
        return json({ data: [{ b64_json: png }] });
      }
      if (body.tools?.length) {
        requests.push(body);
        if (requests.length === 1) return json({ choices: [{ message: { content: "", tool_calls: [
          { type: "function", id: "edit", function: { name: "images__generate", arguments: JSON.stringify({
            prompt: "Keep the subject, change to winter", path: "assets/winter.png", reference_images: ["original.png"],
          }) } },
        ] } }] });
      }
      return json({ choices: [{ message: { content: "Saved." } }] });
    });
    thread = createInternalCodingThread({ workspaceRoot: root, modelProvider: "openai", model: "gpt-6.2-sol" });
    for await (const event of thread.runStreamed("Make a winter version of original.png.")) events.push(event);
    expect(requests[0].tools.some(tool => tool.function?.name === "images__generate")).toBe(true);
    expect(images).toEqual([expect.objectContaining({
      url: "https://api.openai.com/v1/images/edits",
      headers: expect.objectContaining({ authorization: "Bearer worker-image-key" }),
      body: expect.objectContaining({ model: "gpt-image-2", output_format: "png", images: [{ image_url: `data:image/png;base64,${png}` }] }),
    })]);
    expect(images[0].headers["chatgpt-account-id"]).toBeUndefined();
    const output = events.find(event => event.type === "tool_result").output;
    expect(output).toMatchObject({ ok: true, kind: "generated_image", action: "edit", path: "assets/winter.png" });
    const surface = createAgentSurface({ rawMarkdown: true });
    surface.accept({ type: "task_started", taskRunId: "work", message: "Draw" });
    for (const event of events) surface.accept(event);
    const snapshot = surface.snapshot();
    const entry = snapshot.entries.find(row => row.tool_name === "generate_image");
    expect(entry.generated_image).toMatchObject({ path: output.path, revision: output.revision });
    expect(readWorkspacePreviewChunk(root, { filePath: output.path, revision: output.revision }).data).toBe(png);
    expect(fs.readFileSync(path.join(root, "original.png"), "base64")).toBe(png);
    const recorded = JSON.stringify([events, snapshot, requests]);
    for (const secret of [png, "worker-image-key"]) expect(recorded).not.toContain(secret);
  });

  test("Claude can drive Codex image generation by explicit user preference without sending the chat or Claude key", async () => {
    const { saveGlobalImageProvider } = require("../../src/config");
    fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
    fs.copyFileSync(path.join(root, "auth.json"), path.join(process.env.CODEX_HOME, "auth.json"));
    process.env.OPENAI_API_KEY = "never-use-this-api-billing-key";
    saveGlobalImageProvider("codex");
    const chats = [], renders = [];
    global.fetch = jest.fn(async (url, options) => {
      const body = JSON.parse(options.body);
      if (url.includes("/images/")) {
        renders.push({ url, body, headers: options.headers });
        return json({ data: [{ b64_json: png }] });
      }
      if (body.tools?.length) {
        chats.push({ url, body, headers: options.headers });
        if (chats.length === 1) return json({ content: [{ type: "tool_use", name: "images__generate", id: "art",
          input: { prompt: "Mountains in the snow", path: "asset.png" } }], stop_reason: "tool_use" });
      }
      return json({ content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" });
    });
    const claude = "claude-opus-5-5";
    host = createAgentHost({ projectRoot: root, provider: "claude", model: claude, resolveProvider: async () => ({
      provider: "claude", model: claude, transport: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1",
      auth: { apiKey: "isolated-claude-key" },
    }) });
    const session = host.getSession();
    const ask = text => session.wait(session.submit({ requestId: text, text }).taskRunId);
    expect((await ask("chat-only-context")).status).toBe("completed");
    expect(chats[0].body.tools.find(t => t.name === "images__generate").description).toContain("Codex");
    expect(renders).toHaveLength(1);
    expect(renders[0]).toMatchObject({ url: "https://chatgpt.com/backend-api/codex/images/generations",
      headers: { authorization: "Bearer test-image-token" }, body: { prompt: "Mountains in the snow" } });
    expect(JSON.stringify(renders)).not.toMatch(/chat-only-context|isolated-claude-key|never-use-this-api-billing-key/);
    expect(JSON.stringify(chats)).not.toContain("test-image-token");
    expect(JSON.stringify(chats[1].body.messages)).toContain("asset.png");
    expect(fs.readFileSync(path.join(root, "asset.png"), "base64")).toBe(png);
    saveGlobalImageProvider("off");
    await ask("no-generation");
    expect(chats[2].body.tools.some(t => t.name === "images__generate")).toBe(false);
  });

  test("an active session will not reuse an image binding after switching to a text-only model", async () => {
    const requests = [];
    let currentModel = model;
    global.fetch = jest.fn(async (_url, { body }) => {
      const request = JSON.parse(body);
      if (!request.tools?.length) return done();
      requests.push(request);
      // Even an unadvertised call from stale model context must fail closed.
      if (requests.length === 2) return responses([{ type: "function_call", name: "images__generate",
        call_id: "stale", arguments: JSON.stringify({ prompt: "an old request" }) }]);
      return done();
    });
    host = createAgentHost({ projectRoot: root, provider: "codex", model, resolveProvider: async () => ({
      provider: "codex", model: currentModel, transport: "codex-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      requestProfile: "codex-subscription", auth: { headers: { authorization: "Bearer fixture" } },
    }) });
    const session = host.getSession();
    const ask = text => session.wait(session.submit({ requestId: text, text }).taskRunId);
    await ask("one");
    currentModel = "gpt-5.3-codex-spark";
    await ask("two");
    expect(requests.map(body => body.tools.some(tool => tool.name === "images__generate"))).toEqual([true, false, false]);
    expect(requests[2].input.find(item => item.call_id === "stale" && item.type === "function_call_output").output).toContain("unsupported_tool");
    expect(global.fetch.mock.calls.some(([url]) => url.includes("/images/"))).toBe(false);
  });

  test("a native Kimi worker uses the selected Gemini API key only on the Images request", async () => {
    process.env.UFOO_UCODE_API_KEY = "kimi-fixture-key";
    process.env.GEMINI_API_KEY = "gemini-fixture-key";
    require("../../src/config").saveGlobalImageProvider("gemini");
    const chats = [], renders = [];
    global.fetch = jest.fn(async (url, options) => {
      const body = JSON.parse(options.body);
      if (url.includes(":generateContent")) {
        renders.push({ url, headers: options.headers, body });
        return json({ candidates: [{ finishReason: "STOP", content: { parts: [{ inlineData: { mimeType: "image/png", data: png } }] } }] });
      }
      if (body.tools?.length) {
        chats.push({ url, body, headers: options.headers });
        if (chats.length === 1) return json({ choices: [{ message: { content: "", tool_calls: [
          { type: "function", id: "art", function: { name: "images__generate", arguments: JSON.stringify({
            prompt: "Blue mountains", path: "blue.png",
          }) } },
        ] } }] });
      }
      return json({ choices: [{ message: { content: "Saved." } }] });
    });
    thread = createInternalCodingThread({ workspaceRoot: root, modelProvider: "kimi", model: "k3" });
    const events = [];
    for await (const event of thread.runStreamed("Draw an image. Kimi-private-context.")) events.push(event);
    expect(chats[0].body.tools.find(t => t.function.name === "images__generate").function.description).toContain("Gemini");
    expect(renders).toHaveLength(1);
    expect(renders[0]).toMatchObject({ headers: { "x-goog-api-key": "gemini-fixture-key" } });
    expect(JSON.stringify(renders)).not.toMatch(/kimi-fixture-key|Kimi-private-context/);
    expect(JSON.stringify([chats, events])).not.toContain("gemini-fixture-key");
    expect(fs.readFileSync(path.join(root, "blue.png"), "base64")).toBe(png);
  });
});
