import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { Icon } from "@astryxdesign/core/Icon";
import { Item } from "@astryxdesign/core/Item";
import { Kbd } from "@astryxdesign/core/Kbd";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { Project, Workspace, WorkspaceSearchResponse } from "@orrery/contract";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  Bell,
  BookOpen,
  Building2,
  CircleCheck,
  FolderKanban,
  Inbox,
  LayoutGrid,
  ListChecks,
  Plus,
  Search,
  User,
} from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";
import { useRef, useState } from "react";
import { AgentLogo } from "../agents/index.ts";
import { EmptyState } from "../../lib/EmptyState.tsx";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { LoadingRows } from "../../lib/LoadingRows.tsx";
import { OverlayDialog } from "../../lib/Overlay.tsx";
import { PriorityBadge } from "../../lib/PriorityBadge.tsx";
import { useAppShortcuts } from "../../lib/shortcuts.ts";
import { StatusPill } from "../../lib/StatusPill.tsx";
import { workspaceSearchQuery } from "./queries.ts";
import { formatProjectSummary, formatWorkspaceCounts } from "./workspace-format.ts";
import { writeLastWorkspaceId } from "./workspace-resolution.ts";

export const SEARCH_DEBOUNCE_MS = 180;

export interface SearchPaletteItem {
  id: string;
  group: string;
  label: ReactNode;
  description?: string;
  href: string;
  startContent?: ReactNode;
  endContent?: ReactNode;
  workspaceIdToPersist?: string;
}

export interface SearchPaletteCounts {
  inboxCount?: number;
  reviewCount?: number;
  unreadNotifications?: number;
}

