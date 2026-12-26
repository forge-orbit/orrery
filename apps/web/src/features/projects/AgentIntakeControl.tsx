import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { AgentIntakeStatus } from "@orrery/contract";

export const AGENT_INTAKE_LABELS = {
  backlog: "Stage in Backlog for triage",
  todo: "Ready in Todo",
} satisfies Record<AgentIntakeStatus, string>;

export function AgentIntakeControl({
  value,
  isDisabled,
  onChange,
}: {
  value: AgentIntakeStatus;
  isDisabled?: boolean;
  onChange: (value: AgentIntakeStatus) => void;
}) {
  return (
    <SegmentedControl
      label="Agent intake status"
      value={value}
      {...(isDisabled === undefined ? {} : { isDisabled })}
      onChange={(next) => {
        const parsed = AgentIntakeStatus.safeParse(next);
        if (parsed.success) onChange(parsed.data);
      }}
    >
      <SegmentedControlItem value="backlog" label={AGENT_INTAKE_LABELS.backlog} />
      <SegmentedControlItem value="todo" label={AGENT_INTAKE_LABELS.todo} />
    </SegmentedControl>
  );
}
