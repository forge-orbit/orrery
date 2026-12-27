import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Link as AstryxLink } from "@astryxdesign/core/Link";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type {
  Issue,
  IssueComment,
  IssueDetail,
  ProjectAccessLevel,
  Question,
  ReviewQueueItem,
} from "@orrery/contract";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Lock,
  MessageSquareWarning,
  Paperclip,
} from "lucide-react";
import type { RefObject } from "react";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { Link } from "../../lib/Link.tsx";
import { LoadingRows } from "../../lib/LoadingRows.tsx";
import { OverlayDrawer } from "../../lib/Overlay.tsx";
import { PriorityBadge } from "../../lib/PriorityBadge.tsx";
import { StatusPill } from "../../lib/StatusPill.tsx";
import { ActorAvatar } from "../../lib/actor.tsx";
import { HumanAvatar } from "../../lib/avatar.tsx";
import { formatDeadlineStatus, formatFullDateTime, relativeTime } from "../../lib/time.ts";
import { AgentBadge } from "../agents/index.ts";
import { isPendingQuestion, issueQuestionsQuery } from "../inbox/index.ts";
import { ReviewQueueEvidenceSummary } from "./evidence.tsx";
import {
  issueBlockedByQuery,
  issueCommentsQuery,
  issueQuery,
  issueStatusLabels,
  LabelGroup,
  MentionMarkdown,
  projectQuery,
} from "../projects/index.ts";
import {
  formatReviewFileSize,
  formatReviewInspectorAcceptLabel,
  formatReviewPosition,
  formatReviewQueueProblem,
  getRecentReviewComments,
  getReviewGroupLabel,
  getReviewLinkKindLabel,
  type ReviewQueuePosition,
} from "./model.ts";

export interface ReviewQueueInspectorError {
  title: string;
  description?: string;
}

export interface ReviewQueueInspectorContentProps {
  item: ReviewQueueItem;
  workspaceId?: string | undefined;
  issueDetail: IssueDetail | undefined;
  issueLoading: boolean;
  issueError: unknown;
  onRetryIssue?: (() => void) | undefined;
  comments: readonly IssueComment[] | undefined;
  commentsLoading: boolean;
  commentsError: unknown;
  onRetryComments?: (() => void) | undefined;
  blockedBy: readonly Issue[] | undefined;
  questions: readonly Question[] | undefined;
  accessLevel: ProjectAccessLevel | undefined;
  bannerError?: ReviewQueueInspectorError | null | undefined;
  onDismissError?: (() => void) | undefined;
  headingRef?: RefObject<HTMLHeadingElement | null> | undefined;
}

