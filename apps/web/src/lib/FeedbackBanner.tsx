import { Banner, type BannerProps } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Stack } from "@astryxdesign/core/Stack";
import type { ReactNode } from "react";

export type FeedbackBannerStatus = "info" | "warning" | "error" | "success";

export interface FeedbackBannerProps {
  /**
   * Semantic banner tone:
   * - `info`: monochrome Direction B neutral fill (`--orrery-recessed` / `--orrery-text`)
   * - `warning`: amber attention tokens (`--orrery-attention-*`)
   * - `error`: red error tokens (`--orrery-error*`)
   * - `success`: green success tokens (`--orrery-success*`)
   */
  status: FeedbackBannerStatus;
  /** Short primary message (required). */
  title: ReactNode;
  /** Optional supporting detail beneath the title. */
  description?: ReactNode;
  /** Optional leading icon override. */
  icon?: ReactNode;
  /** Optional trailing action button or control. */
  endContent?: ReactNode;
  /** Allow the user to dismiss the banner. */
  isDismissable?: boolean;
  /** Callback fired when dismissed. */
  onDismiss?: () => void;
  /** Accessible name for the dismiss button. */
  dismissLabel?: string;
  /** Container shape (`card` for inline panels, `section` for full-width page notices). */
  container?: "card" | "section";
  /** Optional live-region role (use `"alert"` only for urgent messages). */
  role?: "alert" | "status";
  /** Controls expand/collapse behavior when `children` are provided. Defaults to `false` (always visible). */
  collapsible?: BannerProps["collapsible"];
  /** Optional secondary detail content rendered below the status header. */
  children?: ReactNode;
  /** Optional data-* attributes forwarded to the banner container. */
  [dataAttr: `data-${string}`]: string | undefined;
}

/**
 * Direction B wrapper over Astryx `Banner`. Scopes `--color-info*`,
 * `--color-warning*`, `--color-error*`, and `--color-success*` custom
 * properties so `info` stays monochrome neutral (never neutralTheme's blue)
 * while `warning`, `error`, and `success` use Direction B semantic tokens.
 */
export function FeedbackBanner({
  status,
  title,
  description,
  icon,
  endContent,
  isDismissable = false,
  onDismiss,
  dismissLabel,
  container = "card",
  role,
  collapsible,
  children,
  ...rest
}: FeedbackBannerProps) {
  const effectiveCollapsible = collapsible ?? (children === undefined ? undefined : false);
  return (
    <Stack {...rest} data-feedback-banner={status} data-feedback-container={container} gap={0}>
      <Banner
        status={status}
        title={title}
        container={container}
        isDismissable={isDismissable}
        {...(description === undefined ? {} : { description })}
        {...(icon === undefined ? {} : { icon })}
        {...(endContent === undefined ? {} : { endContent })}
        {...(onDismiss === undefined ? {} : { onDismiss })}
        {...(dismissLabel === undefined ? {} : { dismissLabel })}
        {...(role === undefined ? {} : { role })}
        {...(effectiveCollapsible === undefined ? {} : { collapsible: effectiveCollapsible })}
      >
        {children}
      </Banner>
    </Stack>
  );
}

export interface ToastActionButtonProps {
  /** Short action label (e.g. `"View issue"` or `"Undo"`). */
  label: string;
  /** Click handler; call `navigate(...)` here for internal routes. */
  onClick: () => void;
  /** Optional disabled state. */
  isDisabled?: boolean;
}

/**
 * Standard trailing action for `toast({ endContent })`.
 * Always use a `Button` invoking `navigate(...)` for internal routes inside
 * toasts — never raw `Link`, because `<ToastViewport>` mounts outside
 * `<LinkProvider>` and would cause a full-page reload.
 */
export function ToastActionButton({ label, onClick, isDisabled = false }: ToastActionButtonProps) {
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      label={label}
      isDisabled={isDisabled}
      onClick={onClick}
      data-toast-action=""
    />
  );
}
