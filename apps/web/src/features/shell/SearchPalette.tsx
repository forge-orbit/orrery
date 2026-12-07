import { Button } from "@astryxdesign/core/Button";
import { CommandPalette } from "@astryxdesign/core/CommandPalette";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { useHotkeys } from "@astryxdesign/core/hooks";
import { createStaticSource } from "@astryxdesign/core/Typeahead";
import { useNavigate } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useState } from "react";
import type { ProjectIssue } from "./useAllProjects.ts";

const PAGES = [
  { path: "/my-work", label: "My work" },
  { path: "/inbox", label: "Inbox" },
  { path: "/review", label: "Review queue" },
  { path: "/notifications", label: "Notifications" },
];

/** "Search or jump to": pages, projects and issues, also opened with Cmd or Ctrl + K. */
export function SearchPalette({ issues }: { issues: ProjectIssue[] }) {
  const navigate = useNavigate();
  const [isOpen, setIsOpen] = useState(false);

  useHotkeys([
    {
      keys: "mod+k",
      allowInInputs: true,
      onPress: (event) => {
        event.preventDefault();
        setIsOpen((open) => !open);
      },
    },
  ]);

  const projects = [...new Map(issues.map((item) => [item.project.id, item.project])).values()];
  const source = createStaticSource([
    ...PAGES.map((page) => ({
      id: page.path,
      label: page.label,
      auxiliaryData: { group: "Jump to" },
    })),
    ...projects.map((project) => ({
      id: `/board/${project.id}`,
      label: `${project.name} board`,
      auxiliaryData: { group: "Projects" },
    })),
    ...issues.map(({ issue }) => ({
      id: `/issues/${issue.id}`,
      label: `${issue.identifier} · ${issue.title}`,
      auxiliaryData: { group: "Issues" },
    })),
  ]);

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        label="Search or jump to"
        icon={<Icon icon={Search} />}
        endContent={
          <Text type="supporting" color="secondary">
            Cmd K
          </Text>
        }
        data-sidebar-search=""
        onClick={() => setIsOpen(true)}
      />
      {isOpen && (
        <CommandPalette
          isOpen
          onOpenChange={setIsOpen}
          label="Search or jump to"
          searchSource={source}
          onValueChange={(path) => {
            setIsOpen(false);
            void navigate({ href: path });
          }}
        />
      )}
    </>
  );
}
