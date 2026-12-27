import type {
  ReviewHandoffCapture,
  ReviewHandoffReason,
  ReviewHandoffState,
} from "@orrery/contract";

/** Stored handoff comparison, normalized from what the runner reported. */
export interface NormalizedReviewHandoff {
  state: ReviewHandoffState;
  reason: ReviewHandoffReason | null;
  baseCommit: string | null;
  headCommit: string | null;
  branchName: string | null;
}

const manual = (reason: ReviewHandoffReason): NormalizedReviewHandoff => ({
  state: "manual",
  reason,
  baseCommit: null,
  headCommit: null,
  branchName: null,
});

/**
 * Normalize a review handoff before it is stored (#405).
 *
 * The runner never commits or pushes. An omitted capture means the agent
 * ended the session before the runner could inspect its worktree
 * (`session_ended`); a clean worktree that never committed is
 * `manual`/`no_commit`; a dirty worktree keeps only its original base and
 * awaits a human commit. No commit is ever invented.
 */
export function normalizeReviewHandoff(
  capture: ReviewHandoffCapture | undefined,
): NormalizedReviewHandoff {
  if (capture === undefined) return manual("session_ended");
  if (capture.state === "captured") {
    if (capture.baseCommit === capture.headCommit) return manual("no_commit");
    return {
      state: "captured",
      reason: null,
      baseCommit: capture.baseCommit,
      headCommit: capture.headCommit,
      branchName: capture.branchName,
    };
  }
  if (capture.state === "awaiting_commit") {
    return {
      state: "awaiting_commit",
      reason: null,
      baseCommit: capture.baseCommit,
      headCommit: null,
      branchName: capture.branchName,
    };
  }
  return manual(capture.reason);
}

/**
 * Whether a normalized handoff describes a dirty worktree whose local commit
 * still belongs to the source runner's owner: only that human (or a human with
 * checkout access) can commit it and then select the revisions manually.
 */
export function handoffNeedsLocalCommit(handoff: NormalizedReviewHandoff): boolean {
  return handoff.state === "awaiting_commit";
}
