import {
  MAX_PLAN_STEP_TITLE_LENGTH,
  MAX_PLAN_STEPS,
  PlanSteps,
  type PlanStep,
  type PlanStepStatus,
} from "@orrery/contract";

const ACP_PLAN_STATUS: Record<string, PlanStepStatus> = {
  completed: "done",
  done: "done",
  in_progress: "now",
  now: "now",
  pending: "next",
  next: "next",
};

const STREAM_ONLY_ACP_EVENTS = new Set([
  "available_commands_update",
  "agent_thought_chunk",
  "agent_message_chunk",
  "tool_call",
  "tool_call_update",
  "usage_update",
]);

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;

/**
 * Normalize an ACP `session/update` plan payload into bounded Orrery plan
 * steps (`done` | `now` | `next`). Invalid entries are dropped and an absent
 * entries array yields undefined rather than inventing a plan.
 */
export function normalizeAcpPlan(params: unknown): PlanSteps | undefined {
  const fields = recordOf(params);
  const update = recordOf(fields?.update) ?? fields;
  const rawEntries = update?.entries;
  if (!Array.isArray(rawEntries)) return undefined;
  const steps: PlanStep[] = [];
  for (const raw of rawEntries) {
    const entry = recordOf(raw);
    if (entry === undefined) continue;
    const rawTitle = typeof entry.content === "string" ? entry.content : entry.title;
    if (typeof rawTitle !== "string") continue;
    const title = rawTitle.trim().slice(0, MAX_PLAN_STEP_TITLE_LENGTH);
    if (title === "") continue;
    const status = typeof entry.status === "string" ? ACP_PLAN_STATUS[entry.status] : undefined;
    if (status === undefined) continue;
    steps.push({ title, status });
    if (steps.length >= MAX_PLAN_STEPS) break;
  }
  return PlanSteps.parse(steps);
}

/** Normalized structured update spooled for one ACP notification. */
export interface AcpStreamUpdate {
  eventType: string;
  summary?: string;
  data: Record<string, unknown>;
}

export function acpStreamUpdate(method: string, params: unknown): AcpStreamUpdate {
  const fields = recordOf(params);
  const update = recordOf(fields?.update);
  const name = recordOf(update)?.sessionUpdate;
  const raw = typeof name === "string" && name !== "" ? name : method.replace(/^session\//, "");
  const eventType = (raw || "update").slice(0, 64);
  // High-frequency ACP token/tool chunks belong in Live Studio, not in the
  // curated work_session_activities timeline (ADR-0010).
  const summary = STREAM_ONLY_ACP_EVENTS.has(eventType) ? undefined : `ACP ${eventType}`;
  const planSteps = eventType === "plan" ? normalizeAcpPlan(params) : undefined;
  return {
    eventType,
    ...(summary === undefined ? {} : { summary }),
    data: planSteps === undefined ? { params } : { planSteps },
  };
}
