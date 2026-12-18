"use strict";

const fs = require("fs/promises");
const path = require("path");
const { gitReader, isText } = require("../../../coordination/reviews/scope");
const { fileRisk, hash, safeText, sensitive } = require("../../../coordination/reviews/commitSafety");
const { pageSlice } = require("../../../coordination/reviews/commitPages");
const { runEditTool } = require("../../../code/tools/edit");

const string = { type: "string", minLength: 1 };
const object = (properties, required = Object.keys(properties)) =>
  ({ type: "object", additionalProperties: false, properties, required });
const text = maxLength => ({ ...string, maxLength });
const invalid = error => ({ ok: false, error });
const ambiguity = ["unattributed_task", "conflicting_requests"];
const decisions = { review: ["pass", "fix", "blocked", "sensitive"], fix: ["fixed", "blocked", "sensitive"],
  subject: ["pass", "blocked", "sensitive"] };

function finishSchema(kind) {
  const summary = text(580);
  if (kind === "scope") return object({ summary, choices: { type: "array", items: object({
    ids: { type: "array", minItems: 1, items: string, description: "All change IDs for this outcome and decision." },
    action: { type: "string", enum: ["include", "exclude", "clarify", "mixed", "sensitive"] },
    ambiguity: { type: "string", enum: ambiguity, description: "Required only for clarify. Technical uncertainty is not a user decision." },
    purpose: text(100), reason: text(180),
  }, ["ids", "action", "purpose", "reason"]) } });
  const properties = { summary, decision: { type: "string", enum: decisions[kind] }, subject: text(160) };
  if (kind === "review") {
    properties.affected = { type: "array", items: string, description: "For sensitive, list all affected change IDs." };
    properties.findings = { type: "array", items: object({ id: string, detail: text(580) }),
      description: "For fix, list each concrete issue with the change ID to repair, location, impact and correction." };
  }
  return object(properties, ["summary", "decision"]);
}

