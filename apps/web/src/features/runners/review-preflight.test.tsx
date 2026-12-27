import type { ReviewPreflight, ReviewPreflightStateResponse } from "@orrery/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewPreflightForm } from "./ReviewPreflightCard.tsx";
import {
  reviewPreflightFileLine,
  reviewPreflightIsCurrent,
  reviewPreflightPairLine,
  reviewPreflightSourceLabel,
  reviewPreflightSummaryLine,
  reviewPreflightTruncationNote,
  reviewPreflightVisibleFiles,
  summarizeReviewPreflight,
} from "./review-preflight.ts";

const nowIso = "2026-12-27T10:00:00.000Z";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

function renderForm(node: ReactNode): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function preflight(overrides: Partial<ReviewPreflight> = {}): ReviewPreflight {
  return {
    id: "pf-1",
    issueId: "issue-1",
    runnerId: "runner-1",
    runnerDisplayName: "Laptop",
    reviewVisitId: "visit-1",
    requirementsRevisionId: "rev-1",
    source: "manual",
    state: "resolved",
    baseInput: "main",
    headInput: "feature",
    baseCommit: BASE,
    headCommit: HEAD,
    fileCount: 2,
    additions: 7,
    deletions: 3,
    files: [
      { path: "src/a.txt", status: "modified", additions: 5, deletions: 1, binary: false },
      { path: "src/b.bin", status: "added", additions: 2, deletions: 2, binary: true },
    ],
    filesTruncated: false,
    failureReason: null,
    failureSide: null,
    failureMessage: null,
    createdAt: nowIso,
    resolvedAt: nowIso,
    confirmation: null,
    ...overrides,
  };
}

function state(
  overrides: Partial<ReviewPreflightStateResponse> = {},
): ReviewPreflightStateResponse {
  return {
    issueId: "issue-1",
    openVisit: {
      id: "visit-1",
      sequence: 2,
      requirementsRevisionId: "rev-1",
      currentRequirementsRevisionId: "rev-1",
      requirementsChanged: false,
    },
    eligibility: { eligible: true, reasons: [] },
    runners: [
      {
        id: "runner-1",
        displayName: "Laptop",
        agentId: "agent-1",
        agentName: "Claude",
        presence: "online",
        eligible: true,
        reasons: [],
      },
    ],
    preflights: [],
    verificationEnabled: false,
    ...overrides,
  };
}

describe("review preflight summaries (#407)", () => {
  it("summarizes pending, failed, resolved and confirmed preflights", () => {
    expect(
      summarizeReviewPreflight(
        preflight({
          state: "pending",
          baseCommit: null,
          headCommit: null,
          fileCount: null,
          additions: null,
          deletions: null,
          files: [],
        }),
      ),
    ).toMatchObject({
      label: "Pending",
      tone: "orange",
    });
    expect(
      summarizeReviewPreflight(
        preflight({
          state: "failed",
          baseCommit: null,
          headCommit: null,
          fileCount: null,
          additions: null,
          deletions: null,
          files: [],
          failureReason: "target_not_found",
          failureSide: "head",
          failureMessage: "The head revision is not in this Runner's checkout.",
        }),
      ),
    ).toMatchObject({
      label: "Not resolved",
      tone: "red",
      description: "The head revision is not in this Runner's checkout.",
    });
    expect(summarizeReviewPreflight(preflight())).toMatchObject({
      label: "Resolved",
      tone: "green",
    });
    expect(
      summarizeReviewPreflight(
        preflight({
          confirmation: {
            id: "conf-1",
            preflightId: "pf-1",
            issueId: "issue-1",
            runnerId: "runner-1",
            reviewVisitId: "visit-1",
            requirementsRevisionId: "rev-1",
            baseCommit: BASE,
            headCommit: HEAD,
            confirmedByHumanId: "human-1",
            createdAt: nowIso,
          },
        }),
      ),
    ).toMatchObject({ label: "Confirmed", tone: "green" });
  });

  it("formats the exact pair, file count, file lines and truncation", () => {
    const resolved = preflight();
    expect(reviewPreflightSummaryLine(resolved)).toBe("2 changed files · +7 −3");
    expect(
      reviewPreflightSummaryLine(preflight({ fileCount: 1, additions: 1, deletions: 0 })),
    ).toBe("1 changed file · +1 −0");
    expect(reviewPreflightFileLine(resolved.files[0]!)).toBe("M src/a.txt +5 −1");
    expect(reviewPreflightFileLine(resolved.files[1]!)).toBe("A src/b.bin binary");
    expect(
      reviewPreflightFileLine({
        path: "new.ts",
        previousPath: "old.ts",
        status: "renamed",
        additions: 2,
        deletions: 1,
        binary: false,
      }),
    ).toBe("R old.ts → new.ts +2 −1");
    expect(reviewPreflightPairLine(resolved)).toBe(`${BASE}..${HEAD}`);
    expect(
      reviewPreflightPairLine(preflight({ state: "pending", baseCommit: null, headCommit: null })),
    ).toBe("main → feature");
    expect(reviewPreflightSourceLabel(preflight())).toBe("Selected revisions");
    expect(reviewPreflightSourceLabel(preflight({ source: "handoff" }))).toBe("Captured handoff");
    expect(reviewPreflightTruncationNote(preflight({ fileCount: 250, filesTruncated: true }))).toBe(
      "Showing the first 2 of 250 changed files.",
    );
    expect(reviewPreflightTruncationNote(resolved)).toBeNull();
    const visible = reviewPreflightVisibleFiles(
      Array.from({ length: 8 }, (_, index) => ({
        path: `file-${index}.txt`,
        status: "added" as const,
        additions: 1,
        deletions: 0,
        binary: false,
      })),
    );
    expect(visible.visible).toHaveLength(6);
    expect(visible.remaining).toBe(2);
  });

  it("treats a preview bound to the latest revision in its visit as current", () => {
    const base = state();
    expect(reviewPreflightIsCurrent(preflight(), base)).toBe(true);
    expect(reviewPreflightIsCurrent(preflight({ requirementsRevisionId: "rev-0" }), base)).toBe(
      false,
    );
    expect(reviewPreflightIsCurrent(preflight({ reviewVisitId: "visit-0" }), base)).toBe(false);
    expect(reviewPreflightIsCurrent(preflight(), state({ openVisit: null }))).toBe(false);
    expect(
      reviewPreflightIsCurrent(
        preflight(),
        state({
          openVisit: {
            id: "visit-1",
            sequence: 2,
            requirementsRevisionId: "rev-1",
            currentRequirementsRevisionId: "rev-2",
            requirementsChanged: true,
          },
        }),
      ),
    ).toBe(false);
  });
});

