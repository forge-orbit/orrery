import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  invalidateIssueReviewQueries,
  issueReviewContextQueryKey,
  reviewPreflightStateQueryKey,
} from "./review-query-keys.ts";

describe("issue review query invalidation (#411)", () => {
  it("invalidates both the review context and preflight state after an issue change", async () => {
    const queryClient = new QueryClient();
    const issueId = "issue-1";
    const contextKey = issueReviewContextQueryKey(issueId);
    const preflightKey = reviewPreflightStateQueryKey(issueId);
    const unrelatedKey = ["issues", issueId, "comments"] as const;
    queryClient.setQueryData(contextKey, { visit: null });
    queryClient.setQueryData(preflightKey, { preflights: [] });
    queryClient.setQueryData(unrelatedKey, []);

    await invalidateIssueReviewQueries(queryClient, issueId);

    expect(queryClient.getQueryState(contextKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(preflightKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(unrelatedKey)?.isInvalidated).toBe(false);
  });
});
