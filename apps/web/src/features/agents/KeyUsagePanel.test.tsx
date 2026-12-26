import type {
  AgentKey,
  AgentKeyQuota,
  AgentKeyRequest,
  AgentKeyRequestFilter,
} from "@orrery/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { KeyDetailDrawerBody, KeyUsagePanel } from "./KeyUsagePanel.tsx";

const noop = () => {};

const baseQuota: AgentKeyQuota = {
  general: { limit: 120, remaining: 118, resetAt: 1_800_000_000, throttledLastHour: false },
  sessionSafety: { limit: 30, remaining: 30, resetAt: 1_800_000_000, throttledLastHour: false },
};

const requests: AgentKeyRequest[] = [
  {
    id: "req-1",
    keyId: "key-1",
    agentId: "agent-1",
    workspaceId: "ws-1",
    transport: "rest",
    operation: "GET /api/agents/me",
    kind: "read",
    statusCode: 200,
    errorCode: null,
    durationMs: 42,
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  },
  {
    id: "req-2",
    keyId: "key-1",
    agentId: "agent-1",
    workspaceId: "ws-1",
    transport: "mcp",
    operation: "renew_claim",
    kind: "write",
    statusCode: 429,
    errorCode: "api_key_rate_limited",
    durationMs: 1_500,
    createdAt: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
  },
];

function renderPanel(
  overrides: {
    quota?: AgentKeyQuota | undefined;
    requests?: readonly AgentKeyRequest[];
    filter?: AgentKeyRequestFilter;
    nextCursor?: string | null;
    isLoading?: boolean;
    isLoadingMore?: boolean;
    error?: string | undefined;
  } = {},
) {
  return renderToStaticMarkup(
    <KeyUsagePanel
      quota={"quota" in overrides ? overrides.quota : baseQuota}
      requests={overrides.requests ?? requests}
      filter={overrides.filter ?? "all"}
      onFilterChange={noop}
      nextCursor={overrides.nextCursor ?? null}
      onLoadMore={noop}
      isLoading={overrides.isLoading ?? false}
      isLoadingMore={overrides.isLoadingMore ?? false}
      error={overrides.error}
    />,
  );
}

describe("KeyUsagePanel", () => {
  it("renders the Usage & Requests heading, general quota bar, and filter choices", () => {
    const html = renderPanel();
    expect(html).toContain("Usage &amp; Requests");
    expect(html).toContain("General");
    expect(html).toContain("2/120 req/min");
    expect(html).toContain('aria-valuenow="2"');
    expect(html).toContain('aria-valuetext="2/120 req/min"');
    expect(html).toContain("All");
    expect(html).toContain("Errors &amp; rate limits");
    expect(html).toContain("Writes");
    expect(html).toContain("Resets at");
    expect(html).not.toContain("Session safety");
  });

  it("shows the Session safety lane only when it has usage or was throttled", () => {
    const safetyUsed = renderPanel({
      quota: {
        ...baseQuota,
        sessionSafety: { ...baseQuota.sessionSafety, remaining: 29 },
      },
    });
    expect(safetyUsed).toContain("Session safety");
    expect(safetyUsed).toContain("1/30 req/min");

    const safetyThrottled = renderPanel({
      quota: {
        ...baseQuota,
        sessionSafety: { ...baseQuota.sessionSafety, throttledLastHour: true },
      },
    });
    expect(safetyThrottled).toContain("Session safety");
    expect(safetyThrottled).toContain("Throttled in last hour");
  });

  it("renders a warning badge and warning quota variant when throttledLastHour is true", () => {
    const html = renderPanel({
      quota: {
        ...baseQuota,
        general: { ...baseQuota.general, remaining: 0, throttledLastHour: true },
      },
    });
    expect(html).toContain('data-quota-throttled=""');
    expect(html).toContain("Throttled in last hour");
    expect(html).toContain("120/120 req/min");
    expect(html).not.toMatch(/(?:^|[^\d])0\/120 req\/min/);
  });

  it("renders operation, transport, status pill, error code, duration, and relative time", () => {
    const html = renderPanel();
    expect(html).toContain("GET /api/agents/me");
    expect(html).toContain("renew_claim");
    expect(html).toContain(">REST<");
    expect(html).toContain(">MCP<");
    expect(html).toContain(">200<");
    expect(html).toContain(">429<");
    expect(html).toContain("api_key_rate_limited");
    expect(html).toContain("42 ms");
    expect(html).toContain("1.5 s");
    expect(html).toMatch(/\d+h ago/);
  });

  it("renders filter-specific empty states", () => {
    expect(renderPanel({ requests: [] })).toContain("No request activity yet");
    expect(renderPanel({ requests: [], filter: "errors" })).toContain("No errors or rate limits");
    expect(renderPanel({ requests: [], filter: "writes" })).toContain("No write requests");
  });

  it("renders a loading state and an error banner", () => {
    const loading = renderPanel({ requests: [], isLoading: true });
    expect(loading).toContain("Loading request activity");
    expect(loading).toContain('data-usage-loading=""');

    const failed = renderPanel({ requests: [], error: "Something went wrong." });
    expect(failed).toContain("Could not load request activity");
    expect(failed).toContain("Something went wrong.");
  });

  it("renders a load-more action only when nextCursor is present", () => {
    expect(renderPanel({ nextCursor: null })).not.toContain("Load more");
    expect(renderPanel({ nextCursor: "cursor-2" })).toContain("Load more");
  });

  it("renders key summary details in the drawer body", () => {
    const agentKey: AgentKey = {
      id: "key-1",
      agentId: "agent-1",
      agentName: "Build Bot",
      workspaceId: "ws-1",
      createdByHumanId: "human-1",
      validity: "90",
      keyHint: "orr_ak_abc123...",
      createdAt: new Date().toISOString(),
      expiresAt: null,
      revokedAt: null,
      revokedByHumanId: null,
      replacesKeyId: null,
      projects: [{ projectId: "p-1", projectName: "Orrery", level: "contribute" }],
    };
    const html = renderToStaticMarkup(
      <KeyDetailDrawerBody
        agentKey={agentKey}
        quota={baseQuota}
        requests={requests}
        filter="all"
        onFilterChange={noop}
        nextCursor={null}
        onLoadMore={noop}
        isLoading={false}
        isLoadingMore={false}
      />,
    );
    expect(html).toContain("Build Bot");
    expect(html).toContain("orr_ak_abc123...");
    expect(html).toContain("Orrery · contribute");
    expect(html).toContain("Usage &amp; Requests");
    expect(html).toContain("2/120 req/min");
  });
});
