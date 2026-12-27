import { IssueReviewStatus } from "@orrery/contract";
import { queryOptions } from "@tanstack/react-query";
import { ApiProblemError, getJson } from "../../lib/api.ts";

export function issueReviewStatusQueryKey(issueId: string) {
  return ["issues", issueId, "review-status"] as const;
}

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
