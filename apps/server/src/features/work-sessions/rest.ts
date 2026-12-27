import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
  ActiveWorkSessionsResponse,
  ClaimWorkSessionInput,
  IssuesResponse,
  ListSessionActivitiesInput,
  LogSessionActivityInput,
  ReacquireWorkSessionInput,
  RenewWorkSessionInput,
  ReadyWorkInput,
  ReportProgressInput,
  RequestStopWorkSessionInput,
  ResumeWorkSessionInput,
  ResumeWorkSessionResult,
  IssueReviewStatus,
  ReviewAttemptsResponse,
  ReviewReport,
  ReviewReportsResponse,
  SessionActivitiesResponse,
  SessionActivity,
  type SessionTelemetry,
  StopWorkSessionInput,
  SubmitReviewReportBody,
  WorkSession,
  WorkSessionsResponse,
  IssueParams,
  ProjectParams,
  WorkspaceParams,
} from "@orrery/contract";
import {
  problemContent as problem,
  problemResponse,
  validationHook,
} from "../../platform/problem.ts";
import type { SessionReader } from "../accounts/index.ts";
import { agentErrorStatus, isAgentError, type AgentAuthenticator } from "../agents/index.ts";
import {
  assertDispatchBodyAllowed,
  assertDispatchRestAllowed,
  assertDispatchToolAllowed,
  type DispatchTarget,
} from "../agents/index.ts";
import type { WorkActor } from "../projects/index.ts";
import { SessionsError, type SessionsErrorKind, type SessionsService } from "./service.ts";

const claimBody = ClaimWorkSessionInput.omit({ issueId: true });
const renewBody = RenewWorkSessionInput.omit({ issueId: true });
const progressBody = ReportProgressInput.omit({ issueId: true });
const stopBody = StopWorkSessionInput.omit({ issueId: true });
const stopRequestBody = RequestStopWorkSessionInput.omit({ issueId: true });
const resumeBody = ResumeWorkSessionInput.omit({ issueId: true });
const reacquireBody = ReacquireWorkSessionInput.omit({ issueId: true });
const logActivityBody = LogSessionActivityInput.omit({ issueId: true });
const readyWorkQuery = ReadyWorkInput.omit({ projectId: true }).extend({
  // Hono collapses a single repeated query value to a scalar, so accept both
  // `?labels=bug` and `?labels=bug&labels=urgent` for the same string array.
  labels: z.preprocess(
    (value) => (typeof value === "string" ? [value] : value),
    ReadyWorkInput.shape.labels,
  ),
});

const telemetryOf = (body: SessionTelemetry | undefined): SessionTelemetry | undefined =>
  body === undefined
    ? undefined
    : {
        inputTokens: body.inputTokens,
        outputTokens: body.outputTokens,
        costUsdMicros: body.costUsdMicros,
      };

const claim = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/work-sessions",
  summary: "Claim an issue for an agent and run",
  description:
    "Start a work session. The session belongs to the authenticated agent, the named run, the key's workspace and the issue — not to the key itself. An agent may claim only work that is unassigned or assigned to its owner human. At most one active session can hold an issue; helpers passing the same (agent, run, issue) join it. The claim is a five-minute lease evaluated in database time.",
  request: {
    params: IssueParams,
    body: { required: true, content: { "application/json": { schema: claimBody } } },
  },
  responses: {
    201: {
      description: "The active work session",
      content: { "application/json": { schema: WorkSession } },
    },
    400: problem("The claim is invalid"),
    401: problem("An agent key is required, or the key is invalid or revoked"),
    403: problem("Contribute access is required to claim this issue"),
    404: problem("No such issue or run is in scope for this agent"),
    409: problem(
      "The issue is not ready work (todo), is assigned to another worker, or another worker holds it",
    ),
  },
});