export function ReviewQueueInspectorContent({
  item,
  workspaceId,
  issueDetail,
  issueLoading,
  issueError,
  onRetryIssue,
  comments,
  commentsLoading,
  commentsError,
  onRetryComments,
  blockedBy,
  questions,
  accessLevel,
  bannerError = null,
  onDismissError,
  headingRef,
}: ReviewQueueInspectorContentProps) {
  const isReadOnly = accessLevel === "read";
  const isAgentActor = item.actor?.agentId != null;
  const openQuestions = (questions ?? []).filter(isPendingQuestion);
  const { visible: recentComments, hiddenCount } = getRecentReviewComments(comments ?? []);
  const issueProblem =
    issueError == null
      ? null
      : formatReviewQueueProblem(
          issueError,
          "Could not load issue details",
          "Refresh or open the full issue to view it.",
        );
  const commentsProblem =
    commentsError == null
      ? null
      : formatReviewQueueProblem(commentsError, "Could not load comments");

  const effectiveTitle = issueDetail?.title ?? item.title;
  const effectiveLabels = issueDetail?.labels ?? item.labels;
  const effectivePriority = issueDetail?.priority ?? item.priority;
  const effectiveAssignee = issueDetail?.assignee ?? item.assignee;
  const effectiveUpdatedAt = issueDetail?.updatedAt ?? item.updatedAt;
  const effectiveNeedsInput = item.needsInput || issueDetail?.needsInput === true;
  const links = issueDetail?.links ?? [];
  const attachments = issueDetail?.attachments ?? [];
  const blockers = blockedBy ?? [];

  return (
    <Stack gap={4} data-review-inspector-content={item.id}>
      {bannerError !== null && (
        <FeedbackBanner
          status="error"
          role="alert"
          title={bannerError.title}
          {...(bannerError.description === undefined
            ? {}
            : { description: bannerError.description })}
          {...(onDismissError === undefined
            ? {}
            : {
                isDismissable: true,
                dismissLabel: "Dismiss error",
                onDismiss: onDismissError,
              })}
        />
      )}

      <Stack gap={2}>
        <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
          <Text as="span" type="code" size="xsm" color="secondary" textWrap="nowrap">
            {item.identifier}
          </Text>
          <PriorityBadge priority={effectivePriority} size="sm" />
          <StatusPill status={issueDetail?.status ?? "review"} size="sm" />
          {effectiveNeedsInput && <StatusPill status="needs_input" size="sm" />}
          <Token label={item.projectName} color="gray" size="sm" />
        </Stack>

        <Heading
          {...(headingRef === undefined ? {} : { ref: headingRef })}
          level={2}
          color="inherit"
          tabIndex={-1}
          data-review-inspector-title=""
        >
          {effectiveTitle}
        </Heading>

        {effectiveLabels.length > 0 && <LabelGroup labels={effectiveLabels} />}

        <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
          {item.actor !== null &&
            (isAgentActor ? (
              <Text as="span" type="supporting" size="xsm" color="secondary">
                <AgentBadge
                  harness={item.actor.agentName ?? item.actor.displayName}
                  name={item.actor.displayName}
                  size="sm"
                />
              </Text>
            ) : (
              <Stack as="span" direction="horizontal" align="center" gap={1}>
                <HumanAvatar
                  name={item.actor.displayName}
                  avatarUrl={item.actor.avatarUrl}
                  size="xsm"
                />
                <Text as="span" type="supporting" size="xsm" color="secondary">
                  {`From ${item.actor.displayName}`}
                </Text>
              </Stack>
            ))}

          {effectiveAssignee !== null && (
            <Stack as="span" direction="horizontal" align="center" gap={1}>
              <HumanAvatar
                name={effectiveAssignee.displayName}
                avatarUrl={effectiveAssignee.avatarUrl}
                size="xsm"
              />
              <Text as="span" type="supporting" size="xsm" color="secondary">
                {`Assigned to ${effectiveAssignee.displayName}`}
              </Text>
            </Stack>
          )}

          <Text as="span" type="supporting" size="xsm" color="secondary" textWrap="nowrap">
            <time dateTime={effectiveUpdatedAt} title={formatFullDateTime(effectiveUpdatedAt)}>
              {`Updated ${relativeTime(effectiveUpdatedAt)}`}
            </time>
          </Text>
        </Stack>
      </Stack>

      <ReviewQueueEvidenceSummary
        item={item}
        workspaceId={workspaceId}
        variant="inspector"
        canDelegate={accessLevel !== undefined && !isReadOnly}
      />

      {isReadOnly && (
        <FeedbackBanner
          status="info"
          role="status"
          title="Read-only access"
          description="You need Contribute or Manage access on this project to accept or send back this issue."
          data-review-readonly-banner=""
        />
      )}

      {effectiveNeedsInput && (
        <Stack gap={2} data-review-inspector-question="">
          <Stack direction="horizontal" align="center" justify="between" gap={2} wrap="wrap">
            <Stack direction="horizontal" align="center" gap={1.5}>
              <Icon icon={MessageSquareWarning} size="sm" color="inherit" aria-hidden="true" />
              <Text as="span" type="body" size="sm" weight="semibold" color="inherit">
                Waiting on an open question
              </Text>
            </Stack>
            <Link to="/inbox" color="accent" hasUnderline>
              Answer in Inbox
            </Link>
          </Stack>
          <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
            Answer the open question before accepting this issue. You can still send it back to Todo
            with feedback if you have Contribute or Manage access.
          </Text>
          {openQuestions.map((question) => {
            const deadline = formatDeadlineStatus(question.responseDeadlineAt);
            return (
              <Stack key={question.id} gap={0.5} data-review-question-id={question.id}>
                <Text as="p" display="block" type="body" size="sm" color="primary">
                  {question.question}
                </Text>
                <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
                  {deadline === null
                    ? `Plan B: ${question.proposedFallback}`
                    : `${deadline.label} · Plan B: ${question.proposedFallback}`}
                </Text>
              </Stack>
            );
          })}
        </Stack>
      )}

      <Divider />

      <Stack gap={2} data-review-inspector-description="">
        <Heading level={3} color="inherit">
          <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
            Description
          </Text>
        </Heading>
        {issueLoading && issueDetail === undefined ? (
          <LoadingRows rows={3} label="Loading issue description" hasTrailing={false} />
        ) : issueProblem !== null ? (
          <FeedbackBanner
            status="error"
            role="alert"
            title={issueProblem.title}
            {...(issueProblem.description === undefined
              ? {}
              : { description: issueProblem.description })}
            endContent={
              onRetryIssue === undefined ? undefined : (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  label="Retry"
                  onClick={onRetryIssue}
                />
              )
            }
          />
        ) : issueDetail !== undefined && issueDetail.body.trim() !== "" ? (
          <MentionMarkdown projectId={item.projectId}>{issueDetail.body}</MentionMarkdown>
        ) : (
          <Text as="p" display="block" type="supporting" size="sm" color="secondary">
            No description provided.
          </Text>
        )}
      </Stack>

      {blockers.length > 0 && (
        <>
          <Divider />
          <Stack gap={2} data-review-inspector-blockers="">
            <Heading level={3} color="inherit">
              <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
                {`Blocked by · ${blockers.length}`}
              </Text>
            </Heading>
            <Stack as="ul" gap={1.5}>
              {blockers.map((blocker) => (
                <Stack
                  as="li"
                  key={blocker.id}
                  direction="horizontal"
                  align="center"
                  gap={2}
                  wrap="wrap"
                >
                  <Text as="span" type="code" size="xsm" color="secondary" textWrap="nowrap">
                    {blocker.identifier}
                  </Text>
                  <Link
                    to="/issues/$issueId"
                    params={{ issueId: blocker.id }}
                    color="primary"
                    weight="medium"
                  >
                    {blocker.title}
                  </Link>
                  <StatusPill
                    status={blocker.status}
                    label={issueStatusLabels[blocker.status]}
                    size="sm"
                    hasIcon={false}
                  />
                </Stack>
              ))}
            </Stack>
          </Stack>
        </>
      )}

      {links.length > 0 && (
        <>
          <Divider />
          <Stack gap={2} data-review-inspector-links="">
            <Heading level={3} color="inherit">
              <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
                {`Links · ${links.length}`}
              </Text>
            </Heading>
            <Stack as="ul" gap={1.5}>
              {links.map((link) => (
                <Stack
                  as="li"
                  key={link.id}
                  direction="horizontal"
                  align="center"
                  gap={2}
                  wrap="wrap"
                >
                  <Token label={getReviewLinkKindLabel(link.kind)} color="gray" size="sm" />
                  <AstryxLink href={link.url} target="_blank" rel="noopener noreferrer">
                    {link.title}
                  </AstryxLink>
                </Stack>
              ))}
            </Stack>
          </Stack>
        </>
      )}

      {attachments.length > 0 && (
        <>
          <Divider />
          <Stack gap={2} data-review-inspector-attachments="">
            <Heading level={3} color="inherit">
              <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
                {`Attachments · ${attachments.length}`}
              </Text>
            </Heading>
            <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
              {attachments.map((attachment) => (
                <Stack
                  as="span"
                  key={attachment.id}
                  direction="horizontal"
                  align="center"
                  gap={1.5}
                  data-review-inspector-attachment=""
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
                    {`· ${formatReviewFileSize(attachment.byteSize)}`}
                  </Text>
                </Stack>
              ))}
            </Stack>
          </Stack>
        </>
      )}

      <Divider />

      <Stack gap={2} data-review-inspector-comments="">
        <Stack direction="horizontal" align="center" justify="between" gap={2} wrap="wrap">
          <Heading level={3} color="inherit">
            <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
              {comments === undefined ? "Recent comments" : `Recent comments · ${comments.length}`}
            </Text>
          </Heading>
          {hiddenCount > 0 && (
            <Link to="/issues/$issueId" params={{ issueId: item.id }} color="accent" hasUnderline>
              {`View all ${comments?.length ?? 0}`}
            </Link>
          )}
        </Stack>

        {commentsLoading && comments === undefined ? (
          <LoadingRows rows={2} label="Loading comments" hasLeading hasTrailing={false} />
        ) : commentsProblem !== null ? (
          <FeedbackBanner
            status="error"
            role="alert"
            title={commentsProblem.title}
            endContent={
              onRetryComments === undefined ? undefined : (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  label="Retry"
                  onClick={onRetryComments}
                />
              )
            }
          />
        ) : recentComments.length === 0 ? (
          <Text as="p" display="block" type="supporting" size="sm" color="secondary">
            No comments yet.
          </Text>
        ) : (
          <Stack as="ul" gap={0}>
            {recentComments.map((comment) => (
              <Stack as="li" key={comment.id} gap={1} data-review-inspector-comment="">
                <Stack direction="horizontal" align="center" justify="between" gap={2} wrap="wrap">
                  <Stack as="span" direction="horizontal" align="center" gap={1.5}>
                    <ActorAvatar actor={comment.author} />
                    <Text as="span" type="body" size="sm" weight="semibold" color="primary">
                      {comment.author.displayName}
                    </Text>
                    {comment.author.agentId != null && (
                      <StatusPill status="active_agent" label="agent" size="sm" hasIcon={false} />
                    )}
                  </Stack>
                  <Text as="span" type="supporting" size="xsm" color="secondary" textWrap="nowrap">
                    <time
                      dateTime={comment.createdAt}
                      title={formatFullDateTime(comment.createdAt)}
                    >
                      {relativeTime(comment.createdAt)}
                    </time>
                  </Text>
                </Stack>
                <MentionMarkdown projectId={item.projectId}>{comment.body}</MentionMarkdown>
              </Stack>
            ))}
          </Stack>
        )}
      </Stack>
    </Stack>
  );
}

