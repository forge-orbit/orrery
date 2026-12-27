import {
  reviewRecommendationLabel,
  type ReviewAttempt,
  type ReviewQueueItem,
} from "@orrery/contract";
import type { IssueComment, IssueLinkKind, ReviewQueueResponse } from "@orrery/contract";
import { ApiProblemError } from "../../lib/api.ts";
import { REVIEW_TERMINATION_LABELS, reviewAttemptStateLabel } from "../review-reports/index.ts";

export type ReviewQueueGroupKey = "waiting" | "others";

export interface ReviewQueuePosition {
  index: number;
  total: number;
  group: ReviewQueueGroupKey;
}

const REVIEW_LINK_KIND_LABELS: Record<IssueLinkKind, string> = {
  pr: "PR",
  commit: "Commit",
  doc: "Doc",
  link: "Link",
};

export const REVIEW_PREVIEW_MAX_COMMENTS = 5;

export function getOrderedReviewItems(
  queue: Pick<ReviewQueueResponse, "waitingOnYou" | "everyoneElse">,
): ReviewQueueItem[] {
  return [...queue.waitingOnYou, ...queue.everyoneElse];
}

export function getReviewGroupLabel(group: ReviewQueueGroupKey): string {
  return group === "waiting" ? "Waiting on you" : "Everyone else";
}

export function resolveActiveIssueId(
  rawActiveId: string | null,
  orderedItems: readonly ReviewQueueItem[],
): string | null {
  if (orderedItems.length === 0) return null;
  if (rawActiveId !== null && orderedItems.some((item) => item.id === rawActiveId)) {
    return rawActiveId;
  }
  return orderedItems[0]?.id ?? null;
}

export function getIssuePosition(
  activeId: string | null,
  queue: Pick<ReviewQueueResponse, "waitingOnYou" | "everyoneElse">,
): ReviewQueuePosition | null {
  if (activeId === null) return null;
  const total = queue.waitingOnYou.length + queue.everyoneElse.length;
  if (total === 0) return null;
  const waitingIndex = queue.waitingOnYou.findIndex((item) => item.id === activeId);
  if (waitingIndex !== -1) {
    return { index: waitingIndex, total, group: "waiting" };
  }
  const otherIndex = queue.everyoneElse.findIndex((item) => item.id === activeId);
  if (otherIndex !== -1) {
    return { index: queue.waitingOnYou.length + otherIndex, total, group: "others" };
  }
  return null;
}

export function getAdjacentIssueId(
  activeId: string | null,
  orderedItems: readonly ReviewQueueItem[],
  direction: "prev" | "next",
): string | null {
  if (orderedItems.length === 0) return null;
  if (activeId === null) {
    return direction === "prev"
      ? (orderedItems[orderedItems.length - 1]?.id ?? null)
      : (orderedItems[0]?.id ?? null);
  }
  const currentIndex = orderedItems.findIndex((item) => item.id === activeId);
  if (currentIndex === -1) {
    return orderedItems[0]?.id ?? null;
  }
  if (direction === "prev") {
    return currentIndex > 0 ? (orderedItems[currentIndex - 1]?.id ?? null) : null;
  }
  return currentIndex < orderedItems.length - 1
    ? (orderedItems[currentIndex + 1]?.id ?? null)
    : null;
}

/**
 * Picks the next item to inspect after removing one or more issues from the queue.
 * Prefers the item immediately following the current item (or first removed item),
 * falling back to the nearest earlier surviving item when removing from the end.
 */
export function getContinuationIssueId(
  orderedItems: readonly ReviewQueueItem[],
  removedIds: readonly string[],
  currentActiveId: string | null,
): string | null {
  if (orderedItems.length === 0) return null;
  const removed = new Set(removedIds);
  const remaining = orderedItems.filter((item) => !removed.has(item.id));
  if (remaining.length === 0) return null;

  // Keep the currently inspected item when a bulk/row action removes other items only.
  if (currentActiveId !== null && !removed.has(currentActiveId)) {
    if (remaining.some((item) => item.id === currentActiveId)) {
      return currentActiveId;
    }
  }

  const anchorIndex =
    currentActiveId !== null
      ? orderedItems.findIndex((item) => item.id === currentActiveId)
      : orderedItems.findIndex((item) => removed.has(item.id));

  if (anchorIndex === -1) {
    return remaining[0]?.id ?? null;
  }

  for (let i = anchorIndex + 1; i < orderedItems.length; i += 1) {
    const candidate = orderedItems[i];
    if (candidate !== undefined && !removed.has(candidate.id)) {
      return candidate.id;
    }
  }

  for (let i = anchorIndex - 1; i >= 0; i -= 1) {
    const candidate = orderedItems[i];
    if (candidate !== undefined && !removed.has(candidate.id)) {
      return candidate.id;
    }
  }

  return remaining[0]?.id ?? null;
}

export function formatReviewPosition(index: number, total: number): string {
  return `${index + 1} of ${total}`;
}

export function formatReviewInspectorAcceptLabel(hasNext: boolean): string {
  return hasNext ? "Accept & next" : "Accept";
}