const renew = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/work-sessions/renew",
  summary: "Check in and renew a claim",
  description:
    "Refresh the five-minute lease in database time for the live session this agent holds on the issue. An expired or released session is never renewed or silently reacquired. An optional sessionId fences a delayed call from an interrupted session.",
  request: {
    params: IssueParams,
    body: { required: false, content: { "application/json": { schema: renewBody } } },
  },
  responses: {
    200: {
      description: "The renewed session",
      content: { "application/json": { schema: WorkSession } },
    },
    400: problem("The issue id is invalid"),
    401: problem("An agent key is required, or the key is invalid or revoked"),
    403: problem("Contribute access is required to renew this claim"),
    404: problem("No such issue is in scope for this agent"),
    409: problem("This agent holds no live session for this issue"),
  },
});

const progress = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/work-sessions/progress",
  summary: "Record progress on a live session",
  description:
    "Store a progress summary on the live session this agent holds. Progress is held independently of the lease, so expiry never erases it. Requires a live session; an optional sessionId fences a delayed report from an expired one.",
  request: {
    params: IssueParams,
    body: { required: true, content: { "application/json": { schema: progressBody } } },
  },
  responses: {
    200: {
      description: "The session with its updated progress",
      content: { "application/json": { schema: WorkSession } },
    },
    400: problem("The progress report is invalid"),
    401: problem("An agent key is required, or the key is invalid or revoked"),
    403: problem("Contribute access is required to work on this issue"),
    404: problem("No such issue is in scope for this agent"),
    409: problem("This agent holds no live session for this issue"),
  },
});

const stop = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/work-sessions/stop",
  summary: "Complete or release a live session",
  description:
    "End the live session this agent holds. Stopping is distinct from closing the issue; the outcome records whether the work completed or was released for another worker. An optional sessionId fences a delayed completion from an expired session. On a review handoff, a dispatch-scoped runner may include the optional `handoff` comparison captured before teardown; the server never commits or pushes.",
  request: {
    params: IssueParams,
    body: { required: true, content: { "application/json": { schema: stopBody } } },
  },
  responses: {
    200: {
      description: "The ended session",
      content: { "application/json": { schema: WorkSession } },
    },
    400: problem("The stop request is invalid"),
    401: problem("An agent key is required, or the key is invalid or revoked"),
    403: problem("Contribute access is required to work on this issue"),
    404: problem("No such issue is in scope for this agent"),
    409: problem(
      "This agent holds no live session for this issue, the issue is waiting on human input, or the issue is no longer in progress",
    ),
  },
});

const requestStop = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/work-sessions/stop-request",
  summary: "Ask the holding agent to stop",
  description:
    "A human with Contribute or Manage on the project asks the agent holding the live session to stop. An implementation session stays active (shown as stopping) and the agent learns of the stop request on its next renew or progress check-in. A review session stops immediately: its session is ended, tokens are invalidated, the open dispatch is settled and queued work is cancelled, while the issue stays in Review. Pass `expectedReview` to fence a review stop against a changed visit, target or attempt; a mismatch answers `409 review_conflict` with the current state. The five-minute lease remains the hard backstop. Agents, Readers and non-members are refused; an inactive or expired session cannot be stopped.",
  request: {
    params: IssueParams,
    body: { required: false, content: { "application/json": { schema: stopRequestBody } } },
  },
  responses: {
    200: {
      description:
        "The session carrying the recorded stop request, or the ended review session when a review was stopped",
      content: { "application/json": { schema: WorkSession } },
    },
    400: problem("The stop request is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Only a human with Contribute or Manage on the project may request a stop"),
    404: problem("No such issue is in scope for the caller"),
    409: problem(
      "The work session is no longer active, or expectedReview no longer matches the open review (review_conflict)",
    ),
  },
});

const resume = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/work-sessions/resume",
  summary: "Inspect the original run's claim after an interruption",
  description:
    "Report how the named run's claim on this issue stands: active, expired, ended or none, with the progress recorded before any interruption. Evaluated in database time as a read; it never renews or resurrects an expired lease.",
  request: {
    params: IssueParams,
    body: { required: true, content: { "application/json": { schema: resumeBody } } },
  },
  responses: {
    200: {
      description: "The run's claim disposition and session",
      content: { "application/json": { schema: ResumeWorkSessionResult } },
    },
    400: problem("The resume request is invalid"),
    401: problem("An agent key is required, or the key is invalid or revoked"),
    403: problem("Read access is required to inspect this issue"),
    404: problem("No such issue or run is in scope for this agent"),
  },
});

