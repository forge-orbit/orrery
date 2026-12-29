import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { Item } from "@astryxdesign/core/Item";
import { Kbd } from "@astryxdesign/core/Kbd";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import {
  expectedReviewFor,
  type Issue,
  type IssueDetail,
  IssuePriority,
  IssueStatus,
  type Project,
  type Workspace,
  type WorkspaceSearchResponse,
} from "@orrery/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMatches, useNavigate } from "@tanstack/react-router";
import {
  Activity,
  ArrowLeft,
  Bell,
  BookOpen,
  Building2,
  ChevronRight,
  CircleCheck,
  CircleDot,
  Clock,
  Copy,
  Flag,
  FolderKanban,
  Inbox,
  LayoutGrid,
  ListChecks,
  ListPlus,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Tag,
  Trash2,
  Undo2,
  User,
} from "lucide-react";
import type { KeyboardEvent } from "react";
import { useRef, useState } from "react";
import { AgentLogo } from "../agents/index.ts";
import {
  completedSubtaskCount,
  invalidateProjectReadyWork,
  invalidateReviewQueueForProject,
  issueActivityQuery,
  issueQuery,
  issuesQuery,
  issueReviewContextQuery,
  useReviewDecision,
  issueStatusLabels,
  latestReviewVisit,
  PRIORITY_LABELS,
  projectActivityQuery,
  projectQuery,
  SendBackDialog,
  subtasksOf,
  updateIssue,
} from "../projects/index.ts";
import { EmptyState } from "../../lib/EmptyState.tsx";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { LoadingRows } from "../../lib/LoadingRows.tsx";
import { invalidateIssueReviewQueries } from "../../lib/review-query-keys.ts";
import { OverlayDialog } from "../../lib/Overlay.tsx";
import { PriorityBadge } from "../../lib/PriorityBadge.tsx";
import { useAppShortcuts } from "../../lib/shortcuts.ts";
import { StatusPill } from "../../lib/StatusPill.tsx";
import {
  canContributeToProject,
  canManageProject,
  canSeeProjectSettings,
  filterPaletteItems,
  formatPalettePlaceholder,
  formatPaletteSubtitle,
  getAvailablePriorityTargets,
  getAvailableStatusTargets,
  getIssueToggleTargetStatus,
  isIssueClosedStatus,
  mergePaletteItems,
  type PaletteView,
  pickQuickCreateProject,
  type SearchPaletteCounts,
  type SearchPaletteItem,
} from "./palette-actions.ts";
import { workspaceSearchQuery } from "./queries.ts";
import { formatProjectSummary, formatWorkspaceCounts } from "./workspace-format.ts";
import { extractRouteWorkspaceParams, writeLastWorkspaceId } from "./workspace-resolution.ts";

export const SEARCH_DEBOUNCE_MS = 180;

export function buildIssueContextItems({
  issue,
  project,
  isCoarsePointer = false,
  isBusy = false,
}: {
  issue: IssueDetail;
  project: Project | null;
  isCoarsePointer?: boolean;
  isBusy?: boolean;
}): SearchPaletteItem[] {
  const group = `This issue · ${issue.identifier}`;
  const canContribute = canContributeToProject(project);
  const toggleStatus = getIssueToggleTargetStatus(issue.status);
  const isClosed = isIssueClosedStatus(issue.status);
  const items: SearchPaletteItem[] = [];

  items.push({
    id: `ctx-issue-copy-${issue.id}`,
    group,
    label: `Copy link to ${issue.identifier}`,
    description: "Copy direct issue URL to clipboard",
    keywords: ["copy", "link", "url", "share", issue.identifier],
    startContent: <Icon icon={Copy} size="sm" color="secondary" aria-hidden="true" />,
    command: { kind: "issue-copy-link" },
  });

  if (canContribute) {
    items.push({
      id: `ctx-issue-toggle-${issue.id}`,
      group,
      label: isClosed ? "Reopen issue" : "Close issue",
      description: `Move ${issue.identifier} to ${issueStatusLabels[toggleStatus]}`,
      keywords: isClosed
        ? ["reopen", "open", "todo", "status", issue.identifier]
        : ["close", "done", "complete", "resolve", "status", issue.identifier],
      startContent: (
        <Icon
          icon={isClosed ? RotateCcw : CircleCheck}
          size="sm"
          color="secondary"
          aria-hidden="true"
        />
      ),
      endContent: <StatusPill status={toggleStatus} size="sm" hasIcon={false} />,
      isDisabled: isBusy,
      command: { kind: "issue-status", status: toggleStatus },
    });

    if (issue.status === "review") {
      items.push({
        id: `ctx-issue-send-back-${issue.id}`,
        group,
        label: "Send back for changes",
        description: `Add feedback comment and move ${issue.identifier} back to Todo`,
        keywords: [
          "send back",
          "reject",
          "changes",
          "feedback",
          "review",
          "todo",
          issue.identifier,
        ],
        startContent: <Icon icon={Undo2} size="sm" color="secondary" aria-hidden="true" />,
        isDisabled: isBusy,
        command: { kind: "issue-send-back" },
      });
    }

    items.push(
      {
        id: `ctx-issue-status-${issue.id}`,
        group,
        label: "Move to status…",
        description: `Currently ${issueStatusLabels[issue.status]}`,
        keywords: ["status", "move", "transition", "column", issue.identifier],
        startContent: <Icon icon={CircleDot} size="sm" color="secondary" aria-hidden="true" />,
        endContent: (
          <Stack direction="horizontal" align="center" gap={1.5}>
            <StatusPill status={issue.status} size="sm" hasIcon={false} />
            <Icon icon={ChevronRight} size="xsm" color="secondary" aria-hidden="true" />
          </Stack>
        ),
        isDisabled: isBusy,
        command: { kind: "issue-open-status" },
      },
      {
        id: `ctx-issue-priority-${issue.id}`,
        group,
        label: "Set priority…",
        description: `Currently ${PRIORITY_LABELS[issue.priority]}`,
        keywords: ["priority", "urgent", "high", "medium", "low", "none", issue.identifier],
        startContent: <Icon icon={Flag} size="sm" color="secondary" aria-hidden="true" />,
        endContent: (
          <Stack direction="horizontal" align="center" gap={1.5}>
            {issue.priority !== "none" && <PriorityBadge priority={issue.priority} size="sm" />}
            <Icon icon={ChevronRight} size="xsm" color="secondary" aria-hidden="true" />
          </Stack>
        ),
        isDisabled: isBusy,
        command: { kind: "issue-open-priority" },
      },
      {
        id: `ctx-issue-subtask-${issue.id}`,
        group,
        label: "Create subtask",
        description: `Open issue composer linked under ${issue.identifier}`,
        keywords: ["subtask", "child", "new issue", "create", issue.identifier],
        href: `/projects/${issue.projectId}/issues/new?parentIssueId=${encodeURIComponent(issue.id)}`,
        startContent: <Icon icon={ListPlus} size="sm" color="secondary" aria-hidden="true" />,
        endContent: !isCoarsePointer ? (
          <Icon icon={Plus} size="xsm" color="secondary" />
        ) : undefined,
      },
    );
  }

  return items;
}

