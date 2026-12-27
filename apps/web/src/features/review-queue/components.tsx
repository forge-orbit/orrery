import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Divider } from "@astryxdesign/core/Divider";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { Kbd } from "@astryxdesign/core/Kbd";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import {
  MAX_SEND_BACK_BODY_LENGTH,
  type ReviewQueueItem,
  type ReviewQueueResponse,
} from "@orrery/contract";
import { CheckCheck, ChevronLeft, ChevronRight, PanelRightOpen } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useId, useRef, useState } from "react";
import { EmptyState } from "../../lib/EmptyState.tsx";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { Link } from "../../lib/Link.tsx";
import { LoadingRows } from "../../lib/LoadingRows.tsx";
import { OverlayDialog, OverlayDialogActions } from "../../lib/Overlay.tsx";
import { PageFrame } from "../../lib/PageFrame.tsx";
import { PageHeader } from "../../lib/PageHeader.tsx";
import { PriorityBadge } from "../../lib/PriorityBadge.tsx";
import { isImeEvent, useAppShortcuts } from "../../lib/shortcuts.ts";
import { StatusPill } from "../../lib/StatusPill.tsx";
import { HumanAvatar } from "../../lib/avatar.tsx";
import { formatFullDateTime, relativeTime } from "../../lib/time.ts";
import { AgentBadge } from "../agents/index.ts";
import { useReviewDecision, LabelGroup, ReviewInterruptionWarning } from "../projects/index.ts";
import { SendBackFindings } from "../review-reports/index.ts";
import { ReviewQueueEvidenceSummary } from "./evidence.tsx";
import { ReviewQueueInspector } from "./inspector.tsx";
import {
  canInspectShortcutTarget,
  formatBulkAcceptLabel,
  formatEveryoneElseHeading,
  formatReviewPosition,
  formatReviewQueueProblem,
  formatReviewQueueSubtitle,
  formatSendBackSubtitle,
  formatWaitingHeading,
  getAdjacentIssueId,
  getContinuationIssueId,
  getGroupSelectionValue,
  getIssuePosition,
  getOrderedReviewItems,
  getReviewGroupLabel,
  getSelectableItemIds,
  getSelectedInterruptedItems,
  pruneSelectedIds,
  resolveActiveIssueId,
  toggleGroupSelectedIds,
  toggleSelectedId,
  type ReviewQueueGroupKey,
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
  source: "queue" | "inspector";
}

function scheduleFocus(callback: () => void) {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => callback());
  } else {
    callback();
  }
}

