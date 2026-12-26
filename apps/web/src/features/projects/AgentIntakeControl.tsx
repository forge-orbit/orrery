import { useMediaQuery } from "@astryxdesign/core/hooks";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { AgentIntakeStatus } from "@orrery/contract";

export const AGENT_INTAKE_LABELS = {
  backlog: "Stage in Backlog for triage",
  todo: "Ready in Todo",
} satisfies Record<AgentIntakeStatus, string>;

const AGENT_INTAKE_OPTIONS = AgentIntakeStatus.options.map((value) => ({
  value,
  label: AGENT_INTAKE_LABELS[value],
}));

export function AgentIntakeControl({
  value,
  isDisabled,
  onChange,
}: {
  value: AgentIntakeStatus;
  isDisabled?: boolean;
  onChange: (value: AgentIntakeStatus) => void;
}) {
  const isCompact = useMediaQuery("(max-width: 48rem)");
  const handleChange = (next: string) => {
    const parsed = AgentIntakeStatus.safeParse(next);
    if (parsed.success) onChange(parsed.data);
  };

  if (isCompact) {
    return (
      <Selector
        label="Agent intake status"
        id="project-agent-intake"
        width="100%"
        value={value}
        {...(isDisabled === undefined ? {} : { isDisabled })}
        onChange={handleChange}
        options={AGENT_INTAKE_OPTIONS}
      />
    );
  }

  return (
    <SegmentedControl
      label="Agent intake status"
      value={value}
      {...(isDisabled === undefined ? {} : { isDisabled })}
      onChange={handleChange}
    >
      <SegmentedControlItem value="backlog" label={AGENT_INTAKE_LABELS.backlog} />
      <SegmentedControlItem value="todo" label={AGENT_INTAKE_LABELS.todo} />
    </SegmentedControl>
  );
}