export function buildProjectContextItems({
  project,
  activeWorkspace,
  isCoarsePointer = false,
}: {
  project: Project;
  activeWorkspace: Workspace | null;
  isCoarsePointer?: boolean;
}): SearchPaletteItem[] {
  const group = `This project · ${project.key}`;
  const canContribute = canContributeToProject(project);
  const canManage = canManageProject(project);
  const canSeeSettings = canSeeProjectSettings(project, activeWorkspace);
  const items: SearchPaletteItem[] = [];

  if (canContribute) {
    items.push(
      {
        id: `ctx-project-new-issue-${project.id}`,
        group,
        label: `New issue in ${project.name}`,
        description: "Open issue composer for this project",
        keywords: ["new issue", "create issue", "add issue", "compose", project.name, project.key],
        href: `/projects/${project.id}/issues/new`,
        startContent: <Icon icon={Plus} size="sm" color="secondary" aria-hidden="true" />,
        endContent: !isCoarsePointer ? <Kbd keys="c" /> : undefined,
      },
      {
        id: `ctx-project-new-knowledge-${project.id}`,
        group,
        label: "New knowledge entry",
        description: `Write a doc or runbook in ${project.name}`,
        keywords: ["new knowledge", "create doc", "runbook", "note", project.name, project.key],
        href: `/projects/${project.id}/knowledge/new`,
        startContent: <Icon icon={BookOpen} size="sm" color="secondary" aria-hidden="true" />,
      },
    );
  }

  items.push(
    {
      id: `ctx-project-board-${project.id}`,
      group,
      label: "Open Board",
      description: `${project.name} Kanban board`,
      keywords: ["board", "kanban", "columns", project.name, project.key],
      href: `/board/${project.id}`,
      startContent: <Icon icon={LayoutGrid} size="sm" color="secondary" aria-hidden="true" />,
    },
    {
      id: `ctx-project-issues-${project.id}`,
      group,
      label: "Open Issues",
      description: formatProjectSummary(project),
      keywords: ["issues", "list", "backlog", project.name, project.key],
      href: `/projects/${project.id}`,
      startContent: <Icon icon={FolderKanban} size="sm" color="secondary" aria-hidden="true" />,
      dedupeKey: `project:${project.id}`,
    },
    {
      id: `ctx-project-knowledge-${project.id}`,
      group,
      label: "Open Knowledge",
      description: "Project docs and runbooks",
      keywords: ["knowledge", "docs", "wiki", "runbooks", project.name, project.key],
      href: `/projects/${project.id}?tab=knowledge`,
      startContent: <Icon icon={BookOpen} size="sm" color="secondary" aria-hidden="true" />,
    },
    {
      id: `ctx-project-labels-${project.id}`,
      group,
      label: "Open Labels",
      description: "Browse or manage project labels",
      keywords: ["labels", "tags", project.name, project.key],
      href: `/projects/${project.id}?tab=labels`,
      startContent: <Icon icon={Tag} size="sm" color="secondary" aria-hidden="true" />,
    },
    {
      id: `ctx-project-activity-${project.id}`,
      group,
      label: "Open Activity",
      description: "Recent updates across this project",
      keywords: ["activity", "feed", "updates", project.name, project.key],
      href: `/projects/${project.id}?tab=activity`,
      startContent: <Icon icon={Activity} size="sm" color="secondary" aria-hidden="true" />,
    },
    {
      id: `ctx-project-history-${project.id}`,
      group,
      label: "View project history",
      description: "Full audit timeline for this project",
      keywords: ["history", "audit", "log", project.name, project.key],
      href: `/history/project/${project.id}`,
      startContent: <Icon icon={Clock} size="sm" color="secondary" aria-hidden="true" />,
    },
  );

  if (canSeeSettings) {
    items.push({
      id: `ctx-project-settings-${project.id}`,
      group,
      label: "Project settings",
      description: "Access, intake status, and fallback policy",
      keywords: ["settings", "config", "access", "intake", "fallback", project.name, project.key],
      href: `/projects/${project.id}?tab=settings`,
      startContent: <Icon icon={Settings} size="sm" color="secondary" aria-hidden="true" />,
    });
  }

  if (canManage) {
    items.push({
      id: `ctx-project-trash-${project.id}`,
      group,
      label: "Project trash",
      description: "Restore or permanently delete trashed items",
      keywords: ["trash", "deleted", "restore", "purge", project.name, project.key],
      href: `/trash/${project.id}`,
      startContent: <Icon icon={Trash2} size="sm" color="secondary" aria-hidden="true" />,
    });
  }

  return items;
}