const reacquire = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/work-sessions/reacquire",
  summary: "Reacquire this run's expired claim",
  description:
    "Re-arm the named run's expired claim on this issue as a new active session for the same agent, run, workspace and issue, carrying forward the recorded progress. Allowed only while no other worker holds a live claim and the issue is not paused for input. Retries with the same run return the same session; a stale call is never turned into a fresh claim.",
  request: {
    params: IssueParams,
    body: { required: true, content: { "application/json": { schema: reacquireBody } } },
  },
  responses: {
    201: {
      description: "The reacquired active session",
      content: { "application/json": { schema: WorkSession } },
    },
    400: problem("The reacquire request is invalid"),
    401: problem("An agent key is required, or the key is invalid or revoked"),
    403: problem("Contribute access is required to reacquire this claim"),
    404: problem("No such issue or run is in scope for this agent"),
    409: problem(
      "The issue is claimed by another worker, paused for input, assigned to another human, or the claim was never expired",
    ),
  },
});

const current = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/work-sessions",
  summary: "The most recent work session for an issue",
  description:
    "Read the last session recorded for an issue, including its progress and the lease deadline. A stale active lease is reported as expired in database time. This read needs no claim and never renews one.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The most recent session",
      content: { "application/json": { schema: WorkSession } },
    },
    400: problem("The issue id is invalid"),
    401: problem("Not signed in, or the agent key is invalid or revoked"),
    403: problem("Read access is required to inspect this issue"),
    404: problem("No such issue or session is in scope for the caller"),
    409: problem("No session was recorded for this issue"),
  },
});

const all = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/work-sessions/all",
  summary: "Every work session recorded for an issue",
  description:
    "Read the full history of sessions for an issue, newest first: active, completed, released and expired. This read needs no claim.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The issue's sessions",
      content: { "application/json": { schema: WorkSessionsResponse } },
    },
    400: problem("The issue id is invalid"),
    401: problem("Not signed in, or the agent key is invalid or revoked"),
    403: problem("Read access is required to inspect this issue"),
    404: problem("No such issue is in scope for the caller"),
  },
});

const logActivity = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/work-sessions/activities",
  summary: "Append an activity to a live session",
  description:
    "Append an ephemeral thought, action or status entry to the live work session this agent holds on the issue. Entries are kept in their own append-only timeline, independent of the claim lease and never in issue_comments, so an interrupted or completed session stays inspectable. An optional sessionId fences a delayed write from an interrupted session.",
  request: {
    params: IssueParams,
    body: { required: true, content: { "application/json": { schema: logActivityBody } } },
  },
  responses: {
    201: {
      description: "The appended activity",
      content: { "application/json": { schema: SessionActivity } },
    },
    400: problem("The activity is invalid"),
    401: problem("An agent key is required, or the key is invalid or revoked"),
    403: problem("Contribute access is required to work on this issue"),
    404: problem("No such issue is in scope for this agent"),
    409: problem("This agent holds no live session for this issue"),
  },
});

const listActivities = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/work-sessions/{sessionId}/activities",
  summary: "The activity timeline of one work session",
  description:
    "List the ephemeral thought/action/status entries recorded for one work session, newest first. Read access to the issue's project is enough, for a human or an agent; no claim is needed. Unrelated callers get 404 rather than a 403 that would reveal the issue or session. Entries survive expiry and completion and are never part of issue_comments.",
  request: { params: ListSessionActivitiesInput },
  responses: {
    200: {
      description: "The session's activity timeline, newest first",
      content: { "application/json": { schema: SessionActivitiesResponse } },
    },
    400: problem("The issue or session id is invalid"),
    401: problem("Not signed in, or the agent key is invalid or revoked"),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No such issue or work session is in scope for the caller"),
  },
});

const activeSessions = createRoute({
  method: "get",
  path: "/api/workspaces/{workspaceId}/work-sessions/active",
  summary: "Active work sessions in a workspace",
  description:
    "The live sessions in a workspace that the caller can read, evaluated in database time and including any stop request. A read only: it never renews a lease. Projects without access are omitted, so the listing cannot enumerate issues.",
  request: { params: WorkspaceParams },
  responses: {
    200: {
      description: "The active sessions, newest first",
      content: { "application/json": { schema: ActiveWorkSessionsResponse } },
    },
    400: problem("The workspace id is invalid"),
    401: problem("Not signed in, or the agent key is invalid or revoked"),
    403: problem("The credential is not permitted for this operation"),
  },
});

