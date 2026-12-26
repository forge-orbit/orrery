import {
  AgentsResponse,
  AgentKeysResponse,
  AgentKeyRequestsResponse,
  type AgentKeyRequestFilter,
} from "@orrery/contract";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { getJson } from "../../lib/api.ts";

export const agentsQuery = queryOptions({
  queryKey: ["agents"],
  queryFn: () => getJson("/api/agents", (value) => AgentsResponse.parse(value).agents),
});

export const agentKeysQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: ["agents", "keys", workspaceId, "mine"],
    queryFn: () =>
      getJson(
        `/api/agents/keys?workspaceId=${encodeURIComponent(workspaceId)}`,
        (value) => AgentKeysResponse.parse(value).keys,
      ),
  });

export const workspaceAgentKeysQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: ["agents", "keys", workspaceId, "workspace"],
    queryFn: () =>
      getJson(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-keys`,
        (value) => AgentKeysResponse.parse(value).keys,
      ),
  });

export type AgentKeyRequestsScope =
  | { kind: "owner"; keyId: string }
  | { kind: "workspace"; workspaceId: string; keyId: string };

function keyRequestsPath(scope: AgentKeyRequestsScope): string {
  if (scope.kind === "owner") {
    return `/api/agents/keys/${encodeURIComponent(scope.keyId)}/requests`;
  }
  return `/api/workspaces/${encodeURIComponent(scope.workspaceId)}/agent-keys/${encodeURIComponent(scope.keyId)}/requests`;
}

export function agentKeyRequestsQuery(scope: AgentKeyRequestsScope, filter: AgentKeyRequestFilter) {
  const scopeKey =
    scope.kind === "owner" ? ["owner", scope.keyId] : ["workspace", scope.workspaceId, scope.keyId];
  return infiniteQueryOptions({
    queryKey: ["agents", "key-requests", ...scopeKey, filter] as const,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ filter, limit: "50" });
      if (pageParam !== null) params.set("before", pageParam);
      return getJson(`${keyRequestsPath(scope)}?${params.toString()}`, (value) =>
        AgentKeyRequestsResponse.parse(value),
      );
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    refetchInterval: 10_000,
  });
}
