import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_INTAKE_LABELS, AgentIntakeControl } from "./AgentIntakeControl.tsx";

const viewport = vi.hoisted(() => ({ isCompact: false }));

vi.mock("@astryxdesign/core/hooks", () => ({
  useMediaQuery: () => viewport.isCompact,
}));

describe("AgentIntakeControl", () => {
  beforeEach(() => {
    viewport.isCompact = false;
  });

  it("offers the two Agent intake modes with the ticket labels", () => {
    expect(AGENT_INTAKE_LABELS).toEqual({
      backlog: "Stage in Backlog for triage",
      todo: "Ready in Todo",
    });

    const html = renderToStaticMarkup(<AgentIntakeControl value="backlog" onChange={() => {}} />);
    expect(html).toContain("Stage in Backlog for triage");
    expect(html).toContain("Ready in Todo");
    expect(html).toContain("Agent intake status");
  });

  it("marks the selected mode", () => {
    const backlogHtml = renderToStaticMarkup(
      <AgentIntakeControl value="backlog" onChange={() => {}} />,
    );
    const todoHtml = renderToStaticMarkup(<AgentIntakeControl value="todo" onChange={() => {}} />);
    expect(backlogHtml).not.toBe(todoHtml);
  });

  it("uses a full-width Selector below 48rem so long labels do not truncate", () => {
    viewport.isCompact = true;
    const html = renderToStaticMarkup(<AgentIntakeControl value="backlog" onChange={() => {}} />);
    expect(html).toContain("Agent intake status");
    expect(html).toContain("Stage in Backlog for triage");
    expect(html).not.toContain('role="radiogroup"');
  });
});
