/**
 * #407: real Runner command execution for review preflights. Two production
 * Runner processes on independent checkouts resolve explicit local branches or
 * full commit ids through review-git.ts; moved refs, missing objects, ancestry,
 * empty changes, invalid targets and old Runners are observed over HTTP.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ReviewPreflight,
  ReviewPreflightStateResponse,
  ReviewTargetConfirmation,
} from "@orrery/contract";
import { runnerCommands } from "../../db/schema.ts";
import { LegacyRunnerClient } from "./legacy-runner-fixture.ts";
import {
  field,
  hasCommit,
  headCommit,
  list,
  LiveRunnerWorld,
  recordOf,
  runGit,
  str,
  until,
  type LiveCheckout,
  type LiveRunnerProcess,
} from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let primary: LiveCheckout;
let peer: LiveCheckout;
let runnerA: LiveRunnerProcess;
let runnerB: LiveRunnerProcess;
let baseSha: string;
let h1: string;
let h2: string;
let defaultBranch: string;
let treeSha: string;

async function waitReviewSupport(runnerId: string): Promise<void> {
  await until(async () => {
    const found = (await world.fleet()).find((item) => str(field(item, "id")) === runnerId);
    const catalog = recordOf(field(found, "harnessCatalog"));
    const support = recordOf(field(catalog, "reviewSupport"));
    const target = recordOf(field(support, "targetResolution"));
    return field(target, "supported") === true ? true : undefined;
  });
}

async function reviewIssue(title: string): Promise<string> {
  const issueId = await world.createIssue(`${title}-${randomUUID()}`);
  await world.moveToReview(issueId);
  return issueId;
}

async function preview(
  issueId: string,
  runnerId: string,
  target: Record<string, unknown>,
): Promise<ReviewPreflight> {
  const response = await world.api(`/api/issues/${issueId}/review-preflight`, {
    method: "POST",
    cookie: world.cookie,
    body: { runnerId, target },
  });
  if (response.status !== 201) {
    throw new Error(
      `preflight creation failed (${response.status}): ${JSON.stringify(response.body)}`,
    );
  }
  return ReviewPreflight.parse(response.body);
}

async function waitSettled(issueId: string, preflightId: string): Promise<ReviewPreflight> {
  return await until(async () => {
    const response = await world.api(`/api/issues/${issueId}/review-preflight`, {
      cookie: world.cookie,
    });
    if (response.status !== 200) return undefined;
    const state = ReviewPreflightStateResponse.parse(response.body);
    const found = state.preflights.find((item) => item.id === preflightId);
    return found !== undefined && found.state !== "pending" ? found : undefined;
  }, 30_000);
}

async function resolveOn(
  issueId: string,
  runnerId: string,
  base: string,
  head: string,
): Promise<ReviewPreflight> {
  const pending = await preview(issueId, runnerId, { kind: "manual", base, head });
  return await waitSettled(issueId, pending.id);
}

async function settleOn(
  issueId: string,
  runnerId: string,
  target: Record<string, unknown>,
): Promise<ReviewPreflight> {
  const pending = await preview(issueId, runnerId, target);
  return await waitSettled(issueId, pending.id);
}

beforeAll(async () => {
  world = await LiveRunnerWorld.start();
  primary = await world.checkout("primary");
  baseSha = headCommit(primary);
  defaultBranch = runGit(primary, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();

  runGit(primary, ["checkout", "-q", "-b", "feature"]);
  h1 = await world.commit(primary, "feature.txt", "one\n", "feature one");
  runGit(primary, ["checkout", "-q", defaultBranch]);
  peer = await world.cloneCheckout("peer", primary);
  runGit(peer, ["branch", "feature", "origin/feature"]);

  runGit(primary, ["checkout", "-q", "feature"]);
  h2 = await world.commit(primary, "later.txt", "two\n", "feature two");
  runGit(primary, ["branch", "moving", h1]);
  runGit(primary, ["checkout", "-q", defaultBranch]);
  treeSha = runGit(primary, ["rev-parse", `${baseSha}^{tree}`]).stdout.trim();

  const enrollmentA = await world.enroll("primary-host");
  const enrollmentB = await world.enroll("peer-host");
  runnerA = await world.startRunner({
    checkout: primary,
    enrollment: enrollmentA,
    name: "preflight-primary",
    concurrency: 2,
  });
  runnerB = await world.startRunner({
    checkout: peer,
    enrollment: enrollmentB,
    name: "preflight-peer",
    concurrency: 2,
  });
  await waitReviewSupport(runnerA.runnerId);
  await waitReviewSupport(runnerB.runnerId);
}, 180_000);

afterAll(async () => {
  await world?.close();
});

describe("review preflight live Runner resolution (#407)", { timeout: 180_000 }, () => {
  it("resolves both checkouts locally and rejects missing objects, bad ancestry and empty changes", async () => {
    expect(hasCommit(primary, h2)).toBe(true);
    expect(hasCommit(peer, h2)).toBe(false);
    expect(hasCommit(peer, h1)).toBe(true);

    const issueId = await reviewIssue("manual resolutions");

    // Primary's local `feature` branch points at h2; peer's local `feature`
    // branch points at h1. Each Runner resolves its own local checkout only.
    const primaryFeature = await resolveOn(issueId, runnerA.runnerId, baseSha, "feature");
    expect(primaryFeature).toMatchObject({
      state: "resolved",
      baseCommit: baseSha,
      headCommit: h2,
      fileCount: 2,
      filesTruncated: false,
      failureReason: null,
    });
    expect(primaryFeature.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(["feature.txt", "later.txt"]),
    );
    expect(JSON.stringify(primaryFeature)).not.toContain(primary.repo);
    expect(JSON.stringify(primaryFeature)).not.toMatch(/checkout-|repoPath/i);

    const peerFeature = await resolveOn(issueId, runnerB.runnerId, baseSha, "feature");
    expect(peerFeature).toMatchObject({
      state: "resolved",
      baseCommit: baseSha,
      headCommit: h1,
      fileCount: 1,
    });
    expect(peerFeature.files.map((file) => file.path)).toEqual(["feature.txt"]);

    // Explicit full commit ids work where the object exists and fail as a
    // missing object where it does not — no fetch, no fallback to HEAD.
    const primaryExplicit = await resolveOn(issueId, runnerA.runnerId, baseSha, h1);
    expect(primaryExplicit).toMatchObject({ state: "resolved", headCommit: h1 });

    const missing = await resolveOn(issueId, runnerB.runnerId, baseSha, h2);
    expect(missing).toMatchObject({
      state: "failed",
      failureReason: "target_not_found",
      failureSide: "head",
      failureMessage: "The head revision is not in this Runner's checkout.",
      baseCommit: null,
      headCommit: null,
      files: [],
    });
    expect(missing.failureMessage).toContain("head revision");

    const notCommit = await resolveOn(issueId, runnerA.runnerId, baseSha, treeSha);
    expect(notCommit).toMatchObject({
      state: "failed",
      failureReason: "target_not_a_commit",
      failureSide: "head",
    });

    const ancestry = await resolveOn(issueId, runnerA.runnerId, h1, baseSha);
    expect(ancestry).toMatchObject({ state: "failed", failureReason: "base_not_ancestor" });

    const empty = await resolveOn(issueId, runnerA.runnerId, baseSha, baseSha);
    expect(empty).toMatchObject({ state: "failed", failureReason: "empty_change" });

    const headName = await resolveOn(issueId, runnerA.runnerId, baseSha, "HEAD");
    expect(headName).toMatchObject({
      state: "failed",
      failureReason: "target_not_found",
      failureSide: "head",
    });

    const abbreviated = await resolveOn(issueId, runnerA.runnerId, baseSha, h1.slice(0, 12));
    expect(abbreviated).toMatchObject({
      state: "failed",
      failureReason: "invalid_target",
      failureSide: "head",
    });

    const unknownObject = await resolveOn(issueId, runnerA.runnerId, baseSha, "d".repeat(40));
    expect(unknownObject).toMatchObject({
      state: "failed",
      failureReason: "target_not_found",
      failureSide: "head",
    });
    const missingBaseObject = await resolveOn(issueId, runnerB.runnerId, h2, h1);
    expect(missingBaseObject).toMatchObject({
      state: "failed",
      failureReason: "target_not_found",
      failureSide: "base",
      failureMessage: "The base revision is not in this Runner's checkout.",
    });
  });

  it("keeps a moved ref's previewed pair intact and resolves the new head next", async () => {
    const issueId = await reviewIssue("moved ref");
    const pending = await preview(issueId, runnerA.runnerId, {
      kind: "manual",
      base: baseSha,
      head: "moving",
    });
    expect(pending.reviewVisitId.length).toBeGreaterThan(0);
    const first = await waitSettled(issueId, pending.id);
    expect(first).toMatchObject({ state: "resolved", baseCommit: baseSha, headCommit: h1 });

    const moved = runGit(primary, ["branch", "-f", "moving", h2]);
    expect(moved.status).toBe(0);

    const stateResponse = await world.api(`/api/issues/${issueId}/review-preflight`, {
      cookie: world.cookie,
    });
    expect(stateResponse.status).toBe(200);
    const state = ReviewPreflightStateResponse.parse(stateResponse.body);
    const kept = state.preflights.find((item) => item.id === first.id);
    expect(kept?.headCommit).toBe(h1);
    expect(kept?.state).toBe("resolved");

    const confirmedResponse = await world.api(
      `/api/issues/${issueId}/review-preflight/${first.id}/confirm`,
      {
        method: "POST",
        cookie: world.cookie,
        body: {
          runnerId: runnerA.runnerId,
          reviewVisitId: first.reviewVisitId,
          requirementsRevisionId: first.requirementsRevisionId,
          baseCommit: baseSha,
          headCommit: h1,
        },
      },
    );
    expect(confirmedResponse.status).toBe(200);
    expect(ReviewTargetConfirmation.parse(confirmedResponse.body)).toMatchObject({
      baseCommit: baseSha,
      headCommit: h1,
      runnerId: runnerA.runnerId,
    });

    const next = await resolveOn(issueId, runnerA.runnerId, baseSha, "moving");
    expect(next).toMatchObject({ state: "resolved", baseCommit: baseSha, headCommit: h2 });
  });

  it("never sends a resolve command to an old Runner without review support", async () => {
    const legacyCheckout = await world.cloneCheckout("legacy-preflight", primary);
    const legacy = await LegacyRunnerClient.enroll({
      baseUrl: world.baseUrl,
      humanCookie: world.cookie,
      workspaceId: world.workspaceId,
      projectId: world.projectId,
      agentId: world.agentId,
      repoPath: legacyCheckout.repo,
      displayName: "legacy-preflight-host",
    });
    await legacy.register();
    await legacy.heartbeat();

    const issueId = await reviewIssue("old runner");
    const stateResponse = await world.api(`/api/issues/${issueId}/review-preflight`, {
      cookie: world.cookie,
    });
    expect(stateResponse.status).toBe(200);
    const state = ReviewPreflightStateResponse.parse(stateResponse.body);
    const option = state.runners.find((runner) => runner.id === legacy.runnerId);
    expect(option?.eligible).toBe(false);
    expect(option?.reasons.map((reason) => reason.code)).toContain("review_support_missing");

    const created = await world.api(`/api/issues/${issueId}/review-preflight`, {
      method: "POST",
      cookie: world.cookie,
      body: {
        runnerId: legacy.runnerId,
        target: { kind: "manual", base: baseSha, head: h1 },
      },
    });
    expect(created.status).toBe(409);
    expect(str(field(created.body, "code"))).toBe("review_capability_unsupported");
    expect(await legacy.poll(0)).toEqual([]);
    expect(legacy.seenCommandKinds).toEqual([]);
    const commands = await world.database.db
      .select({ id: runnerCommands.id })
      .from(runnerCommands)
      .where(eq(runnerCommands.runnerId, legacy.runnerId));
    expect(commands).toEqual([]);
  });

  it("previews the captured handoff pair on its checkout and refuses another checkout", async () => {
    await runnerA.setMode("unpushed");
    try {
      const issueId = await world.createIssue(`captured-${randomUUID()}`);
      await world.dispatch(issueId, runnerA.runnerId);
      await until(async () => {
        const [session] = await world.sessionsOf(issueId);
        return str(field(recordOf(session), "status")) === "completed" ? true : undefined;
      }, 60_000);
      const context = await world.api(`/api/issues/${issueId}/review-context`, {
        cookie: world.cookie,
      });
      expect(context.status).toBe(200);
      const visit = recordOf(list(field(context.body, "visits"))[0]);
      const handoff = recordOf(field(visit, "handoff"));
      expect(field(handoff, "state")).toBe("captured");
      const base = str(field(handoff, "baseCommit"));
      const head = str(field(handoff, "headCommit"));
      expect(base).toMatch(/^[0-9a-f]{40}$/);
      expect(head).toMatch(/^[0-9a-f]{40}$/);

      const resolved = await settleOn(issueId, runnerA.runnerId, { kind: "handoff" });
      expect(resolved).toMatchObject({
        source: "handoff",
        state: "resolved",
        baseInput: base,
        headInput: head,
        baseCommit: base,
        headCommit: head,
      });
      expect(resolved.fileCount).toBeGreaterThan(0);
      expect(resolved.files.map((file) => file.path)).toContain("notes.txt");

      // The peer checkout was cloned before the handoff commit existed, so it
      // genuinely lacks the object and must fail without fetching.
      expect(hasCommit(peer, head)).toBe(false);
      const unavailable = await settleOn(issueId, runnerB.runnerId, { kind: "handoff" });
      expect(unavailable).toMatchObject({
        source: "handoff",
        state: "failed",
        failureReason: "target_not_found",
        failureSide: "head",
      });
    } finally {
      await runnerA.setMode("normal");
    }
  });
});
