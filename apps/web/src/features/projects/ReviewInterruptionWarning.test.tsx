import type { ReviewInterruption } from "@orrery/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ReviewInterruptionWarning,
  reviewInterruptionMessage,
} from "./ReviewInterruptionWarning.tsx";

function interruption(
  state: "queued" | "running" | "uncertain",
  warning: string | null = null,
): ReviewInterruption {
  return {
    issueId: "issue-1",
    visitId: "visit-1",
    attempt: {
      dispatchId: "dispatch-1",
      dispatchAttemptId: "attempt-1",
      state,
      visitId: "visit-1",
      requestedByHumanId: "human-1",
      target: {
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
      },
    },
    warning,
  };
}

describe("ReviewInterruptionWarning (#409)", () => {
  it("renders the server warning and attempt attributes", () => {
    const markup = renderToStaticMarkup(
      <ReviewInterruptionWarning
        interruption={interruption("running", "A review is running. Acting now will cancel it.")}
      />,
    );
    expect(markup).toContain("A review is in progress");
    expect(markup).toContain("A review is running. Acting now will cancel it.");
    expect(markup).toContain('data-review-interruption="running"');
    expect(markup).toContain('data-review-interruption-visit="visit-1"');
    expect(markup).toContain('data-review-interruption-dispatch="dispatch-1"');
    expect(markup).toContain('data-feedback-banner="warning"');
  });

  it("falls back to a state sentence and renders nothing without an attempt", () => {
    expect(reviewInterruptionMessage(interruption("queued"))).toContain("queued");
    expect(reviewInterruptionMessage(interruption("uncertain"))).toContain("uncertain");
    expect(reviewInterruptionMessage(null)).toBeNull();
    expect(
      renderToStaticMarkup(
        <ReviewInterruptionWarning
          interruption={{ issueId: "issue-1", visitId: "visit-1", attempt: null, warning: null }}
        />,
      ),
    ).toBe("");
  });
});
