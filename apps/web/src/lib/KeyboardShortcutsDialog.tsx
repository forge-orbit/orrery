import { Divider } from "@astryxdesign/core/Divider";
import { Kbd } from "@astryxdesign/core/Kbd";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { OverlayDialog } from "./Overlay.tsx";
import { APP_SHORTCUT_GROUPS, useAppShortcuts } from "./shortcuts.ts";

export interface KeyboardShortcutsDialogProps {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

/**
 * Centered modal listing Orrery's active keyboard shortcuts.
 * Opens on `?` (outside editable controls and open overlays) or via the sidebar trigger.
 */
export function KeyboardShortcutsDialog({ isOpen, onOpenChange }: KeyboardShortcutsDialogProps) {
  useAppShortcuts([
    {
      keys: "?",
      isDisabled: isOpen,
      onPress: () => onOpenChange(true),
    },
  ]);

  return (
    <OverlayDialog
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      purpose="info"
      title="Keyboard shortcuts"
      subtitle="Shortcuts are paused while typing in fields or interacting with dialogs and menus."
      width="30rem"
      maxHeight="80dvh"
      contentLabel="Keyboard shortcuts"
      footer={
        <Stack direction="horizontal" align="center" justify="between" gap={2} width="100%">
          <Text as="span" type="supporting" color="secondary">
            Browser and OS shortcuts are never intercepted.
          </Text>
          <Stack direction="horizontal" align="center" gap={1}>
            <Kbd keys="escape" />
            <Text as="span" type="supporting" color="secondary">
              Close
            </Text>
          </Stack>
        </Stack>
      }
    >
      <Stack gap={4} data-shortcuts-dialog="">
        {APP_SHORTCUT_GROUPS.map((group, groupIndex) => (
          <Stack key={group.heading} gap={2}>
            {groupIndex > 0 && <Divider />}
            <Text as="span" type="supporting" weight="semibold" color="secondary">
              {group.heading.toUpperCase()}
            </Text>
            <Stack gap={0} data-shortcuts-list="">
              {group.entries.map((entry) => (
                <Stack
                  key={`${group.heading}-${entry.keys.join("+")}`}
                  direction="horizontal"
                  align="center"
                  justify="between"
                  gap={3}
                  paddingBlock={2}
                  data-shortcut-row=""
                >
                  <Text as="span" type="body" size="sm" color="primary">
                    {entry.description}
                  </Text>
                  <Stack direction="horizontal" align="center" gap={1} wrap="nowrap">
                    {entry.keys.map((keyCombo) => (
                      <Kbd key={keyCombo} keys={keyCombo} />
                    ))}
                  </Stack>
                </Stack>
              ))}
            </Stack>
          </Stack>
        ))}
      </Stack>
    </OverlayDialog>
  );
}
