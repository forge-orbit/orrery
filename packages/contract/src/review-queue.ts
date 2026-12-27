import { z } from "zod";
import { Timestamp } from "./common.ts";
import { Actor, IssueAssignee, IssuePriority, ProjectLabel } from "./projects.ts";
import {
  IssueReviewExpectation,
  ReviewCancellation,
  ReviewInterruption,
} from "./review.ts";
import { ReviewAttempt, ReviewRecommendation } from "./review-reports.ts";

/**
 * The workspace Review queue (#308, #409, #414). Each item carries the
 * issue's compact review evidence derived from the same freshness rules as
 * the issue review-status read: the latest attempt stays separate from the
 * current recommendations and full report bodies never enter the queue.
 */

export const REVIEW_QUEUE_ACCEPT_MAX = 200;

/** One current report's recommendation in the Review queue summary (#414). */
export const ReviewQueueRecommendation = z
  .object({
    reportId: z.string(),
    recommendation: ReviewRecommendation,
  })
  .meta({ id: "ReviewQueueRecommendation" });
export type ReviewQueueRecommendation = z.infer<typeof ReviewQueueRecommendation>;

const ReviewQueueEvidenceFields = {
  /** The issue's latest review-purpose attempt, distinct from completed reports (#414). */
  latestAttempt: ReviewAttempt.nullable(),
  /** Recommendations from current reports in this visit, comparison and revision, newest first. */
  currentRecommendations: z.array(ReviewQueueRecommendation),
  /** True only when current reports include both approval and change requests. */
  reviewersDisagree: z.boolean(),
};

/** Shared Review queue evidence shape derived from the #413 status rules (#414). */
export const ReviewQueueEvidence = z
  .object(ReviewQueueEvidenceFields)
  .meta({ id: "ReviewQueueEvidence" });
export type ReviewQueueEvidence = z.infer<typeof ReviewQueueEvidence>;

export function emptyReviewQueueEvidence(): ReviewQueueEvidence {
  return { latestAttempt: null, currentRecommendations: [], reviewersDisagree: false };
}

export const ReviewQueueItem = z
  .object({
    id: z.string(),
    identifier: z.string(),
    title: z.string(),
    projectId: z.string(),
    projectKey: z.string(),
    projectName: z.string(),
    priority: IssuePriority,
    labels: z.array(ProjectLabel),
    assignee: IssueAssignee,
    needsInput: z.boolean(),
    updatedAt: Timestamp,
    actor: Actor.nullable(),
    /** The open Review visit id, when the issue has one; lets bulk actions fence expectations (#409). */
    visitId: z.string().nullable().optional(),
    /** The open review attempt's queued/running warning, when one exists (#409). */
    interruption: ReviewInterruption.nullable(),
    ...ReviewQueueEvidenceFields,
  })
  .meta({ id: "ReviewQueueItem" });
export type ReviewQueueItem = z.infer<typeof ReviewQueueItem>;

export const ReviewQueueResponse = z
  .object({
    waitingOnYou: z.array(ReviewQueueItem),
    everyoneElse: z.array(ReviewQueueItem),
    waitingOnYouCount: z.int().nonnegative(),
    everyoneElseCount: z.int().nonnegative(),
    totalCount: z.int().nonnegative(),
  })
  .meta({ id: "ReviewQueueResponse" });
export type ReviewQueueResponse = z.infer<typeof ReviewQueueResponse>;

export const AcceptReviewQueueRequest = z
  .object({
    issueIds: z
      .array(z.string().trim().min(1).max(200))
      .min(1, "Choose at least one issue.")
      .max(REVIEW_QUEUE_ACCEPT_MAX),
    /**
     * Full selection expectation map. When supplied it must name exactly the
     * selected issues; each expected visit, target and attempt is validated
     * under lock before any issue changes.
     */
    expectedReviews: z
      .array(IssueReviewExpectation)
      .max(REVIEW_QUEUE_ACCEPT_MAX)
      .refine((rows) => new Set(rows.map((row) => row.issueId)).size === rows.length, {
        message: "Include at most one expected review per issue.",
      })
      .optional(),
  })
  .meta({ id: "AcceptReviewQueueRequest" });
export type AcceptReviewQueueRequest = z.infer<typeof AcceptReviewQueueRequest>;

export const AcceptReviewQueueResponse = z
  .object({
    acceptedIds: z.array(z.string()),
    acceptedCount: z.int().nonnegative(),
    /** Open review attempts cancelled by this acceptance (#409). */
    cancelledReviews: z.array(ReviewCancellation),
  })
  .meta({ id: "AcceptReviewQueueResponse" });
export type AcceptReviewQueueResponse = z.infer<typeof AcceptReviewQueueResponse>;
