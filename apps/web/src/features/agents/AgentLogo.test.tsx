import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentBadge,
  AgentLogo,
  agentLogoAssets,
  agentLogoLabels,
  agentMonogram,
  resolveAgentLogoKey,
  type AgentLogoKey,
} from "./index.ts";

// Allows driving AgentLogo's real useState + img.onError handler without jsdom.
let useStateOverride: ((initial: unknown) => [unknown, (next: unknown) => void]) | null = null;

vi.mock("react", async () => {
  const actual = await vi.importActual<{
    useState: (initial: unknown) => [unknown, (next: unknown) => void];
  }>("react");
  return {
    ...actual,
    useState: (initial: unknown) =>
      useStateOverride ? useStateOverride(initial) : actual.useState(initial),
  };
});

afterEach(() => {
  useStateOverride = null;
});

const allLogoKeys: readonly AgentLogoKey[] = [
  "antigravity",
  "claudecode",
  "claude",
  "codex",
  "cursor",
  "deepseek",
  "devin",
  "gemini",
  "hermes",
  "openai",
  "opencode",
  "pi",
  "zhipu",
];

describe("resolveAgentLogoKey", () => {
  it("maps all 13 bundled harnesses and common aliases", () => {
    expect(resolveAgentLogoKey("antigravity")).toBe("antigravity");
    expect(resolveAgentLogoKey("acp-antigravity-acp")).toBe("antigravity");
    expect(resolveAgentLogoKey("google-antigravity")).toBe("antigravity");
    expect(resolveAgentLogoKey("agy")).toBe("antigravity");

    expect(resolveAgentLogoKey("claudecode")).toBe("claudecode");
    expect(resolveAgentLogoKey("claude-code")).toBe("claudecode");
    expect(resolveAgentLogoKey("Claude Code")).toBe("claudecode");
    expect(resolveAgentLogoKey("claude_code")).toBe("claudecode");
    expect(resolveAgentLogoKey("acp-claude-code")).toBe("claudecode");

    expect(resolveAgentLogoKey("claude")).toBe("claude");
    expect(resolveAgentLogoKey("anthropic")).toBe("claude");
    expect(resolveAgentLogoKey("anthropic-claude")).toBe("claude");

    expect(resolveAgentLogoKey("codex")).toBe("codex");
    expect(resolveAgentLogoKey("Codex")).toBe("codex");
    expect(resolveAgentLogoKey("codex-cli")).toBe("codex");
    expect(resolveAgentLogoKey("openai-codex")).toBe("codex");
    expect(resolveAgentLogoKey("openai_codex")).toBe("codex");

    expect(resolveAgentLogoKey("deepseek")).toBe("deepseek");
    expect(resolveAgentLogoKey("deep-seek")).toBe("deepseek");
    expect(resolveAgentLogoKey("deepseek-r1")).toBe("deepseek");

    expect(resolveAgentLogoKey("gemini")).toBe("gemini");
    expect(resolveAgentLogoKey("google-gemini")).toBe("gemini");
    expect(resolveAgentLogoKey("gemini-cli")).toBe("gemini");

    expect(resolveAgentLogoKey("openai")).toBe("openai");
    expect(resolveAgentLogoKey("openai-agents")).toBe("openai");

    expect(resolveAgentLogoKey("opencode")).toBe("opencode");
    expect(resolveAgentLogoKey("open-code")).toBe("opencode");
    expect(resolveAgentLogoKey("acp-opencode")).toBe("opencode");

    expect(resolveAgentLogoKey("cursor")).toBe("cursor");
    expect(resolveAgentLogoKey("cursor-agent")).toBe("cursor");
    expect(resolveAgentLogoKey("grok-build")).toBe("cursor");

    expect(resolveAgentLogoKey("devin")).toBe("devin");
    expect(resolveAgentLogoKey("devin-cloud")).toBe("devin");
    expect(resolveAgentLogoKey("devin-local")).toBe("devin");
    expect(resolveAgentLogoKey("windsurf")).toBe("devin");

    expect(resolveAgentLogoKey("hermes")).toBe("hermes");
    expect(resolveAgentLogoKey("hermes-agent")).toBe("hermes");

    expect(resolveAgentLogoKey("pi")).toBe("pi");
    expect(resolveAgentLogoKey("pi-coding-agent")).toBe("pi");

    expect(resolveAgentLogoKey("zhipu")).toBe("zhipu");
    expect(resolveAgentLogoKey("zhipu-ai")).toBe("zhipu");
    expect(resolveAgentLogoKey("zhipuai")).toBe("zhipu");
    expect(resolveAgentLogoKey("glm-4")).toBe("zhipu");
    expect(resolveAgentLogoKey("chatglm")).toBe("zhipu");
  });

  it("returns null for unknown, empty, or partial-prefix harness strings", () => {
    expect(resolveAgentLogoKey(null)).toBeNull();
    expect(resolveAgentLogoKey(undefined)).toBeNull();
    expect(resolveAgentLogoKey("")).toBeNull();
    expect(resolveAgentLogoKey("   ")).toBeNull();
    expect(resolveAgentLogoKey("unknown-runner")).toBeNull();
    expect(resolveAgentLogoKey("codexia")).toBeNull();
    expect(resolveAgentLogoKey("pipeline")).toBeNull();
    expect(resolveAgentLogoKey("cursorial")).toBeNull();
    expect(resolveAgentLogoKey("e2e")).toBeNull();
  });
});

