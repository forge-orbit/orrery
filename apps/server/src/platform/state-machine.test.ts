import { describe, expect, it } from "vitest";
import { defineStateMachine } from "./state-machine.ts";

describe("defineStateMachine", () => {
  const machine = defineStateMachine<"idle" | "running" | "done">("Job", {
    idle: ["running"],
    running: ["running", "done"],
    done: [],
  });

  it("reports states and terminal states accurately", () => {
    expect(machine.states).toEqual(["idle", "running", "done"]);
    expect(machine.terminalStates).toEqual(["done"]);
    expect(machine.isTerminal("idle")).toBe(false);
    expect(machine.isTerminal("running")).toBe(false);
    expect(machine.isTerminal("done")).toBe(true);
  });

  it("permits declared transitions and rejects illegal ones", () => {
    expect(machine.canTransition("idle", "running")).toBe(true);
    expect(machine.canTransition("running", "done")).toBe(true);
    expect(machine.canTransition("idle", "done")).toBe(false);
    expect(machine.canTransition("done", "running")).toBe(false);

    expect(machine.assertTransition("idle", "running")).toBe("running");
    expect(() => machine.assertTransition("done", "idle")).toThrow(
      "Illegal Job state transition: done -> idle",
    );
  });

  it("infers initial states when none are given", () => {
    expect(machine.initialStates).toEqual(["idle"]);
    expect(machine.isInitial("idle")).toBe(true);
    expect(machine.isInitial("running")).toBe(false);
  });

  it("accepts explicit initial states and labels", () => {
    const labelled = defineStateMachine(
      "Phase",
      { a: ["b"], b: [] },
      { initial: ["a"], labels: { a: "First", b: "Last" }, title: "My phase" },
    );
    expect(labelled.initialStates).toEqual(["a"]);
    expect(() => labelled.assertState("a")).not.toThrow();
    expect(() => labelled.assertState("nope")).toThrow("Unknown Phase state: nope");
  });

  it("renders the transitions as a Mermaid state diagram", () => {
    const diagram = machine.toMermaid();
    expect(diagram).toContain("stateDiagram-v2");
    expect(diagram).toContain("title Job");
    expect(diagram).toContain("  [*] --> idle");
    expect(diagram).toContain("  idle --> running");
    expect(diagram).toContain("  running --> done");
    expect(diagram).toContain("  done --> [*]");
  });

  it("draws only states reachable from an initial state", () => {
    const partial = defineStateMachine<"idle" | "running" | "done" | "unused">(
      "Partial",
      {
        idle: ["running"],
        running: ["done"],
        done: [],
        unused: [],
      },
      { initial: ["idle"] },
    );
    const diagram = partial.toMermaid();
    expect(diagram).toContain("idle --> running");
    expect(diagram).not.toContain("unused");
  });
});
