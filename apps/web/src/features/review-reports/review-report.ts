import {
  reviewRecommendationLabel,
  type ReviewCheckOutcome,
  type ReviewMode,
  type ReviewRecommendation,
  type ReviewTerminationReason,
} from "@orrery/contract";

export type ReviewRecommendationTone = "green" | "orange" | "gray";

const recommendationTones: Record<ReviewRecommendation, ReviewRecommendationTone> = {
  recommend_approval: "green",
  request_changes: "orange",
  inconclusive: "gray",
};

export function reviewRecommendationTone(
  recommendation: ReviewRecommendation,
): ReviewRecommendationTone {
  return recommendationTones[recommendation];
}

export function reviewRecommendationText(recommendation: ReviewRecommendation): string {
  return reviewRecommendationLabel(recommendation);
}

export const REVIEW_MODE_LABELS: Record<ReviewMode, string> = {
  inspect: "Inspection",
  verify: "Verification",
};

export const REVIEW_TERMINATION_LABELS: Record<ReviewTerminationReason, string> = {
  failed: "Failed without a report",
  cancelled: "Cancelled without a report",
  expired: "Expired without a report",
};

export const REVIEW_CHECK_STATUS_LABELS: Record<ReviewCheckOutcome["status"], string> = {
  passed: "Passed",
  failed: "Failed",
  skipped: "Skipped",
  unrun: "Not run",
};

export function shortReviewReportCommit(commit: string): string {
  return commit.slice(0, 7);
}
