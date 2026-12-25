import { Icon } from "@astryxdesign/core/Icon";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { IssueStatus } from "@orrery/contract";
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  Circle,
  CircleDashed,
  CircleDot,
  Eye,
  XCircle,
  type LucideIcon,
} from "lucide-react";

/**
 * Issue workflow statuses (matching `@orrery/contract` `IssueStatus`) plus
 * live attention and agent execution states used across Direction B views.
 */
export type StatusPillKind = IssueStatus | "needs_input" | "active_agent";

export type StatusPillTone = "neutral" | "muted" | "agent" | "attention" | "success";

export const STATUS_PILL_KINDS = [
  "backlog",
  "todo",
  "in_progress",
  "review",
  "done",
  "cancelled",
  "needs_input",
  "active_agent",
] as const satisfies readonly StatusPillKind[];

export const STATUS_PILL_LABELS: Record<StatusPillKind, string> = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In progress",
  review: "Review",
  done: "Done",
  cancelled: "Cancelled",
  needs_input: "Needs input",
  active_agent: "Working",
};

export const STATUS_PILL_TONES: Record<StatusPillKind, StatusPillTone> = {
  backlog: "muted",
  todo: "neutral",
  in_progress: "agent",
  review: "attention",
  done: "success",
  cancelled: "muted",
  needs_input: "attention",
  active_agent: "agent",
};

const STATUS_PILL_ICONS: Record<StatusPillKind, LucideIcon> = {
  backlog: CircleDashed,
  todo: Circle,
  in_progress: CircleDot,
  review: Eye,
  done: CheckCircle2,
  cancelled: XCircle,
  needs_input: AlertCircle,
  active_agent: Bot,
};

export interface StatusPillProps {
  /** Issue status, attention state (`needs_input`), or live agent state (`active_agent`). */
  status: StatusPillKind;
  /**
   * Optional visible label override (e.g. `"In review"` or `"Working · 4m"`).
   * Falls back to `STATUS_PILL_LABELS[status]` when omitted or blank so a text
   * label is always visible (WCAG 1.4.1).
   */
  label?: string;
  /** Compact pill sizing (`sm` for dense rows/cards, `md` for detail headers). Defaults to `"sm"`. */
  size?: "sm" | "md";
  /** Render the leading decorative status icon. Defaults to `true`. */
  hasIcon?: boolean;
}

/**
 * Direction B status pill with an always-visible text label and token-backed
 * semantic tone (`--orrery-agent*`, `--orrery-attention-*`, `--orrery-success*`,
 * or neutral ink/recessed).
 */
export function StatusPill({ status, label, size = "sm", hasIcon = true }: StatusPillProps) {
  const tone = STATUS_PILL_TONES[status];
  const StatusIcon = STATUS_PILL_ICONS[status];
  const trimmed = label?.trim() ?? "";
  const visibleLabel = trimmed === "" ? STATUS_PILL_LABELS[status] : trimmed;
  const isStrong = status === "needs_input" || status === "active_agent";

  return (
    <Stack
      as="span"
      direction="horizontal"
      align="center"
      gap={1}
      data-status-pill={status}
      data-status-tone={tone}
      data-size={size}
      {...(isStrong ? { "data-status-emphasis": "strong" } : {})}
    >
      {hasIcon && <Icon icon={StatusIcon} size="xsm" color="inherit" aria-hidden="true" />}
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
