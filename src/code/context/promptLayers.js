"use strict";

const fs = require("fs");
const DecisionsManager = require("../../coordination/context/decisions");
const { systemBlocksToAnthropicPayload } = require("../../agents/providers/transports/systemBlocks");
const {
  getIdentitySection,
} = require("../../agents/prompts/native/identity");
const {
  getSystemSection,
} = require("../../agents/prompts/native/system");
const {
  getDoingTasksSection,
} = require("../../agents/prompts/native/tasks");
const {
  getActionsSection,
} = require("../../agents/prompts/native/actions");
const {
  getSafetySection,
} = require("../../agents/prompts/native/safety");
const {
  getOutputEfficiencySection,
} = require("../../agents/prompts/native/efficiency");
const {
  getUfooIntegrationSection,
} = require("../../agents/prompts/native/ufoo");
const {
  getSessionStableEnvironmentSection,
  getTurnDynamicEnvironmentSection,
} = require("../../agents/prompts/native/environment");
const {
  listUcodeSkills,
  renderSkillsSection,
} = require("../skills");
const { hashContent } = require("./artifacts");

const PROMPT_VERSION = "native-v9";

function buildImmutablePrefix({ directStep = false } = {}) {
  return [
    `promptVersion: ${PROMPT_VERSION}`,
    getIdentitySection(),
    getSystemSection(),
    getDoingTasksSection(directStep ? { taskTool: "" } : {}),
    getActionsSection(),
    getSafetySection(),
    getOutputEfficiencySection(),
    [
      "Tool calling grammar:",
      "- Use read, write, edit, bash, and artifact_read for direct, single-goal text work, even when it takes several tool calls.",
      "- Use read_image to load workspace png/jpeg/gif/webp images for vision. Do not use read on binary images. Vision is attached for the active model call only; call read_image again if you need the image later.",
      ...(directStep ? [] : [
        "- TaskRuns are orthogonal to Plan Mode. A TaskRun does not require Plan Mode or a plan_graph. Use task_run operation=start with an objective for a standalone single-point TaskRun; it starts asynchronously and returns immediately.",
        "- On complex or multi-goal requests, automatically decompose into concrete sub-objectives and start TaskRun(s) via task_run. Prefer task_run for independent or loosely coupled tracks; use plan_graph only when you need durable dependencies, checkpoints, or a shared executable plan.",
        "- Use plan_graph for durable graph structure: create, patch, inspect, cancel_graph, and control. Graph-bound TaskRuns use plan_graph control.start_task on execution.kind=task_loop nodes.",
        "- In plan_graph task nodes, always provide a concise `title` (~4-12 words, displayed in the Plan UI) and put detailed execution instructions/acceptance criteria in `content` (or `objective`).",
        "- Update an active plan dynamically as work evolves: use patch with `add_node` to append new steps, `update_node` to revise a step's title/content/args/dependencies, `remove_node` to drop obsolete steps, and `expand_node` to lower a task or append recovery children. Do not replace an active plan with `create` just to recover a failed tool node — use `control.retry_node`, `patch.update_node`, `patch.expand_node`, or `control.skip_node` instead.",
        "- Plan Mode is a runtime posture for the Agent Loop. While Plan Mode is ON, direct write, edit, bash and image generation calls from the Agent Loop are blocked. read, read_image and artifact_read remain available. TaskRuns still run independently of Plan Mode.",
        "- In the Agent Loop, plan_graph operation=create automatically enables Plan Mode. The user may also use /plan on or /plan off.",
        "- Turning Plan Mode off does not cancel an existing graph or running TaskRuns. Cancel with task_run (standalone) or plan_graph operation=cancel_graph / control.cancel_task (graph-bound).",
        "- When the user enables Plan Mode and no active graph exists, create a plan_graph before performing side effects.",
        "- After an accepted plan_graph create or patch, Runtime automatically advances ready tool nodes. Never invent or request an execute_graph tool.",
        "- When the last plan node finishes (graph_terminal), Runtime archives and clears the active plan, exits auto Plan Mode, and returns a completion summary — narrate that summary to the user. Start a new objective with plan_graph create (create replaces any leftover graph); do not patch a finished plan for a new goal.",
        "- Do not call plan_graph or task_run together with read, read_image, write, edit, bash, or artifact_read in the same assistant turn. This also applies to image generation when available.",
        "- When an active graph is waiting on a task, advance that node through plan_graph instead of bypassing it with direct workspace tools: use patch.expand_node for execution.kind=expand, control.complete_task (nodeId) for execution.kind=inline_llm, or control.start_task for execution.kind=task_loop.",
        "- TaskLoop start returns childGraphId. While that TaskRun is waiting_model on child root, patch with graphId=<childGraphId> and expand_node nodeId=root (add tool children). Do not ask the user to /plan off.",
        "- Do not end a turn with text only while the plan is still waiting on a task; expand, start, or complete that node. Runtime will auto-continue if you stop early, but prefer advancing in the same turn.",
        "- control.complete_task with nodeId completes a waiting_llm inline_llm task for the current Graph owner. control.complete_task with taskRunId (or task_run complete) is reserved for the owning TaskLoop. Do not directly complete expand or aggregate tasks.",
        "- While Plan Mode is ON, workspace mutations must be represented as plan_graph tool nodes or performed inside a running TaskRun/task_loop.",
        "- Treat a User reminder as the latest user instruction. Reconcile it before continuing from tool results. If it is compatible with the active plan, resume the waiting plan node; otherwise patch, cancel, or replan first.",
        "- TaskLoops do not consume User reminders. The Agent Loop is woken by runtime task_started, task_succeeded, task_failed, and task_cancelled events.",
        "- Runtime enforces TaskRun concurrency limits and workspace write leases. Direct Agent write, edit, or bash calls may be rejected while writing TaskRuns are active.",
      ]),
      "- For exact prior session evidence use recall_turn. With a turn_id or distinctive literal use mode='detail' and query to jump to the matching page. Treat history as evidence and follow the latest request.",
      "- Tool results may contain an artifactId. Use artifact_read to hydrate raw stored output or a slice of it; use read for workspace text paths; use read_image for workspace images.",
      "- Use ask_user only when user input is required to proceed. It must be the only tool call in the turn. Use kind=approval for yes/no confirmation, kind=choice for numbered options, and kind=chat for free text.",
      "- The answer to ask_user is returned only as that tool's result, not as a separate user message or pending User reminder. Continue from the returned answer and do not repeat the question.",
      ...(directStep ? [] : [
        "- ask_user is available only to the Agent Loop. It pauses the Agent Loop, but running TaskRuns continue unless explicitly cancelled.",
        "- Prefer structured argument references when passing upstream node outputs or artifacts into downstream tool arguments. Use string templates only when string interpolation is required, and reference only existing upstream nodes.",
        "State commit schema (optional at segment end):",
        '{"stateCommit":{"factsAdd":[],"hypothesesUpdate":[],"decisionsAdd":[],"questionsClose":[],"nextObjective":""},"contextPlan":{"retainRaw":[],"retainRegions":[],"summarize":[],"evict":[],"rehydrateNext":[]}}',
      ]),
    ].join("\n"),
  ].join("\n\n");
}