const readyWork = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/ready-work",
  summary: "Minimal ready-work listing for a project",
  description:
    "Open issues that are not Needs input, have no live active session, and have no blocker whose status is not closed, evaluated in database time. `filter` selects all claimable work (the default), only work assigned to the caller (for an agent, its owner human), or only unassigned work; an agent never sees work assigned to another human. `labels` keeps only work carrying every named project label, matched case-insensitively; repeat the parameter for more labels. Assigned work sorts first, then priority, sortOrder and createdAt. Needs no claim; a full board is out of scope.",
  request: { params: ProjectParams, query: readyWorkQuery },
  responses: {
    200: {
      description: "The ready issues",
      content: { "application/json": { schema: IssuesResponse } },
    },
    400: problem("The project id is invalid"),
    401: problem("Not signed in, or the agent key is invalid or revoked"),
    403: problem("Read access is required to list ready work"),
    404: problem("No such project is in scope for the caller"),
  },
});

const submitReport = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/work-sessions/report",
  summary: "Publish the durable report of a live Review attempt",
  description:
    "Reviewer credential only. Validates the recommendation, summary, limitations and findings, then atomically stores the immutable report (with the pinned target, requirements snapshot, reviewer surface, mode and any trusted runner-observed checks), completes the session, revokes the attempt credentials, records project activity and enqueues one deduplicated result notification to the requester and current assignee. A duplicate submission never replaces the report or repeats side effects; reconcile a lost reply through the authenticated runner review-status route. Raw logs, credentials and owner-only output are never stored or returned in a report.",
  request: {
    params: IssueParams,
    body: { required: true, content: { "application/json": { schema: SubmitReviewReportBody } } },
  },
  responses: {
    201: {
      description: "The immutable review report",
      content: { "application/json": { schema: ReviewReport } },
    },
    400: problem("The review report is invalid"),
    401: problem("A reviewer credential is required, or it is invalid or revoked"),
    403: problem("This credential has no review report authority"),
    404: problem("No such issue is in scope for this attempt"),
    409: problem(
      "The review attempt is not live, the issue is not in Review, or a report already exists",
    ),
  },
});

const reviewReports = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/review-reports",
  summary: "List durable review reports for an issue",
  description:
    "Read access to the issue's project. Returns every immutable report newest first, including its pinned comparison, requirements snapshot, reviewer surface, mode, findings with stable report-local links, reviewer assessment and separately labelled runner-observed checks. Inspection reports show that tests were not run; missing checks are disclosed. Raw owner-only logs never appear. Trash hides reports with the issue; purge deletes them.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The issue's review reports",
      content: { "application/json": { schema: ReviewReportsResponse } },
    },
    400: problem("The issue id is invalid"),
    401: problem("Not signed in, or the agent key is invalid or revoked"),
    403: problem("Read access is required to read this issue"),
    404: problem("No such issue is in scope for the caller"),
  },
});

const reviewAttempts = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/review-attempts",
  summary: "List review attempts and their distinct states for an issue",
  description:
    "Read access to the issue's project. Distinguishes queued, running, failed, cancelled, expired and uncertain attempts from a reported attempt, which carries its recommendation (an inconclusive report is a reported attempt, never a failure). Trash hides attempts with the issue; purge deletes them.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The issue's review attempts",
      content: { "application/json": { schema: ReviewAttemptsResponse } },
    },
    400: problem("The issue id is invalid"),
    401: problem("Not signed in, or the agent key is invalid or revoked"),
    403: problem("Read access is required to read this issue"),
    404: problem("No such issue is in scope for the caller"),
  },
});

