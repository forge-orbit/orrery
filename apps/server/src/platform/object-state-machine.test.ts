import { describe, expect, it } from "vitest";
import { storedObjectMachine } from "./object-state-machine.ts";

describe("stored object machine", () => {
  it("reserves, activates, and soft-deletes a blob", () => {
    expect(storedObjectMachine.assertTransition("pending", "active")).toBe("active");
    expect(storedObjectMachine.assertTransition("pending", "deleted")).toBe("deleted");
    expect(storedObjectMachine.assertTransition("active", "deleted")).toBe("deleted");
    expect(storedObjectMachine.isTerminal("deleted")).toBe(true);
  });

  it("never revives a deleted blob", () => {
    expect(() => storedObjectMachine.assertTransition("deleted", "active")).toThrow(
      "Illegal StoredObject state transition: deleted -> active",
    );
  });
});
