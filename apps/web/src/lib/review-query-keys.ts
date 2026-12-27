import type { QueryClient } from "@tanstack/react-query";

/** Shared query keys for the issue's Review surfaces (#407/#411/#413/#414). */
export function issueReviewContextQueryKey(issueId: string) {
  return ["issues", issueId, "review-context"] as const;
}

export function reviewPreflightStateQueryKey(issueId: string) {
  return ["issues", issueId, "review-preflight"] as const;
}

export function issueReviewStatusQueryKey(issueId: string) {
  return ["issues", issueId, "review-status"] as const;
}

export function reviewReportsQueryKey(issueId: string) {
  return ["issues", issueId, "review-reports"] as const;
}

export function reviewAttemptsQueryKey(issueId: string) {
  return ["issues", issueId, "review-attempts"] as const;
}

/**
 * Any issue edit or move can change the visit, requirements revision or
 * eligibility behind every Review view. Refresh them together so a stale
 * confirmation, report or status cannot keep offering obsolete information.
 */
export function invalidateIssueReviewQueries(
  queryClient: QueryClient,
  issueId: string,
): Promise<unknown> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: issueReviewContextQueryKey(issueId) }),
    queryClient.invalidateQueries({ queryKey: reviewPreflightStateQueryKey(issueId) }),
    queryClient.invalidateQueries({ queryKey: issueReviewStatusQueryKey(issueId) }),
    queryClient.invalidateQueries({ queryKey: reviewReportsQueryKey(issueId) }),
    queryClient.invalidateQueries({ queryKey: reviewAttemptsQueryKey(issueId) }),
  ]);
}
