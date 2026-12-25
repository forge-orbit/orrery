import {
  MAX_PLAN_STEPS,
  MAX_PLAN_STEP_TITLE_LENGTH,
  PlanSteps,
  StreamChunk,
} from "@orrery/contract";
import { describe, expect, it } from "vitest";
import { acpStreamUpdate, normalizeAcpPlan } from "./acp-stream.ts";

describe("ACP plan normalization (#312)", () => {
  it("maps ACP plan entries to bounded done/now/next steps", () => {
    const params = {
      sessionId: "s1",
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: "Read the issue", priority: "high", status: "completed" },
          { content: "Implement the fix", priority: "high", status: "in_progress" },
          { content: "Run tests", priority: "medium", status: "pending" },
        ],
      },
    };
    expect(normalizeAcpPlan(params)).toEqual([
      { title: "Read the issue", status: "done" },
      { title: "Implement the fix", status: "now" },
      { title: "Run tests", status: "next" },
    ]);

    const update = acpStreamUpdate("session/update", params);
    expect(update).toEqual({
      eventType: "plan",
      summary: "ACP plan",
      data: {
        planSteps: [
          { title: "Read the issue", status: "done" },
          { title: "Implement the fix", status: "now" },
          { title: "Run tests", status: "next" },
        ],
      },
    });
    expect(() => StreamChunk.parse({ seq: 1, kind: "event", ...update })).not.toThrow();
  });

  it("bounds step count and title length and drops malformed entries", () => {
    const entries: Array<Record<string, unknown>> = Array.from(
      { length: MAX_PLAN_STEPS + 5 },
      (_, index) => ({
        content: ` step ${index} `,
        status: "pending",
      }),
    );
    entries.splice(1, 0, { content: "   ", status: "pending" });
    entries.splice(2, 0, { content: "missing status" });
    const steps = normalizeAcpPlan({ update: { sessionUpdate: "plan", entries } });
    expect(steps).toHaveLength(MAX_PLAN_STEPS);
    expect(PlanSteps.parse(steps)).toEqual(steps);

    const long = normalizeAcpPlan({
      update: {
        sessionUpdate: "plan",
        entries: [{ content: "x".repeat(MAX_PLAN_STEP_TITLE_LENGTH + 20), status: "pending" }],
      },
    });
    expect(long?.[0]?.title).toHaveLength(MAX_PLAN_STEP_TITLE_LENGTH);
  });

  it("leaves malformed plan payloads unparsed instead of inventing a snapshot", () => {
    expect(normalizeAcpPlan({ update: { sessionUpdate: "plan", entries: "not-an-array" } })).toBe(
      undefined,
    );
    const update = acpStreamUpdate("session/update", {
      update: { sessionUpdate: "plan", entries: "not-an-array" },
    });
    expect(update.eventType).toBe("plan");
    expect(update.data).toEqual({
      params: { update: { sessionUpdate: "plan", entries: "not-an-array" } },
    });
  });

  it("keeps non-plan ACP updates unchanged behind their raw params", () => {
    const params = {
      sessionId: "s1",
      update: { sessionUpdate: "session_info_update", title: "read" },
    };
    expect(acpStreamUpdate("session/update", params)).toEqual({
      eventType: "session_info_update",
      summary: "ACP session_info_update",
      data: { params },
    });
  });
});
