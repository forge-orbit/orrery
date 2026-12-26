import type { IssueDetail, Project, Workspace, WorkspaceSearchResponse } from "@orrery/contract";
import { describe, expect, it } from "vitest";
import {
  buildConfirmCloseSubmenuItems,
  buildEmptySearchItems,
  buildIssueContextItems,
  buildPrioritySubmenuItems,
  buildProjectContextItems,
  buildSearchResultItems,
  buildStatusSubmenuItems,
  canContributeToProject,
  canManageProject,
  canSeeProjectSettings,
  extractRouteWorkspaceParams,
  filterPaletteItems,
  formatPalettePlaceholder,
  formatPaletteSubtitle,
  formatProjectSummary,
  formatWorkspaceCounts,
  getAvailablePriorityTargets,
  getAvailableStatusTargets,
  getIssueToggleTargetStatus,
  groupPaletteItems,
  isIssueClosedStatus,
  LAST_WORKSPACE_STORAGE_KEY,
  mergePaletteItems,
  pickQuickCreateProject,
  readLastWorkspaceId,
  resolveActiveWorkspace,
  workspaceSearchQuery,
  writeLastWorkspaceId,
} from "./index.ts";

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-personal",
    kind: "personal",
    name: "Personal",
    isOwner: true,
    canCreateProjects: true,
    canInviteMembers: false,
    canRemoveMembers: false,
    canManageMemberPermissions: false,
    defaultHarness: null,
    defaultEffort: null,
    questionDeadlineMinutes: 60,
    projectCount: 1,
    memberCount: 1,
    activeAgentCount: 0,
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-1",
    workspaceId: "ws-shared",
    name: "Orrery",
    description: "Core project",
    key: "OJ",
    createdAt: "2026-12-01T00:00:00.000Z",
    createdBy: {
      humanId: "u-1",
      email: "a@example.com",
      displayName: "Admin",
      avatarUrl: null,
    },
    workspaceKind: "shared",
    accessLevel: "manage",
    fallbackPolicy: "require_human",
    agentIntakeStatus: "backlog",
    openCount: 12,
    inReviewCount: 3,
    activeAgentCount: 2,
    ...overrides,
  };
}

describe("formatWorkspaceCounts", () => {
  it("formats singular and plural #318 counts", () => {
    expect(formatWorkspaceCounts({ projectCount: 1, memberCount: 1, activeAgentCount: 1 })).toBe(
      "1 project · 1 member · 1 active agent",
    );
    expect(formatWorkspaceCounts({ projectCount: 4, memberCount: 6, activeAgentCount: 0 })).toBe(
      "4 projects · 6 members · 0 active agents",
    );
  });

  it("formats project summary counts", () => {
    expect(formatProjectSummary({ openCount: 29, inReviewCount: 14 })).toBe(
      "29 open · 14 in review",
    );
  });
});

describe("workspace resolution", () => {
  const personal = makeWorkspace({ id: "ws-personal", kind: "personal", name: "Personal" });
  const shared = makeWorkspace({
    id: "ws-shared",
    kind: "shared",
    name: "Forge Orbit",
    projectCount: 4,
    memberCount: 6,
    activeAgentCount: 2,
  });
  const workspaces = [shared, personal];

  it("prefers route workspace over last-selected and default", () => {
    expect(
      resolveActiveWorkspace({
        workspaces,
        routeWorkspaceId: shared.id,
        lastWorkspaceId: personal.id,
      })?.id,
    ).toBe(shared.id);
  });

  it("falls back to last-selected workspace when route has none", () => {
    expect(
      resolveActiveWorkspace({
        workspaces,
        routeWorkspaceId: undefined,
        lastWorkspaceId: shared.id,
      })?.id,
    ).toBe(shared.id);
  });

  it("falls back to personal workspace when stored id is stale or missing", () => {
    expect(
      resolveActiveWorkspace({
        workspaces,
        routeWorkspaceId: undefined,
        lastWorkspaceId: "ws-deleted",
      })?.id,
    ).toBe(personal.id);
    expect(
      resolveActiveWorkspace({
        workspaces,
        routeWorkspaceId: undefined,
        lastWorkspaceId: null,
      })?.id,
    ).toBe(personal.id);
  });

  it("returns null when no workspaces exist", () => {
    expect(
      resolveActiveWorkspace({
        workspaces: [],
        routeWorkspaceId: "ws-x",
        lastWorkspaceId: "ws-y",
      }),
    ).toBeNull();
  });

  it("extracts owning resource ids from route matches", () => {
    expect(
      extractRouteWorkspaceParams([
        { params: {} },
        { params: { workspaceId: "ws-1" } },
        { params: { projectId: "proj-2", issueId: "iss-3", entryId: "kn-4" } },
      ]),
    ).toEqual({
      workspaceId: "ws-1",
      projectId: "proj-2",
      issueId: "iss-3",
      knowledgeEntryId: "kn-4",
    });
  });

  it("persists and reads last workspace id safely", () => {
    expect(readLastWorkspaceId()).toBeNull();
    const store = new Map<string, string>();
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => {
            store.set(key, value);
          },
        },
      },
    });
    try {
      writeLastWorkspaceId("ws-shared");
      expect(store.get(LAST_WORKSPACE_STORAGE_KEY)).toBe("ws-shared");
      expect(readLastWorkspaceId()).toBe("ws-shared");
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
    }
  });
});

