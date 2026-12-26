import type { Project, Workspace, WorkspaceSearchResponse } from "@orrery/contract";
import { describe, expect, it } from "vitest";
import {
  buildEmptySearchItems,
  buildSearchResultItems,
  extractRouteWorkspaceParams,
  formatProjectSummary,
  formatWorkspaceCounts,
  groupPaletteItems,
  LAST_WORKSPACE_STORAGE_KEY,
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
