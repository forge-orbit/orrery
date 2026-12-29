import { Link as AstryxLink } from "@astryxdesign/core/Link";
import type {
  Issue,
  IssueComment,
  IssueDetail,
  Question,
  ReviewAttempt,
  ReviewInterruption,
  ReviewQueueItem,
  ReviewQueueResponse,
} from "@orrery/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiProblemError } from "../../lib/api.ts";
import { SendBackDialog as SharedSendBackDialog } from "../projects/index.ts";
import {
  canInspectShortcutTarget,
  formatBulkAcceptLabel,
  formatEveryoneElseHeading,
  formatReviewFileSize,
  formatReviewInspectorAcceptLabel,
  formatReviewPosition,
  formatReviewQueueProblem,
  formatReviewQueueSubtitle,
  formatSendBackSubtitle,
  formatWaitingHeading,
  getAdjacentIssueId,
  getContinuationIssueId,
  getGroupSelectionValue,
  getIssuePosition,
  getOrderedReviewItems,
  getRecentReviewComments,
  getReviewGroupLabel,
  getReviewLinkKindLabel,
  getSelectableItemIds,
  getSelectedInterruptedItems,
  pruneSelectedIds,
  resolveActiveIssueId,
  ReviewQueueBulkInterruptionWarning,
  ReviewQueueErrorState,
  ReviewQueueInspectorContent,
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
    hash,
    search,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    search?: Record<string, string | undefined>;
    children: ReactNode;
    [key: `data-${string}`]: string | undefined;
  }) => {
    let href = Object.entries(params ?? {}).reduce(
      (path, [key, value]) => path.replace(`$${key}`, value),
      to,
    );
    const query = Object.entries(search ?? {})
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${encodeURIComponent(value ?? "")}`)
      .join("&");
    if (query !== "") href += `?${query}`;
    if (hash !== undefined) href += `#${hash}`;
    return (
      <AstryxLink as="a" href={href} {...rest}>
        {children}
      </AstryxLink>
    );
  },
}));

const nowIso = "2026-12-25T15:00:00.000Z";

function withQueryClient(node: ReactNode): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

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
    visitId: null,
    interruption: null,
    latestAttempt: null,
    currentRecommendations: [],
    reviewersDisagree: false,
    ...overrides,
  };
}

function makeAttempt(overrides: Partial<ReviewAttempt> = {}): ReviewAttempt {
  return {
    dispatchId: "dispatch-1",
    issueId: "issue-1",
    runnerId: "runner-1",
    workSessionId: "session-1",
    state: "running",
    terminationReason: null,
    recommendation: null,
    reportId: null,
    agentId: "agent-1",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    reviewVisitId: "visit-1",
    requirementsRevisionId: "rev-1",
    mode: "inspect",
    checkIds: [],
    catalogRevision: null,
    queuedAt: nowIso,
    acceptedAt: nowIso,
    endedAt: null,
    ...overrides,
  };
}

function makeInterruption(overrides: Partial<ReviewInterruption> = {}): ReviewInterruption {
  const attempt = overrides.attempt ?? {
    dispatchId: "dispatch-1",
    dispatchAttemptId: "attempt-1",
    state: "running",
    visitId: "visit-1",
    requestedByHumanId: "human-1",
    target: { baseSha: "a".repeat(40), headSha: "b".repeat(40) },
  };
  return {
    issueId: "issue-1",
    visitId: "visit-1",
    attempt,
    warning: null,
    ...overrides,
  };
}

function makeIssueDetail(overrides?: Partial<IssueDetail>): IssueDetail {
  return {
    id: "issue-96",
    projectId: "proj-1",
    number: 96,
    identifier: "OJ-96",
    title: "Update screenshots on README.md",
    body: "Updated desktop and mobile captures for **Direction B**.",
    status: "review",
    priority: "low",
    sortOrder: 1,
    needsInput: false,
    assignee: { humanId: "human-1", displayName: "Rubi Chandra", avatarUrl: null },
    createdAt: nowIso,
    updatedAt: nowIso,
    closedAt: null,
    createdBy: { displayName: "Rubi Chandra", avatarUrl: null },
    updatedBy: {
      agentId: "agent-claude",
      agentName: "claude-code",
      ownerDisplayName: "Rubi Chandra",
      displayName: "Claude Code",
      avatarUrl: null,
    },
    fallbackPolicyOverride: null,
    effectiveFallbackPolicy: "require_human",
    parentIssueId: null,
    labels: [],
    blockedByIds: [],
    links: [
      {
        id: "link-1",
        issueId: "issue-96",
        url: "https://github.com/forge-orbit/orrery/pull/400",
        title: "PR #400: refresh README screenshots",
        kind: "pr",
        createdAt: nowIso,
        createdBy: { displayName: "Claude Code", avatarUrl: null },
      },
    ],
    attachments: [
      {
        id: "att-1",
        filename: "review-shot.png",
        contentType: "image/png",
        byteSize: 2048,
        downloadUrl: "/api/attachments/att-1/download",
      },
    ],
    ...overrides,
  };
}

