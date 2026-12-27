import type { ReviewFinding, ReviewReport } from "@orrery/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewFindingPicker } from "./ReviewFindingPicker.tsx";
const freshness = {
  state: "current" as const,
  reasons: [],
  sameVisit: true,
  comparisonChanged: false,
  requirementsChanged: false,
  newerDiscussion: false,
  newerCommentCount: 0,
};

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
  findings: [],
  reviewer: { agentId: "agent-a", name: "Reviewer bot", harness: "claude", model: "sonnet" },
  observedChecks: [],
  observedCheckRun: null,
  runnerChecksReported: false,
  testsNotRun: true,
  missingContent: [],
  submittedAt: "2026-12-27T11:00:00.000Z",
  ...overrides,
});

const finding = (overrides: Partial<ReviewFinding> = {}): ReviewFinding => ({
  id: "blocker-1",
  severity: "blocker",
  evidence: "The report path drops the snapshot.",
  suggestedAction: "Freeze the snapshot in the report row.",
  path: "apps/server/review.ts",
  line: 12,
  link: "#review-report-a-finding-blocker-1",
  ...overrides,
});

describe("ReviewFindingPicker (#412)", () => {
  it("renders selectable findings grouped by report with stable links", () => {
    const html = renderToStaticMarkup(
      <ReviewFindingPicker
        assessments={[{ report: report({ findings: [finding()] }), freshness }]}
        body=""
        onChange={() => {}}
      />,
    );
    expect(html).toContain("Review findings");
    expect(html).toContain("Insert a finding");
    expect(html).toContain('data-review-report-findings="report-a"');
    expect(html).toContain('data-review-finding-option="report-a:blocker-1"');
    expect(html).toContain('data-review-finding-link="#review-report-a-finding-blocker-1"');
    expect(html).toContain("blocker-1 · blocker");
    expect(html).toContain("apps/server/review.ts:12");
    expect(html).toContain("Reviewer bot");
    expect(html).toContain("Visit #2");
    expect(html).toContain("Request changes");
    expect(html).toContain("The report path drops the snapshot.");
    expect(html).toContain("Suggested action: Freeze the snapshot in the report row.");
  });

  it("renders nothing when no report has findings", () => {
    const html = renderToStaticMarkup(
      <ReviewFindingPicker
        assessments={[{ report: report({ findings: [] }), freshness }]}
        body=""
        onChange={() => {}}
      />,
    );
    expect(html).toBe("");
  });

  it("hides earlier reports behind an explicit toggle and marks inserted findings", () => {
    const outdatedFreshness = {
      state: "outdated" as const,
      reasons: ["requirements_changed" as const],
      sameVisit: true,
      comparisonChanged: false,
      requirementsChanged: true,
      newerDiscussion: false,
      newerCommentCount: 0,
    };
    const f = finding();
    const html = renderToStaticMarkup(
      <ReviewFindingPicker
        assessments={[
          { report: report({ id: "report-current", findings: [f] }), freshness },
          {
            report: report({
              id: "report-old",
              findings: [finding({ id: "old-1", link: "#review-report-old-finding-old-1" })],
            }),
            freshness: outdatedFreshness,
          },
        ]}
        body={`Already quoted ${f.link}`}
        onChange={() => {}}
      />,
    );
    expect(html).toContain("Show earlier reports (1)");
    expect(html).not.toContain('data-review-report-findings="report-old"');
    expect(html).toContain("Inserted blocker-1 · blocker");
  });
});
