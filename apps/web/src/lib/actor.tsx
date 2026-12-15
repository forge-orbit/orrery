import type { Actor } from "@orrery/contract";
import { HumanAvatar } from "./avatar.tsx";
import { AgentAvatar } from "./harness.tsx";

/** Render the avatar for a mixed Human-or-Agent actor union. */
export function ActorAvatar({ actor }: { actor: Actor }) {
  if (actor.agentId != null) return <AgentAvatar name={actor.displayName} size={16} />;
  return (
    <HumanAvatar name={actor.displayName} avatarUrl={actor.avatarUrl} size="xsm" tooltip={false} />
  );
}
