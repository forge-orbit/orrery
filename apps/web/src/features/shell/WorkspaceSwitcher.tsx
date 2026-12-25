import { Avatar } from "@astryxdesign/core/Avatar";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu, type DropdownMenuOption } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { Stack } from "@astryxdesign/core/Stack";
import type { Workspace } from "@orrery/contract";
import { Building2, Check, ChevronsUpDown, LayoutGrid, User } from "lucide-react";
import { formatWorkspaceCounts } from "./workspace-format.ts";
import { writeLastWorkspaceId } from "./workspace-resolution.ts";

export interface WorkspaceSwitcherProps {
  workspaces: readonly Workspace[];
  activeWorkspace: Workspace | null;
  onSelectWorkspace?: (workspace: Workspace) => void;
  onNavigate?: () => void;
}

export function WorkspaceSwitcher({
  workspaces,
  activeWorkspace,
  onSelectWorkspace,
  onNavigate,
}: WorkspaceSwitcherProps) {
  const items: DropdownMenuOption[] = [
    {
      type: "section",
      title: "Switch workspace",
      items: workspaces.map((workspace) => ({
        id: workspace.id,
        label: workspace.name,
        description: `${workspace.kind === "personal" ? "Personal" : "Shared"} · ${formatWorkspaceCounts(workspace)}`,
        icon: workspace.kind === "personal" ? User : Building2,
        href: `/workspaces/${workspace.id}`,
        endContent:
          workspace.id === activeWorkspace?.id ? (
            <Stack as="span" data-workspace-switcher-active="">
              <Icon icon={Check} size="xsm" color="inherit" aria-hidden="true" />
            </Stack>
          ) : undefined,
        onClick: () => {
          writeLastWorkspaceId(workspace.id);
          onSelectWorkspace?.(workspace);
          onNavigate?.();
        },
      })),
    },
    { type: "divider" },
    {
      id: "all-workspaces",
      label: "All workspaces",
      description: "Directory & create workspace",
      icon: LayoutGrid,
      href: "/",
      onClick: () => {
        onNavigate?.();
      },
    },
  ];

  const triggerLabel = activeWorkspace?.name ?? "Workspaces";

  return (
    <Stack gap={0.5} width="100%" data-workspace-switcher="">
      <DropdownMenu
        hasChevron={false}
        menuWidth={272}
        items={items}
        renderTrigger={(triggerProps) => (
          <Button
            {...triggerProps}
            type="button"
            variant="secondary"
            size="sm"
            width="100%"
            label={triggerLabel}
            icon={<Avatar name={triggerLabel} shape="rounded" size="xsm" tooltip={false} />}
            endContent={
              <Icon icon={ChevronsUpDown} size="xsm" color="secondary" aria-hidden="true" />
            }
            data-workspace-switcher-trigger=""
          />
        )}
      />
    </Stack>
  );
}
