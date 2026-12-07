import { Button } from "@astryxdesign/core/Button";
import { Stack } from "@astryxdesign/core/Stack";
import type { ReactNode } from "react";

/** The footer every pop-up form shares: Cancel, then the main action, at the end. */
export function DialogActions({
  onCancel,
  children,
}: {
  onCancel: (() => void) | undefined;
  children: ReactNode;
}) {
  return (
    <Stack direction="horizontal" gap={2} justify="end" width="100%" wrap="wrap">
      {onCancel !== undefined && (
        <Button type="button" variant="secondary" label="Cancel" onClick={onCancel} />
      )}
      {children}
    </Stack>
  );
}
