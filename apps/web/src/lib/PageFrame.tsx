import { Stack, type StackProps } from "@astryxdesign/core/Stack";
import type { ElementType, ReactNode } from "react";

/**
 * Width constraints for Direction B page layouts:
 * - `reading`: 760px (`47.5rem`) inner content column for prose, forms, settings, and history.
 * - `detail`: 960px (`60rem`) inner content column for issue detail, inbox, and project views.
 * - `wide`: full sheet width minus responsive horizontal gutter for boards and dense tables.
 */
export type PageFrameWidth = "reading" | "detail" | "wide";

export interface PageFrameProps {
  /** Maximum inner content width variant. Defaults to `"detail"`. */
  width?: PageFrameWidth;
  /** Semantic element rendered for the frame container. Defaults to `"div"`. */
  as?: ElementType;
  /** Vertical spacing step between direct children. Defaults to `5`. */
  gap?: StackProps["gap"];
  /** Optional vertical padding step using the Astryx spacing scale. */
  paddingBlock?: StackProps["paddingBlock"];
  children: ReactNode;
}

export function PageFrame({
  width = "detail",
  as = "div",
  gap = 5,
  paddingBlock,
  children,
}: PageFrameProps) {
  return (
    <Stack
      as={as}
      gap={gap}
      {...(paddingBlock === undefined ? {} : { paddingBlock })}
      data-page-frame={width}
    >
      {children}
    </Stack>
  );
}
