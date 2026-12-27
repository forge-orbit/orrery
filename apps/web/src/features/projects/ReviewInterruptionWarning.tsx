import type { ReviewInterruption } from "@orrery/contract";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";

export function reviewInterruptionMessage(interruption: ReviewInterruption | null): string | null {
  if (interruption === null || interruption.attempt === null) return null;
  if (interruption.warning !== null && interruption.warning.trim() !== "") {
    return interruption.warning;
  }
  switch (interruption.attempt.state) {
    case "queued":
      return "A review is queued. Acting now will cancel it.";
    case "running":
      return "A review is running. Acting now will cancel it.";
    case "uncertain":
      return "A review attempt is uncertain. Acting now will cancel it.";
  }
  return null;
}

/**
 * Shared issue-level warning shown before a human interrupts an open review
 * attempt (#409). The server supplies the sentence; state and visit attributes
 * let pages and tests inspect which attempt is being interrupted.
 */
export function ReviewInterruptionWarning({
  interruption,
}: {
  interruption: ReviewInterruption | null;
}) {
  const message = reviewInterruptionMessage(interruption);
  if (interruption === null || interruption.attempt === null || message === null) return null;
  return (
    <FeedbackBanner
      status="warning"
      role="status"
      title="A review is in progress"
      description={message}
      data-review-interruption={interruption.attempt.state}
      data-review-interruption-visit={interruption.visitId ?? ""}
      data-review-interruption-dispatch={interruption.attempt.dispatchId}
    />
  );
}
