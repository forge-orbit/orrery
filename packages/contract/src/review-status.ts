import { z } from "zod";
import { Timestamp } from "./common.ts";
import type {
  ReviewRecommendation} from "./review-reports.ts";
import {
  ReviewAttempt,
  ReviewReport,
  ReviewReportCommit,
} from "./review-reports.ts";

/**
 * Review history freshness and disagreement (#401, #413).
 *
 * A report is assessed against the live issue state, never against the frozen
 * visit entry snapshot: the current latest requirements revision, the open
 * Review visit, the currently selected comparison and later discussion. Older
 * visits stay historical; newer comments are advisory and never make a report
 * outdated; only changed requirements or a changed comparison do. This module
 * is the single shared derivation used by the server API, the issue UI and
 * #414's Review queue.
 */

/** How a durable report relates to the issue's current Review state. */
export const ReviewReportFreshnessState = z
  .enum(["current", "outdated", "historical"])
  .meta({ id: "ReviewReportFreshnessState" });
export type ReviewReportFreshnessState = z.infer<typeof ReviewReportFreshnessState>;

/** Why a report is not current. Newer discussion is deliberately excluded. */
export const ReviewFreshnessReason = z
  .enum(["earlier_visit", "comparison_changed", "requirements_changed"])
  .meta({ id: "ReviewFreshnessReason" });
export type ReviewFreshnessReason = z.infer<typeof ReviewFreshnessReason>;

export const ReviewReportFreshness = z
  .object({
    state: ReviewReportFreshnessState,
    reasons: z.array(ReviewFreshnessReason).max(3),
    sameVisit: z.boolean(),
    comparisonChanged: z.boolean(),
    requirementsChanged: z.boolean(),
    /** True when comments arrived after the report's frozen discussion cutoff. */
    newerDiscussion: z.boolean(),
    newerCommentCount: z.int().nonnegative(),
  })
  .meta({ id: "ReviewReportFreshness" });
export type ReviewReportFreshness = z.infer<typeof ReviewReportFreshness>;

/** One immutable report paired with its live freshness assessment. */
export const ReviewReportAssessment = z
  .object({
    report: ReviewReport,
    freshness: ReviewReportFreshness,
  })
  .meta({ id: "ReviewReportAssessment" });
export type ReviewReportAssessment = z.infer<typeof ReviewReportAssessment>;

/** Which existing record currently selects the comparison being reviewed. */
export const ReviewComparisonSource = z
  .enum(["handoff", "confirmation", "attempt"])
  .meta({ id: "ReviewComparisonSource" });
export type ReviewComparisonSource = z.infer<typeof ReviewComparisonSource>;

export const ReviewStatusComparison = z
  .object({
    baseSha: ReviewReportCommit,
    headSha: ReviewReportCommit,
    source: ReviewComparisonSource,
  })
  .meta({ id: "ReviewStatusComparison" });
export type ReviewStatusComparison = z.infer<typeof ReviewStatusComparison>;

export const ReviewStatusOpenVisit = z
  .object({
    id: z.string(),
    sequence: z.int().positive(),
    requirementsRevisionId: z.string(),
    discussionBoundary: Timestamp,
  })
  .meta({ id: "ReviewStatusOpenVisit" });
export type ReviewStatusOpenVisit = z.infer<typeof ReviewStatusOpenVisit>;

export const ReviewStatusRequirements = z
  .object({
    id: z.string(),
    revision: z.int().positive(),
  })
  .meta({ id: "ReviewStatusRequirements" });
export type ReviewStatusRequirements = z.infer<typeof ReviewStatusRequirements>;

/**
 * Everything needed to explain an issue's review history: the latest
 * requirements, open visit, selected comparison, every report with its
 * freshness, and the latest attempt kept separate from reports. Reports are
 * never collapsed or suppressed, so opposing current recommendations stay
 * visible together when `reviewersDisagree` is true.
 */
export const IssueReviewStatus = z
  .object({
    issueId: z.string(),
    currentRequirements: ReviewStatusRequirements,
    openVisit: ReviewStatusOpenVisit.nullable(),
    currentComparison: ReviewStatusComparison.nullable(),
    reports: z.array(ReviewReportAssessment),
    latestAttempt: ReviewAttempt.nullable(),
    reviewersDisagree: z.boolean(),
  })
  .meta({ id: "IssueReviewStatus" });
export type IssueReviewStatus = z.infer<typeof IssueReviewStatus>;

export interface GroupedReviewReports {
  current: ReviewReportAssessment[];
  outdated: ReviewReportAssessment[];
  historical: ReviewReportAssessment[];
}

/** Partition reports by state while preserving each group's newest-first order. */
export function groupReviewReportAssessments(
  reports: readonly ReviewReportAssessment[],
): GroupedReviewReports {
  const grouped: GroupedReviewReports = { current: [], outdated: [], historical: [] };
  for (const assessment of reports) {
    grouped[assessment.freshness.state].push(assessment);
  }
  return grouped;
}

export interface ReviewRecommendationAssessment {
  report: { recommendation: ReviewRecommendation };
  freshness: { state: ReviewReportFreshnessState };
}

/**
 * True when current reports include both Recommend approval and Request
 * changes. Inconclusive and non-current reports never vote or cancel each
 * other out; both recommendations stay visible.
 */
export function hasOpposingReviewRecommendations(
  reports: readonly ReviewRecommendationAssessment[],
): boolean {
  let approval = false;
  let changes = false;
  for (const assessment of reports) {
    if (assessment.freshness.state !== "current") continue;
    if (assessment.report.recommendation === "recommend_approval") approval = true;
    if (assessment.report.recommendation === "request_changes") changes = true;
  }
  return approval && changes;
}
