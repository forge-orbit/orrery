import { IssueReviewStatus, ReviewAttemptsResponse, ReviewReportsResponse } from "@orrery/contract";
import { queryOptions } from "@tanstack/react-query";
import { ApiProblemError, getJson } from "../../lib/api.ts";
import {
  issueReviewStatusQueryKey,
  reviewAttemptsQueryKey,
  reviewReportsQueryKey,
} from "../../lib/review-query-keys.ts";

export { issueReviewStatusQueryKey, reviewAttemptsQueryKey, reviewReportsQueryKey };

export function issueReviewStatusQuery(issueId: string, live: boolean) {
  return queryOptions({
    queryKey: [...issueReviewStatusQueryKey(issueId), live ? "live" : "history"] as const,
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}/review-status`, (value) =>
        IssueReviewStatus.parse(value),
      ),
    refetchInterval: live ? 4_000 : false,
    retry: (failureCount, error) =>
      !(error instanceof ApiProblemError && error.status === 404) && failureCount < 2,
  });
}

/** #410/#411: immutable review reports for an issue, newest first. */
export function reviewReportsQuery(issueId: string, live = false) {
  return queryOptions({
    queryKey: reviewReportsQueryKey(issueId),
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}/review-reports`, (value) =>
        ReviewReportsResponse.parse(value),
      ),
    refetchInterval: live ? 2_000 : false,
  });
}

/** #410/#411: attempt states, distinct from completed reports (#413 renders history). */
export function reviewAttemptsQuery(issueId: string, live = false) {
  return queryOptions({
    queryKey: reviewAttemptsQueryKey(issueId),
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}/review-attempts`, (value) =>
        ReviewAttemptsResponse.parse(value),
      ),
    refetchInterval: live ? 2_000 : false,
  });
}
