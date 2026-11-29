import { defineStateMachine } from "../../platform/state-machine.ts";

export type DeliveryState = "pending" | "delivering" | "delivered" | "failed";

/**
 * Delivery lifecycle: `pending` waits for the next attempt, `delivering` holds
 * a two-minute lease, a retryable failure returns to `pending`, and an
 * exhausted or terminal failure ends in `failed`. A stale `delivering` lease is
 * reclaimed by the drain and retried.
 */
export const deliveryMachine = defineStateMachine<DeliveryState>(
  "WebhookDelivery",
  {
    pending: ["delivering", "failed"],
    delivering: ["pending", "delivered", "failed"],
    delivered: [],
    failed: [],
  },
  {
    initial: ["pending"],
    labels: {
      pending: "Pending",
      delivering: "Delivering",
      delivered: "Delivered",
      failed: "Failed",
    },
    title: "Webhook delivery",
  },
);

export type DeliveryOutcome = "delivered" | "retry" | "failed";

export function deliveryOutcome(input: { ok: boolean; exhausted: boolean }): DeliveryOutcome {
  if (input.ok) return "delivered";
  return input.exhausted ? "failed" : "retry";
}

export function nextDeliveryState(current: DeliveryState, outcome: DeliveryOutcome): DeliveryState {
  if (outcome === "delivered") return deliveryMachine.assertTransition(current, "delivered");
  if (outcome === "failed") return deliveryMachine.assertTransition(current, "failed");
  if (current === "pending") return current;
  return deliveryMachine.assertTransition(current, "pending");
}
