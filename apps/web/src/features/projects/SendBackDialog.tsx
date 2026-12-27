import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { useToast } from "@astryxdesign/core/Toast";
import {
  MAX_SEND_BACK_BODY_LENGTH,
  type ExpectedReview,
  type Issue,
  type IssueDetail,
  type ReviewFinding,
  type ReviewInterruption,
  type ReviewReport,
} from "@orrery/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { useState } from "react";
import { ApiProblemError, problemMessage } from "../../lib/api.ts";
import { invalidateIssueReviewQueries } from "../../lib/review-query-keys.ts";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { OverlayDialog, OverlayDialogActions } from "../../lib/index.ts";
import {
  formatReviewFindingQuote,
  ReviewFindingPicker,
  reviewFindingQuoteFits,
  reviewFindingSelectionKey,
  reviewReportsQuery,
  toggleReviewFindingQuote,
} from "../review-reports/index.ts";
import { sendBackIssue } from "./commands.ts";
import {
  invalidateProjectReadyWork,
  invalidateReviewQueueForProject,
  issueActivityQuery,
  issueCommentsQuery,
  issueQuery,
  issuesQuery,
  projectActivityQuery,
} from "./queries.ts";
import { ReviewInterruptionWarning } from "./ReviewInterruptionWarning.tsx";

/**
 * Product-over-design subtitle for the atomic send-back dialog (ADR-0005):
 * sending a review issue back ALWAYS moves it to Todo, never In Progress.
 */
export function sendBackDialogSubtitle(agentName?: string): string {
  const trimmed = agentName?.trim() ?? "";
  if (trimmed !== "") {
    return `Tell ${trimmed} what needs to change before this issue moves back to Todo.`;
  }
  return "Explain what needs to change before this issue moves back to Todo.";
}

/** Extract the latest open-attempt warning from a stale `409 review_conflict`. */
export function reviewConflictInterruption(cause: unknown): ReviewInterruption | null {
  if (!(cause instanceof ApiProblemError) || cause.code !== "review_conflict") return null;
  return cause.problem.review?.current ?? null;
}

export interface SendBackDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  issue: Pick<Issue, "id" | "projectId" | "identifier">;
  /** Optional agent name referenced in the helper subtitle. */
  agentName?: string | undefined;
  /** Fences this send-back against a changed review (#409). */
  expectedReview?: ExpectedReview | undefined;
  /** Current open review attempt warning shown before interrupting it (#409/#412). */
  interruption?: ReviewInterruption | null | undefined;
}

/**
 * Centered atomic send-back dialog calling `POST /api/issues/{issueId}/send-back` (#310).
 * Transitions the issue from `review` to `todo` together with a required feedback comment,
 * guards dirty drafts with `OverlayDialog`'s inline discard confirmation bar, and surfaces
 * RFC 9457 Problem errors inline.
 */
