import assert from "node:assert/strict";
import test from "node:test";

import { machines } from "./state-machines.mjs";

test("every explicit state machine has a unique name", () => {
  const names = machines.map((machine) => machine.name);
  assert.equal(new Set(names).size, names.length, `Duplicate machine names: ${names.join(", ")}`);
});

test("every state is reachable from an initial state", () => {
  for (const machine of machines) {
    assert.ok(machine.initialStates.length > 0, `${machine.name} has no initial state`);
    const reached = new Set(machine.initialStates);
    const queue = [...machine.initialStates];
    while (queue.length > 0) {
      const from = queue.pop();
      for (const to of machine.transitions[from]) {
        if (!reached.has(to)) {
          reached.add(to);
          queue.push(to);
        }
      }
    }
    const unreachable = machine.states.filter((state) => !reached.has(state));
    assert.deepEqual(
      unreachable,
      [],
      `${machine.name} has unreachable states: ${unreachable.join(", ")}`,
    );
  }
});

test("every terminal state is reachable", () => {
  for (const machine of machines) {
    for (const terminal of machine.terminalStates) {
      assert.ok(
        machine.states.includes(terminal),
        `${machine.name} declares unknown terminal state ${terminal}`,
      );
    }
  }
});

test("every machine renders a Mermaid diagram with a title", () => {
  for (const machine of machines) {
    const diagram = machine.toMermaid();
    assert.match(diagram, /^stateDiagram-v2\n/);
    assert.match(diagram, /\n  title /);
    assert.match(diagram, /\[\*\] -->/);
  }
});

test("state labels are unique inside a diagram", () => {
  for (const machine of machines) {
    assert.equal(
      new Set(machine.states).size,
      machine.states.length,
      `${machine.name} has duplicate state keys`,
    );
  }
});
