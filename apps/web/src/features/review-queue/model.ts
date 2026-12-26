import type { ReviewQueueItem, ReviewQueueResponse } from "@orrery/contract";
import { ApiProblemError } from "../../lib/api.ts";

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
