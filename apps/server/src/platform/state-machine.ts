export type TransitionTable<State extends string> = Readonly<Record<State, readonly State[]>>;

export interface StateMachineOptions<State extends string> {
  /** States in which the entity may be created. */
  readonly initial?: readonly State[];
  /** Human-readable labels for diagrams; defaults to the state key. */
  readonly labels?: Partial<Record<State, string>>;
  /** Diagram title; defaults to the machine name. */
  readonly title?: string;
}

export class InvalidStateTransitionError extends Error {
  readonly machine: string;
  readonly from: string;
  readonly to: string;

  constructor(machine: string, from: string, to: string) {
    super(`Illegal ${machine} state transition: ${from} -> ${to}`);
    this.name = "InvalidStateTransitionError";
    this.machine = machine;
    this.from = from;
    this.to = to;
  }
}

export class UnknownStateError extends Error {
  readonly machine: string;
  readonly state: string;

  constructor(machine: string, state: string) {
    super(`Unknown ${machine} state: ${state}`);
    this.name = "UnknownStateError";
    this.machine = machine;
    this.state = state;
  }
}

export interface StateMachine<State extends string> {
  readonly name: string;
  readonly transitions: TransitionTable<State>;
  readonly states: readonly State[];
  readonly initialStates: readonly State[];
  readonly terminalStates: readonly State[];
  canTransition(from: State, to: State): boolean;
  assertTransition(from: State, to: State): State;
  assertState(state: string): State;
  isTerminal(state: State): boolean;
  isInitial(state: State): boolean;
  toMermaid(): string;
}

export function defineStateMachine<State extends string>(
  name: string,
  transitions: TransitionTable<State>,
  options: StateMachineOptions<State> = {},
): StateMachine<State> {
  const isState = (key: string): key is State => Object.hasOwn(transitions, key);
  const states = Object.keys(transitions).filter(isState);
  const terminalStates = states.filter((state) => transitions[state].length === 0);
  const isTargetOfAny = (state: State): boolean =>
    states.some((from) => transitions[from].includes(state));
  const initialStates = options.initial ?? states.filter((state) => !isTargetOfAny(state));

  for (const state of initialStates) {
    if (!isState(state)) throw new UnknownStateError(name, state);
  }

  return {
    name,
    transitions,
    states,
    initialStates,
    terminalStates,
    canTransition(from, to) {
      return transitions[from].includes(to);
    },
    assertTransition(from, to) {
      if (!transitions[from].includes(to)) {
        throw new InvalidStateTransitionError(name, from, to);
      }
      return to;
    },
    assertState(state) {
      if (!isState(state)) throw new UnknownStateError(name, state);
      return state;
    },
    isTerminal(state) {
      return transitions[state].length === 0;
    },
    isInitial(state) {
      return initialStates.includes(state);
    },
    toMermaid() {
      const drawn = reachableFrom(initialStates, states, transitions);
      const lines = ["stateDiagram-v2", `  title ${options.title ?? name}`];
      for (const initial of initialStates.filter((state) => drawn.has(state))) {
        lines.push(`  [*] --> ${mermaidId(initial)}`);
      }
      for (const from of states) {
        if (!drawn.has(from)) continue;
        for (const to of transitions[from]) {
          lines.push(`  ${mermaidId(from)} --> ${mermaidId(to)}`);
        }
      }
      for (const terminal of terminalStates) {
        if (drawn.has(terminal)) lines.push(`  ${mermaidId(terminal)} --> [*]`);
      }
      for (const state of states) {
        if (!drawn.has(state)) continue;
        const label = options.labels?.[state];
        if (label !== undefined) lines.push(`  ${mermaidId(state)}: ${label}`);
      }
      return `${lines.join("\n")}\n`;
    },
  };
}

/** States reachable from an initial state; all states when none are explicit. */
function reachableFrom<State extends string>(
  initialStates: readonly State[],
  states: readonly State[],
  transitions: TransitionTable<State>,
): ReadonlySet<State> {
  if (initialStates.length === 0) return new Set(states);
  const reached = new Set<State>(initialStates);
  const queue = [...initialStates];
  while (queue.length > 0) {
    const from = queue.pop()!;
    for (const to of transitions[from]) {
      if (!reached.has(to)) {
        reached.add(to);
        queue.push(to);
      }
    }
  }
  return reached;
}

/** Mermaid state ids allow letters, digits and underscores. */
function mermaidId(state: string): string {
  return state.replace(/[^A-Za-z0-9_]/g, "_");
}
