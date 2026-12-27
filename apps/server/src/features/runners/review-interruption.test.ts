/**
 * #409: interrupting Review attempts leaves no reviewer behind. The fixture
 * drives the real server, Postgres, REST and runner outbox: queued and live
 * attempts warn on issue and queue reads, every human exit settles the
 * Dispatch, revokes tokens, ends the Work session and queues cancellation,
 * stale expectations answer the shared 409 review_conflict Problem, and host
 * revocation cancels through the same cascade.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { createTrace } from "vitest-spock";
import {
  ExpectedReview,
  IssueReviewContext,
  Problem,
  ReviewQueueResponse,
  ReviewTarget,
  ReviewTargetCommit,
} from "@orrery/contract";
import {
  browserSessions,
  dispatchTokens,
  humans,
  issueReviewVisits,
  issues,
  notifications,
  projectActivity,
  projects,
  reviewAttemptTerminations,
  reviewReports,
  runnerCommands,
  runnerDispatches,
  runners,
  workSessions,
  workspaceMemberships,
} from "../../db/schema.ts";
import { createProjectsService } from "../projects/index.ts";
import { tokenHash } from "../../platform/tokens.ts";
import {
  field,
  headCommit,
  list,
  LiveRunnerWorld,
  recordOf,
  str,
  type LiveCheckout,
  type LiveEnrollment,
} from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let enrollment: LiveEnrollment;
let runnerId: string;
let checkout: LiveCheckout;
let baseSha: string;
let headSha: string;

beforeAll(async () => {
  world = await LiveRunnerWorld.start();
  enrollment = await world.enroll("interruption-host");
  runnerId = await world.registerRunner(enrollment.credential);
  checkout = await world.checkout("interruption");
  baseSha = headCommit(checkout);
  headSha = await world.commit(checkout, "change.txt", "interrupt me\n");
}, 180_000);

afterAll(async () => {
  await world.close();
});

async function reviewIssue(): Promise<string> {
  const issueId = await world.createIssue(`interrupt-${randomUUID()}`);
  await world.moveToReview(issueId);
  return issueId;
}

async function contextOf(issueId: string): Promise<IssueReviewContext> {
  const response = await world.api(`/api/issues/${issueId}/review-context`, {
    cookie: world.cookie,
  });
  expect(response.status).toBe(200);
  return IssueReviewContext.parse(response.body);
}

async function insertMember(): Promise<{ humanId: string; email: string; cookie: string }> {
  const email = `review-member-${randomUUID()}@example.com`;
  const [human] = await world.database.db
    .insert(humans)
    .values({
      id: randomUUID(),
      email,
      passwordHash: "scrypt$anything",
      emailVerifiedAt: sql`statement_timestamp()`,
    })
    .returning({ id: humans.id });
  if (human === undefined) throw new Error("member human was not created");
  const token = randomBytes(32).toString("base64url");
  await world.database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId: human.id,
    tokenHash: tokenHash(token),
    expiresAt: sql`statement_timestamp() + interval '1 hour'`,
  });
  return { humanId: human.id, email, cookie: `orrery_session=${token}` };
}

async function createSharedProject(): Promise<{ workspaceId: string; projectId: string }> {
  const workspace = await world.api("/api/workspaces", {
    method: "POST",
    cookie: world.cookie,
    body: { name: `Shared review ${randomUUID()}` },
  });
  if (workspace.status !== 201) {
    throw new Error(`shared workspace creation failed: ${JSON.stringify(workspace.body)}`);
  }
  const workspaceId = str(field(workspace.body, "id"));
  const project = await world.api(`/api/workspaces/${workspaceId}/projects`, {
    method: "POST",
    cookie: world.cookie,
    body: {
      name: "Shared review project",
      key: `SR${randomBytes(3).toString("hex").toUpperCase()}`,
    },
  });
  if (project.status !== 201) {
    throw new Error(`shared project creation failed: ${JSON.stringify(project.body)}`);
  }
  return { workspaceId, projectId: str(field(project.body, "id")) };
}

async function addSharedMemberWithRunner(workspaceId: string, projectId: string) {
  const member = await insertMember();
  await world.database.db.insert(workspaceMemberships).values({
    id: randomUUID(),
    workspaceId,
    humanId: member.humanId,
    isOwner: false,
  });
  const grant = await world.api(`/api/projects/${projectId}/access`, {
    method: "PATCH",
    cookie: world.cookie,
    body: { email: member.email, level: "contribute" },
  });
  if (grant.status !== 200) {
    throw new Error(`project grant failed: ${JSON.stringify(grant.body)}`);
  }
  const agent = await world.api("/api/agents", {
    method: "POST",
    cookie: member.cookie,
    body: { name: `member-agent-${randomUUID().slice(0, 8)}` },
  });
  if (agent.status !== 201) {
    throw new Error(`member agent creation failed: ${JSON.stringify(agent.body)}`);
  }
  const agentId = str(field(agent.body, "id"));
  const host = await world.enroll(`shared-host-${randomUUID().slice(0, 8)}`, {
    cookie: member.cookie,
    humanId: member.humanId,
  });
  const registeredRunnerId = await world.registerRunner(host.credential, {
    agentId,
    workspaceId,
    projectId,
  });
  return { ...member, agentId, host, runnerId: registeredRunnerId };
}

async function createSharedReviewIssue(projectId: string): Promise<string> {
  const issue = await world.api(`/api/projects/${projectId}/issues`, {
    method: "POST",
    cookie: world.cookie,
    body: { title: `shared-review-${randomUUID()}` },
  });
  if (issue.status !== 201) {
    throw new Error(`shared issue creation failed: ${JSON.stringify(issue.body)}`);
  }
  const issueId = str(field(issue.body, "id"));
  const moved = await world.api(`/api/issues/${issueId}`, {
    method: "PATCH",
    cookie: world.cookie,
    body: { status: "review" },
  });
  if (moved.status !== 200) {
    throw new Error(`shared issue move to review failed: ${JSON.stringify(moved.body)}`);
  }
  return issueId;
}

async function assertReviewAttemptCancelled(
  issueId: string,
  attempt: {
    dispatchId: string;
    dispatchAttemptId: string;
    sessionId: string;
    reviewerToken: string;
  },
  expectedReason: string,
) {
  expect(await world.issueStatus(issueId)).toBe("review");
  expect((await dispatchRow(attempt.dispatchId))?.state).toBe("ended");
  expect((await sessionRow(attempt.sessionId))?.status).toBe("released");
  const tokens = await world.database.db
    .select({ revokedAt: dispatchTokens.revokedAt })
    .from(dispatchTokens)
    .where(eq(dispatchTokens.dispatchId, attempt.dispatchId));
  expect(tokens.length).toBeGreaterThan(0);
  expect(tokens.every((row) => row.revokedAt !== null)).toBe(true);
  const commands = await commandsForAttempt(attempt.dispatchAttemptId);
  const cancel = commands.find((row) => row.kind === "cancel");
  expect(cancel).toBeDefined();
  expect(recordOf(cancel?.payload)?.reason).toBe(expectedReason);
  const terminations = await world.database.db
    .select()
    .from(reviewAttemptTerminations)
    .where(eq(reviewAttemptTerminations.dispatchId, attempt.dispatchId));
  expect(terminations).toHaveLength(1);
  expect(terminations[0]?.reason).toBe("cancelled");
  expect(terminations[0]?.workSessionId).toBe(attempt.sessionId);
  const reviewActivities = await world.database.db
    .select({ id: projectActivity.id })
    .from(projectActivity)
    .where(
      and(eq(projectActivity.issueId, issueId), eq(projectActivity.type, "issue_review_cancelled")),
    );
  expect(reviewActivities).toHaveLength(1);
  const resultNotifications = await world.database.db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.issueId, issueId), eq(notifications.kind, "review_result")));
  expect(resultNotifications).toHaveLength(0);
  expect((await contextOf(issueId)).interruption).toBeNull();
  const late = await world.api(`/api/issues/${issueId}/work-sessions/progress`, {
    method: "POST",
    token: attempt.reviewerToken,
    body: { summary: "late write after authority loss" },
  });
  expect(late.status).toBe(401);
}

async function expectedFromContext(context: IssueReviewContext): Promise<ExpectedReview> {
  const interruption = context.interruption;
  const openVisit = context.visits.find((visit) => visit.exitedAt === null);
  return {
    visitId: interruption?.visitId ?? openVisit?.id ?? null,
    attemptId: interruption?.attempt?.dispatchId ?? null,
    target: interruption?.attempt?.target ?? null,
  };
}

async function queueItem(issueId: string) {
  const response = await world.api(`/api/workspaces/${world.workspaceId}/review-queue`, {
    cookie: world.cookie,
  });
  expect(response.status).toBe(200);
  const queue = ReviewQueueResponse.parse(response.body);
  return [...queue.waitingOnYou, ...queue.everyoneElse].find((item) => item.id === issueId);
}

async function dispatchRow(dispatchId: string) {
  const [row] = await world.database.db
    .select()
    .from(runnerDispatches)
    .where(eq(runnerDispatches.id, dispatchId));
  return row;
}

async function sessionRow(sessionId: string) {
  const [row] = await world.database.db
    .select()
    .from(workSessions)
    .where(eq(workSessions.id, sessionId));
  return row;
}

async function commandsForAttempt(dispatchAttemptId: string) {
  return world.database.db
    .select()
    .from(runnerCommands)
    .where(eq(runnerCommands.dispatchAttemptId, dispatchAttemptId))
    .orderBy(asc(runnerCommands.seq));
}

async function observeInterruption(issueId: string, options: { lateAccepted?: boolean } = {}) {
  const [issue] = await world.database.db
    .select({ status: issues.status })
    .from(issues)
    .where(eq(issues.id, issueId));
  if (issue === undefined) throw new Error("the trace issue was not found");
  const [openVisit] = await world.database.db
    .select({ id: issueReviewVisits.id })
    .from(issueReviewVisits)
    .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)))
    .limit(1);
  const [latest] = await world.database.db
    .select({
      id: runnerDispatches.id,
      state: runnerDispatches.state,
      dispatchAttemptId: runnerDispatches.dispatchAttemptId,
    })
    .from(runnerDispatches)
    .where(and(eq(runnerDispatches.issueId, issueId), eq(runnerDispatches.purpose, "review")))
    .orderBy(desc(runnerDispatches.createdAt), desc(runnerDispatches.id))
    .limit(1);
  const [termination] =
    latest === undefined
      ? []
      : await world.database.db
          .select({ reason: reviewAttemptTerminations.reason })
          .from(reviewAttemptTerminations)
          .where(eq(reviewAttemptTerminations.dispatchId, latest.id))
          .limit(1);
  const [report] =
    latest === undefined
      ? []
      : await world.database.db
          .select({ id: reviewReports.id })
          .from(reviewReports)
          .where(eq(reviewReports.dispatchId, latest.id))
          .limit(1);
  // Ended without a termination row stays outside the modeled labels so trace
  // conformance fails instead of aliasing missing termination history.
  const attempt =
    latest === undefined
      ? "NoAttempt"
      : report !== undefined
        ? "Reported"
        : latest.state === "pending"
          ? "Queued"
          : latest.state === "active"
            ? "Running"
            : latest.state === "uncertain"
              ? "Uncertain"
              : latest.state === "ended" && termination?.reason === "cancelled"
                ? "Cancelled"
                : latest.state === "ended" && termination?.reason === "failed"
                  ? "Failed"
                  : latest.state === "ended" && termination?.reason === "expired"
                    ? "Expired"
                    : "Unterminated";
  const [activeSession] = await world.database.db
    .select({ id: workSessions.id })
    .from(workSessions)
    .where(and(eq(workSessions.issueId, issueId), eq(workSessions.status, "active")))
    .limit(1);
  const [liveToken] =
    latest === undefined
      ? []
      : await world.database.db
          .select({ id: dispatchTokens.id })
          .from(dispatchTokens)
          .where(and(eq(dispatchTokens.dispatchId, latest.id), isNull(dispatchTokens.revokedAt)))
          .limit(1);
  const [queuedCommand] =
    latest === undefined || latest.state !== "pending"
      ? []
      : await world.database.db
          .select({ id: runnerCommands.id })
          .from(runnerCommands)
          .where(
            and(
              eq(runnerCommands.dispatchId, latest.id),
              eq(runnerCommands.kind, "dispatch"),
              isNull(runnerCommands.ackedAt),
            ),
          )
          .limit(1);
  const [cancelCommand] =
    latest === undefined
      ? []
      : await world.database.db
          .select({ id: runnerCommands.id })
          .from(runnerCommands)
          .where(
            and(
              eq(runnerCommands.dispatchAttemptId, latest.dispatchAttemptId),
              eq(runnerCommands.kind, "cancel"),
            ),
          )
          .limit(1);
  const cancelEnqueued = cancelCommand !== undefined;
  return {
    issue_status: issue.status === "review" ? "Review" : issue.status === "todo" ? "Todo" : "Done",
    visit_open: openVisit !== undefined,
    attempt,
    session_active: activeSession !== undefined,
    token_live: liveToken !== undefined,
    queued_work: queuedCommand !== undefined,
    cancel_enqueued: cancelEnqueued,
    active_cancelled: attempt === "Cancelled" && cancelEnqueued,
    late_accepted: options.lateAccepted ?? false,
  };
}

describe("review interruption across human paths (#409)", () => {
  it("accepts 40 and 64 hex character review target commits", () => {
    const sha1 = "a".repeat(40);
    const sha256 = "b".repeat(64);
    expect(ReviewTargetCommit.parse(sha1)).toBe(sha1);
    expect(ReviewTargetCommit.parse(sha256)).toBe(sha256);
    expect(ReviewTarget.parse({ baseSha: sha256, headSha: sha1 })).toEqual({
      baseSha: sha256,
      headSha: sha1,
    });
    expect(
      ExpectedReview.parse({
        visitId: "visit-1",
        attemptId: null,
        target: { baseSha: sha256, headSha: sha256 },
      }).target?.baseSha,
    ).toBe(sha256);
    expect(ReviewTargetCommit.safeParse("a".repeat(41)).success).toBe(false);
  });

  it("warns for a queued attempt and retires queued work on send-back", async () => {
    const issueId = await reviewIssue();
    const pending = await world.seedPendingReviewAttempt(issueId, runnerId, {
      baseSha,
      headSha,
    });

    const context = await contextOf(issueId);
    expect(context.interruption?.attempt?.state).toBe("queued");
    expect(context.interruption?.attempt?.dispatchId).toBe(pending.dispatchId);
    expect(context.interruption?.visitId).toBe(pending.reviewVisitId);
    expect(context.interruption?.warning).toContain("cancel");
    const queuedItem = await queueItem(issueId);
    expect(queuedItem?.visitId).toBe(pending.reviewVisitId);
    expect(queuedItem?.interruption?.attempt?.state).toBe("queued");
    expect(queuedItem?.interruption?.warning).toContain("cancel");

    const expected = await expectedFromContext(context);
    const sentBack = await world.api(`/api/issues/${issueId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Please adjust the queued attempt.", expectedReview: expected },
    });
    expect(sentBack.status).toBe(200);
    expect(await world.issueStatus(issueId)).toBe("todo");

    const dispatch = await dispatchRow(pending.dispatchId);
    expect(dispatch?.state).toBe("ended");
    expect(dispatch?.endedAt).not.toBeNull();
    const [visit] = await world.database.db
      .select({ exitedAt: issueReviewVisits.exitedAt })
      .from(issueReviewVisits)
      .where(
        and(
          eq(issueReviewVisits.issueId, issueId),
          eq(issueReviewVisits.id, pending.reviewVisitId),
        ),
      );
    expect(visit?.exitedAt).not.toBeNull();

    const commands = await commandsForAttempt(pending.dispatchAttemptId);
    const dispatchCommand = commands.find((row) => row.kind === "dispatch");
    expect(dispatchCommand?.ackedAt).not.toBeNull();
    expect(commands.some((row) => row.kind === "cancel")).toBe(false);
    expect((await contextOf(issueId)).interruption).toBeNull();
  });

  it("stops a review immediately and fences later writes with the shared conflict", async () => {
    const issueId = await reviewIssue();
    const first = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });
    const firstContext = await contextOf(issueId);
    expect(firstContext.interruption?.attempt?.state).toBe("running");
    expect(firstContext.interruption?.attempt?.dispatchId).toBe(first.dispatchId);
    const firstExpected = await expectedFromContext(firstContext);

    const stopped = await world.api(`/api/issues/${issueId}/work-sessions/stop-request`, {
      method: "POST",
      cookie: world.cookie,
      body: { reason: "review stopped by human", expectedReview: firstExpected },
    });
    if (stopped.status !== 200) throw new Error(JSON.stringify(stopped.body));
    expect(stopped.status).toBe(200);
    expect(field(stopped.body, "status")).toBe("released");
    expect(await world.issueStatus(issueId)).toBe("review");

    const firstDispatch = await dispatchRow(first.dispatchId);
    expect(firstDispatch?.state).toBe("ended");
    const firstSession = await sessionRow(first.sessionId);
    expect(firstSession?.status).toBe("released");
    const [token] = await world.database.db
      .select({ revokedAt: dispatchTokens.revokedAt })
      .from(dispatchTokens)
      .where(eq(dispatchTokens.dispatchId, first.dispatchId));
    expect(token?.revokedAt).not.toBeNull();
    const firstCommands = await commandsForAttempt(first.dispatchAttemptId);
    const cancel = firstCommands.find((row) => row.kind === "cancel");
    expect(cancel).toBeDefined();
    expect(recordOf(cancel?.payload)?.reason).toBe("review stopped by human");

    // Fresh attempt is visible; the old expected state is rejected stale.
    const second = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });
    const stale = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { status: "todo", expectedReview: firstExpected },
    });
    expect(stale.status).toBe(409);
    expect(field(stale.body, "code")).toBe("review_conflict");
    expect(Problem.parse(stale.body)).toMatchObject({
      status: 409,
      code: "review_conflict",
      review: { issueId },
    });
    const review = recordOf(field(stale.body, "review"));
    expect(field(review, "issueId")).toBe(issueId);
    const current = recordOf(field(review, "current"));
    const currentAttempt = recordOf(field(current, "attempt"));
    expect(field(currentAttempt, "dispatchId")).toBe(second.dispatchId);
    expect(field(currentAttempt, "state")).toBe("running");
    const expected = recordOf(field(review, "expected"));
    expect(field(expected, "attemptId")).toBe(first.dispatchId);
    expect(await world.issueStatus(issueId)).toBe("review");
    expect((await sessionRow(second.sessionId))?.status).toBe("active");

    // Rejected stale writes: the stopped attempt's live credential cannot write.
    const staleWrite = await world.api(`/api/issues/${issueId}/work-sessions/progress`, {
      method: "POST",
      token: first.reviewerToken,
      body: { summary: "late write after stop" },
    });
    expect(staleWrite.status).toBe(401);

    const secondContext = await contextOf(issueId);
    const secondExpected = await expectedFromContext(secondContext);
    const moved = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { status: "todo", expectedReview: secondExpected },
    });
    expect(moved.status).toBe(200);
    expect(await world.issueStatus(issueId)).toBe("todo");
    expect((await sessionRow(second.sessionId))?.status).toBe("released");
    expect((await dispatchRow(second.dispatchId))?.state).toBe("ended");
    const secondCommands = await commandsForAttempt(second.dispatchAttemptId);
    expect(secondCommands.filter((row) => row.kind === "cancel")).toHaveLength(1);
  });

  it("validates the full bulk selection and cancels mixed queued and live attempts", async () => {
    const liveIssueId = await reviewIssue();
    const queuedIssueId = await reviewIssue();
    const live = await world.seedReviewAttempt(liveIssueId, runnerId, { baseSha, headSha });
    const queued = await world.seedPendingReviewAttempt(queuedIssueId, runnerId, {
      baseSha,
      headSha,
    });
    const liveExpected = await expectedFromContext(await contextOf(liveIssueId));
    const queuedExpected = await expectedFromContext(await contextOf(queuedIssueId));

    const missing = await world.api(`/api/workspaces/${world.workspaceId}/review-queue/accept`, {
      method: "POST",
      cookie: world.cookie,
      body: {
        issueIds: [liveIssueId, queuedIssueId],
        expectedReviews: [{ issueId: liveIssueId, ...liveExpected }],
      },
    });
    expect(missing.status).toBe(409);
    expect(field(missing.body, "code")).toBe("review_conflict");
    expect(await world.issueStatus(liveIssueId)).toBe("review");
    expect(await world.issueStatus(queuedIssueId)).toBe("review");
    expect((await sessionRow(live.sessionId))?.status).toBe("active");

    const stale = await world.api(`/api/workspaces/${world.workspaceId}/review-queue/accept`, {
      method: "POST",
      cookie: world.cookie,
      body: {
        issueIds: [liveIssueId, queuedIssueId],
        expectedReviews: [
          { issueId: liveIssueId, ...liveExpected },
          {
            issueId: queuedIssueId,
            ...queuedExpected,
            attemptId: "stale-attempt",
          },
        ],
      },
    });
    expect(stale.status).toBe(409);
    expect(field(stale.body, "code")).toBe("review_conflict");
    expect(await world.issueStatus(liveIssueId)).toBe("review");
    expect((await dispatchRow(queued.dispatchId))?.state).toBe("pending");

    const extra = await world.api(`/api/workspaces/${world.workspaceId}/review-queue/accept`, {
      method: "POST",
      cookie: world.cookie,
      body: {
        issueIds: [liveIssueId],
        expectedReviews: [
          { issueId: liveIssueId, ...liveExpected },
          { issueId: queuedIssueId, ...queuedExpected },
        ],
      },
    });
    expect(extra.status).toBe(409);
    expect(field(extra.body, "code")).toBe("review_conflict");
    expect(await world.issueStatus(liveIssueId)).toBe("review");

    const accepted = await world.api(`/api/workspaces/${world.workspaceId}/review-queue/accept`, {
      method: "POST",
      cookie: world.cookie,
      body: {
        issueIds: [liveIssueId, queuedIssueId],
        expectedReviews: [
          { issueId: liveIssueId, ...liveExpected },
          { issueId: queuedIssueId, ...queuedExpected },
        ],
      },
    });
    expect(accepted.status).toBe(200);
    expect(field(accepted.body, "acceptedCount")).toBe(2);
    const cancellations = field(accepted.body, "cancelledReviews");
    expect(Array.isArray(cancellations) ? cancellations : []).toHaveLength(2);
    expect(await world.issueStatus(liveIssueId)).toBe("done");
    expect(await world.issueStatus(queuedIssueId)).toBe("done");
    expect((await sessionRow(live.sessionId))?.status).toBe("released");
    expect((await dispatchRow(live.dispatchId))?.state).toBe("ended");
    expect((await dispatchRow(queued.dispatchId))?.state).toBe("ended");
    expect(
      (await commandsForAttempt(live.dispatchAttemptId)).filter((row) => row.kind === "cancel"),
    ).toHaveLength(1);
    expect(
      (await commandsForAttempt(queued.dispatchAttemptId)).some((row) => row.kind === "cancel"),
    ).toBe(false);
    expect((await contextOf(liveIssueId)).interruption).toBeNull();
    expect((await contextOf(queuedIssueId)).interruption).toBeNull();
  });

  it("interrupts an active bulk selection when expectedReviews is omitted", async () => {
    const issueId = await reviewIssue();
    const queued = await world.seedPendingReviewAttempt(issueId, runnerId, { baseSha, headSha });

    const accepted = await world.api(`/api/workspaces/${world.workspaceId}/review-queue/accept`, {
      method: "POST",
      cookie: world.cookie,
      body: { issueIds: [issueId] },
    });
    expect(accepted.status).toBe(200);
    expect(field(accepted.body, "acceptedCount")).toBe(1);
    const cancellations = field(accepted.body, "cancelledReviews");
    expect(Array.isArray(cancellations) ? cancellations : []).toHaveLength(1);
    expect(await world.issueStatus(issueId)).toBe("done");
    expect((await dispatchRow(queued.dispatchId))?.state).toBe("ended");
  });

  it("cancels a live review when its host is revoked, leaving the issue in Review", async () => {
    const host = await world.enroll(`revocation-host-${randomUUID()}`);
    const hostRunnerId = await world.registerRunner(host.credential);
    const issueId = await reviewIssue();
    const attempt = await world.seedReviewAttempt(issueId, hostRunnerId, { baseSha, headSha });

    const revoked = await world.api(`/api/runner-hosts/${host.hostId}/revoke`, {
      method: "POST",
      cookie: world.cookie,
      body: {},
    });
    expect(revoked.status).toBe(200);
    expect(await world.issueStatus(issueId)).toBe("review");
    expect((await dispatchRow(attempt.dispatchId))?.state).toBe("ended");
    expect((await sessionRow(attempt.sessionId))?.status).not.toBe("active");
    const [token] = await world.database.db
      .select({ revokedAt: dispatchTokens.revokedAt })
      .from(dispatchTokens)
      .where(eq(dispatchTokens.dispatchId, attempt.dispatchId));
    expect(token?.revokedAt).not.toBeNull();
    const commands = await commandsForAttempt(attempt.dispatchAttemptId);
    expect(commands.some((row) => row.kind === "cancel")).toBe(true);
    expect((await contextOf(issueId)).interruption).toBeNull();

    const late = await world.api(`/api/issues/${issueId}`, {
      token: attempt.reviewerToken,
    });
    expect(late.status).toBe(401);
  });

  it("retires a queued review without a cancel command when its host is revoked", async () => {
    const host = await world.enroll(`queued-revocation-${randomUUID()}`);
    const hostRunnerId = await world.registerRunner(host.credential);
    const issueId = await reviewIssue();
    const pending = await world.seedPendingReviewAttempt(issueId, hostRunnerId, {
      baseSha,
      headSha,
    });
    const before = await commandsForAttempt(pending.dispatchAttemptId);
    expect(before.some((row) => row.kind === "dispatch" && row.ackedAt === null)).toBe(true);

    const revoked = await world.api(`/api/runner-hosts/${host.hostId}/revoke`, {
      method: "POST",
      cookie: world.cookie,
      body: {},
    });
    expect(revoked.status).toBe(200);
    expect((await dispatchRow(pending.dispatchId))?.state).toBe("ended");
    const after = await commandsForAttempt(pending.dispatchAttemptId);
    expect(after.some((row) => row.kind === "cancel")).toBe(false);
    expect(
      after.filter((row) => row.kind === "dispatch").every((row) => row.ackedAt !== null),
    ).toBe(true);
    expect(await world.issueStatus(issueId)).toBe("review");
    expect((await contextOf(issueId)).interruption).toBeNull();
  });

  it("cancels a review attempt when project access is downgraded or removed", async () => {
    const { workspaceId, projectId } = await createSharedProject();
    const member = await addSharedMemberWithRunner(workspaceId, projectId);
    const downgradedIssue = await createSharedReviewIssue(projectId);
    const downgradedAttempt = await world.seedReviewAttempt(downgradedIssue, member.runnerId, {
      baseSha,
      headSha,
    });
    expect((await contextOf(downgradedIssue)).interruption?.attempt?.dispatchId).toBe(
      downgradedAttempt.dispatchId,
    );

    const downgraded = await world.api(`/api/projects/${projectId}/access`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { email: member.email, level: "read" },
    });
    expect(downgraded.status).toBe(200);
    await assertReviewAttemptCancelled(downgradedIssue, downgradedAttempt, "access_revoked");

    const restored = await world.api(`/api/projects/${projectId}/access`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { email: member.email, level: "contribute" },
    });
    expect(restored.status).toBe(200);
    const removedIssue = await createSharedReviewIssue(projectId);
    const removedAttempt = await world.seedReviewAttempt(removedIssue, member.runnerId, {
      baseSha,
      headSha,
    });
    const removed = await world.api(`/api/projects/${projectId}/access/${member.humanId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(removed.status).toBe(204);
    await assertReviewAttemptCancelled(removedIssue, removedAttempt, "access_revoked");
  });

  it("cancels a review attempt when its workspace member is removed", async () => {
    const { workspaceId, projectId } = await createSharedProject();
    const member = await addSharedMemberWithRunner(workspaceId, projectId);
    const issueId = await createSharedReviewIssue(projectId);
    const attempt = await world.seedReviewAttempt(issueId, member.runnerId, {
      baseSha,
      headSha,
    });

    const removed = await world.api(`/api/workspaces/${workspaceId}/members/${member.humanId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(removed.status).toBe(204);
    await assertReviewAttemptCancelled(issueId, attempt, "member_removed");
  });

  it("cancels a review attempt when its human is deactivated", async () => {
    const { workspaceId, projectId } = await createSharedProject();
    const member = await addSharedMemberWithRunner(workspaceId, projectId);
    const issueId = await createSharedReviewIssue(projectId);
    const attempt = await world.seedReviewAttempt(issueId, member.runnerId, {
      baseSha,
      headSha,
    });

    const deactivated = await world.api(`/api/admin/accounts/${member.humanId}/deactivate`, {
      method: "POST",
      cookie: world.cookie,
      body: {},
    });
    expect(deactivated.status).toBe(200);
    await assertReviewAttemptCancelled(issueId, attempt, "human_deactivated");
  });

  it("records queued cancellation history, expires once and preserves uncertain attempts", async () => {
    // A queued attempt has no Work session: cancellation still leaves durable
    // termination history (null workSessionId) and one cancelled activity.
    const queuedIssueId = await reviewIssue();
    const queuedAttempt = await world.seedPendingReviewAttempt(queuedIssueId, runnerId, {
      baseSha,
      headSha,
    });
    const queuedExpected = await expectedFromContext(await contextOf(queuedIssueId));
    const queuedSentBack = await world.api(`/api/issues/${queuedIssueId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Queued attempt cancelled.", expectedReview: queuedExpected },
    });
    expect(queuedSentBack.status).toBe(200);
    expect((await dispatchRow(queuedAttempt.dispatchId))?.state).toBe("ended");
    const queuedTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, queuedAttempt.dispatchId));
    expect(queuedTerminations).toHaveLength(1);
    expect(queuedTerminations[0]?.reason).toBe("cancelled");
    expect(queuedTerminations[0]?.workSessionId).toBeNull();
    const queuedActivities = await world.database.db
      .select({ id: projectActivity.id })
      .from(projectActivity)
      .where(
        and(
          eq(projectActivity.issueId, queuedIssueId),
          eq(projectActivity.type, "issue_review_cancelled"),
        ),
      );
    expect(queuedActivities).toHaveLength(1);
    const queuedAttempts = list(
      (await world.api(`/api/issues/${queuedIssueId}/review-attempts`, { cookie: world.cookie }))
        .body,
    );
    const queuedState = recordOf(queuedAttempts[0]) ?? {};
    expect(field(queuedState, "state")).toBe("cancelled");
    expect(field(queuedState, "terminationReason")).toBe("cancelled");
    expect(field(queuedState, "workSessionId")).toBeNull();
    const queuedCommands = await commandsForAttempt(queuedAttempt.dispatchAttemptId);
    expect(queuedCommands.some((row) => row.kind === "cancel")).toBe(false);
    expect(
      queuedCommands.filter((row) => row.kind === "dispatch").every((row) => row.ackedAt !== null),
    ).toBe(true);

    // A lapsed lease cancelled by a human decision records expired exactly once
    // and sends one review_result notification instead of duplicating on cancel.
    const expiredIssueId = await reviewIssue();
    const expiredAttempt = await world.seedReviewAttempt(expiredIssueId, runnerId, {
      baseSha,
      headSha,
    });
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${expiredAttempt.sessionId}
    `;
    const expiredExpected = await expectedFromContext(await contextOf(expiredIssueId));
    const expiredSentBack = await world.api(`/api/issues/${expiredIssueId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Expired attempt cancelled.", expectedReview: expiredExpected },
    });
    expect(expiredSentBack.status).toBe(200);
    const expiredTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, expiredAttempt.dispatchId));
    expect(expiredTerminations).toHaveLength(1);
    expect(expiredTerminations[0]?.reason).toBe("expired");
    const expiredActivities = await world.database.db
      .select({ id: projectActivity.id })
      .from(projectActivity)
      .where(
        and(
          eq(projectActivity.issueId, expiredIssueId),
          eq(projectActivity.type, "issue_review_expired"),
        ),
      );
    expect(expiredActivities).toHaveLength(1);
    const expiredNotifications = await world.database.db
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(eq(notifications.issueId, expiredIssueId), eq(notifications.kind, "review_result")),
      );
    expect(expiredNotifications).toHaveLength(1);

    // An uncertain attempt on a deactivated member's Runner still awaits human
    // resolution: session/tokens end, but the Dispatch stays uncertain and no
    // termination/activity is fabricated until the human resolves it.
    const { workspaceId, projectId } = await createSharedProject();
    const member = await addSharedMemberWithRunner(workspaceId, projectId);
    const uncertainIssueId = await createSharedReviewIssue(projectId);
    const uncertainAttempt = await world.seedReviewAttempt(uncertainIssueId, member.runnerId, {
      baseSha,
      headSha,
    });
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, uncertainAttempt.dispatchId));
    const deactivated = await world.api(`/api/admin/accounts/${member.humanId}/deactivate`, {
      method: "POST",
      cookie: world.cookie,
      body: {},
    });
    expect(deactivated.status).toBe(200);
    expect(await world.issueStatus(uncertainIssueId)).toBe("review");
    const uncertainRow = await dispatchRow(uncertainAttempt.dispatchId);
    expect(uncertainRow?.state).toBe("uncertain");
    expect(uncertainRow?.needsHumanResolution).toBe(true);
    expect((await sessionRow(uncertainAttempt.sessionId))?.status).not.toBe("active");
    const tokens = await world.database.db
      .select({ revokedAt: dispatchTokens.revokedAt })
      .from(dispatchTokens)
      .where(eq(dispatchTokens.dispatchId, uncertainAttempt.dispatchId));
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every((row) => row.revokedAt !== null)).toBe(true);
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, uncertainAttempt.dispatchId)),
    ).toHaveLength(0);
    expect(
      await world.database.db
        .select({ id: projectActivity.id })
        .from(projectActivity)
        .where(
          and(
            eq(projectActivity.issueId, uncertainIssueId),
            eq(projectActivity.type, "issue_review_cancelled"),
          ),
        ),
    ).toHaveLength(0);
    const resolved = await world.api(
      `/api/runners/dispatches/${uncertainAttempt.dispatchId}/resolve`,
      { method: "POST", cookie: world.cookie, body: { outcome: "released" } },
    );
    expect(resolved.status).toBe(200);
    const resolvedTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, uncertainAttempt.dispatchId));
    expect(resolvedTerminations).toHaveLength(1);
    expect(resolvedTerminations[0]?.reason).toBe("cancelled");
    const resolvedActivities = await world.database.db
      .select({ id: projectActivity.id })
      .from(projectActivity)
      .where(
        and(
          eq(projectActivity.issueId, uncertainIssueId),
          eq(projectActivity.type, "issue_review_cancelled"),
        ),
      );
    expect(resolvedActivities).toHaveLength(1);
  });

  it("preserves uncertain review attempts through project access downgrade and removal", async () => {
    const { workspaceId, projectId } = await createSharedProject();
    const member = await addSharedMemberWithRunner(workspaceId, projectId);
    const assertPreserved = async (
      issueId: string,
      attempt: { dispatchId: string; sessionId: string },
    ) => {
      expect(await world.issueStatus(issueId)).toBe("review");
      const row = await dispatchRow(attempt.dispatchId);
      expect(row?.state).toBe("uncertain");
      expect(row?.needsHumanResolution).toBe(true);
      expect((await sessionRow(attempt.sessionId))?.status).not.toBe("active");
      const tokens = await world.database.db
        .select({ revokedAt: dispatchTokens.revokedAt })
        .from(dispatchTokens)
        .where(eq(dispatchTokens.dispatchId, attempt.dispatchId));
      expect(tokens.length).toBeGreaterThan(0);
      expect(tokens.every((token) => token.revokedAt !== null)).toBe(true);
      expect(
        await world.database.db
          .select()
          .from(reviewAttemptTerminations)
          .where(eq(reviewAttemptTerminations.dispatchId, attempt.dispatchId)),
      ).toHaveLength(0);
      expect(
        await world.database.db
          .select({ id: projectActivity.id })
          .from(projectActivity)
          .where(
            and(
              eq(projectActivity.issueId, issueId),
              eq(projectActivity.type, "issue_review_cancelled"),
            ),
          ),
      ).toHaveLength(0);
    };
    const resolveUncertain = async (dispatchId: string) => {
      const resolved = await world.api(`/api/runners/dispatches/${dispatchId}/resolve`, {
        method: "POST",
        cookie: world.cookie,
        body: { outcome: "released" },
      });
      expect(resolved.status).toBe(200);
    };

    // Downgrade: member keeps read access; the uncertain attempt survives.
    const downgradedIssue = await createSharedReviewIssue(projectId);
    const downgradedAttempt = await world.seedReviewAttempt(downgradedIssue, member.runnerId, {
      baseSha,
      headSha,
    });
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, downgradedAttempt.dispatchId));
    const downgraded = await world.api(`/api/projects/${projectId}/access`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { email: member.email, level: "read" },
    });
    expect(downgraded.status).toBe(200);
    await assertPreserved(downgradedIssue, downgradedAttempt);
    await resolveUncertain(downgradedAttempt.dispatchId);
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, downgradedAttempt.dispatchId)),
    ).toMatchObject([{ reason: "cancelled" }]);

    // Removal: same preservation, then the owner can still settle explicitly.
    const restored = await world.api(`/api/projects/${projectId}/access`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { email: member.email, level: "contribute" },
    });
    expect(restored.status).toBe(200);
    const removedIssue = await createSharedReviewIssue(projectId);
    const removedAttempt = await world.seedReviewAttempt(removedIssue, member.runnerId, {
      baseSha,
      headSha,
    });
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, removedAttempt.dispatchId));
    const removed = await world.api(`/api/projects/${projectId}/access/${member.humanId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(removed.status).toBe(204);
    await assertPreserved(removedIssue, removedAttempt);
    await resolveUncertain(removedAttempt.dispatchId);
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, removedAttempt.dispatchId)),
    ).toMatchObject([{ reason: "cancelled" }]);
  });

  it("records termination history for review attempts settled by project transfer", async () => {
    const { workspaceId, projectId } = await createSharedProject();
    const transferRunnerId = await world.registerRunner(enrollment.credential, {
      workspaceId,
      projectId,
    });
    const uncertainIssue = await createSharedReviewIssue(projectId);
    const uncertainAttempt = await world.seedReviewAttempt(uncertainIssue, transferRunnerId, {
      baseSha,
      headSha,
    });
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, uncertainAttempt.dispatchId));
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${uncertainAttempt.sessionId}
    `;
    const pendingIssue = await createSharedReviewIssue(projectId);
    const pendingAttempt = await world.seedPendingReviewAttempt(pendingIssue, transferRunnerId, {
      baseSha,
      headSha,
    });

    const destination = await world.api("/api/workspaces", {
      method: "POST",
      cookie: world.cookie,
      body: { name: `transfer-dest-${randomUUID().slice(0, 8)}` },
    });
    expect(destination.status).toBe(201);
    const destinationWorkspaceId = str(field(destination.body, "id"));
    const blocked = await world.api(`/api/projects/${projectId}/transfer/complete`, {
      method: "POST",
      cookie: world.cookie,
      body: { destinationWorkspaceId },
    });
    expect(blocked.status).toBe(409);
    const stillUncertain = await dispatchRow(uncertainAttempt.dispatchId);
    expect(stillUncertain?.state).toBe("uncertain");
    expect(stillUncertain?.needsHumanResolution).toBe(true);

    const resolved = await world.api(
      `/api/runners/dispatches/${uncertainAttempt.dispatchId}/resolve`,
      {
        method: "POST",
        cookie: world.cookie,
        body: { outcome: "released" },
      },
    );
    expect(resolved.status).toBe(200);

    const transferred = await world.api(`/api/projects/${projectId}/transfer/complete`, {
      method: "POST",
      cookie: world.cookie,
      body: { destinationWorkspaceId },
    });
    expect(transferred.status).toBe(200);

    const uncertainRow = await dispatchRow(uncertainAttempt.dispatchId);
    expect(uncertainRow?.state).toBe("ended");
    expect(uncertainRow?.needsHumanResolution).toBe(false);
    const uncertainTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, uncertainAttempt.dispatchId));
    expect(uncertainTerminations).toHaveLength(1);
    expect(uncertainTerminations[0]?.reason).toBe("expired");
    expect(
      await world.database.db
        .select({ id: projectActivity.id })
        .from(projectActivity)
        .where(
          and(
            eq(projectActivity.issueId, uncertainIssue),
            eq(projectActivity.type, "issue_review_expired"),
          ),
        ),
    ).toHaveLength(1);
    const uncertainNotifications = await world.database.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.humanId, world.adminHumanId),
          eq(notifications.issueId, uncertainIssue),
          eq(notifications.kind, "review_result"),
        ),
      );
    expect(uncertainNotifications).toHaveLength(1);

    const pendingRow = await dispatchRow(pendingAttempt.dispatchId);
    expect(pendingRow?.state).toBe("ended");
    const pendingTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, pendingAttempt.dispatchId));
    expect(pendingTerminations).toHaveLength(1);
    expect(pendingTerminations[0]?.reason).toBe("cancelled");
    expect(
      await world.database.db
        .select({ id: projectActivity.id })
        .from(projectActivity)
        .where(
          and(
            eq(projectActivity.issueId, pendingIssue),
            eq(projectActivity.type, "issue_review_cancelled"),
          ),
        ),
    ).toHaveLength(1);
  });

  it("conforms interruption transitions to review_interruption.spock (spock trace)", async () => {
    // Live reviewer stopped by a human, then a late write rejected.
    const liveIssueId = await reviewIssue();
    const liveTrace = createTrace(await observeInterruption(liveIssueId));
    const active = await world.seedReviewAttempt(liveIssueId, runnerId, { baseSha, headSha });
    liveTrace.step("start_attempt", await observeInterruption(liveIssueId));
    const stopExpected = await expectedFromContext(await contextOf(liveIssueId));
    const stopped = await world.api(`/api/issues/${liveIssueId}/work-sessions/stop-request`, {
      method: "POST",
      cookie: world.cookie,
      body: { expectedReview: stopExpected },
    });
    expect(stopped.status).toBe(200);
    liveTrace.step("stop_review", await observeInterruption(liveIssueId));
    const staleStop = await world.api(`/api/issues/${liveIssueId}/work-sessions/stop-request`, {
      method: "POST",
      cookie: world.cookie,
      body: { expectedReview: stopExpected },
    });
    expect(staleStop.status).toBe(409);
    expect(field(staleStop.body, "code")).toBe("review_conflict");
    expect(Problem.parse(staleStop.body)).toMatchObject({
      status: 409,
      code: "review_conflict",
      review: { issueId: liveIssueId },
    });
    const lateWrite = await world.api(`/api/issues/${liveIssueId}/work-sessions/progress`, {
      method: "POST",
      token: active.reviewerToken,
      body: { summary: "late write" },
    });
    expect(lateWrite.status).toBe(401);
    liveTrace.step(
      "late_write",
      await observeInterruption(liveIssueId, {
        lateAccepted: lateWrite.status >= 200 && lateWrite.status < 300,
      }),
    );
    await expect(liveTrace).toConformTo("spec/review_interruption.spock", {
      model: "safe",
      requireAllFields: true,
    });

    // Queued reviewer retired by Send back without a runner cancel command.
    const queuedIssueId = await reviewIssue();
    const queuedTrace = createTrace(await observeInterruption(queuedIssueId));
    await world.seedPendingReviewAttempt(queuedIssueId, runnerId, { baseSha, headSha });
    queuedTrace.step("queue_attempt", await observeInterruption(queuedIssueId));
    const queuedExpected = await expectedFromContext(await contextOf(queuedIssueId));
    const sentBack = await world.api(`/api/issues/${queuedIssueId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Not yet.", expectedReview: queuedExpected },
    });
    expect(sentBack.status).toBe(200);
    queuedTrace.step("send_back", await observeInterruption(queuedIssueId));
    const staleQueuedSendBack = await world.api(`/api/issues/${queuedIssueId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Too late.", expectedReview: queuedExpected },
    });
    expect(staleQueuedSendBack.status).toBe(409);
    expect(field(staleQueuedSendBack.body, "code")).toBe("review_conflict");
    await expect(queuedTrace).toConformTo("spec/review_interruption.spock", {
      model: "safe",
      requireAllFields: true,
    });

    // Live reviewer sent back exits Review, ends the session and cancels.
    const activeIssueId = await reviewIssue();
    const activeTrace = createTrace(await observeInterruption(activeIssueId));
    const activeAttempt = await world.seedReviewAttempt(activeIssueId, runnerId, {
      baseSha,
      headSha,
    });
    activeTrace.step("start_attempt", await observeInterruption(activeIssueId));
    const activeExpected = {
      ...(await expectedFromContext(await contextOf(activeIssueId))),
      attemptId: activeAttempt.dispatchAttemptId,
    };
    const activeSentBack = await world.api(`/api/issues/${activeIssueId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Needs another pass.", expectedReview: activeExpected },
    });
    expect(activeSentBack.status).toBe(200);
    activeTrace.step("send_back", await observeInterruption(activeIssueId));
    await expect(activeTrace).toConformTo("spec/review_interruption.spock", {
      model: "safe",
      requireAllFields: true,
    });

    // Queued reviewer accepted by bulk action without a runner cancel command.
    const acceptIssueId = await reviewIssue();
    const acceptTrace = createTrace(await observeInterruption(acceptIssueId));
    await world.seedPendingReviewAttempt(acceptIssueId, runnerId, { baseSha, headSha });
    acceptTrace.step("queue_attempt", await observeInterruption(acceptIssueId));
    const acceptExpected = await expectedFromContext(await contextOf(acceptIssueId));
    const accepted = await world.api(`/api/workspaces/${world.workspaceId}/review-queue/accept`, {
      method: "POST",
      cookie: world.cookie,
      body: {
        issueIds: [acceptIssueId],
        expectedReviews: [{ issueId: acceptIssueId, ...acceptExpected }],
      },
    });
    expect(accepted.status).toBe(200);
    acceptTrace.step("accept", await observeInterruption(acceptIssueId));
    await expect(acceptTrace).toConformTo("spec/review_interruption.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("traces distinct uncertain, failed, expired and reported attempt states", async () => {
    // Running -> uncertain is distinct from running (no alias).
    const uncertainIssueId = await reviewIssue();
    const uncertainTrace = createTrace(await observeInterruption(uncertainIssueId));
    const uncertainAttempt = await world.seedReviewAttempt(uncertainIssueId, runnerId, {
      baseSha,
      headSha,
    });
    uncertainTrace.step("start_attempt", await observeInterruption(uncertainIssueId));
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, uncertainAttempt.dispatchId));
    uncertainTrace.step("mark_uncertain", await observeInterruption(uncertainIssueId));
    await expect(uncertainTrace).toConformTo("spec/review_interruption.spock", {
      model: "safe",
      requireAllFields: true,
    });

    // Running -> failed by a supervisor release without a report.
    const failedIssueId = await reviewIssue();
    const failedTrace = createTrace(await observeInterruption(failedIssueId));
    const failedAttempt = await world.seedReviewAttempt(failedIssueId, runnerId, {
      baseSha,
      headSha,
    });
    failedTrace.step("start_attempt", await observeInterruption(failedIssueId));
    const released = await world.api(`/api/issues/${failedIssueId}/work-sessions/stop`, {
      method: "POST",
      token: failedAttempt.supervisorToken,
      body: { sessionId: failedAttempt.sessionId, outcome: "released" },
    });
    expect(released.status).toBe(200);
    failedTrace.step("fail_attempt", await observeInterruption(failedIssueId));
    await expect(failedTrace).toConformTo("spec/review_interruption.spock", {
      model: "safe",
      requireAllFields: true,
    });

    // Running -> expired by a lapsed lease sweep.
    const expiredIssueId = await reviewIssue();
    const expiredTrace = createTrace(await observeInterruption(expiredIssueId));
    const expiredAttempt = await world.seedReviewAttempt(expiredIssueId, runnerId, {
      baseSha,
      headSha,
    });
    expiredTrace.step("start_attempt", await observeInterruption(expiredIssueId));
    await world.database.sql`
      update work_sessions
      set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${expiredAttempt.sessionId}
    `;
    await world.sweepSessions();
    expiredTrace.step("expire_attempt", await observeInterruption(expiredIssueId));
    await expect(expiredTrace).toConformTo("spec/review_interruption.spock", {
      model: "safe",
      requireAllFields: true,
    });

    // Running -> reported by report publication.
    const reportedIssueId = await reviewIssue();
    const reportedTrace = createTrace(await observeInterruption(reportedIssueId));
    const reportedAttempt = await world.seedReviewAttempt(reportedIssueId, runnerId, {
      baseSha,
      headSha,
    });
    reportedTrace.step("start_attempt", await observeInterruption(reportedIssueId));
    const reported = await world.api(`/api/issues/${reportedIssueId}/work-sessions/report`, {
      method: "POST",
      token: reportedAttempt.reviewerToken,
      body: {
        sessionId: reportedAttempt.sessionId,
        recommendation: "recommend_approval",
        summary: "Trace publication.",
        limitations: [],
        findings: [],
      },
    });
    expect(reported.status).toBe(201);
    reportedTrace.step("report_attempt", await observeInterruption(reportedIssueId));
    await expect(reportedTrace).toConformTo("spec/review_interruption.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("protects expired trashed issues and parent projects with open uncertain reviews during purgeExpiredTrash", async () => {
    const projectsService = createProjectsService({
      db: world.database.db,
      sessionGate: async () => true,
    });

    // 1. Standalone expired trashed issue holding an open uncertain dispatch.
    const liveScope = await createSharedProject();
    const liveRunnerId = await world.registerRunner(enrollment.credential, {
      workspaceId: liveScope.workspaceId,
      projectId: liveScope.projectId,
    });
    const standaloneIssueId = await createSharedReviewIssue(liveScope.projectId);
    const standaloneAttempt = await world.seedReviewAttempt(standaloneIssueId, liveRunnerId, {
      baseSha,
      headSha,
    });
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, standaloneAttempt.dispatchId));
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${standaloneAttempt.sessionId}
    `;
    const trashedStandalone = await world.api(`/api/issues/${standaloneIssueId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(trashedStandalone.status).toBe(204);
    await world.database.sql`
      update issues set deleted_at = statement_timestamp() - interval '31 days'
      where id = ${standaloneIssueId}
    `;

    // 2. Expired trashed parent project holding an open uncertain dispatch.
    const parentScope = await createSharedProject();
    const parentRunnerId = await world.registerRunner(enrollment.credential, {
      workspaceId: parentScope.workspaceId,
      projectId: parentScope.projectId,
    });
    const parentIssueId = await createSharedReviewIssue(parentScope.projectId);
    const parentAttempt = await world.seedReviewAttempt(parentIssueId, parentRunnerId, {
      baseSha,
      headSha,
    });
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, parentAttempt.dispatchId));
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${parentAttempt.sessionId}
    `;
    await world.database.sql`
      update projects
      set deleted_at = statement_timestamp() - interval '31 days',
          deleted_by_human_id = ${world.adminHumanId}
      where id = ${parentScope.projectId}
    `;
    await world.database.sql`
      update issues
      set deleted_at = statement_timestamp() - interval '31 days',
          deleted_by_human_id = ${world.adminHumanId}
      where id = ${parentIssueId}
    `;

    const firstSweep = await projectsService.purgeExpiredTrash();
    expect(firstSweep).toBe(0);

    const [standaloneAfter] = await world.database.db
      .select({ purgedAt: issues.purgedAt })
      .from(issues)
      .where(eq(issues.id, standaloneIssueId));
    expect(standaloneAfter?.purgedAt).toBeNull();
    const [parentAfter] = await world.database.db
      .select({ purgedAt: projects.purgedAt })
      .from(projects)
      .where(eq(projects.id, parentScope.projectId));
    expect(parentAfter?.purgedAt).toBeNull();
    const [parentIssueAfter] = await world.database.db
      .select({ purgedAt: issues.purgedAt })
      .from(issues)
      .where(eq(issues.id, parentIssueId));
    expect(parentIssueAfter?.purgedAt).toBeNull();

    // The standalone uncertain dispatch remains resolvable through the API.
    const resolvedStandalone = await world.api(
      `/api/runners/dispatches/${standaloneAttempt.dispatchId}/resolve`,
      {
        method: "POST",
        cookie: world.cookie,
        body: { outcome: "released" },
      },
    );
    expect(resolvedStandalone.status).toBe(200);

    // Once resolved, the next sweep purges the standalone issue while still
    // protecting the parent project whose uncertain dispatch is open.
    const secondSweep = await projectsService.purgeExpiredTrash();
    expect(secondSweep).toBe(1);
    const [standalonePurged] = await world.database.db
      .select({ purgedAt: issues.purgedAt })
      .from(issues)
      .where(eq(issues.id, standaloneIssueId));
    expect(standalonePurged?.purgedAt).not.toBeNull();
    const [parentStillProtected] = await world.database.db
      .select({ purgedAt: projects.purgedAt })
      .from(projects)
      .where(eq(projects.id, parentScope.projectId));
    expect(parentStillProtected?.purgedAt).toBeNull();
  });

  it("deactivates a human with two active review sessions without lock-order errors", async () => {
    const { workspaceId, projectId } = await createSharedProject();
    const member = await addSharedMemberWithRunner(workspaceId, projectId);
    const issueA = await createSharedReviewIssue(projectId);
    const issueB = await createSharedReviewIssue(projectId);
    const attemptA = await world.seedReviewAttempt(issueA, member.runnerId, { baseSha, headSha });
    const attemptB = await world.seedReviewAttempt(issueB, member.runnerId, { baseSha, headSha });

    const deactivated = await world.api(`/api/admin/accounts/${member.humanId}/deactivate`, {
      method: "POST",
      cookie: world.cookie,
      body: {},
    });
    expect(deactivated.status).toBe(200);
    await assertReviewAttemptCancelled(issueA, attemptA, "human_deactivated");
    await assertReviewAttemptCancelled(issueB, attemptB, "human_deactivated");
  });

  it("serializes concurrent registerRunner against member removal without LockOrderError", async () => {
    const { workspaceId, projectId } = await createSharedProject();
    const member = await addSharedMemberWithRunner(workspaceId, projectId);
    // Remove the helper's pre-registered runner so member removal starts with 0 runners.
    await world.database.db.delete(runners).where(eq(runners.id, member.runnerId));
    const createdTodo = await world.api(`/api/projects/${projectId}/issues`, {
      method: "POST",
      cookie: world.cookie,
      body: { title: "concurrent-register", status: "todo" },
    });
    expect(createdTodo.status).toBe(201);
    const todoIssue = str(field(createdTodo.body, "id"));
    const runId = randomUUID();
    const sessionId = randomUUID();
    await world.database.sql`
      insert into runs (id, agent_id, workspace_id, native_session_id, harness)
      values (${runId}, ${member.agentId}, ${workspaceId}, ${`race-sess-${runId}`}, 'opencode')
    `;
    await world.database.sql`
      insert into work_sessions (
        id, agent_id, run_id, workspace_id, issue_id, status, purpose,
        lease_expires_at, updated_at
      )
      values (
        ${sessionId}, ${member.agentId}, ${runId}, ${workspaceId}, ${todoIssue}, 'active',
        'implementation', statement_timestamp() + interval '5 minutes',
        statement_timestamp()
      )
    `;

    const fingerprint = tokenHash(`fp-race-${randomUUID()}`);
    const [removed, registered] = await Promise.all([
      world.api(`/api/workspaces/${workspaceId}/members/${member.humanId}`, {
        method: "DELETE",
        cookie: world.cookie,
      }),
      world.api("/api/runners/register", {
        method: "POST",
        token: member.host.credential,
        body: {
          workspaceId,
          projectId,
          agentId: member.agentId,
          repoFingerprint: fingerprint,
          displayName: "race-runner",
          capabilities: ["acp"],
        },
      }),
    ]);
    expect(removed.status).toBe(204);
    expect([200, 201, 404]).toContain(registered.status);
    const registeredRow =
      registered.status === 200 || registered.status === 201
        ? (
            await world.database.db
              .select({ revokedAt: runners.revokedAt })
              .from(runners)
              .where(eq(runners.id, str(field(registered.body, "id"))))
          )[0]
        : null;
    expect(registeredRow === null || registeredRow?.revokedAt !== null).toBe(true);
  });

  it("rejects acceptDispatch when review support is stripped after the pre-lock read", async () => {
    const { workspaceId, projectId } = await createSharedProject();
    const targetRunnerId = await world.registerRunner(enrollment.credential, {
      workspaceId,
      projectId,
    });
    const issueId = await createSharedReviewIssue(projectId);
    const attempt = await world.seedPendingReviewAttempt(issueId, targetRunnerId, {
      baseSha,
      headSha,
    });

    const blocker = await world.database.sql.reserve();
    try {
      await blocker`begin`;
      await blocker`select id from issues where id = ${issueId} for update`;

      const acceptPromise = world.api(
        `/api/runners/${targetRunnerId}/dispatches/${attempt.dispatchId}/accept`,
        {
          method: "POST",
          token: enrollment.credential,
          body: {},
        },
      );

      // Wait for acceptDispatch to read pre-lock `joined` and block on `issues`.
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Re-register with no catalog: strips reviewSupport on the runner row while
      // acceptDispatch is blocked on `issues`.
      const rereg = await world.api("/api/runners/register", {
        method: "POST",
        token: enrollment.credential,
        body: {
          workspaceId,
          projectId,
          agentId: world.agentId,
          repoFingerprint: tokenHash("live-runner-fixture"),
          displayName: "stripped",
          capabilities: [],
        },
      });
      expect([200, 201]).toContain(rereg.status);

      await blocker`commit`;
      const accepted = await acceptPromise;
      expect(accepted.status).toBe(409);
      const row = await dispatchRow(attempt.dispatchId);
      expect(row?.state).toBe("ended");
    } finally {
      await blocker`rollback`.catch(() => undefined);
      blocker.release();
    }
  });
});
