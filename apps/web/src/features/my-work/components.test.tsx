import type { MyWorkResponse } from "@orrery/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MyWorkSections, resolveNeedsInputFocusState } from "./components.tsx";

const NOW = "2026-12-25T15:00:00.000Z";
const SOON = "2026-12-25T15:45:00.000Z";
const LATER = "2026-12-25T18:00:00.000Z";

function renderWithProviders(work: MyWorkResponse) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <MyWorkSections work={work} />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  // Render synchronously via RouterProvider's internal match context by using
  // QueryClientProvider around a direct render when no navigation occurs.
  // Use router.load() only if needed; here MyWorkSections only calls useNavigate / Link.
  return {
    router,
    render: () =>
      renderToStaticMarkup(
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      ),
  };
}

async function renderSections(work: MyWorkResponse): Promise<string> {
  const { router, render } = renderWithProviders(work);
  await router.load();
  return render();
}

const baseWork: MyWorkResponse = {
  assignedIssues: [
    {
      id: "iss-1",
      projectId: "proj-1",
      projectName: "Orrery",
      projectKey: "OJ",
      workspaceId: "ws-1",
      workspaceName: "Forge Orbit",
      number: 96,
      identifier: "OJ-96",
      title: "Update README screenshots",
      status: "review",
      priority: "medium",
      needsInput: false,
      updatedAt: NOW,
    },
  ],
  activeAgentSessions: [
    {
      sessionId: "sess-runner",
      agentId: "agent-1",
      agentName: "Claude Code",
      runId: "run-1",
      harness: "claude-code",
      model: "claude-sonnet-4",
      issueId: "iss-2",
      issueIdentifier: "OJ-68",
      issueTitle: "Wire My work v2",
      projectId: "proj-1",
      projectName: "Orrery",
      workspaceId: "ws-1",
      workspaceName: "Forge Orbit",
      leaseExpiresAt: LATER,
      progress: "Updating components",
      progressUpdatedAt: NOW,
      createdAt: NOW,
      planSteps: [
        { title: "Inspect contracts", status: "done" },
        { title: "Render agent cards", status: "now" },
      ],
      stopRequestedAt: null,
      stopReason: null,
      inputTokens: 1200,
      outputTokens: 300,
      costUsdMicros: 4500,
      runnerId: "runner-1",
      runnerDisplayName: "dev-laptop",
      dispatchId: "disp-1",
      dispatchState: "active",
      branchName: "feat/my-work-v2",
      effort: "high",
      disconnectedAt: null,
    },
    {
      sessionId: "sess-mcp",
      agentId: "agent-2",
      agentName: "Direct MCP Agent",
      runId: "run-2",
      harness: null,
      model: null,
      issueId: "iss-3",
      issueIdentifier: "OJ-69",
      issueTitle: "Audit direct MCP session",
      projectId: "proj-1",
      projectName: "Orrery",
      workspaceId: "ws-1",
      workspaceName: "Forge Orbit",
      leaseExpiresAt: LATER,
      progress: "",
      progressUpdatedAt: null,
      createdAt: NOW,
      planSteps: null,
      stopRequestedAt: null,
      stopReason: null,
      inputTokens: 500,
      outputTokens: 100,
      costUsdMicros: 2000,
      runnerId: null,
      runnerDisplayName: null,
      dispatchId: null,
      dispatchState: null,
      branchName: null,
      effort: null,
      disconnectedAt: null,
    },
  ],
  needsInputQuestions: [
    {
      id: "q-1",
      issueId: "iss-2",
      issueIdentifier: "OJ-68",
      issueTitle: "Command palette scope",
      projectId: "proj-1",
      projectName: "Orrery",
      workspaceId: "ws-1",
      workspaceName: "Forge Orbit",
      agentId: "agent-1",
      agentName: "Claude Code",
      question: "Search all workspaces or just the current one?",
      proposedFallback: "Search the open workspace only.",
      status: "open",
      responseDeadlineAt: SOON,
      createdAt: NOW,
      canAnswer: true,
    },
    {
      id: "q-2",
      issueId: "iss-3",
      issueIdentifier: "OJ-69",
      issueTitle: "Second question",
      projectId: "proj-1",
      projectName: "Orrery",
      workspaceId: "ws-1",
      workspaceName: "Forge Orbit",
      agentId: "agent-2",
      agentName: "Direct MCP Agent",
      question: "Confirm retention window?",
      proposedFallback: "Keep 30 days.",
      status: "paused",
      responseDeadlineAt: LATER,
      createdAt: NOW,
      canAnswer: false,
    },
  ],
};