export function formatReviewFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = Math.round(bytes / 1024);
  if (kb < 1024) return `${kb} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Compact latest-attempt wording shared by queue rows and the inspector. */
export function formatLatestAttemptSummary(attempt: ReviewAttempt): string {
  const state = reviewAttemptStateLabel(attempt.state);
  if (attempt.recommendation !== null) {
    return `${state} · ${reviewRecommendationLabel(attempt.recommendation)}`;
  }
  if (attempt.terminationReason !== null) {
    return `${state} · ${REVIEW_TERMINATION_LABELS[attempt.terminationReason]}`;
  }
  return state;
}

/** Selected queue items whose open attempt would be cancelled by a bulk action. */
export function getSelectedInterruptedItems(
  orderedItems: readonly ReviewQueueItem[],
  selectedIds: ReadonlySet<string>,
): ReviewQueueItem[] {
  return orderedItems.filter(
    (item) => selectedIds.has(item.id) && item.interruption?.attempt != null,
  );
}

export function getReviewLinkKindLabel(kind: IssueLinkKind): string {
  return REVIEW_LINK_KIND_LABELS[kind];
}

export function getRecentReviewComments(
  comments: readonly IssueComment[],
  limit: number = REVIEW_PREVIEW_MAX_COMMENTS,
): { visible: IssueComment[]; hiddenCount: number } {
  const safeLimit = Math.max(0, limit);
  if (comments.length <= safeLimit) {
    return { visible: [...comments], hiddenCount: 0 };
  }
  return {
    visible: comments.slice(comments.length - safeLimit),
    hiddenCount: comments.length - safeLimit,
  };
}

export interface InspectTargetLike {
  tagName?: unknown;
  closest?: (selector: string) => unknown;
}

/**
 * True when pressing Enter on `target` should open/toggle the review inspector rather
 * than activating a native interactive control inside the row.
 */
export function canInspectShortcutTarget(target: EventTarget | InspectTargetLike | null): boolean {
  if (target === null || typeof target !== "object") return true;
  const tagName: unknown = Reflect.get(target, "tagName");
  const tag = typeof tagName === "string" ? tagName.toUpperCase() : "";
  if (
    tag === "A" ||
    tag === "BUTTON" ||
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    tag === "LABEL"
  ) {
    return false;
  }
  const closest: unknown = Reflect.get(target, "closest");
  if (typeof closest === "function") {
    const match: unknown = Reflect.apply(closest, target, [
      'a, button, input, textarea, select, label, [role="checkbox"], [role="button"], [role="link"], [role="combobox"], [role="textbox"]',
    ]);
    if (match !== null && match !== undefined) return false;
  }
  return true;
}

export function formatReviewQueueSubtitle(
  queue: Pick<ReviewQueueResponse, "waitingOnYouCount" | "totalCount">,
): string {
  if (queue.totalCount === 0) return "No issues are waiting for review.";
  if (queue.waitingOnYouCount === 0) {
    return `${queue.totalCount} waiting. None are currently assigned to you.`;
  }
  if (queue.waitingOnYouCount === 1) {
    return `${queue.totalCount} waiting. Start with the 1 that is assigned to you.`;
  }
  return `${queue.totalCount} waiting. Start with the ${queue.waitingOnYouCount} that are assigned to you.`;
}

export function formatWaitingHeading(count: number): string {
  return `Waiting on you · ${count}`;
}

export function formatEveryoneElseHeading(count: number): string {
  return `Everyone else · ${count} · oldest first`;
}

export function formatBulkAcceptLabel(selectedCount: number): string {
  return selectedCount > 0 ? `Accept selected (${selectedCount})` : "Accept selected";
}

export function formatSendBackSubtitle(item: Pick<ReviewQueueItem, "actor" | "assignee">): string {
  const recipient = item.actor?.displayName ?? item.assignee?.displayName ?? "the assignee";
  return `Tell ${recipient} what needs fixing before it moves back to Todo.`;
}

export function getSelectableItemIds(items: readonly ReviewQueueItem[]): string[] {
  return items.filter((item) => !item.needsInput).map((item) => item.id);
}

export function getGroupSelectionValue(
  items: readonly ReviewQueueItem[],
  selectedIds: ReadonlySet<string>,
): boolean | "indeterminate" {
  const selectableIds = getSelectableItemIds(items);
  if (selectableIds.length === 0) return false;
  let selectedInGroup = 0;
  for (const id of selectableIds) {
    if (selectedIds.has(id)) selectedInGroup++;
  }
  if (selectedInGroup === 0) return false;
  if (selectedInGroup === selectableIds.length) return true;
  return "indeterminate";
}

export function toggleSelectedId(current: ReadonlySet<string>, issueId: string): Set<string> {
  const next = new Set(current);
  if (next.has(issueId)) next.delete(issueId);
  else next.add(issueId);
  return next;
}

export function toggleGroupSelectedIds(
  current: ReadonlySet<string>,
  items: readonly ReviewQueueItem[],
): Set<string> {
  const selectableIds = getSelectableItemIds(items);
  const next = new Set(current);
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => next.has(id));
  for (const id of selectableIds) {
    if (allSelected) next.delete(id);
    else next.add(id);
  }
  return next;
}

export function pruneSelectedIds(
  current: ReadonlySet<string>,
  queue: Pick<ReviewQueueResponse, "waitingOnYou" | "everyoneElse">,
): Set<string> {
  const validIds = new Set<string>();
  for (const item of queue.waitingOnYou) {
    if (!item.needsInput) validIds.add(item.id);
  }
  for (const item of queue.everyoneElse) {
    if (!item.needsInput) validIds.add(item.id);
  }
  const next = new Set<string>();
  for (const id of current) {
    if (validIds.has(id)) next.add(id);
  }
  return next;
}

export function formatReviewQueueProblem(
  error: unknown,
  fallbackTitle: string,
  fallbackDescription?: string,
): { title: string; description?: string } {
  if (error instanceof ApiProblemError) {
    const detail = error.problem.errors?.[0]?.detail ?? error.problem.detail;
    return {
      title: error.problem.title,
      ...(detail === undefined || detail === error.problem.title ? {} : { description: detail }),
    };
  }
  return {
    title: fallbackTitle,
    ...(fallbackDescription === undefined ? {} : { description: fallbackDescription }),
  };
}
