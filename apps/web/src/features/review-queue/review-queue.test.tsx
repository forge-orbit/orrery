import { Link as AstryxLink } from "@astryxdesign/core/Link";
import type { ReviewQueueItem, ReviewQueueResponse } from "@orrery/contract";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiProblemError } from "../../lib/api.ts";
import {
  formatBulkAcceptLabel,
  formatEveryoneElseHeading,
  formatReviewQueueProblem,
  formatReviewQueueSubtitle,
  formatSendBackSubtitle,
  formatWaitingHeading,
  getGroupSelectionValue,
  getSelectableItemIds,
  pruneSelectedIds,
  resolveActiveWorkspaceId,
  ReviewQueueErrorState,
  ReviewQueueLoadingState,
  ReviewQueueView,
  SendBackDialog,
  toggleGroupSelectedIds,
  toggleSelectedId,
} from "./index.ts";

vi.mock("../../lib/Link.tsx", () => ({
  Link: ({
    to,
    params,
    children,
  }: {
    to: string;
    params?: Record<string, string>;
    children: ReactNode;
  }) => {
    const href = Object.entries(params ?? {}).reduce(
      (path, [key, value]) => path.replace(`$${key}`, value),
      to,
    );
    return (
      <AstryxLink as="a" href={href}>
        {children}
      </AstryxLink>
    );
  },
}));

const nowIso = "2026-12-25T15:00:00.000Z";

function makeItem(
  overrides: Partial<ReviewQueueItem> & { id: string; identifier: string },
): ReviewQueueItem {
  return {
    title: `Review ${overrides.identifier}`,
    projectId: "proj-1",
    projectKey: "OJ",
    projectName: "Orrery",
    priority: "medium",
    labels: [
      {
        id: "lbl-docs",
        projectId: "proj-1",
        name: "docs",
        color: "#64748b",
        createdAt: nowIso,
        updatedAt: nowIso,
        createdBy: { displayName: "Rubi", avatarUrl: null },
      },
    ],
    assignee: {
      humanId: "human-1",
      displayName: "Rubi Chandra",
      avatarUrl: null,
    },
    needsInput: false,
    updatedAt: nowIso,
    actor: {
      agentId: "agent-claude",
      agentName: "claude-code",
      ownerDisplayName: "Rubi Chandra",
      displayName: "Claude Code",
      avatarUrl: null,
    },
    ...overrides,
  };
}

