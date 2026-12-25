import { Text } from "@astryxdesign/core/Text";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { sendBackDialogSubtitle } from "./SendBackDialog.tsx";

describe("sendBackDialogSubtitle", () => {
  it("states that sending back moves the issue to Todo, never In Progress (ADR-0005)", () => {
    const withAgent = sendBackDialogSubtitle("Claude Code");
    expect(withAgent).toContain("Claude Code");
    expect(withAgent).toContain("Todo");
    expect(withAgent.toLowerCase()).not.toContain("in progress");

    const generic = sendBackDialogSubtitle();
    expect(generic).toContain("Todo");
    expect(generic.toLowerCase()).not.toContain("in progress");

    const blank = sendBackDialogSubtitle("   ");
    expect(blank).toBe(generic);
  });

  it("renders cleanly with Astryx Text", () => {
    expect(renderToStaticMarkup(<Text>{sendBackDialogSubtitle("Codex")}</Text>)).toContain(
      "moves back to Todo",
    );
  });
});