export function buildStatusSubmenuItems({
  issue,
  isBusy = false,
}: {
  issue: Pick<Issue, "id" | "identifier" | "status">;
  isBusy?: boolean;
}): SearchPaletteItem[] {
  const targets = getAvailableStatusTargets(issue.status, IssueStatus.options);
  return targets.map((status) => {
    const item: SearchPaletteItem = {
      id: `sub-status-${status}`,
      group: `Move ${issue.identifier} to`,
      label: issueStatusLabels[status],
      keywords: [status, issueStatusLabels[status], "status"],
      endContent: <StatusPill status={status} size="sm" hasIcon={false} />,
      isDisabled: isBusy,
      command: { kind: "issue-status", status },
    };
    if (status === "done" || status === "cancelled") {
      item.description = "Closes the issue";
    }
    return item;
  });
}

export function buildPrioritySubmenuItems({
  issue,
  isBusy = false,
}: {
  issue: Pick<Issue, "id" | "identifier" | "priority">;
  isBusy?: boolean;
}): SearchPaletteItem[] {
  const targets = getAvailablePriorityTargets(issue.priority, IssuePriority.options);
  return targets.map((priority) => ({
    id: `sub-priority-${priority}`,
    group: `Set priority for ${issue.identifier}`,
    label: PRIORITY_LABELS[priority],
    keywords: [priority, PRIORITY_LABELS[priority], "priority"],
    endContent: <PriorityBadge priority={priority} size="sm" />,
    isDisabled: isBusy,
    command: { kind: "issue-priority", priority },
  }));
}

export function buildConfirmCloseSubmenuItems({
  issue,
  targetStatus,
  openSubtaskCount,
  isBusy = false,
}: {
  issue: Pick<Issue, "id" | "identifier">;
  targetStatus: IssueStatus;
  openSubtaskCount: number;
  isBusy?: boolean;
}): SearchPaletteItem[] {
  const noun = openSubtaskCount === 1 ? "subtask" : "subtasks";
  return [
    {
      id: `confirm-close-yes-${issue.id}`,
      group: `Confirm ${issueStatusLabels[targetStatus]}`,
      label: `Move ${issue.identifier} to ${issueStatusLabels[targetStatus]} anyway`,
      description: `${openSubtaskCount} open ${noun} will remain open`,
      keywords: ["confirm", "yes", "close", "done", "cancelled", "anyway"],
      startContent: <Icon icon={CircleCheck} size="sm" color="secondary" aria-hidden="true" />,
      endContent: <StatusPill status={targetStatus} size="sm" hasIcon={false} />,
      isDisabled: isBusy,
      command: { kind: "issue-confirm-close", status: targetStatus },
    },
    {
      id: `confirm-close-no-${issue.id}`,
      group: `Confirm ${issueStatusLabels[targetStatus]}`,
      label: "Cancel and go back",
      description: "Keep the issue open",
      keywords: ["cancel", "back", "keep", "no"],
      startContent: <Icon icon={ArrowLeft} size="sm" color="secondary" aria-hidden="true" />,
      isDisabled: isBusy,
      command: { kind: "back" },
    },
  ];
}

