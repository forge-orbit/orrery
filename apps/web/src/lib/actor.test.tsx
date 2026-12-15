import type { Actor } from "@orrery/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ActorAvatar } from "./actor.tsx";

describe("ActorAvatar", () => {
  it("dispatches a mixed Actor union to HumanAvatar or AgentAvatar", () => {
    const human: Actor = {
      humanId: "human-1",
      displayName: "Ada Human",
      avatarUrl: null,
    };
    const agent: Actor = {
      agentId: "agent-1",
      displayName: "Ada Agent",
      avatarUrl: null,
    };

    expect(renderToStaticMarkup(<ActorAvatar actor={human} />)).toContain(
      'data-avatar-name="Ada Human"',
    );
    const agentHtml = renderToStaticMarkup(<ActorAvatar actor={agent} />);
    expect(agentHtml).toContain('aria-label="Ada Agent"');
    expect(agentHtml).not.toContain("data-avatar-name");
  });
});
