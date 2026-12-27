import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  invalidateIssueReviewQueries,
  issueReviewContextQueryKey,
  issueReviewStatusQueryKey,
  reviewAttemptsQueryKey,
  reviewPreflightStateQueryKey,
  reviewReportsQueryKey,
} from "./review-query-keys.ts";

describe("issue review query invalidation (#411/#413/#414)", () => {
  it("invalidates every Review query after an issue change", async () => {
    const queryClient = new QueryClient();
    const issueId = "issue-1";
    const keys = [
      issueReviewContextQueryKey(issueId),
      reviewPreflightStateQueryKey(issueId),
      issueReviewStatusQueryKey(issueId),
      reviewReportsQueryKey(issueId),
      reviewAttemptsQueryKey(issueId),
    ];
    const unrelatedKey = ["issues", issueId, "comments"] as const;
    for (const key of keys) queryClient.setQueryData(key, {});
    queryClient.setQueryData(unrelatedKey, []);

    await invalidateIssueReviewQueries(queryClient, issueId);

    for (const key of keys) {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    }
    expect(queryClient.getQueryState(unrelatedKey)?.isInvalidated).toBe(false);
  });
});
