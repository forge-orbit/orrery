import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runnerCommands, runnerDispatches } from "../../db/schema.ts";
import {
  field,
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
let checkout: LiveCheckout;
let runner: LiveRunnerProcess;

/**
 * Queue a dispatch straight into the outbox. The REST dispatch guard refuses a
 * second dispatch while the only slot is busy, but a command already in the
 * outbox must still wait for that slot to drain (the #198 invariant).
 */
async function queueDispatchDirectly(issueId: string): Promise<string> {
  const attemptId = `direct-attempt-${issueId}`;
  const dispatchId = `direct-dispatch-${issueId}`;
  await world.database.db.insert(runnerDispatches).values({
    id: dispatchId,
    runnerId: runner.runnerId,
    workspaceId: world.workspaceId,
    projectId: world.projectId,
    issueId,
    requestedByHumanId: world.adminHumanId,
    agentId: world.agentId,
    dispatchAttemptId: attemptId,
    state: "pending",
  });
  const existing = await world.database.db.select().from(runnerCommands);
  const seq = existing.reduce((max, command) => Math.max(max, command.seq), 0) + 1;
  await world.database.db.insert(runnerCommands).values({
    id: `direct-command-${issueId}`,
    runnerId: runner.runnerId,
    dispatchId,
    dispatchAttemptId: attemptId,
    seq,
    kind: "dispatch",
    payload: {
      dispatchId,
      dispatchAttemptId: attemptId,
      issueId,
      projectId: world.projectId,
      workspaceId: world.workspaceId,
      agentId: world.agentId,
    },
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 600_000),
  });
  return issueId;
}

beforeAll(async () => {
  world = await LiveRunnerWorld.start();
  checkout = await world.checkout("primary");
  const enrollment = await world.enroll("e2e-laptop");
  runner = await world.startRunner({
    checkout,
    enrollment,
    name: "e2e-runner",
  });
}, 180_000);

afterAll(async () => {
  await world?.close();
});

