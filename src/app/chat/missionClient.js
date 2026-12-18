"use strict";

const { randomUUID } = require("crypto");
const { IPC_REQUEST_TYPES, IPC_RESPONSE_TYPES } = require("../../runtime/contracts/eventContract");
const { buildProjectId } = require("../../runtime/projects/projectId");
const { requestDaemon } = require("./transport");

const fail = (code, error) => ({ ok: false, code, error });
const stale = () => fail("stale_blocker", "This decision has changed. Refresh the mission and try again.");

// A typed action comes only from an explicit option. Even literal "approve"
// typed in the reply field is a note. Never substitute the next queue item.
function missionReply(payload, items) {
  const target = items.find(item => item.id === payload.id && item.kind === "mission_blocker");
  if (!target?.blocker?.id || !target.projectRoot) return stale();
  const action = payload.mission_action || "note";
  const note = String(payload.text ?? payload.answer ?? "").trim();
  if (payload.cancelled || payload.dismiss_all || (action !== "note" && !target.options?.some(option => option.key === action))) {
    return fail("invalid_arguments", "Choose an available mission action");
  }
  if (action === "note" && !note) return fail("invalid_arguments", "Enter a note or choose an action");
  return {
    ok: true,
    root: target.projectRoot,
    args: {
      operation: "resolve_blocker", action, mission_id: target.missionId,
      step_id: target.stepId, blocker_id: target.blocker.id, ...(note && { note }),
    },
  };
}

async function requestMission(root, args, { controllerRoot, request = requestDaemon } = {}) {
  const requestId = randomUUID();
  try {
    const response = await request(root, {
      type: IPC_REQUEST_TYPES.AGENT_RUNTIME, operation: "missions",
      request_id: requestId, arguments: { ...args, project_id: buildProjectId(root) },
    }, { controllerRoot, fullResponse: true });
    if (response?.type !== IPC_RESPONSE_TYPES.RUNTIME_RESULT || response.request_id !== requestId) {
      return fail("missing_receipt", "Mission response missing. Check its status before retrying.");
    }
    const result = response.data;
    if (result?.ok === false) return fail(result.code || "mission_error", result.error || "Mission action failed");
    if (!result?.ok || !args.mission_id || result.mission?.id !== args.mission_id) {
      return fail("missing_receipt", "Mission was not confirmed. Refresh before retrying.");
    }
    return { ok: true, mission_id: args.mission_id, status: result.mission.status, action: args.action || args.operation };
  } catch (error) {
    return fail(error.code || "daemon_unavailable", `${error.message}. Check the mission before retrying.`);
  }
}

module.exports = { requestMission, missionReply };
