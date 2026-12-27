/**
 * #417: delegated Review verification integration. The separate
 * ORRERY_REVIEW_VERIFICATION gate, owner-approved immutable check selection,
 * capability recheck at dispatch/accept, trusted check evidence report metadata
 * and the M63 Spock trace are exercised against the real server, Postgres and
 * Runner host credential boundary.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DispatchAcceptance,
  ReviewPreflight,
  ReviewTargetConfirmation,
  reviewVerificationEligibility,
  type HarnessCatalog,
  type ReviewCheckLimits,
  type ReviewCheckRunSummary,
} from "@orrery/contract";
import { createTrace } from "vitest-spock";
import {
  notifications,
  projectActivity,
  reviewAttemptContexts,
  reviewAttemptTerminations,
  reviewCheckReports,
  reviewReports,
  runnerCommands,
  runnerDispatches,
  runners,
} from "../../db/schema.ts";
import { field, LiveRunnerWorld, str, type LiveEnrollment } from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let enrollment: LiveEnrollment;
let runnerId: string;
let workspaceId: string;
let projectId: string;
const harnessId = "verify-harness";
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : undefined;
const modelId = "verify-model";
const baseSha = "1".repeat(40);
const headSha = "2".repeat(40);
const catalogRevisionA = "a".repeat(64);
const catalogRevisionB = "b".repeat(64);

const limits: ReviewCheckLimits = {
  timeoutMs: 60_000,
  maxOutputBytes: 65_536,
  maxCpuSeconds: 60,
  maxAddressSpaceBytes: 1_073_741_824,
  maxFileSizeBytes: 16_777_216,
  maxOpenFiles: 256,
  maxWorkBytes: 67_108_864,
  maxTmpBytes: 16_777_216,
  maxProcesses: 64,
  maxRunMs: 120_000,
};

function verificationSupport(
  options: {
    supported?: boolean;
    denialVerified?: boolean;
    checkIds?: string[];
    checks?: Array<{ id: string; label: string }>;
    catalogRevision?: string;
  } = {},
) {
  return {
    version: 1 as const,
    supported: options.supported ?? true,
    mode: "isolated_checks" as const,
    backend: "bubblewrap" as const,
    network: "isolated" as const,
    denialVerified: options.denialVerified ?? true,
    checks: options.checks ?? [
      { id: "unit", label: "Unit tests" },
      { id: "services", label: "Service tests" },
    ],
    limits,
    catalogRevision: options.catalogRevision ?? catalogRevisionA,
  };
}

function reviewCatalog(options: Parameters<typeof verificationSupport>[0] = {}): HarnessCatalog {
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
        displayName: "Verification fixture harness",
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
          verification: verificationSupport(options),
        },
      },
    ],
  };
}

async function setCatalog(catalog: HarnessCatalog): Promise<void> {
  await world.database.db
    .update(runners)
    .set({ harnessCatalog: catalog })
    .where(eq(runners.id, runnerId));
}

async function newReviewIssue(): Promise<string> {
  const created = await world.api(`/api/projects/${projectId}/issues`, {
    method: "POST",
    cookie: world.cookie,
    body: { title: `verify-review-${randomUUID()}` },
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

async function confirmPair(issueId: string): Promise<ReviewTargetConfirmation> {
  const preview = await world.api(`/api/issues/${issueId}/review-preflight`, {
    method: "POST",
    cookie: world.cookie,
    body: { runnerId, target: { kind: "manual", base: baseSha, head: headSha } },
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
          { path: "feature.txt", status: "modified", additions: 1, deletions: 0, binary: false },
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

async function createDispatch(
  issueId: string,
  confirmationId: string,
  overrides: Record<string, unknown> = {},
) {
  return world.api(`/api/issues/${issueId}/dispatches`, {
    method: "POST",
    cookie: world.cookie,
    body: {
      runnerId,
      purpose: "review",
      reviewConfirmationId: confirmationId,
      harness: harnessId,
      model: modelId,
      mode: "verify",
      checkIds: ["unit"],
      catalogRevision: catalogRevisionA,
      ...overrides,
    },
  });
}

async function acceptDispatch(dispatchId: string) {
  return world.api(`/api/runners/${runnerId}/dispatches/${dispatchId}/accept`, {
    method: "POST",
    token: enrollment.credential,
  });
}

async function hostChecks(
  dispatchId: string,
  body: Record<string, unknown>,
  token = enrollment.credential,
) {
  return world.api(`/api/runners/${runnerId}/dispatches/${dispatchId}/review-checks`, {
    method: "POST",
    token,
    body,
  });
}

async function dispatchCount(issueId: string): Promise<number> {
  const rows = await world.database.db
    .select({ id: runnerDispatches.id })
    .from(runnerDispatches)
    .where(eq(runnerDispatches.issueId, issueId));
  return rows.length;
}

async function expectRefusedPendingReviewSettled(
  issueId: string,
  dispatchId: string,
): Promise<void> {
  const terminations = await world.database.db
    .select({ reason: reviewAttemptTerminations.reason })
    .from(reviewAttemptTerminations)
    .where(eq(reviewAttemptTerminations.dispatchId, dispatchId));
  expect(terminations).toEqual([{ reason: "failed" }]);
  const activities = await world.database.db
    .select({ type: projectActivity.type })
    .from(projectActivity)
    .where(eq(projectActivity.issueId, issueId));
  expect(activities.map((row) => row.type)).toContain("issue_review_failed");
  const resultNotifications = (
    await world.database.db
      .select({ humanId: notifications.humanId, kind: notifications.kind })
      .from(notifications)
      .where(eq(notifications.issueId, issueId))
  ).filter((row) => row.kind === "review_result");
  expect(resultNotifications.map((row) => row.humanId)).toEqual([world.adminHumanId]);
  const commands = await world.database.db
    .select({ kind: runnerCommands.kind, ackedAt: runnerCommands.ackedAt })
    .from(runnerCommands)
    .where(eq(runnerCommands.dispatchId, dispatchId));
  const dispatchCommands = commands.filter((row) => row.kind === "dispatch");
  expect(dispatchCommands.length).toBeGreaterThan(0);
  expect(dispatchCommands.every((row) => row.ackedAt !== null)).toBe(true);
}

const checkOutcome = (overrides: Record<string, unknown> = {}) => ({
  id: "unit",
  label: "Unit tests",
  status: "passed",
  durationMs: 12,
  timedOut: false,
  outputExceeded: false,
  processLimitExceeded: false,
  ...overrides,
});

async function observeVerificationTrace(issueId: string) {
  const [context] = await world.database.db
    .select()
    .from(reviewAttemptContexts)
    .where(eq(reviewAttemptContexts.issueId, issueId))
    .orderBy(desc(reviewAttemptContexts.createdAt))
    .limit(1);
  const [dispatch] = await world.database.db
    .select()
    .from(runnerDispatches)
    .where(eq(runnerDispatches.issueId, issueId))
    .orderBy(desc(runnerDispatches.createdAt))
    .limit(1);
  const [evidence] = await world.database.db
    .select()
    .from(reviewCheckReports)
    .where(eq(reviewCheckReports.issueId, issueId))
    .orderBy(desc(reviewCheckReports.reportedAt))
    .limit(1);
  const [report] = await world.database.db
    .select()
    .from(reviewReports)
    .where(eq(reviewReports.issueId, issueId))
    .limit(1);
  const [termination] =
    dispatch === undefined
      ? []
      : await world.database.db
          .select()
          .from(reviewAttemptTerminations)
          .where(eq(reviewAttemptTerminations.dispatchId, dispatch.id))
          .limit(1);
  const [runnerRow] = await world.database.db
    .select({ harnessCatalog: runners.harnessCatalog })
    .from(runners)
    .where(eq(runners.id, runnerId))
    .limit(1);
  const harnessEntry = runnerRow?.harnessCatalog?.harnesses.find((entry) => entry.id === harnessId);
  const verification = harnessEntry?.reviewSupport?.verification;
  const eligibility = reviewVerificationEligibility(
    harnessEntry?.reviewSupport,
    "isolated_checks",
    [],
  );
  const capability = eligibility.supported ? "Ready" : "Unavailable";
  const healthResponse = await fetch(`${world.baseUrl}/healthz`);
  const healthBody: unknown = await healthResponse.json();
  const release = recordOf(field(healthBody, "reviewRelease"));
  const gate =
    field(release, "inspectionEnabled") === true && field(release, "verificationEnabled") === true
      ? "Open"
      : "Closed";
  const catalog_changed =
    context?.mode === "verify" &&
    context.catalogRevision !== (verification?.catalogRevision ?? null);
  const requested_mode = context?.mode === "verify" ? "Verify" : "Inspect";
  const selected = (context?.checkIds.length ?? 0) > 0;
  const selection_frozen = context !== undefined && context.mode === "verify";
  // Ended without a termination row stays outside the modeled labels so trace
  // conformance fails instead of aliasing missing termination history.
  const attempt =
    report !== undefined
      ? "Reported"
      : context === undefined && dispatch === undefined
        ? "Idle"
        : dispatch?.state === "pending"
          ? "Queued"
          : dispatch?.state === "active"
            ? "Running"
            : dispatch?.state === "uncertain"
              ? "Uncertain"
              : dispatch?.state === "ended" && termination?.reason === "cancelled"
                ? "Cancelled"
                : dispatch?.state === "ended" && termination?.reason === "expired"
                  ? "Expired"
                  : dispatch?.state === "ended" && termination?.reason === "failed"
                    ? "Failed"
                    : "Unterminated";
  const checks_executed = evidence !== undefined;
  const effective_mode = context?.mode === "verify" ? "Verify" : "Inspect";
  const claimedAttempt =
    attempt === "Running" ||
    attempt === "Reported" ||
    attempt === "Uncertain" ||
    attempt === "Expired";
  const claimed_ready = claimedAttempt
    ? effective_mode === "Inspect" ||
      (gate === "Open" &&
        capability === "Ready" &&
        selected &&
        selection_frozen &&
        !catalog_changed)
    : false;
  const executed_ready =
    evidence !== undefined &&
    requested_mode === "Verify" &&
    evidence.run?.catalogRevision === context?.catalogRevision;
  return {
    gate,
    capability,
    proof_fresh: verification?.supported === true && verification.denialVerified,
    catalog_changed,
    requested_mode,
    selected,
    selection_frozen,
    attempt,
    effective_mode,
    dispatched_ok: context !== undefined,
    claimed_ready,
    checks_executed,
    executed_ready,
    trusted_evidence_separate:
      report !== undefined && report.observedChecks.length > 0 && report.runnerChecksReported,
    cleanup_done:
      attempt === "Reported" ||
      attempt === "Failed" ||
      attempt === "Cancelled" ||
      attempt === "Expired",
  };
}

beforeAll(async () => {
  world = await LiveRunnerWorld.start({
    reviewInspection: true,
    reviewVerification: true,
    integrationReviewAttempts: false,
  });
  const workspace = await world.api("/api/workspaces", {
    method: "POST",
    cookie: world.cookie,
    body: { name: `verification-${randomUUID().slice(0, 6)}` },
  });
  if (workspace.status !== 201) throw new Error(`workspace creation failed: ${workspace.status}`);
  workspaceId = str(field(workspace.body, "id"));
  const project = await world.api(`/api/workspaces/${workspaceId}/projects`, {
    method: "POST",
    cookie: world.cookie,
    body: { name: "verification", key: `V${randomUUID().slice(0, 5).toUpperCase()}` },
  });
  if (project.status !== 201) throw new Error(`project creation failed: ${project.status}`);
  projectId = str(field(project.body, "id"));
  enrollment = await world.enroll("verify-host");
  const registered = await world.api("/api/runners/register", {
    method: "POST",
    token: enrollment.credential,
    body: {
      workspaceId,
      projectId,
      agentId: world.agentId,
      repoFingerprint: randomBytes(32).toString("hex"),
      capabilities: [],
      harnessCatalog: reviewCatalog(),
    },
  });
  if (registered.status !== 201) throw new Error(`register failed: ${registered.status}`);
  runnerId = str(field(registered.body, "id"));
  const beat = await world.api(`/api/runners/${runnerId}/heartbeat`, {
    method: "POST",
    token: enrollment.credential,
    body: { activeSlotCount: 0 },
  });
  if (beat.status !== 200) throw new Error(`heartbeat failed: ${beat.status}`);
}, 180_000);

afterAll(async () => {
  await world?.close();
});

describe("review verification wiring (#417)", () => {
  it("advertises the separate verification gate on health and preflight state", async () => {
    for (const path of ["/healthz", "/readyz"]) {
      const response = await fetch(`${world.baseUrl}${path}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        reviewRelease: { protocolVersion: 1, inspectionEnabled: true, verificationEnabled: true },
      });
    }
    const issueId = await newReviewIssue();
    const state = await world.api(`/api/issues/${issueId}/review-preflight`, {
      cookie: world.cookie,
    });
    expect(state.status).toBe(200);
    expect(field(state.body, "verificationEnabled")).toBe(true);
  });

  it("validates exact selections, refuses unknown/empty/duplicate check ids and records canonical order", async () => {
    await setCatalog(reviewCatalog());
    const issueId = await newReviewIssue();
    const confirmation = await confirmPair(issueId);

    const empty = await createDispatch(issueId, confirmation.id, { checkIds: [] });
    expect(empty.status).toBe(409);
    expect(field(empty.body, "code")).toBe("review_check_required");
    const missingRevision = await createDispatch(issueId, confirmation.id, {
      checkIds: ["unit"],
      catalogRevision: undefined,
    });
    expect(missingRevision.status).toBe(409);
    expect(field(missingRevision.body, "code")).toBe("review_catalog_changed");
    const wrongRevision = await createDispatch(issueId, confirmation.id, {
      checkIds: ["unit"],
      catalogRevision: catalogRevisionB,
    });
    expect(wrongRevision.status).toBe(409);
    expect(field(wrongRevision.body, "code")).toBe("review_catalog_changed");
    const unknown = await createDispatch(issueId, confirmation.id, {
      checkIds: ["unit", "not-approved"],
    });
    expect(unknown.status).toBe(409);
    expect(field(unknown.body, "code")).toBe("review_check_not_allowed");
    expect(String(field(unknown.body, "detail"))).toContain("not-approved");
    const duplicate = await createDispatch(issueId, confirmation.id, {
      checkIds: ["unit", "unit"],
    });
    expect(duplicate.status).toBe(409);
    expect(field(duplicate.body, "code")).toBe("review_check_not_allowed");
    const inspectWithChecks = await createDispatch(issueId, confirmation.id, {
      mode: "inspect",
      checkIds: ["unit"],
    });
    expect(inspectWithChecks.status).toBe(409);
    expect(field(inspectWithChecks.body, "code")).toBe("review_check_not_allowed");
    expect(await dispatchCount(issueId)).toBe(0);

    const created = await createDispatch(issueId, confirmation.id, {
      checkIds: ["services", "unit"],
    });
    expect(created.status).toBe(201);
    const dispatchId = str(field(created.body, "id"));
    const accepted = await acceptDispatch(dispatchId);
    expect(accepted.status).toBe(200);
    const acceptance = DispatchAcceptance.parse(accepted.body);
    expect(acceptance.review?.context.mode).toBe("verify");
    expect(acceptance.review?.context.checkIds).toEqual(["unit", "services"]);
    expect(acceptance.review?.context.catalogRevision).toBe(catalogRevisionA);

    const attempts = await world.api(`/api/issues/${issueId}/review-attempts`, {
      cookie: world.cookie,
    });
    expect(attempts.status).toBe(200);
    const attempt = (Array.isArray(attempts.body) ? attempts.body : []).find(
      (entry) => field(entry, "dispatchId") === dispatchId,
    );
    expect(attempt).toBeDefined();
    expect(field(attempt, "mode")).toBe("verify");
    expect(field(attempt, "checkIds")).toEqual(["unit", "services"]);
    expect(field(attempt, "catalogRevision")).toBe(catalogRevisionA);
  });

  it("refuses capability changes at dispatch and rechecks again at acceptance without downgrade", async () => {
    const issueId = await newReviewIssue();
    const confirmation = await confirmPair(issueId);

    await setCatalog(reviewCatalog({ denialVerified: false }));
    const unverified = await createDispatch(issueId, confirmation.id, {
      checkIds: ["unit"],
    });
    expect(unverified.status).toBe(409);
    expect(field(unverified.body, "code")).toBe("review_verification_unverified");
    expect(await dispatchCount(issueId)).toBe(0);

    await setCatalog(reviewCatalog({ checks: [{ id: "services", label: "Service tests" }] }));
    const missingCheck = await createDispatch(issueId, confirmation.id, {
      checkIds: ["unit"],
    });
    expect(missingCheck.status).toBe(409);
    expect(field(missingCheck.body, "code")).toBe("review_check_not_allowed");
    expect(await dispatchCount(issueId)).toBe(0);

    // Queue validly, then the catalog changes before the Runner claims.
    await setCatalog(reviewCatalog());
    const queued = await createDispatch(issueId, confirmation.id, {
      checkIds: ["unit"],
    });
    expect(queued.status).toBe(201);
    const dispatchId = str(field(queued.body, "id"));
    await setCatalog(reviewCatalog({ denialVerified: false }));
    const refused = await acceptDispatch(dispatchId);
    expect(refused.status).toBe(409);
    expect(field(refused.body, "code")).toBe("review_verification_unverified");
    const [dispatch] = await world.database.db
      .select()
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, dispatchId));
    expect(dispatch?.state).toBe("ended");
    expect(dispatch?.workSessionId).toBeNull();
    const [termination] = await world.database.db
      .select({ reason: reviewAttemptTerminations.reason })
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, dispatchId));
    expect(termination?.reason).toBe("failed");
    const attempts = await world.api(`/api/issues/${issueId}/review-attempts`, {
      cookie: world.cookie,
    });
    const attempt = (Array.isArray(attempts.body) ? attempts.body : []).find(
      (entry) => field(entry, "dispatchId") === dispatchId,
    );
    expect(field(attempt, "state")).toBe("failed");
    await expectRefusedPendingReviewSettled(issueId, dispatchId);
  });

  it("refuses a same-id same-label catalog revision change before claim and traces M63 refusal", async () => {
    await setCatalog(reviewCatalog({ catalogRevision: catalogRevisionA }));
    const issueId = await newReviewIssue();
    const trace = createTrace(await observeVerificationTrace(issueId));
    const confirmation = await confirmPair(issueId);
    const created = await createDispatch(issueId, confirmation.id, { checkIds: ["unit"] });
    expect(created.status).toBe(201);
    const dispatchId = str(field(created.body, "id"));
    trace.step("dispatch_verify", await observeVerificationTrace(issueId));

    // Same check id and label, new opaque revision: the server must refuse
    // rather than run different command/args/limits or downgrade to inspect.
    await setCatalog(reviewCatalog({ catalogRevision: catalogRevisionB }));
    trace.step("change_catalog", await observeVerificationTrace(issueId));

    const refused = await acceptDispatch(dispatchId);
    expect(refused.status).toBe(409);
    expect(field(refused.body, "code")).toBe("review_catalog_changed");
    const [dispatch] = await world.database.db
      .select()
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, dispatchId));
    expect(dispatch?.state).toBe("ended");
    expect(dispatch?.workSessionId).toBeNull();
    const attempts = await world.api(`/api/issues/${issueId}/review-attempts`, {
      cookie: world.cookie,
    });
    const attempt = list(attempts.body).find((entry) => field(entry, "dispatchId") === dispatchId);
    expect(field(attempt, "state")).toBe("failed");
    expect(field(attempt, "mode")).toBe("verify");
    expect(field(attempt, "checkIds")).toEqual(["unit"]);
    expect(field(attempt, "catalogRevision")).toBe(catalogRevisionA);
    await expectRefusedPendingReviewSettled(issueId, dispatchId);
    trace.step("refuse_at_claim", await observeVerificationTrace(issueId));
    await expect(trace).toConformTo("spec/review_verification.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("records bounded trusted check-run metadata separately from reviewer text", async () => {
    await setCatalog(reviewCatalog());
    const issueId = await newReviewIssue();
    const confirmation = await confirmPair(issueId);
    const created = await createDispatch(issueId, confirmation.id, {
      checkIds: ["unit", "services"],
    });
    expect(created.status).toBe(201);
    const dispatchId = str(field(created.body, "id"));
    const accepted = await acceptDispatch(dispatchId);
    expect(accepted.status).toBe(200);
    const acceptance = DispatchAcceptance.parse(accepted.body);
    const reviewer = acceptance.review;
    if (reviewer === undefined) throw new Error("missing review acceptance context");

    // A verify report cannot publish before trusted Runner check evidence exists.
    const premature = await world.api(`/api/issues/${issueId}/work-sessions/report`, {
      method: "POST",
      token: reviewer.reviewerToken,
      body: {
        sessionId: acceptance.session.id,
        recommendation: "inconclusive",
        summary: "Attempted before checks were reported.",
        limitations: ["Checks were not reported yet."],
        findings: [],
      },
    });
    expect(premature.status).toBe(409);
    expect(field(premature.body, "code")).toBe("review_report_not_allowed");
    const reportsBeforeEvidence = await world.database.db
      .select()
      .from(reviewReports)
      .where(eq(reviewReports.issueId, issueId));
    expect(reportsBeforeEvidence).toHaveLength(0);

    const run: ReviewCheckRunSummary = {
      backend: "bubblewrap",
      network: "isolated",
      limits,
      exported: { files: 3, bytes: 1234 },
      catalogRevision: catalogRevisionA,
    };
    const checks = [
      checkOutcome(),
      checkOutcome({
        id: "services",
        label: "Service tests",
        status: "skipped",
        durationMs: 0,
        skipReason: "service_unavailable",
        detail: "postgres is not provided to the check sandbox.",
      }),
    ];
    const reported = await hostChecks(dispatchId, { checks, run });
    expect(reported.status).toBe(200);
    expect(field(reported.body, "run")).toEqual(run);
    expect(field(reported.body, "checks")).toEqual(checks);

    const changedRun = await hostChecks(dispatchId, {
      checks,
      run: { ...run, exported: { files: 4, bytes: 1234 } },
    });
    expect(changedRun.status).toBe(409);
    expect(field(changedRun.body, "code")).toBe("review_evidence_conflict");

    const wrongRunRevision = await hostChecks(dispatchId, {
      checks,
      run: { ...run, catalogRevision: catalogRevisionB },
    });
    expect(wrongRunRevision.status).toBe(409);
    expect(field(wrongRunRevision.body, "code")).toBe("review_evidence_not_allowed");

    const submitted = await world.api(`/api/issues/${issueId}/work-sessions/report`, {
      method: "POST",
      token: reviewer.reviewerToken,
      body: {
        sessionId: acceptance.session.id,
        recommendation: "inconclusive",
        summary: "Trusted checks recorded separately from this reviewer text.",
        limitations: ["Service integration tests were skipped by the isolated Runner."],
        findings: [],
        observedChecks: [checkOutcome({ id: "forged-agent-claim" })],
        runnerChecksReported: false,
      },
    });
    expect(submitted.status).toBe(201);
    const report = recordOf(submitted.body);
    if (report === undefined) throw new Error("missing report body");
    expect(field(report, "mode")).toBe("verify");
    expect(field(report, "checkIds")).toEqual(["unit", "services"]);
    expect(field(report, "observedCheckRun")).toEqual(run);
    expect(field(report, "testsNotRun")).toBe(false);
    expect(field(report, "runnerChecksReported")).toBe(true);
    const observed = list(field(report, "observedChecks")).map((entry) => recordOf(entry) ?? {});
    expect(observed.map((entry) => entry.id)).toEqual(["unit", "services"]);
    expect(observed[1]?.skipReason).toBe("service_unavailable");
  });

  it("conforms the real verify dispatch lifecycle to spec/review_verification.spock", async () => {
    await setCatalog(reviewCatalog());
    const issueId = await newReviewIssue();
    const trace = createTrace(await observeVerificationTrace(issueId));
    const confirmation = await confirmPair(issueId);
    const created = await createDispatch(issueId, confirmation.id, {
      checkIds: ["unit"],
    });
    expect(created.status).toBe(201);
    const dispatchId = str(field(created.body, "id"));
    trace.step("dispatch_verify", await observeVerificationTrace(issueId));

    const accepted = await acceptDispatch(dispatchId);
    expect(accepted.status).toBe(200);
    const acceptance = DispatchAcceptance.parse(accepted.body);
    const reviewer = acceptance.review;
    if (reviewer === undefined) throw new Error("missing review acceptance context");
    trace.step("claim", await observeVerificationTrace(issueId));

    const run: ReviewCheckRunSummary = {
      backend: "bubblewrap",
      network: "isolated",
      limits,
      exported: { files: 2, bytes: 256 },
      catalogRevision: catalogRevisionA,
    };
    const recorded = await hostChecks(dispatchId, { checks: [checkOutcome()], run });
    expect(recorded.status).toBe(200);
    trace.step("execute_checks", await observeVerificationTrace(issueId));

    const submitted = await world.api(`/api/issues/${issueId}/work-sessions/report`, {
      method: "POST",
      token: reviewer.reviewerToken,
      body: {
        sessionId: acceptance.session.id,
        recommendation: "recommend_approval",
        summary: "Trusted verification completed.",
        limitations: [],
        findings: [],
      },
    });
    expect(submitted.status).toBe(201);
    trace.step("publish_report", await observeVerificationTrace(issueId));
    await expect(trace).toConformTo("spec/review_verification.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("traces distinct uncertain and expired verification attempt states", async () => {
    await setCatalog(reviewCatalog({ catalogRevision: catalogRevisionA }));

    const uncertainIssue = await newReviewIssue();
    const uncertainTrace = createTrace(await observeVerificationTrace(uncertainIssue));
    const uncertainConfirmation = await confirmPair(uncertainIssue);
    const uncertainCreated = await createDispatch(uncertainIssue, uncertainConfirmation.id, {
      checkIds: ["unit"],
    });
    expect(uncertainCreated.status).toBe(201);
    const uncertainDispatchId = str(field(uncertainCreated.body, "id"));
    uncertainTrace.step("dispatch_verify", await observeVerificationTrace(uncertainIssue));
    const uncertainAccepted = await acceptDispatch(uncertainDispatchId);
    expect(uncertainAccepted.status).toBe(200);
    uncertainTrace.step("claim", await observeVerificationTrace(uncertainIssue));
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, uncertainDispatchId));
    uncertainTrace.step("mark_uncertain", await observeVerificationTrace(uncertainIssue));
    await expect(uncertainTrace).toConformTo("spec/review_verification.spock", {
      model: "safe",
      requireAllFields: true,
    });

    const expiredIssue = await newReviewIssue();
    const expiredTrace = createTrace(await observeVerificationTrace(expiredIssue));
    const expiredConfirmation = await confirmPair(expiredIssue);
    const expiredCreated = await createDispatch(expiredIssue, expiredConfirmation.id, {
      checkIds: ["unit"],
    });
    expect(expiredCreated.status).toBe(201);
    const expiredDispatchId = str(field(expiredCreated.body, "id"));
    expiredTrace.step("dispatch_verify", await observeVerificationTrace(expiredIssue));
    const expiredAccepted = await acceptDispatch(expiredDispatchId);
    expect(expiredAccepted.status).toBe(200);
    const expiredSessionId = DispatchAcceptance.parse(expiredAccepted.body).session.id;
    expiredTrace.step("claim", await observeVerificationTrace(expiredIssue));
    await world.database.sql`
      update work_sessions
      set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${expiredSessionId}
    `;
    await world.sweepSessions();
    expiredTrace.step("expire_attempt", await observeVerificationTrace(expiredIssue));
    await expect(expiredTrace).toConformTo("spec/review_verification.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });
});