export function ReviewQueueView({
  workspaceName,
  workspaceId,
  queue,
  onAcceptIssues,
  onSendBackIssue,
}: ReviewQueueViewProps) {
  const isDesktopSplit = useMediaQuery("(min-width: 68rem)");
  const [rawSelectedIds, setRawSelectedIds] = useState<Set<string>>(() => new Set());
  const [rawActiveId, setRawActiveId] = useState<string | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [acceptingIds, setAcceptingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isBulkAccepting, setIsBulkAccepting] = useState(false);
  const [bannerError, setBannerError] = useState<BannerErrorState | null>(null);
  const [sendBackTargetId, setSendBackTargetId] = useState<string | null>(null);
  const [sendBackSnapshot, setSendBackSnapshot] = useState<ReviewQueueItem | null>(null);
  const [sendBackDrafts, setSendBackDrafts] = useState<Record<string, string>>({});
  const [sendBackError, setSendBackError] = useState<{
    title: string;
    description?: string;
  } | null>(null);
  const [sendBackFieldError, setSendBackFieldError] = useState<string | null>(null);
  const [isSendingBack, setIsSendingBack] = useState(false);

  const rowRefs = useRef<Map<string, HTMLElement>>(new Map());
  const inspectorHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const emptyStateRef = useRef<HTMLDivElement | null>(null);
  const sendBackOriginRef = useRef<"row" | "inspector">("row");
  const resumeDrawerAfterSendBackRef = useRef(false);

  const orderedItems = getOrderedReviewItems(queue);
  const activeIssueId = resolveActiveIssueId(rawActiveId, orderedItems);
  if (activeIssueId !== rawActiveId) setRawActiveId(activeIssueId);
  const activeItem =
    activeIssueId === null
      ? null
      : (orderedItems.find((item) => item.id === activeIssueId) ?? null);
  const activePosition = getIssuePosition(activeIssueId, queue);
  const prevIssueId = getAdjacentIssueId(activeIssueId, orderedItems, "prev");
  const nextIssueId = getAdjacentIssueId(activeIssueId, orderedItems, "next");
  const hasPrev = prevIssueId !== null;
  const hasNext = nextIssueId !== null;

  const selectedIds = pruneSelectedIds(rawSelectedIds, queue);
  const selectedArray = Array.from(selectedIds);
  const selectedInterruptedItems = getSelectedInterruptedItems(orderedItems, selectedIds);
  const isBusy = isBulkAccepting || acceptingIds.size > 0;

  // Resolve send-back target by stable ID from the live queue first, falling back to
  // the snapshot captured when the dialog opened so concurrent refetches never lose context.
  const sendBackTarget =
    sendBackTargetId === null
      ? null
      : (orderedItems.find((item) => item.id === sendBackTargetId) ??
        (sendBackSnapshot?.id === sendBackTargetId ? sendBackSnapshot : null));
  const sendBackBody = sendBackTargetId === null ? "" : (sendBackDrafts[sendBackTargetId] ?? "");

  function registerRowRef(issueId: string, node: HTMLElement | null) {
    if (node === null) rowRefs.current.delete(issueId);
    else rowRefs.current.set(issueId, node);
  }

  function focusRow(issueId: string) {
    const node = rowRefs.current.get(issueId);
    if (node !== undefined && node.isConnected) {
      node.focus();
    }
  }

  function focusAfterAdvance(nextId: string | null, origin: "row" | "inspector") {
    scheduleFocus(() => {
      if (nextId === null) {
        if (emptyStateRef.current?.isConnected) emptyStateRef.current.focus();
        return;
      }
      if (origin === "inspector" && isDesktopSplit) {
        if (inspectorHeadingRef.current?.isConnected) {
          inspectorHeadingRef.current.focus();
          return;
        }
      }
      focusRow(nextId);
    });
  }

  function selectItem(
    issueId: string,
    options?: { openDrawer?: boolean; focusRow?: boolean; focusInspector?: boolean },
  ) {
    setRawActiveId(issueId);
    if (options?.openDrawer && !isDesktopSplit) {
      setIsDrawerOpen(true);
    }
    if (options?.focusRow) {
      scheduleFocus(() => focusRow(issueId));
    } else if (options?.focusInspector && isDesktopSplit) {
      scheduleFocus(() => {
        if (inspectorHeadingRef.current?.isConnected) {
          inspectorHeadingRef.current.focus();
        }
      });
    }
  }

  function stepQueue(direction: "prev" | "next", options?: { openDrawer?: boolean }) {
    const targetId = getAdjacentIssueId(activeIssueId, orderedItems, direction);
    if (targetId === null) return;
    setRawActiveId(targetId);
    if (options?.openDrawer && !isDesktopSplit) {
      setIsDrawerOpen(true);
      return;
    }
    if (!isDrawerOpen) {
      scheduleFocus(() => focusRow(targetId));
    }
  }

  useAppShortcuts([
    {
      keys: "j",
      isDisabled: orderedItems.length === 0,
      onPress: () => {
        stepQueue("next");
      },
    },
    {
      keys: "k",
      isDisabled: orderedItems.length === 0,
      onPress: () => {
        stepQueue("prev");
      },
    },
  ]);

  const decision = useReviewDecision();
  function runAccept(issueIds: string[], isBulk: boolean, source: "queue" | "inspector") {
    const affected = getSelectedInterruptedItems(orderedItems, new Set(issueIds));
    decision.request({
      title: isBulk
        ? `Accept ${issueIds.length} selected issues?`
        : `Accept ${affected[0]?.identifier ?? "issue"}?`,
      action: affected.length === 1 ? "Accept and cancel review" : "Accept and cancel reviews",
      affected: affected.map((item) => item.identifier + " · " + item.title),
      proceed: () => accept(issueIds, isBulk, source),
    });
  }

  async function accept(
    issueIds: string[],
    isBulk: boolean,
    source: "queue" | "inspector" = "queue",
  ) {
    if (issueIds.length === 0 || isBusy) return;
    setBannerError(null);
    const continuationId = getContinuationIssueId(orderedItems, issueIds, activeIssueId);
    if (isBulk) setIsBulkAccepting(true);
    setAcceptingIds(new Set(issueIds));
    try {
      await onAcceptIssues(issueIds);
      setRawSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of issueIds) next.delete(id);
        return next;
      });
      setRawActiveId(continuationId);
      if (continuationId === null) {
        setIsDrawerOpen(false);
      }
      focusAfterAdvance(continuationId, source === "inspector" ? "inspector" : "row");
    } catch (cause) {
      const problem = formatReviewQueueProblem(
        cause,
        issueIds.length === 1 ? "Could not accept issue" : "Could not accept selected issues",
        "No issues were changed. Refresh and try again.",
      );
      setBannerError({ ...problem, source });
    } finally {
      setIsBulkAccepting(false);
      setAcceptingIds(new Set());
    }
  }

  function openSendBack(item: ReviewQueueItem, origin: "row" | "inspector") {
    setBannerError(null);
    setSendBackSnapshot(item);
    sendBackOriginRef.current = origin;
    resumeDrawerAfterSendBackRef.current = !isDesktopSplit && isDrawerOpen;
    if (!isDesktopSplit && isDrawerOpen) {
      // Keep only one role="dialog" mounted at a time on mobile/tablet.
      setIsDrawerOpen(false);
    }
    setSendBackTargetId(item.id);
    setSendBackError(null);
    setSendBackFieldError(null);
  }

  function clearSendBackDraft(issueId: string) {
    setSendBackDrafts((prev) => {
      if (!(issueId in prev)) return prev;
      const next = { ...prev };
      delete next[issueId];
      return next;
    });
  }

  function handleSendBackOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      const closingId = sendBackTargetId;
      const shouldResumeDrawer = resumeDrawerAfterSendBackRef.current;
      resumeDrawerAfterSendBackRef.current = false;
      setSendBackSnapshot(null);
      setSendBackTargetId(null);
      setSendBackError(null);
      setSendBackFieldError(null);
      if (closingId !== null) clearSendBackDraft(closingId);
      if (shouldResumeDrawer && closingId !== null && !isDesktopSplit) {
        setRawActiveId(closingId);
        setIsDrawerOpen(true);
      } else if (closingId !== null) {
        scheduleFocus(() => {
          if (sendBackOriginRef.current === "inspector" && isDesktopSplit) {
            inspectorHeadingRef.current?.focus();
          } else {
            focusRow(closingId);
          }
        });
      }
    }
  }

  function handleSendBackCommentChange(nextValue: string) {
    if (sendBackTargetId === null) return;
    setSendBackDrafts((prev) => ({ ...prev, [sendBackTargetId]: nextValue }));
    if (sendBackFieldError !== null && nextValue.trim() !== "") {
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
    if (sendBackBody.length > MAX_SEND_BACK_BODY_LENGTH) {
      setSendBackFieldError(
        `Feedback is limited to ${MAX_SEND_BACK_BODY_LENGTH.toLocaleString("en-US")} characters.`,
      );
      return;
    }
    const targetId = sendBackTarget.id;
    const origin = sendBackOriginRef.current;
    const shouldResumeDrawer = resumeDrawerAfterSendBackRef.current;
    const continuationId = getContinuationIssueId(orderedItems, [targetId], activeIssueId);
    setSendBackFieldError(null);
    setSendBackError(null);
    setIsSendingBack(true);
    try {
      await onSendBackIssue(targetId, trimmed);
      setRawSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(targetId);
        return next;
      });
      clearSendBackDraft(targetId);
      resumeDrawerAfterSendBackRef.current = false;
      setSendBackSnapshot(null);
      setSendBackTargetId(null);
      setRawActiveId(continuationId);
      if (continuationId === null) {
        setIsDrawerOpen(false);
      } else if (shouldResumeDrawer && !isDesktopSplit) {
        setIsDrawerOpen(true);
      }
      focusAfterAdvance(continuationId, origin);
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
          <Link key="home" to="/" color="secondary" weight="medium">
            Workspaces
          </Link>,
          <Link
            key="workspace"
            to="/workspaces/$workspaceId"
            params={{ workspaceId }}
            color="secondary"
            weight="medium"
          >
            {workspaceName}
          </Link>,
        ];

  const showSplitLayout = isDesktopSplit && queue.totalCount > 0 && activeItem !== null;
  const pageWidth = showSplitLayout ? "wide" : "reading";
  const topBannerError =
    bannerError !== null && (!showSplitLayout || bannerError.source === "queue")
      ? bannerError
      : null;
  const inspectorBannerError =
    bannerError !== null && bannerError.source === "inspector" ? bannerError : null;

  return (
    <PageFrame width={pageWidth}>
      {decision.dialog}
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
              size="sm"
              label={formatBulkAcceptLabel(selectedArray.length)}
              isLoading={isBulkAccepting}
              isDisabled={selectedArray.length === 0 || isBusy}
              onClick={() => runAccept(selectedArray, true, "queue")}
              data-review-bulk-accept=""
            />
          }
        />

        {topBannerError !== null && (
          <FeedbackBanner
            status="error"
            role="alert"
            title={topBannerError.title}
            {...(topBannerError.description === undefined
              ? {}
              : { description: topBannerError.description })}
            isDismissable
            dismissLabel="Dismiss error"
            onDismiss={() => setBannerError(null)}
          />
        )}

        <ReviewQueueBulkInterruptionWarning items={selectedInterruptedItems} />

        {queue.totalCount === 0 ? (
          <Card variant="default" padding={6} data-review-empty="">
            <Stack ref={emptyStateRef} tabIndex={-1}>
              <EmptyState
                icon={<Icon icon={CheckCheck} size="lg" color="secondary" />}
                heading="All caught up"
                description="Issues moved to review across your accessible projects appear here."
              />
            </Stack>
          </Card>
        ) : (
          <Stack gap={3}>
            <Stack
              direction="horizontal"
              align="center"
              justify="between"
              gap={3}
              wrap="wrap"
              role="region"
              aria-label="Review navigation"
              data-review-toolbar=""
            >
              <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
                <Stack direction="horizontal" align="center" gap={1.5} data-review-nav-group="">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    label="Previous"
                    icon={<Icon icon={ChevronLeft} />}
                    isDisabled={!hasPrev}
                    onClick={() => stepQueue("prev", { openDrawer: isDrawerOpen })}
                    data-review-prev=""
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    label="Next"
                    endContent={<Icon icon={ChevronRight} size="xsm" aria-hidden="true" />}
                    isDisabled={!hasNext}
                    onClick={() => stepQueue("next", { openDrawer: isDrawerOpen })}
                    data-review-next=""
                  />
                </Stack>
                {activePosition !== null && (
                  <Text
                    as="span"
                    type="supporting"
                    size="xsm"
                    weight="medium"
                    color="secondary"
                    data-review-position=""
                  >
                    {`${formatReviewPosition(activePosition.index, activePosition.total)} · ${getReviewGroupLabel(activePosition.group)}`}
                  </Text>
                )}
              </Stack>

              <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
                {!isDesktopSplit && activeItem !== null && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    label={`Inspect ${activeItem.identifier}`}
                    icon={<Icon icon={PanelRightOpen} />}
                    onClick={() => setIsDrawerOpen(true)}
                    data-review-open-inspector=""
                  />
                )}
                <Stack
                  direction="horizontal"
                  align="center"
                  gap={2}
                  wrap="wrap"
                  data-review-kbd-hints=""
                >
                  <Stack direction="horizontal" align="center" gap={1}>
                    <Kbd keys="j" />
                    <Kbd keys="k" />
                    <Text as="span" type="supporting" size="xsm" color="secondary">
                      Move
                    </Text>
                  </Stack>
                  <Stack direction="horizontal" align="center" gap={1}>
                    <Kbd keys="enter" />
                    <Text as="span" type="supporting" size="xsm" color="secondary">
                      Inspect
                    </Text>
                  </Stack>
                </Stack>
              </Stack>
            </Stack>

            <Stack
              data-review-workbench=""
              data-layout={showSplitLayout ? "split" : "single"}
              gap={4}
            >
              <Stack gap={4} data-review-queue-list-column="">
                <ReviewQueueGroupCard
                  groupKey="waiting"
                  workspaceId={workspaceId}
                  heading={formatWaitingHeading(queue.waitingOnYouCount)}
                  items={queue.waitingOnYou}
                  selectedIds={selectedIds}
                  activeIssueId={activeIssueId}
                  acceptingIds={acceptingIds}
                  isBusy={isBusy}
                  isCompact={showSplitLayout}
                  showInspectButton={!showSplitLayout}
                  emptyHeading="Nothing waiting on you"
                  emptyDescription="Issues assigned to you that are ready for review appear here."
                  showAssignee={false}
                  registerRowRef={registerRowRef}
                  onSelectItem={(issueId) => selectItem(issueId, { openDrawer: !showSplitLayout })}
                  onInspectItem={(issueId) =>
                    selectItem(issueId, { openDrawer: true, focusInspector: true })
                  }
                  onToggleItem={(issueId) =>
                    setRawSelectedIds((prev) => toggleSelectedId(prev, issueId))
                  }
                  onToggleGroup={() =>
                    setRawSelectedIds((prev) => toggleGroupSelectedIds(prev, queue.waitingOnYou))
                  }
                  onAcceptItem={(issueId) => runAccept([issueId], false, "queue")}
                  onSendBackItem={(item) => openSendBack(item, "row")}
                />

                <ReviewQueueGroupCard
                  groupKey="others"
                  workspaceId={workspaceId}
                  heading={formatEveryoneElseHeading(queue.everyoneElseCount)}
                  items={queue.everyoneElse}
                  selectedIds={selectedIds}
                  activeIssueId={activeIssueId}
                  acceptingIds={acceptingIds}
                  isBusy={isBusy}
                  isCompact={showSplitLayout}
                  showInspectButton={!showSplitLayout}
                  emptyHeading="Nothing waiting on anyone else"
                  emptyDescription="Other teammates' review items appear here, oldest first."
                  showAssignee
                  registerRowRef={registerRowRef}
                  onSelectItem={(issueId) => selectItem(issueId, { openDrawer: !showSplitLayout })}
                  onInspectItem={(issueId) =>
                    selectItem(issueId, { openDrawer: true, focusInspector: true })
                  }
                  onToggleItem={(issueId) =>
                    setRawSelectedIds((prev) => toggleSelectedId(prev, issueId))
                  }
                  onToggleGroup={() =>
                    setRawSelectedIds((prev) => toggleGroupSelectedIds(prev, queue.everyoneElse))
                  }
                  onAcceptItem={(issueId) => runAccept([issueId], false, "queue")}
                  onSendBackItem={(item) => openSendBack(item, "row")}
                />
              </Stack>

              {activeItem !== null && (
                <ReviewQueueInspector
                  item={activeItem}
                  workspaceId={workspaceId}
                  position={activePosition}
                  hasPrev={hasPrev}
                  hasNext={hasNext}
                  onPrev={() => stepQueue("prev", { openDrawer: !showSplitLayout })}
                  onNext={() => stepQueue("next", { openDrawer: !showSplitLayout })}
                  isAccepting={acceptingIds.has(activeItem.id)}
                  isBusy={isBusy}
                  onAccept={() => runAccept([activeItem.id], false, "inspector")}
                  onSendBack={() => openSendBack(activeItem, "inspector")}
                  bannerError={inspectorBannerError}
                  onDismissError={() => setBannerError(null)}
                  headingRef={inspectorHeadingRef}
                  variant={showSplitLayout ? "panel" : "drawer"}
                  isDrawerOpen={isDrawerOpen && !showSplitLayout}
                  onDrawerOpenChange={setIsDrawerOpen}
                />
              )}
            </Stack>
          </Stack>
        )}

        <SendBackDialog
          item={sendBackTarget}
          comment={sendBackBody}
          onCommentChange={handleSendBackCommentChange}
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

