import type { ExpectedReview, ReviewInterruption, ReviewReport } from "@orrery/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiProblemError } from "../../lib/api.ts";
import { issueReviewStatusQueryKey } from "../../lib/review-query-keys.ts";
import {
  resolveSendBackReviewState,
  SendBackDialog,
  reviewConflictInterruption,
} from "./SendBackDialog.tsx";

const report = (overrides: Partial<ReviewReport> = {}): ReviewReport => ({
  id: "report-a",
  issueId: "issue-1",
  dispatchId: "dispatch-a",
  workSessionId: "session-a",
  snapshot: {
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    reviewVisitId: "visit-a",
    reviewVisitSequence: 2,
    requirementsRevisionId: "rev-a",
    requirementsRevision: 3,
    requirementsTitle: "Quote findings",
    requirementsBody: "Body",
    discussionCutoffAt: "2026-12-27T10:00:00.000Z",
  },
  mode: "inspect",
  checkIds: [],
  recommendation: "request_changes",
  summary: "Summary",
  limitations: [],
  findings: [
    {
      id: "blocker-1",
      severity: "blocker",
      evidence: "The report path drops the snapshot.",
      suggestedAction: "Freeze the snapshot in the report row.",
      path: "apps/server/review.ts",
      line: 12,
      link: "#review-report-a-finding-blocker-1",
    },
  ],
  reviewer: { agentId: "agent-a", name: "Reviewer bot", harness: "claude", model: "sonnet" },
  observedChecks: [],
  observedCheckRun: null,
  runnerChecksReported: false,
  testsNotRun: true,
  missingContent: [],
  submittedAt: "2026-12-27T11:00:00.000Z",
  ...overrides,
});

const runningInterruption: ReviewInterruption = {
  issueId: "issue-1",
  visitId: "visit-a",
  attempt: {
    dispatchId: "dispatch-a",
    dispatchAttemptId: "attempt-a",
    state: "running",
    visitId: "visit-a",
    requestedByHumanId: "human-1",
    target: { baseSha: "a".repeat(40), headSha: "b".repeat(40) },
  },
  warning: "A review is running. Acting now will cancel it.",
};

function renderDialog(
  reports: readonly ReviewReport[],
  options: {
    interruption?: ReviewInterruption | null;
    agentName?: string;
    expectedReview?: ExpectedReview | undefined;
  } = {},
): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData([...issueReviewStatusQueryKey("issue-1"), "live"], {
    reports: reports.map((item) => ({ report: item, freshness: { state: "current" } })),
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SendBackDialog
        isOpen
        onOpenChange={() => {}}
        issue={{ id: "issue-1", projectId: "project-1", identifier: "OR-412" }}
        agentName={options.agentName}
        expectedReview={options.expectedReview}
        interruption={options.interruption}
      />
    </QueryClientProvider>,
  );
}

describe("SendBackDialog findings and interruption (#412)", () => {
  it("shows selectable review findings and the interruption warning inside the dialog", () => {
    const html = renderDialog([report({})], { interruption: runningInterruption });
    expect(html).toContain("Feedback");
    expect(html).toContain("Review findings");
    expect(html).toContain('data-review-finding-option="report-a:blocker-1"');
    expect(html).toContain('data-review-finding-link="#review-report-a-finding-blocker-1"');
    expect(html).toContain("blocker-1 · blocker");
    expect(html).toContain("apps/server/review.ts:12");
    expect(html).toContain('data-review-interruption="running"');
    expect(html).toContain("A review is running. Acting now will cancel it.");
  });

  it("keeps the existing editable free-text feedback when there are no findings", () => {
    const html = renderDialog([], {
      interruption: null,
      expectedReview: { visitId: "visit-a", target: null, attemptId: null },
    });
    expect(html).toContain("Feedback");
    expect(html).toContain("data-send-back-form");
    expect(html).toContain("0 / 20,000 characters");
    expect(html).toContain(">Send back<");
    expect(html).not.toContain("Waiting for review status. Your draft will stay here.");
    expect(html).not.toContain("Review findings");
    expect(html).not.toContain("data-review-interruption");
  });

  it("shows waiting status when expectedReview is unavailable and uses cancel label for an open attempt", () => {
    const waitingHtml = renderDialog([], { interruption: null, expectedReview: undefined });
    expect(waitingHtml).toContain("Waiting for review status. Your draft will stay here.");

    const interruptHtml = renderDialog([], {
      agentName: "Claude Code",
      expectedReview: { visitId: "visit-a", target: null, attemptId: null },
      interruption: runningInterruption,
    });
    expect(interruptHtml).toContain(
      "Tell Claude Code what needs to change before this issue moves back to Todo.",
    );
    expect(interruptHtml).toContain("Send back and cancel review");
  });

  it("extracts the current interruption from a review conflict Problem", () => {
    const error = new ApiProblemError({
      type: "urn:orrery:problem:review_conflict",
      title: "The review changed before this action. Refresh the issue and try again.",
      status: 409,
      code: "review_conflict",
      detail: "The review changed before this action. Refresh and try again.",
      errors: [
        {
          pointer: "/expectedReview",
          detail: "The review visit, target or open attempt no longer matches.",
        },
      ],
      review: {
        issueId: "issue-1",
        expected: null,
        current: runningInterruption,
      },
    });
    expect(reviewConflictInterruption(error)).toEqual(runningInterruption);
    expect(reviewConflictInterruption(new Error("not a conflict"))).toBeNull();
  });

  it("derives warning, label, and expectedReview atomically after a 409 review_conflict until props advance", () => {
    const initialExpected = { visitId: "visit-a", target: null, attemptId: null };
    const conflict = {
      interruption: runningInterruption,
      seenExpectedKey: JSON.stringify(["visit-a", null, null, null]),
    };

    // Before the parent refetch lands, immediate retry uses the conflict's attempt.
    const duringRefetch = resolveSendBackReviewState({
      expectedReview: initialExpected,
      interruption: null,
      conflict,
    });
    expect(duringRefetch).toEqual({
      interruption: runningInterruption,
      expectedReview: {
        visitId: "visit-a",
        attemptId: "dispatch-a",
        target: { baseSha: "a".repeat(40), headSha: "b".repeat(40) },
      },
      hasOpenAttempt: true,
    });

    // Once the parent delivers a newer snapshot (e.g. attempt ended), all fields switch together.
    const afterPoll = resolveSendBackReviewState({
      expectedReview: { visitId: "visit-b", target: null, attemptId: null },
      interruption: null,
      conflict,
    });
    expect(afterPoll).toEqual({
      interruption: null,
      expectedReview: { visitId: "visit-b", target: null, attemptId: null },
      hasOpenAttempt: false,
    });
  });
});