describe("review queue model helpers", () => {
  it("resolves active workspace from stored id when accessible, else first workspace", () => {
    const workspaces = [{ id: "ws-1" }, { id: "ws-2" }];
    expect(resolveActiveWorkspaceId(workspaces, "ws-2")).toBe("ws-2");
    expect(resolveActiveWorkspaceId(workspaces, "ws-deleted")).toBe("ws-1");
    expect(resolveActiveWorkspaceId(workspaces, null)).toBe("ws-1");
    expect(resolveActiveWorkspaceId([], "ws-1")).toBeNull();
  });

  it("formats header subtitle and group headings using server counts", () => {
    expect(formatReviewQueueSubtitle({ totalCount: 0, waitingOnYouCount: 0 })).toBe(
      "No issues are waiting for review.",
    );
    expect(formatReviewQueueSubtitle({ totalCount: 4, waitingOnYouCount: 0 })).toBe(
      "4 waiting. None are currently assigned to you.",
    );
    expect(formatReviewQueueSubtitle({ totalCount: 4, waitingOnYouCount: 1 })).toBe(
      "4 waiting. Start with the 1 that is assigned to you.",
    );
    expect(formatReviewQueueSubtitle({ totalCount: 14, waitingOnYouCount: 3 })).toBe(
      "14 waiting. Start with the 3 that are assigned to you.",
    );
    expect(formatWaitingHeading(3)).toBe("Waiting on you · 3");
    expect(formatEveryoneElseHeading(11)).toBe("Everyone else · 11 · oldest first");
    expect(formatBulkAcceptLabel(0)).toBe("Accept selected");
    expect(formatBulkAcceptLabel(3)).toBe("Accept selected (3)");
  });

  it("always states send-back moves the issue back to Todo, never In Progress", () => {
    const agentText = formatSendBackSubtitle(makeItem({ id: "i-1", identifier: "OJ-96" }));
    expect(agentText).toBe("Tell Claude Code what needs fixing before it moves back to Todo.");
    expect(agentText).not.toMatch(/in progress/i);

    const assigneeText = formatSendBackSubtitle(
      makeItem({
        id: "i-2",
        identifier: "OJ-97",
        actor: null,
        assignee: { humanId: "h-2", displayName: "Ada", avatarUrl: null },
      }),
    );
    expect(assigneeText).toBe("Tell Ada what needs fixing before it moves back to Todo.");

    const fallbackText = formatSendBackSubtitle(
      makeItem({ id: "i-3", identifier: "OJ-98", actor: null, assignee: null }),
    );
    expect(fallbackText).toBe("Tell the assignee what needs fixing before it moves back to Todo.");
  });

  it("tracks manual multi-selection and excludes needsInput items from selectable ids", () => {
    const a = makeItem({ id: "a", identifier: "OJ-1" });
    const b = makeItem({ id: "b", identifier: "OJ-2" });
    const blocked = makeItem({ id: "c", identifier: "OJ-3", needsInput: true });
    const items = [a, b, blocked];

    expect(getSelectableItemIds(items)).toEqual(["a", "b"]);
    expect(getGroupSelectionValue(items, new Set())).toBe(false);
    expect(getGroupSelectionValue(items, new Set(["a"]))).toBe("indeterminate");
    expect(getGroupSelectionValue(items, new Set(["a", "b"]))).toBe(true);

    const afterSingle = toggleSelectedId(new Set(), "a");
    expect(Array.from(afterSingle)).toEqual(["a"]);
    expect(Array.from(toggleSelectedId(afterSingle, "a"))).toEqual([]);

    const afterGroupOn = toggleGroupSelectedIds(new Set(["a"]), items);
    expect(Array.from(afterGroupOn).toSorted()).toEqual(["a", "b"]);
    const afterGroupOff = toggleGroupSelectedIds(afterGroupOn, items);
    expect(Array.from(afterGroupOff)).toEqual([]);

    const pruned = pruneSelectedIds(new Set(["a", "c", "stale"]), {
      waitingOnYou: [a, blocked],
      everyoneElse: [b],
    });
    expect(Array.from(pruned)).toEqual(["a"]);
  });

  it("formats RFC 9457 Problem errors and fallback messages", () => {
    const conflict = new ApiProblemError({
      type: "about:blank",
      title: "Conflict",
      status: 409,
      code: "issue_not_in_review",
      detail: "One or more issues are no longer in review.",
    });
    expect(formatReviewQueueProblem(conflict, "Fallback")).toEqual({
      title: "Conflict",
      description: "One or more issues are no longer in review.",
    });

    const fieldError = new ApiProblemError({
      type: "about:blank",
      title: "Validation failed",
      status: 400,
      code: "invalid_request",
      errors: [{ pointer: "/body", detail: "Write a comment explaining what should change." }],
    });
    expect(formatReviewQueueProblem(fieldError, "Fallback")).toEqual({
      title: "Validation failed",
      description: "Write a comment explaining what should change.",
    });

    expect(formatReviewQueueProblem(new Error("boom"), "Could not load", "Try again.")).toEqual({
      title: "Could not load",
      description: "Try again.",
    });
  });
});

