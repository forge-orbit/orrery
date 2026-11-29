import { describe, expect, it } from "vitest";
import {
  canAcceptDispatch,
  canApproveDeviceCode,
  canPreviewDeviceCode,
  deviceCodeMachine,
  dispatchMachine,
  dispatchTarget,
  effectiveDeviceCodeState,
} from "./state-machine.ts";

describe("runner dispatch machine", () => {
  it("moves pending -> active -> uncertain -> active -> ended", () => {
    expect(dispatchTarget("pending", "accepted")).toBe("active");
    expect(dispatchTarget("active", "disconnected")).toBe("uncertain");
    expect(dispatchTarget("uncertain", "reconnected")).toBe("active");
    expect(dispatchTarget("active", "ended")).toBe("ended");
    expect(dispatchTarget("pending", "ended")).toBe("ended");
    expect(dispatchTarget("uncertain", "ended")).toBe("ended");
    expect(dispatchMachine.isTerminal("ended")).toBe(true);
  });

  it("never accepts an already active attempt or revives an ended one", () => {
    expect(canAcceptDispatch("pending")).toBe(true);
    expect(canAcceptDispatch("active")).toBe(false);
    expect(canAcceptDispatch("uncertain")).toBe(false);
    expect(canAcceptDispatch("ended")).toBe(false);
    expect(() => dispatchTarget("active", "accepted")).toThrow(
      "Illegal RunnerDispatch state transition: active -> active",
    );
    expect(() => dispatchTarget("ended", "reconnected")).toThrow(
      "Illegal RunnerDispatch state transition: ended -> active",
    );
  });
});

describe("runner device code machine", () => {
  it("derives pending, approved, used and expired", () => {
    expect(effectiveDeviceCodeState({ approved: false, used: false, expired: false })).toBe(
      "pending",
    );
    expect(effectiveDeviceCodeState({ approved: true, used: false, expired: false })).toBe(
      "approved",
    );
    expect(effectiveDeviceCodeState({ approved: true, used: true, expired: false })).toBe("used");
    expect(effectiveDeviceCodeState({ approved: false, used: false, expired: true })).toBe(
      "expired",
    );
    expect(deviceCodeMachine.terminalStates).toEqual(["used", "expired"]);
  });

  it("previews and approves only pending codes", () => {
    expect(canPreviewDeviceCode("pending")).toBe(true);
    expect(canPreviewDeviceCode("approved")).toBe(false);
    expect(canApproveDeviceCode("pending")).toBe(true);
    expect(canApproveDeviceCode("approved")).toBe(false);
  });
});
