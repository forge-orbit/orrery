import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { AgentLogo, type AgentLogoFallback, type AgentLogoSize } from "./AgentLogo.tsx";
import { resolveAgentLogoKey } from "./agent-logos.ts";

export type AgentBadgeProps = {
  /** Harness identifier or alias (e.g. "claude-code", "codex", "opencode"). */
  harness?: string | null | undefined;
  /** Optional agent display name shown as the visible label. */
  name?: string | undefined;
  /** Optional harness version appended when no explicit name is provided. */
  version?: string | null | undefined;
  /** Fallback text when neither name nor harness is present. Defaults to "—". */
  empty?: string | undefined;
  /** Logo frame size. Defaults to "sm" (20px) for inline identity badges. */
  size?: AgentLogoSize | undefined;
  /** Fallback style forwarded to `AgentLogo` when the harness is unknown or fails to load. */
  fallback?: AgentLogoFallback | undefined;
  /** Clamp the agent label to N lines with ellipsis. */
  maxLines?: number | undefined;
};

/**
 * Inline agent identity pairing a decorative `AgentLogo` (`alt=""`) with the
 * visible agent name or harness label.
 */
export function AgentBadge({
  harness,
  name,
  version,
  empty = "—",
  size = "sm",
  fallback = "monogram",
  maxLines,
}: AgentBadgeProps) {
  const trimmedName = name?.trim() ?? "";
  const trimmedHarness = harness?.trim() ?? "";
  const trimmedVersion = version?.trim() ?? "";

  const label =
    trimmedName !== ""
      ? trimmedName
      : trimmedHarness !== ""
        ? trimmedVersion !== ""
          ? `${trimmedHarness} ${trimmedVersion}`
          : trimmedHarness
        : "";

  if (label === "") {
    return (
      <Text as="span" type="inherit" color="inherit">
        {empty}
      </Text>
    );
  }

  const key = resolveAgentLogoKey(harness);

  return (
    <Stack
      as="span"
      direction="horizontal"
      gap={1.5}
      vAlign="center"
      data-agent-badge=""
      data-actor-kind="agent"
      {...(key === null ? {} : { "data-agent-logo-key": key })}
    >
      <AgentLogo harness={harness} name={name} size={size} alt="" fallback={fallback} />
      <Text
        as="span"
        type="inherit"
        color="inherit"
        {...(maxLines === undefined ? {} : { maxLines })}
      >
        {label}
      </Text>
    </Stack>
  );
}
