import type { Issue, Project, Workspace } from "@orrery/contract";
import { useQueries, useQuery } from "@tanstack/react-query";
import { sessionQuery } from "../accounts/index.ts";
import { issuesQuery, projectsQuery } from "../projects/index.ts";
import { workspacesQuery } from "../workspaces/index.ts";

export interface ProjectIssue {
  issue: Issue;
  project: Project;
}

/** Every project and issue the signed-in person can see, for the sidebar, search and review. */
export function useAllProjects(): {
  workspaces: Workspace[];
  projects: Project[];
  issues: ProjectIssue[];
  isPending: boolean;
} {
  const { data: session } = useQuery(sessionQuery);
  const { data: workspaces = [] } = useQuery({
    ...workspacesQuery,
    enabled: session?.signedIn === true,
  });
  const { projects, projectsPending } = useQueries({
    queries: workspaces.map((workspace) => projectsQuery(workspace.id)),
    combine: (results) => ({
      projects: results.flatMap((result) => result.data ?? []),
      projectsPending: results.some((result) => result.isPending),
    }),
  });
  const issueResults = useQueries({
    queries: projects.map((project) => issuesQuery(project.id)),
  });
  const issues = projects.flatMap((project, index) =>
    (issueResults[index]?.data ?? []).map((issue) => ({ issue, project })),
  );
  return {
    workspaces,
    projects,
    issues,
    isPending: projectsPending || issueResults.some((result) => result.isPending),
  };
}
