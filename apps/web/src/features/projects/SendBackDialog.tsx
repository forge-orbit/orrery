import { FormLayout } from "@astryxdesign/core/FormLayout";
import { TextArea } from "@astryxdesign/core/TextArea";
import { useToast } from "@astryxdesign/core/Toast";
import type { ExpectedReview, Issue, IssueDetail } from "@orrery/contract";
import { useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { useState } from "react";
import { ApiProblemError } from "../../lib/api.ts";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { OverlayDialog, OverlayDialogActions } from "../../lib/index.ts";
import { sendBackIssue } from "./commands.ts";
import {
  invalidateProjectReadyWork,
  invalidateReviewQueueForProject,
  issueActivityQuery,
  issueCommentsQuery,
  issueQuery,
  issueReviewContextQuery,
  issuesQuery,
  projectActivityQuery,
} from "./queries.ts";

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

function problemMessage(cause: unknown): string {
  if (cause instanceof ApiProblemError) {
    return cause.message;
  }
  return cause instanceof Error ? cause.message : "Could not send the issue back.";
}

export interface SendBackDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  issue: Pick<Issue, "id" | "projectId" | "identifier">;
  /** Optional agent name referenced in the helper subtitle. */
  agentName?: string | undefined;
  /** Fences this send-back against a changed review (#409). */
  expectedReview?: ExpectedReview | undefined;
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
}: SendBackDialogProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [body, setBody] = useState("");
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  const formId = `send-back-issue-form-${issue.id}`;
  const trimmed = body.trim();
  const isDirty = trimmed.length > 0;

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      setBody("");
      setError(undefined);
    }
    onOpenChange(nextOpen);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    if (trimmed === "") {
      setError("Write a comment explaining what should change.");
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
      ]);
      setBody("");
      setError(undefined);
      onOpenChange(false);
      toast({ body: `Sent ${issue.identifier} back to Todo.` });
    } catch (cause) {
      if (cause instanceof ApiProblemError && cause.code === "review_conflict") {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: issueQuery(issue.id).queryKey }),
          queryClient.invalidateQueries({
            queryKey: issueReviewContextQuery(issue.id).queryKey,
          }),
          invalidateReviewQueueForProject(queryClient, issue.projectId),
        ]);
      }
      const msg = problemMessage(cause);
      setError(msg);
      toast({ body: msg, type: "error" });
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
          isConfirmDisabled={submitting || trimmed === ""}
        />
      }
    >
      <form id={formId} onSubmit={(event) => void onSubmit(event)} data-send-back-form="">
        <FormLayout>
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
            maxLength={20_000}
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