describe("ReviewQueueView rendering", () => {
  it("renders both grouped cards, agent metadata, issue links, and omits CI/auto-accept copy", () => {
    const waitingItem = makeItem({
      id: "issue-96",
      identifier: "OJ-96",
      title: "Update screenshots on README.md",
      priority: "low",
    });
    const needsInputItem = makeItem({
      id: "issue-74",
      identifier: "OJ-74",
      title: "Fix flaky poll test",
      priority: "high",
      needsInput: true,
    });
    const otherItem = makeItem({
      id: "issue-22",
      identifier: "OJ-22",
      title: "Typos in onboarding copy",
      priority: "medium",
      assignee: { humanId: "human-2", displayName: "Ada Lovelace", avatarUrl: null },
      actor: {
        agentId: "agent-codex",
        agentName: "codex",
        ownerDisplayName: "Ada Lovelace",
        displayName: "Codex",
        avatarUrl: null,
      },
    });
    const queue: ReviewQueueResponse = {
      waitingOnYou: [waitingItem, needsInputItem],
      everyoneElse: [otherItem],
      waitingOnYouCount: 2,
      everyoneElseCount: 1,
      totalCount: 3,
    };

    const html = renderToStaticMarkup(
      <ReviewQueueView
        workspaceId="ws-1"
        workspaceName="Forge Orbit"
        queue={queue}
        onAcceptIssues={async () => {}}
        onSendBackIssue={async () => {}}
      />,
    );

    expect(html).toContain('data-page-frame="reading"');
    expect(html).toContain("Review queue");
    expect(html).toContain("3 waiting. Start with the 2 that are assigned to you.");
    expect(html).toContain("Waiting on you · 2");
    expect(html).toContain("Everyone else · 1 · oldest first");
    expect(html).toContain("Accept selected");
    expect(html).toContain('href="/issues/issue-96"');
    expect(html).toContain('href="/issues/issue-22"');
    expect(html).toContain("OJ-96");
    expect(html).toContain("OJ-22");
    expect(html).toContain("Claude Code");
    expect(html).toContain("Codex");
    expect(html).toContain("Ada Lovelace");
    expect(html).toContain("Needs input");
    expect(html).toContain("Send back");
    expect(html).toContain("Accept");

    // Product-over-design rule (#308): never show CI passed or Accept all passing.
    expect(html).not.toMatch(/Accept all passing/i);
    expect(html).not.toMatch(/CI passed/i);
  });

  it("renders empty, loading, and error states cleanly", () => {
    const emptyHtml = renderToStaticMarkup(
      <ReviewQueueView
        workspaceId="ws-1"
        queue={{
          waitingOnYou: [],
          everyoneElse: [],
          waitingOnYouCount: 0,
          everyoneElseCount: 0,
          totalCount: 0,
        }}
        onAcceptIssues={async () => {}}
        onSendBackIssue={async () => {}}
      />,
    );
    expect(emptyHtml).toContain("All caught up");
    expect(emptyHtml).toContain("No issues are waiting for review.");

    const loadingHtml = renderToStaticMarkup(<ReviewQueueLoadingState />);
    expect(loadingHtml).toContain("Loading review queue");

    const errorHtml = renderToStaticMarkup(
      <ReviewQueueErrorState
        error={
          new ApiProblemError({
            type: "about:blank",
            title: "Forbidden",
            status: 403,
            code: "agents_not_allowed",
            detail: "Agents cannot use the Review queue.",
          })
        }
        onRetry={() => {}}
      />,
    );
    expect(errorHtml).toContain("Forbidden");
    expect(errorHtml).toContain("Agents cannot use the Review queue.");
    expect(errorHtml).toContain("Retry");
  });

  it("renders SendBackDialog referencing Todo and never In Progress", () => {
    const html = renderToStaticMarkup(
      <SendBackDialog
        item={makeItem({ id: "issue-96", identifier: "OJ-96" })}
        comment=""
        onCommentChange={() => {}}
        fieldError={null}
        error={null}
        isSubmitting={false}
        onOpenChange={() => {}}
        onSubmit={() => {}}
      />,
    );

    expect(html).toContain('data-overlay-dialog=""');
    expect(html).toContain("Send OJ-96 back for changes");
    expect(html).toContain("Tell Claude Code what needs fixing before it moves back to Todo.");
    expect(html).not.toMatch(/in progress/i);
    expect(html).toContain("Feedback");
    expect(html).toContain("Send back");
    expect(html).toContain("Cancel");
  });
});