interface ReviewQueueInspectorNavProps {
  itemId: string;
  position: ReviewQueuePosition | null;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
}

function ReviewQueueInspectorNav({
  itemId,
  position,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
}: ReviewQueueInspectorNavProps) {
  return (
    <Stack
      direction="horizontal"
      align="center"
      justify="between"
      gap={2}
      wrap="wrap"
      data-review-inspector-nav=""
    >
      <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
        {position !== null && (
          <Text
            as="span"
            type="supporting"
            size="xsm"
            weight="semibold"
            color="secondary"
            data-review-position=""
          >
            {`${formatReviewPosition(position.index, position.total)} · ${getReviewGroupLabel(position.group)}`}
          </Text>
        )}
      </Stack>
      <Stack direction="horizontal" align="center" gap={1} data-review-nav-group="">
        <IconButton
          icon={<Icon icon={ChevronLeft} />}
          label="Previous issue"
          tooltip="Previous issue (K)"
          variant="ghost"
          size="sm"
          isDisabled={!hasPrev}
          onClick={onPrev}
        />
        <IconButton
          icon={<Icon icon={ChevronRight} />}
          label="Next issue"
          tooltip="Next issue (J)"
          variant="ghost"
          size="sm"
          isDisabled={!hasNext}
          onClick={onNext}
        />
        <Link to="/issues/$issueId" params={{ issueId: itemId }} color="accent" hasUnderline>
          <Stack as="span" direction="horizontal" align="center" gap={1}>
            <Text as="span" type="inherit" size="xsm" weight="medium" color="inherit">
              Open
            </Text>
            <Icon icon={ArrowUpRight} size="xsm" color="inherit" aria-hidden="true" />
          </Stack>
        </Link>
      </Stack>
    </Stack>
  );
}

