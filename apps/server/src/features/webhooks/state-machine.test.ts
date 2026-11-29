import { describe, expect, it } from "vitest";
import { deliveryMachine, deliveryOutcome, nextDeliveryState } from "./state-machine.ts";

describe("webhook delivery machine", () => {
  it("classifies an attempt as delivered, retryable, or exhausted", () => {
    expect(deliveryOutcome({ ok: true, exhausted: false })).toBe("delivered");
    expect(deliveryOutcome({ ok: false, exhausted: false })).toBe("retry");
    expect(deliveryOutcome({ ok: false, exhausted: true })).toBe("failed");
  });

  it("returns a retryable failure to pending and a terminal one to failed", () => {
    expect(nextDeliveryState("delivering", "retry")).toBe("pending");
    expect(nextDeliveryState("delivering", "delivered")).toBe("delivered");
    expect(nextDeliveryState("delivering", "failed")).toBe("failed");
    expect(nextDeliveryState("pending", "retry")).toBe("pending");
    expect(deliveryMachine.isTerminal("delivered")).toBe(true);
    expect(deliveryMachine.isTerminal("failed")).toBe(true);
  });

  it("rejects reviving a delivered or failed delivery", () => {
    expect(() => nextDeliveryState("delivered", "retry")).toThrow(
      "Illegal WebhookDelivery state transition: delivered -> pending",
    );
    expect(() => nextDeliveryState("failed", "delivered")).toThrow(
      "Illegal WebhookDelivery state transition: failed -> delivered",
    );
  });
});
