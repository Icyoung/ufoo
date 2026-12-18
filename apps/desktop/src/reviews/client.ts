import { ufooBridge } from "../bridge/ufooClient";
import { t } from "../appearance";

export type Source = "staged" | "unstaged" | "untracked" | "commit";
export type Selection = {
  worktreeRoot?: string;
  mode?: "working" | "commit";
  untracked?: string[];
  exclude?: string[];
};
export type ReviewFile = {
  path: string;
  sources: Source[];
  selected: boolean;
  reason?: string;
};
export type Patch = { id: string; source: Source; path: string; diff: string; redacted: boolean };
export type Scope = {
  files: ReviewFile[];
  mode: "working" | "commit";
  worktreeRoot: string;
  head: string;
  branch: string;
  version: string;
  bytes: number;
  patches: Patch[];
  selectedCount: number;
  overLimit: boolean;
  limits: { maxFiles: number; maxBytes: number };
  selection: Selection;
};
export type Engine = { model: string; provider: string; endpoint: string };
export type Finding = {
  severity: "high" | "medium" | "low";
  patch: string;
  row: number;
  side: "new" | "old";
  line: number;
  title: string;
  evidence: string;
};
export type Report = {
  summary: string;
  findings: Finding[];
  limitations: string[];
  reviewed: string[];
  usage: { input: number; output: number } | null;
};
type Status = "active" | "completed" | "failed" | "cancelled";
type Decision = "pending" | "accepted" | "closed";
export type Freshness = "current" | "expired" | "unknown" | "checking";
export type Review = {
  id: string;
  revision: number;
  status: Status;
  failure?: string;
  reports: Report[];
  summary?: Summary;
  engine: Engine;
  scope: Scope;
  decision: { status: Decision; at?: string };
  independent: boolean;
  created_at: string;
  steps: { id: string; status: string }[];
};
export type Summary = {
  id: string;
  revision: number;
  head: string;
  branch: string;
  version: string;
  createdAt: string;
  status: Status;
  decision: Decision;
  findingCount: number;
  highRiskCount: number;
  repeatedCount: number;
  fileCount: number;
};
export type ReviewResponse = { review: Review | null; freshness: Freshness; latest?: Summary | null; enabled?: boolean };
export type HistoryResponse = { history: Summary[]; enabled: boolean };

const labels: Record<Source, string> = { staged: "Staged", unstaged: "Unstaged", untracked: "Untracked", commit: "Last commit" };
export const sourceLabel = (source: Source) => t(labels[source]);

export function decisionLabel(status: Status, decision: Decision, freshness?: Freshness, earlier = false) {
  if (decision === "accepted") return t("Report accepted");
  if (decision === "closed") return t("Review closed");
  if (status === "completed") {
    if (freshness === "expired") return t("Report expired");
    if (earlier) return t("Earlier report");
    return t(freshness === "current" ? "Awaiting acceptance" : "Report saved");
  }
  return t(({ active: "Review in progress", failed: "Review incomplete", cancelled: "Review stopped" })[status]);
}

export async function request<T>(projectRoot: string, operation: string, inputs: Record<string, unknown> = {}) {
  const result = await ufooBridge.sendCommand<T & { ok: boolean; error?: string; code?: string }>(
    "workspace.review", { ...inputs, projectRoot, operation }
  );
  if (!result?.ok) throw Object.assign(new Error(t(result?.error || "Review status unavailable. Reopen the review before trying again.")), { code: result?.code });
  return result;
}
