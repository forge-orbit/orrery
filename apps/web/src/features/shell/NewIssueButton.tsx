import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { Plus } from "lucide-react";
import { useAllProjects } from "./useAllProjects.ts";

/** "New issue" from anywhere: straight to the form with one project, a project picker with more. */
export function NewIssueButton({
  label = "New issue",
  variant = "primary",
  hasIcon = true,
}: {
  label?: string;
  variant?: "primary" | "secondary";
  hasIcon?: boolean;
}) {
  const { projects } = useAllProjects();
  const writable = projects.filter((project) => project.accessLevel !== "read");
  const icon = hasIcon ? <Icon icon={Plus} /> : undefined;
  const [only] = writable;

  if (only === undefined) return undefined;
  if (writable.length === 1) {
    return (
      <Button
        variant={variant}
        label={label}
        icon={icon}
        href={`/projects/${only.id}/issues/new`}
        data-new-issue=""
      />
    );
  }
  return (
    <DropdownMenu
      hasChevron={false}
      menuWidth={232}
      items={[
        {
          type: "section",
          title: "Which project?",
          items: writable.map((project) => ({
            id: project.id,
            label: project.name,
            href: `/projects/${project.id}/issues/new`,
          })),
        },
      ]}
      button={{ label, variant, icon, "data-new-issue": "" }}
    />
  );
}