export function buildEmptySearchItems({
  workspaces,
  activeWorkspace,
  projects,
  counts,
}: {
  workspaces: readonly Workspace[];
  activeWorkspace: Workspace | null;
  projects: readonly Project[];
  counts: SearchPaletteCounts;
}): SearchPaletteItem[] {
  const items: SearchPaletteItem[] = [];
  const firstProject = projects[0];
  if (firstProject !== undefined) {
    items.push({
      id: `quick-new-issue-${firstProject.id}`,
      group: "Quick actions",
      label: `Create new issue in ${firstProject.name}`,
      description: "Jump straight to issue composer",
      href: `/projects/${firstProject.id}/issues/new`,
      startContent: <Icon icon={Plus} size="sm" color="secondary" aria-hidden="true" />,
    });
  }
  items.push(
    {
      id: "quick-my-work",
      group: "Quick actions",
      label: "My work",
      description: "Active sessions, questions, and assigned issues",
      href: "/my-work",
      startContent: <Icon icon={CircleCheck} size="sm" color="secondary" aria-hidden="true" />,
    },
    {
      id: "quick-inbox",
      group: "Quick actions",
      label: "Inbox",
      description: "Agent questions awaiting an answer",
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
      href: "/",
      startContent: <Icon icon={LayoutGrid} size="sm" color="secondary" aria-hidden="true" />,
    },
  );

  for (const project of projects) {
    items.push({
      id: `jump-project-${project.id}`,
      group: activeWorkspace ? `Projects in ${activeWorkspace.name}` : "Projects",
      label: `${project.key} · ${project.name}`,
      description: formatProjectSummary(project),
      href: `/projects/${project.id}`,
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

export interface SearchPaletteProps {
  workspaces: readonly Workspace[];
  activeWorkspace: Workspace | null;
  projects: readonly Project[];
  counts: SearchPaletteCounts;
  onNavigate?: () => void;
}

export function SearchPalette({
  workspaces,
  activeWorkspace,
  projects,
  counts,
  onNavigate,
}: SearchPaletteProps) {
  const navigate = useNavigate();
  const [isOpen, setIsOpen] = useState(false);
  const [inputValue, setInputValue] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const debounceTimerRef = useRef<number | undefined>(undefined);
  const itemRefs = useRef<Map<string, HTMLElement>>(new Map());

  function clearDebounceTimer() {
    if (debounceTimerRef.current !== undefined) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;
    }
  }

  function resetPaletteState() {
    clearDebounceTimer();
    setInputValue("");
    setDebouncedQuery("");
    setActiveIndex(0);
  }

  function handleOpenChange(open: boolean) {
    if (!open) {
      resetPaletteState();
    }
    setIsOpen(open);
  }

  function handleInputChange(nextValue: string) {
    setInputValue(nextValue);
    setActiveIndex(0);
    clearDebounceTimer();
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

  useAppShortcuts([
    {
      keys: "mod+k",
      allowInInputs: true,
      onPress: (event) => {
        event.preventDefault();
        if (isOpen) {
          handleOpenChange(false);
        } else {
          handleOpenChange(true);
        }
      },
    },
  ]);

  const trimmedInput = inputValue.trim();
  const isSearchMode = trimmedInput.length > 0;
  const searchQuery = useQuery({
    ...workspaceSearchQuery(activeWorkspace?.id ?? "", debouncedQuery),
    enabled: isOpen && activeWorkspace !== null && debouncedQuery.length > 0,
  });

  const isDebouncing = isSearchMode && trimmedInput !== debouncedQuery;
  const isSearching =
    isSearchMode &&
    activeWorkspace !== null &&
    (isDebouncing || searchQuery.isPending || searchQuery.isFetching);

  const items: SearchPaletteItem[] = !isOpen
    ? []
    : !isSearchMode
      ? buildEmptySearchItems({ workspaces, activeWorkspace, projects, counts })
      : activeWorkspace !== null && searchQuery.data !== undefined && !isDebouncing
        ? buildSearchResultItems(searchQuery.data, activeWorkspace.id)
        : [];

  const safeActiveIndex =
    items.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), items.length - 1);
  const grouped = groupPaletteItems(items);

  function activateItem(item: SearchPaletteItem) {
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
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === "Enter" && safeActiveIndex >= 0) {
      const target = items[safeActiveIndex];
      if (target !== undefined) {
        event.preventDefault();
        activateItem(target);
      }
    }
  }

  return (
    <>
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
        onClick={() => handleOpenChange(true)}
      />

      <OverlayDialog
        isOpen={isOpen}
        onOpenChange={handleOpenChange}
        purpose="info"
        title="Search"
        {...(isOpen
          ? {
              subtitle:
                activeWorkspace !== null
                  ? `Searching in ${activeWorkspace.name}`
                  : "Jump to pages or workspaces",
            }
          : {})}
        width="38rem"
        maxHeight="75dvh"
        contentLabel="Workspace search results"
        headerEndContent={<Kbd keys="escape" />}
        footer={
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
                  Open
                </Text>
              </Stack>
            </Stack>
            <Stack direction="horizontal" align="center" gap={1}>
              <Kbd keys="escape" />
              <Text as="span" type="supporting" color="secondary">
                Close
              </Text>
            </Stack>
          </Stack>
        }
      >
        <Stack gap={3} data-search-palette="">
          <TextInput
            label="Search issues, projects, knowledge, or agents"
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
            placeholder="Search issues, projects, knowledge, or agents…"
            width="100%"
          />

          <Divider />

          {isSearchMode && activeWorkspace === null ? (
            <EmptyState
              isCompact
              heading="Select a workspace to search"
              description="Open or create a workspace to search its projects, issues, knowledge, and agents."
            />
          ) : isSearching ? (
            <LoadingRows rows={4} label="Searching workspace" hasLeading hasTrailing />
          ) : isSearchMode && searchQuery.isError ? (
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
              heading={isSearchMode ? `No results for "${debouncedQuery}"` : "Nothing to jump to"}
              description={
                isSearchMode
                  ? "Try a different issue key, title, knowledge term, or agent name."
                  : "Create a workspace or project to get started."
              }
            />
          ) : (
            <Stack gap={3} data-search-results="">
              {grouped.map(({ group, items: groupItems }) => (
                <Stack key={group} role="region" aria-label={group} gap={1}>
                  <Stack paddingInline={2}>
                    <Text as="span" type="supporting" weight="semibold" color="secondary">
                      {group.toUpperCase()}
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
                            density="compact"
                            labelLines={1}
                            descriptionLines={1}
                            isHighlighted={isActive}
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
            </Stack>
          )}
        </Stack>
      </OverlayDialog>
    </>
  );
}
