import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";

type TraceState = Record<string, unknown>;

const initial = (): TraceState => ({
  preflight: "NoPreflight",
  confirmation: "NoConfirmation",
  runner_support: "Capable",
  gate_open: true,
  eligible: true,
  pair_matches: true,
  issue_place: "InReview",
  visit_age: "SameVisit",
  requirements_age: "SameRevision",
  command_queued: false,
});

describe("review preflight trace (#407)", () => {
  it("conforms to the safe trace for a resolved preview and bound confirmation", async () => {
    const trace = createTrace(initial());
    const pending: TraceState = { ...initial(), preflight: "Pending", command_queued: true };
    trace.step("request_preview", pending);
    const resolved: TraceState = { ...pending, preflight: "Resolved", command_queued: false };
    trace.step("settle_resolved", resolved);
    const confirmed: TraceState = { ...resolved, confirmation: "Confirmed" };
    trace.step("confirm", confirmed);

    await expect(trace).toConformTo("spec/review_preflight.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("conforms to the safe trace for a failed resolution and stale invalidation", async () => {
    const failedTrace = createTrace(initial());
    const pending: TraceState = { ...initial(), preflight: "Pending", command_queued: true };
    failedTrace.step("request_preview", pending);
    const failed: TraceState = { ...pending, preflight: "Failed", command_queued: false };
    failedTrace.step("settle_failed", failed);
    await expect(failedTrace).toConformTo("spec/review_preflight.spock", {
      model: "safe",
      requireAllFields: true,
    });

    const stale = createTrace(initial());
    stale.step("request_preview", pending);
    const resolved: TraceState = { ...pending, preflight: "Resolved", command_queued: false };
    stale.step("settle_resolved", resolved);
    const confirmed: TraceState = { ...resolved, confirmation: "Confirmed" };
    stale.step("confirm", confirmed);
    stale.step("change_requirements", {
      ...confirmed,
      requirements_age: "RevisionChanged",
      confirmation: "NoConfirmation",
    });
    await expect(stale).toConformTo("spec/review_preflight.spock", {
      model: "safe",
      requireAllFields: true,
    });

    const changed = createTrace(initial());
    changed.step("change_visit", { ...initial(), visit_age: "VisitChanged" });
    await expect(changed).toConformTo("spec/review_preflight.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("conforms to the safe trace for a fresh preview and confirmation in the same visit after an edit", async () => {
    const trace = createTrace(initial());
    const pending: TraceState = { ...initial(), preflight: "Pending", command_queued: true };
    trace.step("request_preview", pending);
    const resolved: TraceState = { ...pending, preflight: "Resolved", command_queued: false };
    trace.step("settle_resolved", resolved);
    const confirmed: TraceState = { ...resolved, confirmation: "Confirmed" };
    trace.step("confirm", confirmed);
    const stale: TraceState = {
      ...confirmed,
      requirements_age: "RevisionChanged",
      confirmation: "NoConfirmation",
    };
    trace.step("change_requirements", stale);
    const renewedPending: TraceState = {
      ...stale,
      preflight: "Pending",
      confirmation: "NoConfirmation",
      requirements_age: "SameRevision",
      visit_age: "SameVisit",
      command_queued: true,
    };
    trace.step("request_preview", renewedPending);
    const renewedResolved: TraceState = {
      ...renewedPending,
      preflight: "Resolved",
      command_queued: false,
    };
    trace.step("settle_resolved", renewedResolved);
    trace.step("confirm", { ...renewedResolved, confirmation: "Confirmed" });

    await expect(trace).toConformTo("spec/review_preflight.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });
});
