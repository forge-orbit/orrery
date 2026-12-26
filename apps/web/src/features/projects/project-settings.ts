import type { Project } from "@orrery/contract";

/**
 * React key for `ProjectSettings`. Auto-saving controls such as Agent intake must not
 * change this key, otherwise toggling them remounts the form and drops unsaved drafts
 * (and focus) from the name, description, and fallback policy fields.
 */
export function projectSettingsKey(
  project: Pick<Project, "name" | "description" | "fallbackPolicy" | "agentIntakeStatus">,
): string {
  return `${project.name}:${project.description}`;
}