interface ReviewQueueInspectorFooterProps {
  needsInput: boolean;
  isReadOnly: boolean;
  hasNext: boolean;
  isAccepting: boolean;
  isBusy: boolean;
  onAccept: () => void;
  onSendBack: () => void;
}

function ReviewQueueInspectorFooter({
  needsInput,
  isReadOnly,
  hasNext,
  isAccepting,
  isBusy,
  onAccept,
  onSendBack,
}: ReviewQueueInspectorFooterProps) {
  return (
    <Stack
      direction="horizontal"
      align="center"
      justify="between"
      gap={2}
      wrap="wrap"
      data-review-inspector-footer=""
    >
      <StackItem size="static">
        {isReadOnly ? (
          <Stack direction="horizontal" align="center" gap={1}>
            <Icon icon={Lock} size="xsm" color="secondary" aria-hidden="true" />
            <Text as="span" type="supporting" size="xsm" color="secondary">
              Read-only
            </Text>
          </Stack>
        ) : (
          <Text as="span" type="supporting" size="xsm" color="secondary">
            {hasNext ? "Continues to next item" : "Last item in queue"}
          </Text>
        )}
      </StackItem>
      <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          label="Send back"
          isDisabled={isBusy || isReadOnly}
          onClick={onSendBack}
          data-review-inspector-send-back=""
        />
        <Button
          type="button"
          variant="primary"
          size="sm"
          label={formatReviewInspectorAcceptLabel(hasNext)}
          isLoading={isAccepting}
          isDisabled={isBusy || isReadOnly || needsInput}
          onClick={onAccept}
          data-review-inspector-accept=""
        />
      </Stack>
    </Stack>
  );
}

