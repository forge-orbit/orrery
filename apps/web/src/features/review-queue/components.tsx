import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Divider } from "@astryxdesign/core/Divider";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import type { ReviewQueueItem, ReviewQueueResponse } from "@orrery/contract";
import { CheckCheck } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { EmptyState } from "../../lib/EmptyState.tsx";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { Link } from "../../lib/Link.tsx";
import { LoadingRows } from "../../lib/LoadingRows.tsx";
import { OverlayDialog, OverlayDialogActions } from "../../lib/Overlay.tsx";
import { PageFrame } from "../../lib/PageFrame.tsx";
import { PageHeader } from "../../lib/PageHeader.tsx";
import { PriorityBadge } from "../../lib/PriorityBadge.tsx";
import { StatusPill } from "../../lib/StatusPill.tsx";
import { HumanAvatar } from "../../lib/avatar.tsx";
import { formatFullDateTime, relativeTime } from "../../lib/time.ts";
import { AgentBadge } from "../agents/index.ts";
import { LabelPill } from "../projects/index.ts";
import {
  formatBulkAcceptLabel,
  formatEveryoneElseHeading,
  formatReviewQueueProblem,
  formatReviewQueueSubtitle,
  formatSendBackSubtitle,
  formatWaitingHeading,
  getGroupSelectionValue,
  getSelectableItemIds,
  pruneSelectedIds,
  toggleGroupSelectedIds,
  toggleSelectedId,
} from "./model.ts";

export interface ReviewQueueViewProps {
  workspaceName?: string | undefined;
  workspaceId: string;
  queue: ReviewQueueResponse;
  onAcceptIssues: (issueIds: string[]) => Promise<void>;
  onSendBackIssue: (issueId: string, body: string) => Promise<void>;
}

interface BannerErrorState {
  title: string;
  description?: string;
}

