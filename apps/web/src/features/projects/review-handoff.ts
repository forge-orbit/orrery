import type { IssueReviewHandoff, IssueReviewVisit } from "@orrery/contract";

export type ReviewHandoffTone = "green" | "orange" | "gray";

export interface ReviewHandoffSummary {
  /** Short state label shown in the card's badge. */
  label: string;
  tone: ReviewHandoffTone;
  title: string;
  description: string;
  /** Source runner attribution, when the runner is still known. */
  source: string | null;
  /** Short base/head line for a captured or awaiting-commit handoff. */
  revisions: string | null;
}

export const shortReviewCommit = (commit: string): string => commit.slice(0, 7);

export function summarizeReviewHandoff(handoff: IssueReviewHandoff | null): ReviewHandoffSummary {
  if (handoff === null) {
    return {
      label: "Manual selection",
      tone: "gray",
      title: "Manual selection needed",
      description:
        "No comparison was captured for this handoff. Select the base and head revisions manually, or send the issue back. Orrery never commits or pushes for you.",
      source: null,
      revisions: null,
    };
  }
  const source = handoff.sourceRunnerName ? `Captured from ${handoff.sourceRunnerName}.` : null;
  if (handoff.state === "captured") {
    const base = handoff.baseCommit === null ? "unknown" : shortReviewCommit(handoff.baseCommit);
    const head = handoff.headCommit === null ? "unknown" : shortReviewCommit(handoff.headCommit);
    const branch = handoff.branchName === null ? "" : ` on ${handoff.branchName}`;
    return {
      label: "Comparison captured",
      tone: "green",
      title: "Comparison captured",
      description: `Original base ${base} to final commit ${head}${branch}. The reviewer compares only these revisions and cannot write to Git.`,
      source,
      revisions: `${base}..${head}`,
    };
  }
  if (handoff.state === "awaiting_commit") {
    const base = handoff.baseCommit === null ? "unknown" : shortReviewCommit(handoff.baseCommit);
    const branch = handoff.branchName === null ? "the worktree" : handoff.branchName;
    const owner = handoff.sourceRunnerOwner?.displayName;
    const instruction = owner
      ? `${owner} owns the source runner and has checkout access: commit the work locally, then select the revisions to compare, or send the issue back.`
      : "The source runner's owner has checkout access: commit the work locally, then select the revisions to compare, or send the issue back.";
    return {
      label: "Awaiting commit",
      tone: "orange",
      title: "Awaiting commit",
      description: `Uncommitted work remains on ${branch} from base ${base}. ${instruction} Orrery never commits or pushes.`,
      source,
      revisions: base,
    };
  }
  const reason =
    handoff.reason === "capture_failed"
      ? "The runner could not capture the worktree comparison before teardown; the local worktree was preserved."
      : handoff.reason === "no_commit"
        ? "The clean worktree had no new commit to compare."
        : "The agent ended its session before the runner could capture a comparison.";
  return {
    label: "Manual selection",
    tone: "gray",
    title: "Manual selection needed",
    description: `${reason} Select the base and head revisions manually, or send the issue back. The reviewer and server cannot write to Git.`,
    source,
    revisions: null,
  };
}

export function latestReviewVisit(visits: readonly IssueReviewVisit[]): IssueReviewVisit | null {
  return visits.find((visit) => visit.exitedAt === null) ?? visits[0] ?? null;
}

export function isReviewHandoffVisit(visit: IssueReviewVisit): boolean {
  return visit.handoff !== null || visit.source === "handoff";
}
