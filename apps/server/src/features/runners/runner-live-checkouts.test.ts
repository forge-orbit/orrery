import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runnerHosts } from "../../db/schema.ts";
import { LEGACY_PROTOCOL_REVISION, LegacyRunnerClient } from "./legacy-runner-fixture.ts";
import {
  field,
  hasCommit,
  headCommit,
  list,
  LiveRunnerWorld,
  recordOf,
  str,
  until,
  type LiveCheckout,
  type LiveEnrollment,
  type LiveRunnerProcess,
} from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let primary: LiveCheckout;
let peer: LiveCheckout;
let primaryHead: string;
let peerHead: string;
let enrollmentA: LiveEnrollment;
let enrollmentB: LiveEnrollment;
let runnerA: LiveRunnerProcess;
let runnerB: LiveRunnerProcess;

/** Existing Todo work ends as Review when the agent hands off cleanly. */
async function waitForCompleted(issueId: string): Promise<Record<string, unknown>> {
  return await until(async () => {
    const [session] = await world.sessionsOf(issueId);
    const record = recordOf(session);
    return str(field(record, "status")) === "completed" ? record : undefined;
  }, 60_000);
}

beforeAll(async () => {
  world = await LiveRunnerWorld.start();
  primary = await world.checkout("primary");
  // A peer checkout cloned before primary advances: it is a valid checkout of
  // the same project that genuinely does not contain the new commit, like a
  // machine that has not fetched yet.
  peer = await world.cloneCheckout("peer", primary);
  primaryHead = await world.commit(
    primary,
    "implementation-head.txt",
    "implementation head\n",
    "implementation head",
  );
  peerHead = await world.commit(peer, "peer-only.txt", "peer local work\n", "peer local work");

  enrollmentA = await world.enroll("live-host-a");
  enrollmentB = await world.enroll("live-host-b");
  runnerA = await world.startRunner({
    checkout: primary,
    enrollment: enrollmentA,
    name: "runner-a",
  });
  runnerB = await world.startRunner({
    checkout: peer,
    enrollment: enrollmentB,
    name: "runner-b",
  });
}, 180_000);

afterAll(async () => {
  await world?.close();
});

