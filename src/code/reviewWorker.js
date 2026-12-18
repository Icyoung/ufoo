"use strict";

const path = require("path");
const fs = require("fs/promises");
const { createReviewCapability } = require("../agents/capabilities/reviewCommit");
const { assignmentPrompt, reviewSystemPrompt } = require("../agents/prompts/reviewCommit");
const { runNativeAgentTask } = require("./nativeRunner");

// Private per-assignment manifests keep raw patches, arbitrary bus messages
// and unrelated chat history out of this worker's model context.
async function runReviewWorker(_input, state, callbacks) {
  const { runtimeContext: trace } = callbacks;
  const dir = process.env.UFOO_REVIEW_DIRECTORY;
  const request = trace?.parentRequestId;
  if (trace?.requestKind !== "worker-task" || !/^[a-f0-9-]{36}$/.test(request || "")) {
    throw new Error("This worker only accepts assigned review tasks");
  }
  const job = JSON.parse(await fs.readFile(path.join(dir, request + ".json"), "utf8"));
  if (job.worker !== process.env.UFOO_SUBSCRIBER_ID || job.group !== process.env.UFOO_GROUP_ID
    || job.role !== process.env.UFOO_REVIEW_ROLE || job.project !== state.workspaceRoot || job.group !== trace.traceId) {
    throw new Error("Review assignment mismatch");
  }
  const review = createReviewCapability(job, dir);
  const result = await runNativeAgentTask({
    workspaceRoot: state.workspaceRoot, provider: state.provider, model: state.model,
    sessionId: state.sessionId, runtimeContext: trace, review,
    prompt: assignmentPrompt(job), systemPrompt: reviewSystemPrompt(job.kind),
    contextPolicy: { enableModelSelector: false, backgroundEnrich: false },
    signal: callbacks.signal, onPhase: callbacks.onPhase, onContextUsage: callbacks.onContextUsage,
    // The live worker surface needs activity, never patch or replacement text.
    onToolEvent: event => callbacks.onToolEvent?.({
      phase: event.phase, tool: event.tool, toolCallId: event.toolCallId,
      args: event.tool === "review_page" ? { page: event.args?.page } : {},
      result: { ok: event.result?.ok },
    }),
  });
  if (!result.ok) return result;
  const receipt = review.receipt();
  if (!receipt) throw new Error("Review worker did not submit a decision");
  // A daemon already running during a desktop upgrade only understands
  // the original scope vocabulary. Never turn an exclusion into an approval.
  if (job.kind === "scope" && !job.index) {
    for (const item of receipt.choices) if (item.action === "exclude") item.action = "clarify";
  }
  const body = { ...receipt, taskId: trace.taskId, worker: job.worker, tree: job.tree };
  await fs.writeFile(path.join(dir, request + ".result"), JSON.stringify(body), { flag: "wx", mode: 0o600 });
  return { ...result, streamed: false, summary: receipt.summary, finalText: receipt.summary };
}

module.exports = { runReviewWorker };
