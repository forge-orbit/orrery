import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Divider } from "@astryxdesign/core/Divider";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutHeader, LayoutPanel } from "@astryxdesign/core/Layout";
import { Link as AstryxLink } from "@astryxdesign/core/Link";
import { MoreMenu } from "@astryxdesign/core/MoreMenu";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import {
  expectedReviewFor,
  type Actor,
  type AttachmentMetadata,
  type Issue,
  type IssueComment,
  type IssueDetail,
  type IssueLink,
  IssueLinkKind,
  IssueStatus,
  type ProjectActivity,
} from "@orrery/contract";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Paperclip, Pencil, RotateCcw, Trash2, Undo2 } from "lucide-react";
import type { FormEvent, RefObject } from "react";
import { useRef, useState } from "react";
import { AgentBadge, agentsQuery } from "../features/agents/index.ts";
import {
  addBlockedBy,
  addIssueLink,
  type AssigneeCandidate,
  AssigneeControl,
  buildTimeline,
  completedSubtaskCount,
  createIssueComment,
  deleteIssue,
  groupLabelEvents,
  invalidateProjectReadyWork,
  invalidateWorkspaceReviewQueue,
  issueActivityQuery,
  issueBlockedByQuery,
  issueBlockingQuery,
  issueCommentsQuery,
  IssueLabels,
  IssueMentionTextArea,
  IssuePriorityControls,
  issueQuery,
  issuesQuery,
  issueReviewContextQuery,
  issueStatusLabels,
  LabelGroup,
  MentionMarkdown,
  latestReviewVisit,
  missingProjectAccessHumanIds,
  PRIORITY_LABELS,
  projectAccessHumanIdsQuery,
  projectActivityQuery,
  projectLabelsQuery,
  projectQuery,
  projectTrashQuery,
  removeBlockedBy,
  removeIssueLink,
  ResourceLoadError,
  ReviewHandoffCard,
  SendBackDialog,
  Subtasks,
  subtasksOf,
  ReviewInterruptionWarning,
  useReviewDecision,
  type TimelineEntry,
  TitleBodyForm,
  updateIssue,
} from "../features/projects/index.ts";
import {
  issueReviewStatusQueryKey,
  ReviewHistorySection,
} from "../features/review-reports/index.ts";
import {
  DelegateToRunner,
  ReviewDelegationCard,
  ReviewPreflightCard,
} from "../features/runners/index.ts";
import { workspaceRunsQuery } from "../features/runs/index.ts";
import {
  activeSessionsQuery,
  SessionInspector,
  SessionStatus,
} from "../features/work-sessions/index.ts";
import { workspaceMembersQuery, workspaceQuery } from "../features/workspaces/index.ts";
import { ApiProblemError } from "../lib/api.ts";
import { HashAnchorTarget } from "../lib/HashAnchorTarget.tsx";
import { invalidateIssueReviewQueries } from "../lib/review-query-keys.ts";
import { ActorAvatar } from "../lib/actor.tsx";
import { HumanAvatar } from "../lib/avatar.tsx";
import { FeedbackBanner } from "../lib/FeedbackBanner.tsx";
import { TextField } from "../lib/fields.tsx";
import { PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { quoteReply } from "../lib/markdown-toolbar.ts";
import { PageHeader } from "../lib/PageHeader.tsx";
import { PriorityBadge } from "../lib/PriorityBadge.tsx";
import { StatusPill } from "../lib/StatusPill.tsx";
import { clockTime, formatFullDateTime, relativeTime } from "../lib/time.ts";

export const Route = createFileRoute("/issues/$issueId")({
  staticData: { fullHeightLayout: true },
  validateSearch: (search: Record<string, unknown>) => {
    const parsed: { inspector?: true; session?: string } = {};
    if (search.inspector === true || search.inspector === "true") parsed.inspector = true;
    if (typeof search.session === "string") parsed.session = search.session;
    return parsed;
  },
  loader: async ({ context, params }) => {
    const issue = await context.queryClient.ensureQueryData(issueQuery(params.issueId));
    const project = await context.queryClient.ensureQueryData(projectQuery(issue.projectId));
    await Promise.all([
      context.queryClient.ensureQueryData(issueCommentsQuery(params.issueId)),
      context.queryClient.ensureQueryData(issueActivityQuery(params.issueId)),
      context.queryClient.ensureQueryData(workspaceQuery(project.workspaceId)),
      context.queryClient.ensureQueryData(agentsQuery),
      context.queryClient.ensureQueryData(issueBlockedByQuery(params.issueId)),
      context.queryClient.ensureQueryData(issueBlockingQuery(params.issueId)),
      context.queryClient.ensureQueryData(issuesQuery(issue.projectId)),
      context.queryClient.ensureQueryData(projectLabelsQuery(issue.projectId)),
      context.queryClient.ensureQueryData(activeSessionsQuery(project.workspaceId)),
    ]);
  },
  component: IssuePage,
  errorComponent: ({ error }) => (
    <Layout padding={0}>
      <LayoutContent isScrollable>
        <PageFrame width="wide" paddingBlock={5}>
          <ResourceLoadError resource="issue" error={error} />
        </PageFrame>
      </LayoutContent>
    </Layout>
  ),
});

const STATUS_OPTIONS: IssueStatus[] = [
  "backlog",
  "todo",
  "in_progress",
  "review",
  "done",
  "cancelled",
];

const LINK_KIND_LABELS: Record<IssueLinkKind, string> = {
  pr: "PR",
  commit: "Commit",
  doc: "Doc",
  link: "Link",
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = Math.round(bytes / 1024);
  if (kb < 1024) return `${kb} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function collectAttachments(
  issueAttachments: readonly AttachmentMetadata[],
  comments: readonly IssueComment[],
): AttachmentMetadata[] {
  const seen = new Set<string>();
  const collected: AttachmentMetadata[] = [];
  for (const attachment of issueAttachments) {
    if (seen.has(attachment.id)) continue;
    seen.add(attachment.id);
    collected.push(attachment);
  }
  for (const comment of comments) {
    for (const attachment of comment.attachments) {
      if (seen.has(attachment.id)) continue;
      seen.add(attachment.id);
      collected.push(attachment);
    }
  }
  return collected;
}

function describeActivity(activity: ProjectActivity): string {
  const detail = activity.detail;
  if (detail === null) return activity.summary;
  switch (detail.kind) {
    case "issue_edited":
      return detail.changes
        .map((change) => {
          switch (change.kind) {
            case "status":
              return `changed status from ${issueStatusLabels[change.from]} to ${issueStatusLabels[change.to]}`;
            case "priority":
              return `changed priority from ${PRIORITY_LABELS[change.from]} to ${PRIORITY_LABELS[change.to]}`;
            case "assignee":
              return `changed assignee from ${change.from?.displayName ?? "nobody"} to ${change.to?.displayName ?? "nobody"}`;
            default:
              return activity.summary;
          }
        })
        .join("; ");
    case "label_added":
      return `added the ${detail.label.name} label`;
    case "label_removed":
      return `removed the ${detail.label.name} label`;
    case "issue_closed":
      return "closed the issue";
    case "issue_reopened":
      return "reopened the issue";
    case "parent_changed":
      return detail.to === null ? "cleared the parent issue" : "changed the parent issue";
    case "issue_dependency_added":
      return `added ${detail.title} as a blocker`;
    case "issue_dependency_removed":
      return `removed ${detail.title} as a blocker`;
    case "issue_link_added":
      return `added the ${detail.title} link`;
    case "issue_link_removed":
      return `removed the ${detail.title} link`;
    default:
      return activity.summary;
  }
}

function TimelineActor({ actor }: { actor: Actor }) {
  const isAgent = actor.agentId != null;
  return (
    <Stack
      as="span"
      direction="horizontal"
      gap={1.5}
      vAlign="center"
      wrap="wrap"
      data-timeline-actor=""
      {...(actor.agentDeleted === true ? { "data-agent-deleted": "true" } : {})}
    >
      <Stack as="span" direction="horizontal" gap={1.5} vAlign="center" data-timeline-identity="">
        <ActorAvatar actor={actor} />
        <Text type="body" size="sm" weight="semibold" color="primary">
          {actor.displayName}
        </Text>
        {isAgent && (
          <Stack as="span" data-actor-agent="">
            <StatusPill status="active_agent" label="agent" size="sm" hasIcon={false} />
          </Stack>
        )}
      </Stack>
      {isAgent && actor.ownerDisplayName != null && (
        <Text type="supporting" size="xsm" color="secondary" data-agent-owner="">
          {actor.ownerDisplayName}
        </Text>
      )}
    </Stack>
  );
}

function TimelineRow({
  entry,
  projectId,
  projectIssues,
  canContribute,
  onQuoteReply,
}: {
  entry: TimelineEntry;
  projectId: string;
  projectIssues: Issue[];
  canContribute: boolean;
  onQuoteReply: (comment: IssueComment) => void;
}) {
  if (entry.kind === "comment") {
    return (
      <Stack as="li" key={entry.id} data-timeline-kind="comment" data-comment-id={entry.comment.id}>
        <Stack gap={2} paddingBlock={2}>
          <Stack direction="horizontal" gap={2} wrap="wrap" justify="between" vAlign="center">
            <TimelineActor actor={entry.comment.author} />
            <Text type="supporting" size="2xs" color="secondary">
              <time
                dateTime={entry.comment.createdAt}
                title={formatFullDateTime(entry.comment.createdAt)}
              >
                {clockTime(entry.comment.createdAt)}
              </time>
            </Text>
          </Stack>
          <Stack data-comment-body="">
            <MentionMarkdown projectId={projectId} issueRefs={projectIssues}>
              {entry.comment.body}
            </MentionMarkdown>
          </Stack>
          {canContribute && (
            <Stack hAlign="start">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                label="Quote reply"
                data-quote-comment-id={entry.comment.id}
                onClick={() => onQuoteReply(entry.comment)}
              />
            </Stack>
          )}
        </Stack>
      </Stack>
    );
  }

  const grouped = entry.kind === "label_group";
  const { actor, createdAt } = grouped ? entry : entry.activity;
  return (
    <Stack
      as="li"
      data-timeline-kind={entry.kind}
      {...(grouped
        ? {
            "data-label-action": entry.action,
            "data-actor-id": actor.humanId ?? actor.agentId ?? "",
          }
        : { "data-activity-type": entry.activity.type })}
      direction="horizontal"
      gap={1.5}
      wrap="wrap"
      vAlign="center"
      paddingBlock={1}
    >
      <TimelineActor actor={actor} />
      <Stack direction="horizontal" gap={1.5} wrap="wrap" vAlign="center" data-timeline-event="">
        <Text type="supporting" size="xsm" color="secondary">
          {grouped ? entry.action : describeActivity(entry.activity)}
        </Text>
        {grouped && <LabelGroup labels={entry.labels} />}
      </Stack>
      <Text type="supporting" size="xsm" color="secondary" data-timeline-date="">
        <time dateTime={createdAt} title={formatFullDateTime(createdAt)}>
          {relativeTime(createdAt)}
        </time>
      </Text>
    </Stack>
  );
}

function IssuePage() {
  const { issueId } = Route.useParams();
  return <IssuePageContent key={issueId} issueId={issueId} />;
}

function IssuePageContent({ issueId }: { issueId: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const { inspector, session: inspectorSession } = Route.useSearch();
  const { data: issue } = useSuspenseQuery(issueQuery(issueId));
  const decision = useReviewDecision();
  const reviewContext = useQuery({
    ...issueReviewContextQuery(issueId),
    enabled: issue.status === "review",
  });
  const reviewVisit =
    reviewContext.data === undefined ? null : latestReviewVisit(reviewContext.data.visits);
  const expectedReview =
    issue.status === "review" && reviewContext.isSuccess
      ? expectedReviewFor(reviewVisit?.id ?? null, reviewContext.data.interruption)
      : undefined;
  const { data: comments } = useSuspenseQuery(issueCommentsQuery(issueId));
  const { data: issueActivity } = useSuspenseQuery(issueActivityQuery(issueId));
  const { data: project } = useSuspenseQuery(projectQuery(issue.projectId));
  const { data: workspace } = useSuspenseQuery(workspaceQuery(project.workspaceId));
  const canReadMembers =
    workspace.kind === "shared" &&
    (workspace.isOwner || workspace.canManageMemberPermissions || workspace.canRemoveMembers);
  const membersQuery = useQuery({
    ...workspaceMembersQuery(project.workspaceId),
    enabled: canReadMembers,
  });
  const accessIds = useQuery({
    ...projectAccessHumanIdsQuery(project.id),
    enabled: canReadMembers,
  });
  const withoutAccess =
    accessIds.data === undefined
      ? new Set<string>()
      : missingProjectAccessHumanIds(membersQuery.data ?? [], accessIds.data);
  const { data: myAgents } = useSuspenseQuery(agentsQuery);

  const [editorBase, setEditorBase] = useState<{
    title: string;
    body: string;
  } | null>(null);
  const [editorRevision, setEditorRevision] = useState(0);
  const [sendBackOpen, setSendBackOpen] = useState(false);
  const [confirmTrashOpen, setConfirmTrashOpen] = useState(false);
  const [statusError, setStatusError] = useState<string>();
  const [statusSubmitting, setStatusSubmitting] = useState(false);
  const [warnedCloseTarget, setWarnedCloseTarget] = useState<IssueStatus | null>(null);
  const [trashError, setTrashError] = useState<string>();
  const [trashing, setTrashing] = useState(false);
  const [commentDraft, setCommentDraft] = useState("");
  const [commentFocusSignal, setCommentFocusSignal] = useState(0);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const isNarrow = useMediaQuery("(max-width: 62rem)");

  const timeline = groupLabelEvents(buildTimeline(comments, issueActivity));
  const attachments = collectAttachments(issue.attachments, comments);

  function onQuoteReply(comment: IssueComment) {
    setCommentDraft((current) => quoteReply(comment.body, current));
    setCommentFocusSignal((current) => current + 1);
    requestAnimationFrame(() => {
      const target = commentInputRef.current;
      if (target === null) return;
      target.focus();
      target.setSelectionRange(target.value.length, target.value.length);
    });
  }

  // Only workspace humans with project access can be assigned; an assignee is
  // never an Agent (ADR-0013).
  const candidates: AssigneeCandidate[] = [];
  const seenHumans = new Set<string>();
  for (const actor of [project.createdBy, issue.createdBy, issue.updatedBy]) {
    if (actor.humanId && !withoutAccess.has(actor.humanId) && !seenHumans.has(actor.humanId)) {
      seenHumans.add(actor.humanId);
      candidates.push({
        value: `human:${actor.humanId}`,
        label: `Human · ${actor.email ?? actor.displayName}`,
        humanId: actor.humanId,
      });
    }
  }
  for (const member of membersQuery.data ?? []) {
    if (seenHumans.has(member.humanId) || withoutAccess.has(member.humanId)) continue;
    seenHumans.add(member.humanId);
    candidates.push({
      value: `human:${member.humanId}`,
      label: `Human · ${member.email}`,
      humanId: member.humanId,
    });
  }

  const { data: blockedBy } = useSuspenseQuery(issueBlockedByQuery(issueId));
  const { data: blocking } = useSuspenseQuery(issueBlockingQuery(issueId));
  const { data: projectIssues } = useSuspenseQuery(issuesQuery(issue.projectId));
  const { data: projectLabels } = useSuspenseQuery(projectLabelsQuery(issue.projectId));
  const { data: sessions } = useSuspenseQuery(activeSessionsQuery(project.workspaceId));
  const { data: runs = [] } = useQuery(workspaceRunsQuery(project.workspaceId));
  const canContribute = project.accessLevel !== "read";
  const subtasks = subtasksOf(projectIssues, issue.id);
  const openSubtaskCount = subtasks.length - completedSubtaskCount(subtasks);
  const activeSession = sessions.find(
    (session) => session.issueId === issue.id && session.status === "active",
  );
  const activeRun =
    activeSession === undefined
      ? undefined
      : runs.find((entry) => entry.id === activeSession.runId);

  const isClosed = issue.status === "done" || issue.status === "cancelled";
  const toggleNextStatus: IssueStatus = isClosed ? "todo" : "done";

  function openEditor() {
    setEditorBase({ title: issue.title, body: issue.body });
  }

  function closeEditor() {
    setEditorBase(null);
  }

  function reloadEditor() {
    openEditor();
    setEditorRevision((current) => current + 1);
  }

  function applyStatus(next: IssueStatus) {
    if (issue.status === "review" && expectedReview === undefined) {
      setStatusError("Review status is unavailable. Refresh before changing status.");
      void reviewContext.refetch();
      return;
    }
    decision.request({
      title: `Move ${issue.identifier} to ${issueStatusLabels[next]}?`,
      action: "Move and cancel review",
      affected: expectedReview?.attemptId ? [issue.identifier + " · " + issue.title] : [],
      proceed: () => saveStatus(next),
    });
  }

  async function saveStatus(next: IssueStatus) {
    setStatusSubmitting(true);
    setStatusError(undefined);
    try {
      const updated = await updateIssue(issue.id, {
        status: next,
        ...(expectedReview === undefined ? {} : { expectedReview }),
      });
      queryClient.setQueryData<IssueDetail>(issueQuery(issue.id).queryKey, (old) =>
        old === undefined ? old : { ...old, ...updated },
      );
      setWarnedCloseTarget(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issuesQuery(issue.projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(issue.projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueActivityQuery(issue.id).queryKey }),
        invalidateProjectReadyWork(queryClient, issue.projectId),
        invalidateWorkspaceReviewQueue(queryClient, project.workspaceId),
        invalidateIssueReviewQueries(queryClient, issue.id),
      ]);
      toast({ body: `Moved ${issue.identifier} to ${issueStatusLabels[next]}.` });
    } catch (cause) {
      if (cause instanceof ApiProblemError && cause.code === "review_conflict") {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: issueQuery(issue.id).queryKey }),
          invalidateIssueReviewQueries(queryClient, issue.id),
          invalidateWorkspaceReviewQueue(queryClient, project.workspaceId),
        ]);
      }
      const msg = cause instanceof Error ? cause.message : "Could not change the issue.";
      setStatusError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setStatusSubmitting(false);
    }
  }

  function requestStatusChange(next: IssueStatus) {
    if (next === issue.status) return;
    if (
      (next === "done" || next === "cancelled") &&
      openSubtaskCount > 0 &&
      warnedCloseTarget !== next
    ) {
      setWarnedCloseTarget(next);
      return;
    }
    applyStatus(next);
  }

  async function onDelete() {
    if (trashing) return;
    setTrashing(true);
    setTrashError(undefined);
    try {
      await deleteIssue(issue.id);
      setConfirmTrashOpen(false);
      toast({ body: `Moved ${issue.identifier} to trash.` });
      await navigate({ to: "/projects/$projectId", params: { projectId: issue.projectId } });
      queryClient.removeQueries({ queryKey: issueQuery(issue.id).queryKey });
      queryClient.removeQueries({ queryKey: issueActivityQuery(issue.id).queryKey });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issuesQuery(issue.projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectTrashQuery(issue.projectId).queryKey }),
        invalidateProjectReadyWork(queryClient, issue.projectId),
        invalidateWorkspaceReviewQueue(queryClient, project.workspaceId),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(issue.projectId).queryKey }),
      ]);
    } catch (cause) {
      setConfirmTrashOpen(false);
      const msg = cause instanceof Error ? cause.message : "Could not move the issue to trash.";
      setTrashError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setTrashing(false);
    }
  }

  async function onCopyLink() {
    const url = `${window.location.origin}/issues/${issue.id}`;
    try {
      await navigator.clipboard.writeText(url);
      toast({ body: `Copied link to ${issue.identifier}.` });
    } catch {
      toast({ body: "Could not copy link to clipboard.", type: "error" });
    }
  }

  const pageHeader = (
    <PageHeader
      hasDivider={isNarrow}
      breadcrumbs={[
        <Link
          key="workspace"
          to="/workspaces/$workspaceId"
          params={{ workspaceId: project.workspaceId }}
          color="secondary"
          weight="medium"
        >
          {workspace.name}
        </Link>,
        <Link
          key="project"
          to="/projects/$projectId"
          params={{ projectId: issue.projectId }}
          color="secondary"
          weight="medium"
        >
          {project.name}
        </Link>,
        <Link
          key="board"
          to="/board/$projectId"
          params={{ projectId: issue.projectId }}
          color="secondary"
          weight="medium"
        >
          Board
        </Link>,
        <Text key="identifier" as="span" type="code" color="secondary">
          {issue.identifier}
        </Text>,
      ]}
      title={issue.title}
      subtitle={
        <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
          <Stack as="span" data-issue-status={issue.status}>
            <StatusPill status={issue.status} size="sm" />
          </Stack>
          <Text as="span" type="code" color="secondary" data-issue-identifier={issue.identifier}>
            {issue.identifier}
          </Text>
          <PriorityBadge priority={issue.priority} size="sm" />
          {issue.assignee !== null && (
            <Stack as="span" direction="horizontal" gap={1} vAlign="center" data-issue-assignee="">
              <HumanAvatar
                name={issue.assignee.displayName}
                avatarUrl={issue.assignee.avatarUrl}
                size="xsm"
                tooltip={false}
              />
              <Text type="supporting" size="xsm" color="primary" weight="medium">
                {issue.assignee.displayName}
              </Text>
            </Stack>
          )}
          {activeSession !== undefined && activeRun !== undefined && (
            <Stack as="span" direction="horizontal" gap={1} vAlign="center" data-working-agent="">
              <AgentBadge harness={activeRun.harness} name={activeRun.agentName} size="sm" />
            </Stack>
          )}
          <Text type="supporting" size="xsm" color="secondary">
            {`· Created by ${issue.createdBy.displayName}`}
          </Text>
        </Stack>
      }
      actions={
        isNarrow && canContribute ? (
          <Stack direction="horizontal" gap={2} align="center" wrap="nowrap">
            {issue.status === "review" ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                label="Send back"
                icon={<Icon icon={Undo2} />}
                data-issue-send-back=""
                onClick={() => setSendBackOpen(true)}
              />
            ) : (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                isDisabled={statusSubmitting}
                isLoading={statusSubmitting}
                label={toggleNextStatus === "done" ? "Close issue" : "Reopen issue"}
                icon={
                  toggleNextStatus === "done" ? <Icon icon="check" /> : <Icon icon={RotateCcw} />
                }
                onClick={() => requestStatusChange(toggleNextStatus)}
              />
            )}
            {issue.status !== "review" && editorBase !== null ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                label="Copy link"
                icon={<Icon icon="copy" />}
                onClick={() => void onCopyLink()}
              />
            ) : (
              <MoreMenu
                label="More issue actions"
                size="sm"
                variant="ghost"
                alignment="end"
                presentation="adaptive"
                data-issue-actions-menu=""
                data-compact-trigger=""
                items={[
                  {
                    id: "copy-link",
                    label: "Copy link",
                    icon: "copy",
                    onClick: () => void onCopyLink(),
                  },
                  ...(editorBase === null
                    ? [
                        {
                          id: "edit",
                          label: "Edit",
                          icon: Pencil,
                          onClick: openEditor,
                        },
                      ]
                    : []),
                  ...(issue.status === "review"
                    ? [
                        { type: "divider" as const },
                        {
                          id: "toggle-status",
                          label: toggleNextStatus === "done" ? "Close issue" : "Reopen issue",
                          icon: toggleNextStatus === "done" ? ("check" as const) : RotateCcw,
                          isDisabled: statusSubmitting,
                          onClick: () => requestStatusChange(toggleNextStatus),
                        },
                      ]
                    : []),
                ]}
              />
            )}
          </Stack>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              label="Copy link"
              icon={<Icon icon="copy" />}
              onClick={() => void onCopyLink()}
            />
            {canContribute && (
              <>
                {issue.status === "review" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    label="Send back"
                    icon={<Icon icon={Undo2} />}
                    data-issue-send-back=""
                    onClick={() => setSendBackOpen(true)}
                  />
                )}
                {editorBase === null && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    label="Edit"
                    icon={<Icon icon={Pencil} />}
                    data-issue-edit=""
                    onClick={openEditor}
                  />
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  isDisabled={statusSubmitting}
                  isLoading={statusSubmitting}
                  label={toggleNextStatus === "done" ? "Close issue" : "Reopen issue"}
                  icon={
                    toggleNextStatus === "done" ? <Icon icon="check" /> : <Icon icon={RotateCcw} />
                  }
                  onClick={() => requestStatusChange(toggleNextStatus)}
                />
              </>
            )}
          </>
        )
      }
    />
  );

  const banners = (
    <>
      {issue.status === "review" && reviewContext.isError && (
        <FeedbackBanner status="error" role="alert" title="Could not check for active reviews">
          <Button
            type="button"
            size="sm"
            label="Retry"
            onClick={() => void reviewContext.refetch()}
          />
        </FeedbackBanner>
      )}
      {statusError !== undefined && (
        <FeedbackBanner
          status="error"
          role="alert"
          title="Could not update status"
          description={statusError}
        />
      )}
      {trashError !== undefined && (
        <FeedbackBanner
          status="error"
          role="alert"
          title="Could not move to trash"
          description={trashError}
        />
      )}
      {warnedCloseTarget !== null && openSubtaskCount > 0 && (
        <Stack data-open-subtask-warning="">
          <FeedbackBanner
            status="warning"
            role="status"
            title={`This issue still has ${openSubtaskCount} open ${openSubtaskCount === 1 ? "subtask" : "subtasks"}`}
            description="Close it anyway?"
            endContent={
              <Stack direction="horizontal" gap={1}>
                <Button
                  type="button"
                  label="Close anyway"
                  variant="secondary"
                  size="sm"
                  isDisabled={statusSubmitting}
                  isLoading={statusSubmitting}
                  onClick={() => applyStatus(warnedCloseTarget)}
                />
                <Button
                  type="button"
                  label="Cancel"
                  variant="ghost"
                  size="sm"
                  isDisabled={statusSubmitting}
                  onClick={() => setWarnedCloseTarget(null)}
                />
              </Stack>
            }
          />
        </Stack>
      )}
      {canContribute && activeSession !== undefined && (
        <Stack data-trash-blocked="">
          <FeedbackBanner
            status="info"
            title="An active work session holds this issue"
            description="End the session before moving this issue to trash."
          />
        </Stack>
      )}
    </>
  );

  const mainColumn = (
    <Stack gap={4}>
      <Card padding={4}>
        <Stack gap={4}>
          {editorBase !== null ? (
            <Stack gap={2} data-issue-editor="">
              <Heading level={2} color="inherit">
                Edit issue
              </Heading>
              <TitleBodyForm
                key={`${issue.id}-${editorRevision}`}
                idPrefix="edit-issue"
                titleLabel="Title"
                bodyLabel="Body"
                bodyRows={15}
                submitLabel="Save issue"
                fallbackError="Could not save the issue."
                initialTitle={editorBase.title}
                initialBody={editorBase.body}
                latestTitle={issue.title}
                latestBody={issue.body}
                conflictTitle="This issue was updated while you were editing"
                onReloadLatest={reloadEditor}
                mentionIssues={projectIssues}
                projectId={issue.projectId}
                secondaryAction={
                  <Button type="button" variant="secondary" label="Cancel" onClick={closeEditor} />
                }
                onSubmit={async ({ title, body }) => {
                  const updated = await updateIssue(issue.id, { title, body });
                  queryClient.setQueryData<IssueDetail>(issueQuery(issue.id).queryKey, (old) =>
                    old === undefined ? old : { ...old, ...updated },
                  );
                  await Promise.all([
                    queryClient.invalidateQueries({
                      queryKey: issuesQuery(issue.projectId).queryKey,
                    }),
                    queryClient.invalidateQueries({
                      queryKey: projectActivityQuery(issue.projectId).queryKey,
                    }),
                    queryClient.invalidateQueries({
                      queryKey: issueActivityQuery(issue.id).queryKey,
                    }),
                    invalidateWorkspaceReviewQueue(queryClient, project.workspaceId),
                    invalidateIssueReviewQueries(queryClient, issue.id),
                  ]);
                  closeEditor();
                  toast({ body: "Issue updated." });
                }}
              />
            </Stack>
          ) : (
            <Stack gap={3}>
              <Stack direction="horizontal" gap={2} wrap="wrap" justify="between" align="center">
                <Heading level={2} color="inherit">
                  Description
                </Heading>
                {canContribute && issue.body === "" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    label="Add description"
                    onClick={openEditor}
                  />
                )}
              </Stack>
              {issue.body === "" ? (
                <Text as="p" display="block" type="supporting" color="secondary">
                  No description yet.
                </Text>
              ) : (
                <Stack data-issue-body="">
                  <MentionMarkdown projectId={issue.projectId} issueRefs={projectIssues}>
                    {issue.body}
                  </MentionMarkdown>
                </Stack>
              )}
            </Stack>
          )}

          <Subtasks issue={issue} issues={projectIssues} canContribute={canContribute} />
        </Stack>
      </Card>

      {issue.status === "review" &&
        reviewContext.data?.interruption !== null &&
        reviewContext.data?.interruption !== undefined && (
          <ReviewInterruptionWarning interruption={reviewContext.data.interruption} />
        )}
      {issue.status === "review" && reviewVisit !== null && (
        <ReviewHandoffCard
          issueId={issue.id}
          workspaceId={project.workspaceId}
          visit={reviewVisit}
        />
      )}

      {issue.status === "review" && (
        <ReviewPreflightCard
          issueId={issue.id}
          hasCapturedHandoff={reviewVisit?.handoff?.state === "captured"}
        />
      )}

      {issue.status === "review" && (
        <HashAnchorTarget id="delegate-review">
          <ReviewDelegationCard
            issueLabel={issue.identifier + " · " + issue.title}
            issueId={issue.id}
            workspaceId={project.workspaceId}
            canDelegate={canContribute}
            activeSession={activeSession}
            implementation={
              reviewVisit?.handoff === null || reviewVisit?.handoff === undefined
                ? null
                : {
                    agentName: reviewVisit.handoff.sourceAgentName ?? null,
                    harness: reviewVisit.handoff.sourceHarness ?? null,
                    model: reviewVisit.handoff.sourceModel ?? null,
                  }
            }
          />
        </HashAnchorTarget>
      )}

      <ReviewHistorySection
        issueId={issue.id}
        workspaceId={project.workspaceId}
        isInReview={issue.status === "review"}
      />

      <Card padding={4}>
        <Stack gap={4}>
          <Stack direction="horizontal" gap={2} vAlign="center" justify="between" wrap="wrap">
            <Heading level={2} color="inherit">
              {`Comments & Timeline · ${timeline.length}`}
            </Heading>
          </Stack>
          {timeline.length === 0 ? (
            <Text as="p" display="block" type="supporting" color="secondary">
              No comments or updates yet.
            </Text>
          ) : (
            <Stack as="ul" gap={3} data-issue-timeline="">
              {timeline.map((entry) => (
                <TimelineRow
                  key={entry.id}
                  entry={entry}
                  projectId={issue.projectId}
                  projectIssues={projectIssues}
                  canContribute={canContribute}
                  onQuoteReply={onQuoteReply}
                />
              ))}
            </Stack>
          )}

          {attachments.length > 0 && (
            <Stack gap={2} data-issue-attachments="">
              <Divider />
              <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
                <Text type="supporting" size="xsm" weight="semibold" color="primary">
                  {`Attachments · ${attachments.length}`}
                </Text>
                {attachments.map((attachment) => (
                  <Stack
                    as="span"
                    key={attachment.id}
                    direction="horizontal"
                    gap={1.5}
                    vAlign="center"
                    data-attachment-pill=""
                  >
                    <Icon icon={Paperclip} size="xsm" color="secondary" aria-hidden="true" />
                    <AstryxLink
                      href={attachment.downloadUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {attachment.filename}
                    </AstryxLink>
                    <Text as="span" type="supporting" size="2xs" color="secondary">
                      {`· ${formatFileSize(attachment.byteSize)}`}
                    </Text>
                  </Stack>
                ))}
              </Stack>
            </Stack>
          )}

          {canContribute && (
            <Stack gap={3}>
              <Divider />
              <CommentForm
                issueId={issue.id}
                projectId={issue.projectId}
                issues={projectIssues}
                body={commentDraft}
                onBodyChange={setCommentDraft}
                inputRef={commentInputRef}
                focusSignal={commentFocusSignal}
              />
            </Stack>
          )}
        </Stack>
      </Card>

      {(blockedBy.length > 0 || blocking.length > 0 || canContribute) && (
        <Card padding={4}>
          <Blockers
            issueId={issue.id}
            projectId={issue.projectId}
            blockedBy={blockedBy}
            blocking={blocking}
            candidates={projectIssues}
            canContribute={canContribute}
          />
        </Card>
      )}

      {(issue.links.length > 0 || canContribute) && (
        <Card padding={4}>
          <Stack gap={3}>
            <Heading level={2} color="inherit">
              Links
            </Heading>
            {issue.links.length === 0 ? (
              <Text as="p" display="block" type="supporting" color="secondary">
                No links attached.
              </Text>
            ) : (
              <Stack as="ul" gap={2}>
                {issue.links.map((link) => (
                  <Stack as="li" key={link.id} data-link-id={link.id}>
                    <Stack
                      direction="horizontal"
                      gap={2}
                      wrap="wrap"
                      justify="between"
                      vAlign="center"
                      paddingBlock={1}
                    >
                      <Stack direction="horizontal" gap={1.5} wrap="wrap" vAlign="center">
                        <Token
                          label={LINK_KIND_LABELS[link.kind]}
                          color="gray"
                          size="sm"
                          data-link-kind={link.kind}
                        />
                        <AstryxLink href={link.url} target="_blank" rel="noopener noreferrer">
                          {link.title}
                        </AstryxLink>
                      </Stack>
                      <Stack direction="horizontal" gap={1.5} wrap="wrap" vAlign="center">
                        <Text type="supporting" size="xsm" color="secondary">
                          {link.createdBy.displayName}
                        </Text>
                        {canContribute && (
                          <LinkRemoveButton
                            issueId={issue.id}
                            projectId={issue.projectId}
                            link={link}
                          />
                        )}
                      </Stack>
                    </Stack>
                  </Stack>
                ))}
              </Stack>
            )}
            {canContribute && (
              <Collapsible
                defaultIsOpen={false}
                trigger={
                  <Text type="body" size="sm" weight="semibold">
                    Add link
                  </Text>
                }
              >
                <Stack paddingBlockStart={2}>
                  <LinkForm issueId={issue.id} projectId={issue.projectId} />
                </Stack>
              </Collapsible>
            )}
          </Stack>
        </Card>
      )}
    </Stack>
  );

  const inspectorColumn = (
    <Stack gap={4}>
      <Card padding={4}>
        <Stack gap={3} aria-label="Issue properties" data-issue-property-row-stack="">
          <Heading level={2} color="inherit">
            Properties
          </Heading>

          <Divider />

          {canContribute ? (
            <Selector
              label="Status"
              id="issue-status-selector"
              size="sm"
              width="100%"
              value={issue.status}
              isDisabled={statusSubmitting}
              onChange={(value) => requestStatusChange(IssueStatus.parse(value))}
              options={STATUS_OPTIONS.map((status) => ({
                value: status,
                label: issueStatusLabels[status],
              }))}
            />
          ) : (
            <Stack direction="horizontal" justify="between" vAlign="center" gap={2} wrap="wrap">
              <Text type="supporting" size="xsm" weight="semibold" color="secondary">
                Status
              </Text>
              <StatusPill status={issue.status} size="sm" />
            </Stack>
          )}

          {canContribute ? (
            <IssuePriorityControls issue={issue} />
          ) : (
            <Stack direction="horizontal" justify="between" vAlign="center" gap={2} wrap="wrap">
              <Text type="supporting" size="xsm" weight="semibold" color="secondary">
                Priority
              </Text>
              <PriorityBadge priority={issue.priority} size="sm" />
            </Stack>
          )}

          <AssigneeControl
            issue={issue}
            candidates={candidates}
            canContribute={canContribute}
            requesterId={reviewContext.data?.interruption?.attempt?.requestedByHumanId}
            expectedReview={expectedReview}
          />

          <IssueLabels issue={issue} labels={projectLabels} canContribute={canContribute} />

          <Divider />

          <Stack direction="horizontal" justify="between" vAlign="center" gap={2} wrap="wrap">
            <Text type="supporting" size="xsm" weight="semibold" color="secondary">
              Created by
            </Text>
            <Stack direction="horizontal" gap={1.5} vAlign="center">
              <ActorAvatar actor={issue.createdBy} />
              <Text type="supporting" size="xsm" color="primary">
                {issue.createdBy.displayName}
              </Text>
            </Stack>
          </Stack>
        </Stack>
      </Card>

      <Card padding={4}>
        <Stack gap={3} aria-label="Session">
          <Heading level={2} color="inherit">
            Session
          </Heading>
          {activeSession && (
            <SessionStatus
              key={activeSession.id}
              session={activeSession}
              issueId={issue.id}
              projectId={issue.projectId}
              canContribute={
                canContribute && (issue.status !== "review" || expectedReview !== undefined)
              }
              issueView={{ effort: activeSession.effort }}
              expectedReview={expectedReview}
              studioLink={
                activeSession.runnerId && activeSession.dispatchId ? (
                  <Link
                    to="/live/$runnerId/$dispatchId"
                    params={{
                      runnerId: activeSession.runnerId,
                      dispatchId: activeSession.dispatchId,
                    }}
                    search={{ issueId: issue.id, workspaceId: project.workspaceId }}
                    data-open-live-studio={activeSession.dispatchId}
                    color="accent"
                    weight="semibold"
                    hasUnderline
                  >
                    Open Live Studio
                  </Link>
                ) : null
              }
              renderAgentBadge={({ name, harness }) => (
                <AgentBadge name={name} harness={harness} size="sm" maxLines={1} />
              )}
            />
          )}

          <DelegateToRunner
            activeSession={activeSession}
            issueId={issue.id}
            workspaceId={project.workspaceId}
            projectId={issue.projectId}
            agents={myAgents.map((agent) => ({ id: agent.id, name: agent.name }))}
            assignee={issue.assignee}
            canDelegate={canContribute}
            delegateEnabled={issue.status === "todo"}
            workspaceDefaultHarness={workspace.defaultHarness}
            workspaceDefaultEffort={workspace.defaultEffort}
          />

          <Divider />

          <SessionInspector
            key={`${issue.id}:${inspector ?? false}:${inspectorSession ?? ""}`}
            issueId={issue.id}
            canContribute={canContribute}
            initialOpen={inspector}
            initialSessionId={inspectorSession}
            renderAgentBadge={({ name, harness }) => (
              <AgentBadge name={name} harness={harness} size="sm" maxLines={1} />
            )}
          />
        </Stack>
      </Card>

      {canContribute && (
        <Stack gap={3}>
          <Divider />
          <Stack hAlign="start">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              label="Move to Trash"
              icon={<Icon icon={Trash2} />}
              isDisabled={activeSession !== undefined || trashing}
              data-trash-button=""
              onClick={() => setConfirmTrashOpen(true)}
            />
          </Stack>
        </Stack>
      )}
    </Stack>
  );

  return (
    <>
      {decision.dialog}
      <Layout
        padding={0}
        header={
          !isNarrow && (
            <LayoutHeader hasDivider>
              <PageFrame width="wide" paddingBlock={5}>
                {pageHeader}
              </PageFrame>
            </LayoutHeader>
          )
        }
        content={
          <LayoutContent isScrollable padding={0}>
            <PageFrame width="wide" paddingBlock={5}>
              {isNarrow && pageHeader}
              {banners}
              {mainColumn}
              {isNarrow && (
                <>
                  <Divider />
                  {inspectorColumn}
                </>
              )}
            </PageFrame>
          </LayoutContent>
        }
        end={
          !isNarrow && (
            <LayoutPanel
              width={340}
              padding={5}
              hasDivider
              isScrollable
              role="complementary"
              label="Issue details"
            >
              {inspectorColumn}
            </LayoutPanel>
          )
        }
      />

      {canContribute && (
        <>
          <SendBackDialog
            key={issue.id}
            isOpen={sendBackOpen}
            onOpenChange={setSendBackOpen}
            issue={issue}
            workspaceId={project.workspaceId}
            agentName={activeRun?.agentName}
            expectedReview={expectedReview}
            interruption={issue.status === "review" ? reviewContext.data?.interruption : undefined}
          />
          <AlertDialog
            isOpen={confirmTrashOpen}
            onOpenChange={setConfirmTrashOpen}
            title={`Move ${issue.identifier} to Trash?`}
            description="Soft-deleted issues stay recoverable from project Trash for 30 days."
            actionLabel="Move to Trash"
            actionVariant="destructive"
            isActionLoading={trashing}
            onAction={() => void onDelete()}
          />
        </>
      )}
    </>
  );
}

function Blockers({
  issueId,
  projectId,
  blockedBy,
  blocking,
  candidates,
  canContribute,
}: {
  issueId: string;
  projectId: string;
  blockedBy: Issue[];
  blocking: Issue[];
  candidates: Issue[];
  canContribute: boolean;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [selected, setSelected] = useState("");
  const [confirmRemove, setConfirmRemove] = useState<Issue>();
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: issueBlockedByQuery(issueId).queryKey }),
      queryClient.invalidateQueries({ queryKey: issueBlockingQuery(issueId).queryKey }),
      queryClient.invalidateQueries({ queryKey: projectActivityQuery(projectId).queryKey }),
      queryClient.invalidateQueries({ queryKey: issueActivityQuery(issueId).queryKey }),
      queryClient.invalidateQueries({ queryKey: issuesQuery(projectId).queryKey }),
      invalidateProjectReadyWork(queryClient, projectId),
    ]);

  async function onAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (selected === "" || submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await addBlockedBy(issueId, selected);
      setSelected("");
      await refresh();
      toast({ body: "Blocker added." });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add the blocker.");
    } finally {
      setSubmitting(false);
    }
  }

  async function onRemove(blocker: Issue) {
    setSubmitting(true);
    setError(undefined);
    try {
      await removeBlockedBy(issueId, blocker.id);
      setConfirmRemove(undefined);
      await refresh();
      toast({ body: "Blocker removed." });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not remove the blocker.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setSubmitting(false);
    }
  }

  const options = candidates.filter(
    (candidate) =>
      candidate.id !== issueId && !blockedBy.some((blocker) => blocker.id === candidate.id),
  );

  return (
    <Stack gap={3}>
      <Heading level={2} color="inherit">
        Dependencies
      </Heading>
      {blockedBy.length === 0 && blocking.length === 0 ? (
        <Text as="p" display="block" type="supporting" color="secondary">
          No dependencies linked.
        </Text>
      ) : (
        <Stack gap={3}>
          {blockedBy.length > 0 && (
            <Stack gap={1.5}>
              <Heading level={3} color="inherit">
                Blocked by
              </Heading>
              <Stack as="ul" gap={2}>
                {blockedBy.map((blocker) => (
                  <Stack
                    as="li"
                    key={blocker.id}
                    data-blocker-id={blocker.id}
                    data-blocker-status={blocker.status}
                  >
                    <Stack
                      direction="horizontal"
                      gap={2}
                      wrap="wrap"
                      justify="between"
                      vAlign="center"
                      paddingBlock={1}
                    >
                      <Stack direction="horizontal" gap={1.5} wrap="wrap" vAlign="center">
                        <Text as="span" type="code" color="secondary">
                          {blocker.identifier}
                        </Text>
                        <Link to="/issues/$issueId" params={{ issueId: blocker.id }}>
                          {blocker.title}
                        </Link>
                        <StatusPill status={blocker.status} size="sm" />
                        {blocker.status !== "done" && blocker.status !== "cancelled" && (
                          <Token label="Blocking" color="red" size="sm" />
                        )}
                      </Stack>
                      {canContribute && (
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => setConfirmRemove(blocker)}
                          isDisabled={submitting}
                          label="Remove"
                          variant="destructive"
                        />
                      )}
                    </Stack>
                  </Stack>
                ))}
              </Stack>
            </Stack>
          )}
          {blocking.length > 0 && (
            <Stack gap={1.5}>
              <Heading level={3} color="inherit">
                Blocking
              </Heading>
              <Stack as="ul" gap={2}>
                {blocking.map((dependant) => (
                  <Stack as="li" key={dependant.id} data-dependant-id={dependant.id}>
                    <Stack
                      direction="horizontal"
                      gap={1.5}
                      wrap="wrap"
                      vAlign="center"
                      paddingBlock={1}
                    >
                      <Text as="span" type="code" color="secondary">
                        {dependant.identifier}
                      </Text>
                      <Link
                        to="/issues/$issueId"
                        params={{ issueId: dependant.id }}
                        color="primary"
                        weight="medium"
                      >
                        {dependant.title}
                      </Link>
                      <StatusPill status={dependant.status} size="sm" />
                    </Stack>
                  </Stack>
                ))}
              </Stack>
            </Stack>
          )}
        </Stack>
      )}
      {canContribute && (
        <Collapsible
          defaultIsOpen={false}
          trigger={
            <Text type="body" size="sm" weight="semibold">
              Add blocker
            </Text>
          }
        >
          <Stack paddingBlockStart={2}>
            <form onSubmit={(event) => void onAdd(event)}>
              <Stack gap={2} hAlign="start">
                <Selector
                  label="Add a blocker"
                  id="issue-blocker"
                  value={selected}
                  onChange={setSelected}
                  options={[
                    { value: "", label: "Choose an issue…" },
                    ...options.map((option) => ({
                      value: option.id,
                      label: `${option.identifier} ${option.title}`,
                    })),
                  ]}
                />
                {error !== undefined && (
                  <FeedbackBanner status="error" role="alert" title={error} />
                )}
                <Button
                  type="submit"
                  size="sm"
                  isDisabled={submitting || selected === ""}
                  isLoading={submitting}
                  label="Add blocker"
                  variant="primary"
                />
              </Stack>
            </form>
          </Stack>
        </Collapsible>
      )}

      <AlertDialog
        isOpen={confirmRemove !== undefined}
        onOpenChange={(open) => {
          if (!open) setConfirmRemove(undefined);
        }}
        title="Remove blocker?"
        description={
          confirmRemove === undefined
            ? "Remove this dependency?"
            : `Remove ${confirmRemove.identifier} (${confirmRemove.title}) as a blocker?`
        }
        actionLabel="Remove blocker"
        actionVariant="destructive"
        isActionLoading={submitting}
        onAction={() => {
          if (confirmRemove !== undefined) void onRemove(confirmRemove);
        }}
      />
    </Stack>
  );
}

function CommentForm({
  issueId,
  projectId,
  issues,
  body,
  onBodyChange,
  inputRef,
  focusSignal,
}: {
  issueId: string;
  projectId: string;
  issues: Issue[];
  body: string;
  onBodyChange: (value: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  focusSignal: number;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await createIssueComment(issueId, { body });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issueCommentsQuery(issueId).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueActivityQuery(issueId).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueReviewStatusQueryKey(issueId) }),
      ]);
      onBodyChange("");
      toast({ body: "Comment added." });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add the comment.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={(event) => void onSubmit(event)}>
      <Stack gap={2}>
        <IssueMentionTextArea
          label="Comment"
          id="issue-comment"
          htmlName="body"
          placeholder="Write a comment… Type # to reference an issue"
          value={body}
          onChange={onBodyChange}
          rows={7}
          required
          issues={issues}
          projectId={projectId}
          inputRef={inputRef}
          focusSignal={focusSignal}
        />
        {error !== undefined && <FeedbackBanner status="error" role="alert" title={error} />}
        <Stack direction="horizontal" align="center">
          <Button
            type="submit"
            size="sm"
            isDisabled={submitting}
            isLoading={submitting}
            label="Add comment"
            variant="primary"
          />
        </Stack>
      </Stack>
    </form>
  );
}

function LinkForm({ issueId, projectId }: { issueId: string; projectId: string }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<IssueLinkKind>("link");
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await addIssueLink(issueId, { url, title, kind });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issueQuery(issueId).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueActivityQuery(issueId).queryKey }),
      ]);
      setUrl("");
      setTitle("");
      setKind("link");
      toast({ body: "Link added." });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add the link.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={(event) => void onSubmit(event)}>
      <Stack gap={2} hAlign="start">
        <TextField
          label="URL"
          id="issue-link-url"
          htmlName="url"
          type="url"
          value={url}
          onChange={setUrl}
          placeholder="https://…"
          required
        />
        <TextField
          label="Link label"
          id="issue-link-title"
          htmlName="title"
          value={title}
          onChange={setTitle}
          required
        />
        <Selector
          label="Kind"
          id="issue-link-kind"
          htmlName="kind"
          value={kind}
          onChange={(value) => setKind(IssueLinkKind.parse(value))}
          options={[
            { value: "pr", label: "PR" },
            { value: "commit", label: "Commit" },
            { value: "doc", label: "Doc" },
            { value: "link", label: "Link" },
          ]}
        />
        {error !== undefined && <FeedbackBanner status="error" role="alert" title={error} />}
        <Button
          type="submit"
          size="sm"
          isDisabled={submitting}
          isLoading={submitting}
          label="Add link"
          variant="primary"
        />
      </Stack>
    </form>
  );
}

function LinkRemoveButton({
  issueId,
  projectId,
  link,
}: {
  issueId: string;
  projectId: string;
  link: IssueLink;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  async function onRemove() {
    setSubmitting(true);
    setError(undefined);
    try {
      await removeIssueLink(issueId, link.id);
      setConfirmOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issueQuery(issueId).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueActivityQuery(issueId).queryKey }),
      ]);
      toast({ body: "Link removed." });
    } catch (cause) {
      setConfirmOpen(false);
      const msg = cause instanceof Error ? cause.message : "Could not remove the link.";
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
        size="sm"
        onClick={() => setConfirmOpen(true)}
        isDisabled={submitting}
        label="Remove"
        variant="ghost"
      />
      {error !== undefined && <FeedbackBanner status="error" role="alert" title={error} />}
      <AlertDialog
        isOpen={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Remove link?"
        description={`Remove "${link.title}" from this issue?`}
        actionLabel="Remove link"
        actionVariant="destructive"
        isActionLoading={submitting}
        onAction={() => void onRemove()}
      />
    </>
  );
}
