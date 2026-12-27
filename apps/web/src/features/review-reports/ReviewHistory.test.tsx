import { Link as AstryxLink } from "@astryxdesign/core/Link";
import type {
  IssueReviewStatus,
  ReviewAttempt,
  ReviewReport,
  ReviewReportAssessment,
  ReviewReportFreshness,
} from "@orrery/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ReviewHistoryView } from "./ReviewHistory.tsx";

vi.mock("../../lib/Link.tsx", () => ({
  Link: ({
    to,
    params,
    search,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => {
    const href = to.replace(/\$([a-zA-Z]+)/g, (_, key: string) => params?.[key] ?? `$${key}`);
    const query = search === undefined ? "" : `?${new URLSearchParams(search).toString()}`;
    const dataAttrs = Object.fromEntries(
      Object.entries(rest).filter(([key]) => key.startsWith("data-")),
    );
    return (
      <AstryxLink as="a" href={`${href}${query}`} {...dataAttrs}>
        {children}
      </AstryxLink>
    );
  },
}));

const base = "a".repeat(40);
const head = "b".repeat(40);
const submittedAt = "2026-01-02T03:04:05.000Z";

const makeReport = (overrides: Partial<ReviewReport> = {}): ReviewReport => {
  const mode = overrides.mode ?? "inspect";
  const observedChecks = overrides.observedChecks ?? [];
  const runnerChecksReported = overrides.runnerChecksReported ?? observedChecks.length > 0;
  const missingContent =
    overrides.missingContent ??
    (mode === "inspect"
      ? ["Tests not run: inspection mode does not execute repository code."]
      : observedChecks.length === 0
        ? ["No runner-observed check results were reported."]
        : []);
  return {
    id: "report-1",
    issueId: "issue-1",
    dispatchId: "dispatch-1",
    workSessionId: "session-1",
    snapshot: {
      baseSha: base,
      headSha: head,
      reviewVisitId: "visit-1",
      reviewVisitSequence: 1,
      requirementsRevisionId: "rev-1",
      requirementsRevision: 1,
      requirementsTitle: "Title",
      requirementsBody: "Requirements body",
      discussionCutoffAt: submittedAt,
    },
    mode,
    checkIds: overrides.checkIds ?? [],
    recommendation: "recommend_approval",
    summary: "Assessment summary.",
    limitations: [],
    findings: [],
    reviewer: {
      agentId: "agent-1",
      name: "Reviewer bot",
      harness: "claude",
      model: "sonnet",
    },
    observedChecks,
    observedCheckRun: overrides.observedCheckRun ?? null,
    runnerChecksReported,
    testsNotRun: mode === "inspect",
    missingContent,
    submittedAt,
    ...overrides,
  };
};

const makeFreshness = (overrides: Partial<ReviewReportFreshness> = {}): ReviewReportFreshness => ({
  state: "current",
  reasons: [],
  sameVisit: true,
  comparisonChanged: false,
  requirementsChanged: false,
  newerDiscussion: false,
  newerCommentCount: 0,
  ...overrides,
});

const makeAssessment = (
  report: ReviewReport,
  freshness: Partial<ReviewReportFreshness> = {},
): ReviewReportAssessment => ({ report, freshness: makeFreshness(freshness) });

const makeAttempt = (overrides: Partial<ReviewAttempt> = {}): ReviewAttempt => ({
  dispatchId: "dispatch-2",
  issueId: "issue-1",
  runnerId: "runner-1",
  workSessionId: "session-2",
  state: "reported",
  terminationReason: null,
  recommendation: "request_changes",
  reportId: "report-2",
  agentId: "agent-1",
  baseSha: base,
  headSha: head,
  reviewVisitId: "visit-1",
  requirementsRevisionId: "rev-1",
  mode: "inspect",
  checkIds: [],
  catalogRevision: null,
  queuedAt: submittedAt,
  acceptedAt: submittedAt,
  endedAt: submittedAt,
  ...overrides,
});

const makeStatus = (overrides: Partial<IssueReviewStatus> = {}): IssueReviewStatus => ({
  issueId: "issue-1",
  currentRequirements: { id: "rev-1", revision: 1 },
  openVisit: {
    id: "visit-1",
    sequence: 1,
    requirementsRevisionId: "rev-1",
    discussionBoundary: submittedAt,
  },
  currentComparison: { baseSha: base, headSha: head, source: "attempt" },
  reports: [],
  latestAttempt: null,
  reviewersDisagree: false,
  ...overrides,
});

describe("ReviewHistoryView (#413)", () => {
  it("renders opposing current recommendations together with a disagreement flag", () => {
    const approval = makeAssessment(
      makeReport({ id: "report-approval", dispatchId: "dispatch-1" }),
      { newerDiscussion: true, newerCommentCount: 1 },
    );
    const changes = makeAssessment(
      makeReport({
        id: "report-changes",
        dispatchId: "dispatch-2",
        recommendation: "request_changes",
        findings: [
          {
            id: "blocker-1",
            severity: "blocker",
            evidence: "Missing guard.",
            suggestedAction: "Add the guard.",
            path: "src/app.ts",
            line: 4,
            link: "#review-report-changes-finding-blocker-1",
          },
        ],
      }),
    );
    const status = makeStatus({
      reports: [changes, approval],
      latestAttempt: makeAttempt({
        reportId: "report-changes",
        dispatchId: "dispatch-2",
      }),
      reviewersDisagree: true,
    });
    const markup = renderToStaticMarkup(<ReviewHistoryView status={status} />);
    expect(markup).toContain("Review history");
    expect(markup).toContain('id="review-history"');
    expect(markup).toContain('id="review-report-report-approval"');
    expect(markup).toContain("Reviewers disagree");
    expect(markup).toContain(
      "Current reviewers disagree: approval and change requests are both recorded",
    );
    expect(markup).toContain("Current reports · 2");
    expect(markup).toContain("Recommend approval");
    expect(markup).toContain("Request changes");
    expect(markup).toContain("Newer discussion: 1 comment");
    expect(markup).toContain("Latest attempt");
    expect(markup).toContain('data-review-report-assessment="report-approval"');
    expect(markup).toContain('data-review-report-assessment="report-changes"');
    expect(markup).toContain('data-review-report-freshness="current"');
    expect(markup).toContain('data-review-latest-attempt="reported"');
    expect(markup).toContain('data-review-disagreement="true"');
    expect(markup).not.toContain("Historical reports");
    expect(markup).not.toContain("Outdated reports");
  });

  it("separates outdated reasons, historical evidence and a failed latest attempt", () => {
    const outdated = makeAssessment(
      makeReport({
        id: "report-outdated",
        dispatchId: "dispatch-1",
        recommendation: "recommend_approval",
      }),
      {
        state: "outdated",
        reasons: ["comparison_changed", "requirements_changed"],
        comparisonChanged: true,
        requirementsChanged: true,
        newerDiscussion: true,
        newerCommentCount: 2,
      },
    );
    const historical = makeAssessment(
      makeReport({
        id: "report-historical",
        dispatchId: "dispatch-0",
        recommendation: "request_changes",
        findings: [
          {
            id: "blocker-1",
            severity: "blocker",
            evidence: "Old evidence.",
            suggestedAction: "Fix it.",
            link: "#review-report-historical-finding-blocker-1",
          },
        ],
        snapshot: {
          ...makeReport().snapshot,
          reviewVisitSequence: 1,
        },
      }),
      {
        state: "historical",
        reasons: ["earlier_visit"],
        sameVisit: false,
      },
    );
    const status = makeStatus({
      currentRequirements: { id: "rev-5", revision: 5 },
      reports: [outdated, historical],
      latestAttempt: makeAttempt({
        state: "failed",
        recommendation: null,
        reportId: null,
        terminationReason: "failed",
        dispatchId: "dispatch-latest",
      }),
      reviewersDisagree: false,
    });
    const markup = renderToStaticMarkup(<ReviewHistoryView status={status} />);
    expect(markup).toContain("Outdated reports · 1");
    expect(markup).toContain("Historical reports · 1");
    expect(markup).toContain(
      "Requirements changed after this report; the issue is now at revision #5.",
    );
    expect(markup).toContain("Selected comparison changed to aaaaaaa..bbbbbbb after this report.");
    expect(markup).toContain("Newer discussion: 2 comments");
    expect(markup).toContain("Earlier Review visit #1.");
    expect(markup).toContain('data-review-report-freshness="outdated"');
    expect(markup).toContain('data-review-report-freshness="historical"');
    expect(markup).toContain("Recommend approval");
    expect(markup).toContain("Request changes");
    expect(markup).toContain("Latest attempt");
    expect(markup).toContain("Failed without a report");
    expect(markup).toContain('data-review-latest-attempt="failed"');
    expect(markup).toContain('data-review-disagreement="false"');
    expect(markup).not.toContain("Reviewers disagree");
    expect(markup).not.toContain("Current reports");
  });

  it("keeps an empty history with the latest attempt visible", () => {
    const status = makeStatus({
      latestAttempt: makeAttempt({
        state: "queued",
        recommendation: null,
        reportId: null,
        acceptedAt: null,
        endedAt: null,
      }),
    });
    const markup = renderToStaticMarkup(<ReviewHistoryView status={status} workspaceId="ws-1" />);
    expect(markup).toContain("No review reports yet.");
    expect(markup).toContain("Latest attempt");
    expect(markup).toContain("Queued");
    expect(markup).toContain('data-review-latest-attempt="queued"');
    expect(markup).toContain('data-review-attempt-link="dispatch-2"');
    expect(markup).toContain(
      'href="/live/runner-1/dispatch-2?issueId=issue-1&amp;workspaceId=ws-1"',
    );
    expect(markup).toContain("Open live progress");
    expect(markup).toContain('data-review-history-empty=""');
  });

  it("links terminal latest attempts to attempt replay", () => {
    const status = makeStatus({
      latestAttempt: makeAttempt({
        state: "failed",
        recommendation: null,
        reportId: null,
        terminationReason: "failed",
        runnerId: "runner-9",
        dispatchId: "dispatch-9",
      }),
    });
    const markup = renderToStaticMarkup(<ReviewHistoryView status={status} />);
    expect(markup).toContain('data-review-attempt-link="dispatch-9"');
    expect(markup).toContain('href="/live/runner-9/dispatch-9?issueId=issue-1"');
    expect(markup).toContain("View attempt");
  });
});