export function buildEmptySearchItems({
  workspaces,
  activeWorkspace,
  projects,
  counts,
  activeIssue = null,
  activeProject = null,
  isCoarsePointer = false,
  isActionBusy = false,
}: {
  workspaces: readonly Workspace[];
  activeWorkspace: Workspace | null;
  projects: readonly Project[];
  counts: SearchPaletteCounts;
  activeIssue?: IssueDetail | null;
  activeProject?: Project | null;
  isCoarsePointer?: boolean;
  isActionBusy?: boolean;
}): SearchPaletteItem[] {
  const items: SearchPaletteItem[] = [];

  if (activeIssue !== null) {
    items.push(
      ...buildIssueContextItems({
        issue: activeIssue,
        project: activeProject,
        isCoarsePointer,
        isBusy: isActionBusy,
      }),
    );
  }

  if (activeProject !== null) {
    items.push(
      ...buildProjectContextItems({
        project: activeProject,
        activeWorkspace,
        isCoarsePointer,
      }),
    );
  }

  const quickCreateProject = pickQuickCreateProject(projects, activeProject);
  const projectContextAlreadyHasNewIssue =
    activeProject !== null && canContributeToProject(activeProject);
  if (quickCreateProject !== null && !projectContextAlreadyHasNewIssue) {
    items.push({
      id: `quick-new-issue-${quickCreateProject.id}`,
      group: "Quick actions",
      label: `Create new issue in ${quickCreateProject.name}`,
      description: "Jump straight to issue composer",
      keywords: ["new issue", "create issue", "add issue", quickCreateProject.name],
      href: `/projects/${quickCreateProject.id}/issues/new`,
      startContent: <Icon icon={Plus} size="sm" color="secondary" aria-hidden="true" />,
      endContent: !isCoarsePointer ? <Kbd keys="c" /> : undefined,
    });
  }

  items.push(
    {
      id: "quick-my-work",
      group: "Quick actions",
      label: "My work",
      description: "Active sessions, questions, and assigned issues",
      keywords: ["my work", "assigned", "sessions", "home"],
      href: "/my-work",
      startContent: <Icon icon={CircleCheck} size="sm" color="secondary" aria-hidden="true" />,
    },
    {
      id: "quick-inbox",
      group: "Quick actions",
      label: "Inbox",
      description: "Agent questions awaiting an answer",
      keywords: ["inbox", "questions", "needs input"],
      href: "/inbox",
      startContent: <Icon icon={Inbox} size="sm" color="secondary" aria-hidden="true" />,
      endContent:
        counts.inboxCount !== undefined && counts.inboxCount > 0 ? (
          <Badge label={counts.inboxCount > 99 ? "99+" : counts.inboxCount} variant="neutral" />
        ) : undefined,
    },
  );
  if (activeWorkspace !== null) {
    items.push({
      id: "quick-review-queue",
      group: "Quick actions",
      label:
        counts.reviewCount !== undefined && counts.reviewCount > 0
          ? `Open Review Queue (${counts.reviewCount} waiting)`
          : "Open Review Queue",
      description: "Triage agent work ready for review",
      keywords: ["review", "queue", "triage", "accept", "send back"],
      href: `/workspaces/${activeWorkspace.id}/review`,
      startContent: <Icon icon={ListChecks} size="sm" color="secondary" aria-hidden="true" />,
    });
  }
  items.push(
    {
      id: "quick-notifications",
      group: "Quick actions",
      label: "Notifications",
      description: "Unread updates and mentions",
      keywords: ["notifications", "mentions", "unread", "alerts"],
      href: "/notifications",
      startContent: <Icon icon={Bell} size="sm" color="secondary" aria-hidden="true" />,
      endContent:
        counts.unreadNotifications !== undefined && counts.unreadNotifications > 0 ? (
          <Badge
            label={counts.unreadNotifications > 99 ? "99+" : counts.unreadNotifications}
            variant="orange"
          />
        ) : undefined,
    },
    {
      id: "quick-workspaces",
      group: "Quick actions",
      label: "All workspaces",
      description: "Switch active workspace or create a shared space",
      keywords: ["workspaces", "switch", "directory"],
      href: "/",
      startContent: <Icon icon={LayoutGrid} size="sm" color="secondary" aria-hidden="true" />,
    },
  );

  for (const project of projects) {
    if (project.id === activeProject?.id) continue;
    items.push({
      id: `jump-project-${project.id}`,
      group: activeWorkspace ? `Projects in ${activeWorkspace.name}` : "Projects",
      label: `${project.key} · ${project.name}`,
      description: formatProjectSummary(project),
      keywords: [project.key, project.name, "project"],
      href: `/projects/${project.id}`,
      dedupeKey: `project:${project.id}`,
      startContent: <Icon icon={FolderKanban} size="sm" color="secondary" aria-hidden="true" />,
      endContent:
        project.activeAgentCount > 0 ? (
          <StatusPill
            status="active_agent"
            label={`${project.activeAgentCount} working`}
            size="sm"
            hasIcon={false}
          />
        ) : undefined,
    });
  }

  for (const workspace of workspaces) {
    items.push({
      id: `jump-workspace-${workspace.id}`,
      group: "Workspaces",
      label: workspace.name,
      description: `${workspace.kind === "personal" ? "Personal" : "Shared"} · ${formatWorkspaceCounts(workspace)}`,
      keywords: [workspace.name, workspace.kind, "workspace"],
      href: `/workspaces/${workspace.id}`,
      workspaceIdToPersist: workspace.id,
      startContent: (
        <Icon
          icon={workspace.kind === "personal" ? User : Building2}
          size="sm"
          color="secondary"
          aria-hidden="true"
        />
      ),
      endContent:
        workspace.id === activeWorkspace?.id ? (
          <StatusPill status="active_agent" label="Active" size="sm" hasIcon={false} />
        ) : undefined,
    });
  }

  return items;
}

export function buildSearchResultItems(
  data: WorkspaceSearchResponse,
  workspaceId: string,
): SearchPaletteItem[] {
  const items: SearchPaletteItem[] = [];

  for (const project of data.projects) {
    items.push({
      id: `res-project-${project.id}`,
      group: "Projects",
      label: `${project.key} · ${project.name}`,
      ...(project.description ? { description: project.description } : {}),
      href: `/projects/${project.id}`,
      dedupeKey: `project:${project.id}`,
      startContent: <Icon icon={FolderKanban} size="sm" color="secondary" aria-hidden="true" />,
    });
  }

  for (const issue of data.issues) {
    items.push({
      id: `res-issue-${issue.id}`,
      group: "Issues",
      label: `${issue.identifier} · ${issue.title}`,
      description: issue.projectName,
      href: `/issues/${issue.id}`,
      dedupeKey: `issue:${issue.id}`,
      endContent: (
        <Stack direction="horizontal" align="center" gap={1.5}>
          {issue.priority !== "none" && <PriorityBadge priority={issue.priority} size="sm" />}
          <StatusPill status={issue.status} size="sm" hasIcon={false} />
        </Stack>
      ),
    });
  }

  for (const entry of data.knowledge) {
    const tagSummary = entry.tags.length > 0 ? ` · ${entry.tags.slice(0, 3).join(", ")}` : "";
    items.push({
      id: `res-knowledge-${entry.id}`,
      group: "Knowledge",
      label: entry.title,
      description: `${entry.projectName}${tagSummary}`,
      href: `/knowledge/${entry.id}`,
      dedupeKey: `knowledge:${entry.id}`,
      startContent: <Icon icon={BookOpen} size="sm" color="secondary" aria-hidden="true" />,
    });
  }

  for (const agent of data.agents) {
    items.push({
      id: `res-agent-${agent.id}`,
      group: "Agents",
      label: agent.name,
      description: "Workspace agent",
      href: `/workspaces/${workspaceId}?tab=agents`,
      dedupeKey: `agent:${agent.id}`,
      startContent: <AgentLogo name={agent.name} size="sm" alt="" />,
    });
  }

  return items;
}

