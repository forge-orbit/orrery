import type { ProjectTelemetry } from "@orrery/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatUsdMicros } from "../../lib/telemetry.tsx";
import { ProjectTelemetryStripView } from "./ProjectTelemetryStrip.tsx";

const telemetry: ProjectTelemetry = {
  projectId: "proj-1",
  window: "30d",
  inputTokensSum: 1_500,
  outputTokensSum: 250,
  costUsdMicrosSum: 2_500_000,
  reportedSessionsCount: 3,
  totalSessionsCount: 5,
  sendBackCount: 2,
  retryCount: 4,
};

const noop = () => {};

describe("ProjectTelemetryStripView", () => {
  it("renders — for unreported sums and shows coverage, send-backs, and retries", () => {
    const html = renderToStaticMarkup(
      <ProjectTelemetryStripView
        telemetry={{
          ...telemetry,
          inputTokensSum: null,
          outputTokensSum: null,
          costUsdMicrosSum: null,
          reportedSessionsCount: 0,
          totalSessionsCount: 3,
          sendBackCount: 1,
          retryCount: 2,
        }}
        window="7d"
        onWindowChange={noop}
      />,
    );
    expect(html).toContain("Telemetry");
    expect(html).not.toContain('aria-level="3"');
    expect(html).toContain("0 of 3 sessions reported");
    expect(html).toContain("7d");
    expect(html).toContain("30d");
    expect(html).toContain("All");
    expect(html).toMatch(/data-project-telemetry-value="input-tokens"[^>]*>—</);
    expect(html).toMatch(/data-project-telemetry-value="output-tokens"[^>]*>—</);
    expect(html).toMatch(/data-project-telemetry-value="cost"[^>]*>—</);
    expect(html).toMatch(/data-project-telemetry-value="send-backs"[^>]*>1</);
    expect(html).toMatch(/data-project-telemetry-value="retries"[^>]*>2</);
    expect(html).not.toContain("$0.00");
    expect((html.match(/—/g) ?? []).length).toBe(3);
  });

  it("renders reported sums, cost, and coverage", () => {
    const html = renderToStaticMarkup(
      <ProjectTelemetryStripView telemetry={telemetry} window="30d" onWindowChange={noop} />,
    );
    expect(html).toContain("3 of 5 sessions reported");
    expect(html).toMatch(/data-project-telemetry-value="input-tokens"[^>]*>1,500</);
    expect(html).toMatch(/data-project-telemetry-value="output-tokens"[^>]*>250</);
    expect(html).toContain(formatUsdMicros(2_500_000));
    expect(html).toMatch(/data-project-telemetry-value="send-backs"[^>]*>2</);
    expect(html).toMatch(/data-project-telemetry-value="retries"[^>]*>4</);
  });

  it("shows a loading state and an error banner", () => {
    const loading = renderToStaticMarkup(
      <ProjectTelemetryStripView telemetry={undefined} window="30d" onWindowChange={noop} />,
    );
    expect(loading).toContain("Loading telemetry");
    const failed = renderToStaticMarkup(
      <ProjectTelemetryStripView
        telemetry={undefined}
        window="30d"
        onWindowChange={noop}
        isError
      />,
    );
    expect(failed).toContain("Could not load project telemetry.");
  });
});
