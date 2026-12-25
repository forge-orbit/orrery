import { Card } from "@astryxdesign/core/Card";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Stack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Check, Circle, CircleDot, type LucideIcon } from "lucide-react";

/** Status values matching the `#312` structured session plan snapshot contract. */
export type PlanStepStatus = "done" | "now" | "next";

export interface PlanStep {
  title: string;
  status: PlanStepStatus;
}

const STEP_LABELS: Record<PlanStepStatus, string> = {
  done: "done",
  now: "now",
  next: "next",
};

const STEP_ICONS: Record<PlanStepStatus, LucideIcon> = {
  done: Check,
  now: CircleDot,
  next: Circle,
};

export interface PlanStepsListProps {
  /** Structured plan steps snapshot from a work session (`null`/`undefined` when absent). */
  steps: readonly PlanStep[] | null | undefined;
  /** Optional heading override. Defaults to `"Plan · X of Y steps"`. */
  heading?: string;
  /** Semantic heading level for the plan title. Defaults to `3`. */
  headingLevel?: 2 | 3 | 4 | 5 | 6;
  /** Render a compact progress bar summarizing completed steps. Defaults to `true`. */
  showProgressBar?: boolean;
  /**
   * Optional empty-state copy when `steps` is `null`, `undefined`, or empty.
   * When omitted, the component renders nothing so absent plans collapse cleanly.
   */
  emptyText?: string;
  /**
   * Container style: `"plain"` (default, for placing inside an existing panel/card)
   * or `"card"` (matches the standalone `Plan Card` in the Direction B live slices).
   */
  variant?: "plain" | "card";
}

/**
 * Displays structured agent plan progress (`done` / `now` / `next`).
 * Uses Direction B tokens: muted check for `done`, active `--orrery-agent`
 * indicator for `now`, and quiet step marker for `next`.
 */
export function PlanStepsList({
  steps,
  heading,
  headingLevel = 3,
  showProgressBar = true,
  emptyText,
  variant = "plain",
}: PlanStepsListProps) {
  if (!steps || steps.length === 0) {
    if (emptyText === undefined) return null;
    const emptyNode = (
      <Text as="p" type="supporting" size="sm" data-plan-steps-empty="">
        {emptyText}
      </Text>
    );
    return variant === "card" ? <Card>{emptyNode}</Card> : emptyNode;
  }

  const total = steps.length;
  const doneCount = steps.filter((step) => step.status === "done").length;
  const isComplete = doneCount === total;
  const defaultHeading = `Plan · ${doneCount} of ${total} ${total === 1 ? "step" : "steps"}`;
  const titleText = heading ?? defaultHeading;

  const content = (
    <Stack gap={2} data-plan-steps="" data-complete={isComplete ? "true" : "false"}>
      <Stack direction="horizontal" align="center" justify="between" gap={2}>
        <Heading level={headingLevel} weight="semibold">
          {titleText}
        </Heading>
        <Text type="supporting" size="2xs" hasTabularNumbers>
          {`${doneCount}/${total}`}
        </Text>
      </Stack>

      {showProgressBar && (
        <Stack data-plan-steps-progress={isComplete ? "complete" : "active"} gap={0}>
          <ProgressBar
            label={`Plan progress: ${doneCount} of ${total}`}
            value={doneCount}
            max={total}
            isLabelHidden
            variant={isComplete ? "success" : "accent"}
          />
        </Stack>
      )}

      <List listStyle="none" density="compact" edge="flush">
        {steps.map((step, index) => {
          const StepIcon = STEP_ICONS[step.status];
          const isNow = step.status === "now";
          return (
            <ListItem
              // oxlint-disable-next-line react/no-array-index-key -- ordered snapshot steps lack stable IDs
              key={`${index}-${step.status}-${step.title}`}
              align="first-line"
              data-plan-step={step.status}
              {...(isNow ? { "aria-current": "step" } : {})}
              startContent={
                <Stack as="span" data-plan-step-icon={step.status} align="center" justify="center">
                  <Icon icon={StepIcon} size="xsm" color="inherit" aria-hidden="true" />
                </Stack>
              }
              label={
                <Text
                  as="span"
                  type="inherit"
                  size="sm"
                  weight={isNow ? "medium" : "normal"}
                  color={isNow ? "primary" : "secondary"}
                  data-plan-step-title={step.status}
                >
                  {step.title}
                </Text>
              }
              endContent={
                <Text
                  as="span"
                  type="inherit"
                  size="2xs"
                  weight={isNow ? "medium" : "normal"}
                  color="inherit"
                  data-plan-step-status={step.status}
                >
                  {STEP_LABELS[step.status]}
                </Text>
              }
            />
          );
        })}
      </List>
    </Stack>
  );

  return variant === "card" ? <Card>{content}</Card> : content;
}
