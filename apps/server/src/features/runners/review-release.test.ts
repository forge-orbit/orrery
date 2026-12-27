/**
 * #415: inspection release checks. The production gate-open path (no
 * integration-only review seed) publishes reports, then retention follows the
 * issue through Trash, restore, purge and workspace deletion. The release
 * protocol is advertised on health for the all-instance release check.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DispatchAcceptance,
  ReviewPreflight,
  ReviewTargetConfirmation,
  type HarnessCatalog,
} from "@orrery/contract";
import { reviewAttemptTerminations, reviewCheckReports, reviewReports } from "../../db/schema.ts";
import { field, LiveRunnerWorld, str, type LiveEnrollment } from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let enrollment: LiveEnrollment;
let runnerId: string;
let harnessId: string;
const modelId = "release-model";
const baseSha = "1".repeat(40);
const headSha = "2".repeat(40);

function reviewCatalog(): HarnessCatalog {
  const probedAt = new Date().toISOString();
  return {
    probedAt,
    reviewSupport: {
      version: 1,
      targetResolution: { version: 1, supported: true },
    },
    harnesses: [
      {
        id: harnessId,
        displayName: "Release review stub",
        defaultModel: modelId,
        models: [{ id: modelId, reasoningDiscovery: "known", supportedEfforts: ["low"] }],
        probedAt,
        reviewSupport: {
          version: 1,
          inspection: {
            version: 1,
            supported: true,
            mode: "tool_only",
            backend: "bubblewrap",
            network: "isolated",
            denialVerified: true,
          },
        },
      },
    ],
  };
}

interface SharedProject {
  readonly workspaceId: string;
  readonly projectId: string;
}

async function createSharedProject(tag: string): Promise<SharedProject> {
  const workspace = await world.api("/api/workspaces", {
    method: "POST",
    cookie: world.cookie,
    body: { name: `release-${tag}-${randomUUID().slice(0, 6)}` },
  });
  expect(workspace.status).toBe(201);
  const workspaceId = str(field(workspace.body, "id"));
  const project = await world.api(`/api/workspaces/${workspaceId}/projects`, {
    method: "POST",
    cookie: world.cookie,
    body: { name: `release-project-${tag}`, key: `R${randomUUID().slice(0, 5).toUpperCase()}` },
  });
  expect(project.status).toBe(201);
  return { workspaceId, projectId: str(field(project.body, "id")) };
}

async function registerProductionHost(shared: SharedProject): Promise<void> {
  enrollment = await world.enroll("release-host");
  const registered = await world.api("/api/runners/register", {
    method: "POST",
    token: enrollment.credential,
    body: {
      workspaceId: shared.workspaceId,
      projectId: shared.projectId,
      agentId: world.agentId,
      repoFingerprint: randomBytes(32).toString("hex"),
      capabilities: [],
      harnessCatalog: reviewCatalog(),
    },
  });
  expect(registered.status).toBe(201);
  runnerId = str(field(registered.body, "id"));
  const beat = await world.api(`/api/runners/${runnerId}/heartbeat`, {
    method: "POST",
    token: enrollment.credential,
    body: { activeSlotCount: 0 },
  });
  expect(beat.status).toBe(200);
}

async function newReviewIssue(projectId: string): Promise<string> {
  const created = await world.api(`/api/projects/${projectId}/issues`, {
    method: "POST",
    cookie: world.cookie,
    body: { title: `release-review-${randomUUID()}` },
  });
  expect(created.status).toBe(201);
  const issueId = str(field(created.body, "id"));
  const moved = await world.api(`/api/issues/${issueId}`, {
    method: "PATCH",
    cookie: world.cookie,
    body: { status: "review" },
  });
  expect(moved.status).toBe(200);
  return issueId;
}

async function confirmProductionPair(issueId: string): Promise<ReviewTargetConfirmation> {
  const preview = await world.api(`/api/issues/${issueId}/review-preflight`, {
    method: "POST",
    cookie: world.cookie,
    body: {
      runnerId,
      target: { kind: "manual", base: baseSha, head: headSha },
    },
  });
  expect(preview.status).toBe(201);
  const pending = ReviewPreflight.parse(preview.body);
  const result = await world.api(
    `/api/runners/${runnerId}/review-preflights/${pending.id}/result`,
    {
      method: "POST",
      token: enrollment.credential,
      body: {
        state: "resolved",
        baseCommit: baseSha,
        headCommit: headSha,
        fileCount: 1,
        additions: 1,
        deletions: 0,
        files: [
          {
            path: "feature.txt",
            status: "modified",
            additions: 1,
            deletions: 0,
            binary: false,
          },
        ],
      },
    },
  );
  expect(result.status).toBe(200);
  const resolved = ReviewPreflight.parse(result.body);
  const confirmed = await world.api(
    `/api/issues/${issueId}/review-preflight/${resolved.id}/confirm`,
    {
      method: "POST",
      cookie: world.cookie,
      body: {
        runnerId,
        reviewVisitId: resolved.reviewVisitId,
        requirementsRevisionId: resolved.requirementsRevisionId,
        baseCommit: baseSha,
        headCommit: headSha,
      },
    },
  );
  expect(confirmed.status).toBe(200);
  return ReviewTargetConfirmation.parse(confirmed.body);
}

async function acceptProductionReview(issueId: string) {
  const confirmation = await confirmProductionPair(issueId);
  const created = await world.api(`/api/issues/${issueId}/dispatches`, {
    method: "POST",
    cookie: world.cookie,
    body: {
      runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      harness: harnessId,
      model: modelId,
      mode: "inspect",
    },
  });
  expect(created.status).toBe(201);
  const dispatchId = str(field(created.body, "id"));
  expect(field(created.body, "purpose")).toBe("review");
  const accepted = await world.api(`/api/runners/${runnerId}/dispatches/${dispatchId}/accept`, {
    method: "POST",
    token: enrollment.credential,
  });
  expect(accepted.status).toBe(200);
  return { dispatchId, acceptance: DispatchAcceptance.parse(accepted.body) };
}

async function publishProductionReport(issueId: string): Promise<{ reportId: string }> {
  const { acceptance } = await acceptProductionReview(issueId);
  const review = acceptance.review;
  if (review === undefined) throw new Error("production review acceptance had no review context");
  const submitted = await world.api(`/api/issues/${issueId}/work-sessions/report`, {
    method: "POST",
    token: review.reviewerToken,
    body: {
      sessionId: acceptance.session.id,
      recommendation: "request_changes",
      summary: "Production retention report",
      limitations: ["Tests not run: inspection mode does not execute repository code."],
      findings: [
        {
          id: "retention-finding",
          severity: "minor",
          evidence: "Evidence from the pinned comparison.",
          suggestedAction: "Fix the pinned change.",
          path: "feature.txt",
          line: 1,
        },
      ],
    },
  });
  expect(submitted.status).toBe(201);
  return { reportId: str(field(submitted.body, "id")) };
}

async function reportsRowsFor(issueIds: readonly string[]) {
  return world.database.db
    .select()
    .from(reviewReports)
    .where(inArray(reviewReports.issueId, [...issueIds]));
}

async function terminationRowsFor(issueIds: readonly string[]) {
  return world.database.db
    .select()
    .from(reviewAttemptTerminations)
    .where(inArray(reviewAttemptTerminations.issueId, [...issueIds]));
}

beforeAll(async () => {
  world = await LiveRunnerWorld.start({
    reviewInspection: true,
    integrationReviewAttempts: false,
  });
  harnessId = `release-harness-${randomBytes(3).toString("hex")}`;
}, 180_000);

afterAll(async () => {
  await world?.close();
});

describe("review inspection release checks (#415)", () => {
  it("advertises protocol 1 and the enabled inspection gate on production health", async () => {
    for (const path of ["/healthz", "/readyz"]) {
      const response = await fetch(`${world.baseUrl}${path}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "ok",
        reviewRelease: { protocolVersion: 1, inspectionEnabled: true },
      });
    }
  });

  it("retains production-context reports through Trash, restore, purge and workspace deletion", async () => {
    const shared = await createSharedProject("retain");
    await registerProductionHost(shared);

    // Published report on the production path (no integration seed).
    const reportedIssue = await newReviewIssue(shared.projectId);
    const published = await publishProductionReport(reportedIssue);
    expect(
      (await world.api(`/api/issues/${reportedIssue}/review-reports`, { cookie: world.cookie }))
        .status,
    ).toBe(200);
    const retained = await world.database.db
      .select()
      .from(reviewReports)
      .where(eq(reviewReports.issueId, reportedIssue));
    expect(retained).toHaveLength(1);
    expect(retained[0]?.id).toBe(published.reportId);

    // Failed production attempt records a termination that shares the issue
    // retention lifecycle.
    const failedIssue = await newReviewIssue(shared.projectId);
    const failed = await acceptProductionReview(failedIssue);
    const failedReview = failed.acceptance.review;
    if (failedReview === undefined) throw new Error("failed review had no review context");
    const released = await world.api(`/api/issues/${failedIssue}/work-sessions/stop`, {
      method: "POST",
      token: failedReview.supervisorToken,
      body: { sessionId: failed.acceptance.session.id, outcome: "released" },
    });
    expect(released.status).toBe(200);
    expect(await terminationRowsFor([failedIssue])).toHaveLength(1);

    // Trash hides the production report; restore returns it.
    expect(
      (
        await world.api(`/api/issues/${reportedIssue}`, {
          method: "DELETE",
          cookie: world.cookie,
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await world.api(`/api/issues/${reportedIssue}/review-reports`, {
          cookie: world.cookie,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await world.api(`/api/issues/${reportedIssue}/restore`, {
          method: "POST",
          cookie: world.cookie,
        })
      ).status,
    ).toBe(200);
    const restored = await world.api(`/api/issues/${reportedIssue}/review-reports`, {
      cookie: world.cookie,
    });
    expect(restored.status).toBe(200);
    expect(Array.isArray(restored.body) ? restored.body : []).toHaveLength(1);

    // Purge deletes the retained production report with the issue.
    expect(
      (
        await world.api(`/api/issues/${reportedIssue}`, {
          method: "DELETE",
          cookie: world.cookie,
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await world.api(`/api/issues/${reportedIssue}/purge`, {
          method: "POST",
          cookie: world.cookie,
        })
      ).status,
    ).toBe(200);
    expect(await reportsRowsFor([reportedIssue])).toHaveLength(0);
    expect(await terminationRowsFor([reportedIssue])).toHaveLength(0);

    // Workspace deletion removes the remaining production report,
    // termination and check rows for this workspace.
    const workspaceIssue = await newReviewIssue(shared.projectId);
    await publishProductionReport(workspaceIssue);
    expect(await reportsRowsFor([failedIssue, workspaceIssue])).toHaveLength(1);
    expect(await terminationRowsFor([failedIssue, workspaceIssue])).toHaveLength(1);

    expect(
      (
        await world.api(`/api/workspaces/${shared.workspaceId}`, {
          method: "DELETE",
          cookie: world.cookie,
        })
      ).status,
    ).toBe(204);
    const vanished = [reportedIssue, failedIssue, workspaceIssue];
    expect(await reportsRowsFor(vanished)).toHaveLength(0);
    expect(await terminationRowsFor(vanished)).toHaveLength(0);
    expect(
      await world.database.db
        .select()
        .from(reviewCheckReports)
        .where(inArray(reviewCheckReports.issueId, vanished)),
    ).toHaveLength(0);
  });
});
