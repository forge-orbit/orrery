import type { ReviewReport } from "@orrery/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewReportView } from "./ReviewReportView.tsx";

const submittedAt = "2026-01-02T03:04:05.000Z";
const sha = "a".repeat(40);
const head = "b".repeat(40);

const baseReport = (overrides: Partial<ReviewReport> = {}): ReviewReport => {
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
      baseSha: sha,
      headSha: head,
      reviewVisitId: "visit-1",
      reviewVisitSequence: 2,
      requirementsRevisionId: "rev-1",
      requirementsRevision: 3,
      requirementsTitle: "Fix the review flow",
      requirementsBody: "Body of requirements",
      discussionCutoffAt: submittedAt,
    },
    mode,
    checkIds: overrides.checkIds ?? [],
    recommendation: "request_changes",
    summary: "One blocker remains in the report path.",
    limitations: ["Could not run the full browser suite."],
    findings: [
      {
        id: "blocker-1",
        severity: "blocker",
        evidence: "The duplicate report replaces the stored row.",
        suggestedAction: "Reject the second publication.",
        path: "apps/server/src/features/review.ts",
        line: 42,
        link: "#review-report-1-finding-blocker-1",
      },
    ],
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

describe("ReviewReportView (#410)", () => {
  it("separates the reviewer assessment from tests and discloses inspection mode", () => {
    const markup = renderToStaticMarkup(<ReviewReportView report={baseReport({})} />);
    expect(markup).toContain("Review report");
    expect(markup).toContain("Request changes");
    expect(markup).toContain("Inspection");
    expect(markup).toContain("Tests not run");
    expect(markup).toContain("Inspection mode does not execute repository code");
    expect(markup).toContain("Reviewer findings");
    expect(markup).toContain("Reviewer bot");
    expect(markup).toContain("claude · sonnet");
    expect(markup).toContain("Tests not run: inspection mode does not execute repository code.");
    expect(markup).toContain('data-review-report-mode="inspect"');
    expect(markup).toContain('data-review-report-recommendation="request_changes"');
  });

  it("renders trusted runner-observed checks separately with skip reasons and missing disclosure", () => {
    const report = baseReport({
      id: "report-2",
      mode: "verify",
      recommendation: "inconclusive",
      limitations: ["Flaky integration suite."],
      findings: [],
      missingContent: ["2 runner-observed checks did not run."],
      observedChecks: [
        {
          id: "unit",
          label: "Unit tests",
          status: "passed",
          durationMs: 1200,
          timedOut: false,
          outputExceeded: false,
          processLimitExceeded: false,
        },
        {
          id: "e2e",
          label: "Browser tests",
          status: "skipped",
          durationMs: 0,
          timedOut: false,
          outputExceeded: false,
          processLimitExceeded: false,
          skipReason: "service_unavailable",
          detail: "Browser service did not start.",
        },
        {
          id: "soak",
          label: "Soak test",
          status: "unrun",
          durationMs: 0,
          timedOut: true,
          outputExceeded: false,
          processLimitExceeded: true,
        },
      ],
      runnerChecksReported: true,
    });
    const markup = renderToStaticMarkup(<ReviewReportView report={report} />);
    expect(markup).toContain("Verification");
    expect(markup).toContain("Runner-observed checks");
    expect(markup).toContain("Runner-observed checks: 1 passed, 1 skipped");
    expect(markup).not.toContain("Tests not run");
    expect(markup).toContain("Unit tests");
    expect(markup).toContain("1.20 s");
    expect(markup).toContain("Skip reason: service unavailable");
    expect(markup).toContain("Browser service did not start.");
    expect(markup).toContain("Timed out");
    expect(markup).toContain("Process limit");
    expect(markup).toContain("2 runner-observed checks did not run.");
    expect(markup).toContain("Flaky integration suite.");
    expect(markup).toContain("Inconclusive");
    expect(markup).toContain('data-review-check="e2e"');
  });

  it("links findings by a report-id-namespaced anchor and shows path and line", () => {
    const markup = renderToStaticMarkup(<ReviewReportView report={baseReport({})} />);
    expect(markup).toContain('id="review-report-report-1"');
    expect(markup).toContain('id="review-report-1-finding-blocker-1"');
    expect(markup).toContain('href="#review-report-1-finding-blocker-1"');
    expect(markup).toContain("apps/server/src/features/review.ts:42");
    expect(markup).toContain("Suggested action: Reject the second publication.");
    expect(markup).toContain("Visit #2");
    expect(markup).toContain("Requirements revision #3");
    expect(markup).toContain("Fix the review flow");
    expect(markup).toContain("Body of requirements");
    expect(markup).toContain("aaaaaaa..bbbbbbb");
  });

  it("keeps concurrent reports' finding anchors distinct", () => {
    const first = baseReport({
      id: "report-a",
      findings: [
        {
          ...baseReport({}).findings[0]!,
          link: "#review-report-a-finding-blocker-1",
        },
      ],
    });
    const second = baseReport({
      id: "report-b",
      findings: [
        {
          ...baseReport({}).findings[0]!,
          link: "#review-report-b-finding-blocker-1",
        },
      ],
    });
    const markup = renderToStaticMarkup(
      <>
        <ReviewReportView report={first} />
        <ReviewReportView report={second} />
      </>,
    );
    expect(markup).toContain('id="review-report-a-finding-blocker-1"');
    expect(markup).toContain('id="review-report-b-finding-blocker-1"');
    expect(markup).toContain('href="#review-report-a-finding-blocker-1"');
    expect(markup).toContain('href="#review-report-b-finding-blocker-1"');
  });

  it("shows no-observed-checks messaging for verify attempts without runner evidence", () => {
    const report = baseReport({
      mode: "verify",
      recommendation: "inconclusive",
      findings: [],
      limitations: ["No evidence available."],
      observedChecks: [],
      runnerChecksReported: false,
      missingContent: ["No runner-observed check results were reported."],
    });
    const markup = renderToStaticMarkup(<ReviewReportView report={report} />);
    expect(markup).toContain("No runner-observed checks reported");
    expect(markup).toContain(
      "The trusted runner did not report observed test results for this attempt.",
    );
    expect(markup).toContain("No runner-observed check results were reported.");
  });

  it("leads with coverage gaps and findings before observed checks and keeps freshness inside finding anchors", () => {
    const markup = renderToStaticMarkup(
      <ReviewReportView
        report={baseReport({
          missingContent: ["Service integration tests were skipped."],
        })}
        freshnessLabel="Outdated · Requirements changed"
      />,
    );
    const gapsIndex = markup.indexOf("Coverage gaps");
    const findingsIndex = markup.indexOf("data-review-report-findings=");
    const checksIndex = markup.indexOf("Runner-observed checks");
    const snapshotIndex = markup.indexOf("data-review-report-snapshot=");
    expect(gapsIndex).toBeGreaterThan(-1);
    expect(findingsIndex).toBeGreaterThan(gapsIndex);
    expect(checksIndex).toBeGreaterThan(findingsIndex);
    expect(snapshotIndex).toBeGreaterThan(checksIndex);
    expect(markup).toContain('data-review-finding-freshness=""');
    expect(markup).toContain("Outdated · Requirements changed");
  });
});
