import type { Workspace } from "@orrery/contract";
import { useQuery } from "@tanstack/react-query";
import { useMatches } from "@tanstack/react-router";
import { issueQuery, knowledgeEntryQuery, projectQuery } from "../projects/index.ts";

export const LAST_WORKSPACE_STORAGE_KEY = "orrery.lastWorkspaceId";

export interface RouteWorkspaceParams {
  workspaceId?: string;
  projectId?: string;
  issueId?: string;
  knowledgeEntryId?: string;
}

export function readLastWorkspaceId(): string | null {
  try {
    if (typeof window === "undefined" || typeof window.localStorage === "undefined") return null;
    const value = window.localStorage.getItem(LAST_WORKSPACE_STORAGE_KEY);
    return value !== null && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function writeLastWorkspaceId(workspaceId: string): void {
  try {
    if (typeof window === "undefined" || typeof window.localStorage === "undefined") return;
    window.localStorage.setItem(LAST_WORKSPACE_STORAGE_KEY, workspaceId);
  } catch {
    // Ignore storage quota or private-mode access errors.
  }
}

export function extractRouteWorkspaceParams(
  matches: ReadonlyArray<{ params?: Record<string, unknown> }>,
): RouteWorkspaceParams {
  const result: RouteWorkspaceParams = {};
  for (const match of matches) {
    const params = match.params;
    if (params === undefined) continue;
    if (typeof params.workspaceId === "string" && params.workspaceId.length > 0) {
      result.workspaceId = params.workspaceId;
    }
    if (typeof params.projectId === "string" && params.projectId.length > 0) {
      result.projectId = params.projectId;
    }
    if (typeof params.issueId === "string" && params.issueId.length > 0) {
      result.issueId = params.issueId;
    }
    if (typeof params.entryId === "string" && params.entryId.length > 0) {
      result.knowledgeEntryId = params.entryId;
    }
  }
  return result;
}

export function resolveActiveWorkspace({
  workspaces,
  routeWorkspaceId,
  lastWorkspaceId,
}: {
  workspaces: readonly Workspace[];
  routeWorkspaceId: string | undefined;
  lastWorkspaceId: string | null;
}): Workspace | null {
  if (workspaces.length === 0) return null;
  if (routeWorkspaceId !== undefined) {
    const fromRoute = workspaces.find((workspace) => workspace.id === routeWorkspaceId);
    if (fromRoute !== undefined) return fromRoute;
  }
  if (lastWorkspaceId !== null) {
    const fromStorage = workspaces.find((workspace) => workspace.id === lastWorkspaceId);
    if (fromStorage !== undefined) return fromStorage;
  }
  return workspaces.find((workspace) => workspace.kind === "personal") ?? workspaces[0] ?? null;
}

export function useActiveWorkspace(workspaces: readonly Workspace[]): Workspace | null {
  const routeParams = useMatches({
    select: (matches) =>
      extractRouteWorkspaceParams(matches as ReadonlyArray<{ params?: Record<string, unknown> }>),
  });

  const issueLookup = useQuery({
    ...issueQuery(routeParams.issueId ?? ""),
    enabled: routeParams.workspaceId === undefined && routeParams.issueId !== undefined,
  });
  const knowledgeLookup = useQuery({
    ...knowledgeEntryQuery(routeParams.knowledgeEntryId ?? ""),
    enabled:
      routeParams.workspaceId === undefined &&
      routeParams.issueId === undefined &&
      routeParams.knowledgeEntryId !== undefined,
  });

  const inferredProjectId =
    routeParams.projectId ?? issueLookup.data?.projectId ?? knowledgeLookup.data?.projectId;

  const projectLookup = useQuery({
    ...projectQuery(inferredProjectId ?? ""),
    enabled: routeParams.workspaceId === undefined && inferredProjectId !== undefined,
  });

  const routeWorkspaceId = routeParams.workspaceId ?? projectLookup.data?.workspaceId;
  const lastWorkspaceId = readLastWorkspaceId();

  return resolveActiveWorkspace({
    workspaces,
    routeWorkspaceId,
    lastWorkspaceId,
  });
}
