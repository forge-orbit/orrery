/**
 * #443: real two-runner live single-commit fix preflight tests.
 * Runs with ORRERY_SEND_BACK_REDISPATCH=true and AI review gates OFF to prove
 * rollout independence. Covers two independent checkouts, moved branch, missing
 * object (no fetch / no HEAD substitution), unsupported legacy runner, manual
 * work without report/base, lost access, disabled rollout instance, and no
 * false execution advertisement (#447 owns execution).
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FixCommitConfirmation,
  FixCommitPreflight,
  FixCommitPreflightStateResponse,
} from "@orrery/contract";
import { issueReviewHandoffs, issueReviewVisits, runnerCommands } from "../../db/schema.ts";
import { LegacyRunnerClient } from "./legacy-runner-fixture.ts";
import {
  field,
  hasCommit,
  headCommit,
  LiveRunnerWorld,
  recordOf,
  runGit,
  str,
  until,
  type LiveCheckout,
  type LiveRunnerProcess,
  type LiveServerInstance,
} from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let disabledInstance: LiveServerInstance;
let primary: LiveCheckout;
let peer: LiveCheckout;
let runnerA: LiveRunnerProcess;
let runnerB: LiveRunnerProcess;
let baseSha: string;
let h1: string;
let h2: string;
let defaultBranch: string;
let treeSha: string;

async function waitPinnedCommitSupport(runnerId: string): Promise<void> {
  await until(async () => {
    const found = (await world.fleet()).find((item) => str(field(item, "id")) === runnerId);
    const catalog = recordOf(field(found, "harnessCatalog"));
    const support = recordOf(field(catalog, "pinnedCommitSupport"));
    const preflight = recordOf(field(support, "preflight"));
    return field(preflight, "supported") === true ? true : undefined;
  });
}

async function reviewIssue(title: string): Promise<string> {
  const issueId = await world.createIssue(`${title}-${randomUUID()}`);
  await world.moveToReview(issueId);
  return issueId;
}

async function previewFix(
  issueId: string,
  runnerId: string,
  target: Record<string, unknown>,
  cookie = world.cookie,
): Promise<FixCommitPreflight> {
  const res = await world.api(`/api/issues/${issueId}/fix-commit-preflight`, {
    method: "POST",
    cookie,
    body: { runnerId, target },
  });
  if (res.status !== 201) {
    throw new Error(`fix preflight creation failed (${res.status}): ${JSON.stringify(res.body)}`);
  }
  return FixCommitPreflight.parse(res.body);
}

async function waitSettled(issueId: string, preflightId: string): Promise<FixCommitPreflight> {
  return await until(async () => {
    const res = await world.api(`/api/issues/${issueId}/fix-commit-preflight`, {
      cookie: world.cookie,
    });
    if (res.status !== 200) return undefined;
    const state = FixCommitPreflightStateResponse.parse(res.body);
    const found = state.preflights.find((item) => item.id === preflightId);
    return found !== undefined && found.state !== "pending" ? found : undefined;
  }, 30_000);
}

async function resolveOn(
  issueId: string,
  runnerId: string,
  target: Record<string, unknown>,
): Promise<FixCommitPreflight> {
  const pending = await previewFix(issueId, runnerId, target);
  return await waitSettled(issueId, pending.id);
}

beforeAll(async () => {
  world = await LiveRunnerWorld.start({
    sendBackRedispatch: true,
    reviewInspection: false,
    reviewVerification: false,
  });
  disabledInstance = await world.startInstance("disabled-443", {
    sendBackRedispatch: false,
    reviewInspection: true,
    reviewVerification: true,
  });

  primary = await world.checkout("primary-fix");
  baseSha = headCommit(primary);
  defaultBranch = runGit(primary, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();

  runGit(primary, ["checkout", "-q", "-b", "feature"]);
  h1 = await world.commit(primary, "feature.txt", "one\n", "feature one");
  runGit(primary, ["checkout", "-q", defaultBranch]);
  peer = await world.cloneCheckout("peer-fix", primary);
  runGit(peer, ["branch", "feature", "origin/feature"]);

  runGit(primary, ["checkout", "-q", "feature"]);
  h2 = await world.commit(primary, "later.txt", "two\n", "feature two");
  runGit(primary, ["branch", "moving", h1]);
  runGit(primary, ["checkout", "-q", defaultBranch]);
  treeSha = runGit(primary, ["rev-parse", `${baseSha}^{tree}`]).stdout.trim();

  const enrollmentA = await world.enroll("fix-primary-host");
  const enrollmentB = await world.enroll("fix-peer-host");
  runnerA = await world.startRunner({
    checkout: primary,
    enrollment: enrollmentA,
    name: "fix-primary",
    concurrency: 2,
  });
  runnerB = await world.startRunner({
    checkout: peer,
    enrollment: enrollmentB,
    name: "fix-peer",
    concurrency: 2,
  });
  await waitPinnedCommitSupport(runnerA.runnerId);
  await waitPinnedCommitSupport(runnerB.runnerId);
}, 180_000);

afterAll(async () => {
  await world?.close();
});

describe("fix-commit preflight live two-runner resolution (#443)", { timeout: 180_000 }, () => {
  it("advertises preflight only and never falsely advertises execution support", async () => {
    const issueId = await reviewIssue("cap-check");
    const stateRes = await world.api(`/api/issues/${issueId}/fix-commit-preflight`, {
      cookie: world.cookie,
    });
    expect(stateRes.status).toBe(200);
    const state = FixCommitPreflightStateResponse.parse(stateRes.body);
    expect(state.enabled).toBe(true);
    for (const id of [runnerA.runnerId, runnerB.runnerId]) {
      const option = state.runners.find((r) => r.id === id);
      expect(option?.eligible).toBe(true);
      expect(option?.executionEligible).toBe(false);
      expect(option?.executionReasons.map((r) => r.code)).toContain(
        "pinned_commit_execution_unsupported",
      );
    }
  });

  it("resolves two independent checkouts locally and rejects missing objects, HEAD, abbreviated SHAs and trees", async () => {
    expect(hasCommit(primary, h2)).toBe(true);
    expect(hasCommit(peer, h2)).toBe(false);
    expect(hasCommit(peer, h1)).toBe(true);

    const issueId = await reviewIssue("two-checkouts");

    const primaryFeature = await resolveOn(issueId, runnerA.runnerId, {
      kind: "manual",
      revision: "feature",
    });
    expect(primaryFeature).toMatchObject({ state: "resolved", resolvedCommit: h2 });
    expect(JSON.stringify(primaryFeature)).not.toContain(primary.repo);

    const peerFeature = await resolveOn(issueId, runnerB.runnerId, {
      kind: "manual",
      revision: "feature",
    });
    expect(peerFeature).toMatchObject({ state: "resolved", resolvedCommit: h1 });

    // Missing object fails explicitly without fetching or substituting HEAD.
    const missing = await resolveOn(issueId, runnerB.runnerId, { kind: "manual", revision: h2 });
    expect(missing).toMatchObject({
      state: "failed",
      failureReason: "target_not_found",
      resolvedCommit: null,
    });

    const headRejected = await resolveOn(issueId, runnerA.runnerId, {
      kind: "manual",
      revision: "HEAD",
    });
    expect(headRejected).toMatchObject({ state: "failed", failureReason: "target_not_found" });

    const abbreviated = await resolveOn(issueId, runnerA.runnerId, {
      kind: "manual",
      revision: h1.slice(0, 12),
    });
    expect(abbreviated).toMatchObject({ state: "failed", failureReason: "invalid_target" });

    const notCommit = await resolveOn(issueId, runnerA.runnerId, {
      kind: "manual",
      revision: treeSha,
    });
    expect(notCommit).toMatchObject({ state: "failed", failureReason: "target_not_a_commit" });
  });

  it("keeps a moved branch's verified commit intact and resolves the new tip next", async () => {
    const issueId = await reviewIssue("moved-branch");
    const first = await resolveOn(issueId, runnerA.runnerId, {
      kind: "manual",
      revision: "moving",
    });
    expect(first).toMatchObject({ state: "resolved", resolvedCommit: h1 });

    expect(runGit(primary, ["branch", "-f", "moving", h2]).status).toBe(0);

    const confirmRes = await world.api(
      `/api/issues/${issueId}/fix-commit-preflight/${first.id}/confirm`,
      {
        method: "POST",
        cookie: world.cookie,
        body: {
          runnerId: runnerA.runnerId,
          agentId: first.agentId,
          reviewVisitId: first.reviewVisitId,
          requirementsRevisionId: first.requirementsRevisionId,
          expectedReviewDispatchId: null,
          expectedReviewAttemptId: null,
          resolvedCommit: h1,
        },
      },
    );
    expect(confirmRes.status).toBe(200);
    expect(FixCommitConfirmation.parse(confirmRes.body).resolvedCommit).toBe(h1);

    const next = await resolveOn(issueId, runnerA.runnerId, {
      kind: "manual",
      revision: "moving",
    });
    expect(next).toMatchObject({ state: "resolved", resolvedCommit: h2 });
  });

  it("never sends resolve_fix_commit to an unsupported legacy runner", async () => {
    const legacyCheckout = await world.cloneCheckout("legacy-fix-preflight", primary);
    const legacy = await LegacyRunnerClient.enroll({
      baseUrl: world.baseUrl,
      humanCookie: world.cookie,
      workspaceId: world.workspaceId,
      projectId: world.projectId,
      agentId: world.agentId,
      repoPath: legacyCheckout.repo,
      displayName: "legacy-fix-host",
    });
    await legacy.register();
    await legacy.heartbeat();

    const issueId = await reviewIssue("legacy-fix-runner");
    const res = await world.api(`/api/issues/${issueId}/fix-commit-preflight`, {
      method: "POST",
      cookie: world.cookie,
      body: { runnerId: legacy.runnerId, target: { kind: "manual", revision: h1 } },
    });
    expect(res.status).toBe(409);
    expect(str(field(res.body, "code"))).toBe("pinned_commit_capability_unsupported");
    expect(await legacy.poll(0)).toEqual([]);
    const commands = await world.database.db
      .select({ id: runnerCommands.id })
      .from(runnerCommands)
      .where(eq(runnerCommands.runnerId, legacy.runnerId));
    expect(commands).toEqual([]);
  });

  it("verifies a captured handoff without an AI report on its checkout and refuses on peer", async () => {
    const issueId = await reviewIssue("handoff-no-report");
    const [visit] = await world.database.db
      .select()
      .from(issueReviewVisits)
      .where(eq(issueReviewVisits.issueId, issueId));
    if (visit === undefined) throw new Error("missing open visit");
    await world.database.db.insert(issueReviewHandoffs).values({
      id: randomUUID(),
      visitId: visit.id,
      state: "captured",
      baseCommit: baseSha,
      headCommit: h2,
      branchName: "feature",
    });

    const onPrimary = await resolveOn(issueId, runnerA.runnerId, { kind: "handoff" });
    expect(onPrimary).toMatchObject({
      source: "handoff",
      state: "resolved",
      resolvedCommit: h2,
    });

    const onPeer = await resolveOn(issueId, runnerB.runnerId, { kind: "handoff" });
    expect(onPeer).toMatchObject({
      source: "handoff",
      state: "failed",
      failureReason: "target_not_found",
    });
  });

  it("refuses requests on a disabled rollout instance even when AI review gates are enabled", async () => {
    const issueId = await reviewIssue("disabled-instance");
    const res = await fetch(
      `${disabledInstance.baseUrl}/api/issues/${issueId}/fix-commit-preflight`,
      {
        headers: { cookie: world.cookie },
      },
    );
    expect(res.status).toBe(200);
    const state = FixCommitPreflightStateResponse.parse(await res.json());
    expect(state.enabled).toBe(false);

    const createRes = await fetch(
      `${disabledInstance.baseUrl}/api/issues/${issueId}/fix-commit-preflight`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: world.cookie },
        body: JSON.stringify({
          runnerId: runnerA.runnerId,
          target: { kind: "manual", revision: h1 },
        }),
      },
    );
    expect(createRes.status).toBe(409);
    expect(str(field(await createRes.json(), "code"))).toBe("send_back_redispatch_unavailable");
  });

  it("rejects preview after host revocation (lost access)", async () => {
    const tempCheckout = await world.cloneCheckout("revoke-fix-preflight", primary);
    const tempEnrollment = await world.enroll("revoke-fix-host");
    const tempRunner = await world.startRunner({
      checkout: tempCheckout,
      enrollment: tempEnrollment,
      name: "revoke-fix",
      concurrency: 1,
    });
    await waitPinnedCommitSupport(tempRunner.runnerId);

    const revokeRes = await world.api(`/api/runner-hosts/${tempEnrollment.hostId}/revoke`, {
      method: "POST",
      cookie: world.cookie,
    });
    expect(revokeRes.status).toBe(200);

    const issueId = await reviewIssue("lost-access");
    const res = await world.api(`/api/issues/${issueId}/fix-commit-preflight`, {
      method: "POST",
      cookie: world.cookie,
      body: { runnerId: tempRunner.runnerId, target: { kind: "manual", revision: h1 } },
    });
    expect(res.status).toBe(409);
    expect(str(field(res.body, "code"))).toBe("runner_unavailable");
  });
});