/**
 * Bulk acceptance warning (#414): lists each selected issue whose open review
 * attempt would be cancelled, reusing the shared #409 warning and messages.
 */
export function ReviewQueueBulkInterruptionWarning({
  items,
}: {
  items: readonly ReviewQueueItem[];
}) {
  const interrupted = items.filter((item) => item.interruption?.attempt != null);
  if (interrupted.length === 0) return null;
  return (
    <Stack
      gap={2}
      data-review-bulk-interruption=""
      role="region"
      aria-label="Bulk review interruption warning"
    >
      <Text as="p" display="block" type="supporting" size="sm" weight="semibold" color="primary">
        Accepting selected issues will cancel their active reviews.
      </Text>
      {interrupted.map((item) => (
        <Stack key={item.id} gap={1} data-review-bulk-interruption-item={item.id}>
          <Text as="span" type="body" size="sm" weight="semibold" color="primary">
            {`${item.identifier} · ${item.title}`}
          </Text>
          <ReviewInterruptionWarning interruption={item.interruption} />
        </Stack>
      ))}
    </Stack>
  );
}

interface ReviewQueueGroupCardProps {
  groupKey: ReviewQueueGroupKey;
  workspaceId: string;
  heading: string;
  items: readonly ReviewQueueItem[];
  selectedIds: ReadonlySet<string>;
  activeIssueId: string | null;
  acceptingIds: ReadonlySet<string>;
  isBusy: boolean;
  isCompact: boolean;
  showInspectButton: boolean;
  emptyHeading: string;
  emptyDescription: string;
  showAssignee: boolean;
  registerRowRef: (issueId: string, node: HTMLElement | null) => void;
  onSelectItem: (issueId: string) => void;
  onInspectItem: (issueId: string) => void;
  onToggleItem: (issueId: string) => void;
  onToggleGroup: () => void;
  onAcceptItem: (issueId: string) => void;
  onSendBackItem: (item: ReviewQueueItem) => void;
}

