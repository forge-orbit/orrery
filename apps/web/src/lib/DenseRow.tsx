import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { ReactNode } from "react";

export interface DenseRowListProps {
  /** Accessible label for the list region. */
  label?: string;
  /** Draw Direction B hairline dividers between sibling rows. Defaults to `true`. */
  hasDividers?: boolean;
  /** Draw subtle top/bottom hairline borders framing the list without boxing it in a card. */
  hasOuterBorder?: boolean;
  children: ReactNode;
}

/**
 * Unboxed Direction B row list. Keeps dense issue, inbox, and run lists flat
 * with hairline dividers rather than wrapping each row or list in a `Card`
 * (see `apps/web/AGENTS.md`).
 */
export function DenseRowList({
  label,
  hasDividers = true,
  hasOuterBorder = false,
  children,
}: DenseRowListProps) {
  return (
    <Stack
      role="list"
      {...(label === undefined ? {} : { "aria-label": label })}
      gap={0}
      data-dense-list=""
      data-dividers={hasDividers ? "true" : "false"}
      data-outer-border={hasOuterBorder ? "true" : "false"}
    >
      {children}
    </Stack>
  );
}

export interface DenseRowProps {
  /** Optional leading visual (issue key, checkbox, status icon, avatar, or `AgentLogo`). */
  leading?: ReactNode;
  /** Primary row title (text or link). */
  title: ReactNode;
  /** Optional secondary supporting line beneath the title. */
  description?: ReactNode;
  /** Optional inline metadata or pills (`StatusPill`, `PriorityBadge`, assignee). */
  meta?: ReactNode;
  /** Optional trailing content (relative time, count, compact action). */
  trailing?: ReactNode;
  /** Highlights the row with a recessed hover surface on pointer devices. */
  isInteractive?: boolean;
  /** Marks the row as selected with the Direction B subtle wash. */
  isSelected?: boolean;
  /** Adds a subtle amber leading rail for rows awaiting human input. */
  isAttention?: boolean;
  /** Row vertical rhythm. Defaults to `"compact"`. */
  density?: "compact" | "default";
  /** Cross-axis alignment. Defaults to `"center"` without a description and `"start"` with one. */
  align?: "start" | "center";
}

/**
 * Single dense horizontal row designed for `DenseRowList`.
 * Keeps the title region shrinkable (`min-inline-size: 0`) so long titles wrap
 * or truncate cleanly without forcing horizontal overflow.
 */
export function DenseRow({
  leading,
  title,
  description,
  meta,
  trailing,
  isInteractive = false,
  isSelected = false,
  isAttention = false,
  density = "compact",
  align,
}: DenseRowProps) {
  const rowAlign = align ?? (description === undefined ? "center" : "start");
  return (
    <Stack
      role="listitem"
      direction="horizontal"
      align={rowAlign}
      gap={3}
      paddingBlock={density === "compact" ? 2 : 3}
      paddingInline={2}
      data-dense-row=""
      data-align={rowAlign}
      data-density={density}
      data-interactive={isInteractive ? "true" : "false"}
      data-selected={isSelected ? "true" : "false"}
      data-attention={isAttention ? "true" : "false"}
    >
      {leading !== undefined && (
        <StackItem size="static" data-dense-row-leading="">
          {leading}
        </StackItem>
      )}
      <StackItem size="fill" data-dense-row-body="">
        <Stack gap={0.5}>
          <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
            {typeof title === "string" ? (
              <Text as="span" type="body" size="sm" weight="medium" color="primary">
                {title}
              </Text>
            ) : (
              title
            )}
          </Stack>
          {description !== undefined &&
            (typeof description === "string" ? (
              <Text as="p" type="supporting" size="xsm">
                {description}
              </Text>
            ) : (
              description
            ))}
        </Stack>
      </StackItem>
      {meta !== undefined && (
        <StackItem size="static" data-dense-row-meta="">
          <Stack direction="horizontal" align="center" gap={1.5} wrap="wrap">
            {meta}
          </Stack>
        </StackItem>
      )}
      {trailing !== undefined && (
        <StackItem size="static" data-dense-row-trailing="">
          {trailing}
        </StackItem>
      )}
    </Stack>
  );
}
