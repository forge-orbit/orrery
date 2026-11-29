import { describe, expect, it } from "vitest";
import {
  canChangeIssueStatus,
  canRestoreFromTrash,
  closedAtAction,
  effectiveTrashState,
  issueWorkMachine,
  issueWorkTarget,
} from "./state-machine.ts";

describe("issue status helpers", () => {
  it("keeps needs_input issues in or on the way back to todo", () => {
    expect(canChangeIssueStatus("in_progress", "todo", true)).toBe(true);
    expect(canChangeIssueStatus("in_progress", "in_progress", true)).toBe(true);
    expect(canChangeIssueStatus("in_progress", "review", true)).toBe(false);
    expect(canChangeIssueStatus("in_progress", "done", true)).toBe(false);
    expect(canChangeIssueStatus("in_progress", "review", false)).toBe(true);
  });

  it("sets closed_at exactly in terminal states and keeps an existing value", () => {
    expect(closedAtAction("todo", false)).toBe("clear");
    expect(closedAtAction("review", false)).toBe("clear");
    expect(closedAtAction("done", false)).toBe("set_now");
    expect(closedAtAction("cancelled", false)).toBe("set_now");
    expect(closedAtAction("done", true)).toBe("keep");
    expect(closedAtAction("cancelled", true)).toBe("keep");
  });
});

describe("issue work machine", () => {
  it("claims only todo, releases only in_progress, and completes only in_progress", () => {
    expect(issueWorkTarget("todo", "claim")).toBe("in_progress");
    expect(issueWorkTarget("in_progress", "release")).toBe("todo");
    expect(issueWorkTarget("in_progress", "handoff_review")).toBe("review");
    expect(issueWorkTarget("in_progress", "complete_done")).toBe("done");

    expect(() => issueWorkTarget("backlog", "claim")).toThrow("Unknown IssueWork state: backlog");
    expect(() => issueWorkTarget("in_progress", "claim")).toThrow(
      "Illegal IssueWork state transition: in_progress -> in_progress",
    );
    expect(() => issueWorkTarget("review", "complete_done")).toThrow(
      "Illegal IssueWork state transition: review -> done",
    );
    expect(() => issueWorkMachine.assertTransition("todo", "done")).toThrow(
      "Illegal IssueWork state transition: todo -> done",
    );
  });
});

describe("trash machine", () => {
  it("derives live, trashed and purged from the tombstone columns", () => {
    expect(effectiveTrashState(false, false)).toBe("live");
    expect(effectiveTrashState(true, false)).toBe("trashed");
    expect(effectiveTrashState(true, true)).toBe("purged");
    expect(effectiveTrashState(false, true)).toBe("purged");
  });

  it("restores only an unexpired trash entry", () => {
    expect(canRestoreFromTrash("trashed", false)).toBe(true);
    expect(canRestoreFromTrash("trashed", true)).toBe(false);
    expect(canRestoreFromTrash("live", false)).toBe(false);
    expect(canRestoreFromTrash("purged", false)).toBe(false);
  });
});