export function ReviewQueueView({
  workspaceName,
  workspaceId,
  queue,
  onAcceptIssues,
  onSendBackIssue,
}: ReviewQueueViewProps) {
  const [rawSelectedIds, setRawSelectedIds] = useState<Set<string>>(() => new Set());
  const [acceptingIds, setAcceptingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isBulkAccepting, setIsBulkAccepting] = useState(false);
  const [bannerError, setBannerError] = useState<BannerErrorState | null>(null);
  const [sendBackTarget, setSendBackTarget] = useState<ReviewQueueItem | null>(null);
  const [sendBackBody, setSendBackBody] = useState("");
  const [sendBackError, setSendBackError] = useState<BannerErrorState | null>(null);
  const [sendBackFieldError, setSendBackFieldError] = useState<string | null>(null);
  const [isSendingBack, setIsSendingBack] = useState(false);

  const selectedIds = pruneSelectedIds(rawSelectedIds, queue);
  const selectedArray = Array.from(selectedIds);
  const isBusy = isBulkAccepting || acceptingIds.size > 0;

  async function runAccept(issueIds: string[], isBulk: boolean) {
    if (issueIds.length === 0 || isBusy) return;
    setBannerError(null);
    if (isBulk) setIsBulkAccepting(true);
    setAcceptingIds(new Set(issueIds));
    try {
      await onAcceptIssues(issueIds);
      setRawSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of issueIds) next.delete(id);
        return next;
      });
    } catch (cause) {
      setBannerError(
        formatReviewQueueProblem(
          cause,
          issueIds.length === 1 ? "Could not accept issue" : "Could not accept selected issues",
          "No issues were changed. Refresh and try again.",
        ),
      );
    } finally {
      setIsBulkAccepting(false);
      setAcceptingIds(new Set());
    }
  }

  function openSendBack(item: ReviewQueueItem) {
    setBannerError(null);
    setSendBackTarget(item);
    setSendBackBody("");
    setSendBackError(null);
    setSendBackFieldError(null);
  }

  function handleSendBackOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      setSendBackTarget(null);
      setSendBackBody("");
      setSendBackError(null);
      setSendBackFieldError(null);
    }
  }

  async function submitSendBack() {
    if (sendBackTarget === null || isSendingBack) return;
    const trimmed = sendBackBody.trim();
    if (trimmed === "") {
      setSendBackFieldError("Write a comment explaining what should change.");
      return;
    }
    setSendBackFieldError(null);
    setSendBackError(null);
    setIsSendingBack(true);
    try {
      await onSendBackIssue(sendBackTarget.id, trimmed);
      setRawSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(sendBackTarget.id);
        return next;
      });
      setSendBackTarget(null);
      setSendBackBody("");
    } catch (cause) {
      setSendBackError(
        formatReviewQueueProblem(
          cause,
          "Could not send issue back",
          "The comment was not posted and the issue status did not change.",
        ),
      );
    } finally {
      setIsSendingBack(false);
    }
  }

  const breadcrumbs =
    workspaceName === undefined
      ? undefined
      : [
          <Link key="home" to="/" color="secondary">
            Workspaces
          </Link>,
          <Link
            key="workspace"
            to="/workspaces/$workspaceId"
            params={{ workspaceId }}
            color="secondary"
          >
            {workspaceName}
          </Link>,
          <Text key="current" as="span" type="supporting" color="primary" weight="medium">
            Review queue
          </Text>,
        ];

  return (
    <PageFrame width="detail">
      <Stack gap={5} data-review-queue-page="">
        <PageHeader
          {...(breadcrumbs === undefined ? {} : { breadcrumbs })}
          title="Review queue"
          subtitle={formatReviewQueueSubtitle(queue)}
          hasDivider={false}
          actions={
            <Button
              type="button"
              variant="primary"
              label={formatBulkAcceptLabel(selectedArray.length)}
              isLoading={isBulkAccepting}
              isDisabled={selectedArray.length === 0 || isBusy}
              onClick={() => void runAccept(selectedArray, true)}
              data-review-bulk-accept=""
            />
          }
        />

        {bannerError !== null && (
          <FeedbackBanner
            status="error"
            role="alert"
            title={bannerError.title}
            {...(bannerError.description === undefined
              ? {}
              : { description: bannerError.description })}
            isDismissable
            dismissLabel="Dismiss error"
            onDismiss={() => setBannerError(null)}
          />
        )}

        {queue.totalCount === 0 ? (
          <Card variant="default" padding={6} data-review-empty="">
            <EmptyState
              icon={<Icon icon={CheckCheck} size="lg" color="secondary" />}
              heading="All caught up"
              description="Issues moved to review across your accessible projects appear here."
            />
          </Card>
        ) : (
          <Stack gap={4}>
            <ReviewQueueGroupCard
              groupKey="waiting"
              heading={formatWaitingHeading(queue.waitingOnYouCount)}
              items={queue.waitingOnYou}
              selectedIds={selectedIds}
              acceptingIds={acceptingIds}
              isBusy={isBusy}
              emptyHeading="Nothing waiting on you"
              emptyDescription="Issues assigned to you that are ready for review appear here."
              showAssignee={false}
              onToggleItem={(issueId) =>
                setRawSelectedIds((prev) => toggleSelectedId(prev, issueId))
              }
              onToggleGroup={() =>
                setRawSelectedIds((prev) => toggleGroupSelectedIds(prev, queue.waitingOnYou))
              }
              onAcceptItem={(issueId) => void runAccept([issueId], false)}
              onSendBackItem={openSendBack}
            />

            <ReviewQueueGroupCard
              groupKey="others"
              heading={formatEveryoneElseHeading(queue.everyoneElseCount)}
              items={queue.everyoneElse}
              selectedIds={selectedIds}
              acceptingIds={acceptingIds}
              isBusy={isBusy}
              emptyHeading="Nothing waiting on anyone else"
              emptyDescription="Other teammates' review items appear here, oldest first."
              showAssignee
              onToggleItem={(issueId) =>
                setRawSelectedIds((prev) => toggleSelectedId(prev, issueId))
              }
              onToggleGroup={() =>
                setRawSelectedIds((prev) => toggleGroupSelectedIds(prev, queue.everyoneElse))
              }
              onAcceptItem={(issueId) => void runAccept([issueId], false)}
              onSendBackItem={openSendBack}
            />
          </Stack>
        )}

        <SendBackDialog
          item={sendBackTarget}
          comment={sendBackBody}
          onCommentChange={(next) => {
            setSendBackBody(next);
            if (sendBackFieldError !== null && next.trim() !== "") {
              setSendBackFieldError(null);
            }
          }}
          fieldError={sendBackFieldError}
          error={sendBackError}
          isSubmitting={isSendingBack}
          onOpenChange={handleSendBackOpenChange}
          onSubmit={() => void submitSendBack()}
        />
      </Stack>
    </PageFrame>
  );
}

