import { Button } from "@astryxdesign/core/Button";
import { Stack } from "@astryxdesign/core/Stack";

export interface DialogActionsProps {
  /** Label for the primary or destructive confirm button. */
  confirmLabel: string;
  /** Label for the secondary cancel button. Defaults to `"Cancel"`. */
  cancelLabel?: string;
  /** Click handler for the cancel button. */
  onCancel: () => void;
  /** Click handler for the confirm button (optional when `confirmType="submit"`). */
  onConfirm?: () => void;
  /** Visual variant for the confirm button. Defaults to `"primary"`. */
  confirmVariant?: "primary" | "destructive";
  /** Native button type for the confirm button. Defaults to `"button"`. */
  confirmType?: "button" | "submit";
  /** Optional `id` of a form element associated with the confirm button. */
  confirmForm?: string;
  /** Show a loading spinner on the confirm button while submitting. */
  isConfirmLoading?: boolean;
  /** Disable the confirm button. */
  isConfirmDisabled?: boolean;
  /** Disable the cancel button. Defaults to `isConfirmLoading` when omitted. */
  isCancelDisabled?: boolean;
}

/**
 * Standardized dialog footer action row.
 * Desktop aligns secondary Cancel before primary/destructive Confirm at the inline end.
 * On narrow screens (`<= 40rem`), actions stack full-width with Confirm above Cancel.
 */
export function DialogActions({
  confirmLabel,
  cancelLabel = "Cancel",
  onCancel,
  onConfirm,
  confirmVariant = "primary",
  confirmType = "button",
  confirmForm,
  isConfirmLoading = false,
  isConfirmDisabled = false,
  isCancelDisabled,
}: DialogActionsProps) {
  return (
    <Stack direction="horizontal" hAlign="end" gap={2} wrap="wrap" data-dialog-actions="">
      <Button
        type="button"
        label={cancelLabel}
        variant="secondary"
        isDisabled={isCancelDisabled ?? isConfirmLoading}
        onClick={onCancel}
      />
      <Button
        type={confirmType}
        label={confirmLabel}
        variant={confirmVariant}
        isLoading={isConfirmLoading}
        isDisabled={isConfirmDisabled}
        {...(confirmForm === undefined ? {} : { form: confirmForm })}
        {...(onConfirm === undefined ? {} : { onClick: onConfirm })}
      />
    </Stack>
  );
}
