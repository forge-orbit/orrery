import type { StoredObjectStatus } from "@orrery/contract";
import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import { storedObjectMachine } from "./object-state-machine.ts";

const SPEC_STATE: Record<StoredObjectStatus, "Pending" | "Active" | "Deleted"> = {
  pending: "Pending",
  active: "Active",
  deleted: "Deleted",
};

function toSpecState(state: StoredObjectStatus): "Pending" | "Active" | "Deleted" {
  return SPEC_STATE[state];
}

describe("vitest-spock trace conformance (stored_object)", () => {
  it("verifies a claim-first upload, activation, delete, and reclaim trace", async () => {
    let current: StoredObjectStatus = "pending";
    const trace = createTrace({
      object_state: toSpecState(current),
      blob: "NoBlob",
      owner: "Unbound",
      sweep_claimed: false,
    });

    trace.step("write_blob", {
      object_state: toSpecState(current),
      blob: "Present",
      owner: "Unbound",
      sweep_claimed: false,
    });

    current = storedObjectMachine.assertTransition(current, "active");
    trace.step("activate", {
      object_state: toSpecState(current),
      blob: "Present",
      owner: "Bound",
      sweep_claimed: false,
    });

    current = storedObjectMachine.assertTransition(current, "deleted");
    trace.step("delete_active", {
      object_state: toSpecState(current),
      blob: "Present",
      owner: "Unbound",
      sweep_claimed: true,
    });

    trace.step("discard", {
      object_state: "Reclaimed",
      blob: "Gone",
      owner: "Unbound",
      sweep_claimed: false,
    });

    await expect(trace).toConformTo("spec/stored_object.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("verifies an abandoned pending upload reclaimed by the orphan sweep", async () => {
    let current: StoredObjectStatus = "pending";
    const trace = createTrace({
      object_state: toSpecState(current),
      blob: "NoBlob",
      owner: "Unbound",
      sweep_claimed: false,
    });

    current = storedObjectMachine.assertTransition(current, "deleted");
    trace.step("abandon", {
      object_state: toSpecState(current),
      blob: "NoBlob",
      owner: "Unbound",
      sweep_claimed: true,
    });

    trace.step("discard", {
      object_state: "Reclaimed",
      blob: "Gone",
      owner: "Unbound",
      sweep_claimed: false,
    });

    await expect(trace).toConformTo("spec/stored_object.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });
});