describe("MyWorkSections", () => {
  it("renders focus card with Plan B composer, assigned rows, and runner + direct MCP agent cards without telemetry or pause/resume", async () => {
    const html = await renderSections(baseWork);

    // Focus card for earliest deadline question
    expect(html).toContain("needs a call from you");
    expect(html).toContain("Command palette scope");
    expect(html).toContain("Plan B, if you don&#x27;t weigh in");
    expect(html).toContain("Search the open workspace only.");
    expect(html).toContain("Go with Plan B");
    expect(html).toContain("Send answer");
    expect(html).toContain("Answer in Inbox");

    // Secondary question row
    expect(html).toContain("More waiting on you");
    expect(html).toContain("Confirm retention window?");
    expect(html).toContain("Paused");

    // Assigned issue row
    expect(html).toContain("Cross-workspace");
    expect(html).toContain("OJ-96");
    expect(html).toContain("Update README screenshots");
    expect(html).toContain("Check work");

    // Runner-backed session renders dispatch metadata, plan steps, and Watch live
    expect(html).toContain("dev-laptop");
    expect(html).toContain("feat/my-work-v2");
    expect(html).toContain("Effort high");
    expect(html).toContain("Dispatch active");
    expect(html).toContain("Inspect contracts");
    expect(html).toContain("Render agent cards");
    expect(html).toContain("Watch live");

    // Direct MCP session renders cleanly without empty dispatch labels or Watch live
    expect(html).toContain("Direct MCP Agent");
    expect(html).toContain("Inspect");
    expect(html).not.toContain("Model unknown");
    expect(html).not.toContain("Harness unknown");
    expect(html).not.toContain("Effort null");
    expect(html).not.toContain("Dispatch null");

    // Unbacked controls & telemetry omitted
    expect(html).not.toContain("input tokens");
    expect(html).not.toContain("output tokens");
    expect(html).not.toContain("cost");
    expect(html).not.toContain("Pause session");
    expect(html).not.toContain("Resume session");
  });

  it("hides the inline composer when canAnswer is false", async () => {
    const html = await renderSections({
      ...baseWork,
      needsInputQuestions: [
        {
          ...baseWork.needsInputQuestions[0]!,
          canAnswer: false,
        },
      ],
    });

    expect(html).toContain("Only project contributors can answer this question.");
    expect(html).not.toContain("Go with Plan B");
    expect(html).not.toContain("Send answer");
  });

  it("shows disconnected attention state when disconnectedAt is set", async () => {
    const html = await renderSections({
      ...baseWork,
      activeAgentSessions: [
        {
          ...baseWork.activeAgentSessions[0]!,
          disconnectedAt: NOW,
        },
      ],
    });

    expect(html).toContain('data-session-status="disconnected"');
    expect(html).toContain("Disconnected");
  });

  it("renders compact empty states when all lists are empty", async () => {
    const html = await renderSections({
      assignedIssues: [],
      activeAgentSessions: [],
      needsInputQuestions: [],
    });

    expect(html).toContain("No questions need your input");
    expect(html).toContain("Nothing assigned to you");
    expect(html).toContain("No active agent sessions");
  });
});

describe("resolveNeedsInputFocusState", () => {
  const questionA = {
    ...baseWork.needsInputQuestions[0]!,
    id: "q-a",
    question: "Question A",
    responseDeadlineAt: "2026-12-25T16:00:00.000Z",
  };
  const questionB = {
    ...baseWork.needsInputQuestions[0]!,
    id: "q-b",
    question: "Question B",
    responseDeadlineAt: "2026-12-25T15:30:00.000Z",
  };

  it("keeps the pinned question focused even when a question with an earlier deadline arrives", () => {
    const state = resolveNeedsInputFocusState([questionA, questionB], questionA, {});

    expect(state.focusQuestion?.id).toBe("q-a");
    expect(state.isFocusResolved).toBe(false);
    expect(state.remainingQuestions.map((q) => q.id)).toEqual(["q-b"]);
  });

  it("uses live updates for a pinned question that is still open", () => {
    const pausedA = { ...questionA, status: "paused" as const };
    const state = resolveNeedsInputFocusState([pausedA, questionB], questionA, {});

    expect(state.focusQuestion?.id).toBe("q-a");
    expect(state.focusQuestion?.status).toBe("paused");
    expect(state.isFocusResolved).toBe(false);
  });

  it("keeps a pinned question visible and marked resolved when it disappears on refresh", () => {
    const state = resolveNeedsInputFocusState([questionB], questionA, {});

    expect(state.focusQuestion?.id).toBe("q-a");
    expect(state.isFocusResolved).toBe(true);
    expect(state.remainingQuestions.map((q) => q.id)).toEqual(["q-b"]);
  });

  it("marks a question resolved immediately when the server reports question_resolved", () => {
    const state = resolveNeedsInputFocusState([questionA, questionB], questionA, { "q-a": true });

    expect(state.focusQuestion?.id).toBe("q-a");
    expect(state.isFocusResolved).toBe(true);
    expect(state.remainingQuestions.map((q) => q.id)).toEqual(["q-b"]);
  });
});
