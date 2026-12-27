import {
  IssueCommentsResponse,
  IssueDetail,
  IssueReviewContext,
  IssuesResponse,
  MentionCandidatesResponse,
  KnowledgeEntriesResponse,
  KnowledgeEntry,
  Project,
  ProjectAccessCandidatesResponse,
  ProjectAccessGrantsResponse,
  ProjectAccessHumanIds,
  ProjectActivityResponse,
  ProjectLabelsResponse,
  ProjectsResponse,
  ProjectTelemetry,
  type ProjectTelemetryWindow,
  ReadyWorkResponse,
  ReviewReportsResponse,
  TrashedProjectsResponse,
  type ReadyWorkFilter,
} from "@orrery/contract";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { getJson } from "../../lib/api.ts";

export const projectsQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: ["workspaces", workspaceId, "projects"],
    queryFn: () =>
      getJson(`/api/workspaces/${encodeURIComponent(workspaceId)}/projects`, (value) =>
        ProjectsResponse.parse(value),
      ),
  });

export const workspaceTrashProjectsQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: ["workspaces", workspaceId, "trash", "projects"],
    queryFn: async () => {
      const projects = await getJson(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/trash/projects`,
        (value) => TrashedProjectsResponse.parse(value),
      );
      return { projects, fetchedAt: Date.now() };
    },
  });

export const projectQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId],
    queryFn: () =>
      getJson(`/api/projects/${encodeURIComponent(projectId)}`, (value) => Project.parse(value)),
  });

export const projectTelemetryQuery = (projectId: string, window: ProjectTelemetryWindow = "30d") =>
  queryOptions({
    queryKey: ["projects", projectId, "telemetry", window],
    queryFn: () =>
      getJson(
        `/api/projects/${encodeURIComponent(projectId)}/telemetry?window=${encodeURIComponent(window)}`,
        (value) => ProjectTelemetry.parse(value),
      ),
  });

export const projectAccessQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "access"],
    queryFn: () =>
      getJson(`/api/projects/${encodeURIComponent(projectId)}/access`, (value) =>
        ProjectAccessGrantsResponse.parse(value),
      ),
  });

export const projectAccessCandidatesQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "access", "candidates"],
    queryFn: () =>
      getJson(`/api/projects/${encodeURIComponent(projectId)}/access/candidates`, (value) =>
        ProjectAccessCandidatesResponse.parse(value),
      ),
  });

export const projectAccessHumanIdsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "access", "human-ids"],
    queryFn: () =>
      getJson(`/api/projects/${encodeURIComponent(projectId)}/access/humans`, (value) =>
        ProjectAccessHumanIds.parse(value),
      ),
  });

export const projectLabelsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "labels"],
    queryFn: () =>
      getJson(`/api/projects/${encodeURIComponent(projectId)}/labels`, (value) =>
        ProjectLabelsResponse.parse(value),
      ),
  });

export const projectTrashQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "trash"],
    queryFn: () =>
      getJson(`/api/projects/${encodeURIComponent(projectId)}/trash`, (value) =>
        IssuesResponse.parse(value),
      ),
  });

export const issuesQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "issues"],
    queryFn: () =>
      getJson(`/api/projects/${encodeURIComponent(projectId)}/issues`, (value) =>
        IssuesResponse.parse(value),
      ),
  });

export const mentionCandidatesQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "mention-candidates"],
    queryFn: () =>
      getJson(`/api/projects/${encodeURIComponent(projectId)}/mention-candidates`, (value) =>
        MentionCandidatesResponse.parse(value),
      ),
  });

export const readyWorkQueryKeyPrefix = (projectId: string) =>
  ["projects", projectId, "ready-work"] as const;

export const readyWorkQuery = (projectId: string, filter?: ReadyWorkFilter) =>
  queryOptions({
    queryKey: [...readyWorkQueryKeyPrefix(projectId), filter ?? "all"],
    queryFn: () =>
      getJson(
        `/api/projects/${encodeURIComponent(projectId)}/ready-work?filter=${filter ?? "all"}`,
        (value) => ReadyWorkResponse.parse(value),
      ),
  });

export function invalidateProjectReadyWork(queryClient: QueryClient, projectId: string) {
  return queryClient.invalidateQueries({ queryKey: readyWorkQueryKeyPrefix(projectId) });
}

export function invalidateWorkspaceReviewQueue(queryClient: QueryClient, workspaceId: string) {
  return queryClient.invalidateQueries({ queryKey: ["workspaces", workspaceId, "review-queue"] });
}

export function invalidateReviewQueueForProject(
  queryClient: QueryClient,
  projectId: string,
  workspaceId?: string,
) {
  if (workspaceId !== undefined) {
    return invalidateWorkspaceReviewQueue(queryClient, workspaceId);
  }
  const cachedProject = queryClient.getQueryData<Project>(projectQuery(projectId).queryKey);
  if (cachedProject !== undefined) {
    return invalidateWorkspaceReviewQueue(queryClient, cachedProject.workspaceId);
  }
  return queryClient.invalidateQueries({
    predicate: (query) =>
      query.queryKey[0] === "workspaces" && query.queryKey[2] === "review-queue",
  });
}

export const issueQuery = (issueId: string) =>
  queryOptions({
    queryKey: ["issues", issueId],
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}`, (value) => IssueDetail.parse(value)),
  });

