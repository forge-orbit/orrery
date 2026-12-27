import { OverlayDialog, OverlayDialogActions } from "../../lib/Overlay.tsx";
import { Divider } from "@astryxdesign/core/Divider";
import { Icon } from "@astryxdesign/core/Icon";
import { Button } from "@astryxdesign/core/Button";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import type { ActiveWorkSession, ExpectedReview, WorkSession } from "@orrery/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Square } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { TextField } from "../../lib/fields.tsx";
import { AgentAvatar } from "../../lib/harness.tsx";
import { StatusPill, type StatusPillKind } from "../../lib/StatusPill.tsx";
import { ApiProblemError } from "../../lib/api.ts";
import { invalidateIssueReviewQueries } from "../../lib/review-query-keys.ts";
import { formatDateTime, formatFullDateTime, relativeTime } from "../../lib/time.ts";
import {
  invalidateReviewQueueForProject,
  issueQuery,
  projectActivityQuery,
} from "../projects/index.ts";
import { workspaceRunsQuery } from "../runs/index.ts";
import { requestStop } from "./commands.ts";
import { activeSessionsQuery, sessionQuery, sessionsQuery } from "./queries.ts";

function statusToPill(status: string): { status: StatusPillKind; label: string } {
  switch (status) {
    case "active":
      return { status: "active_agent", label: "active" };
    case "stopping":
      return { status: "needs_input", label: "stopping" };
    case "completed":
      return { status: "done", label: "completed" };
    case "released":
      return { status: "cancelled", label: "released" };
    case "expired":
      return { status: "backlog", label: "expired" };
    default:
      return { status: "backlog", label: status };
  }
}

export function SessionStatus({
  issueId,
  projectId,
  canContribute,
  session: preloadedSession,
  issueView,
  studioLink,
  renderAgentBadge,
  expectedReview,
}: {
  issueId: string;
  projectId: string;
  canContribute: boolean;
  /** A session already loaded by a parent poll, so this row need not fetch its own. */
  session?: WorkSession | null;
  issueView?: { effort: string | null };
  studioLink?: ReactNode;
  renderAgentBadge?: (agent: { name: string; harness?: string | null | undefined }) => ReactNode;
  /** Fences stopping a review session against a changed review attempt (#409). */
  expectedReview?: ExpectedReview | undefined;
}) {
  const { data: queriedSession } = useQuery({
    ...sessionQuery(issueId),
    enabled: preloadedSession === undefined,
  });
  const session = preloadedSession === undefined ? queriedSession : preloadedSession;
  const { data: runs = [] } = useQuery({
    ...workspaceRunsQuery(session?.workspaceId ?? ""),
    enabled: session !== null && session !== undefined,
  });

  if (session === null || session === undefined) return null;

  const run = runs.find((entry) => entry.id === session.runId);
  const stopping = session.status === "active" && session.stopRequested;
  const metadata = [run?.model, issueView?.effort && `${issueView.effort} effort`]
    .filter(Boolean)
    .join(" · ");
  const steps = session.planSteps ?? [];
  const done = steps.filter((step) => step.status === "done").length;
  const progress = steps.find((step) => step.status === "now")?.title ?? session.progress;
  const status = stopping ? "stopping" : session.status;

  return (
    <Stack gap={3} data-session-id={session.id}>
      {!issueView && <Divider />}
      <Stack gap={2}>
        <Stack direction="horizontal" gap={2} vAlign="center" justify="between">
          <StackItem size="fill">
            {run !== undefined ? (
              renderAgentBadge !== undefined ? (
                renderAgentBadge({ name: run.agentName, harness: run.harness })
              ) : (
                <Stack direction="horizontal" gap={1.5} vAlign="center">
                  <AgentAvatar name={run.agentName} harness={run.harness} size={16} />
                  <Text type="supporting" weight="semibold" color="primary" maxLines={1}>
                    {run.agentName}
                  </Text>
                </Stack>
              )
            ) : (
              <Text type="supporting" weight="semibold" color="primary" maxLines={1}>
                Work session
              </Text>
            )}
          </StackItem>
          <StackItem size="static">
            <Stack as="span" data-session-status={status}>
              <StatusPill {...statusToPill(status)} size="sm" />
            </Stack>
          </StackItem>
        </Stack>
        {issueView && metadata && (
          <Text type="supporting" color="secondary">
            {metadata}
          </Text>
        )}
        {issueView && steps.length > 0 && (
          <Stack gap={1}>
            <Text type="supporting" color="secondary">
              Plan · {done} of {steps.length} complete
            </Text>
            <ProgressBar
              label="Plan progress"
              value={done}
              max={steps.length}
              isLabelHidden
              variant={done === steps.length ? "success" : "accent"}
            />
          </Stack>
        )}
        {issueView && progress && (
          <Text type="body" size="sm" maxLines={2}>
            {progress}
          </Text>
        )}
        {session.stopRequested && session.stopRequestedAt !== null && (
          <Text
            as="p"
            display="block"
            type="supporting"
            color="secondary"
            data-stop-requested-at={session.stopRequestedAt}
          >
            Stop requested{" "}
            <time
              dateTime={session.stopRequestedAt}
              title={formatFullDateTime(session.stopRequestedAt)}
            >
              {relativeTime(session.stopRequestedAt)} ({formatDateTime(session.stopRequestedAt)})
            </time>
            {session.stopReason !== null && <> · “{session.stopReason}”</>}
          </Text>
        )}
        {(studioLink || (canContribute && session.status === "active" && !stopping)) && (
          <Stack direction="horizontal" vAlign="center" justify="between" gap={2} wrap="wrap">
            {studioLink}
            {canContribute && session.status === "active" && !stopping && (
              <StopAgentForm
                issueId={issueId}
                projectId={projectId}
                workspaceId={session.workspaceId}
                expectedReview={expectedReview}
              />
            )}
          </Stack>
        )}
      </Stack>
    </Stack>
  );
}