interface ReviewQueueGroupCardProps {
  groupKey: "waiting" | "others";
  heading: string;
  items: readonly ReviewQueueItem[];
  selectedIds: ReadonlySet<string>;
  acceptingIds: ReadonlySet<string>;
  isBusy: boolean;
  emptyHeading: string;
  emptyDescription: string;
  showAssignee: boolean;
  onToggleItem: (issueId: string) => void;
  onToggleGroup: () => void;
  onAcceptItem: (issueId: string) => void;
  onSendBackItem: (item: ReviewQueueItem) => void;
}

function ReviewQueueGroupCard({
  groupKey,
  heading,
  items,
  selectedIds,
  acceptingIds,
  isBusy,
  emptyHeading,
  emptyDescription,
  showAssignee,
  onToggleItem,
  onToggleGroup,
  onAcceptItem,
  onSendBackItem,
}: ReviewQueueGroupCardProps) {
  const selectableIds = getSelectableItemIds(items);
  const groupSelection = getGroupSelectionValue(items, selectedIds);

  return (
    <Card padding={0} data-review-group-card={groupKey}>
      <Stack gap={0}>
        <Stack
          direction="horizontal"
          align="center"
          gap={3}
          paddingInline={4}
          paddingBlock={3}
          wrap="wrap"
          data-review-group-header={groupKey}
        >
          {selectableIds.length > 0 && (
            <CheckboxInput
              label={`Select all in ${groupKey === "waiting" ? "Waiting on you" : "Everyone else"}`}
              isLabelHidden
              size="sm"
              value={groupSelection}
              isDisabled={isBusy}
              onChange={onToggleGroup}
            />
          )}
          <Heading level={2} weight="semibold" color="inherit">
            <Text
              as="span"
              type="body"
              size="sm"
              weight="semibold"
              color="inherit"
              data-review-group-heading={groupKey}
            >
              {heading}
            </Text>
          </Heading>
        </Stack>

        <Divider />

        {items.length === 0 ? (
          <Stack paddingInline={4} paddingBlock={3}>
            <EmptyState
              heading={emptyHeading}
              description={emptyDescription}
              isCompact
              headingLevel={3}
            />
          </Stack>
        ) : (
          <Stack role="list" aria-label={heading} gap={0} data-review-list={groupKey}>
            {items.map((item) => (
              <ReviewQueueRow
                key={item.id}
                item={item}
                isSelected={selectedIds.has(item.id)}
                isAccepting={acceptingIds.has(item.id)}
                isBusy={isBusy}
                showAssignee={showAssignee}
                onToggle={() => onToggleItem(item.id)}
                onAccept={() => onAcceptItem(item.id)}
                onSendBack={() => onSendBackItem(item)}
              />
            ))}
          </Stack>
        )}
      </Stack>
    </Card>
  );
}

interface ReviewQueueRowProps {
  item: ReviewQueueItem;
  isSelected: boolean;
  isAccepting: boolean;
  isBusy: boolean;
  showAssignee: boolean;
  onToggle: () => void;
  onAccept: () => void;
  onSendBack: () => void;
}

