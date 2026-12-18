import { planFailed, type CommitRun, type RunStatus } from "./commit";

export type ReviewAction = "start" | "decide" | "cancel" | "plan";

function reflectsAction(action: ReviewAction, before: CommitRun | null, run: CommitRun | null, since: number) {
  if (!run) return false;
  if (action === "start") {
    // A different window may already own the project's one active review.
    if (run.status === "active" || run.status === "needs_you") return true;
    return run.id !== before?.id && Date.parse(run.createdAt) >= since;
  }
  if (!before || run.id !== before.id) return false;
  if (action === "plan") {
    // Viewing an accepted task does not change its id. A retry must have a
    // new receipt, so never mistake the original failed task for the retry.
    return Boolean(run.plan?.taskRunId && (run.plan.taskRunId !== before.plan?.taskRunId || !planFailed(before)));
  }
  if (run.revision <= before.revision) return false;
  if (action === "decide") return run.gate?.token !== before.gate?.token;
  return run.status !== "active" && run.status !== "needs_you";
}

// An action can be accepted even when the desktop bridge loses the reply.
// Send it once. Until its outcome is known only read the project's status.
export async function submitReviewAction(
  action: ReviewAction,
  before: CommitRun | null,
  request: (operation: ReviewAction | "status") => Promise<RunStatus>,
  signal: AbortSignal,
  onChecking: () => void,
): Promise<RunStatus> {
  const since = Date.now();
  try {
    return await request(action);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    const alreadyRunning = action === "start" && code === "review_busy";
    if (code !== "missing_receipt" && !alreadyRunning && code !== "stale_review") throw error;
    signal.throwIfAborted();
    onChecking();
    for (const delay of [0, 800, 1600, 3000, 5000, 8000, 12000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      signal.throwIfAborted();
      if (Date.now() - since > 60000) break;
      try {
        const state = await request("status");
        if (reflectsAction(action, before, state.run, since)) return state;
        if (code === "stale_review") break;
      } catch (statusError) {
        if ((statusError as { code?: string })?.code !== "missing_receipt") throw statusError;
      }
    }
    throw error;
  }
}
