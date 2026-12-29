/**
 * #442: staged-upgrade rollout baseline for send-back & re-dispatch (#438).
 *
 * Exercises two authenticated serving instances over one real Postgres database
 * with independent restart and rollout policy changes, pinned pre-#415 and
 * pre-#442 health stubs, the pinned legacy Runner client (revision `5aa2cda`),
 * and a real `orrery-runner` process without pinned-commit support.
 */
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LEGACY_PROTOCOL_REVISION, LegacyRunnerClient } from "./legacy-runner-fixture.ts";
import {
  closeHttpServer,
  field,
  list,
  LiveRunnerWorld,
  recordOf,
  str,
  until,
  type LiveServerInstance,
} from "./live-runner-fixture.ts";

const execFileAsync = promisify(execFile);
const RELEASE_SCRIPT = fileURLToPath(
  new URL("../../../../../scripts/check-review-release.mjs", import.meta.url),
);

interface CliResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runReleaseCheck(args: readonly string[]): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [RELEASE_SCRIPT, ...args], {
      encoding: "utf8",
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const code = field(error, "code");
    const stdout = field(error, "stdout");
    const stderr = field(error, "stderr");
    return {
      status: typeof code === "number" ? code : 1,
      stdout: typeof stdout === "string" ? stdout : "",
      stderr: typeof stderr === "string" ? stderr : "",
    };
  }
}

const compatStubs: Server[] = [];

async function serveHealthStub(body: Record<string, unknown>, status = 200): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url !== "/healthz" && req.url !== "/readyz") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  compatStubs.push(server);
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("stub did not bind a port");
  return `http://127.0.0.1:${String(address.port)}`;
}

async function waitForCompleted(
  world: LiveRunnerWorld,
  instance: LiveServerInstance,
  issueId: string,
): Promise<Record<string, unknown>> {
  return await until(async () => {
    const response = await instance.api(`/api/issues/${issueId}/work-sessions/all`, {
      cookie: world.cookie,
    });
    if (response.status !== 200) return undefined;
    const [session] = list(response.body);
    const record = recordOf(session);
    return str(field(record, "status")) === "completed" ? record : undefined;
  }, 60_000);
}

let world: LiveRunnerWorld;
let secondary: LiveServerInstance;

beforeAll(async () => {
  world = await LiveRunnerWorld.start({
    reviewInspection: false,
    reviewVerification: false,
    sendBackRedispatch: false,
    integrationReviewAttempts: false,
  });
  secondary = await world.startInstance("secondary", {
    reviewInspection: false,
    reviewVerification: false,
    sendBackRedispatch: false,
  });
}, 180_000);

afterAll(async () => {
  await Promise.all(compatStubs.splice(0).map((server) => closeHttpServer(server)));
  await world?.close();
});

