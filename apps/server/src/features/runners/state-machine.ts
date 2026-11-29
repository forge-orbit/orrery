import type { DispatchState } from "@orrery/contract";
import { defineStateMachine } from "../../platform/state-machine.ts";

/**
 * One attempt to run an issue on a Runner. `uncertain` is the safety state for
 * a connection or heartbeat loss: only a live-lease reconnect may return it to
 * `active`, and only a Human may settle it. `ended` is absorbing.
 */
export const dispatchMachine = defineStateMachine<DispatchState>(
  "RunnerDispatch",
  {
    pending: ["active", "ended"],
    active: ["uncertain", "ended"],
    uncertain: ["active", "ended"],
    ended: [],
  },
  {
    initial: ["pending"],
    labels: {
      pending: "Pending",
      active: "Running",
      uncertain: "Uncertain (needs a Human)",
      ended: "Ended",
    },
    title: "Runner dispatch",
  },
);

export type DispatchEvent = "accepted" | "disconnected" | "reconnected" | "ended";

export function dispatchTarget(from: DispatchState, event: DispatchEvent): DispatchState {
  switch (event) {
    case "accepted":
      return dispatchMachine.assertTransition(from, "active");
    case "disconnected":
      return dispatchMachine.assertTransition(from, "uncertain");
    case "reconnected":
      return dispatchMachine.assertTransition(from, "active");
    case "ended":
      return dispatchMachine.assertTransition(from, "ended");
    default:
      return assertUnreachable(event);
  }
}

function assertUnreachable(value: never): never {
  throw new Error(`Unhandled dispatch event: ${String(value)}`);
}

/** A pending attempt can only be accepted once; active cannot be re-accepted. */
export function canAcceptDispatch(state: DispatchState): boolean {
  return state === "pending";
}

/**
 * Device-code enrollment: `pending` (user code shown), `approved` (a Human
 * approved it), then `used` exactly once by the verifier exchange. Expiry is
 * checked in database time and can end either live state.
 */
export type DeviceCodeState = "pending" | "approved" | "used" | "expired";

export const deviceCodeMachine = defineStateMachine<DeviceCodeState>(
  "RunnerDeviceCode",
  {
    pending: ["approved", "expired"],
    approved: ["used", "expired"],
    used: [],
    expired: [],
  },
  {
    initial: ["pending"],
    labels: { pending: "Pending", approved: "Approved", used: "Used", expired: "Expired" },
    title: "Runner device code",
  },
);

export function effectiveDeviceCodeState(input: {
  approved: boolean;
  used: boolean;
  expired: boolean;
}): DeviceCodeState {
  if (input.used) return "used";
  if (input.expired) return "expired";
  if (input.approved) return "approved";
  return "pending";
}

export function canPreviewDeviceCode(state: DeviceCodeState): boolean {
  return state === "pending";
}

export function canApproveDeviceCode(state: DeviceCodeState): boolean {
  return state === "pending";
}
