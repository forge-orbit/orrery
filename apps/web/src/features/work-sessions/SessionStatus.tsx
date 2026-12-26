import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Divider } from "@astryxdesign/core/Divider";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import type { ActiveWorkSession, WorkSession } from "@orrery/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Square } from "lucide-react";
import type { FormEvent, ReactNode } from "react";
import { useState } from "react";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { TextField } from "../../lib/fields.tsx";
import { AgentAvatar } from "../../lib/harness.tsx";
import { StatusPill, type StatusPillKind } from "../../lib/StatusPill.tsx";
import { formatDateTime, formatFullDateTime, relativeTime } from "../../lib/time.ts";
import { projectActivityQuery } from "../projects/index.ts";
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
  renderAgentBadge,
}: {
  issueId: string;
  projectId: string;
  canContribute: boolean;
  /** A session already loaded by a parent poll, so this row need not fetch its own. */
  session?: WorkSession | null;
  renderAgentBadge?: (agent: { name: string; harness?: string | null | undefined }) => ReactNode;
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
  const status = stopping ? "stopping" : session.status;

  return (
    <Stack gap={3} data-session-id={session.id}>
      <Divider />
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
        {canContribute && session.status === "active" && !stopping && (
          <StopAgentForm
            issueId={issueId}
            projectId={projectId}
            workspaceId={session.workspaceId}
          />
        )}
      </Stack>
    </Stack>
  );
}

function StopAgentForm({
  issueId,
  projectId,
  workspaceId,
}: {
  issueId: string;
  projectId: string;
  workspaceId: string;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [reason, setReason] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setConfirmOpen(true);
  }

  async function onConfirmStop() {
    setSubmitting(true);
    setError(undefined);
    try {
      const updated = await requestStop(issueId, reason);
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
      ]);
      toast({ body: "Stop requested for active agent session." });
    } catch (cause) {
      setConfirmOpen(false);
      const msg = cause instanceof Error ? cause.message : "Could not request a stop.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <form onSubmit={onSubmit}>
        <Stack gap={2}>
          <Stack direction="horizontal" gap={1.5} vAlign="end">
            <StackItem size="fill">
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
            </StackItem>
            <IconButton
              type="submit"
              size="sm"
              isDisabled={submitting}
              isLoading={submitting}
              label="Stop agent"
              tooltip="Stop agent"
              icon={<Icon icon={Square} />}
              variant="destructive"
            />
          </Stack>
          {error !== undefined && <FeedbackBanner status="error" role="alert" title={error} />}
        </Stack>
      </form>
      <AlertDialog
        isOpen={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Stop active agent session?"
        description={
          reason.trim() === ""
            ? "The agent will be signalled to wrap up and release its claim on this issue."
            : `The agent will be signalled to stop with reason: “${reason.trim()}”.`
        }
        actionLabel="Stop agent"
        actionVariant="destructive"
        isActionLoading={submitting}
        onAction={() => void onConfirmStop()}
      />
    </>
  );
}
