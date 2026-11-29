import { isTerminalIssueStatus, type IssueStatus } from "@orrery/contract";
import { defineStateMachine } from "../../platform/state-machine.ts";

export type IssueWorkEvent = "claim" | "release" | "handoff_review" | "complete_done";

export type IssueWorkState = "todo" | "in_progress" | "review" | "done";

/**
 * The only status changes a work session may perform. Releasing, expiring or
 * pausing a claim always returns the issue to `todo`; completion either hands
 * off to `review` or closes directly to `done`. A work event on `backlog` or
 * `cancelled` is unknown, not a legal transition.
 */
export const issueWorkMachine = defineStateMachine<IssueWorkState>(
  "IssueWork",
  {
    todo: ["in_progress"],
    in_progress: ["todo", "review", "done"],
    review: [],
    done: [],
  },
  { initial: ["todo"] },
);

export function issueWorkTarget(from: IssueStatus, event: IssueWorkEvent): IssueStatus {
  const state = issueWorkMachine.assertState(from);
  switch (event) {
    case "claim":
      return issueWorkMachine.assertTransition(state, "in_progress");
    case "release":
      return issueWorkMachine.assertTransition(state, "todo");
    case "handoff_review":
      return issueWorkMachine.assertTransition(state, "review");
    case "complete_done":
      return issueWorkMachine.assertTransition(state, "done");
    default:
      return assertUnreachable(event);
  }
}

function assertUnreachable(value: never): never {
  throw new Error(`Unhandled issue work event: ${String(value)}`);
}

/**
 * `needs_input` is orthogonal to status, but an issue waiting on a Human may
 * only be moved back to `todo`: sending it anywhere else would hide the open
 * question or strand it outside ready work.
 */
export function canChangeIssueStatus(
  from: IssueStatus,
  to: IssueStatus,
  needsInput: boolean,
): boolean {
  if (from === to) return true;
  if (needsInput && to !== "todo") return false;
  return true;
}

export type ClosedAtAction = "set_now" | "keep" | "clear";

/** `closed_at` is non-null exactly while the issue is in a terminal status. */
export function closedAtAction(status: IssueStatus, wasTerminal: boolean): ClosedAtAction {
  if (!isTerminalIssueStatus(status)) return "clear";
  return wasTerminal ? "keep" : "set_now";
}

/** Trash is a separate lifecycle shared by projects, issues, and knowledge. */
export type TrashState = "live" | "trashed" | "purged";

export const trashMachine = defineStateMachine<TrashState>(
  "Trash",
  {
    live: ["trashed"],
    trashed: ["live", "purged"],
    purged: [],
  },
  {
    initial: ["live"],
    labels: { live: "Live", trashed: "In Trash", purged: "Purged" },
    title: "Trash lifecycle",
  },
);

export function effectiveTrashState(deleted: boolean, purged: boolean): TrashState {
  if (purged) return "purged";
  if (deleted) return "trashed";
  return "live";
}

export function canRestoreFromTrash(state: TrashState, expired: boolean): boolean {
  return state === "trashed" && !expired;
}