describe("agentMonogram", () => {
  it("computes deterministic uppercase 1-2 character monograms", () => {
    expect(agentMonogram("custom-bot")).toBe("CB");
    expect(agentMonogram("Ada Runner")).toBe("AR");
    expect(agentMonogram("my_local_agent")).toBe("ML");
    expect(agentMonogram("hermes")).toBe("HE");
    expect(agentMonogram("x")).toBe("X");
    expect(agentMonogram("   ")).toBeNull();
    expect(agentMonogram("---")).toBeNull();
    expect(agentMonogram(null)).toBeNull();
  });
});

const inlineSvgTag = ["<", "svg"].join("");

describe("AgentLogo", () => {
  it("renders all 13 bundled SVG assets as static <img> tags with zero inline SVG", () => {
    expect(Object.keys(agentLogoAssets).toSorted()).toEqual([...allLogoKeys].toSorted());

    for (const key of allLogoKeys) {
      const html = renderToStaticMarkup(<AgentLogo harness={key} />);
      expect(html).toContain('data-agent-logo-frame=""');
      expect(html).toContain('data-actor-kind="agent"');
      expect(html).toContain('data-agent-logo-state="logo"');
      expect(html).toContain(`data-agent-logo-key="${key}"`);
      expect(html).toContain("<img ");
      expect(html).toContain(`alt="${agentLogoLabels[key]}"`);
      expect(html).not.toContain(inlineSvgTag);
      expect(agentLogoAssets[key].length).toBeGreaterThan(0);
    }
  });

  it("supports decorative alt='' and explicit standalone alt text", () => {
    const decorative = renderToStaticMarkup(<AgentLogo harness="openai" alt="" />);
    expect(decorative).toContain('alt=""');
    expect(decorative).toContain('aria-hidden="true"');
    expect(decorative).not.toContain('role="img"');

    const standalone = renderToStaticMarkup(
      <AgentLogo harness="opencode" alt="OpenCode runner" size="lg" />,
    );
    expect(standalone).toContain('alt="OpenCode runner"');
    expect(standalone).toContain('data-size="lg"');
    expect(standalone).not.toContain('aria-hidden="true"');
  });

  it("renders deterministic monochrome monogram or icon fallback for unknown harnesses", () => {
    const monogram = renderToStaticMarkup(<AgentLogo harness="custom-bot" />);
    expect(monogram).toContain('data-agent-logo-state="fallback"');
    expect(monogram).toContain('data-agent-logo-fallback-reason="unknown"');
    expect(monogram).toContain('data-agent-logo-monogram=""');
    expect(monogram).toContain('role="img"');
    expect(monogram).toContain('aria-label="custom-bot"');
    expect(monogram).toContain(">CB</");
    expect(monogram).not.toContain("<img ");

    const decorativeFallback = renderToStaticMarkup(
      <AgentLogo harness="custom-bot" name="My Agent" alt="" />,
    );
    expect(decorativeFallback).toContain('aria-hidden="true"');
    expect(decorativeFallback).not.toContain('role="img"');
    expect(decorativeFallback).toContain(">MA</");

    const explicitIconFallback = renderToStaticMarkup(
      <AgentLogo harness="custom-bot" alt="Custom agent" fallback="icon" />,
    );
    expect(explicitIconFallback).toContain('data-agent-logo-state="fallback"');
    expect(explicitIconFallback).toContain('role="img"');
    expect(explicitIconFallback).toContain('aria-label="Custom agent"');
    expect(explicitIconFallback).not.toContain("data-agent-logo-monogram");

    const emptyFallback = renderToStaticMarkup(<AgentLogo />);
    expect(emptyFallback).toContain('data-agent-logo-state="fallback"');
    expect(emptyFallback).toContain('aria-label="Agent"');
    expect(emptyFallback).not.toContain("data-agent-logo-monogram");
  });

  it("falls back cleanly on image onError and resets when harness src changes", () => {
    let failedSrc: unknown = null;
    useStateOverride = () => [
      failedSrc,
      (next: unknown) => {
        failedSrc = next;
      },
    ];

    const initialElement = AgentLogo({ harness: "openai", alt: "OpenAI agent" }) as ReactElement<{
      children: ReactElement<{ src: string; onError: () => void }>;
    }>;
    const imgElement = initialElement.props.children;
    expect(imgElement.type).toBe("img");
    expect(imgElement.props.src).toBe(agentLogoAssets.openai);

    // Simulate failed image load.
    imgElement.props.onError();
    expect(failedSrc).toBe(agentLogoAssets.openai);

    const erroredHtml = renderToStaticMarkup(<AgentLogo harness="openai" alt="OpenAI agent" />);
    expect(erroredHtml).toContain('data-agent-logo-state="fallback"');
    expect(erroredHtml).toContain('data-agent-logo-fallback-reason="error"');
    expect(erroredHtml).toContain('aria-label="OpenAI agent"');
    expect(erroredHtml).toContain(">OP</");
    expect(erroredHtml).not.toContain("<img ");

    // Switching to a different harness URL resets naturally without useEffect.
    const recoveredHtml = renderToStaticMarkup(<AgentLogo harness="opencode" alt="opencode" />);
    expect(recoveredHtml).toContain('data-agent-logo-state="logo"');
    expect(recoveredHtml).toContain('data-agent-logo-key="opencode"');
    expect(recoveredHtml).toContain("<img ");
  });
});

