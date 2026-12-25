import { Icon } from "@astryxdesign/core/Icon";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { IssuePriority } from "@orrery/contract";
import {
  AlertOctagon,
  Minus,
  SignalHigh,
  SignalLow,
  SignalMedium,
  type LucideIcon,
} from "lucide-react";

export type PriorityBadgeTone = "error" | "attention" | "muted" | "neutral";

export const PRIORITY_BADGE_LEVELS = [
  "urgent",
  "high",
  "medium",
  "low",
  "none",
] as const satisfies readonly IssuePriority[];

export const PRIORITY_BADGE_LABELS: Record<IssuePriority, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "None",
};

export const PRIORITY_BADGE_TONES: Record<IssuePriority, PriorityBadgeTone> = {
  urgent: "error",
  high: "error",
  medium: "attention",
  low: "muted",
  none: "neutral",
};

const PRIORITY_BADGE_ICONS: Record<IssuePriority, LucideIcon> = {
  urgent: AlertOctagon,
  high: SignalHigh,
  medium: SignalMedium,
  low: SignalLow,
  none: Minus,
};

export interface PriorityBadgeProps {
  /** Issue priority level from `@orrery/contract`. */
  priority: IssuePriority;
  /**
   * Optional visible label override (e.g. `"Med"` in ultra-compact views).
   * Falls back to `PRIORITY_BADGE_LABELS[priority]` when omitted or blank so a
   * text label is always visible (WCAG 1.4.1).
   */
  label?: string;
  /** Badge sizing (`sm` for dense rows/cards, `md` for detail headers). Defaults to `"sm"`. */
  size?: "sm" | "md";
  /** Render the leading decorative priority icon. Defaults to `true`. */
  hasIcon?: boolean;
}

/**
 * Direction B priority badge matching the light/dark slice palette:
 * `urgent`/`high` on `--orrery-error-fill`, `medium` on `--orrery-attention-fill`,
 * `low` on `--orrery-recessed`, and `none` as a quiet hairline neutral pill.
 */
export function PriorityBadge({
  priority,
  label,
  size = "sm",
  hasIcon = true,
}: PriorityBadgeProps) {
  const tone = PRIORITY_BADGE_TONES[priority];
  const PriorityIcon = PRIORITY_BADGE_ICONS[priority];
  const trimmed = label?.trim() ?? "";
  const visibleLabel = trimmed === "" ? PRIORITY_BADGE_LABELS[priority] : trimmed;

  return (
    <Stack
      as="span"
      direction="horizontal"
      align="center"
      gap={1}
      data-priority-badge={priority}
      data-issue-priority={priority}
      data-priority-tone={tone}
      data-size={size}
      {...(priority === "urgent" ? { "data-priority-emphasis": "strong" } : {})}
    >
      {hasIcon && <Icon icon={PriorityIcon} size="xsm" color="inherit" aria-hidden="true" />}
      <Text
        as="span"
        type="inherit"
        size={size === "md" ? "xsm" : "2xs"}
        weight="medium"
        color="inherit"
        textWrap="nowrap"
      >
        {visibleLabel}
      </Text>
    </Stack>
  );
}