function StopAgentForm({
  issueId,
  projectId,
  workspaceId,
  expectedReview,
}: {
  issueId: string;
  projectId: string;
  workspaceId: string;
  expectedReview?: ExpectedReview | undefined;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [reason, setReason] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  async function onConfirmStop() {
    setSubmitting(true);
    setError(undefined);
    try {
      const updated = await requestStop(issueId, reason, expectedReview);
      // Cancel the in-flight polls first so a slower response cannot replace
      // the stop flag with the snapshot that was fetched before it was set.
      await Promise.all([
        queryClient.cancelQueries({ queryKey: sessionQuery(issueId).queryKey }),
        queryClient.cancelQueries({ queryKey: activeSessionsQuery(workspaceId).queryKey }),
      ]);
      queryClient.setQueryData(sessionQuery(issueId).queryKey, updated);
      queryClient.setQueryData<ActiveWorkSession[]>(
        activeSessionsQuery(workspaceId).queryKey,
        (current) =>
          current?.map((entry) => (entry.id === updated.id ? { ...entry, ...updated } : entry)),
      );
      setConfirmOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: sessionsQuery(issueId).queryKey }),
        queryClient.invalidateQueries({ queryKey: sessionQuery(issueId).queryKey }),
        queryClient.invalidateQueries({ queryKey: activeSessionsQuery(workspaceId).queryKey }),
        queryClient.invalidateQueries({ queryKey: ["workspaces", workspaceId, "work-sessions"] }),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueQuery(issueId).queryKey }),
        invalidateIssueReviewQueries(queryClient, issueId),
        invalidateReviewQueueForProject(queryClient, projectId),
      ]);
      toast({
        body:
          updated.status === "released"
            ? "Review stopped."
            : "Stop requested for active agent session.",
      });
    } catch (cause) {
      if (cause instanceof ApiProblemError && cause.code === "review_conflict") {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: sessionQuery(issueId).queryKey }),
          invalidateIssueReviewQueries(queryClient, issueId),
          queryClient.invalidateQueries({ queryKey: issueQuery(issueId).queryKey }),
          queryClient.invalidateQueries({
            queryKey: activeSessionsQuery(workspaceId).queryKey,
          }),
          invalidateReviewQueueForProject(queryClient, projectId),
        ]);
      }
      const msg = cause instanceof Error ? cause.message : "Could not request a stop.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <Button
        type="button"
        label={expectedReview?.attemptId ? "Stop review" : "Stop agent"}
        icon={<Icon icon={Square} />}
        variant="secondary"
        size="sm"
        onClick={() => setConfirmOpen(true)}
      />
      <OverlayDialog
        isOpen={confirmOpen}
        onOpenChange={(open) => {
          if (!submitting) {
            setConfirmOpen(open);
            if (!open) {
              setReason("");
              setError(undefined);
            }
          }
        }}
        purpose="form"
        width={420}
        title={expectedReview?.attemptId ? "Cancel this review?" : "Stop active agent session?"}
        footer={
          <OverlayDialogActions
            confirmLabel={expectedReview?.attemptId ? "Cancel review" : "Stop agent"}
            confirmVariant="destructive"
            isConfirmLoading={submitting}
            onConfirm={() => void onConfirmStop()}
          />
        }
      >
        <Stack gap={3}>
          <Text type="body">
            {expectedReview?.attemptId
              ? "The review stops immediately without a report. The issue stays in Review."
              : "The agent will be asked to wrap up and release its claim on this issue."}
          </Text>
          <TextField
            label="Reason (optional)"
            id={`stop-reason-${issueId}`}
            htmlName="reason"
            value={reason}
            maxLength={2000}
            onChange={setReason}
            placeholder="Why should the agent stop?"
            size="sm"
            width="100%"
          />
          {error !== undefined && <FeedbackBanner status="error" role="alert" title={error} />}
        </Stack>
      </OverlayDialog>
    </>
  );
}
