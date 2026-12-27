import type { QueryClient } from "@tanstack/react-query";

/** Shared query keys for the Review visit context and preflight state (#407/#411). */
export function issueReviewContextQueryKey(issueId: string) {
  return ["issues", issueId, "review-context"] as const;
}

export function reviewPreflightStateQueryKey(issueId: string) {
  return ["issues", issueId, "review-preflight"] as const;
}

/**
 * Any issue edit or move can change the visit, requirements revision or
 * eligibility behind both Review queries. Refresh both together so a stale
 * confirmation cannot keep offering an obsolete review action.
 */
export function invalidateIssueReviewQueries(
  queryClient: QueryClient,
  issueId: string,
): Promise<unknown> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: issueReviewContextQueryKey(issueId) }),
    queryClient.invalidateQueries({ queryKey: reviewPreflightStateQueryKey(issueId) }),
  ]);
}
