import { Divider } from "@astryxdesign/core/Divider";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Fragment } from "react";

const ROW_WIDTHS = ["62%", "48%", "70%", "54%", "66%"] as const;

export interface LoadingRowsProps {
  /** Number of placeholder rows to render. Defaults to `4`. */
  rows?: number;
  /** Accessible status label announced to assistive technology. Defaults to `"Loading"`. */
  label?: string;
  /** Render a leading avatar/icon placeholder on each row. */
  hasLeading?: boolean;
  /** Render a trailing metadata placeholder on each row. */
  hasTrailing?: boolean;
  /** Draw subtle dividers between rows to match dense list rhythm. Defaults to `true`. */
  hasDividers?: boolean;
}

/**
 * Dense, unboxed skeleton rows matching Direction B list rhythm.
 * Uses Astryx `Skeleton` inside a `Stack` with optional hairline dividers (never card-wrapped).
 */
export function LoadingRows({
  rows = 4,
  label = "Loading",
  hasLeading = false,
  hasTrailing = true,
  hasDividers = true,
}: LoadingRowsProps) {
  const count = Math.max(0, Math.floor(rows));

  return (
    <Stack role="status" aria-busy="true" aria-label={label} gap={0} data-loading-rows="">
      {Array.from({ length: count }, (_, index) => {
        const lineWidth = ROW_WIDTHS[index % ROW_WIDTHS.length] ?? "60%";
        return (
          // oxlint-disable-next-line react/no-array-index-key -- static placeholder skeleton rows
          <Fragment key={index}>
            {hasDividers && index > 0 && <Divider />}
            <Stack
              direction="horizontal"
              align="center"
              gap={3}
              paddingBlock={3}
              data-loading-row=""
            >
              {hasLeading && (
                <StackItem size="static">
                  <Skeleton width="1.25rem" height="1.25rem" radius="rounded" index={index} />
                </StackItem>
              )}
              <StackItem size="fill">
                <Stack gap={1.5}>
                  <Skeleton width={lineWidth} height="0.875rem" radius={1} index={index} />
                  {hasLeading && (
                    <Skeleton width="34%" height="0.625rem" radius={1} index={index} />
                  )}
                </Stack>
              </StackItem>
              {hasTrailing && (
                <StackItem size="static">
                  <Skeleton width="4rem" height="0.875rem" radius={1} index={index} />
                </StackItem>
              )}
            </Stack>
          </Fragment>
        );
      })}
    </Stack>
  );
}