export interface ReviewQueueInspectorProps {
  item: ReviewQueueItem;
  workspaceId?: string | undefined;
  position: ReviewQueuePosition | null;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  isAccepting: boolean;
  isBusy: boolean;
  onAccept: () => void;
  onSendBack: () => void;
  bannerError?: ReviewQueueInspectorError | null | undefined;
  onDismissError?: (() => void) | undefined;
  headingRef?: RefObject<HTMLHeadingElement | null> | undefined;
  /** Render inside a responsive `OverlayDrawer` below desktop width. */
  variant: "panel" | "drawer";
  isDrawerOpen?: boolean;
  onDrawerOpenChange?: (isOpen: boolean) => void;
}

function ReviewQueueInspectorQueries({
  item,
  workspaceId,
  bannerError,
  onDismissError,
  headingRef,
  children,
}: {
  item: ReviewQueueItem;
  workspaceId?: string | undefined;
  bannerError?: ReviewQueueInspectorError | null | undefined;
  onDismissError?: (() => void) | undefined;
  headingRef?: RefObject<HTMLHeadingElement | null> | undefined;
  children: (state: {
    content: React.ReactNode;
    isReadOnly: boolean;
    effectiveNeedsInput: boolean;
  }) => React.ReactNode;
}) {
  const issue = useQuery(issueQuery(item.id));
  const comments = useQuery(issueCommentsQuery(item.id));
  const blockedBy = useQuery(issueBlockedByQuery(item.id));
  const project = useQuery(projectQuery(item.projectId));
  const questions = useQuery({
    ...issueQuestionsQuery(item.id),
    enabled: item.needsInput,
  });

  const accessLevel = project.data?.accessLevel;
  const isReadOnly = accessLevel === undefined || accessLevel === "read";
  const effectiveNeedsInput = item.needsInput || issue.data?.needsInput === true;

  const content = (
    <ReviewQueueInspectorContent
      item={item}
      workspaceId={workspaceId}
      issueDetail={issue.data}
      issueLoading={issue.isPending}
      issueError={issue.isError ? issue.error : null}
      onRetryIssue={() => void issue.refetch()}
      comments={comments.data}
      commentsLoading={comments.isPending}
      commentsError={comments.isError ? comments.error : null}
      onRetryComments={() => void comments.refetch()}
      blockedBy={blockedBy.data}
      questions={item.needsInput ? questions.data : undefined}
      accessLevel={accessLevel}
      bannerError={bannerError}
      onDismissError={onDismissError}
      headingRef={headingRef}
    />
  );

  return children({ content, isReadOnly, effectiveNeedsInput });
}