describe("send-back & re-dispatch staged upgrade baseline (#442)", { timeout: 180_000 }, () => {
  it("runs two authenticated instances over one DB with default-off rollout metadata", async () => {
    const primaryUrl = world.primary.baseUrl;
    const secondaryUrl = secondary.baseUrl;
    expect(secondaryUrl).not.toBe(primaryUrl);

    for (const instance of [world.primary, secondary]) {
      for (const path of ["/healthz", "/readyz"] as const) {
        const health = await instance.health(path);
        expect(health.status).toBe(200);
        expect(health.body).toMatchObject({
          status: "ok",
          reviewRelease: {
            protocolVersion: 1,
            inspectionEnabled: false,
            verificationEnabled: false,
            sendBackRedispatch: { protocolVersion: 1, enabled: false },
          },
        });
      }
    }

    // Human cookie issued by primary authenticates against secondary over the shared DB.
    const createdOnPrimary = await world.primary.api(`/api/projects/${world.projectId}/issues`, {
      method: "POST",
      cookie: world.cookie,
      body: { title: "shared db visibility check" },
    });
    expect(createdOnPrimary.status).toBe(201);
    const issueId = str(field(createdOnPrimary.body, "id"));
    const readOnSecondary = await secondary.api(`/api/issues/${issueId}`, { cookie: world.cookie });
    expect(readOnSecondary.status).toBe(200);
    expect(str(field(readOnSecondary.body, "id"))).toBe(issueId);

    const protocolOk = await runReleaseCheck([
      "--send-back-redispatch",
      "--protocol-only",
      "--instance",
      primaryUrl,
      "--instance",
      secondaryUrl,
    ]);
    expect(protocolOk.status).toBe(0);
    expect(protocolOk.stdout).toContain("sendBackRedispatch=disabled(1)");

    const gateClosed = await runReleaseCheck([
      "--send-back-redispatch",
      "--instance",
      primaryUrl,
      "--instance",
      secondaryUrl,
    ]);
    expect(gateClosed.status).toBe(1);
    expect(gateClosed.stderr).toContain("all-instance gate: send-back & re-dispatch is disabled");
  });

  it("rejects incompatible pre-#415 and pre-#442 instances while preserving review checks", async () => {
    const pre415 = await serveHealthStub({ status: "ok", version: "pre-415" });
    const pre442 = await serveHealthStub({
      status: "ok",
      version: "pre-442",
      reviewRelease: { protocolVersion: 1, inspectionEnabled: true, verificationEnabled: true },
    });

    const mixedPre415 = await runReleaseCheck([
      "--send-back-redispatch",
      "--protocol-only",
      "--instance",
      world.primary.baseUrl,
      "--instance",
      pre415,
    ]);
    expect(mixedPre415.status).toBe(1);
    expect(mixedPre415.stdout).toContain(`${pre415}:`);
    expect(mixedPre415.stdout).toContain("sendBackRedispatch=incompatible(unknown)");
    expect(mixedPre415.stderr).toContain("mixed-version refusal");

    const mixedPre442 = await runReleaseCheck([
      "--send-back-redispatch",
      "--protocol-only",
      "--instance",
      world.primary.baseUrl,
      "--instance",
      pre442,
    ]);
    expect(mixedPre442.status).toBe(1);
    expect(mixedPre442.stdout).toContain(`${pre442}:`);
    expect(mixedPre442.stdout).toContain("sendBackRedispatch=incompatible(unknown)");
    expect(mixedPre442.stderr).toContain("mixed-version refusal");

    // Existing review release controls continue accepting the pre-#442 server.
    const existingReviewOk = await runReleaseCheck(["--verification", "--instance", pre442]);
    expect(existingReviewOk.status).toBe(0);
  });

  it("keeps ordinary send-back and Todo delegation working across mixed rollout and restart", async () => {
    const primaryUrl = world.primary.baseUrl;
    const secondaryUrl = secondary.baseUrl;

    // Step 1: upgrade/enable secondary only (mixed fleet).
    await secondary.restart({ sendBackRedispatch: true });
    expect(secondary.baseUrl).toBe(secondaryUrl);
    expect((await secondary.health()).body).toMatchObject({
      reviewRelease: { sendBackRedispatch: { protocolVersion: 1, enabled: true } },
    });
    expect((await world.primary.health()).body).toMatchObject({
      reviewRelease: { sendBackRedispatch: { protocolVersion: 1, enabled: false } },
    });

    const mixedProtocolOk = await runReleaseCheck([
      "--send-back-redispatch",
      "--protocol-only",
      "--instance",
      primaryUrl,
      "--instance",
      secondaryUrl,
    ]);
    expect(mixedProtocolOk.status).toBe(0);

    const mixedGateRefused = await runReleaseCheck([
      "--send-back-redispatch",
      "--instance",
      primaryUrl,
      "--instance",
      secondaryUrl,
    ]);
    expect(mixedGateRefused.status).toBe(1);
    expect(mixedGateRefused.stderr).toContain(primaryUrl);
    expect(mixedGateRefused.stderr).toContain(
      "all-instance gate: send-back & re-dispatch is disabled",
    );

    // Prepare a real checkout and unsupported runner + pinned legacy client against secondary.
    const runnerCheckout = await world.checkout("staged-runner");
    const legacyCheckout = await world.cloneCheckout("staged-legacy", runnerCheckout);
    const enrollment = await world.enroll("staged-host", {
      cookie: world.cookie,
      instance: secondary,
    });
    const runner = await world.startRunner({
      checkout: runnerCheckout,
      enrollment,
      name: "staged-runner",
      instance: secondary,
    });
    const legacy = await LegacyRunnerClient.enroll({
      baseUrl: secondaryUrl,
      humanCookie: world.cookie,
      workspaceId: world.workspaceId,
      projectId: world.projectId,
      agentId: world.agentId,
      repoPath: legacyCheckout.repo,
      displayName: "staged-legacy-host",
    });
    await legacy.register();
    await legacy.heartbeat();

    // Create an issue in Review on primary before stopping primary.
    const issueCreated = await world.primary.api(`/api/projects/${world.projectId}/issues`, {
      method: "POST",
      cookie: world.cookie,
      body: { title: "send-back during primary restart" },
    });
    expect(issueCreated.status).toBe(201);
    const sentBackIssueId = str(field(issueCreated.body, "id"));
    expect(
      (
        await world.primary.api(`/api/issues/${sentBackIssueId}`, {
          method: "PATCH",
          cookie: world.cookie,
          body: { status: "review" },
        })
      ).status,
    ).toBe(200);

    // Step 2: stop primary to simulate a rolling restart.
    await world.primary.stop();
    expect(world.primary.running).toBe(false);

    const unavailableGate = await runReleaseCheck([
      "--send-back-redispatch",
      "--instance",
      primaryUrl,
      "--instance",
      secondaryUrl,
    ]);
    expect(unavailableGate.status).toBe(1);
    expect(unavailableGate.stdout).toContain("sendBackRedispatch=unavailable");
    expect(unavailableGate.stderr).toContain(primaryUrl);

    const unavailableProto = await runReleaseCheck([
      "--send-back-redispatch",
      "--protocol-only",
      "--instance",
      primaryUrl,
      "--instance",
      secondaryUrl,
    ]);
    expect(unavailableProto.status).toBe(1);
    expect(unavailableProto.stderr).toContain(primaryUrl);

    // Existing client continues to send back via secondary during primary downtime.
    const sentBack = await secondary.api(`/api/issues/${sentBackIssueId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Please keep ordinary send-back working during rollout." },
    });
    expect(sentBack.status).toBe(200);
    expect(str(field(sentBack.body, "status"))).toBe("todo");

    // Unsupported pinned legacy runner executes ordinary Todo delegation during downtime.
    const legacyDispatch = await secondary.api(`/api/issues/${sentBackIssueId}/dispatches`, {
      method: "POST",
      cookie: world.cookie,
      body: { runnerId: legacy.runnerId },
    });
    expect(legacyDispatch.status).toBe(201);
    const legacyDispatchId = str(field(legacyDispatch.body, "id"));
    const command = await legacy.waitForDispatch();
    expect(command.dispatchId).toBe(legacyDispatchId);
    expect(legacy.seenCommandKinds).toEqual(["dispatch"]);
    await legacy.accept(command.dispatchId);
    await legacy.ack(command.seq);
    expect(str(field(await legacy.renew(), "status"))).toBe("active");
    expect(
      await legacy.stream([
        {
          seq: 1,
          kind: "event",
          eventType: "legacy.rollout",
          summary: `${LEGACY_PROTOCOL_REVISION}: completed during restart`,
        },
      ]),
    ).toBe(1);
    expect(str(field(await legacy.stop("review"), "status"))).toBe("completed");

    // Real runner CLI without pinned-commit support also executes ordinary Todo work during downtime.
    const runnerIssue = await secondary.api(`/api/projects/${world.projectId}/issues`, {
      method: "POST",
      cookie: world.cookie,
      body: { title: "ordinary runner work during primary restart" },
    });
    expect(runnerIssue.status).toBe(201);
    const runnerIssueId = str(field(runnerIssue.body, "id"));
    const runnerDispatch = await secondary.api(`/api/issues/${runnerIssueId}/dispatches`, {
      method: "POST",
      cookie: world.cookie,
      body: { runnerId: runner.runnerId },
    });
    expect(runnerDispatch.status).toBe(201);
    await waitForCompleted(world, secondary, runnerIssueId);

    // Step 3: bring primary back on the same URL with the gate enabled.
    await world.primary.restart({ sendBackRedispatch: true });
    expect(world.primary.baseUrl).toBe(primaryUrl);
    expect(world.primary.running).toBe(true);

    // Writes performed on secondary during downtime are visible on restarted primary.
    const afterRestart = await world.primary.api(`/api/issues/${sentBackIssueId}`, {
      cookie: world.cookie,
    });
    expect(afterRestart.status).toBe(200);
    expect(str(field(afterRestart.body, "status"))).toBe("review");

    // Both instances now pass the send-back & re-dispatch check independently of inspection/verification.
    const allReady = await runReleaseCheck([
      "--send-back-redispatch",
      "--instance",
      primaryUrl,
      "--instance",
      secondaryUrl,
    ]);
    expect(allReady.status).toBe(0);
    expect(allReady.stdout).toContain("including send-back & re-dispatch gate");

    // Existing inspection and verification checks remain closed and independent.
    const inspectionStillClosed = await runReleaseCheck([
      "--instance",
      primaryUrl,
      "--instance",
      secondaryUrl,
    ]);
    expect(inspectionStillClosed.status).toBe(1);
    expect(inspectionStillClosed.stderr).toContain("review inspection is disabled");

    const verificationStillClosed = await runReleaseCheck([
      "--verification",
      "--instance",
      primaryUrl,
      "--instance",
      secondaryUrl,
    ]);
    expect(verificationStillClosed.status).toBe(1);
    expect(verificationStillClosed.stderr).toContain("review verification is disabled");

    // Step 4: rolling back one instance immediately fails the all-instance gate again.
    await world.primary.restart({ sendBackRedispatch: false });
    const rolledBack = await runReleaseCheck([
      "--send-back-redispatch",
      "--instance",
      primaryUrl,
      "--instance",
      secondaryUrl,
    ]);
    expect(rolledBack.status).toBe(1);
    expect(rolledBack.stderr).toContain(primaryUrl);
    expect(rolledBack.stderr).toContain("all-instance gate: send-back & re-dispatch is disabled");

    // Step 5: a failed restart preserves the last successfully booted policy.
    await secondary.stop();
    const portBlocker = createServer((_, res) => {
      res.writeHead(503).end();
    });
    await new Promise<void>((resolve) => {
      portBlocker.listen(secondary.port, "127.0.0.1", () => {
        resolve();
      });
    });
    try {
      await expect(secondary.restart({ sendBackRedispatch: false })).rejects.toThrow(
        /EADDRINUSE|in use/i,
      );
      expect(secondary.running).toBe(false);
      expect(secondary.policy.sendBackRedispatch).toBe(true);
    } finally {
      await closeHttpServer(portBlocker);
    }
    await secondary.restart();
    expect(secondary.running).toBe(true);
    expect((await secondary.health("/readyz")).body).toMatchObject({
      reviewRelease: { sendBackRedispatch: { protocolVersion: 1, enabled: true } },
    });
  });
});
