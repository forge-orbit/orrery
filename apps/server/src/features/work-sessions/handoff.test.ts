import type { ReviewHandoffCapture } from "@orrery/contract";
import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import { normalizeReviewHandoff } from "./handoff.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

type TraceState = {
  handoff:
    | "None"
    | "Captured"
    | "AwaitingCommit"
    | "ManualSessionEnded"
    | "ManualCaptureFailed"
    | "ManualNoCommit";
  worktree_dirty: boolean;
  has_commit: boolean;
  base_ancestor: boolean;
  cleanup_pruned: boolean;
  last_action_early_exit: boolean;
  last_action_capture_failed: boolean;
};

const initial = (): TraceState => ({
  handoff: "None",
  worktree_dirty: false,
  has_commit: false,
  base_ancestor: true,
  cleanup_pruned: false,
  last_action_early_exit: false,
  last_action_capture_failed: false,
});

const handoffName = (capture: ReviewHandoffCapture | undefined): TraceState["handoff"] => {
  const normalized = normalizeReviewHandoff(capture);
  if (normalized.state === "captured") return "Captured";
  if (normalized.state === "awaiting_commit") return "AwaitingCommit";
  if (normalized.reason === "capture_failed") return "ManualCaptureFailed";
  if (normalized.reason === "no_commit") return "ManualNoCommit";
  return "ManualSessionEnded";
};

describe("review handoff normalization (#405)", () => {
  it("normalizes the reported capture and keeps the base/head comparison", () => {
    expect(
      normalizeReviewHandoff({
        state: "captured",
        baseCommit: BASE,
        headCommit: HEAD,
        branchName: "orrery/abc-1",
      }),
    ).toEqual({
      state: "captured",
      reason: null,
      baseCommit: BASE,
      headCommit: HEAD,
      branchName: "orrery/abc-1",
    });
    expect(
      normalizeReviewHandoff({
        state: "awaiting_commit",
        baseCommit: BASE,
        branchName: "orrery/abc-1",
      }),
    ).toEqual({
      state: "awaiting_commit",
      reason: null,
      baseCommit: BASE,
      headCommit: null,
      branchName: "orrery/abc-1",
    });
  });

  it("never invents a commit for early stops, equal revisions or capture failures", () => {
    expect(normalizeReviewHandoff(undefined)).toMatchObject({
      state: "manual",
      reason: "session_ended",
      baseCommit: null,
      headCommit: null,
    });
    expect(
      normalizeReviewHandoff({
        state: "captured",
        baseCommit: BASE,
        headCommit: BASE,
        branchName: null,
      }),
    ).toMatchObject({ state: "manual", reason: "no_commit", baseCommit: null, headCommit: null });
    expect(normalizeReviewHandoff({ state: "manual", reason: "capture_failed" })).toMatchObject({
      state: "manual",
      reason: "capture_failed",
      baseCommit: null,
      headCommit: null,
    });
  });

  it("conforms to the safe review handoff trace for a clean commit", async () => {
    const trace = createTrace(initial());
    trace.step("write_uncommitted", { ...initial(), worktree_dirty: true });
    trace.step("commit_work", { ...initial(), has_commit: true });
    const capture: ReviewHandoffCapture = {
      state: "captured",
      baseCommit: BASE,
      headCommit: HEAD,
      branchName: "orrery/abc-1",
    };
    const captured: TraceState = {
      ...initial(),
      handoff: handoffName(capture),
      has_commit: true,
      cleanup_pruned: true,
    };
    trace.step("capture_clean", captured);
    trace.step("reviewer_inspect", captured);

    await expect(trace).toConformTo("spec/review_handoff.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("conforms to the safe trace for a dirty handoff awaiting commit", async () => {
    const trace = createTrace(initial());
    trace.step("write_uncommitted", { ...initial(), worktree_dirty: true });
    const capture: ReviewHandoffCapture = {
      state: "awaiting_commit",
      baseCommit: BASE,
      branchName: "orrery/abc-1",
    };
    const dirty: TraceState = {
      ...initial(),
      handoff: handoffName(capture),
      worktree_dirty: true,
    };
    trace.step("capture_dirty", dirty);
    trace.step("reviewer_inspect", dirty);

    await expect(trace).toConformTo("spec/review_handoff.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("conforms to the safe trace for unchanged, early and failed captures", async () => {
    const unchanged = createTrace(initial());
    unchanged.step("capture_unchanged", {
      ...initial(),
      handoff: handoffName({
        state: "captured",
        baseCommit: BASE,
        headCommit: BASE,
        branchName: null,
      }),
      cleanup_pruned: true,
    });
    await expect(unchanged).toConformTo("spec/review_handoff.spock", {
      model: "safe",
      requireAllFields: true,
    });

    const early = createTrace(initial());
    early.step("write_uncommitted", { ...initial(), worktree_dirty: true });
    early.step("commit_work", { ...initial(), has_commit: true });
    const earlyState: TraceState = {
      ...initial(),
      handoff: handoffName(undefined),
      has_commit: true,
      last_action_early_exit: true,
    };
    early.step("early_exit", earlyState);
    early.step("reviewer_inspect", earlyState);
    await expect(early).toConformTo("spec/review_handoff.spock", {
      model: "safe",
      requireAllFields: true,
    });

    const failed = createTrace(initial());
    failed.step("write_uncommitted", { ...initial(), worktree_dirty: true });
    failed.step("commit_work", { ...initial(), has_commit: true });
    failed.step("diverge", { ...initial(), has_commit: true, base_ancestor: false });
    const failedState: TraceState = {
      ...initial(),
      handoff: handoffName({ state: "manual", reason: "capture_failed" }),
      has_commit: true,
      base_ancestor: false,
      last_action_capture_failed: true,
    };
    failed.step("capture_failed", failedState);
    failed.step("reviewer_inspect", failedState);
    await expect(failed).toConformTo("spec/review_handoff.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });
});
