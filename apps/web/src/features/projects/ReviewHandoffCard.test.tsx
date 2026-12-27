import type { IssueReviewHandoff, IssueReviewVisit } from "@orrery/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewHandoffCard } from "./ReviewHandoffCard.tsx";

const capturedAt = "2026-01-02T03:04:05.000Z";

const handoff = (overrides: Partial<IssueReviewHandoff>): IssueReviewHandoff => ({
  id: "handoff-1",
  state: "awaiting_commit",
  reason: null,
  baseCommit: "1234567890".repeat(4),
  headCommit: null,
  branchName: "orrery/abc-1-deadbeef",
  sourceDispatchId: null,
  sourceRunnerId: null,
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
  sequence: 3,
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

describe("ReviewHandoffCard (#405)", () => {
  it("renders Awaiting commit with the source runner owner direction", () => {
    const markup = renderToStaticMarkup(<ReviewHandoffCard issueId="issue-1" visit={visit({})} />);
    expect(markup).toContain("Awaiting commit");
    expect(markup).toContain("owner@example.com");
    expect(markup).toContain("send the issue back");
    expect(markup).toContain("Visit #3");
    expect(markup).toContain('data-review-handoff="awaiting_commit"');
  });

  it("renders manual selection when a visit has no captured comparison", () => {
    const markup = renderToStaticMarkup(
      <ReviewHandoffCard
        issueId="issue-1"
        visit={visit({ source: "manual", handoff: null, sequence: 1 })}
      />,
    );
    expect(markup).toContain("Manual selection needed");
    expect(markup).toContain("No comparison was captured for this visit");
    expect(markup).toContain('data-review-handoff="manual"');
  });
});