export function SendBackDialog({
  isOpen,
  onOpenChange,
  issue,
  agentName,
  expectedReview,
  interruption,
}: SendBackDialogProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [body, setBody] = useState("");
  const [selectedFindingKeys, setSelectedFindingKeys] = useState<Set<string>>(() => new Set());
  const [conflictInterruption, setConflictInterruption] = useState<
    ReviewInterruption | null | undefined
  >(undefined);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const reportsQuery = useQuery({
    ...reviewReportsQuery(issue.id),
    enabled: isOpen,
  });

  const formId = `send-back-issue-form-${issue.id}`;
  const trimmed = body.trim();
  const isDirty = trimmed.length > 0;
  const isOverLimit = trimmed.length > MAX_SEND_BACK_BODY_LENGTH;
  const activeInterruption =
    conflictInterruption !== undefined ? conflictInterruption : (interruption ?? null);

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      setBody("");
      setSelectedFindingKeys(new Set());
      setConflictInterruption(undefined);
      setError(undefined);
    }
    onOpenChange(nextOpen);
  }

  function onToggleFinding(report: ReviewReport, finding: ReviewFinding, selected: boolean) {
    const key = reviewFindingSelectionKey(report.id, finding.id);
    if (selected) {
      const quote = formatReviewFindingQuote(report, finding);
      if (!reviewFindingQuoteFits(body, quote, MAX_SEND_BACK_BODY_LENGTH)) {
        setError(
          `Feedback is limited to ${MAX_SEND_BACK_BODY_LENGTH.toLocaleString("en-US")} characters.`,
        );
        return;
      }
    }
    setBody((current) => toggleReviewFindingQuote(current, report, finding, selected));
    setSelectedFindingKeys((current) => {
      const next = new Set(current);
      if (selected) next.add(key);
      else next.delete(key);
      return next;
    });
    if (error !== undefined) setError(undefined);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    if (trimmed === "") {
      setError("Write a comment explaining what should change.");
      return;
    }
    if (isOverLimit) {
      setError(
        `Keep feedback to ${MAX_SEND_BACK_BODY_LENGTH.toLocaleString("en-US")} characters or fewer.`,
      );
      return;
    }

    setSubmitting(true);
    setError(undefined);
    try {
      const updated = await sendBackIssue(issue.id, {
        body: trimmed,
        ...(expectedReview === undefined ? {} : { expectedReview }),
      });
      queryClient.setQueryData<IssueDetail>(issueQuery(issue.id).queryKey, (old) =>
        old === undefined ? old : { ...old, ...updated },
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issueQuery(issue.id).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueCommentsQuery(issue.id).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueActivityQuery(issue.id).queryKey }),
        queryClient.invalidateQueries({ queryKey: issuesQuery(issue.projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(issue.projectId).queryKey }),
        invalidateProjectReadyWork(queryClient, issue.projectId),
        invalidateReviewQueueForProject(queryClient, issue.projectId),
        invalidateIssueReviewQueries(queryClient, issue.id),
      ]);
      setBody("");
      setSelectedFindingKeys(new Set());
      setConflictInterruption(undefined);
      setError(undefined);
      onOpenChange(false);
      toast({ body: `Sent ${issue.identifier} back to Todo.` });
    } catch (cause) {
      const isConflict = cause instanceof ApiProblemError && cause.code === "review_conflict";
      if (isConflict) setConflictInterruption(reviewConflictInterruption(cause));
      const msg = problemMessage(cause, "Could not send the issue back.");
      setError(msg);
      toast({ body: msg, type: "error" });
      if (isConflict) {
        // Keep conflictInterruption visible until the dialog closes, succeeds,
        // or receives a newer conflict response so a failed or stale refetch
        // never clears the interruption warning.
        await Promise.allSettled([
          queryClient.invalidateQueries({ queryKey: issueQuery(issue.id).queryKey }),
          invalidateIssueReviewQueries(queryClient, issue.id),
          invalidateReviewQueueForProject(queryClient, issue.projectId),
        ]);
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <OverlayDialog
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      purpose="form"
      title={`Send ${issue.identifier} back for changes`}
      subtitle={sendBackDialogSubtitle(agentName)}
      width="30rem"
      isDirty={isDirty}
      discardTitle="Discard send-back feedback?"
      discardDescription="Your feedback comment has not been submitted yet."
      contentLabel="Send back issue form"
      footer={
        <OverlayDialogActions
          confirmLabel="Send back"
          confirmType="submit"
          confirmForm={formId}
          isConfirmLoading={submitting}
          isConfirmDisabled={submitting || trimmed === "" || isOverLimit}
        />
      }
    >
      <form id={formId} onSubmit={(event) => void onSubmit(event)} data-send-back-form="">
        <FormLayout>
          {activeInterruption !== null && (
            <ReviewInterruptionWarning interruption={activeInterruption} />
          )}
          {reportsQuery.data !== undefined && (
            <ReviewFindingPicker
              reports={reportsQuery.data}
              selectedKeys={selectedFindingKeys}
              onToggle={onToggleFinding}
              isDisabled={submitting}
            />
          )}
          {reportsQuery.isError && (
            <Text
              as="p"
              display="block"
              type="supporting"
              size="xsm"
              color="secondary"
              data-review-findings-error=""
            >
              Review findings could not be loaded. You can still write feedback below.
            </Text>
          )}
          <TextArea
            label="Feedback"
            id={`send-back-body-${issue.id}`}
            htmlName="body"
            value={body}
            onChange={(value) => {
              setBody(value);
              if (error !== undefined) setError(undefined);
            }}
            isRequired
            maxLength={MAX_SEND_BACK_BODY_LENGTH}
            htmlMaxLength={MAX_SEND_BACK_BODY_LENGTH}
            rows={5}
            placeholder="e.g. Dark mode screenshot is clipped at bottom…"
            description="Posted as a comment as this issue moves from Review back to Todo."
            width="100%"
            isDisabled={submitting}
            {...(error !== undefined ? { status: { type: "error" as const } } : {})}
          />
          {error !== undefined && (
            <FeedbackBanner
              status="error"
              role="alert"
              title="Could not send back issue"
              description={error}
            />
          )}
        </FormLayout>
      </form>
    </OverlayDialog>
  );
}
