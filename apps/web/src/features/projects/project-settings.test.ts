import { describe, expect, it } from "vitest";
import { projectSettingsKey } from "./project-settings.ts";

const project = {
  name: "Orrery",
  description: "Planning workspace",
  fallbackPolicy: "require_human" as const,
  agentIntakeStatus: "backlog" as const,
};

describe("projectSettingsKey", () => {
  it("keeps the same key when Agent intake toggles so unsaved name/description drafts survive", () => {
    expect(projectSettingsKey({ ...project, agentIntakeStatus: "todo" })).toBe(
      projectSettingsKey(project),
    );
  });

  it("keeps the same key when the fallback policy is toggled", () => {
    expect(projectSettingsKey({ ...project, fallbackPolicy: "fallback_allowed" })).toBe(
      projectSettingsKey(project),
    );
  });

  it("changes when saved name or description fields change so the form resyncs", () => {
    expect(projectSettingsKey({ ...project, name: "Renamed" })).not.toBe(
      projectSettingsKey(project),
    );
    expect(projectSettingsKey({ ...project, description: "Updated" })).not.toBe(
      projectSettingsKey(project),
    );
  });
});
