import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader, type DialogPurpose } from "@astryxdesign/core/Dialog";
import { Drawer, DrawerHeader } from "@astryxdesign/core/Drawer";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { Stack } from "@astryxdesign/core/Stack";
import { createContext, type ReactNode, use, useCallback, useMemo, useState } from "react";

import { DialogActions, type DialogActionsProps } from "./DialogActions.tsx";

export type OverlayDismissDecision = "open" | "close" | "confirm-discard" | "keep-editing";

export interface OverlayDismissInput {
  /** Requested next open state from Escape, backdrop click, or close button. */
  nextOpen: boolean;
  /** Whether the overlay currently holds unsaved user edits. */
  isDirty: boolean;
  /** Whether the inline discard confirmation bar is currently displayed. */
  isConfirmingDiscard: boolean;
}

/**
 * Pure dismissal policy shared by `OverlayDialog` and `OverlayDrawer`.
 *
 * - Read-only or clean overlays close immediately on any dismissal request (including Escape).
 * - Dirty overlays intercept close attempts and show an inline discard bar instead of stacking
 *   a second modal.
 * - A second close request (such as pressing Escape again) while the discard bar is visible
 *   returns to editing rather than silently discarding unsaved work.
 */
export function resolveOverlayDismiss({
  nextOpen,
  isDirty,
  isConfirmingDiscard,
}: OverlayDismissInput): OverlayDismissDecision {
  if (nextOpen) return "open";
  if (!isDirty) return "close";
  return isConfirmingDiscard ? "keep-editing" : "confirm-discard";
}

export interface OverlayControls {
  /** Routes a custom cancel/close control through the same dirty-form guard as Escape. */
  requestClose: () => void;
  /** Whether the inline discard confirmation bar is currently displayed. */
  isConfirmingDiscard: boolean;
}

const OverlayControlsContext = createContext<OverlayControls | null>(null);

/**
 * Returns dismissal controls for the enclosing `OverlayDialog` or `OverlayDrawer` so custom
 * footer buttons obey the same dirty-form discard guard as `Escape` and the header close button.
 */
export function useOverlayControls(): OverlayControls {
  const ctx = use(OverlayControlsContext);
  if (ctx === null) {
    throw new Error("useOverlayControls must be used inside OverlayDialog or OverlayDrawer.");
  }
  return ctx;
}

/**
 * Footer action row bound to the enclosing `OverlayDialog` or `OverlayDrawer` discard guard.
 * Drop directly into the `footer` prop without render-prop callbacks.
 */
export function OverlayDialogActions({
  onCancel,
  ...props
}: Omit<DialogActionsProps, "onCancel"> & { onCancel?: () => void }) {
  const { requestClose } = useOverlayControls();
  return <DialogActions {...props} onCancel={onCancel ?? requestClose} />;
}

interface SharedOverlayProps {
  /** Whether the overlay is currently visible. */
  isOpen: boolean;
  /** Called when the overlay opens or is allowed to close. */
  onOpenChange: (isOpen: boolean) => void;
  /** Accessible title rendered in the sticky header. */
  title: string;
  /** Optional subtitle displayed below the header title. */
  subtitle?: string;
  /** Optional controls rendered at the trailing end of the header before Close. */
  headerEndContent?: ReactNode;
  /** Optional footer pinned below the scrollable body region. */
  footer?: ReactNode;
  /** Preferred desktop width in pixels or CSS length. */
  width?: number | string;
  /**
   * Controls dismissal rules via Astryx's layer stack:
   * - `"info"`: Escape and backdrop/scrim click dismiss (default for read-only overlays).
   * - `"form"`: Escape dismisses; backdrop/scrim click is ignored so edits aren't lost accidentally.
   * - `"required"`: Neither Escape nor backdrop/scrim click dismisses.
   */
  purpose?: DialogPurpose;
  /** When true, dismissal attempts reveal an inline discard prompt instead of closing immediately. */
  isDirty?: boolean;
  /** Heading for the inline discard confirmation bar. */
  discardTitle?: string;
  /** Supporting message for the inline discard confirmation bar. */
  discardDescription?: string;
  /** Label for the button that cancels closing and returns to editing. */
  keepEditingLabel?: string;
  /** Label for the button that confirms discarding unsaved edits and closes. */
  discardLabel?: string;
  /** Accessible label for the scrollable content landmark. */
  contentLabel?: string;
  children: ReactNode;
}