const reviewStatus = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/review-status",
  summary: "Explain review report freshness, disagreement and the latest attempt",
  description:
    "Read access to the issue's project. Returns the issue's latest requirements revision, any open Review visit, the currently selected comparison, every durable report with its derived freshness (`current`, `outdated` or `historical`), and the latest Review attempt separately. Requirements are compared with the latest revision, never the frozen visit entry snapshot; comments after a report's discussion cutoff set `newerDiscussion` without outdating the report; a changed selected comparison or requirements marks a same-visit report outdated; reports from earlier visits are historical. Opposing current recommendations both remain in the list and set `reviewersDisagree`. Local commit availability is not part of this read: missing objects affect reruns only. Trash hides this status with the issue; purge deletes it.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The issue's review history status",
      content: { "application/json": { schema: IssueReviewStatus } },
    },
    400: problem("The issue id is invalid"),
    401: problem("Not signed in, or the agent key is invalid or revoked"),
    403: problem("Read access is required to read this issue"),
    404: problem("No such issue is in scope for the caller"),
  },
});

export const routes = [
  claim,
  renew,
  progress,
  stop,
  requestStop,
  resume,
  reacquire,
  current,
  all,
  logActivity,
  listActivities,
  submitReport,
  reviewReports,
  reviewAttempts,
  reviewStatus,
  activeSessions,
  readyWork,
];

const statusFor = {
  not_signed_in: 401,
  issue_not_found: 404,
  project_not_found: 404,
  run_not_found: 404,
  insufficient_access: 403,
  issue_claimed: 409,
  issue_needs_input: 409,
  issue_blocked: 409,
  session_required: 409,
  human_sign_in_required: 401,
  agents_cannot_request_stop: 403,
  session_not_active: 409,
  session_not_found: 404,
  review_unavailable: 409,
  review_scope_forbidden: 403,
  handoff_requires_dispatch: 409,
  handoff_requires_review: 409,
  review_report_exists: 409,
  review_report_not_allowed: 409,
  issue_assigned_to_other_human: 409,
  review_conflict: 409,
} as const satisfies Record<SessionsErrorKind, number>;

function isKind<K extends readonly SessionsErrorKind[]>(
  error: SessionsError,
  kinds: K,
): error is SessionsError & { kind: K[number] } {
  return kinds.some((kind) => kind === error.kind);
}

function failure<K extends readonly SessionsErrorKind[]>(c: Context, error: unknown, kinds: K) {
  if (isAgentError(error)) {
    return problemResponse(c, {
      status: agentErrorStatus(error.kind),
      code: error.kind,
      title: error.message,
    });
  }
  if (error instanceof SessionsError && isKind(error, kinds)) {
    return problemResponse(c, {
      status: statusFor[error.kind],
      code: error.kind,
      title: error.message,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
      ...(error.errors === undefined ? {} : { errors: error.errors }),
      ...(error.review === undefined ? {} : { extensions: { review: error.review } }),
    });
  }
  throw error;
}

const claimKinds = [
  "not_signed_in",
  "issue_not_found",
  "run_not_found",
  "insufficient_access",
  "issue_claimed",
  "issue_blocked",
  "issue_needs_input",
  "issue_assigned_to_other_human",
  "review_unavailable",
] as const;
const writeKinds = [
  "not_signed_in",
  "issue_not_found",
  "insufficient_access",
  "session_required",
  "review_scope_forbidden",
] as const;
const stopKinds = [
  ...writeKinds,
  "issue_needs_input",
  "issue_blocked",
  "handoff_requires_dispatch",
  "handoff_requires_review",
] as const;
const renewKinds = [...writeKinds, "issue_blocked"] as const;
const reportKinds = [
  ...writeKinds,
  "review_report_exists",
  "review_report_not_allowed",
  "issue_blocked",
  "issue_needs_input",
] as const;
const stopRequestKinds = [
  "human_sign_in_required",
  "agents_cannot_request_stop",
  "issue_not_found",
  "insufficient_access",
  "session_not_active",
  "review_conflict",
] as const;
const resumeKinds = [
  "not_signed_in",
  "issue_not_found",
  "run_not_found",
  "insufficient_access",
] as const;
const reacquireKinds = [
  "not_signed_in",
  "issue_not_found",
  "run_not_found",
  "insufficient_access",
  "issue_claimed",
  "issue_blocked",
  "session_required",
  "issue_assigned_to_other_human",
  "review_unavailable",
] as const;
const currentKinds = writeKinds;
const listActivitiesKinds = [
  "not_signed_in",
  "issue_not_found",
  "session_not_found",
  "review_scope_forbidden",
] as const;
const listKinds = [
  "not_signed_in",
  "issue_not_found",
  "insufficient_access",
  "review_scope_forbidden",
] as const;
const readyKinds = ["not_signed_in", "project_not_found", "insufficient_access"] as const;

