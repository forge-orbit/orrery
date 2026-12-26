import type { Project } from "@orrery/contract";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  invalidateProjectReadyWork,
  invalidateReviewQueueForProject,
  invalidateWorkspaceReviewQueue,
  projectQuery,
  readyWorkQuery,
} from "./queries.ts";

const sampleProject: Project = {
  id: "proj-1",
  workspaceId: "ws-1",
  name: "Orrery",
  description: "",
  key: "OJ",
  createdAt: "2026-12-26T00:00:00.000Z",
  createdBy: {
    humanId: "human-1",
    email: "owner@example.com",
    displayName: "Owner",
    avatarUrl: null,
  },
  workspaceKind: "shared",
  accessLevel: "manage",
  fallbackPolicy: "require_human",
  agentIntakeStatus: "backlog",
  openCount: 0,
  inReviewCount: 0,
  activeAgentCount: 0,
};

describe("project query invalidation helpers", () => {
  it("invalidates every ready-work filter variant for the target project only", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(readyWorkQuery("proj-1", "all").queryKey, []);
    queryClient.setQueryData(readyWorkQuery("proj-1", "assignedToMe").queryKey, []);
    queryClient.setQueryData(readyWorkQuery("proj-2", "all").queryKey, []);

    await invalidateProjectReadyWork(queryClient, "proj-1");

    expect(queryClient.getQueryState(readyWorkQuery("proj-1", "all").queryKey)?.isInvalidated).toBe(
      true,
    );
    expect(
      queryClient.getQueryState(readyWorkQuery("proj-1", "assignedToMe").queryKey)?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(readyWorkQuery("proj-2", "all").queryKey)?.isInvalidated).toBe(
      false,
    );
  });

  it("invalidates only the target workspace review queue", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["workspaces", "ws-1", "review-queue"], { totalCount: 1 });
    queryClient.setQueryData(["workspaces", "ws-2", "review-queue"], { totalCount: 2 });

    await invalidateWorkspaceReviewQueue(queryClient, "ws-1");

    expect(queryClient.getQueryState(["workspaces", "ws-1", "review-queue"])?.isInvalidated).toBe(
      true,
    );
    expect(queryClient.getQueryState(["workspaces", "ws-2", "review-queue"])?.isInvalidated).toBe(
      false,
    );
  });

  it("resolves workspaceId from the cached project or falls back to all review queues", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(projectQuery("proj-1").queryKey, sampleProject);
    queryClient.setQueryData(["workspaces", "ws-1", "review-queue"], { totalCount: 1 });
    queryClient.setQueryData(["workspaces", "ws-2", "review-queue"], { totalCount: 2 });

    await invalidateReviewQueueForProject(queryClient, "proj-1");

    expect(queryClient.getQueryState(["workspaces", "ws-1", "review-queue"])?.isInvalidated).toBe(
      true,
    );
    expect(queryClient.getQueryState(["workspaces", "ws-2", "review-queue"])?.isInvalidated).toBe(
      false,
    );

    const uncachedClient = new QueryClient();
    uncachedClient.setQueryData(["workspaces", "ws-1", "review-queue"], { totalCount: 1 });
    uncachedClient.setQueryData(["workspaces", "ws-2", "review-queue"], { totalCount: 2 });

    await invalidateReviewQueueForProject(uncachedClient, "proj-missing");

    expect(
      uncachedClient.getQueryState(["workspaces", "ws-1", "review-queue"])?.isInvalidated,
    ).toBe(true);
    expect(
      uncachedClient.getQueryState(["workspaces", "ws-2", "review-queue"])?.isInvalidated,
    ).toBe(true);
  });
});
