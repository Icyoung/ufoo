"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { prepare } = require("../../fixtures/change-review/prepare");
const { cases } = require("../../fixtures/change-review/cases");
const { createExample, scriptedResponse } = require("../../fixtures/change-review/example");
const { createChangeReviewService } = require("../../../src/runtime/daemon/changeReview");
const { buildProjectId } = require("../../../src/runtime/projects/projectId");

// Run our own fixed synthetic sources in an isolated Node process. The text-only
// reviewer itself has no command runner or file tools.
function sample(directory, item) {
  const code = "const fn = require('./' + process.argv[1]); console.log(JSON.stringify(fn(...JSON.parse(process.argv[2]))));";
  return JSON.parse(execFileSync(process.execPath, ["-e", code, item.file, JSON.stringify(item.args)], {
    cwd: directory, encoding: "utf8", env: { PATH: process.env.PATH }, timeout: 4000,
  }));
}

describe("change review pilot fixtures", () => {
  test.each([
    ["01", "completed", "current", true],
    ["04", "failed", "current", false],
    ["06", "completed", "expired", false],
  ])("saved example %s opens offline and enforces acceptance", async (id, status, freshness, accepted) => {
    const root = await createExample(id);
    const resolveEngine = jest.fn();
    const service = createChangeReviewService({ projectRoot: root, resolveEngine });
    const project_id = buildProjectId(root);
    try {
      const result = await service.handleOperation({ operation: "get", project_id });
      expect(result).toMatchObject({ ok: true, freshness, review: {
        status, decision: { status: "pending" }, checks: { outcome: "not_run" }, engine: { endpoint: "offline" },
      } });
      const doc = result.review;
      if (id === "04") expect(doc.failure).toBe("partial_coverage");
      const receipt = await service.handleOperation({
        operation: "accept", project_id, id: doc.id, revision: doc.revision, version: doc.scope.version,
      });
      expect(receipt.ok).toBe(accepted);
      expect(resolveEngine).not.toHaveBeenCalled();
    } finally {
      service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(cases)("case $id has a known outcome and verifiable evidence", async item => {
    const root = prepare(item.id);
    const original = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-trial-base-"));
    const project_id = buildProjectId(root);
    const run = jest.fn(async ({ patches }) => scriptedResponse(item, patches));
    const service = createChangeReviewService({
      projectRoot: root, enabled: () => true, measure: () => false,
      resolveEngine: async () => ({ engine: { model: "fixture", endpoint: "local" }, binding: "fixture", run }),
    });
    const call = (operation, args) => service.handleOperation({ operation, project_id, ...args });
    try {
      const files = [item, item.companion].filter(Boolean);
      for (const file of files) fs.writeFileSync(path.join(original, file.file), file.before);
      expect(sample(original, item)).toEqual(item.expected);
      expect(sample(root, item)).toEqual(item.issue ? item.issue.actual : item.expected);
      const { scope, previewId } = await call("preview");
      expect(scope.patches.map(p => p.path).sort()).toEqual(files.map(file => file.file).sort());
      if (item.companion) expect(scope.patches.map(p => p.source).sort()).toEqual(["staged", "unstaged"]);
      expect((await call("start", { previewId, version: scope.version })).ok).toBe(true);
      await service.whenIdle();
      const { review } = await call("get");
      expect(review.status).toBe("completed");
      expect(review.summary.findingCount).toBe(item.issue ? 1 : 0);
      expect(review.checks.outcome).toBe("not_run");
      if (item.later) {
        fs.writeFileSync(path.join(root, item.file), item.later);
        expect(sample(root, item)).not.toEqual(item.expected);
        expect((await call("get")).freshness).toBe("expired");
      }
      const result = await call("accept", { id: review.id, version: scope.version, revision: review.revision });
      expect(result.ok).toBe(!item.later);
      if (item.later) expect(result.code).toBe("scope_changed");
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      service.close();
      for (const folder of [root, original]) fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});
