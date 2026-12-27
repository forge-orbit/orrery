import { describe, expect, it } from "vitest";
import type { ReviewReport, ReviewReportStatus } from "@orrery/contract";
import { RunnerRequestError } from "./client.ts";
import { publishReviewReport } from "./review-publish.ts";

const report: ReviewReport = {
  id: "report-1",
  issueId: "issue-1",
  dispatchId: "dispatch-1",
  workSessionId: "session-1",
  snapshot: {
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    reviewVisitId: "visit-1",
    reviewVisitSequence: 1,
    requirementsRevisionId: "rev-1",
    requirementsRevision: 1,
    requirementsTitle: "Title",
    requirementsBody: "Body",
    discussionCutoffAt: "2026-01-01T00:00:00.000Z",
  },
  mode: "inspect",
  checkIds: [],
  recommendation: "request_changes",
  summary: "Summary",
  limitations: ["Tests not run"],
  findings: [
    {
      id: "f1",
      severity: "major",
      evidence: "Evidence",
      suggestedAction: "Action",
      path: "src/file.ts",
      line: 1,
      link: "#review-report-1-finding-f1",
    },
  ],
  reviewer: { agentId: "agent-1", name: "Reviewer", harness: "h", model: "m" },
  observedChecks: [],
  observedCheckRun: null,
  runnerChecksReported: false,
  testsNotRun: true,
  missingContent: ["Tests not run"],
  submittedAt: "2026-01-01T00:00:00.000Z",
};

function status(partial: Partial<ReviewReportStatus>): ReviewReportStatus {
  return {
    dispatchId: "dispatch-1",
    issueId: "issue-1",
    state: "running",
    terminationReason: null,
    report: null,
    ...partial,
  };
}

describe("review report publication reconciliation (#411)", () => {
  it("publishes once when the reply arrives", async () => {
    let submits = 0;
    let statusCalls = 0;
    const outcome = await publishReviewReport({
      submit: async () => {
        submits += 1;
        return report;
      },
      status: async () => {
        statusCalls += 1;
        return status({ state: "reported", report });
      },
      signal: new AbortController().signal,
      write: () => {},
    });
    expect(outcome).toEqual({ kind: "reported", report });
    expect(submits).toBe(1);
    expect(statusCalls).toBe(0);
  });

  it("reconciles a lost acknowledgment through runner status without resubmitting", async () => {
    let submits = 0;
    let statusCalls = 0;
    const outcome = await publishReviewReport({
      submit: async () => {
        submits += 1;
        throw new RunnerRequestError(401, "invalid_credential", "revoked after publication");
      },
      status: async () => {
        statusCalls += 1;
        return status({ state: "reported", report });
      },
      signal: new AbortController().signal,
      write: () => {},
      retryDelayMs: 1,
    });
    expect(outcome).toEqual({ kind: "reported", report });
    expect(submits).toBe(1);
    expect(statusCalls).toBe(1);
  });

  it("returns an ended attempt when status shows cancellation or failure", async () => {
    const states = await Promise.all(
      (["cancelled", "failed", "expired"] as const).map(async (state) => {
        const outcome = await publishReviewReport({
          submit: async () => {
            throw new Error("network down");
          },
          status: async () => status({ state, terminationReason: state }),
          signal: new AbortController().signal,
          write: () => {},
          retryDelayMs: 1,
        });
        return outcome.kind === "ended" ? outcome.status.state : outcome.kind;
      }),
    );
    expect(states).toEqual(["cancelled", "failed", "expired"]);
  });

  it("rejects an invalid payload without retrying or reconciling", async () => {
    let statusCalls = 0;
    const outcome = await publishReviewReport({
      submit: async () => {
        throw new RunnerRequestError(400, "validation_failed", "invalid findings");
      },
      status: async () => {
        statusCalls += 1;
        return status({ state: "running" });
      },
      signal: new AbortController().signal,
      write: () => {},
      retryDelayMs: 1,
    });
    expect(outcome.kind).toBe("rejected");
    expect(statusCalls).toBe(0);
  });

  it("retries when the status still reports running and stops when aborted", async () => {
    let submits = 0;
    let statusCalls = 0;
    const controller = new AbortController();
    const outcome = await publishReviewReport({
      submit: async () => {
        submits += 1;
        if (submits === 2) controller.abort();
        throw new Error("gateway timeout");
      },
      status: async () => {
        statusCalls += 1;
        return status({ state: "running" });
      },
      signal: controller.signal,
      write: () => {},
      retryDelayMs: 1,
      maxAttempts: 5,
    });
    expect(outcome).toEqual({ kind: "aborted" });
    expect(submits).toBe(2);
    expect(statusCalls).toBe(2);
  });

  it("handles a duplicate reply by checking reported status first", async () => {
    const outcome = await publishReviewReport({
      submit: async () => {
        throw new RunnerRequestError(401, "invalid_credential", "token revoked");
      },
      status: async () => status({ state: "reported", report }),
      signal: new AbortController().signal,
      write: () => {},
    });
    expect(outcome.kind).toBe("reported");
  });
});
