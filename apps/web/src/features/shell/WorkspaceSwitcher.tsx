import { DropdownMenu, type DropdownMenuOption } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { Stack } from "@astryxdesign/core/Stack";
import type { Workspace } from "@orrery/contract";
import { useLocation } from "@tanstack/react-router";
import { ChevronsUpDown } from "lucide-react";

/** The sidebar header: which workspace you are in, and the way to the others. */
export function WorkspaceSwitcher({
  workspaces,
  isAdmin,
}: {
  workspaces: Workspace[];
  isAdmin: boolean;
}) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const current =
    workspaces.find((workspace) => pathname === `/workspaces/${workspace.id}`) ??
    workspaces.find((workspace) => workspace.kind !== "personal") ??
    workspaces[0];

  const items: DropdownMenuOption[] = [
    {
      type: "section",
      title: "Your workspaces",
      items: workspaces.map((workspace) => ({
        id: workspace.id,
        label: workspace.name,
        href: `/workspaces/${workspace.id}`,
      })),
    },
    { type: "divider" },
    { label: "All workspaces", href: "/" },
  ];
  if (isAdmin) {
    items.push({
      type: "section",
      title: "Admin",
      items: [
        { label: "SMTP settings", href: "/settings/smtp" },
        { label: "Installation history", href: "/history/installation" },
      ],
    });
  }

  return (
    <Stack direction="horizontal" gap={1} vAlign="center" data-workspace-switcher="">
      <Stack data-workspace-mark="" aria-hidden="true" />
      <DropdownMenu
        hasChevron={false}
        menuWidth={232}
        items={items}
        button={{
          label: current?.name ?? "Orrery",
          variant: "ghost",
          size: "sm",
          endContent: <Icon icon={ChevronsUpDown} size="xsm" />,
        }}
      />
    </Stack>
  );
}
