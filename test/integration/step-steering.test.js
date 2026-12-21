"use strict";

jest.mock("undici", () => ({
  ...jest.requireActual("undici"),
  fetch: (...args) => global.fetch(...args),
}));

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createInternalCodingThread } = require("../../src/code/internalThread");
const { handleEvent, claimQueuedEvents } = require("../../src/agents/internal/internalRunner");
const { DeliveryQueue } = require("../../src/coordination/bus/deliveryQueue");
const { getUfooPaths } = require("../../src/coordination/state/paths");
const { createAgentSurface } = require("../../src/ui/agentSurface");

const subscriber = "ucode:steer";
const model = "gpt-6.2-sol";
const input = (seq, message, extra = {}) => ({
  seq, event: "message", publisher: "ufoo-agent", target: subscriber, timestamp: new Date().toISOString(),
  data: { source: "ufoo-desktop-worker", message, ...extra },
});
const result = output => new Response(JSON.stringify({ object: "response", status: "completed", model, output }),
  { headers: { "content-type": "application/json" } });

describe("worker step input through the durable bus and native Responses loop", () => {
  let root, queue, previousEnv, previousFetch;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-step-input-"));
    previousEnv = process.env;
    previousFetch = global.fetch;
    process.env = { ...previousEnv, UFOO_GLOBAL_CONFIG_PATH: path.join(root, "global.json") };
    for (const key of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "UFOO_CODEX_BASE_URL", "UFOO_UCODE_BASE_URL", "UFOO_UCODE_API_KEY"]) delete process.env[key];
    const auth = path.join(root, "auth.json");
    fs.mkdirSync(path.join(root, ".ufoo"));
    fs.writeFileSync(path.join(root, ".ufoo", "config.json"), JSON.stringify({ codexAuthPath: auth, agentProvider: "codex-cli", agentModel: model }));
    fs.writeFileSync(auth, JSON.stringify({ tokens: { access_token: "test-token", account_id: "test-account" },
      expires_at: new Date(Date.now() + 3600000).toISOString() }));
    queue = DeliveryQueue.forSubscriber(getUfooPaths(root).busDir, subscriber);
  });
  afterEach(() => {
    global.fetch = previousFetch;
    process.env = previousEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a desktop insertion stays in the same worker turn and leaves peer, ordinary and stale inputs queued", async () => {
    const requests = [], events = [], surface = createAgentSurface();
    const thread = createInternalCodingThread({ workspaceRoot: root, modelProvider: "codex", model });
    global.fetch = jest.fn(async (_url, { body }) => {
      const request = JSON.parse(body);
      if (!request.tools?.length) return result([]);
      requests.push(request);
      if (requests.length === 1) return result([
        { type: "function_call", call_id: "inflight", name: "exec_command", arguments: JSON.stringify({ command: "node step.cjs" }) },
        { type: "function_call", call_id: "later", name: "write_file", arguments: JSON.stringify({ path: "obsolete.txt", content: "obsolete" }) },
      ]);
      return result([{ type: "message", role: "assistant", content: [{ type: "output_text", text: "All done." }] }]);
    });
    fs.writeFileSync(path.join(root, "step.cjs"), `require("fs").appendFileSync("completed", "one"); console.log("output-one")`);
    const sender = { enqueue: jest.fn(), flush: async () => {}, surface(event) {
      events.push(event);
      surface.accept(event);
      if (event.type !== "tool_call" || event.name !== "bash") return;
      const steering = { steer_task_run_id: event.taskRunId };
      queue.append(input(2, "normal follow-up"));
      queue.append({ ...input(3, "peer message", steering), publisher: "ucode:peer" });
      queue.append(input(4, "stale", { steer_task_run_id: "different-task" }));
      queue.append(input(5, "skip the write", { ...steering, source: "chat-direct" }));
      queue.append(input(6, "explain the result", { ...steering, attachments: [{ path: "step.cjs" }] }));
      for (const message of ["skip the write", "explain the result"]) {
        surface.accept({ type: "task_submitted", message, echo: message });
      }
    } };
    try {
      const res = await handleEvent(root, "ucode", "ucode", model, subscriber, "Worker", input(1, "Run the test"),
        sender, [], { enabled: true, thread });
      expect(res.ok).toBe(true);
      expect(requests).toHaveLength(2);
      const relevant = requests[1].input.filter(row => row.type === "function_call_output" || row.role === "user");
      expect(relevant.slice(-4)).toMatchObject([
        { call_id: "inflight", output: expect.stringContaining("output-one") },
        { call_id: "later", output: expect.stringContaining("user_input_pending") },
        { role: "user", content: [{ text: "skip the write" }] },
        { role: "user", content: [{ text: expect.stringMatching(/explain the result[\s\S]*step\.cjs/) }] },
      ]);
      expect(fs.readFileSync(path.join(root, "completed"), "utf8")).toBe("one");
      expect(fs.existsSync(path.join(root, "obsolete.txt"))).toBe(false);
      expect(queue.readPending().map(evt => evt.seq)).toEqual([2, 3, 4]);
      expect(events.filter(event => event.type === "input_applied").map(event => event.queueSequence)).toEqual([5, 6]);
      expect(events.filter(event => event.type.startsWith("task_")).map(event => event.type)).toEqual(["task_started", "task_completed"]);
      expect(events.filter(event => event.type === "tool_result")).toHaveLength(1);
      const replay = createAgentSurface();
      for (const event of events) replay.accept(event);
      for (const view of [surface, replay]) {
        const snap = view.snapshot();
        expect(snap.busy).toBe(false);
        expect(snap.entries.filter(row => row.kind === "user").map(row => row.text))
          .toEqual(["Run the test", "skip the write", "explain the result"]);
        expect(snap.entries.some(row => row.kind === "error" || row.tool_status === "error")).toBe(false);
      }
    } finally { await thread.close(); }
  }, 10000);

  test("an insertion cannot answer an approval even if it arrives just after the question", () => {
    queue.append(input(1, "yes", { steer_task_run_id: "previous" }));
    queue.append(input(2, "no"));
    const [answer] = claimQueuedEvents(queue.pendingFile, { pendingQuestionAt: "2020-01-01T00:00:00Z" });
    expect(answer.event.seq).toBe(2);
    queue.completeClaim(answer);
    expect(queue.readPendingRaw().map(row => row.seq)).toEqual([1]);
  });
});
