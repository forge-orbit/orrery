import { describe, expect, it } from "vitest";
import {
  dispatchCredentialSplit,
  sessionWriteAllowed,
  type DispatchCredentialSplitInput,
} from "@orrery/contract";

/**
 * #408: the purpose-sensitive gate shared by the review slices (#409/#410/#411).
 * These are the exact authority answers the service relies on for a live
 * Review session; implementation sessions keep their historical rules.
 */
const worker: DispatchCredentialSplitInput = {
  dispatchScope: {},
  dispatchPurpose: "implementation",
  dispatchRole: "worker",
};
const reviewer: DispatchCredentialSplitInput = {
  dispatchScope: {},
  dispatchPurpose: "review",
  dispatchRole: "reviewer",
};
const supervisor: DispatchCredentialSplitInput = {
  dispatchScope: {},
  dispatchPurpose: "review",
  dispatchRole: "supervisor",
};
const generalKey: DispatchCredentialSplitInput = {};

describe("purpose-sensitive session gate (#408)", () => {
  it("keeps implementation sessions on their historical rules", () => {
    for (const credential of [worker, reviewer, supervisor, generalKey]) {
      for (const operation of ["renew", "release", "telemetry", "report"] as const) {
        expect(sessionWriteAllowed("implementation", credential, operation)).toBe(true);
      }
    }
  });

  it("splits a live Review between the attempt-bound supervisor and the reviewer", () => {
    expect(sessionWriteAllowed("review", supervisor, "renew")).toBe(true);
    expect(sessionWriteAllowed("review", supervisor, "release")).toBe(true);
    expect(sessionWriteAllowed("review", supervisor, "telemetry")).toBe(false);
    expect(sessionWriteAllowed("review", supervisor, "report")).toBe(false);

    expect(sessionWriteAllowed("review", reviewer, "telemetry")).toBe(true);
    expect(sessionWriteAllowed("review", reviewer, "report")).toBe(true);
    expect(sessionWriteAllowed("review", reviewer, "renew")).toBe(false);
    expect(sessionWriteAllowed("review", reviewer, "release")).toBe(false);
  });

  it("denies a general key and any unknown credential, with or without a session id", () => {
    for (const credential of [generalKey, worker]) {
      for (const operation of ["renew", "release", "telemetry", "report"] as const) {
        expect(sessionWriteAllowed("review", credential, operation)).toBe(false);
      }
    }
    // A scope-less credential is never a dispatch split (with or without ids).
    expect(dispatchCredentialSplit(generalKey)).toEqual({ kind: "denied" });
    // Older implementation tokens omit role and purpose: they stay workers.
    expect(dispatchCredentialSplit({ dispatchScope: {} })).toEqual({
      kind: "implementation-worker",
    });
    expect(dispatchCredentialSplit({ dispatchScope: {}, dispatchPurpose: "review" })).toEqual({
      kind: "denied",
    });
    expect(
      dispatchCredentialSplit({
        dispatchScope: {},
        dispatchPurpose: "implementation",
        dispatchRole: "reviewer",
      }),
    ).toEqual({ kind: "denied" });
  });
});
