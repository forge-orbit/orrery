import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AGENT_INTAKE_LABELS, AgentIntakeControl } from "./AgentIntakeControl.tsx";

describe("AgentIntakeControl", () => {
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
});