export interface OverlayDialogProps extends SharedOverlayProps {
  /** Optional maximum height for the centered dialog. Defaults to `"85dvh"`. */
  maxHeight?: number | string;
  /** Render the dialog fullscreen when requested. Defaults to `"standard"`. */
  variant?: "standard" | "fullscreen";
}

export interface OverlayDrawerProps extends SharedOverlayProps {
  /** Inline edge the drawer anchors to. Defaults to `"end"`. */
  side?: "start" | "end";
  /** Render a modal scrim and trap focus when true. Defaults to `true`. */
  hasScrim?: boolean;
  /** Accessible name for the drawer dialog element. Defaults to `title`. */
  label?: string;
}

interface OverlayDiscardBarProps {
  title: string;
  description: string;
  keepEditingLabel: string;
  discardLabel: string;
  onKeepEditing: () => void;
  onDiscard: () => void;
}

function OverlayDiscardBar({
  title,
  description,
  keepEditingLabel,
  discardLabel,
  onKeepEditing,
  onDiscard,
}: OverlayDiscardBarProps) {
  return (
    <Banner
      status="warning"
      role="alert"
      title={title}
      description={description}
      collapsible={false}
      data-overlay-discard=""
      endContent={
        <Stack direction="horizontal" gap={2} wrap="wrap">
          <Button
            type="button"
            label={keepEditingLabel}
            variant="secondary"
            size="sm"
            onClick={onKeepEditing}
          />
          <Button
            type="button"
            label={discardLabel}
            variant="destructive"
            size="sm"
            onClick={onDiscard}
          />
        </Stack>
      }
    />
  );
}

function useOverlayDiscardGuard(
  isOpen: boolean,
  isDirty: boolean,
  onOpenChange: (isOpen: boolean) => void,
) {
  const [isConfirmingDiscard, setIsConfirmingDiscard] = useState(false);

  // Reset the inline prompt during render whenever the overlay closes externally
  // or becomes clean again (no effect required).
  if ((!isOpen || !isDirty) && isConfirmingDiscard) {
    setIsConfirmingDiscard(false);
  }

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      const decision = resolveOverlayDismiss({
        nextOpen,
        isDirty,
        isConfirmingDiscard,
      });
      if (decision === "open") {
        setIsConfirmingDiscard(false);
        onOpenChange(true);
      } else if (decision === "close") {
        setIsConfirmingDiscard(false);
        onOpenChange(false);
      } else if (decision === "confirm-discard") {
        setIsConfirmingDiscard(true);
      } else {
        setIsConfirmingDiscard(false);
      }
    },
    [isConfirmingDiscard, isDirty, onOpenChange],
  );

  const keepEditing = useCallback(() => {
    setIsConfirmingDiscard(false);
  }, []);

  const discardAndClose = useCallback(() => {
    setIsConfirmingDiscard(false);
    onOpenChange(false);
  }, [onOpenChange]);

  const requestClose = useCallback(() => {
    handleOpenChange(false);
  }, [handleOpenChange]);

  const controls = useMemo<OverlayControls>(
    () => ({ requestClose, isConfirmingDiscard }),
    [requestClose, isConfirmingDiscard],
  );

  return {
    controls,
    isConfirmingDiscard,
    handleOpenChange,
    keepEditing,
    discardAndClose,
  };
}

function renderOverlayFooter({
  footer,
  isConfirmingDiscard,
  discardTitle,
  discardDescription,
  keepEditingLabel,
  discardLabel,
  onKeepEditing,
  onDiscard,
}: {
  footer: SharedOverlayProps["footer"];
  isConfirmingDiscard: boolean;
  discardTitle: string;
  discardDescription: string;
  keepEditingLabel: string;
  discardLabel: string;
  onKeepEditing: () => void;
  onDiscard: () => void;
}) {
  if (!isConfirmingDiscard && footer === undefined) return undefined;

  return (
    <LayoutFooter hasDivider padding={4}>
      <Stack gap={3} data-overlay-footer="">
        {isConfirmingDiscard && (
          <OverlayDiscardBar
            title={discardTitle}
            description={discardDescription}
            keepEditingLabel={keepEditingLabel}
            discardLabel={discardLabel}
            onKeepEditing={onKeepEditing}
            onDiscard={onDiscard}
          />
        )}
        {footer}
      </Stack>
    </LayoutFooter>
  );
}

