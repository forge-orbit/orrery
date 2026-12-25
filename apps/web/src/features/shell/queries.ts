import { ReviewQueueResponse, WorkspaceSearchResponse } from "@orrery/contract";
import { queryOptions } from "@tanstack/react-query";
import { getJson } from "../../lib/api.ts";

export const DEFAULT_SEARCH_LIMIT = 10;

export const workspaceSearchQuery = (
  workspaceId: string,
  query: string,
  limit: number = DEFAULT_SEARCH_LIMIT,
) => {
  const trimmed = query.trim();
  return queryOptions({
    queryKey: ["workspaces", workspaceId, "search", trimmed, limit] as const,
    queryFn: () => {
      const params = new URLSearchParams({
        q: trimmed,
        limit: String(limit),
      });
      return getJson(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/search?${params.toString()}`,
        (value) => WorkspaceSearchResponse.parse(value),
      );
    },
    enabled: trimmed.length > 0 && workspaceId.length > 0,
    staleTime: 10_000,
  });
};

export const sidebarReviewQueueQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: ["workspaces", workspaceId, "review-queue"] as const,
    queryFn: () =>
      getJson(`/api/workspaces/${encodeURIComponent(workspaceId)}/review-queue`, (value) =>
        ReviewQueueResponse.parse(value),
      ),
    enabled: workspaceId.length > 0,
    staleTime: 15_000,
  });
