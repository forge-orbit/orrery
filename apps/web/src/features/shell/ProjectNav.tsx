import { SideNavItem } from "@astryxdesign/core/SideNav";
import { Stack } from "@astryxdesign/core/Stack";
import type { Project } from "@orrery/contract";
import { useLocation } from "@tanstack/react-router";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  List,
  SlidersHorizontal,
  SquareKanban,
} from "lucide-react";
import { useState } from "react";

/** One project in the sidebar: a chevron that opens Board, Issues, Knowledge and Settings. */
export function ProjectNav({
  project,
  canSeeSettings,
  onNavigate,
}: {
  project: Project;
  canSeeSettings: boolean;
  onNavigate?: () => void;
}) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const tab = useLocation({
    select: (location): string => {
      const search = location.search as Record<string, unknown>;
      return typeof search.tab === "string" ? search.tab : "";
    },
  });
  const isOnBoard = pathname === `/board/${project.id}`;
  const isOnProject = pathname.startsWith(`/projects/${project.id}`);
  const isCurrent = isOnBoard || isOnProject;
  // Follow the route until the person opens or closes the group themselves.
  const [chosen, setChosen] = useState<boolean>();
  const isOpen = chosen ?? isCurrent;
  const clickProp = onNavigate === undefined ? {} : { onClick: onNavigate };

  return (
    <Stack>
      <SideNavItem
        label={project.name}
        icon={isOpen ? ChevronDown : ChevronRight}
        size="sm"
        aria-expanded={isOpen}
        onClick={() => setChosen(!isOpen)}
      />
      {isOpen && (
        <Stack data-project-links="">
          <SideNavItem
            label="Board"
            icon={SquareKanban}
            href={`/board/${project.id}`}
            isSelected={isOnBoard}
            size="sm"
            {...clickProp}
          />
          <SideNavItem
            label="Issues"
            icon={List}
            href={`/projects/${project.id}`}
            isSelected={isOnProject && tab !== "knowledge" && tab !== "settings"}
            size="sm"
            {...clickProp}
          />
          <SideNavItem
            label="Knowledge"
            icon={BookOpen}
            href={`/projects/${project.id}?tab=knowledge`}
            isSelected={isOnProject && tab === "knowledge"}
            size="sm"
            {...clickProp}
          />
          {canSeeSettings && (
            <SideNavItem
              label="Settings"
              icon={SlidersHorizontal}
              href={`/projects/${project.id}?tab=settings`}
              isSelected={isOnProject && tab === "settings"}
              size="sm"
              {...clickProp}
            />
          )}
        </Stack>
      )}
    </Stack>
  );
}