describe("SearchPalette helpers", () => {
  const shared = makeWorkspace({
    id: "ws-shared",
    kind: "shared",
    name: "Forge Orbit",
    projectCount: 2,
    memberCount: 3,
    activeAgentCount: 1,
  });
  const project = makeProject();

  it("builds empty-query jump items including quick actions, projects, and workspaces", () => {
    const items = buildEmptySearchItems({
      workspaces: [shared],
      activeWorkspace: shared,
      projects: [project],
      counts: { inboxCount: 2, reviewCount: 5, unreadNotifications: 3 },
    });

    expect(items.some((item) => item.href === `/projects/${project.id}/issues/new`)).toBe(true);
    expect(items.some((item) => item.href === "/my-work")).toBe(true);
    expect(items.some((item) => item.href === "/inbox")).toBe(true);
    expect(items.some((item) => item.href === `/workspaces/${shared.id}/review`)).toBe(true);
    expect(items.some((item) => item.href === "/notifications")).toBe(true);
    expect(items.some((item) => item.href === `/projects/${project.id}`)).toBe(true);
    expect(
      items.some(
        (item) =>
          item.href === `/workspaces/${shared.id}` && item.workspaceIdToPersist === shared.id,
      ),
    ).toBe(true);
  });

  it("maps #315 search response categories to exact routes", () => {
    const data: WorkspaceSearchResponse = {
      projects: [
        {
          id: "p-1",
          workspaceId: "ws-shared",
          name: "Orrery",
          key: "OJ",
          description: "Main platform",
          accessLevel: "manage",
        },
      ],
      issues: [
        {
          id: "i-1",
          projectId: "p-1",
          projectKey: "OJ",
          projectName: "Orrery",
          number: 68,
          identifier: "OJ-68",
          title: "Command Palette",
          status: "in_progress",
          priority: "high",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      knowledge: [
        {
          id: "k-1",
          projectId: "p-1",
          projectKey: "OJ",
          projectName: "Orrery",
          title: "Search Runbook",
          body: "How FTS works",
          tags: ["search", "postgres"],
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      agents: [{ id: "a-1", humanId: "u-1", name: "Claude Code" }],
    };

    const items = buildSearchResultItems(data, "ws-shared");
    expect(items.map((item) => [item.group, item.href])).toEqual([
      ["Projects", "/projects/p-1"],
      ["Issues", "/issues/i-1"],
      ["Knowledge", "/knowledge/k-1"],
      ["Agents", "/workspaces/ws-shared?tab=agents"],
    ]);

    const grouped = groupPaletteItems(items);
    expect(grouped.map((g) => g.group)).toEqual(["Projects", "Issues", "Knowledge", "Agents"]);
    expect(grouped.flatMap((g) => g.items.map((x) => x.flatIndex))).toEqual([0, 1, 2, 3]);
  });

  it("configures workspaceSearchQuery enabled flag and key", () => {
    const empty = workspaceSearchQuery("ws-shared", "   ");
    expect(empty.enabled).toBe(false);

    const active = workspaceSearchQuery("ws-shared", "  orrery  ", 10);
    expect(active.enabled).toBe(true);
    expect(active.queryKey).toEqual(["workspaces", "ws-shared", "search", "orrery", 10]);
  });
});

function makeIssueDetail(overrides: Partial<IssueDetail> = {}): IssueDetail {
  return {
    id: "issue-1",
    projectId: "proj-1",
    number: 68,
    identifier: "OJ-68",
    title: "Command Palette",
    body: "Add contextual actions",
    status: "in_progress",
    priority: "high",
    sortOrder: 1000,
    parentIssueId: null,
    fallbackPolicyOverride: null,
    assignee: null,
    labels: [],
    needsInput: false,
    effectiveFallbackPolicy: "require_human",
    blockedByIds: [],
    closedAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    createdBy: {
      humanId: "u-1",
      email: "a@example.com",
      displayName: "Admin",
      avatarUrl: null,
    },
    updatedBy: {
      humanId: "u-1",
      email: "a@example.com",
      displayName: "Admin",
      avatarUrl: null,
    },
    links: [],
    attachments: [],
    ...overrides,
  };
}

describe("contextual command palette helpers", () => {
  const sharedOwner = makeWorkspace({
    id: "ws-shared",
    kind: "shared",
    name: "Forge Orbit",
    isOwner: true,
  });
  const sharedMember = makeWorkspace({
    id: "ws-shared",
    kind: "shared",
    name: "Forge Orbit",
    isOwner: false,
  });
  const manageProject = makeProject({ id: "proj-manage", key: "MNG", accessLevel: "manage" });
  const contribProject = makeProject({ id: "proj-contrib", key: "CTR", accessLevel: "contribute" });
  const readProject = makeProject({ id: "proj-read", key: "RO", accessLevel: "read" });

  it("evaluates project permissions accurately", () => {
    expect(canContributeToProject(manageProject)).toBe(true);
    expect(canContributeToProject(contribProject)).toBe(true);
    expect(canContributeToProject(readProject)).toBe(false);
    expect(canContributeToProject(null)).toBe(false);

    expect(canManageProject(manageProject)).toBe(true);
    expect(canManageProject(contribProject)).toBe(false);
    expect(canManageProject(readProject)).toBe(false);

    expect(canSeeProjectSettings(manageProject, sharedMember)).toBe(true);
    expect(canSeeProjectSettings(contribProject, sharedOwner)).toBe(true);
    expect(canSeeProjectSettings(contribProject, sharedMember)).toBe(false);
    expect(canSeeProjectSettings(readProject, sharedMember)).toBe(false);
  });

  it("picks the quick-create project respecting write access", () => {
    expect(pickQuickCreateProject([readProject, contribProject], readProject)?.id).toBe(
      contribProject.id,
    );
    expect(pickQuickCreateProject([manageProject, contribProject], contribProject)?.id).toBe(
      contribProject.id,
    );
    expect(pickQuickCreateProject([readProject], readProject)).toBeNull();
    expect(pickQuickCreateProject([], null)).toBeNull();
  });

  it("omits quick-create action when user only has read-only projects", () => {
    const items = buildEmptySearchItems({
      workspaces: [sharedMember],
      activeWorkspace: sharedMember,
      projects: [readProject],
      counts: {},
    });
    expect(items.some((item) => item.id.startsWith("quick-new-issue-"))).toBe(false);
  });

  it("builds project context items according to project and workspace permissions", () => {
    const readItems = buildProjectContextItems({
      project: readProject,
      activeWorkspace: sharedMember,
    });
    expect(readItems.some((item) => item.href === `/projects/${readProject.id}/issues/new`)).toBe(
      false,
    );
    expect(
      readItems.some((item) => item.href === `/projects/${readProject.id}/knowledge/new`),
    ).toBe(false);
    expect(readItems.some((item) => item.href === `/projects/${readProject.id}?tab=settings`)).toBe(
      false,
    );
    expect(readItems.some((item) => item.href === `/trash/${readProject.id}`)).toBe(false);
    expect(readItems.some((item) => item.href === `/board/${readProject.id}`)).toBe(true);
    expect(readItems.some((item) => item.href === `/history/project/${readProject.id}`)).toBe(true);

    const ownerContribItems = buildProjectContextItems({
      project: contribProject,
      activeWorkspace: sharedOwner,
    });
    expect(
      ownerContribItems.some((item) => item.href === `/projects/${contribProject.id}/issues/new`),
    ).toBe(true);
    expect(
      ownerContribItems.some((item) => item.href === `/projects/${contribProject.id}?tab=settings`),
    ).toBe(true);
    expect(ownerContribItems.some((item) => item.href === `/trash/${contribProject.id}`)).toBe(
      false,
    );

    const managerItems = buildProjectContextItems({
      project: manageProject,
      activeWorkspace: sharedMember,
    });
    expect(managerItems.some((item) => item.href === `/trash/${manageProject.id}`)).toBe(true);
  });

  it("builds issue context actions according to status and write access", () => {
    const readItems = buildIssueContextItems({
      issue: makeIssueDetail({ status: "review" }),
      project: readProject,
    });
    expect(readItems.map((item) => [item.id, item.command])).toEqual([
      ["ctx-issue-copy-issue-1", { kind: "issue-copy-link" }],
    ]);

    const inProgressItems = buildIssueContextItems({
      issue: makeIssueDetail({ status: "in_progress" }),
      project: contribProject,
    });
    expect(inProgressItems.some((item) => item.label === "Close issue")).toBe(true);
    expect(inProgressItems.some((item) => item.label === "Send back for changes")).toBe(false);
    expect(inProgressItems.some((item) => item.label === "Move to status…")).toBe(true);
    expect(inProgressItems.some((item) => item.label === "Set priority…")).toBe(true);
    expect(inProgressItems.some((item) => item.label === "Create subtask")).toBe(true);

    const reviewItems = buildIssueContextItems({
      issue: makeIssueDetail({ status: "review" }),
      project: contribProject,
    });
    expect(reviewItems.find((item) => item.label === "Send back for changes")?.command).toEqual({
      kind: "issue-send-back",
    });

    const doneIssue = makeIssueDetail({ status: "done" });
    const doneItems = buildIssueContextItems({
      issue: doneIssue,
      project: contribProject,
    });
    expect(doneItems.find((item) => item.label === "Reopen issue")?.command).toEqual({
      kind: "issue-status",
      status: "todo",
    });
    expect(isIssueClosedStatus("done")).toBe(true);
    expect(isIssueClosedStatus("cancelled")).toBe(true);
    expect(getIssueToggleTargetStatus("cancelled")).toBe("todo");
    expect(getIssueToggleTargetStatus("todo")).toBe("done");
  });

  it("builds submenu items excluding the current status or priority", () => {
    const issue = makeIssueDetail({ status: "todo", priority: "high" });
    const statusItems = buildStatusSubmenuItems({ issue });
    expect(statusItems.map((item) => item.id)).toEqual(
      getAvailableStatusTargets("todo", [
        "backlog",
        "todo",
        "in_progress",
        "review",
        "done",
        "cancelled",
      ]).map((status) => `sub-status-${status}`),
    );
    expect(statusItems.some((item) => item.id === "sub-status-todo")).toBe(false);

    const priorityItems = buildPrioritySubmenuItems({ issue });
    expect(priorityItems.map((item) => item.id)).toEqual(
      getAvailablePriorityTargets("high", ["urgent", "high", "medium", "low", "none"]).map(
        (priority) => `sub-priority-${priority}`,
      ),
    );
    expect(priorityItems.some((item) => item.id === "sub-priority-high")).toBe(false);

    const confirmItems = buildConfirmCloseSubmenuItems({
      issue,
      targetStatus: "done",
      openSubtaskCount: 1,
    });
    expect(confirmItems).toHaveLength(2);
    expect(confirmItems[0]?.description).toBe("1 open subtask will remain open");
    expect(confirmItems[0]?.command).toEqual({ kind: "issue-confirm-close", status: "done" });
    expect(confirmItems[1]?.command).toEqual({ kind: "back" });
  });

  it("filters locally by multi-token queries and deduplicates merged server results", () => {
    const localItems = buildProjectContextItems({
      project: manageProject,
      activeWorkspace: sharedOwner,
    });
    expect(filterPaletteItems(localItems, "").length).toBe(localItems.length);
    const filtered = filterPaletteItems(localItems, "project settings");
    expect(filtered.map((item) => item.id)).toEqual([`ctx-project-settings-${manageProject.id}`]);

    const serverItems = [
      {
        id: `res-project-${manageProject.id}`,
        group: "Projects",
        label: "MNG · Orrery",
        href: `/projects/${manageProject.id}`,
        dedupeKey: `project:${manageProject.id}`,
      },
      {
        id: "res-issue-9",
        group: "Issues",
        label: "MNG-9 · Fix shortcut",
        href: "/issues/i-9",
        dedupeKey: "issue:i-9",
      },
    ];
    const merged = mergePaletteItems(localItems, serverItems);
    expect(merged.some((item) => item.id === `res-project-${manageProject.id}`)).toBe(false);
    expect(merged.some((item) => item.id === "res-issue-9")).toBe(true);
  });

  it("formats contextual subtitles and placeholders per palette view", () => {
    const issue = makeIssueDetail({ identifier: "OJ-68" });
    expect(
      formatPaletteSubtitle({
        view: { kind: "root" },
        activeIssue: issue,
        activeProject: manageProject,
        activeWorkspace: sharedOwner,
      }),
    ).toBe("Actions for OJ-68 · Orrery");
    expect(
      formatPaletteSubtitle({
        view: { kind: "status" },
        activeIssue: issue,
        activeProject: manageProject,
        activeWorkspace: sharedOwner,
      }),
    ).toBe("Move OJ-68 to a new status");
    expect(
      formatPaletteSubtitle({
        view: { kind: "confirm-close", targetStatus: "done", openSubtaskCount: 2 },
        activeIssue: issue,
        activeProject: manageProject,
        activeWorkspace: sharedOwner,
      }),
    ).toBe("OJ-68 still has 2 open subtasks");
    expect(
      formatPalettePlaceholder({
        view: { kind: "priority" },
        activeIssue: issue,
        activeProject: manageProject,
      }),
    ).toBe("Filter priorities…");
    expect(
      formatPalettePlaceholder({
        view: { kind: "root" },
        activeIssue: null,
        activeProject: manageProject,
      }),
    ).toBe("Commands in Orrery, or search workspace…");
  });
});
