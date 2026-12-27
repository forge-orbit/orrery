import { describe, expect, it } from "vitest";
import type { ReviewCheckOutcome, ReviewInstructionContext } from "@orrery/contract";
import { buildReviewPrompt, parseReviewReportText } from "./review-prompt.ts";
import type { ResolvedReviewTarget } from "./review-git.ts";

const context: ReviewInstructionContext = {
  issueId: "issue-1",
  reviewVisitId: "visit-1",
  reviewVisitSequence: 2,
  requirementsRevisionId: "rev-1",
  requirementsRevision: 3,
  requirementsTitle: "Harden the token boundary",
  requirementsBody: "Reject revoked credentials.\nKeep existing users working.",
  discussionCutoffAt: "2026-01-02T03:04:05.000Z",
  discussionTotal: 2,
  discussion: [
    {
      id: "c1",
      authorName: "Ada",
      body: "Remember the legacy path.",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "c2",
      authorName: "Grace",
      body: "Keep the diff small.",
      createdAt: "2026-01-02T00:00:00.000Z",
    },
  ],
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  mode: "inspect",
  checkIds: [],
  catalogRevision: null,
  handoff: {
    state: "captured",
    reason: null,
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    branchName: "feature",
    sourceDispatchId: "dispatch-1",
  },
  implementation: {
    agentId: "agent-1",
    agentName: "Builder",
    harness: "opencode",
    model: "model-a",
  },
};

const target: ResolvedReviewTarget = {
  base: { ref: "main", commit: "a".repeat(40) },
  head: { ref: "feature", commit: "b".repeat(40) },
  files: [
    {
      path: "src/auth.ts",
      status: "modified",
      additions: 3,
      deletions: 1,
      binary: false,
    },
  ],
  fileCount: 1,
  additions: 3,
  deletions: 1,
  diff: "diff --git a/src/auth.ts b/src/auth.ts\n",
  diffTruncated: false,
};

describe("review prompt and report parsing (#411)", () => {
  it("includes requirements, bounded discussion, handoff, implementation and pinned target", () => {
    const prompt = buildReviewPrompt(context, target);
    expect(prompt).toContain("Requirements (revision 3): Harden the token boundary");
    expect(prompt).toContain("Reject revoked credentials.");
    expect(prompt).toContain("[Ada]");
    expect(prompt).toContain("Remember the legacy path.");
    expect(prompt).toContain("Captured handoff: state=captured");
    expect(prompt).toContain("branch=feature");
    expect(prompt).toContain(
      "Implementation surface: agent=Builder harness=opencode model=model-a",
    );
    expect(prompt).toContain(`- Base commit: ${"a".repeat(40)}`);
    expect(prompt).toContain(`- Head commit: ${"b".repeat(40)}`);
    expect(prompt).toContain("Changed files: 1 (+3/-1)");
    expect(prompt).toContain("modified src/auth.ts");
    expect(prompt).toContain("Tests not run");
    expect(prompt).toContain("review_read_diff");
    expect(prompt).toContain("request_changes");
    expect(prompt).not.toContain("Review report");
  });

  it("never includes earlier reports or implementation conversation fields", () => {
    const prompt = buildReviewPrompt(
      { ...context, discussion: [], discussionTotal: 0, handoff: null, implementation: null },
      target,
    );
    expect(prompt).toContain("Captured handoff: none");
    expect(prompt).toContain("(no discussion before the boundary)");
    expect(prompt).not.toMatch(/earlier report|implementation conversation/i);
    expect(prompt).not.toContain("transcript");
  });

  it("builds a verify prompt with approved checks and trusted outcomes kept separate", () => {
    const verifyContext: ReviewInstructionContext = {
      ...context,
      mode: "verify",
      checkIds: ["unit", "services"],
      catalogRevision: "a".repeat(64),
    };
    const outcomes: ReviewCheckOutcome[] = [
      {
        id: "unit",
        label: "Unit tests",
        status: "passed",
        durationMs: 12,
        timedOut: false,
        outputExceeded: false,
        processLimitExceeded: false,
      },
      {
        id: "services",
        label: "Service integration tests",
        status: "skipped",
        durationMs: 0,
        timedOut: false,
        outputExceeded: false,
        processLimitExceeded: false,
        skipReason: "service_unavailable",
      },
    ];
    const prompt = buildReviewPrompt(verifyContext, target, {
      backend: "bubblewrap",
      network: "isolated",
      outcomes,
    });
    expect(prompt).toContain("Mode: verify with tests");
    expect(prompt).not.toContain("Mode: verify with tests. This is a tool-only inspection");
    expect(prompt).toContain("owner-approved checks");
    expect(prompt).toContain("you cannot add, change or rerun checks");
    expect(prompt).toContain("Trusted Runner check observations");
    expect(prompt).toContain("Sandbox: backend=bubblewrap network=isolated");
    expect(prompt).toContain("unit (Unit tests): passed");
    expect(prompt).toContain("services (Service integration tests): skipped (service_unavailable)");
    expect(prompt).toContain("Do not claim any tests beyond those outcomes");
    expect(prompt).not.toContain("Tests not run");
    expect(prompt).not.toContain("undefined");

    const unavailable = buildReviewPrompt(verifyContext, target);
    expect(unavailable).toContain("(no check outcomes were available)");
  });

  it("parses a fenced JSON report and ignores surrounding prose", () => {
    const report = {
      recommendation: "request_changes",
      summary: "One boundary is missing.",
      limitations: ["Tests not run"],
      findings: [
        {
          id: "missing-check",
          severity: "major",
          evidence: "The guard is absent.",
          suggestedAction: "Add the guard.",
          path: "src/auth.ts",
          line: 12,
        },
      ],
    };
    const parsed = parseReviewReportText(
      `Here is my report.\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n`,
    );
    expect(parsed).toEqual(report);
  });

  it("parses a bare JSON report and rejects invalid invariants or prose", () => {
    const valid = {
      recommendation: "inconclusive",
      summary: "Cannot tell without the missing file.",
      limitations: ["Tests not run", "Missing deployment config"],
      findings: [],
    };
    expect(parseReviewReportText(JSON.stringify(valid))).toEqual(valid);
    expect(
      parseReviewReportText(
        JSON.stringify({
          recommendation: "request_changes",
          summary: "No findings attached.",
          limitations: [],
          findings: [],
        }),
      ),
    ).toBeUndefined();
    expect(parseReviewReportText("I think it looks fine.")).toBeUndefined();
  });
});
