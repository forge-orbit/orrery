import { Divider } from "@astryxdesign/core/Divider";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Stack, StackItem } from "@astryxdesign/core/Stack";

/** Placeholder list rows shown while a page's content is on its way. */
export function LoadingRows({ rows = 5 }: { rows?: number }) {
  return (
    <Stack gap={5} aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => (
        <Stack key={index} gap={4}>
          <Stack direction="horizontal" gap={3} vAlign="center">
            <Skeleton width={10} height={10} radius="rounded" index={index} />
            <Skeleton width={40} height={10} index={index} />
            <StackItem size="fill">
              <Skeleton height={10} index={index} />
            </StackItem>
            <Skeleton width="16%" height={10} index={index} />
          </Stack>
          <Divider />
        </Stack>
      ))}
    </Stack>
  );
}
