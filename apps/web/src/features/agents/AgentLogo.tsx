import { Center } from "@astryxdesign/core/Center";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { Bot } from "lucide-react";
import { useState } from "react";
import {
  agentLogoAssets,
  agentLogoLabels,
  agentMonogram,
  resolveAgentLogoKey,
} from "./agent-logos.ts";

export type AgentLogoSize = "sm" | "md" | "lg";
export type AgentLogoFallback = "monogram" | "icon";

export type AgentLogoProps = {
  /** Harness identifier or alias (e.g. "claude-code", "codex", "opencode", "antigravity"). */
  harness?: string | null | undefined;
  /** Optional agent display name used for the fallback monogram and default standalone label. */
  name?: string | undefined;
  /** Frame size: "sm" (20px), "md" (24px), or "lg" (32px). Defaults to "md". */
  size?: AgentLogoSize | undefined;
  /**
   * Accessible label for the logo. Pass `""` when rendered adjacent to visible
   * harness/agent text (decorative). When omitted, defaults to the agent name,
   * canonical harness label, raw harness string, or `"Agent"`.
   */
  alt?: string | undefined;
  /**
   * Fallback presentation when the harness is unknown or its logo fails to load.
   * Defaults to a deterministic uppercase monogram (with a `Bot` icon when no
   * alphanumeric label is available).
   */
  fallback?: AgentLogoFallback | undefined;
};

const logoSizePx = {
  sm: 20,
  md: 24,
  lg: 32,
} as const;

const monogramTextSize = {
  sm: "3xs",
  md: "2xs",
  lg: "xsm",
} as const;

const fallbackIconSize = {
  sm: "xsm",
  md: "xsm",
  lg: "sm",
} as const;

/**
 * Rounded-square agent/harness logo inside a contrast-safe light plate so dark
 * SVG marks (`openai.svg`, `opencode.svg`) stay crisp in both Light and Dark
 * modes. Keeps agent identity distinct from circular `HumanAvatar`s (ADR-0013).
 */
export function AgentLogo({
  harness,
  name,
  size = "md",
  alt,
  fallback = "monogram",
}: AgentLogoProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  const key = resolveAgentLogoKey(harness);
  const src = key === null ? null : agentLogoAssets[key];
  const imageFailed = src !== null && failedSrc === src;
  const showFallback = src === null || imageFailed;

  const isDecorative = alt === "";
  const defaultLabel =
    name?.trim() || (key === null ? undefined : agentLogoLabels[key]) || harness?.trim() || "Agent";
  const accessibleLabel = alt !== undefined ? alt : defaultLabel;

  const monogramSource = name?.trim() || harness?.trim() || null;
  const monogram = fallback === "monogram" ? agentMonogram(monogramSource) : null;

  if (showFallback) {
    return (
      <Center
        isInline
        data-agent-logo-frame=""
        data-size={size}
        data-actor-kind="agent"
        data-agent-logo-state="fallback"
        data-agent-logo-fallback-reason={imageFailed ? "error" : "unknown"}
        {...(key === null ? {} : { "data-agent-logo-key": key })}
        {...(isDecorative
          ? { "aria-hidden": "true" }
          : { role: "img", "aria-label": accessibleLabel })}
      >
        {monogram === null ? (
          <Icon icon={Bot} size={fallbackIconSize[size]} color="inherit" />
        ) : (
          <Text
            as="span"
            type="inherit"
            size={monogramTextSize[size]}
            weight="semibold"
            color="inherit"
            aria-hidden="true"
            data-agent-logo-monogram=""
          >
            {monogram}
          </Text>
        )}
      </Center>
    );
  }

  return (
    <Center
      isInline
      data-agent-logo-frame=""
      data-size={size}
      data-actor-kind="agent"
      data-agent-logo-state="logo"
      data-agent-logo-key={key}
      {...(isDecorative ? { "aria-hidden": "true" } : {})}
    >
      <img
        src={src}
        alt={accessibleLabel}
        width={logoSizePx[size]}
        height={logoSizePx[size]}
        decoding="async"
        data-agent-logo-img=""
        data-agent-logo-key={key}
        {...(isDecorative ? { "aria-hidden": "true" } : {})}
        onError={() => setFailedSrc(src)}
      />
    </Center>
  );
}
