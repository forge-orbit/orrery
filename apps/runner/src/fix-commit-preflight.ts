import type {
  FixCommitPreflightFailureReason,
  FixCommitPreflightResultRequest,
  ResolveFixCommitCommandPayload,
} from "@orrery/contract";
import { resolveLocalCommit, ReviewTargetError } from "./review-git.ts";

function toFixCommitFailureReason(reason: string): FixCommitPreflightFailureReason {
  if (
    reason === "git_unavailable" ||
    reason === "invalid_target" ||
    reason === "target_not_found" ||
    reason === "target_not_a_commit"
  ) {
    return reason;
  }
  return "git_unavailable";
}

/**
 * Resolve one explicit local commit or branch name for a Server single-commit
 * fix preflight (#438/#443). Uses the hardened resolver from `review-git.ts`,
 * never fetches, never requires a comparison base or AI report, and never
 * substitutes checkout HEAD.
 */
export async function resolveFixCommitPreflight(
  repoPath: string,
  payload: ResolveFixCommitCommandPayload,
): Promise<FixCommitPreflightResultRequest> {
  try {
    const resolvedCommit = await resolveLocalCommit(repoPath, payload.revision);
    return {
      state: "resolved",
      resolvedCommit,
    };
  } catch (error) {
    if (error instanceof ReviewTargetError) {
      return {
        state: "failed",
        reason: toFixCommitFailureReason(error.reason),
      };
    }
    return { state: "failed", reason: "git_unavailable" };
  }
}