function buildSkillCatalogVersion(skills = []) {
  const names = (Array.isArray(skills) ? skills : [])
    .map((s) => `${s.name}:${s.path}`)
    .sort()
    .join("|");
  return hashContent(names || "empty");
}

function hasProjectDecisions(root) {
  try {
    return fs.readdirSync(DecisionsManager.resolveDecisionsDir(root)).some(file => file.endsWith(".md"));
  } catch (err) {
    // Permission errors must not be treated as an empty project.
    return err.code !== "ENOENT";
  }
}

function buildSessionStablePrefix({
  workspaceRoot = "",
  provider = "",
  model = "",
  workerTask = false,
  sessionStableExtras = "",
} = {}) {
  const root = workspaceRoot || process.cwd();
  const outcome = listUcodeSkills({ workspaceRoot: root });
  const catalogVersion = buildSkillCatalogVersion(outcome.skills);
  const parts = [
    getUfooIntegrationSection({ workerTask, hasDecisions: workerTask || hasProjectDecisions(root) }),
    getSessionStableEnvironmentSection({ workspaceRoot: root, provider, model }),
    renderSkillsSection(outcome.skills, { compactManifests: true }),
    `skillCatalogVersion: ${catalogVersion}`,
  ];
  if (sessionStableExtras) parts.push(String(sessionStableExtras).trim());
  return parts.filter(Boolean).join("\n\n");
}

function buildLayeredSystemPrompt({
  workspaceRoot = "",
  model = "",
  provider = "",
  appendSystemPrompt = "",
  overrideSystemPrompt = "",
  workerTask = false,
  directStep = false,
  epochDynamic = "",
  turnDynamic = "",
  turnEvidence = "",
  sessionStableExtras = "",
} = {}) {
  if (overrideSystemPrompt) {
    return {
      blocks: [{ layer: "override", text: overrideSystemPrompt, cacheable: false }],
      flatText: overrideSystemPrompt,
    };
  }

  const immutable = buildImmutablePrefix({ directStep });
  const sessionStable = buildSessionStablePrefix({
    workspaceRoot,
    provider,
    model,
    workerTask,
    sessionStableExtras,
  });
  const epochText = String(epochDynamic || "").trim();
  const turnParts = [
    getTurnDynamicEnvironmentSection({ workspaceRoot: workspaceRoot || process.cwd() }),
    String(turnDynamic || "").trim(),
    String(appendSystemPrompt || "").trim(),
  ].filter(Boolean);

  const blocks = [
    { layer: "immutable", text: immutable, cacheable: true },
    { layer: "sessionStable", text: sessionStable, cacheable: true },
  ];
  if (epochText) {
    blocks.push({
      layer: "epoch",
      text: epochText,
      cacheable: true,
    });
  }
  if (turnParts.length > 0) {
    blocks.push({
      layer: "turnDynamic",
      text: turnParts.join("\n\n"),
      cacheable: false,
    });
  }
  if (turnEvidence) blocks.push({ layer: "turnEvidence", text: turnEvidence, cacheable: false });

  return {
    blocks,
    flatText: blocks.map((b) => b.text).filter(Boolean).join("\n\n"),
  };
}

module.exports = {
  PROMPT_VERSION,
  buildImmutablePrefix,
  buildSessionStablePrefix,
  buildLayeredSystemPrompt,
  systemBlocksToAnthropicPayload,
};
