import { ReviewAttemptsResponse, ReviewReportsResponse } from "@orrery/contract";
import { queryOptions } from "@tanstack/react-query";
import { getJson } from "../../lib/api.ts";

export function reviewReportsQueryKey(issueId: string) {
  return ["issues", issueId, "review-reports"] as const;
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

export function reviewAttemptsQueryKey(issueId: string) {
  return ["issues", issueId, "review-attempts"] as const;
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