describe("AgentBadge", () => {
  it("pairs a decorative logo with the visible name or harness label", () => {
    const withName = renderToStaticMarkup(<AgentBadge harness="claude-code" name="Ada Runner" />);
    expect(withName).toContain('data-agent-badge=""');
    expect(withName).toContain('data-actor-kind="agent"');
    expect(withName).toContain('data-agent-logo-key="claudecode"');
    expect(withName).toContain('alt=""');
    expect(withName).toContain('aria-hidden="true"');
    expect(withName).toContain(">Ada Runner</");

    const withVersion = renderToStaticMarkup(<AgentBadge harness="codex" version="0.171.0" />);
    expect(withVersion).toContain('data-agent-logo-key="codex"');
    expect(withVersion).toContain('alt=""');
    expect(withVersion).toContain(">codex 0.171.0</");
  });

  it("renders fallback monogram for unknown harnesses and empty text when unset", () => {
    const unknown = renderToStaticMarkup(<AgentBadge harness="my-runner" />);
    expect(unknown).toContain('data-agent-logo-state="fallback"');
    expect(unknown).toContain(">MR</");
    expect(unknown).toContain(">my-runner</");

    const empty = renderToStaticMarkup(<AgentBadge harness={null} empty="None" />);
    expect(empty).toContain(">None</");
    expect(empty).not.toContain("data-agent-logo-frame");
  });
});