export function createSessionsRest(
  service: SessionsService,
  sessionReader: SessionReader,
  authenticate: AgentAuthenticator,
) {
  const app = new OpenAPIHono({ defaultHook: validationHook });

  const workActor = async (c: Context): Promise<WorkActor | null> => {
    const identity = await authenticate(c.req.raw);
    if (identity !== null) {
      assertDispatchRestAllowed(identity, c.req.method, c.req.path);
      return { kind: "agent", identity };
    }
    const account = await sessionReader(c);
    return account === null ? null : { kind: "human", account };
  };
  const agentActor = async (c: Context) => {
    const identity = await authenticate(c.req.raw);
    if (identity === null) return null;
    assertDispatchRestAllowed(identity, c.req.method, c.req.path);
    return { kind: "agent" as const, identity };
  };
  /** Fence every id carried in a session body or path to the dispatch scope. */
  const fenceSessionBody = (
    identity: NonNullable<Awaited<ReturnType<typeof authenticate>>>,
    body: Record<string, unknown>,
    issueId?: string,
    paramSessionId?: string,
  ) => {
    const target: DispatchTarget = {};
    if (issueId !== undefined) target.issueId = issueId;
    const sessionId = body.sessionId ?? paramSessionId;
    if (typeof sessionId === "string") target.sessionId = sessionId;
    if (typeof body.runId === "string") target.runId = body.runId;
    if (typeof body.outcome === "string") target.outcome = body.outcome;
    assertDispatchBodyAllowed(identity, target);
  };

  app.openapi(claim, async (c) => {
    try {
      return c.json(
        await service.claim(await agentActor(c), {
          issueId: c.req.valid("param").issueId,
          runId: c.req.valid("json").runId,
        }),
        201,
      );
    } catch (error) {
      return failure(c, error, claimKinds);
    }
  });

  app.openapi(renew, async (c) => {
    try {
      const body = c.req.valid("json");
      return c.json(
        await service.renew(
          await agentActor(c),
          c.req.valid("param").issueId,
          body?.sessionId,
          telemetryOf(body),
        ),
        200,
      );
    } catch (error) {
      return failure(c, error, renewKinds);
    }
  });

  app.openapi(progress, async (c) => {
    try {
      const body = c.req.valid("json");
      const actor = await agentActor(c);
      if (actor !== null) fenceSessionBody(actor.identity, body, c.req.valid("param").issueId);
      return c.json(
        await service.progress(
          actor,
          c.req.valid("param").issueId,
          body.summary,
          body.sessionId,
          telemetryOf(body),
          body.planSteps,
        ),
        200,
      );
    } catch (error) {
      return failure(c, error, writeKinds);
    }
  });

  app.openapi(stop, async (c) => {
    try {
      const body = c.req.valid("json");
      const actor = await agentActor(c);
      if (actor !== null) {
        fenceSessionBody(actor.identity, body, c.req.valid("param").issueId);
        assertDispatchToolAllowed(actor.identity, "stop_session", {
          outcome: body.outcome,
          sessionId: body.sessionId,
        });
      }
      return c.json(
        await service.stop(
          actor,
          c.req.valid("param").issueId,
          body.outcome,
          body.sessionId,
          telemetryOf(body),
          body.handoff,
        ),
        200,
      );
    } catch (error) {
      return failure(c, error, stopKinds);
    }
  });

  app.openapi(requestStop, async (c) => {
    try {
      return c.json(
        await service.requestStop(
          await workActor(c),
          c.req.valid("param").issueId,
          c.req.valid("json")?.reason,
          c.req.valid("json")?.expectedReview,
        ),
        200,
      );
    } catch (error) {
      return failure(c, error, stopRequestKinds);
    }
  });

  app.openapi(resume, async (c) => {
    try {
      const body = c.req.valid("json");
      const actor = await agentActor(c);
      if (actor !== null) fenceSessionBody(actor.identity, body, c.req.valid("param").issueId);
      return c.json(
        await service.resume(actor, {
          issueId: c.req.valid("param").issueId,
          runId: body.runId,
        }),
        200,
      );
    } catch (error) {
      return failure(c, error, resumeKinds);
    }
  });

  app.openapi(reacquire, async (c) => {
    try {
      return c.json(
        await service.reacquire(await agentActor(c), {
          issueId: c.req.valid("param").issueId,
          runId: c.req.valid("json").runId,
        }),
        201,
      );
    } catch (error) {
      return failure(c, error, reacquireKinds);
    }
  });

  app.openapi(current, async (c) => {
    try {
      return c.json(
        await service.getSession(await workActor(c), c.req.valid("param").issueId),
        200,
      );
    } catch (error) {
      return failure(c, error, currentKinds);
    }
  });

  app.openapi(all, async (c) => {
    try {
      return c.json(
        await service.listSessions(await workActor(c), c.req.valid("param").issueId),
        200,
      );
    } catch (error) {
      return failure(c, error, listKinds);
    }
  });

  app.openapi(logActivity, async (c) => {
    try {
      const body = c.req.valid("json");
      const actor = await agentActor(c);
      if (actor !== null) fenceSessionBody(actor.identity, body, c.req.valid("param").issueId);
      return c.json(
        await service.logActivity(actor, {
          issueId: c.req.valid("param").issueId,
          kind: body.kind,
          summary: body.summary,
          detail: body.detail,
          sessionId: body.sessionId,
        }),
        201,
      );
    } catch (error) {
      return failure(c, error, writeKinds);
    }
  });

  app.openapi(listActivities, async (c) => {
    try {
      const { issueId, sessionId } = c.req.valid("param");
      const actor = await workActor(c);
      if (actor?.kind === "agent") {
        fenceSessionBody(actor.identity, {}, issueId, sessionId);
      }
      return c.json(await service.listActivities(actor, issueId, sessionId), 200);
    } catch (error) {
      return failure(c, error, listActivitiesKinds);
    }
  });

  app.openapi(submitReport, async (c) => {
    try {
      const issueId = c.req.valid("param").issueId;
      const body = c.req.valid("json");
      const actor = await agentActor(c);
      if (actor !== null) {
        fenceSessionBody(actor.identity, body, issueId);
        assertDispatchToolAllowed(actor.identity, "submit_review_report", {
          issueId,
          ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }),
        });
      }
      return c.json(await service.submitReviewReport(actor, issueId, body), 201);
    } catch (error) {
      return failure(c, error, reportKinds);
    }
  });

  app.openapi(reviewReports, async (c) => {
    try {
      return c.json(
        await service.listReviewReports(await workActor(c), c.req.valid("param").issueId),
        200,
      );
    } catch (error) {
      return failure(c, error, listKinds);
    }
  });

  app.openapi(reviewAttempts, async (c) => {
    try {
      return c.json(
        await service.listReviewAttempts(await workActor(c), c.req.valid("param").issueId),
        200,
      );
    } catch (error) {
      return failure(c, error, listKinds);
    }
  });

  app.openapi(reviewStatus, async (c) => {
    try {
      return c.json(
        await service.getIssueReviewStatus(await workActor(c), c.req.valid("param").issueId),
        200,
      );
    } catch (error) {
      return failure(c, error, listKinds);
    }
  });

  app.openapi(activeSessions, async (c) => {
    try {
      return c.json(
        await service.activeSessions(await workActor(c), c.req.valid("param").workspaceId),
        200,
      );
    } catch (error) {
      return failure(c, error, ["not_signed_in"] as const);
    }
  });

  app.openapi(readyWork, async (c) => {
    try {
      return c.json(
        await service.readyWork(
          await workActor(c),
          c.req.valid("param").projectId,
          c.req.valid("query").filter,
          c.req.valid("query").labels,
        ),
        200,
      );
    } catch (error) {
      return failure(c, error, readyKinds);
    }
  });

  return app;
}
