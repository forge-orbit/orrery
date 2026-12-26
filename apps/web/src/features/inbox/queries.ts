import { InboxResponse } from "@orrery/contract";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { getJson } from "../../lib/api.ts";

export const inboxQueryKey = ["inbox"] as const;

export function inboxPageQuery(status: "pending" | "resolved", issueId?: string) {
  const limit = 50;
  return infiniteQueryOptions({
    queryKey: [...inboxQueryKey, status, issueId] as const,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({
        status,
        limit: String(limit),
        offset: String(pageParam),
      });
      if (issueId !== undefined) params.set("issueId", issueId);
      return getJson(`/api/inbox?${params}`, (value) => InboxResponse.parse(value));
    },
    getNextPageParam: (page, _pages, offset) => (page.length < limit ? undefined : offset + limit),
  });
}

export const issueQuestionsQuery = (issueId: string) =>
  queryOptions({
    queryKey: ["issues", issueId, "questions"],
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}/questions`, (value) =>
        InboxResponse.parse(value),
      ),
    refetchInterval: 4000,
  });
