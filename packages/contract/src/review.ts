import { z } from "zod";

/**
 * How a Review attempt examines the pinned change. `inspect` is the default
 * bounded tool-only read; `verify` adds the separate isolated check executor
 * introduced by #416/#417. Keeping the enum here avoids a runtime import cycle
 * with the report schemas.
 */
export const ReviewMode = z.enum(["inspect", "verify"]).meta({ id: "ReviewMode" });
export type ReviewMode = z.infer<typeof ReviewMode>;

/**
 * A pinned Review comparison target: full Git object IDs for the base and the
 * head. The branch moved or was deleted after confirmation never changes it.
 */
export const ReviewTargetCommit = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
  .meta({ id: "ReviewTargetCommit" });
export type ReviewTargetCommit = z.infer<typeof ReviewTargetCommit>;

export const ReviewTarget = z
  .object({
    baseSha: ReviewTargetCommit,
    headSha: ReviewTargetCommit,
  })
  .meta({ id: "ReviewTarget" });
export type ReviewTarget = z.infer<typeof ReviewTarget>;

/** The UI-facing status of an open (queued, running or uncertain) review attempt. */
export const OpenReviewAttemptState = z
  .enum(["queued", "running", "uncertain"])
  .meta({ id: "OpenReviewAttemptState" });
export type OpenReviewAttemptState = z.infer<typeof OpenReviewAttemptState>;

export const ReviewAttemptSummary = z
  .object({
    dispatchId: z.string(),
    dispatchAttemptId: z.string(),
    state: OpenReviewAttemptState,
    visitId: z.string(),
    requestedByHumanId: z.string(),
    target: ReviewTarget.nullable(),
  })
  .meta({ id: "ReviewAttemptSummary" });
export type ReviewAttemptSummary = z.infer<typeof ReviewAttemptSummary>;

/**
 * What a human decision expects to interrupt (#409): the open Review visit,
 * the pinned target pair and the one open review attempt (or null). The service
 * compares all three under the issue lock and answers `409 review_conflict`
 * when anything changed, so a stale click never interrupts a newer attempt.
 */
export const ExpectedReview = z
  .object({
    visitId: z.string().min(1).max(200).nullable(),
    attemptId: z.string().min(1).max(200).nullable(),
    target: ReviewTarget.nullable(),
  })
  .meta({ id: "ExpectedReview" });
export type ExpectedReview = z.infer<typeof ExpectedReview>;

/** One expected review state attached to a selected issue in a bulk action. */
export const IssueReviewExpectation = ExpectedReview.extend({
  issueId: z.string().trim().min(1).max(200),
}).meta({ id: "IssueReviewExpectation" });
export type IssueReviewExpectation = z.infer<typeof IssueReviewExpectation>;

/**
 * The shared issue-level warning state for an open review attempt. It is used
 * on issue detail, in the review queue and as the machine-readable conflict
 * extension on an RFC 9457 Problem.
 */
export const ReviewInterruption = z
  .object({
    issueId: z.string(),
    visitId: z.string().nullable(),
    attempt: ReviewAttemptSummary.nullable(),
    warning: z.string().nullable(),
  })
  .meta({ id: "ReviewInterruption" });
export type ReviewInterruption = z.infer<typeof ReviewInterruption>;

/** The shared `409 review_conflict` detail carried by Problem Details. */
export const ReviewConflict = z
  .object({
    issueId: z.string(),
    expected: ExpectedReview.nullable(),
    current: ReviewInterruption,
  })
  .meta({ id: "ReviewConflict" });
export type ReviewConflict = z.infer<typeof ReviewConflict>;

/**
 * What one human decision cancelled (#409). Shared by the bulk acceptance
 * response and future consumers of the interruption helper's result.
 */
export const ReviewCancellation = z
  .object({
    issueId: z.string(),
    visitId: z.string().nullable(),
    attempt: ReviewAttemptSummary,
    reason: z.string(),
  })
  .meta({ id: "ReviewCancellation" });
export type ReviewCancellation = z.infer<typeof ReviewCancellation>;

export function expectedReviewFor(
  visitId: string | null,
  interruption?: ReviewInterruption | null,
): ExpectedReview {
  return {
    visitId: interruption?.visitId ?? visitId,
    attemptId: interruption?.attempt?.dispatchId ?? null,
    target: interruption?.attempt?.target ?? null,
  };
}

export function reviewExpectationMatches(
  expected: ExpectedReview,
  current: Pick<ReviewInterruption, "visitId" | "attempt">,
): boolean {
  if (expected.visitId !== current.visitId) return false;
  const attempt = current.attempt;
  if (attempt === null) return expected.attemptId === null;
  // Accept both the dispatch row id and the runner-facing dispatchAttemptId;
  // clients reading ReviewAttemptSummary may fence with either stable id.
  if (expected.attemptId !== attempt.dispatchId && expected.attemptId !== attempt.dispatchAttemptId) {
    return false;
  }
  const currentTarget = attempt.target ?? null;
  if (expected.target === null || currentTarget === null) {
    return expected.target === null && currentTarget === null;
  }
  return (
    expected.target.baseSha === currentTarget.baseSha &&
    expected.target.headSha === currentTarget.headSha
  );
}