export function groupPaletteItems(
  items: readonly SearchPaletteItem[],
): Array<{ group: string; items: Array<{ item: SearchPaletteItem; flatIndex: number }> }> {
  const groups: Array<{
    group: string;
    items: Array<{ item: SearchPaletteItem; flatIndex: number }>;
  }> = [];
  const byName = new Map<string, Array<{ item: SearchPaletteItem; flatIndex: number }>>();
  items.forEach((item, flatIndex) => {
    let bucket = byName.get(item.group);
    if (bucket === undefined) {
      bucket = [];
      byName.set(item.group, bucket);
      groups.push({ group: item.group, items: bucket });
    }
    bucket.push({ item, flatIndex });
  });
  return groups;
}

export interface SearchPaletteTriggerProps {
  onClick: () => void;
}

export function SearchPaletteTrigger({ onClick }: SearchPaletteTriggerProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      width="100%"
      label="Search…"
      aria-label="Search or jump to"
      icon={<Icon icon={Search} size="xsm" color="secondary" aria-hidden="true" />}
      endContent={<Kbd keys="mod+k" />}
      data-sidebar-search=""
      onClick={onClick}
    />
  );
}

export interface SearchPaletteProps {
  workspaces: readonly Workspace[];
  activeWorkspace: Workspace | null;
  projects: readonly Project[];
  counts: SearchPaletteCounts;
  onNavigate?: () => void;
  /** Optional controlled open state when the trigger lives inside a mobile drawer. */
  isOpen?: boolean;
  onOpenChange?: (isOpen: boolean) => void;
  hideTrigger?: boolean;
}

