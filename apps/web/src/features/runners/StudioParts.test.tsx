import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatUsdMicros } from "../../lib/telemetry.tsx";
import { SessionMetadataCard } from "./StudioParts.tsx";

const number = new Intl.NumberFormat();

const baseProps = {
  agentName: "Claude Code",
  harness: "claude-code",
  model: "claude-sonnet-4",
  effort: null,
  host: undefined,
  runner: undefined,
  branchName: "feat/telemetry",
  dirtyWorktree: false,
  leaseExpiresAt: null,
  sessionStatus: undefined,
  inputTokens: null,
  outputTokens: null,
  costUsdMicros: null,
};

describe("SessionMetadataCard telemetry", () => {
  it("hides telemetry rows when the active session has no reported fields", () => {
    const html = renderToStaticMarkup(<SessionMetadataCard {...baseProps} />);
    expect(html).toContain("Session Metadata");
    expect(html).toContain("Claude Code");
    expect(html).not.toContain("Input tokens");
    expect(html).not.toContain("Output tokens");
    expect(html).not.toContain("Reported cost");
    expect(html).not.toContain("data-studio-meta-telemetry");
  });

  it("renders reported telemetry fields and hides unreported ones", () => {
    const html = renderToStaticMarkup(
      <SessionMetadataCard {...baseProps} inputTokens={1200} costUsdMicros={2_500_000} />,
    );
    expect(html).toContain("data-studio-meta-telemetry");
    expect(html).toContain("Input tokens");
    expect(html).toContain(number.format(1200));
    expect(html).toContain("Reported cost");
    expect(html).toContain(formatUsdMicros(2_500_000));
    expect(html).not.toContain("Output tokens");
    expect(html).not.toContain("data-telemetry-output-tokens");
  });
});
