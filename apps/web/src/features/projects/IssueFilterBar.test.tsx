import type { Issue } from "@orrery/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { IssueFilterBar } from "./IssueFilterBar.tsx";

const humanActor = {
  humanId: "h-1",
  email: "rubi@example.com",
  handle: "rubi",
  displayName: "rubi@example.com",
  avatarUrl: null,
};

const agentActor = {
  agentId: "a-1",
  agentName: "AG",
  ownerDisplayName: "rubi@example.com",
  displayName: "AG",
  avatarUrl: null,
};

const agentIssue: Issue = {
  id: "i-1",
  projectId: "proj-1",
  number: 1,
  identifier: "OJ-1",
  title: "Agent follow-up",
  body: "",
  status: "backlog",
  priority: "medium",
  sortOrder: 1000,
  needsInput: false,
  assignee: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  closedAt: null,
  createdBy: agentActor,
  updatedBy: humanActor,
  fallbackPolicyOverride: null,
  effectiveFallbackPolicy: "require_human",
  parentIssueId: null,
  labels: [],
  blockedByIds: [],
};

function render(agentCreatedOnly: boolean): string {
  return renderToStaticMarkup(
    <IssueFilterBar
      issues={[agentIssue]}
      labels={[]}
      scope="backlog"
      onScopeChange={() => {}}
      filters={[]}
      onFiltersChange={() => {}}
      sort="priority"
      onSortChange={() => {}}
      counts={{ all: 1, backlog: 1, todo: 0, in_progress: 0, review: 0, done: 0, cancelled: 0 }}
      agentCreatedOnly={agentCreatedOnly}
      onAgentCreatedOnlyChange={() => {}}
      agentCreatedCount={1}
      filteredCount={1}
      onReset={() => {}}
    />,
  );
}

describe("IssueFilterBar From agents chip", () => {
  it("renders the From agents quick filter with its count", () => {
    const html = render(false);
    expect(html).toContain("From agents");
    expect(html).toContain('data-issue-source="agents"');
    expect(html).toContain('aria-pressed="false"');
  });

  it("reflects the pressed state", () => {
    const html = render(true);
    expect(html).toContain('aria-pressed="true"');
  });
});
