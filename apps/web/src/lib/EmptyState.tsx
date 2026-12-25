import { EmptyState as AstryxEmptyState } from "@astryxdesign/core/EmptyState";
import type { ReactNode } from "react";

export interface EmptyStateProps {
  /** Primary heading explaining what is empty. */
  heading: string;
  /** Optional supporting explanation or next step. */
  description?: string;
  /** Optional decorative icon or illustration displayed above the heading. */
  icon?: ReactNode;
  /** Optional action control(s) guiding the user to a next step. */
  action?: ReactNode;
  /** Semantic HTML heading level (visual size stays fixed). Defaults to `3`. */
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  /** Reduced spacing for constrained sections, panels, or sidebars. */
  isCompact?: boolean;
}

export function EmptyState({
  heading,
  description,
  icon,
  action,
  headingLevel = 3,
  isCompact = false,
}: EmptyStateProps) {
  return (
    <AstryxEmptyState
      title={heading}
      {...(description === undefined ? {} : { description })}
      {...(icon === undefined ? {} : { icon })}
      {...(action === undefined ? {} : { actions: action })}
      headingLevel={headingLevel}
      isCompact={isCompact}
      data-empty-state={isCompact ? "compact" : "default"}
    />
  );
}