export function SearchPalette({
  workspaces,
  activeWorkspace,
  projects,
  counts,
  onNavigate,
  isOpen: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  hideTrigger = false,
}: SearchPaletteProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const isCoarsePointer = useMediaQuery("(pointer: coarse)");
  const isNarrowViewport = useMediaQuery("(max-width: 24rem)");

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined && controlledOnOpenChange !== undefined;
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;
  const setIsOpen = isControlled ? controlledOnOpenChange : setUncontrolledOpen;
  const [view, setView] = useState<PaletteView>({ kind: "root" });
  const [inputValue, setInputValue] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [sendBackTarget, setSendBackTarget] = useState<Pick<
    Issue,
    "id" | "projectId" | "identifier" | "status"
  > | null>(null);

  const debounceTimerRef = useRef<number | undefined>(undefined);
  const itemRefs = useRef<Map<string, HTMLElement>>(new Map());

  const routeParams = useMatches({
    select: (matches) =>
      extractRouteWorkspaceParams(matches as ReadonlyArray<{ params?: Record<string, unknown> }>),
  });

  const routeIssueQuery = useQuery({
    ...issueQuery(routeParams.issueId ?? ""),
    enabled: routeParams.issueId !== undefined,
  });
  const activeIssue = routeParams.issueId !== undefined ? (routeIssueQuery.data ?? null) : null;

  const inferredProjectId = routeParams.projectId ?? activeIssue?.projectId;
  const routeProjectQuery = useQuery({
    ...projectQuery(inferredProjectId ?? ""),
    enabled: inferredProjectId !== undefined,
  });
  const activeProject: Project | null =
    inferredProjectId === undefined
      ? null
      : (routeProjectQuery.data ??
        projects.find((project) => project.id === inferredProjectId) ??
        null);

  const projectIssuesLookup = useQuery({
    ...issuesQuery(activeIssue?.projectId ?? ""),
    enabled: isOpen && activeIssue !== null && canContributeToProject(activeProject),
  });
  const decision = useReviewDecision();
  const reviewIssue = sendBackTarget ?? activeIssue;
  const sendBackReviewContext = useQuery({
    ...issueReviewContextQuery(reviewIssue?.id ?? ""),
    enabled: (sendBackTarget !== null || isOpen) && reviewIssue?.status === "review",
  });
  const sendBackReviewVisit =
    sendBackReviewContext.data === undefined
      ? null
      : latestReviewVisit(sendBackReviewContext.data.visits);
  const sendBackExpectedReview =
    reviewIssue?.status === "review" && sendBackReviewContext.isSuccess
      ? expectedReviewFor(sendBackReviewVisit?.id ?? null, sendBackReviewContext.data.interruption)
      : undefined;

  const quickCreateProject = pickQuickCreateProject(projects, activeProject);

  function clearDebounceTimer() {
    if (debounceTimerRef.current !== undefined) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;
    }
  }

  function resetPaletteState() {
    clearDebounceTimer();
    setView({ kind: "root" });
    setInputValue("");
    setDebouncedQuery("");
    setActiveIndex(0);
    setActionError(undefined);
  }

  function handleOpenChange(open: boolean) {
    if (!open) {
      resetPaletteState();
    }
    setIsOpen(open);
  }

  function enterSubView(nextView: PaletteView) {
    clearDebounceTimer();
    setView(nextView);
    setInputValue("");
    setDebouncedQuery("");
    setActiveIndex(0);
    setActionError(undefined);
  }

  function goBackToRoot() {
    enterSubView({ kind: "root" });
  }

  function handleInputChange(nextValue: string) {
    setInputValue(nextValue);
    setActiveIndex(0);
    clearDebounceTimer();
    if (view.kind !== "root") {
      return;
    }
    const trimmed = nextValue.trim();
    if (trimmed.length === 0) {
      setDebouncedQuery("");
      return;
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = undefined;
      setDebouncedQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
  }

  function applyIssuePatch(
    issue: IssueDetail,
    patch: { status?: IssueStatus; priority?: IssuePriority },
    successMessage: string,
  ) {
    if (issue.status !== "review" || patch.status === undefined) {
      void saveIssuePatch(issue, patch, successMessage);
      return;
    }
    if (!sendBackExpectedReview || reviewIssue?.id !== issue.id) {
      setActionError("Checking for active reviews. Please try again.");
      void sendBackReviewContext.refetch();
      return;
    }
    decision.request({
      title: `Move ${issue.identifier} to ${issueStatusLabels[patch.status]}?`,
      action: "Move and cancel review",
      affected: sendBackExpectedReview.attemptId ? [issue.identifier + " · " + issue.title] : [],
      proceed: () =>
        saveIssuePatch(issue, { ...patch, expectedReview: sendBackExpectedReview }, successMessage),
    });
  }

  async function saveIssuePatch(
    issue: IssueDetail,
    patch: {
      status?: IssueStatus;
      priority?: IssuePriority;
      expectedReview?: ReturnType<typeof expectedReviewFor>;
    },
    successMessage: string,
  ) {
    if (actionBusy) return;
    setActionBusy(true);
    setActionError(undefined);
    try {
      const updated = await updateIssue(issue.id, patch);
      queryClient.setQueryData<IssueDetail>(issueQuery(issue.id).queryKey, (old) =>
        old === undefined ? old : { ...old, ...updated },
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issuesQuery(issue.projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(issue.projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueActivityQuery(issue.id).queryKey }),
        invalidateProjectReadyWork(queryClient, issue.projectId),
        invalidateReviewQueueForProject(
          queryClient,
          issue.projectId,
          activeProject?.workspaceId ?? activeWorkspace?.id,
        ),
      ]);
      handleOpenChange(false);
      toast({ body: successMessage });
    } catch (cause) {
      if (patch.expectedReview)
        await Promise.all([
          invalidateIssueReviewQueries(queryClient, issue.id),
          queryClient.invalidateQueries({ queryKey: issueQuery(issue.id).queryKey }),
        ]);
      const msg = cause instanceof Error ? cause.message : "Could not update the issue.";
      setActionError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setActionBusy(false);
    }
  }

  function requestIssueStatusChange(issue: IssueDetail, nextStatus: IssueStatus) {
    if (nextStatus === issue.status) return;
    if (isIssueClosedStatus(nextStatus)) {
      if (!projectIssuesLookup.data) {
        setActionError("Could not check for open subtasks yet. Please try again.");
        return;
      }
      const subtasks = subtasksOf(projectIssuesLookup.data, issue.id);
      const openSubtaskCount = subtasks.length - completedSubtaskCount(subtasks);
      if (openSubtaskCount > 0) {
        enterSubView({
          kind: "confirm-close",
          targetStatus: nextStatus,
          openSubtaskCount,
        });
        return;
      }
    }
    applyIssuePatch(
      issue,
      { status: nextStatus },
      `Moved ${issue.identifier} to ${issueStatusLabels[nextStatus]}.`,
    );
  }

  function copyIssueLink(issue: IssueDetail) {
    const url = `${window.location.origin}/issues/${issue.id}`;
    handleOpenChange(false);
    void navigator.clipboard
      .writeText(url)
      .then(() => {
        toast({ body: `Copied link to ${issue.identifier}.` });
      })
      .catch(() => {
        toast({ body: "Could not copy link to clipboard.", type: "error" });
      });
  }

  useAppShortcuts([
    {
      keys: "mod+k",
      allowInInputs: true,
      onPress: (event) => {
        event.preventDefault();
        handleOpenChange(!isOpen);
      },
    },
    {
      keys: "c",
      allowInInputs: false,
      allowInOverlays: false,
      isDisabled: quickCreateProject === null,
      onPress: (event) => {
        if (quickCreateProject === null) return;
        event.preventDefault();
        onNavigate?.();
        void navigate({
          to: "/projects/$projectId/issues/new",
          params: { projectId: quickCreateProject.id },
        });
      },
    },
  ]);

  const trimmedInput = inputValue.trim();
  const isSearchMode = view.kind === "root" && trimmedInput.length > 0;
  const searchQuery = useQuery({
    ...workspaceSearchQuery(activeWorkspace?.id ?? "", debouncedQuery),
    enabled:
      isOpen && view.kind === "root" && activeWorkspace !== null && debouncedQuery.length > 0,
  });

  const isDebouncing = isSearchMode && trimmedInput !== debouncedQuery;
  const isSearching =
    isSearchMode &&
    activeWorkspace !== null &&
    (isDebouncing || searchQuery.isPending || searchQuery.isFetching);

  let items: SearchPaletteItem[] = [];
  if (isOpen) {
    if (view.kind === "status" && activeIssue !== null) {
      items = filterPaletteItems(
        buildStatusSubmenuItems({
          issue: activeIssue,
          isBusy: actionBusy,
        }),
        trimmedInput,
      );
    } else if (view.kind === "priority" && activeIssue !== null) {
      items = filterPaletteItems(
        buildPrioritySubmenuItems({
          issue: activeIssue,
          isBusy: actionBusy,
        }),
        trimmedInput,
      );
    } else if (view.kind === "confirm-close" && activeIssue !== null) {
      items = filterPaletteItems(
        buildConfirmCloseSubmenuItems({
          issue: activeIssue,
          targetStatus: view.targetStatus,
          openSubtaskCount: view.openSubtaskCount,
          isBusy: actionBusy,
        }),
        trimmedInput,
      );
    } else {
      const baseItems = buildEmptySearchItems({
        workspaces,
        activeWorkspace,
        projects,
        counts,
        activeIssue,
        activeProject,
        isCoarsePointer,
        isActionBusy: actionBusy,
      });
      if (!isSearchMode) {
        items = baseItems;
      } else {
        const localMatches = filterPaletteItems(baseItems, trimmedInput);
        const serverItems =
          activeWorkspace !== null && searchQuery.data !== undefined && !isDebouncing
            ? buildSearchResultItems(searchQuery.data, activeWorkspace.id)
            : [];
        items = mergePaletteItems(localMatches, serverItems);
      }
    }
  }

  const safeActiveIndex =
    items.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), items.length - 1);
  const grouped = groupPaletteItems(items);

  function runCommand(item: SearchPaletteItem) {
    const command = item.command;
    if (command === undefined) return;
    if (command.kind === "back") {
      goBackToRoot();
      return;
    }
    if (activeIssue === null) return;
    switch (command.kind) {
      case "issue-open-status":
        enterSubView({ kind: "status" });
        return;
      case "issue-open-priority":
        enterSubView({ kind: "priority" });
        return;
      case "issue-send-back":
        handleOpenChange(false);
        setSendBackTarget({
          id: activeIssue.id,
          projectId: activeIssue.projectId,
          identifier: activeIssue.identifier,
          status: activeIssue.status,
        });
        return;
      case "issue-copy-link":
        copyIssueLink(activeIssue);
        return;
      case "issue-status":
        requestIssueStatusChange(activeIssue, command.status);
        return;
      case "issue-confirm-close":
        applyIssuePatch(
          activeIssue,
          { status: command.status },
          `Moved ${activeIssue.identifier} to ${issueStatusLabels[command.status]}.`,
        );
        return;
      case "issue-priority":
        applyIssuePatch(
          activeIssue,
          { priority: command.priority },
          `Priority set to ${PRIORITY_LABELS[command.priority]}.`,
        );
        return;
    }
  }

  function activateItem(item: SearchPaletteItem) {
    if (item.isDisabled) return;
    if (item.command !== undefined) {
      runCommand(item);
      return;
    }
    if (item.href === undefined) return;
    if (item.workspaceIdToPersist !== undefined) {
      writeLastWorkspaceId(item.workspaceIdToPersist);
    }
    handleOpenChange(false);
    onNavigate?.();
    void navigate({ href: item.href });
  }

  function moveActive(delta: number) {
    if (items.length === 0) return;
    const next = (safeActiveIndex + delta + items.length) % items.length;
    setActiveIndex(next);
    const target = items[next];
    if (target !== undefined) {
      itemRefs.current.get(target.id)?.scrollIntoView({ block: "nearest" });
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && view.kind !== "root") {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation();
      goBackToRoot();
      return;
    }
    if (event.key === "Backspace" && inputValue === "" && view.kind !== "root") {
      event.preventDefault();
      goBackToRoot();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === "Enter" && safeActiveIndex >= 0) {
      const target = items[safeActiveIndex];
      if (target !== undefined && !target.isDisabled) {
        event.preventDefault();
        activateItem(target);
      }
    }
  }

  const contextLabel =
    activeIssue !== null
      ? activeIssue.identifier
      : activeProject !== null
        ? activeProject.key
        : null;
  const dialogTitle = view.kind === "root" ? "Command palette" : "Quick action";
  const dialogSubtitle = isOpen
    ? formatPaletteSubtitle({ view, activeIssue, activeProject, activeWorkspace })
    : undefined;
  const searchPlaceholder = formatPalettePlaceholder({ view, activeIssue, activeProject });

  return (
    <>
      {!hideTrigger && <SearchPaletteTrigger onClick={() => handleOpenChange(true)} />}

      <OverlayDialog
        isOpen={isOpen && !decision.dialog}
        onOpenChange={handleOpenChange}
        purpose="info"
        title={dialogTitle}
        {...(dialogSubtitle !== undefined ? { subtitle: dialogSubtitle } : {})}
        width="38rem"
        maxHeight="75dvh"
        contentLabel="Workspace command palette"
        headerEndContent={
          !isCoarsePointer ? (
            <Stack direction="horizontal" align="center" gap={1.5}>
              {contextLabel !== null && view.kind === "root" && (
                <Token label={contextLabel} color="gray" size="sm" />
              )}
              <Kbd keys="escape" />
            </Stack>
          ) : contextLabel !== null && view.kind === "root" && !isNarrowViewport ? (
            <Token label={contextLabel} color="gray" size="sm" />
          ) : undefined
        }
        footer={
          isCoarsePointer ? (
            <Stack direction="horizontal" align="center" justify="between" gap={2} width="100%">
              {view.kind !== "root" ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  label="Back"
                  icon={<Icon icon={ArrowLeft} />}
                  onClick={goBackToRoot}
                />
              ) : quickCreateProject !== null ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  label="New issue"
                  icon={<Icon icon={Plus} />}
                  onClick={() => {
                    handleOpenChange(false);
                    onNavigate?.();
                    void navigate({
                      to: "/projects/$projectId/issues/new",
                      params: { projectId: quickCreateProject.id },
                    });
                  }}
                />
              ) : (
                <Text as="span" type="supporting" color="secondary">
                  Tap an item to run or open
                </Text>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                label="Close"
                onClick={() => handleOpenChange(false)}
              />
            </Stack>
          ) : (
            <Stack
              direction="horizontal"
              align="center"
              justify="between"
              gap={3}
              width="100%"
              wrap="wrap"
            >
              <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
                <Stack direction="horizontal" align="center" gap={1}>
                  <Kbd keys="up" />
                  <Kbd keys="down" />
                  <Text as="span" type="supporting" color="secondary">
                    Navigate
                  </Text>
                </Stack>
                <Stack direction="horizontal" align="center" gap={1}>
                  <Kbd keys="enter" />
                  <Text as="span" type="supporting" color="secondary">
                    {view.kind === "root" ? "Open or run" : "Apply"}
                  </Text>
                </Stack>
                {view.kind === "root" && quickCreateProject !== null && (
                  <Stack direction="horizontal" align="center" gap={1}>
                    <Kbd keys="c" />
                    <Text as="span" type="supporting" color="secondary">
                      New issue
                    </Text>
                  </Stack>
                )}
              </Stack>
              <Stack direction="horizontal" align="center" gap={1}>
                <Kbd keys="escape" />
                <Text as="span" type="supporting" color="secondary">
                  {view.kind === "root" ? "Close" : "Back"}
                </Text>
              </Stack>
            </Stack>
          )
        }
      >
        <Stack gap={3} data-search-palette="">
          <Stack direction="horizontal" align="center" gap={2} width="100%">
            {!isCoarsePointer && view.kind !== "root" && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                label="Back"
                icon={<Icon icon={ArrowLeft} />}
                data-search-back=""
                onClick={goBackToRoot}
              />
            )}
            <StackItem size="fill">
              <TextInput
                label="Search commands, issues, projects, knowledge, or agents"
                isLabelHidden
                id="command-palette-search"
                value={inputValue}
                onChange={handleInputChange}
                onKeyDown={handleKeyDown}
                startIcon={Search}
                hasClear
                hasAutoFocus
                inputMode="search"
                enterKeyHint="go"
                autoComplete="off"
                placeholder={searchPlaceholder}
                width="100%"
              />
            </StackItem>
          </Stack>

          <Divider />

          {actionError !== undefined && (
            <FeedbackBanner
              status="error"
              role="alert"
              title="Could not run action"
              description={actionError}
            />
          )}

          {isSearchMode && activeWorkspace === null && items.length === 0 ? (
            <EmptyState
              isCompact
              heading="Select a workspace to search"
              description="Open or create a workspace to search its projects, issues, knowledge, and agents."
            />
          ) : isSearching && items.length === 0 ? (
            <LoadingRows rows={4} label="Searching workspace" hasLeading hasTrailing />
          ) : isSearchMode && searchQuery.isError && items.length === 0 ? (
            <FeedbackBanner
              status="error"
              role="alert"
              title="Could not search workspace"
              description={
                searchQuery.error instanceof Error
                  ? searchQuery.error.message
                  : "Check your connection and try again."
              }
              endContent={
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  label="Retry"
                  onClick={() => void searchQuery.refetch()}
                />
              }
            />
          ) : items.length === 0 ? (
            <EmptyState
              isCompact
              heading={
                view.kind !== "root"
                  ? `No matching options for "${trimmedInput}"`
                  : isSearchMode
                    ? `No results for "${debouncedQuery}"`
                    : "Nothing to jump to"
              }
              description={
                isSearchMode
                  ? "Try a different command, issue key, title, knowledge term, or agent name."
                  : "Create a workspace or project to populate quick navigation."
              }
            />
          ) : (
            <Stack gap={3} data-search-results="">
              {grouped.map(({ group, items: groupItems }) => (
                <Stack key={group} role="region" aria-label={group} gap={1}>
                  <Stack paddingInline={2}>
                    <Text as="span" type="supporting" weight="semibold" color="secondary">
                      {group}
                    </Text>
                  </Stack>
                  <Stack gap={0.5}>
                    {groupItems.map(({ item, flatIndex }) => {
                      const isActive = flatIndex === safeActiveIndex;
                      return (
                        <StackItem key={item.id}>
                          <Item
                            ref={(el) => {
                              if (el !== null) {
                                itemRefs.current.set(item.id, el);
                              } else {
                                itemRefs.current.delete(item.id);
                              }
                            }}
                            density={isCoarsePointer ? "balanced" : "compact"}
                            labelLines={1}
                            descriptionLines={1}
                            isHighlighted={isActive}
                            isDisabled={item.isDisabled === true}
                            data-search-result-id={item.id}
                            data-search-active={isActive ? "true" : "false"}
                            startContent={item.startContent}
                            label={item.label}
                            description={item.description}
                            endContent={item.endContent}
                            onClick={() => activateItem(item)}
                          />
                        </StackItem>
                      );
                    })}
                  </Stack>
                </Stack>
              ))}
              {isSearching && (
                <LoadingRows rows={2} label="Searching workspace" hasLeading hasTrailing />
              )}
              {isSearchMode && searchQuery.isError && (
                <FeedbackBanner
                  status="error"
                  role="alert"
                  title="Could not search workspace"
                  description={
                    searchQuery.error instanceof Error
                      ? searchQuery.error.message
                      : "Check your connection and try again."
                  }
                  endContent={
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      label="Retry"
                      onClick={() => void searchQuery.refetch()}
                    />
                  }
                />
              )}
            </Stack>
          )}
        </Stack>
      </OverlayDialog>

      {decision.dialog}
      {sendBackTarget !== null && (
        <SendBackDialog
          key={sendBackTarget.id}
          isOpen
          onOpenChange={(open) => {
            if (!open) setSendBackTarget(null);
          }}
          issue={sendBackTarget}
          workspaceId={activeProject?.workspaceId ?? activeWorkspace?.id}
          expectedReview={sendBackExpectedReview}
          interruption={sendBackReviewContext.data?.interruption}
        />
      )}
    </>
  );
}