function ReviewQueueRow({
  item,
  isSelected,
  isAccepting,
  isBusy,
  showAssignee,
  onToggle,
  onAccept,
  onSendBack,
}: ReviewQueueRowProps) {
  const isStacked = useMediaQuery("(max-width: 56rem)");
  const isAgentActor = item.actor?.agentId != null;

  const actorMetadata = (
    <Stack direction="horizontal" align="center" gap={1.5} wrap="wrap" data-review-row-meta="">
      {item.actor !== null ? (
        isAgentActor ? (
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
              {item.actor.displayName}
            </Text>
          </Stack>
        )
      ) : null}

      {showAssignee && item.assignee !== null && (
        <>
          {item.actor !== null && (
            <Text as="span" type="supporting" size="xsm" color="secondary" aria-hidden="true">
              ·
            </Text>
          )}
          <Stack as="span" direction="horizontal" align="center" gap={1}>
            <HumanAvatar
              name={item.assignee.displayName}
              avatarUrl={item.assignee.avatarUrl}
              size="xsm"
            />
            <Text as="span" type="supporting" size="xsm" color="secondary">
              {item.assignee.displayName}
            </Text>
          </Stack>
        </>
      )}

      {(item.actor !== null || (showAssignee && item.assignee !== null)) && (
        <Text as="span" type="supporting" size="xsm" color="secondary" aria-hidden="true">
          ·
        </Text>
      )}

      <Text as="span" type="supporting" size="xsm" color="secondary" textWrap="nowrap">
        <time dateTime={item.updatedAt} title={formatFullDateTime(item.updatedAt)}>
          {relativeTime(item.updatedAt)}
        </time>
      </Text>
    </Stack>
  );

  const rowActions = (
    <Stack direction="horizontal" align="center" gap={2} wrap="wrap" data-review-row-actions="">
      <StackItem size="static">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          label="Send back"
          isDisabled={isBusy}
          onClick={onSendBack}
        />
      </StackItem>
      <StackItem size="static">
        <Button
          type="button"
          variant="primary"
          size="sm"
          label="Accept"
          isLoading={isAccepting}
          isDisabled={isBusy || item.needsInput}
          onClick={onAccept}
        />
      </StackItem>
    </Stack>
  );

  const mainInfo = isStacked ? (
    <Stack gap={1} data-review-row-main="">
      <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
        <Text as="span" type="code" size="xsm" color="secondary" textWrap="nowrap">
          {item.identifier}
        </Text>
        <PriorityBadge priority={item.priority} size="sm" />
        {item.needsInput && <StatusPill status="needs_input" size="sm" />}
      </Stack>
      <Link to="/issues/$issueId" params={{ issueId: item.id }} color="primary" weight="medium">
        {item.title}
      </Link>
      {item.labels.length > 0 && (
        <Stack direction="horizontal" align="center" gap={1.5} wrap="wrap">
          {item.labels.map((label) => (
            <LabelPill key={label.id} label={label} />
          ))}
        </Stack>
      )}
    </Stack>
  ) : (
    <Stack direction="horizontal" align="center" gap={2} wrap="wrap" data-review-row-main="">
      <Text as="span" type="code" size="xsm" color="secondary" textWrap="nowrap">
        {item.identifier}
      </Text>
      <PriorityBadge priority={item.priority} size="sm" />
      <Link to="/issues/$issueId" params={{ issueId: item.id }} color="primary" weight="medium">
        {item.title}
      </Link>
      {item.labels.map((label) => (
        <LabelPill key={label.id} label={label} />
      ))}
      {item.needsInput && <StatusPill status="needs_input" size="sm" />}
    </Stack>
  );

  return (
    <Stack
      role="listitem"
      direction="horizontal"
      align={isStacked ? "start" : "center"}
      gap={3}
      paddingInline={4}
      paddingBlock={3}
      data-review-row=""
      data-review-issue-id={item.id}
      data-selected={isSelected ? "true" : "false"}
      data-attention={item.needsInput ? "true" : "false"}
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('a, button, input, label, [role="checkbox"]')
        ) {
          return;
        }
        const link = event.currentTarget.querySelector<HTMLAnchorElement>(
          `a[href="/issues/${item.id}"]`,
        );
        link?.click();
      }}
    >
      <StackItem size="static" data-review-row-check="">
        <CheckboxInput
          label={`Select ${item.identifier}`}
          isLabelHidden
          size="sm"
          value={isSelected}
          isDisabled={isBusy || item.needsInput}
          {...(item.needsInput
            ? { disabledMessage: "Answer the open question before accepting this issue." }
            : {})}
          onChange={onToggle}
        />
      </StackItem>

      {isStacked ? (
        <StackItem size="fill" data-review-row-body="">
          <Stack gap={2}>
            {mainInfo}
            {actorMetadata}
            {rowActions}
          </Stack>
        </StackItem>
      ) : (
        <>
          <StackItem size="fill" data-review-row-body="">
            {mainInfo}
          </StackItem>
          <StackItem size="static" data-review-row-trailing="">
            <Stack direction="horizontal" align="center" gap={3}>
              {actorMetadata}
              {rowActions}
            </Stack>
          </StackItem>
        </>
      )}
    </Stack>
  );
}