describe("orrery-runner against a real Orrery server (#198)", { timeout: 120_000 }, () => {
  it("renews the real lease and completes a clean turn as review with a pruned worktree", async () => {
    await runner.waitOnline();
    // The background probe publishes the stub's advertised models; the Fleet
    // may also hold preset harnesses found on the test machine's PATH.
    const harness = await runner.catalogEntry("custom");
    const models = list(harness.models).map((model) => recordOf(model) ?? {});
    const ids = models.map((model) => str(field(model, "id"))).toSorted();
    expect(ids).toEqual(["stub-deep", "stub-fast", "stub-model-1", "stub-model-2"]);
    const activeModel = models.find((model) => str(field(model, "id")) === "stub-model-1");
    expect(field(activeModel, "reasoningDiscovery")).toBe("known");
    expect(field(activeModel, "defaultEffort")).toBe("low");
    const deep = models.find((model) => str(field(model, "id")) === "stub-deep");
    expect(field(deep, "reasoningDiscovery")).toBe("unknown");
    await runner.setMode("normal");
    const issueId = await world.createIssue("real lease renewal");
    await world.dispatch(issueId, runner.runnerId);
    const session = await until(async () => {
      const active = (await world.sessionsOf(issueId)).find(
        (item) => field(item, "status") === "active",
      );
      return active === undefined ? undefined : active;
    });
    const sessionId = str(field(session, "id"));
    const initialLease = Date.parse(str(field(session, "leaseExpiresAt")));
    const renewed = await until(async () => {
      const current = (await world.sessionsOf(issueId)).find(
        (item) => field(item, "id") === sessionId,
      );
      const lease = Date.parse(str(field(current, "leaseExpiresAt")));
      return lease > initialLease ? true : undefined;
    }, 10_000);
    expect(renewed).toBe(true);
    expect(runner.output).not.toContain("Lease renewal failed");

    const ended = await until(async () => {
      const current = (await world.sessionsOf(issueId)).find(
        (item) => field(item, "id") === sessionId,
      );
      return str(field(current, "status")) === "completed" ? current : undefined;
    });
    expect(str(field(ended, "status"))).toBe("completed");
    // spooled ACP milestones may precede the worktree status activity; find
    // the one that actually carries the worktree report.
    const activity = await until(async () => {
      const found = await world.activitiesOf(issueId, sessionId);
      const report = found.find((item) => field(field(item, "detail"), "worktree") !== undefined);
      return report === undefined ? undefined : report;
    });
    const worktree = field(field(activity, "detail"), "worktree");
    const branch = str(field(worktree, "branch"));
    expect(branch).toMatch(/^orrery\//);
    expect(field(worktree, "preserved")).toBe(false);
    const listed = runGit(checkout, ["worktree", "list", "--porcelain"]).stdout;
    expect(listed).not.toContain(branch);
  });

  it("drains a cancelled process group before an unrelated job can finish", async () => {
    await runner.waitOnline();
    await runner.setMode("ignore-term");
    const firstIssue = await world.createIssue("cancelled dispatch");
    await world.dispatch(firstIssue, runner.runnerId);
    const first = await until(async () => {
      return (await runner.markerEvents()).some((item) => item.event === "hanging")
        ? true
        : undefined;
    });
    expect(first).toBe(true);
    const firstSession = (await world.sessionsOf(firstIssue))[0];
    const firstId = str(field(firstSession, "id"));
    expect(str(field(firstSession, "status"))).toBe("active");

    const stopped = await world.api(`/api/issues/${firstIssue}/work-sessions/stop-request`, {
      method: "POST",
      cookie: world.cookie,
      body: { reason: "integration stop" },
    });
    expect(stopped.status).toBe(200);
    await runner.setMode("normal");
    const secondIssue = await world.createIssue("unrelated dispatch");
    await queueDispatchDirectly(secondIssue);

    await until(async () => {
      const created = (await runner.markerEvents()).filter((item) => item.event === "session/new");
      return created.length === 2 ? true : undefined;
    });
    await until(async () => {
      const recorded = await runner.markerEvents();
      return (
        recorded.some((item) => item.event === "cancel") &&
        recorded.some((item) => item.event === "sigterm")
      );
    });
    await until(async () => {
      const recorded = await runner.markerEvents();
      return (
        recorded.some((item) => item.event === "hanging") &&
        recorded.some((item) => item.event === "grandchild")
      );
    });
    const recorded = await runner.markerEvents();
    const stubPid = Number(recorded.find((item) => item.event === "hanging")?.pid ?? -1);
    const grandchildPid = Number(recorded.find((item) => item.event === "grandchild")?.pid ?? -1);
    expect(stubPid).toBeGreaterThan(0);
    expect(grandchildPid).toBeGreaterThan(0);

    await until(async () => {
      const current = (await world.sessionsOf(secondIssue))[0];
      return str(field(current, "status")) === "completed" ? true : undefined;
    });
    expect(str(field((await world.sessionsOf(firstIssue))[0], "status"))).toBe("released");
    expect(str(field(firstSession, "id"))).toBe(firstId);

    for (const pid of [stubPid, grandchildPid]) {
      await until(async () => {
        try {
          process.kill(pid, 0);
          return undefined;
        } catch {
          return true;
        }
      });
    }
  });

  it("releases a crashed turn and preserves a dirty worktree with a report", async () => {
    if (runner.child.exitCode !== null) {
      throw new Error(`runner child exited: ${runner.child.exitCode}\n${runner.output}`);
    }
    await runner.waitOnline();
    await runner.setMode("crash");
    const crashIssue = await world.createIssue("crashed dispatch");
    await world.dispatch(crashIssue, runner.runnerId);
    const crashed = await until(async () => {
      const current = (await world.sessionsOf(crashIssue))[0];
      return str(field(current, "status")) === "released" ? current : undefined;
    });
    expect(str(field(crashed, "status"))).toBe("released");

    await runner.waitOnline();
    await runner.setMode("dirty");
    const dirtyIssue = await world.createIssue("dirty dispatch");
    await world.dispatch(dirtyIssue, runner.runnerId);
    const dirtySession = await until(async () => {
      const current = (await world.sessionsOf(dirtyIssue))[0];
      return str(field(current, "status")) === "completed" ? current : undefined;
    });
    const dirtyId = str(field(dirtySession, "id"));
    const activity = await until(async () => {
      const found = await world.activitiesOf(dirtyIssue, dirtyId);
      return found.some((item) => str(field(item, "summary")).includes("preserved"))
        ? found
        : undefined;
    });
    const worktree = field(
      field(
        activity.find((item) => str(field(item, "summary")).includes("preserved")),
        "detail",
      ),
      "worktree",
    );
    expect(field(worktree, "dirty")).toBe(true);
    expect(field(worktree, "preserved")).toBe(true);
    const branch = str(field(worktree, "branch"));
    const listed = runGit(checkout, ["worktree", "list", "--porcelain"]).stdout;
    expect(listed).toContain(branch);

    const dirtyContext = await world.api(`/api/issues/${dirtyIssue}/review-context`, {
      cookie: world.cookie,
    });
    expect(dirtyContext.status).toBe(200);
    const dirtyHandoff = recordOf(
      field(recordOf(list(field(dirtyContext.body, "visits"))[0]), "handoff"),
    );
    expect(field(dirtyHandoff, "state")).toBe("awaiting_commit");
    expect(field(dirtyHandoff, "branchName")).toBe(branch);
    expect(str(field(dirtyHandoff, "baseCommit"))).toMatch(/^[0-9a-f]{40}$/);
    expect(field(dirtyHandoff, "headCommit")).toBe(null);
  });

  it("captures a clean committed handoff and leaves an early agent stop for manual selection", async () => {
    await runner.waitOnline();
    await runner.setMode("unpushed");
    const issueId = await world.createIssue("committed handoff");
    await world.dispatch(issueId, runner.runnerId);
    await until(async () => {
      const current = (await world.sessionsOf(issueId))[0];
      return str(field(current, "status")) === "completed" ? true : undefined;
    });
    const context = await world.api(`/api/issues/${issueId}/review-context`, {
      cookie: world.cookie,
    });
    expect(context.status).toBe(200);
    const visit = recordOf(list(field(context.body, "visits"))[0]);
    const handoff = recordOf(field(visit, "handoff"));
    expect(field(handoff, "state")).toBe("captured");
    expect(str(field(handoff, "baseCommit"))).toMatch(/^[0-9a-f]{40}$/);
    expect(str(field(handoff, "headCommit"))).toMatch(/^[0-9a-f]{40}$/);
    expect(field(handoff, "sourceRunnerId")).toBe(runner.runnerId);
    expect(str(field(handoff, "branchName"))).toMatch(/^orrery\//);

    await runner.waitOnline();
    await runner.setMode("self-stop");
    const earlyIssueId = await world.createIssue("early agent stop");
    await world.dispatch(earlyIssueId, runner.runnerId);
    await until(async () => {
      const current = (await world.sessionsOf(earlyIssueId))[0];
      return str(field(current, "status")) === "completed" ? true : undefined;
    });
    const earlyContext = await world.api(`/api/issues/${earlyIssueId}/review-context`, {
      cookie: world.cookie,
    });
    expect(earlyContext.status).toBe(200);
    const earlyVisit = recordOf(list(field(earlyContext.body, "visits"))[0]);
    const earlyHandoff = recordOf(field(earlyVisit, "handoff"));
    expect(field(earlyHandoff, "state")).toBe("manual");
    expect(field(earlyHandoff, "reason")).toBe("session_ended");
  });

  it("carries the requester prompt into the ACP turn after the preamble", async () => {
    await runner.waitOnline();
    await runner.setMode("normal");
    const issueId = await world.createIssue("prompted dispatch");
    await world.dispatch(issueId, runner.runnerId, {
      prompt: "Use the additive migration strategy.",
    });
    await until(async () => {
      const current = (await world.sessionsOf(issueId))[0];
      return str(field(current, "status")) === "completed" ? true : undefined;
    });
    const prompted = (await runner.markerEvents()).filter(
      (item) =>
        typeof item.text === "string" && item.text.includes("Use the additive migration strategy."),
    );
    expect(prompted.length).toBeGreaterThan(0);
    const first = prompted[0];
    if (first === undefined) throw new Error("no prompted marker recorded");
    const text = String(first.text);
    // The operational preamble comes first, then the explicit section header.
    expect(text.indexOf("Do not write outside this worktree.")).toBeGreaterThan(-1);
    const headerIndex = text.indexOf("Additional instructions from the requester:");
    expect(headerIndex).toBeGreaterThan(text.indexOf("Do not write outside this worktree."));
    expect(text.indexOf("Use the additive migration strategy.")).toBeGreaterThan(headerIndex);
  });
});