export function ReviewQueueInspector({
  item,
  workspaceId,
  position,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  isAccepting,
  isBusy,
  onAccept,
  onSendBack,
  bannerError,
  onDismissError,
  headingRef,
  variant,
  isDrawerOpen = false,
  onDrawerOpenChange,
}: ReviewQueueInspectorProps) {
  if (variant === "drawer") {
    if (!isDrawerOpen) return null;
    const subtitle =
      position === null ? item.projectName : formatReviewPosition(position.index, position.total);

    return (
      <ReviewQueueInspectorQueries
        item={item}
        workspaceId={workspaceId}
        bannerError={bannerError}
        onDismissError={onDismissError}
        headingRef={headingRef}
      >
        {({ content, isReadOnly, effectiveNeedsInput }) => (
          <OverlayDrawer
            isOpen
            onOpenChange={onDrawerOpenChange ?? (() => {})}
            title={item.identifier}
            subtitle={subtitle}
            label={`Inspect ${item.identifier}`}
            width="32rem"
            purpose="info"
            contentLabel="Review queue issue details"
            headerEndContent={
              <Stack direction="horizontal" align="center" gap={1} data-review-nav-group="">
                <IconButton
                  icon={<Icon icon={ChevronLeft} />}
                  label="Previous issue"
                  tooltip="Previous issue"
                  variant="ghost"
                  size="sm"
                  isDisabled={!hasPrev}
                  onClick={onPrev}
                />
                <IconButton
                  icon={<Icon icon={ChevronRight} />}
                  label="Next issue"
                  tooltip="Next issue"
                  variant="ghost"
                  size="sm"
                  isDisabled={!hasNext}
                  onClick={onNext}
                />
                <Link
                  to="/issues/$issueId"
                  params={{ issueId: item.id }}
                  color="accent"
                  hasUnderline
                >
                  Open
                </Link>
              </Stack>
            }
            footer={
              <ReviewQueueInspectorFooter
                needsInput={effectiveNeedsInput}
                isReadOnly={isReadOnly}
                hasNext={hasNext}
                isAccepting={isAccepting}
                isBusy={isBusy}
                onAccept={onAccept}
                onSendBack={onSendBack}
              />
            }
          >
            {content}
          </OverlayDrawer>
        )}
      </ReviewQueueInspectorQueries>
    );
  }

  return (
    <ReviewQueueInspectorQueries
      item={item}
      workspaceId={workspaceId}
      bannerError={bannerError}
      onDismissError={onDismissError}
      headingRef={headingRef}
    >
      {({ content, isReadOnly, effectiveNeedsInput }) => (
        <Stack as="aside" aria-label="Review inspector" data-review-inspector-panel="">
          <Stack gap={0} data-review-inspector-shell="">
            <Stack paddingInline={4} paddingBlock={3} data-review-inspector-header="">
              <ReviewQueueInspectorNav
                itemId={item.id}
                position={position}
                hasPrev={hasPrev}
                hasNext={hasNext}
                onPrev={onPrev}
                onNext={onNext}
              />
            </Stack>
            <Divider />
            <Stack key={item.id} padding={4} data-review-inspector-body="">
              {content}
            </Stack>
            <Divider />
            <Stack paddingInline={4} paddingBlock={3} data-review-inspector-footer-bar="">
              <ReviewQueueInspectorFooter
                needsInput={effectiveNeedsInput}
                isReadOnly={isReadOnly}
                hasNext={hasNext}
                isAccepting={isAccepting}
                isBusy={isBusy}
                onAccept={onAccept}
                onSendBack={onSendBack}
              />
            </Stack>
          </Stack>
        </Stack>
      )}
    </ReviewQueueInspectorQueries>
  );
}
