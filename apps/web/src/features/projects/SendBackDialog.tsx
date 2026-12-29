import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { useToast } from "@astryxdesign/core/Toast";
import {
  expectedReviewFor,
  MAX_SEND_BACK_BODY_LENGTH,
  type ExpectedReview,
  type Issue,
  type IssueDetail,
  type ReviewInterruption,
} from "@orrery/contract";
import { useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { useState } from "react";
import { ApiProblemError, problemMessage } from "../../lib/api.ts";
import { invalidateIssueReviewQueries } from "../../lib/review-query-keys.ts";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { OverlayDialog, OverlayDialogActions } from "../../lib/index.ts";
import { SendBackFindings } from "../review-reports/index.ts";
import { sendBackIssue } from "./commands.ts";
import {
  invalidateProjectReadyWork,
  invalidateReviewQueueForProject,
  issueActivityQuery,
  issueCommentsQuery,
  issueQuery,
  issuesQuery,
  projectActivityQuery,
  projectQuery,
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

function expectedReviewKey(expected: ExpectedReview | undefined): string {
  if (expected === undefined) return "undefined";
  return JSON.stringify([
    expected.visitId,
    expected.attemptId,
    expected.target?.baseSha ?? null,
    expected.target?.headSha ?? null,
  ]);
}

export interface SendBackConflictState {
  interruption: ReviewInterruption;
  seenExpectedKey: string;
}

/**
 * Keep warning, submit button label, and submitted `expectedReview` derived
 * from the same source: a fresh `409 review_conflict` stays authoritative
 * until the parent delivers a newer `expectedReview` snapshot.
 */
export function resolveSendBackReviewState(input: {
  expectedReview: ExpectedReview | undefined;
  interruption: ReviewInterruption | null | undefined;
  conflict: SendBackConflictState | null;
}): {
  interruption: ReviewInterruption | null;
  expectedReview: ExpectedReview | undefined;
  hasOpenAttempt: boolean;
} {
  const { expectedReview, interruption, conflict } = input;
  if (conflict !== null && expectedReviewKey(expectedReview) === conflict.seenExpectedKey) {
    return {
      interruption: conflict.interruption,
      expectedReview: expectedReviewFor(conflict.interruption.visitId, conflict.interruption),
      hasOpenAttempt: conflict.interruption.attempt !== null,
    };
  }
  const activeInterruption = interruption ?? null;
  return {
    interruption: activeInterruption,
    expectedReview,
    hasOpenAttempt: activeInterruption?.attempt != null || expectedReview?.attemptId != null,
  };
}

export interface SendBackDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  issue: Pick<Issue, "id" | "projectId" | "identifier">;
  /** Optional workspace id for targeted review-queue and project-list invalidation. */
  workspaceId?: string | undefined;
  /** Optional agent or recipient name referenced in the helper subtitle. */
  agentName?: string | undefined;
  /** Fences this send-back against a changed review (#409). */
  expectedReview?: ExpectedReview | undefined;
  /** Current open review attempt warning shown before interrupting it (#409/#412). */
  interruption?: ReviewInterruption | null | undefined;
  /**
   * Called once after the server accepts the send-back, outside mutation error handling
   * and before invalidation refetches. When supplied, the caller owns closing and focus.
   */
  onSuccess?: ((issue: Issue) => void) | undefined;
  /** Called when the server rejects with a stale `409 review_conflict`. */
  onConflict?: ((interruption: ReviewInterruption | null) => void) | undefined;
}

/**
 * Centered atomic send-back dialog calling `POST /api/issues/{issueId}/send-back` (#310).
 * Shared by Issue Detail, Command Palette, and the Review queue (#440).
 * Transitions the issue from `review` to `todo` together with a required feedback comment,
 * guards dirty drafts with `OverlayDialog`'s inline discard confirmation bar, and surfaces
 * RFC 9457 Problem errors inline.
 */
export function SendBackDialog({
  isOpen,
  onOpenChange,
  issue,
  workspaceId,
  agentName,
  expectedReview,
  interruption,
  onSuccess,
  onConflict,
}: SendBackDialogProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [body, setBody] = useState("");
  const [conflict, setConflict] = useState<SendBackConflictState | null>(null);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const formId = `send-back-issue-form-${issue.id}`;
  const trimmed = body.trim();
  const isDirty = trimmed.length > 0;
  const isOverLimit = body.length > MAX_SEND_BACK_BODY_LENGTH;
  const reviewState = resolveSendBackReviewState({ expectedReview, interruption, conflict });
  const activeInterruption = reviewState.interruption;
  const effectiveExpectedReview = reviewState.expectedReview;
  const hasOpenAttempt = reviewState.hasOpenAttempt;

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      setBody("");
      setConflict(null);
      setError(undefined);
    }
    onOpenChange(nextOpen);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || effectiveExpectedReview === undefined) return;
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
    let updated: Issue;
    try {
      updated = await sendBackIssue(issue.id, {
        body: trimmed,
        expectedReview: effectiveExpectedReview,
      });
    } catch (cause) {
      const isConflict = cause instanceof ApiProblemError && cause.code === "review_conflict";
      if (isConflict) {
        const current = reviewConflictInterruption(cause);
        if (current !== null) {
          setConflict({
            interruption: current,
            seenExpectedKey: expectedReviewKey(expectedReview),
          });
        }
        onConflict?.(current);
      }
      const msg = problemMessage(cause, "Could not send the issue back.");
      setError(msg);
      toast({ body: msg, type: "error" });
      if (isConflict) {
        // Keep conflict state visible until the dialog closes, succeeds,
        // or the parent delivers a newer expectedReview snapshot so a failed
        // or stale refetch never clears the interruption warning.
        await Promise.allSettled([
          queryClient.invalidateQueries({ queryKey: issueQuery(issue.id).queryKey }),
          invalidateIssueReviewQueries(queryClient, issue.id),
          invalidateReviewQueueForProject(queryClient, issue.projectId, workspaceId),
        ]);
      }
      setSubmitting(false);
      return;
    }

    try {
      queryClient.setQueryData<IssueDetail>(issueQuery(issue.id).queryKey, (old) =>
        old === undefined ? old : { ...old, ...updated },
      );
      setBody("");
      setConflict(null);
      setError(undefined);
      toast({ body: `Sent ${issue.identifier} back to Todo.` });
      if (onSuccess !== undefined) {
        onSuccess(updated);
      } else {
        onOpenChange(false);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issueQuery(issue.id).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueCommentsQuery(issue.id).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueActivityQuery(issue.id).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectQuery(issue.projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: ["projects", issue.projectId, "telemetry"] }),
        queryClient.invalidateQueries({ queryKey: issuesQuery(issue.projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(issue.projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: ["my-work"] }),
        ...(workspaceId === undefined
          ? []
          : [queryClient.invalidateQueries({ queryKey: ["workspaces", workspaceId, "projects"] })]),
        invalidateProjectReadyWork(queryClient, issue.projectId),
        invalidateReviewQueueForProject(queryClient, issue.projectId, workspaceId),
        invalidateIssueReviewQueries(queryClient, issue.id),
      ]);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <OverlayDialog
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!submitting) handleOpenChange(open);
      }}
      purpose="form"
      title={`Send ${issue.identifier} back for changes`}
      subtitle={sendBackDialogSubtitle(agentName)}
      width="38rem"
      isDirty={isDirty}
      discardTitle="Discard send-back feedback?"
      discardDescription="Your feedback comment has not been submitted yet."
      contentLabel="Send back issue form"
      footer={
        <OverlayDialogActions
          confirmLabel={hasOpenAttempt ? "Send back and cancel review" : "Send back"}
          confirmType="submit"
          confirmForm={formId}
          isConfirmLoading={submitting}
          isConfirmDisabled={
            effectiveExpectedReview === undefined || submitting || trimmed === "" || isOverLimit
          }
        />
      }
    >
      <form id={formId} onSubmit={(event) => void onSubmit(event)} data-send-back-form="">
        <FormLayout>
          {activeInterruption !== null && (
            <ReviewInterruptionWarning interruption={activeInterruption} />
          )}
          {effectiveExpectedReview === undefined && (
            <Text role="status">Waiting for review status. Your draft will stay here.</Text>
          )}
          {isOpen && (
            <SendBackFindings
              issueId={issue.id}
              body={body}
              onChange={setBody}
              isDisabled={submitting}
            />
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
            hasAutoFocus
            htmlMaxLength={MAX_SEND_BACK_BODY_LENGTH}
            rows={8}
            placeholder="e.g. Dark mode screenshot is clipped at bottom…"
            description="Posted as a comment as this issue moves from Review back to Todo."
            width="100%"
            isDisabled={submitting}
            {...(error !== undefined ? { status: { type: "error" as const } } : {})}
          />
          <Text type="supporting" size="xsm" color={isOverLimit ? "primary" : "secondary"}>
            {`${body.length.toLocaleString("en-US")} / ${MAX_SEND_BACK_BODY_LENGTH.toLocaleString("en-US")} characters`}
          </Text>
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