export interface SendBackDialogProps {
  item: ReviewQueueItem | null;
  comment: string;
  onCommentChange: (value: string) => void;
  fieldError: string | null;
  error: BannerErrorState | null;
  isSubmitting: boolean;
  onOpenChange: (isOpen: boolean) => void;
  onSubmit: () => void;
}

export function SendBackDialog({
  item,
  comment,
  onCommentChange,
  fieldError,
  error,
  isSubmitting,
  onOpenChange,
  onSubmit,
}: SendBackDialogProps) {
  const formId = useId();
  const isOpen = item !== null;

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit();
  }

  return (
    <OverlayDialog
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title={item === null ? "Send back for changes" : `Send ${item.identifier} back for changes`}
      {...(item === null ? {} : { subtitle: formatSendBackSubtitle(item) })}
      purpose="form"
      width="28rem"
      isDirty={comment.trim().length > 0}
      discardTitle="Discard feedback?"
      discardDescription="Your feedback comment has not been sent yet."
      keepEditingLabel="Keep editing"
      discardLabel="Discard"
      contentLabel="Send back issue form"
      footer={
        <OverlayDialogActions
          confirmLabel="Send back"
          cancelLabel="Cancel"
          confirmType="submit"
          confirmForm={formId}
          confirmVariant="primary"
          isConfirmLoading={isSubmitting}
          isConfirmDisabled={isSubmitting}
        />
      }
    >
      <form id={formId} onSubmit={handleFormSubmit} aria-label="Send back feedback form">
        <Stack gap={3}>
          {error !== null && (
            <FeedbackBanner
              status="error"
              role="alert"
              title={error.title}
              {...(error.description === undefined ? {} : { description: error.description })}
            />
          )}
          <TextArea
            label="Feedback"
            htmlName="body"
            value={comment}
            onChange={onCommentChange}
            placeholder="e.g. Dark mode screenshot is clipped at bottom..."
            rows={4}
            isRequired
            htmlMaxLength={20_000}
            hasAutoFocus
            isDisabled={isSubmitting}
            {...(fieldError === null ? {} : { status: { type: "error", message: fieldError } })}
          />
        </Stack>
      </form>
    </OverlayDialog>
  );
}

export function ReviewQueueLoadingState() {
  return (
    <PageFrame width="detail">
      <Stack gap={5} data-review-queue-loading="">
        <PageHeader title="Review queue" hasDivider={false} />
        <Card padding={4}>
          <LoadingRows rows={5} label="Loading review queue" hasLeading hasTrailing />
        </Card>
      </Stack>
    </PageFrame>
  );
}

export function ReviewQueueErrorState({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry?: () => void;
}) {
  const problem = formatReviewQueueProblem(
    error,
    "Could not load the review queue",
    "Check your connection and try again.",
  );

  return (
    <PageFrame width="detail">
      <Stack gap={5} data-review-queue-error="">
        <PageHeader title="Review queue" hasDivider={false} />
        <FeedbackBanner
          container="section"
          status="error"
          role="alert"
          title={problem.title}
          {...(problem.description === undefined ? {} : { description: problem.description })}
          endContent={
            onRetry === undefined ? undefined : (
              <Button type="button" size="sm" variant="secondary" label="Retry" onClick={onRetry} />
            )
          }
        />
      </Stack>
    </PageFrame>
  );
}
