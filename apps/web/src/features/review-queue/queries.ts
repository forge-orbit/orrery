import { ReviewQueueResponse } from "@orrery/contract";
import { queryOptions } from "@tanstack/react-query";
import { getJson } from "../../lib/api.ts";

export const reviewQueueQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: ["workspaces", workspaceId, "review-queue"],
    refetchInterval: 4000,
    queryFn: () =>
      getJson(`/api/workspaces/${encodeURIComponent(workspaceId)}/review-queue`, (value) =>
        ReviewQueueResponse.parse(value),
      ),
  });