describe("live Runner checkouts (#402)", { timeout: 180_000 }, () => {
  it("runs existing Todo work on two enrolled checkouts with different object availability", async () => {
    // Both checkout HEADs exist only locally. Neither clone can see the other
    // side's commit, and no fetch happens implicitly.
    expect(headCommit(primary)).toBe(primaryHead);
    expect(headCommit(peer)).toBe(peerHead);
    expect(hasCommit(primary, primaryHead)).toBe(true);
    expect(hasCommit(primary, peerHead)).toBe(false);
    expect(hasCommit(peer, peerHead)).toBe(true);
    expect(hasCommit(peer, primaryHead)).toBe(false);

    const fleet = await world.fleet();
    const a = fleet.find((item) => str(field(item, "id")) === runnerA.runnerId);
    const b = fleet.find((item) => str(field(item, "id")) === runnerB.runnerId);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(str(field(a, "repoFingerprint"))).toBe(primary.fingerprint);
    expect(str(field(b, "repoFingerprint"))).toBe(peer.fingerprint);
    expect(primary.fingerprint).not.toBe(peer.fingerprint);
    expect(list(field(a, "capabilities"))).toEqual([]);
    expect(list(field(b, "capabilities"))).toEqual([]);
    expect(str(field(a, "presence"))).toBe("online");
    expect(str(field(b, "presence"))).toBe("online");

    const issueA = await world.createIssue("existing todo work on the primary checkout");
    await world.dispatch(issueA, runnerA.runnerId);
    const sessionA = await waitForCompleted(issueA);
    expect(str(field(sessionA, "status"))).toBe("completed");
    expect(await world.issueStatus(issueA)).toBe("review");

    const issueB = await world.createIssue("existing todo work on the peer checkout");
    await world.dispatch(issueB, runnerB.runnerId);
    const sessionB = await waitForCompleted(issueB);
    expect(str(field(sessionB, "status"))).toBe("completed");
    expect(await world.issueStatus(issueB)).toBe("review");

    // Each checkout's agent ran its own issue and never saw the other's.
    const promptsA = (await runnerA.markerEvents()).filter((item) => item.event === "prompt");
    const promptsB = (await runnerB.markerEvents()).filter((item) => item.event === "prompt");
    expect(promptsA.some((item) => String(item.text).includes(issueA))).toBe(true);
    expect(promptsA.every((item) => !String(item.text).includes(issueB))).toBe(true);
    expect(promptsB.some((item) => String(item.text).includes(issueB))).toBe(true);
    expect(promptsB.every((item) => !String(item.text).includes(issueA))).toBe(true);

    // Running Todo work performed no implicit fetch, so the original
    // object-availability gap is still exactly what it was.
    expect(hasCommit(primary, primaryHead)).toBe(true);
    expect(hasCommit(primary, peerHead)).toBe(false);
    expect(hasCommit(peer, peerHead)).toBe(true);
    expect(hasCommit(peer, primaryHead)).toBe(false);
  });

  it("restarts a Runner without enrolling again or changing its identity", async () => {
    const runnerId = runnerB.runnerId;
    const credentialFile = join(enrollmentB.configDir, "runner-credential.json");
    const credentialBefore = await readFile(credentialFile, "utf8");

    await runnerB.stop();
    expect(runnerB.child.exitCode).not.toBeNull();

    runnerB = await world.startRunner({
      checkout: peer,
      enrollment: enrollmentB,
      name: "runner-b",
    });
    expect(runnerB.runnerId).toBe(runnerId);

    const restarted = (await world.fleet()).find((item) => str(field(item, "id")) === runnerId);
    expect(str(field(restarted, "hostId"))).toBe(enrollmentB.hostId);
    expect(str(field(restarted, "presence"))).toBe("online");
    expect(await readFile(credentialFile, "utf8")).toBe(credentialBefore);
    const hosts = await world.database.db
      .select()
      .from(runnerHosts)
      .where(eq(runnerHosts.id, enrollmentB.hostId));
    expect(hosts).toHaveLength(1);
    // Nothing in the restart re-ran the device-code flow, so the Fleet still
    // holds one host and one Runner for that checkout.
    expect(
      (await world.fleet()).filter(
        (item) =>
          str(field(item, "hostId")) === enrollmentB.hostId &&
          str(field(item, "repoFingerprint")) === peer.fingerprint,
      ),
    ).toHaveLength(1);

    const issueId = await world.createIssue("todo work after a Runner restart");
    await world.dispatch(issueId, runnerId);
    await waitForCompleted(issueId);
    expect(await world.issueStatus(issueId)).toBe("review");
    const prompts = (await runnerB.markerEvents()).filter((item) => item.event === "prompt");
    expect(prompts.some((item) => String(item.text).includes(issueId))).toBe(true);
  });

  it("keeps a pinned legacy runner protocol client working for Todo work", async () => {
    // A third checkout: same project history, no objects from either side
    // beyond its own clone.
    const legacyCheckout = await world.cloneCheckout("legacy", primary);
    const legacy = await LegacyRunnerClient.enroll({
      baseUrl: world.baseUrl,
      humanCookie: world.cookie,
      workspaceId: world.workspaceId,
      projectId: world.projectId,
      agentId: world.agentId,
      repoPath: legacyCheckout.repo,
      displayName: "legacy-host",
    });
    await legacy.register();
    expect(legacy.runnerId).not.toBe("");
    await legacy.heartbeat();

    const fleet = await world.fleet();
    const legacyRunner = fleet.find((item) => str(field(item, "id")) === legacy.runnerId);
    expect(str(field(legacyRunner, "repoFingerprint"))).toBe(legacyCheckout.fingerprint);
    expect(list(field(legacyRunner, "capabilities"))).toEqual([]);
    expect(str(field(legacyRunner, "presence"))).toBe("online");

    const issueId = await world.createIssue("existing todo work on a legacy runner");
    const dispatchId = await world.dispatch(issueId, legacy.runnerId);
    const command = await legacy.waitForDispatch();
    expect(command.kind).toBe("dispatch");
    expect(command.dispatchId).toBe(dispatchId);
    expect(command.payload.issueId).toBe(issueId);
    expect(legacy.seenCommandKinds).toEqual(["dispatch"]);

    const acceptance = await legacy.accept(command.dispatchId);
    await legacy.ack(command.seq);
    expect(acceptance.dispatchId).toBe(dispatchId);
    expect(acceptance.issueId).toBe(issueId);
    expect(acceptance.token.startsWith("orr_dt_")).toBe(true);

    const renewed = await legacy.renew();
    expect(str(field(renewed, "status"))).toBe("active");

    const summary = `${LEGACY_PROTOCOL_REVISION}: legacy client completed todo work`;
    expect(
      await legacy.stream([
        {
          seq: 1,
          kind: "event",
          eventType: "legacy.baseline",
          summary,
          data: { source: "legacy-runner-fixture" },
        },
      ]),
    ).toBe(1);

    const stopped = await legacy.stop("review");
    expect(str(field(stopped, "status"))).toBe("completed");
    expect(await world.issueStatus(issueId)).toBe("review");
    const [session] = await world.sessionsOf(issueId);
    expect(str(field(session, "status"))).toBe("completed");

    // The human can read the pinned client's stream and the settled Dispatch.
    const stream = await world.api(
      `/api/runners/${legacy.runnerId}/dispatches/${dispatchId}/stream?afterSeq=0`,
      { cookie: world.cookie },
    );
    expect(stream.status).toBe(200);
    expect(
      list(field(stream.body, "chunks")).some((chunk) => str(field(chunk, "summary")) === summary),
    ).toBe(true);
    const dispatches = await world.api(`/api/issues/${issueId}/dispatches`, {
      cookie: world.cookie,
    });
    expect(dispatches.status).toBe(200);
    expect(
      list(field(dispatches.body, "dispatches")).some(
        (item) => str(field(item, "id")) === dispatchId && str(field(item, "state")) === "ended",
      ),
    ).toBe(true);
  });
});