describe("ReviewPreflightForm (#407)", () => {
  it("renders the eligible preview form with manual revisions and a runner selector", () => {
    const markup = renderForm(
      <ReviewPreflightForm issueId="issue-1" state={state()} hasCapturedHandoff={false} />,
    );
    expect(markup).toContain("Review comparison");
    expect(markup).toContain('data-review-preflight="eligible"');
    expect(markup).toContain("Base revision");
    expect(markup).toContain("Head revision");
    expect(markup).toContain("Preview comparison");
    expect(markup).toContain("Laptop · online");
    expect(markup).not.toContain("data-review-preflight-reasons");
  });

  it("offers captured handoff and manual targets when a handoff was captured", () => {
    const markup = renderForm(
      <ReviewPreflightForm issueId="issue-1" state={state()} hasCapturedHandoff={true} />,
    );
    expect(markup).toContain("Captured handoff");
    expect(markup).toContain("Choose revisions");
    expect(markup).toContain("captured handoff pair");
  });

  it("explains every ineligibility reason instead of showing an action", () => {
    const markup = renderForm(
      <ReviewPreflightForm
        issueId="issue-1"
        state={state({
          eligibility: {
            eligible: false,
            reasons: [
              {
                code: "review_unavailable",
                message: "Review delegation is not enabled on this installation yet.",
              },
              { code: "not_assignee", message: "Only the issue's assignee can request it." },
            ],
          },
          runners: [
            {
              id: "runner-1",
              displayName: "Old Laptop",
              agentId: "agent-1",
              agentName: "Claude",
              presence: "online",
              eligible: false,
              reasons: [{ code: "review_support_missing", message: "Upgrade the Runner." }],
            },
          ],
        })}
      />,
    );
    expect(markup).toContain('data-review-preflight="ineligible"');
    expect(markup).toContain("Review delegation is not enabled");
    expect(markup).toContain("Only the issue&#x27;s assignee");
    expect(markup).toContain("Upgrade the Runner.");
    expect(markup).toContain("Preview comparison");
  });

  it("renders a resolved pair with file summary and a confirm action", () => {
    const markup = renderForm(
      <ReviewPreflightForm issueId="issue-1" state={state({ preflights: [preflight()] })} />,
    );
    expect(markup).toContain(`data-review-preflight-item="pf-1"`);
    expect(markup).toContain(`${BASE}..${HEAD}`);
    expect(markup).toContain("2 changed files · +7 −3");
    expect(markup).toContain("M src/a.txt +5 −1");
    expect(markup).toContain("A src/b.bin binary");
    expect(markup).toContain("Confirm comparison");
    expect(markup).toContain('data-review-preflight-confirm="pf-1"');
  });

  it("shows the confirmed state and hides confirmation from an ineligible viewer", () => {
    const confirmedMarkup = renderForm(
      <ReviewPreflightForm
        issueId="issue-1"
        state={state({
          preflights: [
            preflight({
              confirmation: {
                id: "conf-1",
                preflightId: "pf-1",
                issueId: "issue-1",
                runnerId: "runner-1",
                reviewVisitId: "visit-1",
                requirementsRevisionId: "rev-1",
                baseCommit: BASE,
                headCommit: HEAD,
                confirmedByHumanId: "human-1",
                createdAt: nowIso,
              },
            }),
          ],
        })}
      />,
    );
    expect(confirmedMarkup).toContain('data-review-preflight-confirmed="conf-1"');
    expect(confirmedMarkup).toContain("Confirmed");
    expect(confirmedMarkup).not.toContain("Confirm comparison");

    const hiddenMarkup = renderForm(
      <ReviewPreflightForm
        issueId="issue-1"
        state={state({
          eligibility: {
            eligible: false,
            reasons: [{ code: "not_assignee", message: "Only the assignee can confirm it." }],
          },
          preflights: [preflight({ confirmation: null })],
        })}
      />,
    );
    expect(hiddenMarkup).toContain("Only the assignee can confirm it.");
    expect(hiddenMarkup).not.toContain("data-review-preflight-confirmed");
    expect(hiddenMarkup).toContain('data-review-preflight-confirm="pf-1"');
  });

  it("keeps an old preview confirmable only after a fresh preview against the latest revision", () => {
    const old = preflight({ id: "pf-old", requirementsRevisionId: "rev-1" });
    const fresh = preflight({ id: "pf-new", requirementsRevisionId: "rev-2" });
    const markup = renderForm(
      <ReviewPreflightForm
        issueId="issue-1"
        state={state({
          openVisit: {
            id: "visit-1",
            sequence: 2,
            requirementsRevisionId: "rev-1",
            currentRequirementsRevisionId: "rev-2",
            requirementsChanged: true,
          },
          preflights: [old, fresh],
        })}
      />,
    );
    expect(markup).toContain("The issue requirements changed during this Review visit.");
    expect(markup).toContain('data-review-preflight-item="pf-old"');
    expect(markup).toContain('data-review-preflight-item="pf-new"');
    expect(markup).toContain('data-review-preflight-current="false"');
    expect(markup).toContain('data-review-preflight-current="true"');
    expect(markup).toContain(
      "The issue requirements changed after this preview. Preview the comparison again to confirm against the latest requirements.",
    );
    const oldButton = markup.match(/<button[^>]*data-review-preflight-confirm="pf-old"[^>]*>/)?.[0];
    const freshButton = markup.match(
      /<button[^>]*data-review-preflight-confirm="pf-new"[^>]*>/,
    )?.[0];
    expect(oldButton).toContain("disabled");
    expect(freshButton).toBeDefined();
    expect(freshButton).not.toContain("disabled");
  });

  it("renders a failed preflight with its stable failure message", () => {
    const markup = renderForm(
      <ReviewPreflightForm
        issueId="issue-1"
        state={state({
          preflights: [
            preflight({
              state: "failed",
              baseCommit: null,
              headCommit: null,
              fileCount: null,
              additions: null,
              deletions: null,
              files: [],
              failureReason: "base_not_ancestor",
              failureSide: null,
              failureMessage: "The base commit is not an ancestor of the head commit.",
            }),
          ],
        })}
      />,
    );
    expect(markup).toContain('data-review-preflight-status="failed"');
    expect(markup).toContain("The base commit is not an ancestor of the head commit.");
    expect(markup).not.toContain("data-review-preflight-confirm");
  });

  it("distinguishes previously confirmed previews after requirements change", () => {
    const markup = renderForm(
      <ReviewPreflightForm
        issueId="issue-1"
        state={state({
          openVisit: {
            id: "visit-1",
            sequence: 2,
            requirementsRevisionId: "rev-2",
            currentRequirementsRevisionId: "rev-2",
            requirementsChanged: true,
          },
          preflights: [
            preflight({
              id: "pf-old-confirmed",
              requirementsRevisionId: "rev-1",
              confirmation: {
                id: "conf-old",
                preflightId: "pf-old-confirmed",
                issueId: "issue-1",
                runnerId: "runner-1",
                reviewVisitId: "visit-1",
                requirementsRevisionId: "rev-1",
                baseCommit: BASE,
                headCommit: HEAD,
                confirmedByHumanId: "human-1",
                createdAt: nowIso,
              },
            }),
          ],
        })}
      />,
    );
    expect(markup).toContain("Previously confirmed");
    expect(markup).toContain("Outdated");
    expect(markup).toContain('data-review-preflight-previously-confirmed="conf-old"');
    expect(markup).not.toContain('data-review-preflight-confirmed="conf-old"');
    expect(markup).not.toContain("data-review-preflight-confirm=");
  });
});
