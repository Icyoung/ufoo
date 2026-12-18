"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { cases } = require("./cases");
const { prepare } = require("./prepare");
const { createChangeReviewService } = require("../../../src/runtime/daemon/changeReview");
const { buildProjectId } = require("../../../src/runtime/projects/projectId");

function scriptedResponse(item, patches, partial = false) {
  const finding = item.issue && !partial ? {
    patch: patches.find(p => p.path === item.file).id,
    line: item.issue.line, side: item.issue.side, title: item.issue.reason, severity: "high",
    evidence: "输入 " + JSON.stringify(item.args) + " 时应得到 " + JSON.stringify(item.expected)
      + "，改动后会得到 " + JSON.stringify(item.issue.actual) + "。",
  } : null;
  return { text: JSON.stringify({
    reviewed: (partial ? patches.slice(0, 1) : patches).map(p => p.id),
    summary: partial ? "仅检查了首个补丁，无法判断完整改动。" : finding?.title || "所选补丁中未发现明确问题。",
    findings: finding ? [finding] : [], limitations: ["离线示例使用预设回答，未调用模型或运行项目测试。"],
  }) };
}

// The observer can open a real saved report without a model account. Keep
// these worktrees separate from the blank worktrees used for blind trials.
async function createExample(id) {
  if (!["01", "04", "06"].includes(id)) throw new Error("Choose 01, 04 or 06.");
  const item = cases.find(row => row.id === id);
  const root = prepare(id);
  const service = createChangeReviewService({
    projectRoot: root, enabled: () => true, measure: () => false,
    resolveEngine: async () => ({
      engine: { provider: "fixture", model: "Scripted example", endpoint: "offline" }, binding: "fixture",
      run: async ({ patches }) => scriptedResponse(item, patches, id === "04"),
    }),
  });
  const call = (operation, args) => service.handleOperation({ operation, project_id: buildProjectId(root), ...args });
  try {
    const preview = await call("preview", { language: "zh-CN" });
    if (!preview.ok) throw new Error(preview.error);
    const started = await call("start", { previewId: preview.previewId, version: preview.scope.version });
    if (!started.ok) throw new Error(started.error);
    await service.whenIdle();
    if (item.later) fs.writeFileSync(path.join(root, item.file), item.later);
    return root;
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  } finally {
    service.close();
  }
}

if (require.main === module) {
  createExample(process.argv[2]).then(console.log).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { createExample, scriptedResponse };
