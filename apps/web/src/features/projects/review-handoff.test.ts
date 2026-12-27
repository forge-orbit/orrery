import type { IssueReviewHandoff, IssueReviewVisit } from "@orrery/contract";
import { describe, expect, it } from "vitest";
import { latestReviewVisit, summarizeReviewHandoff } from "./review-handoff.ts";

const BASE = "1234567890".repeat(4);
const HEAD = "abcdef1234".repeat(4);
const capturedAt = "2026-01-02T03:04:05.000Z";

const handoff = (overrides: Partial<IssueReviewHandoff>): IssueReviewHandoff => ({
  id: "handoff-1",
  state: "captured",
  reason: null,
  baseCommit: BASE,
  headCommit: HEAD,
  branchName: "orrery/abc-1-deadbeef",
  sourceDispatchId: "dispatch-1",
  sourceRunnerId: "runner-1",
  sourceRunnerName: "Laptop",
  sourceRunnerOwner: {
    humanId: "human-1",
    displayName: "owner@example.com",
    avatarUrl: null,
  },
  capturedAt,
  ...overrides,
});

const visit = (overrides: Partial<IssueReviewVisit>): IssueReviewVisit => ({
  id: "visit-1",
  issueId: "issue-1",
  sequence: 1,
  source: "handoff",
  enteredAt: capturedAt,
  exitedAt: null,
  exitReason: null,
  requirements: {
    id: "rev-1",
    issueId: "issue-1",
    revision: 1,
    title: "Title",
    body: "Body",
    createdAt: capturedAt,
    createdBy: null,
  },
  discussionBoundary: capturedAt,
  commentsBeforeBoundary: 0,
  newerComments: 0,
  latestCommentAt: null,
  requirementsChanged: false,
  handoff: handoff({}),
  ...overrides,
});

describe("review handoff summary (#405)", () => {
  it("shows the original base and final commit for a captured handoff", () => {
    const summary = summarizeReviewHandoff(handoff({}));
    expect(summary).toMatchObject({
      label: "Comparison captured",
      tone: "green",
      revisions: "1234567..abcdef1",
      source: "Captured from Laptop.",
    });
    expect(summary.description).toContain("Original base 1234567");
    expect(summary.description).toContain("final commit abcdef1");
    expect(summary.description).toContain("cannot write to Git");
  });

  it("shows Awaiting commit and directs the runner owner for a dirty handoff", () => {
    const summary = summarizeReviewHandoff(
      handoff({
        state: "awaiting_commit",
        headCommit: null,
        branchName: "orrery/abc-1-deadbeef",
      }),
    );
    expect(summary).toMatchObject({
      label: "Awaiting commit",
      tone: "orange",
      title: "Awaiting commit",
    });
    expect(summary.description).toContain("Uncommitted work remains");
    expect(summary.description).toContain("orrery/abc-1-deadbeef");
    expect(summary.description).toContain("owner@example.com");
    expect(summary.description).toContain("send the issue back");
    expect(summary.description).toContain("never commits or pushes");
  });

  it("distinguishes early exits, capture failures and no-commit handoffs", () => {
    const ended = summarizeReviewHandoff(
      handoff({ state: "manual", reason: "session_ended", baseCommit: null, headCommit: null }),
    );
    const failed = summarizeReviewHandoff(
      handoff({
        state: "manual",
        reason: "capture_failed",
        baseCommit: null,
        headCommit: null,
      }),
    );
    const empty = summarizeReviewHandoff(
      handoff({ state: "manual", reason: "no_commit", baseCommit: null, headCommit: null }),
    );
    expect(ended.label).toBe("Manual selection");
    expect(ended.description).toContain("ended its session before");
    expect(failed.description).toContain("could not capture");
    expect(failed.description).toContain("preserved");
    expect(empty.description).toContain("no new commit");
    expect(failed.description).not.toBe(empty.description);
    for (const summary of [ended, failed, empty]) {
      expect(summary.description).toContain("Select the base and head revisions manually");
    }
  });

  it("explains manual selection for a historical handoff visit without a comparison", () => {
    const summary = summarizeReviewHandoff(null);
    expect(summary).toMatchObject({ label: "Manual selection", tone: "gray" });
    expect(summary.description).toContain("No comparison was captured");
  });

  it("does not blame a runner when a non-dispatch session ended", () => {
    const summary = summarizeReviewHandoff(
      handoff({
        state: "manual",
        reason: "session_ended",
        baseCommit: null,
        headCommit: null,
        sourceRunnerId: null,
        sourceRunnerName: null,
      }),
    );
    expect(summary.description).toContain("session ended before a runner captured");
    expect(summary.description).not.toContain("agent ended its session");
  });

  it("prefers the open visit over an older historical visit", () => {
    const open = visit({ id: "open", sequence: 2 });
    const closed = visit({ id: "closed", sequence: 1, exitedAt: capturedAt, exitReason: "moved" });
    expect(latestReviewVisit([closed, open])?.id).toBe("open");
    expect(latestReviewVisit([closed])?.id).toBe("closed");
    expect(latestReviewVisit([])).toBeNull();
  });
});