/**
 * Centered modal overlay built on Astryx `Dialog`.
 *
 * Inherits Astryx's top-most-layer `Escape` handling, focus trap, and focus restoration to the
 * trigger element. Adds a non-stacked inline discard confirmation when `isDirty` is true and keeps
 * header and footer pinned around a scrollable internal content region.
 */
export function OverlayDialog({
  isOpen,
  onOpenChange,
  title,
  subtitle,
  headerEndContent,
  footer,
  width = "30rem",
  maxHeight = "85dvh",
  variant = "standard",
  purpose = "info",
  isDirty = false,
  discardTitle = "Discard unsaved changes?",
  discardDescription = "Your edits have not been saved yet.",
  keepEditingLabel = "Keep editing",
  discardLabel = "Discard changes",
  contentLabel = "Dialog content",
  children,
}: OverlayDialogProps) {
  const { controls, isConfirmingDiscard, handleOpenChange, keepEditing, discardAndClose } =
    useOverlayDiscardGuard(isOpen, isDirty, onOpenChange);

  const footerContent = renderOverlayFooter({
    footer,
    isConfirmingDiscard,
    discardTitle,
    discardDescription,
    keepEditingLabel,
    discardLabel,
    onKeepEditing: keepEditing,
    onDiscard: discardAndClose,
  });

  return (
    <Dialog
      isOpen={isOpen}
      aria-label={title}
      onOpenChange={handleOpenChange}
      width={width}
      maxHeight={maxHeight}
      variant={variant}
      purpose={purpose}
      padding={5}
      data-overlay-dialog=""
    >
      {isOpen && (
        <OverlayControlsContext value={controls}>
          <Layout
            height="fill"
            header={
              <DialogHeader
                title={title}
                {...(subtitle === undefined ? {} : { subtitle })}
                {...(headerEndContent === undefined ? {} : { endContent: headerEndContent })}
                {...(purpose === "required" ? {} : { onOpenChange: handleOpenChange })}
                hasDivider
              />
            }
            {...(footerContent === undefined ? {} : { footer: footerContent })}
          >
            <LayoutContent isScrollable label={contentLabel} padding={4}>
              <Stack gap={3} data-overlay-body="">
                {children}
              </Stack>
            </LayoutContent>
          </Layout>
        </OverlayControlsContext>
      )}
    </Dialog>
  );
}

/**
 * Edge-anchored inspector drawer built on Astryx `Drawer`.
 *
 * Uses `Layout height="fill"` so the header and footer stay pinned while the body region scrolls
 * independently on both desktop and mobile viewports. Shares the same top-most-layer `Escape` and
 * inline dirty-form discard policy as `OverlayDialog`.
 */
export function OverlayDrawer({
  isOpen,
  onOpenChange,
  title,
  subtitle,
  label,
  headerEndContent,
  footer,
  width = "29rem",
  side = "end",
  hasScrim = true,
  purpose = "info",
  isDirty = false,
  discardTitle = "Discard unsaved changes?",
  discardDescription = "Your edits have not been saved yet.",
  keepEditingLabel = "Keep editing",
  discardLabel = "Discard changes",
  contentLabel = "Drawer content",
  children,
}: OverlayDrawerProps) {
  const { controls, isConfirmingDiscard, handleOpenChange, keepEditing, discardAndClose } =
    useOverlayDiscardGuard(isOpen, isDirty, onOpenChange);

  const footerContent = renderOverlayFooter({
    footer,
    isConfirmingDiscard,
    discardTitle,
    discardDescription,
    keepEditingLabel,
    discardLabel,
    onKeepEditing: keepEditing,
    onDiscard: discardAndClose,
  });

  return (
    <Drawer
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      label={label ?? title}
      width={width}
      side={side}
      hasScrim={hasScrim}
      purpose={purpose}
      padding={4}
      data-overlay-drawer=""
    >
      {isOpen && (
        <OverlayControlsContext value={controls}>
          <Layout
            height="fill"
            header={
              <DrawerHeader
                title={title}
                {...(subtitle === undefined ? {} : { subtitle })}
                {...(headerEndContent === undefined ? {} : { endContent: headerEndContent })}
                {...(purpose === "required" ? {} : { onOpenChange: handleOpenChange })}
                hasDivider
              />
            }
            {...(footerContent === undefined ? {} : { footer: footerContent })}
          >
            <LayoutContent isScrollable label={contentLabel} padding={4}>
              <Stack gap={3} data-overlay-body="">
                {children}
              </Stack>
            </LayoutContent>
          </Layout>
        </OverlayControlsContext>
      )}
    </Drawer>
  );
}
