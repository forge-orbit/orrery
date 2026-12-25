import type { Workspace } from "@orrery/contract";

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function formatWorkspaceCounts(
  workspace: Pick<Workspace, "projectCount" | "memberCount" | "activeAgentCount">,
): string {
  const parts = [
    pluralize(workspace.projectCount, "project", "projects"),
    pluralize(workspace.memberCount, "member", "members"),
    pluralize(workspace.activeAgentCount, "active agent", "active agents"),
  ];
  return parts.join(" · ");
}

export function formatProjectSummary(project: {
  openCount: number;
  inReviewCount: number;
}): string {
  return `${project.openCount} open · ${project.inReviewCount} in review`;
}
