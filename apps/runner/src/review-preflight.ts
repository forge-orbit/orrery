import {
  REVIEW_PREFLIGHT_MAX_FILES,
  type ResolveReviewTargetCommandPayload,
  type ReviewPreflightResultRequest,
} from "@orrery/contract";
import { resolveReviewTarget, ReviewTargetError } from "./review-git.ts";

/**
 * Resolve one explicit local base/head pair for a Server preflight (#407).
 * Uses the same hardened resolver as sandbox inspection, never fetches and
 * never falls back to HEAD; only the exact commits and a bounded summary leave
 * the checkout.
 */
export async function resolveReviewPreflight(
  repoPath: string,
  payload: ResolveReviewTargetCommandPayload,
): Promise<ReviewPreflightResultRequest> {
  try {
    const target = await resolveReviewTarget(repoPath, {
      base: payload.base,
      head: payload.head,
      includeDiff: false,
    });
    return {
      state: "resolved",
      baseCommit: target.base.commit,
      headCommit: target.head.commit,
      fileCount: target.fileCount,
      additions: target.additions,
      deletions: target.deletions,
      files: target.files.slice(0, REVIEW_PREFLIGHT_MAX_FILES),
    };
  } catch (error) {
    if (error instanceof ReviewTargetError) {
      return {
        state: "failed",
        reason: error.reason,
        ...(error.side === undefined ? {} : { side: error.side }),
      };
    }
    return { state: "failed", reason: "git_unavailable" };
  }
}
