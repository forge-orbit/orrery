/**
 * #408: a Review attempt holds one claim without moving the issue or granting
 * implementation powers. The fixture pins the target pair against the issue's
 * open Review visit and drives the real server, Postgres and HTTP/MCP
 * authorization; the private acceptance path is guarded to integration runs.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq, isNull } from "drizzle-orm";
import { createTrace } from "vitest-spock";
import { AgentIdentity, DispatchAcceptance, WorkSession } from "@orrery/contract";
import {
  issueRequirementsRevisions,
  issueReviewVisits,
  issues,
  reviewAttemptContexts,
  runnerDispatches,
  runs,
  workSessions,
} from "../../db/schema.ts";
import { loadReviewInstructionContext } from "./review-instructions.ts";
import {
  field,
  headCommit,
  LiveRunnerWorld,
  recordOf,
  str,
  type LiveCheckout,
  type LiveEnrollment,
} from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let enrollment: LiveEnrollment;
let runnerId: string;
let generalKey: string;
let checkout: LiveCheckout;
let baseSha: string;
let headSha: string;

beforeAll(async () => {
  world = await LiveRunnerWorld.start();
  enrollment = await world.enroll("review-host");
  runnerId = await world.registerRunner(enrollment.credential);
  generalKey = await world.createAgentKey();
  checkout = await world.checkout("review");
  baseSha = headCommit(checkout);
  headSha = await world.commit(checkout, "change.txt", "review me\n");
}, 180_000);

afterAll(async () => {
  await world.close();
});

async function reviewIssue(): Promise<string> {
  const issueId = await world.createIssue(`review-${randomUUID()}`);
  await world.moveToReview(issueId);
  return issueId;
}

type JsonRpcResult = {
  readonly status: number;
  readonly isError: boolean;
  readonly code: string | undefined;
  readonly structured: Record<string, unknown> | undefined;
};

/** Call one MCP tool against the running server, as a harness would. */
async function mcpTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<JsonRpcResult> {
  const response = await fetch(`${world.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await response.text();
  const line = text
    .split("\n")
    .find((part) => part.startsWith("data: ") || part.trimStart().startsWith("{"));
  const payload: unknown =
    line === undefined ? undefined : JSON.parse(line.startsWith("data: ") ? line.slice(6) : line);
  const result = recordOf(field(recordOf(payload), "result"));
  const structured = recordOf(field(result, "structuredContent"));
  return {
    status: response.status,
    isError: field(result, "isError") === true,
    code:
      typeof field(structured, "code") === "string" ? str(field(structured, "code")) : undefined,
    structured,
  };
}

async function agentIdentity(token: string): Promise<AgentIdentity> {
  const response = await fetch(`${world.baseUrl}/api/agents/me`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  return AgentIdentity.parse(await response.json());
}

/** Map a credential's server-reported dispatch role to the Spock writer. */
async function writerOf(token: string): Promise<string> {
  const role = (await agentIdentity(token)).dispatchRole;
  if (role === "supervisor") return "Supervisor";
  if (role === "reviewer") return "Reviewer";
  return "GeneralKey";
}

/** Observed trace state for spec/delegated_review.spock (#408). */
async function observeTrace(issueId: string, write: { action: string; writer?: string }) {
  const reviewWriter = write.writer ?? "NoReviewWrite";
  const [issue] = await world.database.db
    .select({ status: issues.status })
    .from(issues)
    .where(eq(issues.id, issueId));
  if (issue === undefined) throw new Error("the trace issue was not found");
  const sessions = await world.database.db
    .select({ purpose: workSessions.purpose, status: workSessions.status })
    .from(workSessions)
    .where(eq(workSessions.issueId, issueId))
    .orderBy(desc(workSessions.createdAt), desc(workSessions.id));
  const live = sessions.find((row) => row.status === "active");
  const [dispatch] = await world.database.db
    .select({ purpose: runnerDispatches.purpose })
    .from(runnerDispatches)
    .where(eq(runnerDispatches.issueId, issueId))
    .orderBy(desc(runnerDispatches.createdAt), desc(runnerDispatches.id))
    .limit(1);
  return {
    issue_status:
      issue.status === "todo"
        ? "Todo"
        : issue.status === "in_progress"
          ? "InProgress"
          : issue.status === "review"
            ? "Review"
            : "Done",
    dispatch_purpose: dispatch?.purpose === "review" ? "Review" : "Implementation",
    session_purpose:
      (live?.purpose ?? sessions[0]?.purpose) === "review" ? "Review" : "Implementation",
    session_active: live !== undefined,
    review_claimed: dispatch?.purpose === "review",
    review_writer: reviewWriter,
    review_action: write.action,
  };
}

describe("private review acceptance path (#408)", () => {
  it("pins ctx and holds one Review claim without moving the issue", async () => {
    const issueId = await reviewIssue();
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });

    // The claim exists, is a review claim, and the issue is still in Review.
    expect(await world.issueStatus(issueId)).toBe("review");
    const session = WorkSession.parse(
      (await world.sessionsOf(issueId)).find((item) => field(item, "id") === attempt.sessionId),
    );
    expect(session.purpose).toBe("review");
    expect(session.status).toBe("active");

    // Pinned context matches the issue's open visit and its latest revision
    // at acceptance (the visit row keeps its frozen entry snapshot).
    const [visit] = await world.database.db
      .select()
      .from(issueReviewVisits)
      .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)));
    const [revision] = await world.database.db
      .select()
      .from(issueRequirementsRevisions)
      .where(eq(issueRequirementsRevisions.issueId, issueId))
      .orderBy(desc(issueRequirementsRevisions.revision))
      .limit(1);
    const [context] = await world.database.db
      .select()
      .from(reviewAttemptContexts)
      .where(eq(reviewAttemptContexts.dispatchId, attempt.dispatchId));
    expect(attempt.reviewVisitId).toBe(visit!.id);
    expect(attempt.requirementsRevisionId).toBe(revision!.id);
    expect(attempt.discussionCutoffAt).toBe(visit!.discussionBoundaryAt.toISOString());
    expect(attempt.baseSha).toBe(baseSha);
    expect(attempt.headSha).toBe(headSha);
    expect(context).toMatchObject({
      issueId,
      reviewVisitId: visit!.id,
      requirementsRevisionId: revision!.id,
      baseSha,
      headSha,
    });
    expect(context!.discussionCutoffAt.toISOString()).toBe(attempt.discussionCutoffAt);

    // The reviewer credential identifies itself as a review reviewer.
    const reviewer = await agentIdentity(attempt.reviewerToken);
    expect(reviewer.dispatchPurpose).toBe("review");
    expect(reviewer.dispatchRole).toBe("reviewer");
    const supervisor = await agentIdentity(attempt.supervisorToken);
    expect(supervisor.dispatchPurpose).toBe("review");
    expect(supervisor.dispatchRole).toBe("supervisor");
  });

  it("includes comments at the exact frozen microsecond discussion boundary", async () => {
    const issueId = await reviewIssue();
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });
    const boundaryComment = await world.api(`/api/issues/${issueId}/comments`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Included at the frozen boundary." },
    });
    expect(boundaryComment.status).toBe(201);
    const laterComment = await world.api(`/api/issues/${issueId}/comments`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Excluded just after the boundary." },
    });
    expect(laterComment.status).toBe(201);
    const boundaryId = str(field(boundaryComment.body, "id"));
    const laterId = str(field(laterComment.body, "id"));

    // The context column and comments store Postgres microseconds; simulate a
    // boundary and a comment within the same millisecond to catch JS Date
    // truncation in the prompt projection.
    await world.database.sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
      await tx`
        update review_attempt_contexts
        set discussion_cutoff_at = '2026-12-28T12:00:00.123456Z'::timestamptz
        where dispatch_id = ${attempt.dispatchId}
      `;
    });
    await world.database.sql`
      update issue_comments
      set created_at = '2026-12-28T12:00:00.123456Z'::timestamptz
      where id = ${boundaryId}
    `;
    await world.database.sql`
      update issue_comments
      set created_at = '2026-12-28T12:00:00.123789Z'::timestamptz
      where id = ${laterId}
    `;

    const loaded = await world.database.db.transaction((tx) =>
      loadReviewInstructionContext(tx, attempt.dispatchId),
    );
    expect(loaded?.discussionTotal).toBe(1);
    expect(loaded?.discussion.map((comment) => comment.id)).toEqual([boundaryId]);
  });

  it("accepts full SHA-256 commit ids in the pinned context", async () => {
    const issueId = await reviewIssue();
    const baseSha256 = "c".repeat(64);
    const headSha256 = "d".repeat(64);
    const attempt = await world.seedReviewAttempt(issueId, runnerId, {
      baseSha: baseSha256,
      headSha: headSha256,
    });
    expect(attempt.baseSha).toBe(baseSha256);
    expect(attempt.headSha).toBe(headSha256);
  });

  it("seeds a review attempt on edited requirements in the same open visit", async () => {
    const issueId = await reviewIssue();
    const [visit] = await world.database.db
      .select()
      .from(issueReviewVisits)
      .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)));
    const edited = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { title: `edited-${randomUUID()}` },
    });
    expect(edited.status).toBe(200);
    const [afterEditVisit] = await world.database.db
      .select()
      .from(issueReviewVisits)
      .where(eq(issueReviewVisits.id, visit!.id));
    expect(afterEditVisit?.exitedAt).toBeNull();
    expect(afterEditVisit?.requirementsRevisionId).toBe(visit!.requirementsRevisionId);
    const [latest] = await world.database.db
      .select()
      .from(issueRequirementsRevisions)
      .where(eq(issueRequirementsRevisions.issueId, issueId))
      .orderBy(desc(issueRequirementsRevisions.revision))
      .limit(1);
    expect(latest?.id).not.toBe(visit!.requirementsRevisionId);

    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });
    expect(attempt.reviewVisitId).toBe(visit!.id);
    expect(attempt.requirementsRevisionId).toBe(latest!.id);
    const [context] = await world.database.db
      .select()
      .from(reviewAttemptContexts)
      .where(eq(reviewAttemptContexts.dispatchId, attempt.dispatchId));
    expect(context).toMatchObject({
      issueId,
      reviewVisitId: visit!.id,
      requirementsRevisionId: latest!.id,
    });
  });

  it("seeds a queued review attempt on edited requirements with the latest revision", async () => {
    const issueId = await reviewIssue();
    const [visit] = await world.database.db
      .select()
      .from(issueReviewVisits)
      .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)));
    const edited = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { title: `pending-edited-${randomUUID()}` },
    });
    expect(edited.status).toBe(200);
    const [latest] = await world.database.db
      .select()
      .from(issueRequirementsRevisions)
      .where(eq(issueRequirementsRevisions.issueId, issueId))
      .orderBy(desc(issueRequirementsRevisions.revision))
      .limit(1);
    expect(latest?.id).not.toBe(visit!.requirementsRevisionId);

    const pending = await world.seedPendingReviewAttempt(issueId, runnerId, {
      baseSha,
      headSha,
    });
    expect(pending.reviewVisitId).toBe(visit!.id);
    expect(pending.requirementsRevisionId).toBe(latest!.id);
    const [context] = await world.database.db
      .select()
      .from(reviewAttemptContexts)
      .where(eq(reviewAttemptContexts.dispatchId, pending.dispatchId));
    expect(context).toMatchObject({
      issueId,
      reviewVisitId: visit!.id,
      requirementsRevisionId: latest!.id,
    });
  });

  it("rejects a stale visit-snapshot revision while accepting the latest revision at insert", async () => {
    const issueId = await reviewIssue();
    const [visit] = await world.database.db
      .select()
      .from(issueReviewVisits)
      .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)));
    const edited = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { title: `edited-${randomUUID()}` },
    });
    expect(edited.status).toBe(200);
    const [latest] = await world.database.db
      .select()
      .from(issueRequirementsRevisions)
      .where(eq(issueRequirementsRevisions.issueId, issueId))
      .orderBy(desc(issueRequirementsRevisions.revision))
      .limit(1);
    expect(latest?.id).not.toBe(visit!.requirementsRevisionId);

    const dispatchId = randomUUID();
    await world.database.db.insert(runnerDispatches).values({
      id: dispatchId,
      runnerId,
      workspaceId: world.workspaceId,
      projectId: world.projectId,
      issueId,
      requestedByHumanId: world.adminHumanId,
      agentId: world.agentId,
      dispatchAttemptId: randomUUID(),
      purpose: "review",
      state: "pending",
      createdAt: new Date(),
    });
    const contextValues = {
      id: randomUUID(),
      dispatchId,
      issueId,
      reviewVisitId: visit!.id,
      discussionCutoffAt: visit!.discussionBoundaryAt,
      baseSha,
      headSha,
      createdAt: new Date(),
    };
    await expect(
      world.database.db.insert(reviewAttemptContexts).values({
        ...contextValues,
        requirementsRevisionId: visit!.requirementsRevisionId,
      }),
    ).rejects.toThrow(/Failed query: insert into "review_attempt_contexts"/);
    const accepted = await world.database.db
      .insert(reviewAttemptContexts)
      .values({ ...contextValues, requirementsRevisionId: latest!.id })
      .returning({ id: reviewAttemptContexts.id });
    expect(accepted).toHaveLength(1);
  });

  it("denies implementation powers to the reviewer credential", async () => {
    const issueId = await reviewIssue();
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });
    const reviewer = attempt.reviewerToken;

    // Reads, telemetry and own-session activity are allowed.
    expect((await world.api(`/api/issues/${issueId}`, { token: reviewer })).status).toBe(200);
    expect((await world.api(`/api/issues/${issueId}/comments`, { token: reviewer })).status).toBe(
      200,
    );
    expect((await world.api(`/api/projects/${world.projectId}`, { token: reviewer })).status).toBe(
      200,
    );
    const progress = await world.api(`/api/issues/${issueId}/work-sessions/progress`, {
      method: "POST",
      token: reviewer,
      body: { summary: "Reading the pinned diff", inputTokens: 12 },
    });
    expect(progress.status).toBe(200);
    expect(WorkSession.parse(field(progress.body, "session") ?? progress.body).progress).toBe(
      "Reading the pinned diff",
    );
    const activity = await world.api(`/api/issues/${issueId}/work-sessions/activities`, {
      method: "POST",
      token: reviewer,
      body: { kind: "thought", summary: "Checking tests", sessionId: attempt.sessionId },
    });
    expect(activity.status).toBe(201);

    // Every implementation write is refused at the dispatch gate.
    const edit = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      token: reviewer,
      body: { title: "Reviewer rewrite" },
    });
    expect(edit.status).toBe(403);
    expect(field(edit.body, "code")).toBe("dispatch_forbidden");
    expect(
      (
        await world.api(`/api/issues/${issueId}/comments`, {
          method: "POST",
          token: reviewer,
          body: { body: "A reviewer comment" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await world.api(`/api/issues/${issueId}/links`, {
          method: "POST",
          token: reviewer,
          body: { url: "https://example.com", title: "link", kind: "link" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await world.api(`/api/projects/${world.projectId}/knowledge`, {
          method: "POST",
          token: reviewer,
          body: { title: "K", body: "B" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await world.api("/api/questions", {
          method: "POST",
          token: reviewer,
          body: {
            issueId,
            runId: attempt.sessionId,
            question: "Can I open a question?",
            proposedFallback: "No.",
          },
        })
      ).status,
    ).toBe(403);
    // Renewal and release are the supervisor's, not the reviewer's.
    for (const path of ["renew", "stop"]) {
      const refused = await world.api(`/api/issues/${issueId}/work-sessions/${path}`, {
        method: "POST",
        token: reviewer,
        body: { outcome: "released" },
      });
      expect(refused.status).toBe(403);
      expect(field(refused.body, "code")).toBe("dispatch_forbidden");
    }

    // The same writes over MCP are refused by the shared tool gate.
    for (const [name, args] of [
      ["update_issue", { issueId, title: "Reviewer rewrite" }],
      ["create_comment", { issueId, body: "A reviewer comment" }],
      [
        "ask_for_input",
        { issueId, runId: attempt.sessionId, question: "Q?", proposedFallback: "F" },
      ],
      ["stop_session", { issueId, sessionId: attempt.sessionId, outcome: "review" }],
      ["renew_claim", { issueId, sessionId: attempt.sessionId }],
    ] as const) {
      const denied = await mcpTool(reviewer, name, args);
      expect(denied.isError).toBe(true);
      expect(denied.code).toBe("dispatch_forbidden");
    }
    // Reviewer telemetry still works over MCP.
    const mcpProgress = await mcpTool(reviewer, "report_progress", {
      issueId,
      summary: "Still reading",
      outputTokens: 7,
    });
    expect(mcpProgress.isError).toBe(false);
    expect(await world.issueStatus(issueId)).toBe("review");
  });

  it("gives the supervisor attempt-bound renewal and release only", async () => {
    const issueId = await reviewIssue();
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });
    const supervisor = attempt.supervisorToken;

    // Supervisor cannot read or edit through the dispatch gate it was given.
    const edit = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      token: supervisor,
      body: { status: "in_progress" },
    });
    expect(edit.status).toBe(403);
    const deniedTool = await mcpTool(supervisor, "update_issue", { issueId, title: "Nope" });
    expect(deniedTool.isError).toBe(true);
    expect(deniedTool.code).toBe("dispatch_forbidden");

    // Renewal is attempt-bound and keeps the issue in Review.
    const renewed = await world.api(`/api/issues/${issueId}/work-sessions/renew`, {
      method: "POST",
      token: supervisor,
      body: { sessionId: attempt.sessionId },
    });
    expect(renewed.status).toBe(200);
    expect(await world.issueStatus(issueId)).toBe("review");

    // Release ends the claim and leaves the issue in Review.
    const released = await world.api(`/api/issues/${issueId}/work-sessions/stop`, {
      method: "POST",
      token: supervisor,
      body: { sessionId: attempt.sessionId, outcome: "released" },
    });
    expect(released.status).toBe(200);
    expect(await world.issueStatus(issueId)).toBe("review");
    const [session] = await world.database.db
      .select({ status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.id, attempt.sessionId));
    expect(session?.status).toBe("released");

    // A supervisor cannot complete a review: only release is accepted.
    const issueId2 = await reviewIssue();
    const second = await world.seedReviewAttempt(issueId2, runnerId, { baseSha, headSha });
    const completion = await world.api(`/api/issues/${issueId2}/work-sessions/stop`, {
      method: "POST",
      token: second.supervisorToken,
      body: { sessionId: second.sessionId, outcome: "done" },
    });
    expect(completion.status).toBe(403);
    expect(field(completion.body, "code")).toBe("dispatch_forbidden");
    expect(await world.issueStatus(issueId2)).toBe("review");
  });

  it("binds the supervisor credential to its own attempt over MCP too", async () => {
    const issueA = await reviewIssue();
    const issueB = await reviewIssue();
    const attemptA = await world.seedReviewAttempt(issueA, runnerId, { baseSha, headSha });
    const attemptB = await world.seedReviewAttempt(issueB, runnerId, { baseSha, headSha });

    // A supervisor token for attempt A cannot release attempt B over MCP, even
    // though the same agent holds it and no session id is supplied.
    const crossIssue = await mcpTool(attemptA.supervisorToken, "stop_session", {
      issueId: issueB,
      outcome: "released",
    });
    expect(crossIssue.isError).toBe(true);
    expect(crossIssue.code).toBe("dispatch_forbidden");
    const crossSession = await mcpTool(attemptA.supervisorToken, "stop_session", {
      issueId: issueA,
      sessionId: attemptB.sessionId,
      outcome: "released",
    });
    expect(crossSession.isError).toBe(true);
    expect(crossSession.code).toBe("dispatch_forbidden");
    const [stillLive] = await world.database.db
      .select({ status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.id, attemptB.sessionId));
    expect(stillLive?.status).toBe("active");

    // Its own attempt's release is the one thing the supervisor may do.
    const ownRelease = await mcpTool(attemptA.supervisorToken, "stop_session", {
      issueId: issueA,
      sessionId: attemptA.sessionId,
      outcome: "released",
    });
    expect(ownRelease.isError).toBe(false);
    expect(await world.issueStatus(issueA)).toBe("review");
    expect(await world.issueStatus(issueB)).toBe("review");
  });

  it("scopes reviewer reads to frozen context and own session only", async () => {
    const issueId = await world.createIssue(`scope-${randomUUID()}`);
    const [implRun] = await world.database.db
      .insert(runs)
      .values({
        id: randomUUID(),
        agentId: world.agentId,
        workspaceId: world.workspaceId,
        harness: "codex",
        model: "gpt-5",
      })
      .returning({ id: runs.id });
    const claimed = await world.api(`/api/issues/${issueId}/work-sessions`, {
      method: "POST",
      token: generalKey,
      body: { runId: implRun!.id },
    });
    expect(claimed.status).toBe(201);
    const implSessionId = String(field(claimed.body, "id"));
    const implActivity = await world.api(`/api/issues/${issueId}/work-sessions/activities`, {
      method: "POST",
      token: generalKey,
      body: {
        kind: "thought",
        summary: "Implementation secret",
        sessionId: implSessionId,
      },
    });
    expect(implActivity.status).toBe(201);
    const stopped = await world.api(`/api/issues/${issueId}/work-sessions/stop`, {
      method: "POST",
      token: generalKey,
      body: { outcome: "review", sessionId: implSessionId },
    });
    expect(stopped.status).toBe(200);

    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });
    const reviewer = attempt.reviewerToken;

    // Bulk sessions, other session activities, reports, attempts and review
    // status are refused for reviewer credentials on REST.
    for (const path of [
      `/api/issues/${issueId}/work-sessions/all`,
      `/api/issues/${issueId}/work-sessions/${implSessionId}/activities`,
      `/api/issues/${issueId}/review-reports`,
      `/api/issues/${issueId}/review-attempts`,
      `/api/issues/${issueId}/review-status`,
    ]) {
      const denied = await world.api(path, { token: reviewer });
      expect(denied.status).toBe(403);
      expect(field(denied.body, "code")).toBe("dispatch_forbidden");
    }

    // Bulk sessions and other session activities are also refused on MCP.
    const deniedList = await mcpTool(reviewer, "list_work_sessions", { issueId });
    expect(deniedList.isError).toBe(true);
    expect(deniedList.code).toBe("dispatch_forbidden");
    const deniedOtherActivities = await mcpTool(reviewer, "list_session_activities", {
      issueId,
      sessionId: implSessionId,
    });
    expect(deniedOtherActivities.isError).toBe(true);
    expect(deniedOtherActivities.code).toBe("dispatch_forbidden");

    // Own-session reads stay allowed on REST and MCP.
    const ownSession = await world.api(`/api/issues/${issueId}/work-sessions`, {
      token: reviewer,
    });
    expect(ownSession.status).toBe(200);
    expect(field(ownSession.body, "id")).toBe(attempt.sessionId);
    const ownActivities = await world.api(
      `/api/issues/${issueId}/work-sessions/${attempt.sessionId}/activities`,
      { token: reviewer },
    );
    expect(ownActivities.status).toBe(200);
    const mcpOwnSession = await mcpTool(reviewer, "get_work_session", { issueId });
    expect(mcpOwnSession.isError).toBe(false);
    const mcpOwnActivities = await mcpTool(reviewer, "list_session_activities", {
      issueId,
      sessionId: attempt.sessionId,
    });
    expect(mcpOwnActivities.isError).toBe(false);

    // Human access to full history, activities and review reads is preserved.
    for (const path of [
      `/api/issues/${issueId}/work-sessions/all`,
      `/api/issues/${issueId}/work-sessions/${implSessionId}/activities`,
      `/api/issues/${issueId}/review-reports`,
      `/api/issues/${issueId}/review-attempts`,
      `/api/issues/${issueId}/review-status`,
    ]) {
      const allowed = await world.api(path, { cookie: world.cookie });
      expect(allowed.status).toBe(200);
    }
  });

  it("ends a live review when the issue leaves Review", async () => {
    const issueId = await reviewIssue();
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });

    // A human sends the issue back; the live review ends with the stay.
    const moved = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { status: "todo" },
    });
    expect(moved.status).toBe(200);
    expect(await world.issueStatus(issueId)).toBe("todo");
    const [session] = await world.database.db
      .select({ status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.id, attempt.sessionId));
    expect(session?.status).toBe("released");

    // No review can run outside Review: renewal is refused and no new review
    // attempt can be accepted for a Todo issue.
    const renew = await world.api(`/api/issues/${issueId}/work-sessions/renew`, {
      method: "POST",
      token: attempt.supervisorToken,
      body: { sessionId: attempt.sessionId },
    });
    expect(renew.status).toBe(401);
    expect(field(renew.body, "code")).toBe("dispatch_token_invalid");
    await expect(
      world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha }),
    ).rejects.toMatchObject({ kind: "issue_not_claimable" });
  });

  it("denies a general API key of the same agent, with or without a session id", async () => {
    const issueId = await reviewIssue();
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });

    for (const body of [{ sessionId: attempt.sessionId }, {}]) {
      const renew = await world.api(`/api/issues/${issueId}/work-sessions/renew`, {
        method: "POST",
        token: generalKey,
        body,
      });
      expect(renew.status).toBe(403);
      expect(field(renew.body, "code")).toBe("review_scope_forbidden");
      const stop = await world.api(`/api/issues/${issueId}/work-sessions/stop`, {
        method: "POST",
        token: generalKey,
        body: { ...body, outcome: "released" },
      });
      expect(stop.status).toBe(403);
      expect(field(stop.body, "code")).toBe("review_scope_forbidden");
    }
    const progress = await world.api(`/api/issues/${issueId}/work-sessions/progress`, {
      method: "POST",
      token: generalKey,
      body: { summary: "General key telemetry" },
    });
    expect(progress.status).toBe(403);
    expect(field(progress.body, "code")).toBe("review_scope_forbidden");

    const mcpStop = await mcpTool(generalKey, "stop_session", {
      issueId,
      sessionId: attempt.sessionId,
      outcome: "released",
    });
    expect(mcpStop.isError).toBe(true);
    expect(mcpStop.code).toBe("review_scope_forbidden");
    const mcpRenew = await mcpTool(generalKey, "renew_claim", { issueId });
    expect(mcpRenew.isError).toBe(true);
    expect(mcpRenew.code).toBe("review_scope_forbidden");

    // The active review claim must not authorize same-agent general key issue
    // edits through sessionGate (REST or MCP).
    const generalPatch = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      token: generalKey,
      body: { title: "General key rewrite during review" },
    });
    expect(generalPatch.status).toBe(409);
    expect(field(generalPatch.body, "code")).toBe("session_required");
    const mcpEdit = await mcpTool(generalKey, "update_issue", {
      issueId,
      title: "General key MCP rewrite during review",
    });
    expect(mcpEdit.isError).toBe(true);
    expect(mcpEdit.code).toBe("session_required");

    // The same general key cannot open a Needs input question on the live
    // review, and the issue stays in Review without Needs input.
    const ask = await world.api("/api/questions", {
      method: "POST",
      token: generalKey,
      body: {
        issueId,
        runId: attempt.runId,
        question: "Can a general key ask on a review?",
        proposedFallback: "No.",
      },
    });
    expect(ask.status).toBe(409);
    expect(field(ask.body, "code")).toBe("question_not_open");
    expect(field(await world.issue(issueId), "needsInput")).toBe(false);
    expect(await world.issueStatus(issueId)).toBe("review");

    // The general key keeps its own implementation authority: it may claim a
    // Todo issue, which is the only path that moves an issue In Progress.
    const todoIssue = await world.createIssue(`todo-${randomUUID()}`);
    const [run] = await world.database.db
      .insert(runs)
      .values({
        id: randomUUID(),
        agentId: world.agentId,
        workspaceId: world.workspaceId,
        status: "active",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning({ id: runs.id });
    const runId = run!.id;
    const claim = await mcpTool(generalKey, "claim_issue", { issueId: todoIssue, runId });
    expect(claim.isError).toBe(false);
    expect(await world.issueStatus(todoIssue)).toBe("in_progress");

    // The review issue itself never enters In Progress through a claim: while
    // the attempt is live the claim is already held; after it ends the issue
    // is still in Review, so an implementation claim is blocked.
    const liveReviewClaim = await mcpTool(generalKey, "claim_issue", { issueId, runId });
    expect(liveReviewClaim.isError).toBe(true);
    expect(liveReviewClaim.code).toBe("issue_claimed");
    const release = await world.api(`/api/issues/${issueId}/work-sessions/stop`, {
      method: "POST",
      token: attempt.supervisorToken,
      body: { sessionId: attempt.sessionId, outcome: "released" },
    });
    expect(release.status).toBe(200);
    const reviewClaim = await mcpTool(generalKey, "claim_issue", { issueId, runId });
    expect(reviewClaim.isError).toBe(true);
    expect(reviewClaim.code).toBe("issue_blocked");
    expect(await world.issueStatus(issueId)).toBe("review");
  });

  it("requires a confirmed comparison before public review delegation", async () => {
    const issueId = await reviewIssue();
    const humanDispatch = await world.api(`/api/issues/${issueId}/dispatches`, {
      method: "POST",
      cookie: world.cookie,
      body: { runnerId, purpose: "review" },
    });
    expect(humanDispatch.status).toBe(409);
    expect(field(humanDispatch.body, "code")).toBe("review_confirmation_required");
    const runnerDispatch = await world.api(`/api/runners/${runnerId}/dispatches`, {
      method: "POST",
      token: enrollment.credential,
      body: { issueId, purpose: "review" },
    });
    expect(runnerDispatch.status).toBe(409);
    expect(field(runnerDispatch.body, "code")).toBe("review_confirmation_required");
  });

  it("refuses competing claims while a review attempt is live", async () => {
    const issueId = await reviewIssue();
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });

    await expect(
      world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha }),
    ).rejects.toMatchObject({ kind: "issue_not_dispatchable" });

    // An implementation dispatch is not dispatched to an issue in Review.
    const dispatch = await world.api(`/api/issues/${issueId}/dispatches`, {
      method: "POST",
      cookie: world.cookie,
      body: { runnerId },
    });
    expect(dispatch.status).toBe(409);
    expect(field(dispatch.body, "code")).toBe("issue_not_claimable");

    // A pending re-delivery of a private-seeded attempt has no confirmed
    // comparison context, so public acceptance still refuses review outright.
    const accept = await world.api(
      `/api/runners/${runnerId}/dispatches/${attempt.dispatchId}/accept`,
      {
        method: "POST",
        token: enrollment.credential,
      },
    );
    expect(accept.status).toBe(409);
    expect(field(accept.body, "code")).toBe("review_confirmation_required");
  });

  it("lets a lapsed lease expire without moving the issue, then accepts a retry", async () => {
    const issueId = await reviewIssue();
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });

    await world.database.sql`
      update work_sessions
      set lease_expires_at = statement_timestamp() - interval '1 second'
      where id = ${attempt.sessionId}`;

    // The lapsed lease invalidates the attempt credential immediately; the
    // issue stays in Review.
    const renew = await world.api(`/api/issues/${issueId}/work-sessions/renew`, {
      method: "POST",
      token: attempt.supervisorToken,
      body: { sessionId: attempt.sessionId },
    });
    expect(renew.status).toBe(401);
    expect(field(renew.body, "code")).toBe("dispatch_token_invalid");
    expect(await world.issueStatus(issueId)).toBe("review");

    // A fresh manual retry holds a new claim; the expired attempt is retired
    // without reacquisition reviving its lease.
    const retry = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });
    expect(retry.sessionId).not.toBe(attempt.sessionId);
    expect(await world.issueStatus(issueId)).toBe("review");
    const [expired] = await world.database.db
      .select({ status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.id, attempt.sessionId));
    expect(expired?.status).toBe("expired");

    // Reacquisition belongs to implementation: an expired review never revives.
    await world.database.sql`
      update work_sessions
      set lease_expires_at = statement_timestamp() - interval '1 second'
      where id = ${retry.sessionId}`;
    const reacquire = await mcpTool(generalKey, "reacquire_issue", {
      issueId,
      runId: retry.runId,
    });
    expect(reacquire.isError).toBe(true);
    expect(reacquire.code).toBe("review_unavailable");
    expect(await world.issueStatus(issueId)).toBe("review");
  });

  it("keeps an uncertain review dispatch in Review until a human resolves it", async () => {
    const issueId = await reviewIssue();
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });

    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, attempt.dispatchId));

    // No competing attempt while the uncertain dispatch holds the issue.
    await expect(
      world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha }),
    ).rejects.toMatchObject({ kind: "dispatch_uncertain" });
    expect(await world.issueStatus(issueId)).toBe("review");

    // Human resolution ends the attempt; the issue is still in Review.
    const resolved = await world.api(`/api/runners/dispatches/${attempt.dispatchId}/resolve`, {
      method: "POST",
      cookie: world.cookie,
      body: { outcome: "released" },
    });
    expect(resolved.status).toBe(200);
    expect(await world.issueStatus(issueId)).toBe("review");
  });

  it("conforms the review claim lifecycle to the delegated_review model (spock trace)", async () => {
    const issueId = await world.createIssue(`review-trace-${randomUUID()}`);
    const trace = createTrace(await observeTrace(issueId, { action: "NoReviewAction" }));

    // Implementation claim and handoff reach Review through the real paths.
    const dispatchId = await world.dispatch(issueId, runnerId);
    const accepted = await world.api(`/api/runners/${runnerId}/dispatches/${dispatchId}/accept`, {
      method: "POST",
      token: enrollment.credential,
    });
    expect(accepted.status).toBe(200);
    const acceptance = DispatchAcceptance.parse(accepted.body);
    trace.step("claim_implementation", await observeTrace(issueId, { action: "NoReviewAction" }));

    const stopped = await world.api(`/api/issues/${issueId}/work-sessions/stop`, {
      method: "POST",
      token: acceptance.dispatchToken,
      body: { outcome: "review" },
    });
    expect(stopped.status).toBe(200);
    trace.step("stop_implementation", await observeTrace(issueId, { action: "NoReviewAction" }));

    // The private acceptance path claims Review atomically, in Review.
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });
    // Read each credential's role from the server while both are still live.
    const supervisorWriter = await writerOf(attempt.supervisorToken);
    const reviewerWriter = await writerOf(attempt.reviewerToken);
    expect(supervisorWriter).toBe("Supervisor");
    expect(reviewerWriter).toBe("Reviewer");
    trace.step("start_review", await observeTrace(issueId, { action: "NoReviewAction" }));

    // Renewal is the supervisor's; telemetry is the reviewer's; release ends it.
    const renewed = await world.api(`/api/issues/${issueId}/work-sessions/renew`, {
      method: "POST",
      token: attempt.supervisorToken,
      body: { sessionId: attempt.sessionId },
    });
    expect(renewed.status).toBe(200);
    trace.step(
      "renew_review",
      await observeTrace(issueId, { action: "Renewed", writer: supervisorWriter }),
    );

    const report = await world.api(`/api/issues/${issueId}/work-sessions/progress`, {
      method: "POST",
      token: attempt.reviewerToken,
      body: { summary: "Read the pinned pair", outputTokens: 3 },
    });
    expect(report.status).toBe(200);
    trace.step(
      "report_review",
      await observeTrace(issueId, { action: "Reported", writer: reviewerWriter }),
    );

    const released = await world.api(`/api/issues/${issueId}/work-sessions/stop`, {
      method: "POST",
      token: attempt.supervisorToken,
      body: { sessionId: attempt.sessionId, outcome: "released" },
    });
    expect(released.status).toBe(200);
    trace.step(
      "release_review",
      await observeTrace(issueId, { action: "Released", writer: supervisorWriter }),
    );

    await expect(trace).toConformTo("spec/delegated_review.spock", {
      model: "review_enabled",
      requireAllFields: true,
    });
  });
});