export const issueReviewContextQuery = (issueId: string) =>
  queryOptions({
    queryKey: ["issues", issueId, "review-context"],
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}/review-context`, (value) =>
        IssueReviewContext.parse(value),
      ),
  });

export const issueReviewReportsQuery = (issueId: string) =>
  queryOptions({
    queryKey: ["issues", issueId, "review-reports"],
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}/review-reports`, (value) =>
        ReviewReportsResponse.parse(value),
      ),
  });

export const issueBlockedByQuery = (issueId: string) =>
  queryOptions({
    queryKey: ["issues", issueId, "blocked-by"],
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}/blocked-by`, (value) =>
        IssuesResponse.parse(value),
      ),
  });

export const issueBlockingQuery = (issueId: string) =>
  queryOptions({
    queryKey: ["issues", issueId, "blocking"],
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}/blocking`, (value) =>
        IssuesResponse.parse(value),
      ),
  });

export const issueCommentsQuery = (issueId: string) =>
  queryOptions({
    queryKey: ["issues", issueId, "comments"],
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}/comments`, (value) =>
        IssueCommentsResponse.parse(value),
      ),
  });

export const issueActivityQuery = (issueId: string) =>
  queryOptions({
    queryKey: ["issues", issueId, "activity"],
    queryFn: () =>
      getJson(`/api/issues/${encodeURIComponent(issueId)}/activity`, (value) =>
        ProjectActivityResponse.parse(value),
      ),
  });

export const projectActivityQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "activity"],
    queryFn: () =>
      getJson(`/api/projects/${encodeURIComponent(projectId)}/activity`, (value) =>
        ProjectActivityResponse.parse(value),
      ),
  });

export type KnowledgeFilter = {
  q?: string | undefined;
  tags?: readonly string[] | undefined;
};

export function knowledgeEntriesQuery(projectId: string, filter?: KnowledgeFilter) {
  const q = filter?.q?.trim() ?? "";
  const tags = [...(filter?.tags ?? [])].filter((tag) => tag.length > 0).toSorted();
  const hasFilter = q.length > 0 || tags.length > 0;
  const params = new URLSearchParams();
  if (q.length > 0) params.set("q", q);
  for (const tag of tags) params.append("tag", tag);
  const queryString = params.toString();
  const url =
    queryString.length > 0
      ? `/api/projects/${encodeURIComponent(projectId)}/knowledge?${queryString}`
      : `/api/projects/${encodeURIComponent(projectId)}/knowledge`;

  return queryOptions({
    queryKey: hasFilter
      ? (["projects", projectId, "knowledge", { q, tags }] as const)
      : (["projects", projectId, "knowledge"] as const),
    queryFn: () => getJson(url, (value) => KnowledgeEntriesResponse.parse(value)),
  });
}

export const knowledgeEntryQuery = (entryId: string) =>
  queryOptions({
    queryKey: ["knowledge", entryId],
    queryFn: () =>
      getJson(`/api/knowledge/${encodeURIComponent(entryId)}`, (value) =>
        KnowledgeEntry.parse(value),
      ),
  });

export const knowledgeTrashQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "knowledge", "trash"],
    queryFn: () =>
      getJson(`/api/projects/${encodeURIComponent(projectId)}/knowledge/trash`, (value) =>
        KnowledgeEntriesResponse.parse(value),
      ),
  });
