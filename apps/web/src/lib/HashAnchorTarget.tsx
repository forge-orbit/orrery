import { Stack } from "@astryxdesign/core/Stack";
import { useLocation } from "@tanstack/react-router";
import { useCallback, type ReactNode } from "react";

export interface HashAnchorTargetProps {
  id: string;
  children: ReactNode;
}

/**
 * Stable fragment target for async-loaded pages (#414). The ref callback runs
 * when the element mounts after data loads, and again when the router hash
 * changes to this id, so navigating to `#<id>` scrolls once the target exists.
 */
export function HashAnchorTarget({ id, children }: HashAnchorTargetProps) {
  const hash = useLocation({ select: (location) => location.hash });
  const active = hash.replace(/^#/, "") === id;
  const targetRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (node !== null && active) {
        node.focus({ preventScroll: true });
        node.scrollIntoView({ block: "start" });
      }
    },
    [active],
  );
  return (
    <Stack tabIndex={-1} id={id} gap={0} ref={targetRef} data-hash-anchor={id}>
      {children}
    </Stack>
  );
}
