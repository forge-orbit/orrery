import {
  reviewRecommendationLabel,
  type ReviewAttemptState,
  type ReviewCheckOutcome,
  type ReviewFreshnessReason,
  type ReviewMode,
  type ReviewRecommendation,
  type ReviewReportFreshnessState,
  type ReviewTerminationReason,
} from "@orrery/contract";

export const FRESHNESS_LABELS: Record<ReviewReportFreshnessState, string> = {
  current: "Current",
  outdated: "Outdated",
  historical: "Historical",
};

export const FRESHNESS_TONES: Record<ReviewReportFreshnessState, "green" | "orange" | "gray"> = {
  current: "green",
  outdated: "orange",
  historical: "gray",
};

export const FRESHNESS_REASON_LABELS: Record<ReviewFreshnessReason, string> = {
  earlier_visit: "Earlier visit",
  comparison_changed: "Comparison changed",
  requirements_changed: "Requirements changed",
};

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

export type ReviewAttemptTone = "green" | "orange" | "red" | "gray" | "teal" | "blue";

const ATTEMPT_STATE_LABELS: Record<ReviewAttemptState, string> = {
  queued: "Queued",
  running: "Running",
  failed: "Failed",
  cancelled: "Cancelled",
  expired: "Expired",
  uncertain: "Uncertain",
  reported: "Reported",
};

const ATTEMPT_STATE_TONES: Record<ReviewAttemptState, ReviewAttemptTone> = {
  queued: "gray",
  running: "teal",
  failed: "red",
  cancelled: "gray",
  expired: "gray",
  uncertain: "orange",
  reported: "blue",
};

/** Shared attempt-state wording across review history and the Review queue (#413/#414). */
export function reviewAttemptStateLabel(state: ReviewAttemptState): string {
  return ATTEMPT_STATE_LABELS[state];
}

export function reviewAttemptStateTone(state: ReviewAttemptState): ReviewAttemptTone {
  return ATTEMPT_STATE_TONES[state];
}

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