function createReviewCapability(job, directory) {
  const { tree, kind, pages, ids, writable } = job;
  const { git, text: gitText } = gitReader(job.root);
  const tools = [];
  const visited = new Set();
  const edits = new Map();
  const scratch = path.join(directory, "edits");
  let received = 0;
  let verdict;
  function tool(name, description, inputSchema, handler, permission = "workspace.read") {
    tools.push({ name, description, inputSchema, permissions: [permission], async handler(args, ctx) {
      const event = { tool: name, args, toolCallId: ctx?.toolCallId };
      ctx?.onToolEvent?.({ ...event, phase: "start" });
      const result = await handler(args).catch(() => invalid("Snapshot operation unavailable"));
      ctx?.onToolEvent?.({ ...event, phase: result.ok ? "end" : "error", result });
      return result;
    } });
  }

  async function readBlob(file) {
    if (!tree || fileRisk(file)) return null;
    const buf = edits.has(file) ? await fs.readFile(path.join(scratch, hash(file)))
      : await git(["cat-file", "blob", tree + ":" + file], { limit: Infinity });
    const body = buf.toString();
    return isText(buf) && !sensitive(body, file) ? body : null;
  }

  tool("review_page", "Read one complete assigned patch page by its 1-based number.",
    object({ page: { type: "integer", minimum: 1, maximum: pages.length } }), async ({ page }) => {
      const result = { ok: true, page, total: pages.length, content: pages[page - 1] };
      if (!result.content || JSON.stringify(result).length > 12000) return invalid("The assigned page is unavailable");
      visited.add(page);
      return result;
    });
  if (job.index?.length) {
    tool("review_index", "Locate related changes by ID, path and line. The first and last fields are review_page numbers. Reading the index does not count as reading a patch.",
      object({ page: { type: "integer", minimum: 1, maximum: job.index.length } }), async ({ page }) => {
        const content = job.index[page - 1];
        if (!content) return invalid("The change index page is unavailable");
        return { ok: true, page, total: job.index.length, content };
      });
  }
  tool("read_snapshot", "Read text from a project-relative Git snapshot path. Start is a 1-based line number. To continue pass nextStart and nextOffset as start and offset.",
    object({ path: string, start: { type: "integer", minimum: 1 }, offset: { type: "integer", minimum: 0 } }, ["path"]),
    async ({ path: file, start = 1, offset = 0 }) => {
      const body = await readBlob(file);
      if (body === null) return invalid("Sensitive, unavailable or non-text file");
      const lines = body.split("\n");
      if (start > lines.length || offset > lines[start - 1].length) return invalid("Outside the requested file");
      const text = lines.slice(start - 1, start + 119).join("\n");
      const content = pageSlice(text, offset);
      const result = { ok: true, start, total: lines.length, content };
      if (offset + content.length < text.length) {
        result.nextStart = start + content.split("\n").length - 1;
        result.nextOffset = result.nextStart === start ? offset + content.length : content.length - content.lastIndexOf("\n") - 1;
      } else if (start + 120 <= lines.length) {
        result.nextStart = start + 120;
        result.nextOffset = 0;
      }
      return result;
    });
  tool("search_snapshot", "Find a literal name in the snapshot. Returns paths only. Read matching files for context.",
    object({ query: text(160) }), async ({ query }) => {
      if (!tree) return { ok: true, files: [] };
      const names = await gitText(["grep", "-I", "-l", "-z", "-F", "-e", query, tree, "--", "."], { optional: true });
      const files = names.split("\0").map(name => name.slice(tree.length + 1)).filter(file => file && !fileRisk(file));
      return { ok: true, files: files.slice(0, 80), total: files.length };
    });

  if (kind === "fix") tool("edit_snapshot", "Replace one unique text occurrence in an approved snapshot file. Include sufficient surrounding lines.",
    object({ path: string, find: string, replace: { type: "string" } }), async ({ path: file, find, replace }) => {
      if (!writable.includes(file) || fileRisk(file)) return invalid("Outside the accepted scope");
      const body = await readBlob(file);
      if (body === null || !body.includes(find) || body.indexOf(find) !== body.lastIndexOf(find)) {
        return invalid("Read the approved file and match a unique section");
      }
      if (sensitive(body.replace(find, () => replace), file)) return invalid("Sensitive edit refused. Return sensitive.");
      const name = hash(file);
      const target = path.join(scratch, name);
      await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
      if (!edits.has(file)) await fs.writeFile(target, body, { mode: 0o600, flag: "wx" });
      const edit = runEditTool({ path: name, find, replace }, { workspaceRoot: scratch });
      if (!edit.ok) return invalid("Could not edit this snapshot");
      edits.set(file, { path: file, digest: hash(await fs.readFile(target)) });
      return { ok: true, changed: file };
    }, "review.edit");

  tool("finish_review", "Return the decision with supporting evidence. Escalate sensitive data without quoting it. Ends this assignment.",
    finishSchema(kind), async args => {
      if (received !== pages.length) {
        const next = pages.findIndex((_, index) => !visited.has(index + 1));
        return invalid(next < 0 ? "Wait for the current page results before deciding" : "Read the remaining pages starting with " + (next + 1));
      }
      if (!args.summary.trim()) return invalid("Provide a short summary");
      const result = { summary: safeText(args.summary.trim()), decision: args.decision || "classified" };
      if (result.decision === "sensitive") result.summary = "Sensitive content withheld";
      if (kind === "scope") {
        const remaining = new Set(ids);
        result.choices = [];
        for (const item of args.choices) {
          if (!item.ids.length || !item.reason.trim() || !item.purpose.trim()) return invalid("Each outcome needs IDs, purpose and evidence");
          if (item.action === "clarify" && !ambiguity.includes(item.ambiguity)) {
            return invalid("Clarify only an unattributed_task or conflicting_requests. Check technical dependencies yourself, then include or exclude.");
          }
          const purpose = safeText(item.purpose.trim());
          const reason = safeText(item.reason.trim());
          for (const id of item.ids) {
            if (!remaining.delete(id)) return invalid("Duplicate or unassigned change ID. Classify every ID exactly once.");
            result.choices.push({ id, action: item.action, purpose, reason });
          }
        }
        if (remaining.size) return invalid("Missing decisions for " + [...remaining].slice(0, 12).join(", "));
      }
      if (kind === "review" && result.decision === "fix") {
        if (!args.findings?.length || args.findings.some(item => !ids.includes(item.id) || !item.detail.trim())) {
          return invalid("For each fix, give a finding with an assigned change ID and specific correction.");
        }
        result.findings = args.findings.map(item => ({ id: item.id, detail: safeText(item.detail.trim()) }));
        result.affected = [...new Set(result.findings.map(item => item.id))];
      }
      if (kind === "review" && result.decision === "sensitive") {
        if (!args.affected?.length || args.affected.some(id => !ids.includes(id))) {
          return invalid("List the affected change IDs without quoting private values.");
        }
        result.affected = [...new Set(args.affected)];
      }
      if (result.decision === "fixed") {
        if (!edits.size) return invalid("No edits recorded");
        result.edits = [...edits.values()];
      }
      if (args.subject && !sensitive(args.subject)) result.subject = args.subject.trim().split("\n")[0];
      if (result.decision === "pass" && !result.subject) return invalid("Provide a Git subject");
      verdict = result;
      return { ok: true, summary: result.summary };
    }, "review.report");

  return {
    id: "review-commit", version: "1.0", tools, requires: { providerFeatures: ["tool_calls"] },
    permissions: kind === "fix" ? ["workspace.read", "review.report", "review.edit"] : ["workspace.read", "review.report"],
    policy: {
      // Multiple reads may share a model turn. Do not credit a page
      // until its result has been passed back on the next model request.
      beforeTurn() { received = visited.size; },
      afterTool() {
        if (verdict) return { text: verdict.summary, finalText: verdict.summary };
      },
    },
    receipt: () => verdict && { ...verdict, coverage: [...visited] },
  };
}

module.exports = { createReviewCapability };
