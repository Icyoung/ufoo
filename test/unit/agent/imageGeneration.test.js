"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createToolRegistry } = require("../../../src/agents/runtime/tools/registry");
const { createImageGenerationCapability } = require("../../../src/agents/capabilities/imageGeneration");
const { createPlanningPolicy } = require("../../../src/agents/capabilities/planning");
const { createImageBindings } = require("../../../src/agents/providers/imageGeneration");
const { buildDeterministicTurnRecord } = require("../../../src/agents/runtime/context/turnAnalyzer");
const { stageAttachments } = require("../../../src/runtime/attachments");

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAJgABAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwA//9k=";
const auth = { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-6.3-astra", apiKey: "fixture-key" };
const subscription = { provider: "codex", baseUrl: "https://chatgpt.com/backend-api/codex", model: "gpt-6.2-sol",
  requestProfile: "codex-subscription", requestHeaders: { authorization: "Bearer example" } };
const tool = "generate_image";
const args = { prompt: "A winter scene" };
const rendered = () => ({ ok: true, model: "test", bytes: png });
const registry = authorize => createToolRegistry({ tools: createImageGenerationCapability().tools,
  grantedPermissions: ["workspace.read", "workspace.write"], authorize });

describe("image generation boundaries", () => {
  let dir, workspaceRoot, run, generate, previousEnv;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "image-tool-"));
    previousEnv = process.env;
    process.env = { ...previousEnv, UFOO_GLOBAL_CONFIG_PATH: path.join(dir, "settings.json"), CODEX_HOME: path.join(dir, "codex") };
    for (const key of ["OPENAI_BASE_URL", "OPENAI_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "UFOO_IMAGE_MODEL"]) delete process.env[key];
    workspaceRoot = path.join(dir, "repo");
    fs.mkdirSync(workspaceRoot);
    generate = jest.fn(async () => rendered());
    const tools = registry().withBindings({ generate_image: generate });
    run = (options = {}, context = {}) => tools.execute(tool, { ...args, ...options }, { workspaceRoot, ...context });
  });
  afterEach(() => {
    process.env = previousEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("Grok Imagine uses ordered data URLs, JPEG output and supported resolution controls", async () => {
    const grok = { provider: "grok-build", model: "grok-4.6", baseUrl: "https://api.x.ai/v1", apiKey: "xai-key" };
    const fetchImpl = jest.fn(async () => Response.json({ data: [{ b64_json: jpeg }] }));
    const view = registry().withBindings(createImageBindings(grok, { fetchImpl }));
    const call = options => view.execute(tool, { ...args, ...options }, { workspaceRoot });
    expect((await call({ background: "transparent" })).code).toBe("image_invalid_input");
    expect((await call({ path: "misleading.png" })).code).toBe("image_invalid_input");
    expect((await call({ reference_images: Array(6).fill("irrelevant") })).code).toBe("image_invalid_input");
    expect(fetchImpl).not.toHaveBeenCalled();
    const first = await call({ size: "1536x864", quality: "high" });
    expect(first).toMatchObject({ ok: true, width: 1, height: 1, mediaType: "image/jpeg", path: expect.stringMatching(/\.jpg$/) });
    expect(require("../../../src/ui/format").generatedImagePreview(first).path).toBe(first.path);
    expect(fs.readFileSync(path.join(workspaceRoot, first.path), "base64")).toBe(jpeg);
    expect((await call({ reference_images: [first.path], path: "second.jpeg" })).ok).toBe(true);
    fs.writeFileSync(path.join(workspaceRoot, "ref.png"), png);
    expect((await call({ reference_images: ["ref.png", first.path], path: "third.jpg" })).ok).toBe(true);
    const bodies = fetchImpl.mock.calls.map(([, opt]) => JSON.parse(opt.body));
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(["generations", "edits", "edits"].map(name => `https://api.x.ai/v1/images/${name}`));
    expect(bodies[0]).toEqual({ model: "grok-imagine-image-2.0", response_format: "b64_json", resolution: "2k",
      aspect_ratio: "16:9", prompt: args.prompt });
    expect(bodies[1].image).toEqual({ type: "image_url", url: `data:image/jpeg;base64,${jpeg}` });
    expect(bodies[2].images.map(item => item.url)).toEqual([`data:image/png;base64,${png.toString("base64")}`, bodies[1].image.url]);
  });

  test.each(["agy", "gemini"])("%s selects the correct model and reads only the final image part", async provider => {
    const agy = provider === "agy";
    const conn = agy ? { provider, model: "gemini-4-carbon-high", baseUrl: "https://daily-cloudcode-pa.googleapis.com" }
      : { provider: "openai", model: "gemini-4-hydrogen", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", apiKey: "gemini-key" };
    process.env.UFOO_AGY_ACCESS_TOKEN = "agy-token";
    process.env.UFOO_AGY_PROJECT_ID = "fixture-project";
    const response = { candidates: [{ finishReason: "STOP", content: { parts: [
      { thought: true, inlineData: { mimeType: "image/png", data: "discard" } },
      { text: "a service message" }, { inlineData: { mimeType: "image/jpeg", data: jpeg } },
    ] } }] };
    const fetchImpl = jest.fn(async () => Response.json(agy ? { response } : response));
    fs.writeFileSync(path.join(workspaceRoot, "ref.png"), png);
    const view = registry().withBindings(createImageBindings(conn, { fetchImpl }));
    const result = await view.execute(tool, { ...args, reference_images: ["ref.png"], path: "art.png",
      quality: "high", size: "1024x1536" }, { workspaceRoot });
    expect(result).toMatchObject({ ok: true, path: "art.jpg", action: "edit", mediaType: "image/jpeg" });
    expect(fs.existsSync(path.join(workspaceRoot, "art.png"))).toBe(false);
    expect(await view.execute(tool, { ...args, path: "art.png" }, { workspaceRoot })).toMatchObject({ code: "image_exists" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, { headers, body }] = fetchImpl.mock.calls[0];
    const payload = JSON.parse(body);
    if (agy) {
      expect(url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent");
      expect(headers.Authorization).toBe("Bearer agy-token");
      expect(payload).toMatchObject({ project: "fixture-project", model: "gemini-3.1-flash-lite-image" });
    } else {
      expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent");
      expect(headers["x-goog-api-key"]).toBe("gemini-key");
      expect(JSON.stringify(headers)).not.toContain("agy-token");
    }
    const request = payload.request || payload;
    expect(request.contents[0].parts).toEqual([{ inlineData: { mimeType: "image/png", data: png.toString("base64") } }, { text: args.prompt }]);
    expect(request.generationConfig).toEqual({ responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "2:3", imageSize: agy ? "1K" : "2K" } });
  });

  test("a vision-capable Claude account alone cannot generate or silently use a second service", async () => {
    const connection = { provider: "claude-cli", baseUrl: "https://api.anthropic.com/v1", model: "claude-opus-5-5", apiKey: "claude-key" };
    const fetchImpl = jest.fn();
    const bind = (imageProvider, model) => createImageBindings({ ...connection, model: model || connection.model }, { imageProvider, fetchImpl });
    expect(bind("auto")).toBeUndefined();
    expect(bind("gemini")).toBeUndefined();
    process.env.OPENAI_API_KEY = "not-a-codex-subscription";
    process.env.GEMINI_API_KEY = "another-account";
    expect(bind("auto")).toBeUndefined();
    expect(bind("off")).toBeUndefined();
    expect(bind("gemini", "sonnet").generate_image.profile.label).toBe("Gemini");
    expect(bind("openai", "claude-fable-5-2").generate_image.profile.label).toBe("OpenAI Images");
    const view = registry().withBindings(bind("codex"));
    expect(await view.execute(tool, args, { workspaceRoot })).toMatchObject({ code: "image_auth" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fs.readdirSync(workspaceRoot)).toHaveLength(0);
  });

  test("the active model and connection determine availability on each run", async () => {
    const tools = registry();
    const bind = (connection, imageModel = "") => tools.withBindings(createImageBindings({ ...connection, codexHome: dir }, { imageModel }));
    for (const connection of [auth, subscription, { ...auth, provider: "codex", requestProfile: "openai-responses" }]) {
      expect(bind(connection).names()).toEqual([tool]);
    }
    const gateway = { ...auth, baseUrl: "https://gateway.invalid/v1" };
    expect(bind(gateway, "local-image-model").names()).toEqual([tool]);
    expect(bind({ ...gateway, baseUrl: "http://gateway.invalid/v1" }, "local-image-model").names()).toEqual([]);
    expect(bind({ ...subscription, baseUrl: gateway.baseUrl }, "local-image-model").names()).toEqual([]);
    for (const connection of [gateway, { ...auth, apiKey: "" }, { ...auth, model: "gpt-3.5-turbo" },
      { ...auth, provider: "anthropic", inputModalities: ["text", "image"] }, { ...auth, inputModalities: ["text"] },
      { ...subscription, model: "gpt-5.3-codex-spark" }, { ...subscription, requestHeaders: {} }]) {
      const view = bind(connection);
      expect(view.names()).toEqual([]);
      expect(view.toOpenAiTools()).toEqual([]);
      expect(await view.execute(tool, args)).toMatchObject({ code: "unsupported_tool" });
    }
    expect(tools.names()).toEqual([]);
    fs.writeFileSync(path.join(dir, "models_cache.json"), JSON.stringify({ models: [
      { slug: subscription.model, input_modalities: ["text"] }, { slug: "next-model", input_modalities: ["text", "image"] },
    ] }));
    expect(bind(subscription).names()).toEqual([]);
    expect(bind({ ...subscription, model: "next-model" }).names()).toEqual([tool]);
  });

  test("write authorization, plan mode and task leases apply before the provider call", async () => {
    const view = registry(({ permissions }) => !permissions.includes("workspace.write")).withBindings({ generate_image: generate });
    expect(await view.execute(tool, args, { workspaceRoot })).toMatchObject({ code: "forbidden_tool" });
    expect(generate).not.toHaveBeenCalled();
    const policy = createPlanningPolicy();
    expect(policy.validateTool(tool, { planMode: true }).errors[0].code).toBe("PLAN_MODE_BLOCKS_SIDE_EFFECT");
    expect(policy.validateTool(tool, { workspaceLease: { holders: [{ kind: "task_run", taskRunId: "writer" }] } })
      .errors[0].code).toBe("WORKSPACE_WRITE_LEASE_HELD");
    expect(policy.validateBatch([{ name: "plan_graph" }, { name: tool }])).toMatchObject({ code: "MIXED_PLAN_AND_DATA_TOOLS" });
  });

  test("refuses unsafe paths, invalid references and overwrites before spending quota", async () => {
    fs.writeFileSync(path.join(dir, "outside.png"), png);
    fs.writeFileSync(path.join(workspaceRoot, "fake.png"), "private text");
    fs.symlinkSync(dir, path.join(workspaceRoot, "escape"), "junction");
    for (const input of [{ prompt: " " }, { path: " " }, { path: "fake.png/file.png" },
      { path: "../outside.png" }, { path: "escape/new.png" }, { path: "x.jpg" },
      { size: "1024x502" }, { reference_images: ["fake.png"] }, { reference_images: ["escape/outside.png"] },
      { reference_images: ["https://host.invalid/ref.png"] }, { reference_images: ["../outside.png"] }, { apiKey: "override" }]) {
      expect(await run(input)).toMatchObject({ ok: false });
    }
    expect(await run({ path: "fake.png" })).toMatchObject({ code: "image_exists" });
    expect(generate).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(workspaceRoot, "fake.png"), "utf8")).toBe("private text");
  });

  test("accepts staged uploads, checks output integrity and preserves concurrent changes", async () => {
    const [file] = stageAttachments(workspaceRoot, { uploads: [{ name: "ref.png", data_base64: png.toString("base64") }] }).attachments;
    const result = await run({ reference_images: [file.path], path: "new.png" });
    expect(result).toMatchObject({ ok: true, action: "edit", path: "new.png" });
    expect(generate.mock.calls[0][0].images).toEqual([`data:image/png;base64,${png.toString("base64")}`]);
    generate.mockResolvedValueOnce({ ...rendered(), bytes: png.subarray(0, -1) });
    expect(await run({ path: "invalid.png" })).toMatchObject({ code: "image_invalid_response" });
    generate.mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(workspaceRoot, "race.png"), "other worker");
      return rendered();
    });
    expect(await run({ path: "race.png" })).toMatchObject({ code: "image_save_failed" });
    expect(fs.readFileSync(path.join(workspaceRoot, "race.png"), "utf8")).toBe("other worker");
    expect(fs.readdirSync(workspaceRoot).sort()).toEqual(["new.png", "race.png"]);
  });

  test.each([[401, "image_auth"], [403, "image_unavailable"], [429, "image_limit"], [503, "image_request_failed"],
    [200, "image_invalid_response"]])("HTTP %i never leaks a response body or retries in the same run", async (status, code) => {
    const fetchImpl = jest.fn(async () => new Response("private-service-contents", { status }));
    const view = registry().withBindings(createImageBindings(auth, { fetchImpl }));
    for (let i = 0; i < 2; i++) {
      const result = await view.execute(tool, args, { workspaceRoot });
      expect(result).toMatchObject({ ok: false, code });
      expect(JSON.stringify(result)).not.toContain("private-service-contents");
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(workspaceRoot)).toHaveLength(0);
  });

  test("cancellation and the task deadline do not leave a partial output", async () => {
    const ctl = new AbortController();
    const fetchImpl = jest.fn((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    }));
    const view = registry().withBindings(createImageBindings(auth, { fetchImpl }));
    const pending = view.execute(tool, args, { workspaceRoot, signal: ctl.signal });
    ctl.abort();
    expect(await pending).toMatchObject({ code: "cancelled" });
    expect(fetchImpl).not.toHaveBeenCalled();
    const inFlight = new AbortController();
    const second = view.execute(tool, args, { workspaceRoot, signal: inFlight.signal });
    await Promise.resolve();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    inFlight.abort();
    expect(await second).toMatchObject({ code: "cancelled" });
    expect(await view.execute(tool, args, { workspaceRoot, deadlineMs: Date.now() - 1 })).toMatchObject({ code: "cancelled" });
    expect(await view.execute(tool, args, { workspaceRoot, deadlineMs: Date.now() + 30 })).toMatchObject({ code: "image_timeout" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(workspaceRoot)).toEqual([]);
  });

  test("recall indexes only the successful tool's actual output, including automatic names", async () => {
    const result = await run();
    const turn = buildDeterministicTurnRecord({ turnMessages: [
      { role: "assistant", tool_calls: [{ id: "draw", function: { name: tool, arguments: "{}" } }] },
      { role: "tool", tool_call_id: "draw", content: JSON.stringify(result) },
      { role: "tool", tool_call_id: "unrelated", content: JSON.stringify({ ...result, path: "unrelated.png" }) },
    ] });
    expect(turn.modifiedFiles).toEqual([result.path]);
  });
});
