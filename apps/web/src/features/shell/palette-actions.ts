import type { Issue, IssuePriority, IssueStatus, Project, Workspace } from "@orrery/contract";
import type { ReactNode } from "react";

export type PaletteView =
  | { kind: "root" }
  | { kind: "status" }
  | { kind: "priority" }
  | { kind: "confirm-close"; targetStatus: IssueStatus; openSubtaskCount: number };

export type SearchPaletteCommand =
  | { kind: "issue-status"; status: IssueStatus }
  | { kind: "issue-priority"; priority: IssuePriority }
  | { kind: "issue-confirm-close"; status: IssueStatus }
  | { kind: "issue-open-status" }
  | { kind: "issue-open-priority" }
  | { kind: "issue-send-back" }
  | { kind: "issue-copy-link" }
  | { kind: "back" };

export interface SearchPaletteItem {
  id: string;
  group: string;
  label: ReactNode;
  /** Plain-text label used for local filtering when `label` is a ReactNode. */
  searchText?: string;
  description?: string;
  /** Extra search terms matched locally against the palette query. */
  keywords?: readonly string[];
  href?: string;
  command?: SearchPaletteCommand;
  startContent?: ReactNode;
  endContent?: ReactNode;
  workspaceIdToPersist?: string;
  isDisabled?: boolean;
  /** Underlying entity ID used to avoid duplicate rows when merging local and server results. */
  dedupeKey?: string;
}

export interface SearchPaletteCounts {
  inboxCount?: number;
  reviewCount?: number;
  unreadNotifications?: number;
}

export function canContributeToProject(
  project: Pick<Project, "accessLevel"> | null | undefined,
): boolean {
  return project !== null && project !== undefined && project.accessLevel !== "read";
}

export function canManageProject(
  project: Pick<Project, "accessLevel"> | null | undefined,
): boolean {
  return project !== null && project !== undefined && project.accessLevel === "manage";
}

export function canSeeProjectSettings(
  project: Pick<Project, "accessLevel"> | null | undefined,
  workspace: Pick<Workspace, "isOwner"> | null | undefined,
): boolean {
  return canManageProject(project) || workspace?.isOwner === true;
}

/**
 * Chooses the default project for quick issue creation (palette action & `c` shortcut).
 * Prefers the active route's project when writable, otherwise the first writable project
 * in the active workspace, and returns `null` when the user has no contribute/manage access.
 */
export function pickQuickCreateProject<T extends Pick<Project, "id" | "accessLevel">>(
  projects: readonly T[],
  activeProject: T | null | undefined,
): T | null {
  if (
    activeProject !== null &&
    activeProject !== undefined &&
    canContributeToProject(activeProject)
  ) {
    return activeProject;
  }
  return projects.find((project) => canContributeToProject(project)) ?? null;
}

export function isIssueClosedStatus(status: IssueStatus): boolean {
  return status === "done" || status === "cancelled";
}

export function getIssueToggleTargetStatus(status: IssueStatus): IssueStatus {
  return isIssueClosedStatus(status) ? "todo" : "done";
}

export function getPaletteItemSearchText(item: SearchPaletteItem): string {
  const parts: string[] = [];
  if (item.searchText !== undefined && item.searchText.length > 0) {
    parts.push(item.searchText);
  } else if (typeof item.label === "string") {
    parts.push(item.label);
  }
  if (item.description !== undefined) parts.push(item.description);
  if (item.keywords !== undefined) parts.push(...item.keywords);
  parts.push(item.group);
  return parts.join(" ").toLowerCase();
}

/**
 * Filters palette items locally by whitespace-separated tokens (all tokens must match).
 * Empty or whitespace-only queries return all items unchanged.
 */
export function filterPaletteItems(
  items: readonly SearchPaletteItem[],
  query: string,
): SearchPaletteItem[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return [...items];
  return items.filter((item) => {
    const haystack = getPaletteItemSearchText(item);
    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * Appends server search results after locally matched contextual commands/links,
 * skipping duplicate entities already present in the local set (by `dedupeKey`).
 */
export function mergePaletteItems(
  localItems: readonly SearchPaletteItem[],
  serverItems: readonly SearchPaletteItem[],
): SearchPaletteItem[] {
  const seen = new Set<string>();
  for (const item of localItems) {
    if (item.dedupeKey !== undefined) seen.add(item.dedupeKey);
  }
  const merged = [...localItems];
  for (const item of serverItems) {
    if (item.dedupeKey !== undefined && seen.has(item.dedupeKey)) continue;
    if (item.dedupeKey !== undefined) seen.add(item.dedupeKey);
    merged.push(item);
  }
  return merged;
}

export function formatPaletteSubtitle({
  view,
  activeIssue,
  activeProject,
  activeWorkspace,
}: {
  view: PaletteView;
  activeIssue: Pick<Issue, "identifier" | "title"> | null;
  activeProject: Pick<Project, "name" | "key"> | null;
  activeWorkspace: Pick<Workspace, "name"> | null;
}): string {
  if (view.kind === "status" && activeIssue !== null) {
    return `Move ${activeIssue.identifier} to a new status`;
  }
  if (view.kind === "priority" && activeIssue !== null) {
    return `Set priority for ${activeIssue.identifier}`;
  }
  if (view.kind === "confirm-close" && activeIssue !== null) {
    const noun = view.openSubtaskCount === 1 ? "subtask" : "subtasks";
    return `${activeIssue.identifier} still has ${view.openSubtaskCount} open ${noun}`;
  }
  if (activeIssue !== null) {
    return activeProject !== null
      ? `Actions for ${activeIssue.identifier} · ${activeProject.name}`
      : `Actions for ${activeIssue.identifier}`;
  }
  if (activeProject !== null) {
    return activeWorkspace !== null
      ? `In ${activeProject.name} · Searching ${activeWorkspace.name}`
      : `In ${activeProject.name}`;
  }
  return activeWorkspace !== null
    ? `Searching in ${activeWorkspace.name}`
    : "Jump to pages or workspaces";
}

export function formatPalettePlaceholder({
  view,
  activeIssue,
  activeProject,
}: {
  view: PaletteView;
  activeIssue: Pick<Issue, "identifier"> | null;
  activeProject: Pick<Project, "name"> | null;
}): string {
  if (view.kind === "status") return "Filter statuses…";
  if (view.kind === "priority") return "Filter priorities…";
  if (view.kind === "confirm-close") return "Confirm closing this issue…";
  if (activeIssue !== null) {
    return `Actions for ${activeIssue.identifier}, or search workspace…`;
  }
  if (activeProject !== null) {
    return `Commands in ${activeProject.name}, or search workspace…`;
  }
  return "Search issues, projects, knowledge, or agents…";
}

export function getAvailableStatusTargets(
  currentStatus: IssueStatus,
  allStatuses: readonly IssueStatus[],
): IssueStatus[] {
  return allStatuses.filter((status) => status !== currentStatus);
}

export function getAvailablePriorityTargets(
  currentPriority: IssuePriority,
  allPriorities: readonly IssuePriority[],
): IssuePriority[] {
  return allPriorities.filter((priority) => priority !== currentPriority);
}
