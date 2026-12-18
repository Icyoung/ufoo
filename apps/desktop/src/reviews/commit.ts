import { t } from "../appearance";
import { request, type Source } from "./client";

export type Choice = {
  id: string;
  path: string;
  line: number;
  source: Source;
  risk?: string;
  evidence?: { rule: "credential" | "setting" | "assignment" | "path" | "worker"; line?: number; removed?: boolean };
  action: "include" | "exclude" | "sensitive" | "clarify" | "mixed";
  purpose: string;
  humanDecision?: boolean;
  suggested?: boolean;
  reason: string;
};

export type CommitRun = {
  id: string;
  createdAt: string;
  revision: number;
  branch: string;
  worktreeRoot: string;
  phase: string;
  status: "active" | "needs_you" | "completed" | "failed" | "cancelled";
  gate?: { token: string; pages: number; changes: Choice[] };
  failure?: string;
  round: number;
  choices: Choice[];
  files: string[];
  summary?: string;
  findings?: string[];
  subject?: string;
  sha?: string;
  mission?: string;
  plan?: { taskRunId: string; status: string };
};

export const inProgress = (run?: CommitRun | null) => run?.status === "active" || run?.status === "needs_you";
export const canPlan = (run: CommitRun) => run.status === "failed" && run.phase === "stopped" && !run.sha
  && (["repair_failed", "repair_limit", "worker_blocked"].includes(run.failure || "")
    || (Boolean(run.findings?.length) && ["worker_timeout", "worker_failed", "missing_coverage"].includes(run.failure || "")));
export const canRetry = (run: CommitRun) => run.status === "failed" && !run.sha && !canPlan(run)
  && ["launch_failed", "dispatch_failed", "worker_failed", "worker_timeout", "missing_coverage"].includes(run.failure || "");
export const planning = (run?: CommitRun | null) => run?.plan?.status === "queued" || run?.plan?.status === "running";
export const planFailed = (run: CommitRun) => ["failed", "cancelled", "interrupted"].includes(run.plan?.status || "");
export type RunStatus = { run: CommitRun | null; hasHistory?: boolean };
const errors: Record<string, string> = {
  wrong_project: "The project changed. Reopen the review.",
  missing_receipt: "Review status unavailable. Reopen the review before trying again.",
  review_unavailable: "Review unavailable. Check the project and model settings.",
  mode_changed: "Review preferences changed. Start again with the new mode.",
  intent_changed: "The Mission or conversation changed. Check the latest intent and start again.",
  scope_changed: "The branch or changes moved. Check the latest changes and start again.",
  unsafe_selection: "The selected changes could not be safely isolated.",
  mixed_changes: "An overlapping edit could not be separated. Split the changes before trying again.",
  no_matching_changes: "No changes matched the task.",
  branch_required: "Switch to a local branch first.",
  git_in_progress: "Finish the current Git operation or resolve conflicts first.",
  index_busy: "The Git index is busy. Wait for the other operation to finish.",
  git_unavailable: "Open a readable Git working tree and try again.",
  invalid_worktree: "Select a Git worktree belonging to this project.",
  launch_failed: "The review group could not start. Check your ucode settings.",
  worker_failed: "A worker could not finish. Check its transcript and model settings.",
  worker_timeout: "Review timed out before the group returned a verdict. No commit was made.",
  worker_blocked: "The reviewer could not approve these changes.",
  plan_unavailable: "Could not send the report to ufoo. Try again.",
  plan_session_changed: "The project conversation changed. This report belongs to the earlier conversation.",
  dispatch_failed: "ufoo could not deliver this assignment to the group.",
  missing_coverage: "A worker did not verify all assigned changes.",
  sensitive: "Possible sensitive data was kept local. Check the blocked changes before reviewing again.",
  repair_failed: "The repair could not be completed within the approved scope.",
  repair_limit: "Issues remain after two repair rounds.",
  invalid_subject: "Provide a single-line commit message without sensitive information.",
  commit_failed: "Git refused the commit. Check hooks, signing and author settings.",
  hook_changed: "A Git hook changed the proposed commit. Check the changes before retrying.",
  restore_required: "Check the working tree. A repair could not be fully rolled back.",
  index_sync_failed: "The commit was created but the index could not be updated. Inspect Git before retrying.",
  interrupted: "The workflow was interrupted. Check Git history before retrying.",
  stale_review: "The review has changed. Refresh before acting.",
  review_busy: "A review is already running. Reopen it to check progress.",
  review_disabled: "New reviews are disabled for this project.",
  cancelled: "Review stopped",
};

export function failureText(code?: string) {
  return t(errors[code || ""] || "Review unavailable. Check the project and model settings.");
}

export async function commitRequest<T>(root: string, action: string, args: Record<string, unknown> = {}) {
  try { return await request<T>(root, "commit_" + action, args); }
  catch (error) {
    // Tauri rejects with a string on timeout or disconnect. Preserve a
    // structured host error so callers can distinguish it from a lost reply.
    const code = (error as { code?: string })?.code || (typeof error === "string" ? "missing_receipt" : "");
    if (code && errors[code]) throw Object.assign(new Error(failureText(code)), { code });
    throw error;
  }
}
