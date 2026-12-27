import type { ReviewFinding, ReviewReport } from "@orrery/contract";
import { describe, expect, it } from "vitest";
import {
  appendReviewFindingQuote,
  formatReviewFindingQuote,
  removeReviewFindingQuote,
  reviewFindingQuoteFits,
  reviewFindingSelectionKey,
  toggleReviewFindingQuote,
} from "./review-findings.ts";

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
  missingContent: ["Tests not run: inspection mode does not execute repository code."],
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

describe("review finding quotes (#412)", () => {
  it("formats a finding with its stable report-local link, location and reviewer", () => {
    const quote = formatReviewFindingQuote(report(), finding());
    expect(quote).toContain("[blocker-1](#review-report-a-finding-blocker-1)");
    expect(quote).toContain("blocker");
    expect(quote).toContain("apps/server/review.ts:12");
    expect(quote).toContain("Reviewer bot");
    expect(quote).toContain("visit 2");
    expect(quote).not.toContain("visit #");
    expect(quote).toContain("The report path drops the snapshot.");
    expect(quote).toContain("Suggested action: Freeze the snapshot in the report row.");

    const otherReportQuote = formatReviewFindingQuote(
      report({ id: "report-b" }),
      finding({ link: "#review-report-b-finding-blocker-1" }),
    );
    expect(otherReportQuote).toContain("[blocker-1](#review-report-b-finding-blocker-1)");
    expect(otherReportQuote).not.toContain("#review-report-a-finding-blocker-1");
  });

  it("omits a missing path and line without leaving placeholder text", () => {
    const quote = formatReviewFindingQuote(report(), finding({ path: undefined, line: undefined }));
    expect(quote).not.toContain("undefined");
    expect(quote).not.toContain(" at ");
    expect(quote).toContain("The report path drops the snapshot.");
  });

  it("appends, deduplicates and removes quotes while preserving editable feedback", () => {
    const quote = formatReviewFindingQuote(report(), finding());
    expect(appendReviewFindingQuote("", quote)).toBe(quote);
    const withLead = appendReviewFindingQuote("Please fix these.", quote);
    expect(withLead).toBe(`Please fix these.\n\n${quote}`);
    expect(appendReviewFindingQuote(withLead, quote)).toBe(withLead);
    expect(removeReviewFindingQuote(withLead, quote)).toBe("Please fix these.");
    expect(removeReviewFindingQuote(quote, quote)).toBe("");

    const middle = `Intro.\n\n${quote}\n\nClosing note.`;
    expect(removeReviewFindingQuote(middle, quote)).toBe("Intro.\n\nClosing note.");

    const edited = withLead.replace("drops", "loses");
    expect(removeReviewFindingQuote(edited, quote)).toBe(edited);
  });

  it("toggles a finding quote and keeps selection keys report-local", () => {
    const quote = formatReviewFindingQuote(report(), finding());
    expect(toggleReviewFindingQuote("", report(), finding(), true)).toBe(quote);
    expect(toggleReviewFindingQuote(quote, report(), finding(), false)).toBe("");
    const edited = quote.replace("drops", "loses");
    expect(toggleReviewFindingQuote(edited, report(), finding(), true)).toBe(edited);
    expect(reviewFindingSelectionKey("report-a", "blocker-1")).toBe("report-a:blocker-1");
    expect(reviewFindingSelectionKey("report-b", "blocker-1")).toBe("report-b:blocker-1");
  });

  it("checks whether appending a quote stays within the feedback limit", () => {
    const quote = formatReviewFindingQuote(report(), finding());
    expect(reviewFindingQuoteFits("", quote, quote.length)).toBe(true);
    expect(reviewFindingQuoteFits("", quote, quote.length - 1)).toBe(false);
    expect(
      reviewFindingQuoteFits("Existing note.", quote, "Existing note.".length + 2 + quote.length),
    ).toBe(true);
  });
});
