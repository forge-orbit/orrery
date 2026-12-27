import { Collapsible } from "@astryxdesign/core/Collapsible";
import { SideNavItem } from "@astryxdesign/core/SideNav";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { Project } from "@orrery/contract";
import { useLocation } from "@tanstack/react-router";
import { useState } from "react";

export interface ProjectNavProps {
  project: Project;
  canSeeSettings: boolean;
  defaultOpen?: boolean;
  onNavigate?: () => void;
}

export function ProjectNav({
  project,
  canSeeSettings,
  defaultOpen = false,
  onNavigate,
}: ProjectNavProps) {
  const location = useLocation();
  const pathname = location.pathname;
  const search = location.search;

  const isBoard = pathname === `/board/${project.id}`;
  const isProject = pathname === `/projects/${project.id}`;
  const isKnowledge = isProject && search.tab === "knowledge";
  const isSettings = isProject && search.tab === "settings";
  const isIssues = isProject && (search.tab === undefined || search.tab === "issues");
  const isProjectActive =
    isBoard ||
    isProject ||
    pathname.startsWith(`/projects/${project.id}/`) ||
    pathname === `/history/project/${project.id}` ||
    pathname === `/trash/${project.id}`;

  const [isOpen, setIsOpen] = useState(defaultOpen || isProjectActive);
  const clickProp = onNavigate === undefined ? {} : { onClick: onNavigate };
  const hasActiveAgent = project.activeAgentCount > 0;

  return (
    <Stack gap={0} data-project-nav={project.id}>
      <Collapsible
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        trigger={
          <Stack
            direction="horizontal"
            align="center"
            gap={1.5}
            width="100%"
            paddingBlock={0.5}
            paddingInline={0}
            data-project-nav-trigger=""
            data-active={isProjectActive ? "true" : "false"}
          >
            <Stack
              as="span"
              data-project-nav-dot={hasActiveAgent ? "active" : "idle"}
              aria-hidden="true"
            />
            <Text
              as="span"
              type="body"
              size="sm"
              weight={isProjectActive ? "semibold" : "medium"}
              color={isProjectActive ? "primary" : "secondary"}
              maxLines={1}
            >
              {project.name}
            </Text>
            {hasActiveAgent && (
              <Text
                as="span"
                type="supporting"
                weight="medium"
                data-sidebar-agent-pill="agent"
                aria-label={`${project.activeAgentCount} active ${project.activeAgentCount === 1 ? "agent" : "agents"}`}
              >
                {`${project.activeAgentCount} active`}
              </Text>
            )}
          </Stack>
        }
      >
        <Stack gap={0} paddingInlineStart={4} data-project-nav-children="">
          <SideNavItem
            label="Board"
            href={`/board/${project.id}`}
            isSelected={isBoard}
            size="sm"
            {...clickProp}
          />
          <SideNavItem
            label="Issues"
            href={`/projects/${project.id}`}
            isSelected={isIssues}
            size="sm"
            {...clickProp}
          />
          <SideNavItem
            label="Knowledge"
            href={`/projects/${project.id}?tab=knowledge`}
            isSelected={isKnowledge}
            size="sm"
            {...clickProp}
          />
          {canSeeSettings && (
            <SideNavItem
              label="Settings"
              href={`/projects/${project.id}?tab=settings`}
              isSelected={isSettings}
              size="sm"
              {...clickProp}
            />
          )}
        </Stack>
      </Collapsible>
    </Stack>
  );
}