function ReviewQueueGroupCard({
  groupKey,
  workspaceId,
  heading,
  items,
  selectedIds,
  activeIssueId,
  acceptingIds,
  isBusy,
  isCompact,
  showInspectButton,
  emptyHeading,
  emptyDescription,
  showAssignee,
  registerRowRef,
  onSelectItem,
  onInspectItem,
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
              label={`Select all in ${getReviewGroupLabel(groupKey)}`}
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
                workspaceId={workspaceId}
                isSelected={selectedIds.has(item.id)}
                isActive={activeIssueId === item.id}
                isAccepting={acceptingIds.has(item.id)}
                isBusy={isBusy}
                isCompact={isCompact}
                showInspectButton={showInspectButton}
                showAssignee={showAssignee}
                registerRowRef={registerRowRef}
                onSelect={() => onSelectItem(item.id)}
                onInspect={() => onInspectItem(item.id)}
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
  workspaceId: string;
  isSelected: boolean;
  isActive: boolean;
  isAccepting: boolean;
  isBusy: boolean;
  isCompact: boolean;
  showInspectButton: boolean;
  showAssignee: boolean;
  registerRowRef: (issueId: string, node: HTMLElement | null) => void;
  onSelect: () => void;
  onInspect: () => void;
  onToggle: () => void;
  onAccept: () => void;
  onSendBack: () => void;
}

function ReviewQueueRow({
  item,
  workspaceId,
  isSelected,
  isActive,
  isAccepting,
  isBusy,
  isCompact,
  showInspectButton,
  showAssignee,
  registerRowRef,
  onSelect,
  onInspect,
  onToggle,
  onAccept,
  onSendBack,
}: ReviewQueueRowProps) {
  const isNarrow = useMediaQuery("(max-width: 56rem)");
  const isStacked = isCompact || isNarrow;
  const isAgentActor = item.actor?.agentId != null;

  function handleRowKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || isImeEvent(event.nativeEvent)) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "Enter") return;
    if (!canInspectShortcutTarget(event.target)) return;
    event.preventDefault();
    onInspect();
  }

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
      {showInspectButton && !isStacked && (
        <StackItem size="static">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            label="Preview"
            aria-label={`Inspect ${item.identifier}`}
            onClick={onInspect}
            data-review-row-inspect=""
          />
        </StackItem>
      )}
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
      <Stack direction="horizontal" align="center" justify="between" gap={2} wrap="wrap">
        <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
          <Text as="span" type="code" size="xsm" color="secondary" textWrap="nowrap">
            {item.identifier}
          </Text>
          <PriorityBadge priority={item.priority} size="sm" />
          {item.needsInput && <StatusPill status="needs_input" size="sm" />}
        </Stack>
        {showInspectButton && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            label="Preview"
            aria-label={`Inspect ${item.identifier}`}
            onClick={onInspect}
            data-review-row-inspect=""
          />
        )}
      </Stack>
      <Link to="/issues/$issueId" params={{ issueId: item.id }} color="primary" weight="medium">
        {item.title}
      </Link>
      <LabelGroup labels={item.labels} />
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
      <LabelGroup labels={item.labels} />
      {item.needsInput && <StatusPill status="needs_input" size="sm" />}
    </Stack>
  );

  return (
    <Stack
      ref={(node: HTMLDivElement | null) => registerRowRef(item.id, node)}
      role="listitem"
      tabIndex={isActive ? 0 : -1}
      aria-current={isActive ? "true" : undefined}
      direction="horizontal"
      align={isStacked ? "start" : "center"}
      gap={3}
      paddingInline={4}
      paddingBlock={3}
      data-review-row=""
      data-review-issue-id={item.id}
      data-selected={isSelected ? "true" : "false"}
      data-active={isActive ? "true" : "false"}
      data-attention={item.needsInput ? "true" : "false"}
      onKeyDown={handleRowKeyDown}
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('a, button, input, label, [role="checkbox"]')
        ) {
          return;
        }
        onSelect();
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
            <ReviewQueueEvidenceSummary item={item} workspaceId={workspaceId} variant="row" />
            {actorMetadata}
            {rowActions}
          </Stack>
        </StackItem>
      ) : (
        <>
          <StackItem size="fill" data-review-row-body="">
            <Stack gap={2}>
              {mainInfo}
              <ReviewQueueEvidenceSummary item={item} workspaceId={workspaceId} variant="row" />
            </Stack>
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
  error: { title: string; description?: string } | null;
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
  const isOverLimit = comment.length > MAX_SEND_BACK_BODY_LENGTH;

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit();
  }

  return (
    <OverlayDialog
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!isSubmitting) onOpenChange(open);
      }}
      title={item === null ? "Send back for changes" : `Send ${item.identifier} back for changes`}
      {...(item === null ? {} : { subtitle: formatSendBackSubtitle(item) })}
      purpose="form"
      width="38rem"
      isDirty={comment.trim().length > 0}
      discardTitle="Discard feedback?"
      discardDescription="Your feedback comment has not been sent yet."
      keepEditingLabel="Keep editing"
      discardLabel="Discard"
      contentLabel="Send back issue form"
      footer={
        <OverlayDialogActions
          confirmLabel={item?.interruption?.attempt ? "Send back and cancel review" : "Send back"}
          cancelLabel="Cancel"
          confirmType="submit"
          confirmForm={formId}
          confirmVariant="primary"
          isConfirmLoading={isSubmitting}
          isConfirmDisabled={isSubmitting || isOverLimit}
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
          {item !== null && <ReviewInterruptionWarning interruption={item.interruption} />}
          {item && (
            <SendBackFindings
              issueId={item.id}
              body={comment}
              onChange={onCommentChange}
              isDisabled={isSubmitting}
            />
          )}
          <TextArea
            label="Feedback"
            htmlName="body"
            value={comment}
            onChange={onCommentChange}
            placeholder="e.g. Dark mode screenshot is clipped at bottom..."
            rows={8}
            isRequired
            htmlMaxLength={MAX_SEND_BACK_BODY_LENGTH}
            hasAutoFocus
            isDisabled={isSubmitting}
            {...(fieldError === null ? {} : { status: { type: "error", message: fieldError } })}
          />
          <Text type="supporting" size="xsm" color={isOverLimit ? "primary" : "secondary"}>
            {`${comment.length.toLocaleString("en-US")} / ${MAX_SEND_BACK_BODY_LENGTH.toLocaleString("en-US")} characters`}
          </Text>
        </Stack>
      </form>
    </OverlayDialog>
  );
}

export function ReviewQueueLoadingState() {
  const isDesktopSplit = useMediaQuery("(min-width: 68rem)");
  return (
    <PageFrame width={isDesktopSplit ? "wide" : "reading"}>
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
  const isDesktopSplit = useMediaQuery("(min-width: 68rem)");
  const problem = formatReviewQueueProblem(
    error,
    "Could not load the review queue",
    "Check your connection and try again.",
  );

  return (
    <PageFrame width={isDesktopSplit ? "wide" : "reading"}>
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