function makeComment(id: string, body: string): IssueComment {
  return {
    id,
    issueId: "issue-96",
    body,
    createdAt: nowIso,
    author: {
      agentId: "agent-claude",
      agentName: "claude-code",
      ownerDisplayName: "Rubi Chandra",
      displayName: "Claude Code",
      avatarUrl: null,
    },
    attachments: [],
  };
}

describe("review queue model helpers", () => {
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
    expect(formatReviewPosition(0, 3)).toBe("1 of 3");
    expect(formatReviewInspectorAcceptLabel(true)).toBe("Accept & next");
    expect(formatReviewInspectorAcceptLabel(false)).toBe("Accept");
    expect(getReviewGroupLabel("waiting")).toBe("Waiting on you");
    expect(getReviewGroupLabel("others")).toBe("Everyone else");
    expect(formatReviewFileSize(512)).toBe("512 B");
    expect(formatReviewFileSize(2048)).toBe("2 KB");
    expect(formatReviewFileSize(2 * 1024 * 1024)).toBe("2.0 MB");
    expect(getReviewLinkKindLabel("pr")).toBe("PR");
    expect(getReviewLinkKindLabel("commit")).toBe("Commit");
  });

  it("orders queue items, resolves active id, positions, and previous/next bounds", () => {
    const a = makeItem({ id: "a", identifier: "OJ-1" });
    const b = makeItem({ id: "b", identifier: "OJ-2" });
    const c = makeItem({ id: "c", identifier: "OJ-3" });
    const queue = { waitingOnYou: [a, b], everyoneElse: [c] };
    const ordered = getOrderedReviewItems(queue);

    expect(ordered.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(resolveActiveIssueId(null, ordered)).toBe("a");
    expect(resolveActiveIssueId("b", ordered)).toBe("b");
    expect(resolveActiveIssueId("missing", ordered)).toBe("a");
    expect(resolveActiveIssueId("a", [])).toBeNull();

    expect(getIssuePosition("a", queue)).toEqual({ index: 0, total: 3, group: "waiting" });
    expect(getIssuePosition("c", queue)).toEqual({ index: 2, total: 3, group: "others" });
    expect(getIssuePosition("missing", queue)).toBeNull();

    expect(getAdjacentIssueId("a", ordered, "prev")).toBeNull();
    expect(getAdjacentIssueId("a", ordered, "next")).toBe("b");
    expect(getAdjacentIssueId("b", ordered, "prev")).toBe("a");
    expect(getAdjacentIssueId("b", ordered, "next")).toBe("c");
    expect(getAdjacentIssueId("c", ordered, "next")).toBeNull();
    expect(getAdjacentIssueId(null, ordered, "next")).toBe("a");
    expect(getAdjacentIssueId(null, ordered, "prev")).toBe("c");
  });

  it("picks the right continuation item after accept, send-back, or bulk removal", () => {
    const a = makeItem({ id: "a", identifier: "OJ-1" });
    const b = makeItem({ id: "b", identifier: "OJ-2" });
    const c = makeItem({ id: "c", identifier: "OJ-3" });
    const ordered = [a, b, c];

    // Removing the first/middle item advances forward.
    expect(getContinuationIssueId(ordered, ["a"], "a")).toBe("b");
    expect(getContinuationIssueId(ordered, ["b"], "b")).toBe("c");
    // Removing the last item falls back to the preceding surviving item.
    expect(getContinuationIssueId(ordered, ["c"], "c")).toBe("b");
    // Removing all items clears the active id.
    expect(getContinuationIssueId(ordered, ["a", "b", "c"], "b")).toBeNull();
    // Bulk-removing other items preserves the active item.
    expect(getContinuationIssueId(ordered, ["a", "c"], "b")).toBe("b");
    // Bulk-removing active + neighbor advances to the next surviving item.
    expect(getContinuationIssueId(ordered, ["a", "b"], "a")).toBe("c");
  });

  it("slices recent comments in chronological order and guards Enter shortcut targets", () => {
    const comments = [1, 2, 3, 4, 5, 6, 7].map((n) => makeComment(`c-${n}`, `Note ${n}`));
    const sliced = getRecentReviewComments(comments, 5);
    expect(sliced.hiddenCount).toBe(2);
    expect(sliced.visible.map((comment) => comment.id)).toEqual([
      "c-3",
      "c-4",
      "c-5",
      "c-6",
      "c-7",
    ]);

    expect(canInspectShortcutTarget(null)).toBe(true);
    expect(canInspectShortcutTarget({ tagName: "DIV" })).toBe(true);
    expect(canInspectShortcutTarget({ tagName: "A" })).toBe(false);
    expect(canInspectShortcutTarget({ tagName: "BUTTON" })).toBe(false);
    expect(canInspectShortcutTarget({ tagName: "INPUT" })).toBe(false);
    expect(
      canInspectShortcutTarget({
        tagName: "SPAN",
        closest: () => ({ tagName: "BUTTON" }),
      }),
    ).toBe(false);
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
  it("renders grouped cards, triage controls, roving tabindex, and omits CI/auto-accept copy", () => {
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
      />,
    );

    expect(html).toContain('data-page-frame="reading"');
    expect(html).toContain("Review queue");
    expect(html).toContain("3 waiting. Start with the 2 that are assigned to you.");
    expect(html).toContain("Waiting on you · 2");
    expect(html).toContain("Everyone else · 1 · oldest first");
    expect(html).toContain("Accept selected");
    expect(html).toContain("Previous");
    expect(html).toContain("Next");
    expect(html).toContain("1 of 3 · Waiting on you");
    expect(html).toContain("Inspect OJ-96");
    expect(html).toContain('data-active="true"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain('aria-current="true"');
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

  it("renders inspector preview with real description, blockers, links, attachments, and comments", () => {
    const item = makeItem({
      id: "issue-96",
      identifier: "OJ-96",
      title: "Update screenshots on README.md",
      priority: "low",
    });
    const detail = makeIssueDetail();
    const { links: _links, attachments: _attachments, ...baseIssue } = detail;
    const blocker: Issue = {
      ...baseIssue,
      id: "issue-12",
      identifier: "OJ-12",
      title: "Finalize dark mode contrast",
      status: "in_progress",
    };
    const comments = [1, 2, 3, 4, 5, 6].map((n) => makeComment(`c-${n}`, `Review note ${n}`));

    const html = withQueryClient(
      <ReviewQueueInspectorContent
        item={item}
        issueDetail={detail}
        issueLoading={false}
        issueError={null}
        comments={comments}
        commentsLoading={false}
        commentsError={null}
        blockedBy={[blocker]}
        questions={undefined}
        accessLevel="contribute"
      />,
    );

    expect(html).toContain("OJ-96");
    expect(html).toContain("Update screenshots on README.md");
    expect(html).toContain("Direction B");
    expect(html).toContain("Blocked by · 1");
    expect(html).toContain("OJ-12");
    expect(html).toContain("Finalize dark mode contrast");
    expect(html).toContain("Links · 1");
    expect(html).toContain("PR #400: refresh README screenshots");
    expect(html).toContain("Attachments · 1");
    expect(html).toContain("review-shot.png");
    expect(html).toContain("2 KB");
    expect(html).toContain("Recent comments · 6");
    expect(html).toContain("View all 6");
    expect(html).toContain("Review note 6");
    expect(html).not.toContain("Review note 1");
    expect(html).not.toContain("Read-only access");
    expect(html).not.toMatch(/Accept all passing/i);
    expect(html).not.toMatch(/CI passed/i);
  });

  it("renders read-only permissions notice and open needs-input question in inspector", () => {
    const item = makeItem({
      id: "issue-74",
      identifier: "OJ-74",
      title: "Fix flaky poll test",
      needsInput: true,
    });
    const question: Question = {
      id: "q-1",
      issueId: "issue-74",
      issueNumber: 74,
      issueTitle: "Fix flaky poll test",
      projectId: "proj-1",
      projectKey: "OJ",
      workspaceId: "ws-1",
      agentId: "agent-claude",
      runId: "run-1",
      question: "Should we retry twice or fail fast on timeout?",
      proposedFallback: "Keep a single retry with a 5s timeout.",
      status: "open",
      authorizedFallback: null,
      responseDeadlineAt: "2026-12-28T15:00:00.000Z",
      answer: null,
      answeredByHumanId: null,
      answeredAt: null,
      followUp: null,
      followUpByHumanId: null,
      followUpAt: null,
      resolvedAt: null,
      createdAt: nowIso,
      canAnswer: false,
    };

    const html = withQueryClient(
      <ReviewQueueInspectorContent
        item={item}
        issueDetail={makeIssueDetail({ id: "issue-74", identifier: "OJ-74", needsInput: true })}
        issueLoading={false}
        issueError={null}
        comments={[]}
        commentsLoading={false}
        commentsError={null}
        blockedBy={[]}
        questions={[question]}
        accessLevel="read"
      />,
    );

    expect(html).toContain("Read-only access");
    expect(html).toContain("Waiting on an open question");
    expect(html).toContain("Should we retry twice or fail fast on timeout?");
    expect(html).toContain("Plan B: Keep a single retry with a 5s timeout.");
    expect(html).toContain('href="/inbox"');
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

  it("renders inspector loading and retryable error states", () => {
    const item = makeItem({ id: "issue-96", identifier: "OJ-96" });
    const loadingHtml = withQueryClient(
      <ReviewQueueInspectorContent
        item={item}
        issueDetail={undefined}
        issueLoading
        issueError={null}
        comments={undefined}
        commentsLoading
        commentsError={null}
        blockedBy={undefined}
        questions={undefined}
        accessLevel={undefined}
      />,
    );
    expect(loadingHtml).toContain("Loading issue description");
    expect(loadingHtml).toContain("Loading comments");

    const errorHtml = withQueryClient(
      <ReviewQueueInspectorContent
        item={item}
        issueDetail={undefined}
        issueLoading={false}
        issueError={
          new ApiProblemError({
            type: "about:blank",
            title: "Not Found",
            status: 404,
            code: "issue_not_found",
            detail: "Issue no longer exists.",
          })
        }
        onRetryIssue={() => {}}
        comments={undefined}
        commentsLoading={false}
        commentsError={new Error("boom")}
        onRetryComments={() => {}}
        blockedBy={undefined}
        questions={undefined}
        accessLevel={undefined}
      />,
    );
    expect(errorHtml).toContain("Not Found");
    expect(errorHtml).toContain("Issue no longer exists.");
    expect(errorHtml).toContain("Could not load comments");
    expect(errorHtml).toContain("Retry");
  });

  it("re-exports and renders the shared SendBackDialog referencing Todo and never In Progress", () => {
    expect(SendBackDialog).toBe(SharedSendBackDialog);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <SendBackDialog
          isOpen
          onOpenChange={() => {}}
          issue={{ id: "issue-96", projectId: "proj-1", identifier: "OJ-96" }}
          agentName="Claude Code"
          expectedReview={{ visitId: null, target: null, attemptId: null }}
          interruption={null}
        />
      </QueryClientProvider>,
    );

    expect(html).toContain('data-overlay-dialog=""');
    expect(html).toContain('data-send-back-form=""');
    expect(html).toContain("Send OJ-96 back for changes");
    expect(html).toContain(
      "Tell Claude Code what needs to change before this issue moves back to Todo.",
    );
    expect(html).not.toMatch(/in progress/i);
    expect(html).toContain("Feedback");
    expect(html).toContain("0 / 20,000 characters");
    expect(html).toContain("Send back");
    expect(html).toContain("Cancel");
  });

  it("renders latest attempts, current recommendations, report and action links (#414)", () => {
    const runningAttempt = makeAttempt({
      dispatchId: "dispatch-run",
      runnerId: "runner-7",
      state: "running",
    });
    const runningItem = makeItem({
      id: "issue-run",
      identifier: "OJ-1",
      title: "Review in progress",
      visitId: "visit-1",
      latestAttempt: runningAttempt,
      interruption: makeInterruption({
        issueId: "issue-run",
        attempt: {
          dispatchId: "dispatch-run",
          dispatchAttemptId: "attempt-run",
          state: "running",
          visitId: "visit-1",
          requestedByHumanId: "human-1",
          target: { baseSha: "a".repeat(40), headSha: "b".repeat(40) },
        },
      }),
    });
    const conflictItem = makeItem({
      id: "issue-conflict",
      identifier: "OJ-2",
      title: "Conflicting review reports",
      latestAttempt: makeAttempt({
        dispatchId: "dispatch-fail",
        runnerId: "runner-8",
        state: "failed",
        terminationReason: "failed",
        recommendation: null,
        reportId: null,
        endedAt: nowIso,
      }),
      currentRecommendations: [
        { reportId: "report-a", recommendation: "recommend_approval" },
        { reportId: "report-b", recommendation: "request_changes" },
      ],
      reviewersDisagree: true,
    });
    const historicalItem = makeItem({
      id: "issue-old",
      identifier: "OJ-3",
      title: "Old review visit",
      latestAttempt: makeAttempt({
        dispatchId: "dispatch-old",
        runnerId: "runner-9",
        state: "reported",
        recommendation: "recommend_approval",
        reportId: "report-old",
      }),
      currentRecommendations: [],
      reviewersDisagree: false,
    });
    const queue: ReviewQueueResponse = {
      waitingOnYou: [runningItem, conflictItem],
      everyoneElse: [historicalItem],
      waitingOnYouCount: 2,
      everyoneElseCount: 1,
      totalCount: 3,
    };

    const html = renderToStaticMarkup(
      <ReviewQueueView workspaceId="ws-1" queue={queue} onAcceptIssues={async () => {}} />,
    );

    expect(html).toContain('data-review-queue-latest-attempt="running"');
    expect(html).toContain('data-review-queue-latest-attempt="failed"');
    expect(html).toContain('data-review-queue-latest-attempt="reported"');
    expect(html).not.toContain("Latest attempt");
    expect(html).toContain("Running");
    expect(html).toContain("Open live progress");
    expect(html).toContain("View attempt");
    expect(html).toContain("Failed without a report");
    expect(html).toContain(
      'href="/live/runner-7/dispatch-run?issueId=issue-run&amp;workspaceId=ws-1"',
    );
    expect(html).toContain(
      'href="/live/runner-8/dispatch-fail?issueId=issue-conflict&amp;workspaceId=ws-1"',
    );

    // Single-row warnings use the shared interruption state.
    expect(html).toContain('data-review-row-interruption="running"');
    expect(html).toContain("A review is running. Acting now will cancel it.");
    expect(html).toContain('data-review-interruption="running"');
    expect(html).toContain('data-review-latest-attempt-state="running"');

    // Report links target stable report anchors; disagreement stays visible.
    expect(html).toContain('href="/issues/issue-conflict#review-report-report-a"');
    expect(html).toContain('href="/issues/issue-conflict#review-report-report-b"');
    expect(html).toContain('data-review-report-link="report-a"');
    expect(html).toContain('data-review-report-link="report-b"');
    expect(html).toContain("Recommend approval");
    expect(html).toContain("Request changes");
    expect(html).toContain("Reviewers disagree");
    expect(html).toContain('data-review-disagree-token=""');

    // Stable #delegate-review hash and review-history navigation.
    expect(html).not.toContain('href="/issues/issue-conflict#delegate-review"');
    expect(html).not.toContain('href="/issues/issue-conflict#review-history"');
    expect(html).not.toContain('data-review-delegate-link=""');
    expect(html).not.toContain('data-review-history-link=""');

    // Historical/outdated reports are omitted from current recommendations.
    expect(html).toContain('data-review-queue-current-recommendations="0"');
    expect(html).toContain("No current recommendations");
    expect(html).not.toContain('data-review-report-link="report-old"');
    expect(html).toContain('data-review-evidence="row"');
  });

  it("renders the inspector review evidence and shared interruption warning", () => {
    const item = makeItem({
      id: "issue-run",
      identifier: "OJ-1",
      title: "Review in progress",
      visitId: "visit-1",
      latestAttempt: makeAttempt({
        dispatchId: "dispatch-run",
        runnerId: "runner-7",
        state: "running",
      }),
      currentRecommendations: [
        { reportId: "report-a", recommendation: "recommend_approval" },
        { reportId: "report-b", recommendation: "request_changes" },
      ],
      reviewersDisagree: true,
      interruption: makeInterruption({
        issueId: "issue-run",
        attempt: {
          dispatchId: "dispatch-run",
          dispatchAttemptId: "attempt-run",
          state: "running",
          visitId: "visit-1",
          requestedByHumanId: "human-1",
          target: { baseSha: "a".repeat(40), headSha: "b".repeat(40) },
        },
      }),
    });
    const html = withQueryClient(
      <ReviewQueueInspectorContent
        item={item}
        workspaceId="ws-1"
        issueDetail={makeIssueDetail({ id: "issue-run", identifier: "OJ-1" })}
        issueLoading={false}
        issueError={null}
        comments={[]}
        commentsLoading={false}
        commentsError={null}
        blockedBy={[]}
        questions={undefined}
        accessLevel="contribute"
      />,
    );

    expect(html).toContain("Review evidence");
    expect(html).toContain('data-review-evidence="inspector"');
    expect(html).toContain('data-review-interruption="running"');
    expect(html).toContain('data-review-interruption-dispatch="dispatch-run"');
    expect(html).toContain("A review is running. Acting now will cancel it.");
    expect(html).toContain(
      'href="/live/runner-7/dispatch-run?issueId=issue-run&amp;workspaceId=ws-1"',
    );
    expect(html).toContain('href="/issues/issue-run#review-report-report-a"');
    expect(html).toContain('href="/issues/issue-run#review-report-report-b"');
    expect(html).toContain('href="/issues/issue-run#delegate-review"');
    expect(html).toContain('href="/issues/issue-run#review-history"');
    expect(html).toContain("Reviewers disagree");
  });

  it("renders the bulk interruption warning from selected shared #409 evidence (#414)", () => {
    const queuedItem = makeItem({
      id: "issue-bulk",
      identifier: "OJ-10",
      title: "Bulk interrupted review",
      latestAttempt: makeAttempt({
        dispatchId: "dispatch-q",
        state: "queued",
        acceptedAt: null,
      }),
      interruption: makeInterruption({
        issueId: "issue-bulk",
        attempt: {
          dispatchId: "dispatch-q",
          dispatchAttemptId: "attempt-q",
          state: "queued",
          visitId: "visit-1",
          requestedByHumanId: "human-1",
          target: null,
        },
        warning: "A queued review will be cancelled by accepting this issue.",
      }),
    });
    const plainItem = makeItem({ id: "issue-plain", identifier: "OJ-11" });

    expect(
      getSelectedInterruptedItems([queuedItem, plainItem], new Set(["issue-bulk", "issue-plain"])),
    ).toEqual([queuedItem]);
    expect(getSelectedInterruptedItems([queuedItem, plainItem], new Set(["issue-plain"]))).toEqual(
      [],
    );

    const html = renderToStaticMarkup(
      <ReviewQueueBulkInterruptionWarning items={[queuedItem, plainItem]} />,
    );
    expect(html).toContain('data-review-bulk-interruption=""');
    expect(html).toContain('data-review-bulk-interruption-item="issue-bulk"');
    expect(html).not.toContain('data-review-bulk-interruption-item="issue-plain"');
    expect(html).toContain("Accepting selected issues will cancel their active reviews.");
    expect(html).toContain("OJ-10 · Bulk interrupted review");
    expect(html).toContain('data-review-interruption="queued"');
    expect(html).toContain("A queued review will be cancelled by accepting this issue.");
    expect(renderToStaticMarkup(<ReviewQueueBulkInterruptionWarning items={[plainItem]} />)).toBe(
      "",
    );
  });

  it("warns in SendBackDialog before interrupting an active review (#414)", () => {
    const item = makeItem({
      id: "issue-send-back",
      identifier: "OJ-12",
      interruption: makeInterruption({
        issueId: "issue-send-back",
        attempt: {
          dispatchId: "dispatch-sb",
          dispatchAttemptId: "attempt-sb",
          state: "uncertain",
          visitId: "visit-1",
          requestedByHumanId: "human-1",
          target: null,
        },
      }),
      latestAttempt: makeAttempt({ dispatchId: "dispatch-sb", state: "uncertain" }),
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <SendBackDialog
          isOpen
          onOpenChange={() => {}}
          issue={{ id: item.id, projectId: item.projectId, identifier: item.identifier }}
          agentName={item.actor?.displayName ?? item.assignee?.displayName}
          expectedReview={{ visitId: "visit-1", target: null, attemptId: "attempt-sb" }}
          interruption={item.interruption}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-review-interruption="uncertain"');
    expect(html).toContain('data-review-interruption-dispatch="dispatch-sb"');
    expect(html).toContain("A review attempt is uncertain. Acting now will cancel it.");
    expect(html).toContain("Send back and cancel review");
  });
});
