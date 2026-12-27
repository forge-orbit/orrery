import { useState } from "react";
import { Text } from "@astryxdesign/core/Text";
import { Stack } from "@astryxdesign/core/Stack";
import { OverlayDialog, OverlayDialogActions } from "../../lib/Overlay.tsx";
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

interface ReviewDecision {
  title: string;
  action: string;
  affected: string[];
  proceed: () => Promise<void>;
}

/** Retain the original mutation closure, including its expected review, across polls. */
export function useReviewDecision() {
  const [pending, setPending] = useState<ReviewDecision | null>(null);
  function request(decision: ReviewDecision) {
    if (decision.affected.length === 0) void decision.proceed();
    else setPending(decision);
  }
  const dialog =
    pending === null ? null : (
      <OverlayDialog
        isOpen
        purpose="form"
        title={pending.title}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
        footer={
          <OverlayDialogActions
            confirmVariant="destructive"
            confirmLabel={pending.action}
            onConfirm={() => {
              setPending(null);
              void pending.proceed();
            }}
          />
        }
      >
        <Stack gap={2} data-review-decision="">
          <Text>
            {pending.affected.length === 1
              ? "This will cancel one review before it can report."
              : "This will cancel " + pending.affected.length + " reviews before they can report."}
          </Text>
          {pending.affected.map((label) => (
            <Text key={label} weight="semibold">
              {label}
            </Text>
          ))}
          <Text type="supporting">Completed reports stay in review history.</Text>
        </Stack>
      </OverlayDialog>
    );
  return { request, dialog };
}
