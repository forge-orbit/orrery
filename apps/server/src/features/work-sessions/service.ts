import { randomUUID } from "node:crypto";
import {
  ProjectAccessLevel,
  ProjectActivityType,
  WorkSessionStatus,
  WorkSessionPurpose,
  dispatchCredentialSplit,
  sessionWriteAllowed,
  reviewExpectationMatches,
  type ActiveWorkSession,
  type AgentIdentity,
  type ExpectedReview,
  type FieldError,
  type Issue,
  type IssueReviewStatus,
  type ReadyWorkFilter,
  type ReviewConflict,
  type ReviewInterruption,
  type ReacquireWorkSessionInput,
  type ResumeDisposition,
  type ReviewHandoffCapture,
  type ResumeWorkSessionInput,
  type ResumeWorkSessionResult,
  type LogSessionActivityInput,
  type PlanSteps,
  type ReviewAttempt,
  type ReviewReport,
  type ReviewTerminationReason,
  type SessionActivity,
  type SessionTelemetry,
  type SessionWriteOperation,
  type StopOutcome,
  type SubmitReviewReportBody,
  type WorkCompletionOutcome,
  type WorkSession,
  type WorkSessionOutcome,
  ReviewReportSubmission,
  reviewRecommendationLabel,
  reviewReportNotificationSummary,
} from "@orrery/contract";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias, type PgInsertValue } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { DbTransaction } from "../../platform/db.ts";
import type { Logger } from "../../platform/log.ts";
import { lockRows, sortedLockIds } from "../../platform/locks.ts";
import {
  agents,
  dispatchTokens,
  humans,
  issueDependencies,
  issueLabels,
  issueRequirementsRevisions,
  issues,
  issueReviewHandoffs,
  issueReviewVisits,
  projectActivity,
  projectLabels,
  projects,
  reviewAttemptContexts,
  reviewAttemptTerminations,
  reviewReports,
  runnerCommands,
  runnerDispatches,
  runnerHosts,
  runners,
  runs,
  workSessionActivities,
  workSessions,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import type { NotifyActivity } from "../notifications/index.ts";
import type { EnqueueIssueCommand } from "../runners/index.ts";
import type { EnqueueWebhookActivity } from "../webhooks/index.ts";
import {
  ProjectsError,
  issueWorkTarget,
  recordReviewEntry,
  type CancelReviewAttempts,
  type ReadReviewInterruptions,
  type ReviewActor,
  type WorkActor,
} from "../projects/index.ts";
import { decideReacquire, resumeDispositionFor, workSessionMachine } from "./state-machine.ts";
import { normalizeReviewHandoff } from "./handoff.ts";
import {
  loadReviewAttempts,
  loadReviewReports,
  loadTrustedCheckReport,
  recordReviewTermination,
  toReviewReport,
} from "./review-reports.ts";
import { loadIssueReviewStatus } from "./review-status.ts";

export type SessionsErrorKind =
  | "not_signed_in"
  | "issue_not_found"
  | "project_not_found"
  | "run_not_found"
  | "insufficient_access"
  | "issue_claimed"
  | "issue_needs_input"
  | "issue_blocked"
  | "session_required"
  | "human_sign_in_required"
  | "agents_cannot_request_stop"
  | "session_not_active"
  | "session_not_found"
  | "review_unavailable"
  | "review_scope_forbidden"
  | "handoff_requires_dispatch"
  | "handoff_requires_review"
  | "review_report_exists"
  | "review_report_not_allowed"
  | "issue_assigned_to_other_human"
  | "review_conflict";

const messages: Record<SessionsErrorKind, string> = {
  not_signed_in: "An agent key is required.",
  issue_not_found: "No such issue is in scope for this agent.",
  project_not_found: "No such project is in scope for the caller.",
  run_not_found: "No such run belongs to this agent in this workspace.",
  insufficient_access: "Contribute access is required to work on this issue.",
  issue_claimed: "Another worker holds the active session for this issue.",
  issue_needs_input: "This issue needs human input and cannot be claimed yet.",
  issue_blocked:
    "This issue is not ready work (todo) or is paused for input, so it cannot be claimed or reacquired.",
  session_required: "This agent holds no live session for this issue.",
  human_sign_in_required: "Sign in as a human to request a stop.",
  agents_cannot_request_stop: "Only a human with Contribute or Manage access may request a stop.",
  session_not_active: "The work session is no longer active.",
  session_not_found: "No such work session is in scope for the caller.",
  review_unavailable:
    "Review delegation is not enabled on this installation until every serving instance enforces it.",
  review_scope_forbidden:
    "This credential has no review authority for that write; renewal and release belong to the attempt's supervisor, and the reviewer only reads, reports telemetry and submits the report.",
  handoff_requires_dispatch:
    "Only a dispatch-scoped implementation runner may report a handoff comparison.",
  handoff_requires_review:
    "A handoff comparison can only be reported when the session stops for review.",
  review_report_exists:
    "A review report has already been published for this attempt; a duplicate never replaces it.",
  review_report_not_allowed:
    "Review reports can only be submitted by the reviewer credential of a live Review attempt.",
  issue_assigned_to_other_human:
    "This issue is assigned to another human and cannot be claimed by this agent.",
  review_conflict: "The review changed before this action. Refresh the issue and try again.",
};

export interface SessionsErrorDetails {
  detail?: string;
  errors?: FieldError[];
  review?: ReviewConflict;
}

export class SessionsError extends Error {
  readonly kind: SessionsErrorKind;
  readonly detail: string | undefined;
  readonly errors: FieldError[] | undefined;
  readonly review: ReviewConflict | undefined;

  constructor(kind: SessionsErrorKind, details: SessionsErrorDetails = {}) {
    super(messages[kind]);
    this.name = "SessionsError";
    this.kind = kind;
    this.detail = details.detail;
    this.errors = details.errors;
    this.review = details.review;
  }
}

const blockerIssue = alias(issues, "blocker_issue");
const blockerProject = alias(projects, "blocker_project");

export type SessionsProjectAccessCeiling = (
  tx: DbTransaction,
  workspaceId: string,
  humanId: string,
  projectIds: readonly string[],
) => Promise<Map<string, ProjectAccessLevel | null>>;

export type SessionsProjectAccessAtLeast = (
  actual: ProjectAccessLevel,
  required: ProjectAccessLevel,
) => boolean;

export interface SessionsDeps {
  db: PostgresJsDatabase;
  projectAccessCeiling: SessionsProjectAccessCeiling;
  projectAccessAtLeast: SessionsProjectAccessAtLeast;

  listIssues: (actor: WorkActor, projectId: string) => Promise<Issue[]>;

  questionLeaseDeadline?:
    | ((tx: DbTransaction, issueId: string) => Promise<Date | null>)
    | undefined;
  hasDueQuestion?: ((tx: DbTransaction, issueId: string) => Promise<boolean>) | undefined;
  evaluateQuestionDeadline?: ((tx: DbTransaction, issueId: string) => Promise<void>) | undefined;
  /** Due-question discovery stays in the inbox feature; work-sessions never queries questions. */
  dueQuestionIssueIds?: (() => Promise<string[]>) | undefined;
  notifyActivity?: NotifyActivity | undefined;
  onActivity?: EnqueueWebhookActivity | undefined;
  onRunnerCommand?: EnqueueIssueCommand | undefined;
  /** #199: roll a session's hot stream into ObjectStore after its end commits. */
  onSessionEnd?: ((sessionId: string) => Promise<void>) | undefined;
  /** Wired by the feature registry (#409); absent in service tests without reviews. */
  readReviewInterruptions?: ReadReviewInterruptions | undefined;
  cancelReviewAttempts?: CancelReviewAttempts | undefined;
  log?: Logger | undefined;
}

export type AgentActor = { kind: "agent"; identity: AgentIdentity };

export interface SessionsService {
  claim(actor: AgentActor | null, input: { issueId: string; runId: string }): Promise<WorkSession>;

  renew(
    actor: AgentActor | null,
    issueId: string,
    sessionId?: string,
    telemetry?: SessionTelemetry,
  ): Promise<WorkSession>;
  progress(
    actor: AgentActor | null,
    issueId: string,
    summary: string,
    sessionId?: string,
    telemetry?: SessionTelemetry,
    planSteps?: PlanSteps,
  ): Promise<WorkSession>;

  stop(
    actor: AgentActor | null,
    issueId: string,
    outcome: StopOutcome,
    sessionId?: string,
    telemetry?: SessionTelemetry,
    handoff?: ReviewHandoffCapture,
  ): Promise<WorkSession>;

  requestStop(
    actor: WorkActor | null,
    issueId: string,
    reason?: string,
    expectedReview?: ExpectedReview,
  ): Promise<WorkSession>;

  activeSessions(actor: WorkActor | null, workspaceId: string): Promise<ActiveWorkSession[]>;

  resume(actor: AgentActor | null, input: ResumeWorkSessionInput): Promise<ResumeWorkSessionResult>;
  reacquire(actor: AgentActor | null, input: ReacquireWorkSessionInput): Promise<WorkSession>;
  getSession(actor: WorkActor | null, issueId: string): Promise<WorkSession>;
  listSessions(actor: WorkActor | null, issueId: string): Promise<WorkSession[]>;

  logActivity(actor: AgentActor | null, input: LogSessionActivityInput): Promise<SessionActivity>;
  listActivities(
    actor: WorkActor | null,
    issueId: string,
    sessionId: string,
  ): Promise<SessionActivity[]>;

  /** Publish the one immutable report of a live Review attempt (#410). */
  submitReviewReport(
    actor: AgentActor | null,
    issueId: string,
    input: SubmitReviewReportBody,
  ): Promise<ReviewReport>;
  listReviewReports(actor: WorkActor | null, issueId: string): Promise<ReviewReport[]>;
  listReviewAttempts(actor: WorkActor | null, issueId: string): Promise<ReviewAttempt[]>;
  /** Freshness, disagreement and grouped history for one issue (#413). */
  getIssueReviewStatus(actor: WorkActor | null, issueId: string): Promise<IssueReviewStatus>;

  readyWork(
    actor: WorkActor | null,
    projectId: string,
    filter?: ReadyWorkFilter,
    labels?: readonly string[],
  ): Promise<Issue[]>;

  agentHoldsSession(
    tx: DbTransaction,
    agentId: string,
    workspaceId: string,
    issueId: string,
  ): Promise<boolean>;

  issueHasLiveSession(tx: DbTransaction, issueId: string): Promise<boolean>;

  /** Proactively evaluates overdue claim leases and question deadlines. */
  sweep(): Promise<void>;
}

type SessionRow = typeof workSessions.$inferSelect;
export type SessionView = SessionRow & { effectiveStatus: string };

const sessionColumns = {
  id: workSessions.id,
  agentId: workSessions.agentId,
  runId: workSessions.runId,
  workspaceId: workSessions.workspaceId,
  issueId: workSessions.issueId,
  status: workSessions.status,
  purpose: workSessions.purpose,
  effectiveStatus: sql<string>`case when ${workSessions.status} = 'active' and ${workSessions.leaseExpiresAt} <= statement_timestamp() then 'expired' else ${workSessions.status} end`,
  leaseExpiresAt: workSessions.leaseExpiresAt,
  progress: workSessions.progress,
  progressUpdatedAt: workSessions.progressUpdatedAt,
  planSteps: workSessions.planSteps,
  planStepsSeq: workSessions.planStepsSeq,
  planStepsSource: workSessions.planStepsSource,
  stopRequestedAt: workSessions.stopRequestedAt,
  stopRequestedByHumanId: workSessions.stopRequestedByHumanId,
  stopReason: workSessions.stopReason,
  inputTokens: workSessions.inputTokens,
  outputTokens: workSessions.outputTokens,
  costUsdMicros: workSessions.costUsdMicros,
  streamObjectId: workSessions.streamObjectId,
  createdAt: workSessions.createdAt,
  updatedAt: workSessions.updatedAt,
  endedAt: workSessions.endedAt,
};

function telemetryUpdate(
  telemetry: SessionTelemetry | undefined,
): Partial<typeof workSessions.$inferInsert> {
  const update: Partial<typeof workSessions.$inferInsert> = {};
  if (telemetry?.inputTokens !== undefined) update.inputTokens = telemetry.inputTokens;
  if (telemetry?.outputTokens !== undefined) update.outputTokens = telemetry.outputTokens;
  if (telemetry?.costUsdMicros !== undefined) update.costUsdMicros = telemetry.costUsdMicros;
  return update;
}

const iso = (value: Date | null) => value?.toISOString() ?? null;

export function toSession(row: SessionView): WorkSession {
  return {
    id: row.id,
    agentId: row.agentId,
    runId: row.runId,
    workspaceId: row.workspaceId,
    issueId: row.issueId,
    status: WorkSessionStatus.parse(row.effectiveStatus ?? row.status),
    purpose: WorkSessionPurpose.parse(row.purpose),
    leaseExpiresAt: row.leaseExpiresAt.toISOString(),
    progress: row.progress,
    progressUpdatedAt: iso(row.progressUpdatedAt),
    planSteps: row.planSteps ?? null,

    stopRequested: row.stopRequestedAt !== null,
    stopRequestedAt: iso(row.stopRequestedAt),
    stopReason: row.stopReason,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    costUsdMicros: row.costUsdMicros,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    endedAt: iso(row.endedAt),
  };
}

const activityColumns = {
  id: workSessionActivities.id,
  workSessionId: workSessionActivities.workSessionId,
  runId: workSessionActivities.runId,
  kind: workSessionActivities.kind,
  summary: workSessionActivities.summary,
  detail: workSessionActivities.detail,
  createdAt: workSessionActivities.createdAt,
};

type ActivityRow = typeof workSessionActivities.$inferSelect;

function toActivity(row: ActivityRow): SessionActivity {
  return {
    id: row.id,
    workSessionId: row.workSessionId,
    runId: row.runId,
    kind: row.kind,
    summary: row.summary,
    detail: row.detail ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function requireAgent(actor: AgentActor | null) {
  if (actor === null) throw new SessionsError("not_signed_in");
  return actor.identity;
}

/**
 * An agent may claim or reacquire an issue when it is unassigned or assigned
 * to the agent's owner human. Dispatch never mutates the assignee.
 */
function assertClaimAssignee(assigneeHumanId: string | null, ownerHumanId: string): void {
  if (assigneeHumanId !== null && assigneeHumanId !== ownerHumanId) {
    throw new SessionsError("issue_assigned_to_other_human");
  }
}

function assignedToActor(issue: Issue, actor: WorkActor): boolean {
  if (issue.assignee === null) return false;
  return issue.assignee.humanId === ownerHumanIdOf(actor);
}

/** The human an actor works for; an agent carries its owner in the identity. */
function ownerHumanIdOf(actor: WorkActor): string {
  return actor.kind === "agent" ? actor.identity.humanId : actor.account.humanId;
}

/**
 * SQL condition: the issue carries a project label whose name matches
 * case-insensitively. One condition per requested label gives AND semantics.
 */
export function issueCarriesLabel(tx: DbTransaction, lowerCaseName: string) {
  return exists(
    tx
      .select({ labelId: issueLabels.labelId })
      .from(issueLabels)
      .innerJoin(projectLabels, eq(projectLabels.id, issueLabels.labelId))
      .where(
        and(
          eq(issueLabels.issueId, issues.id),
          sql`lower(${projectLabels.name}) = ${lowerCaseName}`,
        ),
      ),
  );
}

/** Requested label names, lowercased and deduplicated for case-insensitive matching. */
export function wantedLabels(labels: readonly string[] | undefined): string[] {
  return [...new Set((labels ?? []).map((label) => label.toLowerCase()))];
}

async function humanStillHasWorkspaceAccess(
  tx: DbTransaction,
  workspaceId: string,
  humanId: string,
): Promise<boolean> {
  const [workspace] = await tx
    .select({ personalOwnerHumanId: workspaces.personalOwnerHumanId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (workspace === undefined) return false;
  if (workspace.personalOwnerHumanId === humanId) return true;
  const [membership] = await tx
    .select({ id: workspaceMemberships.id })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.humanId, humanId),
        isNull(workspaceMemberships.suspendedAt),
      ),
    )
    .limit(1);
  return membership !== undefined;
}

async function lockAgentWorkspaceAccess(tx: DbTransaction, identity: AgentIdentity): Promise<void> {
  const [owner] = await lockRows(
    tx,
    tx
      .select({ id: humans.id })
      .from(humans)
      .where(and(eq(humans.id, identity.humanId), isNull(humans.deactivatedAt))),
    humans,
    { strength: "key share" },
  );
  if (owner === undefined) throw new SessionsError("insufficient_access");

  const [agent] = await lockRows(
    tx,
    tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, identity.agentId), isNull(agents.deletedAt))),
    agents,
    { strength: "key share" },
  );
  if (agent === undefined) throw new SessionsError("insufficient_access");

  const [workspace] = await tx
    .select({ personalOwnerHumanId: workspaces.personalOwnerHumanId })
    .from(workspaces)
    .where(eq(workspaces.id, identity.workspaceId))
    .limit(1);
  if (workspace === undefined) throw new SessionsError("insufficient_access");
  if (workspace.personalOwnerHumanId === identity.humanId) return;
  const [membership] = await lockRows(
    tx,
    tx
      .select({ id: workspaceMemberships.id })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, identity.workspaceId),
          eq(workspaceMemberships.humanId, identity.humanId),
          isNull(workspaceMemberships.suspendedAt),
        ),
      ),
    workspaceMemberships,
    { strength: "key share" },
  );
  if (membership === undefined) throw new SessionsError("insufficient_access");
}

const noopNotifyActivity: NotifyActivity = async () => {};
const noopEnqueueActivity: EnqueueWebhookActivity = async () => {};

export type ReviewCancelOptions = {
  seqs?: { next: (runnerId: string) => number } | undefined;
  dispatchLocked?: boolean | undefined;
};

export interface ReleaseOwnedSessionsOptions {
  /** Restrict to one workspace (member removal); omit to release all owned sessions. */
  workspaceId?: string | undefined;
  notifyActivity?: NotifyActivity | undefined;
  onActivity?: EnqueueWebhookActivity | undefined;
  /** #409: queue the active-runner cancel command before ending a review Dispatch. */
  onCancelReviewDispatch?:
    | ((
        tx: DbTransaction,
        input: {
          runnerId: string;
          dispatchId: string;
          dispatchAttemptId: string;
          issueId: string;
          reason: string;
        },
        options?: ReviewCancelOptions,
      ) => Promise<void>)
    | undefined;
  cancelReason?: string | undefined;
  /** The caller already locked the member-revocation row union in canonical order. */
  locksHeld?: boolean | undefined;
}

/**
 * Release every active Work session owned by a human's Agents. Review-purpose
 * sessions end through the same termination/activity path as stop and expiry
 * so member removal and account deactivation never leave an unexplained claim.
 */
export async function releaseOwnedAgentWorkSessions(
  tx: DbTransaction,
  humanId: string,
  options: ReleaseOwnedSessionsOptions = {},
): Promise<void> {
  const ownedAgents = tx.select({ id: agents.id }).from(agents).where(eq(agents.humanId, humanId));
  const claims = await tx
    .select({
      id: workSessions.id,
      issueId: workSessions.issueId,
      agentId: workSessions.agentId,
      purpose: workSessions.purpose,
      live: sql<boolean>`${workSessions.leaseExpiresAt} > statement_timestamp()`,
    })
    .from(workSessions)
    .where(
      and(
        eq(workSessions.status, WorkSessionStatus.enum.active),
        inArray(workSessions.agentId, ownedAgents),
        ...(options.workspaceId === undefined
          ? []
          : [eq(workSessions.workspaceId, options.workspaceId)]),
      ),
    );
  if (claims.length === 0) return;

  const runnerIssueIds = await tx
    .selectDistinct({ issueId: runnerDispatches.issueId })
    .from(runnerDispatches)
    .innerJoin(runners, eq(runners.id, runnerDispatches.runnerId))
    .innerJoin(runnerHosts, eq(runnerHosts.id, runners.hostId))
    .where(
      and(
        eq(runnerHosts.humanId, humanId),
        ...(options.workspaceId === undefined
          ? []
          : [eq(runners.workspaceId, options.workspaceId)]),
        inArray(runnerDispatches.state, ["pending", "active", "uncertain"]),
      ),
    );
  const runnerTokenIssueIds = await tx
    .selectDistinct({ issueId: dispatchTokens.issueId })
    .from(dispatchTokens)
    .innerJoin(runners, eq(runners.id, dispatchTokens.runnerId))
    .innerJoin(runnerHosts, eq(runnerHosts.id, runners.hostId))
    .where(
      and(
        eq(runnerHosts.humanId, humanId),
        ...(options.workspaceId === undefined
          ? []
          : [eq(runners.workspaceId, options.workspaceId)]),
        isNull(dispatchTokens.revokedAt),
      ),
    );
  const issueIds = sortedLockIds([
    ...claims.map((claim) => claim.issueId),
    ...runnerIssueIds.map((row) => row.issueId),
    ...runnerTokenIssueIds.map((row) => row.issueId),
  ]);

  const reviewClaims = claims.filter((claim) => claim.purpose === WorkSessionPurpose.enum.review);
  const reviewSources =
    reviewClaims.length === 0
      ? []
      : await tx
          .select({
            sessionId: workSessions.id,
            dispatchId: runnerDispatches.id,
            dispatchAttemptId: runnerDispatches.dispatchAttemptId,
            issueId: runnerDispatches.issueId,
            runnerId: runnerDispatches.runnerId,
            agentId: runnerDispatches.agentId,
            state: runnerDispatches.state,
            sessionStatus: workSessions.status,
            sessionLive: sql<boolean>`${workSessions.status} = 'active' and ${workSessions.leaseExpiresAt} > statement_timestamp()`,
          })
          .from(runnerDispatches)
          .innerJoin(workSessions, eq(workSessions.id, runnerDispatches.workSessionId))
          .where(
            and(
              inArray(
                runnerDispatches.workSessionId,
                reviewClaims.map((claim) => claim.id),
              ),
              eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
            ),
          );
  const cancelReason = options.cancelReason ?? "member_removed";
  // End review Dispatches before mutating work sessions (canonical order); an
  // uncertain Dispatch still awaits explicit human resolution. Order by runner
  // id so any cancel-command runner locks are taken ascending.
  const orderedReviewSources = reviewSources.toSorted(
    (left, right) =>
      left.runnerId.localeCompare(right.runnerId) ||
      left.dispatchId.localeCompare(right.dispatchId),
  );
  const cancelRunnerIds = sortedLockIds([
    ...new Set(
      orderedReviewSources
        .filter((source) => source.state !== "ended")
        .map((source) => source.runnerId),
    ),
  ]);
  const reviewDispatchIds = sortedLockIds(orderedReviewSources.map((source) => source.dispatchId));
  const claimIds = sortedLockIds(claims.map((claim) => claim.id));
  let cancelSeqs: { next: (runnerId: string) => number } | undefined;

  // Lock the full sorted union before any settlement, token or session update.
  // `locksHeld` is set only by the member-removal cascade, which pre-locks the
  // same union once in canonical table order across all of its child actions.
  if (options.locksHeld !== true) {
    await lockRows(
      tx,
      tx.select({ id: issues.id }).from(issues).where(inArray(issues.id, issueIds)),
      issues,
      { strength: "update" },
    );
    if (cancelRunnerIds.length > 0 && options.onCancelReviewDispatch !== undefined) {
      await lockRows(
        tx,
        tx.select({ id: runners.id }).from(runners).where(inArray(runners.id, cancelRunnerIds)),
        runners,
        { strength: "update" },
      );
    }
    if (reviewDispatchIds.length > 0) {
      await lockRows(
        tx,
        tx
          .select({ id: runnerDispatches.id })
          .from(runnerDispatches)
          .where(inArray(runnerDispatches.id, reviewDispatchIds)),
        runnerDispatches,
        { strength: "update" },
      );
      const commands = await tx
        .select({ id: runnerCommands.id })
        .from(runnerCommands)
        .where(inArray(runnerCommands.dispatchId, reviewDispatchIds));
      const commandIds = sortedLockIds(commands.map((row) => row.id));
      if (commandIds.length > 0) {
        await lockRows(
          tx,
          tx
            .select({ id: runnerCommands.id })
            .from(runnerCommands)
            .where(inArray(runnerCommands.id, commandIds)),
          runnerCommands,
          { strength: "update" },
        );
      }
      const tokens = await tx
        .select({ id: dispatchTokens.id })
        .from(dispatchTokens)
        .where(inArray(dispatchTokens.dispatchId, reviewDispatchIds));
      const tokenIds = sortedLockIds(tokens.map((row) => row.id));
      if (tokenIds.length > 0) {
        await lockRows(
          tx,
          tx
            .select({ id: dispatchTokens.id })
            .from(dispatchTokens)
            .where(inArray(dispatchTokens.id, tokenIds)),
          dispatchTokens,
          { strength: "update" },
        );
      }
    }
    if (claimIds.length > 0) {
      await lockRows(
        tx,
        tx
          .select({ id: workSessions.id })
          .from(workSessions)
          .where(inArray(workSessions.id, claimIds)),
        workSessions,
        { strength: "update" },
      );
    }
  }
  if (cancelRunnerIds.length > 0 && options.onCancelReviewDispatch !== undefined) {
    const maxRows = await tx
      .select({
        runnerId: runnerCommands.runnerId,
        maxSeq: sql<number | null>`max(${runnerCommands.seq})`,
      })
      .from(runnerCommands)
      .where(inArray(runnerCommands.runnerId, cancelRunnerIds))
      .groupBy(runnerCommands.runnerId);
    const nextByRunner = new Map(maxRows.map((row) => [row.runnerId, (row.maxSeq ?? 0) + 1]));
    cancelSeqs = {
      next: (runnerId) => {
        const value = nextByRunner.get(runnerId) ?? 1;
        nextByRunner.set(runnerId, value + 1);
        return value;
      },
    };
  }

  for (const source of orderedReviewSources) {
    if (source.state === "uncertain") continue;
    const reason = reviewTerminationReasonForSession({
      status: source.sessionStatus,
      live: source.sessionLive,
    });
    await settleReviewAttempt(tx, {
      dispatchId: source.dispatchId,
      issueId: source.issueId,
      workSessionId: source.sessionId,
      agentId: source.agentId,
      reason,
      priorState: source.state,
      cancel:
        source.state === "ended" || options.onCancelReviewDispatch === undefined
          ? undefined
          : {
              runnerId: source.runnerId,
              dispatchAttemptId: source.dispatchAttemptId,
              reason: cancelReason,
              enqueueCancel: options.onCancelReviewDispatch,
              seqs: cancelSeqs,
              dispatchLocked: true,
            },
      notify: options.notifyActivity,
      onActivity: options.onActivity,
    });
    if (source.state !== "ended") {
      await endReviewDispatch(tx, source.dispatchId, { locksHeld: true });
    }
  }

  workSessionMachine.assertTransition("active", WorkSessionStatus.enum.expired);
  const expiredRows = await tx
    .update(workSessions)
    .set({
      status: WorkSessionStatus.enum.expired,
      endedAt: sql`statement_timestamp()`,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        eq(workSessions.status, WorkSessionStatus.enum.active),
        lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
        inArray(workSessions.id, claimIds),
      ),
    )
    .returning({ id: workSessions.id, issueId: workSessions.issueId });

  workSessionMachine.assertTransition("active", WorkSessionStatus.enum.released);
  const releasedRows = await tx
    .update(workSessions)
    .set({
      status: WorkSessionStatus.enum.released,
      endedAt: sql`statement_timestamp()`,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        eq(workSessions.status, WorkSessionStatus.enum.active),
        gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
        inArray(workSessions.id, claimIds),
      ),
    )
    .returning({ id: workSessions.id, issueId: workSessions.issueId });

  // Only revert issues whose work session was actually ended by this
  // transaction: if a lapsed lease was already expired and reclaimed by
  // another member before we acquired the issue lock, leave their claim intact.
  const endedIssueIds = [...new Set([...expiredRows, ...releasedRows].map((row) => row.issueId))];
  for (const issueId of endedIssueIds) await revertIssueToTodo(tx, issueId);
}

export async function releaseMemberWorkSessions(
  tx: DbTransaction,
  workspaceId: string,
  humanId: string,
  options: Omit<ReleaseOwnedSessionsOptions, "workspaceId"> = {},
): Promise<void> {
  await releaseOwnedAgentWorkSessions(tx, humanId, { ...options, workspaceId });
}

export interface ReleaseIssueSessionsOptions {
  notifyActivity?: NotifyActivity | undefined;
  onActivity?: EnqueueWebhookActivity | undefined;
  onCancelReviewDispatch?: ReleaseOwnedSessionsOptions["onCancelReviewDispatch"];
  cancelReason?: string | undefined;
}

export async function releaseIssueWorkSessions(
  tx: DbTransaction,
  issueId: string,
  liveOutcome: "released" | "completed" = WorkSessionStatus.enum.released,
  options: ReleaseIssueSessionsOptions = {},
): Promise<void> {
  const activeReviewSessions = await tx
    .select({
      sessionId: workSessions.id,
      dispatchId: runnerDispatches.id,
      dispatchAttemptId: runnerDispatches.dispatchAttemptId,
      runnerId: runnerDispatches.runnerId,
      agentId: workSessions.agentId,
      state: runnerDispatches.state,
      status: workSessions.status,
      live: sql<boolean>`${workSessions.leaseExpiresAt} > statement_timestamp()`,
    })
    .from(workSessions)
    .innerJoin(runnerDispatches, eq(runnerDispatches.workSessionId, workSessions.id))
    .where(
      and(
        eq(workSessions.issueId, issueId),
        eq(workSessions.status, WorkSessionStatus.enum.active),
        eq(workSessions.purpose, WorkSessionPurpose.enum.review),
      ),
    );

  // Settle each review Dispatch before ending its work session: the canonical
  // lock order is issue -> runner dispatch -> dispatch token -> work session.
  const orderedSessions = activeReviewSessions.toSorted(
    (left, right) =>
      left.runnerId.localeCompare(right.runnerId) || left.sessionId.localeCompare(right.sessionId),
  );
  const cancelRunnerIds = sortedLockIds([
    ...new Set(
      orderedSessions
        .filter((session) => session.state !== "ended")
        .map((session) => session.runnerId),
    ),
  ]);
  if (cancelRunnerIds.length > 0 && options.onCancelReviewDispatch !== undefined) {
    await lockRows(
      tx,
      tx.select({ id: runners.id }).from(runners).where(inArray(runners.id, cancelRunnerIds)),
      runners,
      { strength: "update" },
    );
  }
  for (const session of orderedSessions) {
    const reason = reviewTerminationReasonForSession({
      status: session.status,
      live: session.live,
    });
    await settleReviewAttempt(tx, {
      dispatchId: session.dispatchId,
      issueId,
      workSessionId: session.sessionId,
      agentId: session.agentId,
      reason,
      priorState: session.state,
      cancel:
        session.state === "ended" || options.onCancelReviewDispatch === undefined
          ? undefined
          : {
              runnerId: session.runnerId,
              dispatchAttemptId: session.dispatchAttemptId,
              reason: options.cancelReason ?? "review_exited",
              enqueueCancel: options.onCancelReviewDispatch,
            },
      notify: options.notifyActivity,
      onActivity: options.onActivity,
    });
    if (session.state !== "ended") await endReviewDispatch(tx, session.dispatchId);
  }

  workSessionMachine.assertTransition("active", WorkSessionStatus.enum.expired);
  await tx
    .update(workSessions)
    .set({
      status: WorkSessionStatus.enum.expired,
      endedAt: sql`statement_timestamp()`,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        eq(workSessions.issueId, issueId),
        eq(workSessions.status, WorkSessionStatus.enum.active),
        lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
      ),
    );

  // A review attempt can never be completed by an issue decision: it has no
  // report, so the completion-requires-report trigger forbids it. Always
  // release live review sessions; live implementation sessions follow the
  // caller's outcome.
  workSessionMachine.assertTransition("active", WorkSessionStatus.enum.released);
  await tx
    .update(workSessions)
    .set({
      status: WorkSessionStatus.enum.released,
      endedAt: sql`statement_timestamp()`,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        eq(workSessions.issueId, issueId),
        eq(workSessions.status, WorkSessionStatus.enum.active),
        gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
        eq(workSessions.purpose, WorkSessionPurpose.enum.review),
      ),
    );

  workSessionMachine.assertTransition("active", liveOutcome);
  if (liveOutcome === WorkSessionStatus.enum.released) {
    await tx
      .update(workSessions)
      .set({
        status: WorkSessionStatus.enum.released,
        endedAt: sql`statement_timestamp()`,
        updatedAt: sql`statement_timestamp()`,
      })
      .where(
        and(
          eq(workSessions.issueId, issueId),
          eq(workSessions.status, WorkSessionStatus.enum.active),
          gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
        ),
      );
  } else {
    await tx
      .update(workSessions)
      .set({
        status: liveOutcome,
        endedAt: sql`statement_timestamp()`,
        updatedAt: sql`statement_timestamp()`,
      })
      .where(
        and(
          eq(workSessions.issueId, issueId),
          eq(workSessions.status, WorkSessionStatus.enum.active),
          gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
          eq(workSessions.purpose, WorkSessionPurpose.enum.implementation),
        ),
      );
  }
}

/** Revoke attempt credentials and end a terminal review Dispatch. */
async function endReviewDispatch(
  tx: DbTransaction,
  dispatchId: string,
  options: { locksHeld?: boolean | undefined } = {},
): Promise<void> {
  if (options.locksHeld !== true) {
    await lockRows(
      tx,
      tx
        .select({ id: runnerDispatches.id })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.id, dispatchId))
        .limit(1),
      runnerDispatches,
      { strength: "update" },
    );
    await lockRows(
      tx,
      tx
        .select({ id: dispatchTokens.id })
        .from(dispatchTokens)
        .where(eq(dispatchTokens.dispatchId, dispatchId)),
      dispatchTokens,
      { strength: "update" },
    );
  }
  await tx
    .update(runnerDispatches)
    .set({
      state: "ended",
      endedAt: sql`statement_timestamp()`,
      needsHumanResolution: false,
    })
    .where(and(eq(runnerDispatches.id, dispatchId), ne(runnerDispatches.state, "ended")));
  await tx
    .update(dispatchTokens)
    .set({ revokedAt: sql`statement_timestamp()` })
    .where(and(eq(dispatchTokens.dispatchId, dispatchId), isNull(dispatchTokens.revokedAt)));
}

async function lockIssue(tx: DbTransaction, issueId: string) {
  const [issueProject] = await tx
    .select({ projectId: issues.projectId })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(and(eq(issues.id, issueId), isNull(issues.deletedAt), isNull(projects.deletedAt)))
    .limit(1);
  if (issueProject === undefined) throw new SessionsError("issue_not_found");

  const [project] = await lockRows(
    tx,
    tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, issueProject.projectId), isNull(projects.deletedAt)))
      .limit(1),
    projects,
    { strength: "no key update" },
  );
  if (project === undefined) throw new SessionsError("issue_not_found");

  const [row] = await lockRows(
    tx,
    tx
      .select({
        id: issues.id,
        projectId: issues.projectId,
        status: issues.status,
        needsInput: issues.needsInput,
        assigneeHumanId: issues.assigneeHumanId,
      })
      .from(issues)
      .innerJoin(projects, eq(issues.projectId, projects.id))
      .where(and(eq(issues.id, issueId), isNull(issues.deletedAt), isNull(projects.deletedAt)))
      .limit(1),
    issues,
    { strength: "update" },
  );
  if (row === undefined) throw new SessionsError("issue_not_found");
  return row;
}

export async function revertIssueToTodo(tx: DbTransaction, issueId: string): Promise<void> {
  await tx
    .update(issues)
    .set({ status: "todo", updatedAt: sql`statement_timestamp()` })
    .where(and(eq(issues.id, issueId), eq(issues.status, "in_progress")));
}

export type ReviewCancelCommand = {
  runnerId: string;
  dispatchAttemptId: string;
  reason: string;
  /** Required when the Dispatch is active or uncertain; queued retirement is local. */
  enqueueCancel?:
    | ((
        tx: DbTransaction,
        input: {
          runnerId: string;
          dispatchId: string;
          dispatchAttemptId: string;
          issueId: string;
          reason: string;
        },
        options?: ReviewCancelOptions,
      ) => Promise<void>)
    | undefined;
  /** Preallocated command sequences and dispatch row locks held by the caller. */
  seqs?: ReviewCancelOptions["seqs"];
  dispatchLocked?: boolean | undefined;
};

export type ReviewSessionFacts = { status: string; live: boolean } | null;

/** One terminal reason rule shared by lazy expiry, cancellation and human resolution. */
export function reviewTerminationReasonForSession(
  session: ReviewSessionFacts,
  options: { queuedCommandExpired?: boolean | undefined } = {},
): ReviewTerminationReason {
  if (options.queuedCommandExpired === true) return "expired";
  if (session === null) return "cancelled";
  if (session.status === WorkSessionStatus.enum.expired) return "expired";
  if (session.status === WorkSessionStatus.enum.active && !session.live) return "expired";
  return "cancelled";
}

/**
 * The single Review-attempt settlement decision (#409/#410): one termination
 * row, one activity/webhook, one deduplicated notification intent, and the
 * cancellation-command policy (retire queued work, cancel active/uncertain).
 * Every path that ends a Review attempt without a report routes here.
 */
export async function settleReviewAttempt(
  tx: DbTransaction,
  input: {
    dispatchId: string;
    issueId: string;
    workSessionId: string | null;
    projectId?: string | undefined;
    agentId: string;
    reason: ReviewTerminationReason;
    priorState?: "pending" | "active" | "uncertain" | "ended" | undefined;
    cancel?: ReviewCancelCommand | undefined;
    notify?: NotifyActivity | undefined;
    onActivity?: EnqueueWebhookActivity | undefined;
  },
): Promise<boolean> {
  const notify = input.notify ?? noopNotifyActivity;
  const onActivity = input.onActivity ?? noopEnqueueActivity;
  // A report owns its outcome; never duplicate it as a termination.
  if (input.workSessionId !== null) {
    const [existingReport] = await tx
      .select({ id: reviewReports.id })
      .from(reviewReports)
      .where(eq(reviewReports.workSessionId, input.workSessionId))
      .limit(1);
    if (existingReport !== undefined) return false;
  }
  const [existingTermination] = await tx
    .select({ id: reviewAttemptTerminations.id })
    .from(reviewAttemptTerminations)
    .where(eq(reviewAttemptTerminations.dispatchId, input.dispatchId))
    .limit(1);
  if (existingTermination !== undefined) return false;

  const [issueRow] = await tx
    .select({
      projectId: issues.projectId,
      assigneeHumanId: issues.assigneeHumanId,
      purgedAt: issues.purgedAt,
    })
    .from(issues)
    .where(eq(issues.id, input.issueId))
    .limit(1);
  // Purged issues never recreate termination history, activity or notifications.
  if (issueRow === undefined || issueRow.purgedAt !== null) return false;

  if (input.cancel !== undefined && input.priorState !== undefined) {
    if (input.priorState === "pending") {
      // The queued Dispatch command was never handed to a Runner: retire it
      // instead of inventing a cancel for an attempt that does not exist yet.
      await tx
        .update(runnerCommands)
        .set({ ackedAt: sql`statement_timestamp()` })
        .where(
          and(
            eq(runnerCommands.dispatchId, input.dispatchId),
            eq(runnerCommands.kind, "dispatch"),
            isNull(runnerCommands.ackedAt),
          ),
        );
    } else if (input.priorState === "active" || input.priorState === "uncertain") {
      if (input.cancel.enqueueCancel === undefined) {
        throw new Error(
          `review settlement for ${input.priorState} dispatch ${input.dispatchId} has no cancel command seam`,
        );
      }
      await input.cancel.enqueueCancel(
        tx,
        {
          runnerId: input.cancel.runnerId,
          dispatchId: input.dispatchId,
          dispatchAttemptId: input.cancel.dispatchAttemptId,
          issueId: input.issueId,
          reason: input.cancel.reason,
        },
        {
          ...(input.cancel.seqs === undefined ? {} : { seqs: input.cancel.seqs }),
          ...(input.cancel.dispatchLocked === undefined
            ? {}
            : { dispatchLocked: input.cancel.dispatchLocked }),
        },
      );
    }
  }

  const recorded = await recordReviewTermination(tx, {
    dispatchId: input.dispatchId,
    issueId: input.issueId,
    workSessionId: input.workSessionId,
    reason: input.reason,
  });
  if (!recorded) return false;
  const projectId = input.projectId ?? issueRow.projectId;
  const activityId = randomUUID();
  const activitySummary =
    input.reason === "expired"
      ? "Review attempt expired without a report: the claim lease lapsed"
      : input.reason === "cancelled"
        ? "Review attempt cancelled without a report"
        : "Review attempt failed without a report";
  const activityType =
    input.reason === "expired"
      ? ProjectActivityType.enum.issue_review_expired
      : input.reason === "cancelled"
        ? ProjectActivityType.enum.issue_review_cancelled
        : ProjectActivityType.enum.issue_review_failed;
  await tx.insert(projectActivity).values({
    id: activityId,
    projectId,
    issueId: input.issueId,
    type: activityType,
    actorAgentId: input.agentId,
    summary: activitySummary,
    createdAt: sql`statement_timestamp()`,
  });
  await onActivity(tx, activityId);
  // Cancellation is an explicit human/access decision and sends no result
  // notification; failed and expired attempts notify the eligible recipients.
  const notifyResult = input.reason !== "cancelled";
  if (!notifyResult) return true;

  const [dispatch] = await tx
    .select({ requestedByHumanId: runnerDispatches.requestedByHumanId })
    .from(runnerDispatches)
    .where(eq(runnerDispatches.id, input.dispatchId))
    .limit(1);
  const recipients = [
    ...new Set(
      [dispatch?.requestedByHumanId, issueRow.assigneeHumanId].filter(
        (humanId): humanId is string => typeof humanId === "string",
      ),
    ),
  ];
  if (recipients.length === 0) return true;
  const resultSummary =
    input.reason === "expired"
      ? "Review attempt expired without a report — no reviewer assessment was produced."
      : input.reason === "cancelled"
        ? "Review attempt cancelled without a report — no reviewer assessment was produced."
        : "Review attempt failed without a report — no reviewer assessment was produced.";
  await notify(tx, {
    activityId,
    projectId,
    issueId: input.issueId,
    kind: "review_result",
    summary: resultSummary,
    actorAgentId: input.agentId,
    recipientHumanIds: recipients,
  });
  return true;
}

async function expireStale(
  tx: DbTransaction,
  issueId: string,
  notify: NotifyActivity,
  onActivity: EnqueueWebhookActivity,
  knownProjectId?: string,
  onExpired?: (sessionIds: readonly string[]) => void,
): Promise<void> {
  const projectId =
    knownProjectId ??
    (
      await tx
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .limit(1)
    )[0]?.projectId;
  const lapsedReview = await tx
    .select({
      sessionId: workSessions.id,
      dispatchId: runnerDispatches.id,
      dispatchState: runnerDispatches.state,
    })
    .from(workSessions)
    .innerJoin(runnerDispatches, eq(runnerDispatches.workSessionId, workSessions.id))
    .where(
      and(
        eq(workSessions.issueId, issueId),
        eq(workSessions.status, WorkSessionStatus.enum.active),
        eq(workSessions.purpose, WorkSessionPurpose.enum.review),
        lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
      ),
    );
  for (const row of lapsedReview) {
    // An uncertain Dispatch already awaits human resolution; automatic lease
    // expiry must not settle it as ended.
    if (row.dispatchState === "uncertain") continue;
    await endReviewDispatch(tx, row.dispatchId);
  }

  const expired = await tx
    .update(workSessions)
    .set({
      status: WorkSessionStatus.enum.expired,
      endedAt: sql`statement_timestamp()`,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        eq(workSessions.issueId, issueId),
        eq(workSessions.status, WorkSessionStatus.enum.active),
        lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
      ),
    )
    .returning({
      id: workSessions.id,
      agentId: workSessions.agentId,
      purpose: workSessions.purpose,
    });

  if (expired.length > 0) await revertIssueToTodo(tx, issueId);
  if (expired.length > 0) onExpired?.(expired.map((row) => row.id));
  const reviewExpired = expired.filter((row) => row.purpose === WorkSessionPurpose.enum.review);
  const implementationExpired = expired.filter(
    (row) => row.purpose !== WorkSessionPurpose.enum.review,
  );
  for (const row of reviewExpired) {
    const source = lapsedReview.find((item) => item.sessionId === row.id);
    if (source === undefined || source.dispatchState === "uncertain") continue;
    await settleReviewAttempt(tx, {
      dispatchId: source.dispatchId,
      issueId,
      workSessionId: row.id,
      ...(projectId === undefined ? {} : { projectId }),
      agentId: row.agentId,
      reason: "expired",
      priorState: source.dispatchState,
      notify,
      onActivity,
    });
  }
  if (implementationExpired.length > 0 && projectId !== undefined) {
    const activityId = randomUUID();
    const summary = "Work session expired: the five-minute claim lease lapsed";
    await tx.insert(projectActivity).values({
      id: activityId,
      projectId,
      issueId,
      type: ProjectActivityType.enum.issue_session_expired,
      actorAgentId: implementationExpired[0]!.agentId,
      summary,
      createdAt: sql`statement_timestamp()`,
    });
    await onActivity(tx, activityId);
    await notify(tx, {
      activityId,
      projectId,
      issueId,
      kind: "session_expired",
      summary,
      actorAgentId: implementationExpired[0]!.agentId,
    });
  }
}

const fiveMinutes = sql`statement_timestamp() + interval '5 minutes'`;

const liveLease = gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`);

async function findActive(tx: DbTransaction, issueId: string) {
  const [row] = await tx
    .select(sessionColumns)
    .from(workSessions)
    .where(
      and(
        eq(workSessions.issueId, issueId),
        eq(workSessions.status, WorkSessionStatus.enum.active),
        liveLease,
      ),
    )
    .limit(1);
  return row;
}

async function requireRun(tx: DbTransaction, identity: AgentIdentity, runId: string) {
  const [run] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.agentId, identity.agentId),
        eq(runs.workspaceId, identity.workspaceId),
      ),
    )
    .limit(1);
  if (run === undefined) throw new SessionsError("run_not_found");
  return run;
}

async function findLatestForRun(
  tx: DbTransaction,
  issueId: string,
  identity: AgentIdentity,
  runId: string,
) {
  const [row] = await tx
    .select(sessionColumns)
    .from(workSessions)
    .where(
      and(
        eq(workSessions.issueId, issueId),
        eq(workSessions.agentId, identity.agentId),
        eq(workSessions.workspaceId, identity.workspaceId),
        eq(workSessions.runId, runId),
      ),
    )
    .orderBy(desc(workSessions.createdAt), desc(workSessions.id))
    .limit(1);
  return row;
}

function isSameRun(
  session: SessionView | undefined,
  identity: AgentIdentity,
  runId: string,
): boolean {
  return (
    session !== undefined &&
    session.agentId === identity.agentId &&
    session.workspaceId === identity.workspaceId &&
    session.runId === runId
  );
}

async function insertFreshSession(
  tx: DbTransaction,
  issueId: string,
  values: PgInsertValue<typeof workSessions>,
  notify: NotifyActivity,
  onActivity: EnqueueWebhookActivity,
): Promise<SessionView | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const [created] = await tx
      .insert(workSessions)
      .values(values)
      .onConflictDoNothing()
      .returning(sessionColumns);
    if (created !== undefined) return created;
    await expireStale(tx, issueId, notify, onActivity);
  }
  return undefined;
}

function requireAccessArgs(
  tx: DbTransaction,
  projectAccessCeiling: SessionsProjectAccessCeiling,
  projectAccessAtLeast: SessionsProjectAccessAtLeast,
) {
  return async (
    actor: WorkActor,
    projectId: string,
    required: ProjectAccessLevel,
    missing: "issue_not_found" | "project_not_found",
  ) => {
    const [project] = await tx
      .select({ id: projects.id, workspaceId: projects.workspaceId })
      .from(projects)
      .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
      .limit(1);
    if (
      project === undefined ||
      (actor.kind === "agent" && project.workspaceId !== actor.identity.workspaceId)
    ) {
      throw new SessionsError(missing);
    }

    const humanId = actor.kind === "human" ? actor.account.humanId : actor.identity.humanId;

    if (!(await humanStillHasWorkspaceAccess(tx, project.workspaceId, humanId))) {
      throw new SessionsError(missing);
    }
    const ceiling = await projectAccessCeiling(tx, project.workspaceId, humanId, [projectId]);
    const humanLevel = ceiling.get(projectId) ?? null;
    let effective = humanLevel;
    if (actor.kind === "agent") {
      const keyLevel = actor.identity.projects.find(
        (grant) => grant.projectId === projectId,
      )?.level;
      if (keyLevel === undefined) throw new SessionsError(missing);
      effective =
        humanLevel === null
          ? null
          : projectAccessAtLeast(humanLevel, keyLevel)
            ? keyLevel
            : humanLevel;
    }
    if (effective === null || !projectAccessAtLeast(effective, required)) {
      throw new SessionsError("insufficient_access");
    }
    return project;
  };
}

async function requireHumanStopAccess(
  tx: DbTransaction,
  deps: Pick<SessionsDeps, "projectAccessCeiling" | "projectAccessAtLeast">,
  humanId: string,
  issueId: string,
) {
  const [issueRef] = await tx
    .select({ projectId: issues.projectId })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(and(eq(issues.id, issueId), isNull(issues.deletedAt), isNull(projects.deletedAt)))
    .limit(1);
  if (issueRef === undefined) throw new SessionsError("issue_not_found");
  const [projectRef] = await tx
    .select({ workspaceId: projects.workspaceId })
    .from(projects)
    .where(and(eq(projects.id, issueRef.projectId), isNull(projects.deletedAt)))
    .limit(1);
  if (projectRef === undefined) throw new SessionsError("issue_not_found");

  const [caller] = await lockRows(
    tx,
    tx
      .select({ id: humans.id })
      .from(humans)
      .where(and(eq(humans.id, humanId), isNull(humans.deactivatedAt))),
    humans,
    { strength: "key share" },
  );
  if (caller === undefined) throw new SessionsError("issue_not_found");

  const [workspace] = await tx
    .select({ personalOwnerHumanId: workspaces.personalOwnerHumanId })
    .from(workspaces)
    .where(eq(workspaces.id, projectRef.workspaceId))
    .limit(1);
  if (workspace === undefined) throw new SessionsError("issue_not_found");
  if (workspace.personalOwnerHumanId !== humanId) {
    const [membership] = await lockRows(
      tx,
      tx
        .select({ id: workspaceMemberships.id })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, projectRef.workspaceId),
            eq(workspaceMemberships.humanId, humanId),
            isNull(workspaceMemberships.suspendedAt),
          ),
        ),
      workspaceMemberships,
      { strength: "key share" },
    );
    if (membership === undefined) throw new SessionsError("issue_not_found");
  }

  const issue = await lockIssue(tx, issueId);
  const ceiling = await deps.projectAccessCeiling(tx, projectRef.workspaceId, humanId, [
    issue.projectId,
  ]);
  const level = ceiling.get(issue.projectId) ?? null;
  if (level === null || !deps.projectAccessAtLeast(level, ProjectAccessLevel.enum.contribute)) {
    throw new SessionsError("insufficient_access");
  }
  return issue;
}

function isReviewerActor(actor: WorkActor): boolean {
  return (
    actor.kind === "agent" && dispatchCredentialSplit(actor.identity).kind === "review-reviewer"
  );
}

/**
 * Defense in depth for #408: a reviewer credential may only inspect its own
 * work session on its scoped issue; bulk session lists, previous reports,
 * attempts, review status and other sessions' activities are refused here even
 * if a caller bypasses the REST/MCP allowlist.
 */
function requireReviewerOwnSession(
  actor: WorkActor,
  issueId: string,
  sessionId?: string,
): string | undefined {
  if (!isReviewerActor(actor)) return undefined;
  const scope = actor.kind === "agent" ? actor.identity.dispatchScope : undefined;
  if (scope === undefined || scope.issueId !== issueId) {
    throw new SessionsError("review_scope_forbidden");
  }
  if (sessionId !== undefined && sessionId !== scope.workSessionId) {
    throw new SessionsError("review_scope_forbidden");
  }
  return scope.workSessionId;
}

function forbidReviewerRead(actor: WorkActor): void {
  if (isReviewerActor(actor)) throw new SessionsError("review_scope_forbidden");
}

async function requireIssueReadAccess(
  tx: DbTransaction,
  deps: Pick<SessionsDeps, "projectAccessCeiling" | "projectAccessAtLeast">,
  actor: WorkActor,
  issueId: string,
): Promise<void> {
  const requireAccess = requireAccessArgs(tx, deps.projectAccessCeiling, deps.projectAccessAtLeast);
  const [issue] = await tx
    .select({ projectId: issues.projectId })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(and(eq(issues.id, issueId), isNull(issues.deletedAt), isNull(projects.deletedAt)))
    .limit(1);
  if (issue === undefined) throw new SessionsError("issue_not_found");
  try {
    await requireAccess(actor, issue.projectId, ProjectAccessLevel.enum.read, "issue_not_found");
  } catch (error) {
    if (error instanceof SessionsError && error.kind === "insufficient_access") {
      throw new SessionsError("issue_not_found");
    }
    throw error;
  }
}

async function requireActivityReadAccess(
  tx: DbTransaction,
  deps: Pick<SessionsDeps, "projectAccessCeiling" | "projectAccessAtLeast">,
  actor: WorkActor,
  issueId: string,
): Promise<void> {
  const [issue] = await tx
    .select({ projectId: issues.projectId })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(and(eq(issues.id, issueId), isNull(issues.deletedAt), isNull(projects.deletedAt)))
    .limit(1);
  if (issue === undefined) throw new SessionsError("issue_not_found");
  const [project] = await tx
    .select({ workspaceId: projects.workspaceId })
    .from(projects)
    .where(and(eq(projects.id, issue.projectId), isNull(projects.deletedAt)))
    .limit(1);
  if (project === undefined) throw new SessionsError("issue_not_found");
  if (actor.kind === "agent" && actor.identity.workspaceId !== project.workspaceId) {
    throw new SessionsError("issue_not_found");
  }
  const humanId = actor.kind === "human" ? actor.account.humanId : actor.identity.humanId;

  const [caller] = await tx
    .select({ id: humans.id })
    .from(humans)
    .where(and(eq(humans.id, humanId), isNull(humans.deactivatedAt)))
    .limit(1);
  if (caller === undefined) throw new SessionsError("issue_not_found");
  if (!(await humanStillHasWorkspaceAccess(tx, project.workspaceId, humanId))) {
    throw new SessionsError("issue_not_found");
  }
  const ceiling = await deps.projectAccessCeiling(tx, project.workspaceId, humanId, [
    issue.projectId,
  ]);
  const humanLevel = ceiling.get(issue.projectId) ?? null;
  let level: ProjectAccessLevel | null = humanLevel;
  if (actor.kind === "agent") {
    const keyLevel = actor.identity.projects.find(
      (grant) => grant.projectId === issue.projectId,
    )?.level;
    if (keyLevel === undefined) throw new SessionsError("issue_not_found");
    level =
      humanLevel === null
        ? null
        : deps.projectAccessAtLeast(humanLevel, keyLevel)
          ? keyLevel
          : humanLevel;
  }
  if (level === null || !deps.projectAccessAtLeast(level, ProjectAccessLevel.enum.read)) {
    throw new SessionsError("issue_not_found");
  }
}

/**
 * Predicate matching a Dispatch that has no live session or whose queued
 * dispatch command expired in database time. Uncertain dispatches are never
 * matched here; they stay protected until explicit human resolution.
 */
export function dispatchDueCondition(): SQL {
  const condition = or(
    and(
      eq(runnerDispatches.state, "active"),
      sql`not exists (select 1 from ${workSessions} ws where ws.id = ${runnerDispatches.workSessionId} and ws.status = 'active' and ws.lease_expires_at > statement_timestamp())`,
    ),
    and(
      eq(runnerDispatches.state, "pending"),
      sql`exists (select 1 from ${runnerCommands} rc where rc.dispatch_id = ${runnerDispatches.id} and rc.kind = 'dispatch' and rc.expires_at <= statement_timestamp())`,
    ),
  );
  if (condition === undefined) throw new Error("dispatch due condition is empty");
  return condition;
}

export interface SettleDispatchesOptions {
  notifyActivity?: NotifyActivity | undefined;
  onActivity?: EnqueueWebhookActivity | undefined;
}

/**
 * Single canonical settlement path for dispatches whose work session is no
 * longer live or whose queued dispatch command expired in database time.
 * Shared by work-sessions and runners so future recovery policies (#446) have
 * one authoritative transition point. Never settles uncertain dispatches.
 */
export async function settleDispatchesWithoutLiveSession(
  tx: DbTransaction,
  where: SQL | undefined,
  options: SettleDispatchesOptions = {},
): Promise<void> {
  const dueCondition = dispatchDueCondition();
  const notify = options.notifyActivity ?? noopNotifyActivity;
  const onActivity = options.onActivity ?? noopEnqueueActivity;
  const candidates = await tx
    .select({
      id: runnerDispatches.id,
      issueId: runnerDispatches.issueId,
      runnerId: runnerDispatches.runnerId,
      dispatchAttemptId: runnerDispatches.dispatchAttemptId,
      purpose: runnerDispatches.purpose,
      state: runnerDispatches.state,
      workSessionId: runnerDispatches.workSessionId,
      agentId: runnerDispatches.agentId,
      sessionStatus: workSessions.status,
      sessionLive: sql<
        boolean | null
      >`${workSessions.id} is not null and ${workSessions.status} = 'active' and ${workSessions.leaseExpiresAt} > statement_timestamp()`,
    })
    .from(runnerDispatches)
    .leftJoin(workSessions, eq(workSessions.id, runnerDispatches.workSessionId))
    .where(and(where, dueCondition))
    .orderBy(asc(runnerDispatches.id));
  if (candidates.length === 0) return;

  // Lock the full sorted union in canonical order: issues -> runner_dispatches
  // -> runner_commands -> dispatch_tokens. Every caller either already holds
  // the issue lock or reaches this helper before any later-ranked table.
  const candidateIssueIds = sortedLockIds(candidates.map((row) => row.issueId));
  await lockRows(
    tx,
    tx.select({ id: issues.id }).from(issues).where(inArray(issues.id, candidateIssueIds)),
    issues,
    { strength: "no key update" },
  );
  await lockRows(
    tx,
    tx
      .select({ id: runnerDispatches.id })
      .from(runnerDispatches)
      .where(inArray(runnerDispatches.id, sortedLockIds(candidates.map((row) => row.id)))),
    runnerDispatches,
    { strength: "update" },
  );

  // Re-read under lock so a concurrent acceptance, cancellation or resolution
  // that changed the row state is respected.
  const due = await tx
    .select({
      id: runnerDispatches.id,
      issueId: runnerDispatches.issueId,
      runnerId: runnerDispatches.runnerId,
      dispatchAttemptId: runnerDispatches.dispatchAttemptId,
      purpose: runnerDispatches.purpose,
      state: runnerDispatches.state,
      workSessionId: runnerDispatches.workSessionId,
      agentId: runnerDispatches.agentId,
      sessionStatus: workSessions.status,
      sessionLive: sql<
        boolean | null
      >`${workSessions.id} is not null and ${workSessions.status} = 'active' and ${workSessions.leaseExpiresAt} > statement_timestamp()`,
    })
    .from(runnerDispatches)
    .leftJoin(workSessions, eq(workSessions.id, runnerDispatches.workSessionId))
    .where(
      and(
        inArray(
          runnerDispatches.id,
          candidates.map((row) => row.id),
        ),
        dueCondition,
      ),
    )
    .orderBy(asc(runnerDispatches.id));
  if (due.length === 0) return;
  const dueIds = due.map((row) => row.id);
  const commandIds = sortedLockIds(
    (
      await tx
        .select({ id: runnerCommands.id })
        .from(runnerCommands)
        .where(
          and(
            inArray(runnerCommands.dispatchId, dueIds),
            eq(runnerCommands.kind, "dispatch"),
            isNull(runnerCommands.ackedAt),
          ),
        )
    ).map((row) => row.id),
  );
  if (commandIds.length > 0) {
    await lockRows(
      tx,
      tx
        .select({ id: runnerCommands.id })
        .from(runnerCommands)
        .where(inArray(runnerCommands.id, commandIds)),
      runnerCommands,
      { strength: "update" },
    );
  }
  const tokenIds = sortedLockIds(
    (
      await tx
        .select({ id: dispatchTokens.id })
        .from(dispatchTokens)
        .where(and(inArray(dispatchTokens.dispatchId, dueIds), isNull(dispatchTokens.revokedAt)))
    ).map((row) => row.id),
  );
  if (tokenIds.length > 0) {
    await lockRows(
      tx,
      tx
        .select({ id: dispatchTokens.id })
        .from(dispatchTokens)
        .where(inArray(dispatchTokens.id, tokenIds)),
      dispatchTokens,
      { strength: "update" },
    );
  }

  for (const row of due) {
    if (row.purpose !== WorkSessionPurpose.enum.review) continue;
    const reason = reviewTerminationReasonForSession(
      row.sessionStatus === null
        ? null
        : { status: row.sessionStatus, live: row.sessionLive === true },
      { queuedCommandExpired: row.state === "pending" },
    );
    await settleReviewAttempt(tx, {
      dispatchId: row.id,
      issueId: row.issueId,
      workSessionId: row.workSessionId,
      agentId: row.agentId,
      reason,
      priorState: row.state,
      cancel:
        row.state === "pending"
          ? {
              runnerId: row.runnerId,
              dispatchAttemptId: row.dispatchAttemptId,
              reason: "dispatch_expired",
            }
          : undefined,
      notify,
      onActivity,
    });
  }

  const expiredOrdinaryPendingIds = due
    .filter((row) => row.purpose !== WorkSessionPurpose.enum.review && row.state === "pending")
    .map((row) => row.id);
  if (expiredOrdinaryPendingIds.length > 0) {
    await tx
      .update(runnerCommands)
      .set({ ackedAt: sql`statement_timestamp()` })
      .where(
        and(
          inArray(runnerCommands.dispatchId, expiredOrdinaryPendingIds),
          eq(runnerCommands.kind, "dispatch"),
          isNull(runnerCommands.ackedAt),
        ),
      );
  }

  await tx
    .update(runnerDispatches)
    .set({ state: "ended", endedAt: sql`statement_timestamp()` })
    .where(
      and(
        inArray(runnerDispatches.id, dueIds),
        inArray(runnerDispatches.state, ["pending", "active"]),
      ),
    );
  await tx
    .update(dispatchTokens)
    .set({ revokedAt: sql`statement_timestamp()` })
    .where(and(inArray(dispatchTokens.dispatchId, dueIds), isNull(dispatchTokens.revokedAt)));
}

async function settleDueDispatchesForIssue(
  tx: DbTransaction,
  issueId: string,
  notify: NotifyActivity,
  onActivity: EnqueueWebhookActivity,
): Promise<void> {
  await settleDispatchesWithoutLiveSession(tx, eq(runnerDispatches.issueId, issueId), {
    notifyActivity: notify,
    onActivity,
  });
}

/**
 * Enforce single-reservation semantics for an issue while its row lock is held.
 * Direct claims and reacquisition pass no dispatchId and are refused whenever
 * any pending, active or uncertain dispatch exists. Acceptance passes its own
 * dispatchId and succeeds only when it is the sole open dispatch and pending.
 */
async function assertIssueNotReserved(
  tx: DbTransaction,
  issueId: string,
  dispatchId?: string,
): Promise<void> {
  const open = await tx
    .select({ id: runnerDispatches.id, state: runnerDispatches.state })
    .from(runnerDispatches)
    .where(
      and(
        eq(runnerDispatches.issueId, issueId),
        inArray(runnerDispatches.state, ["pending", "active", "uncertain"]),
      ),
    );
  if (dispatchId === undefined) {
    if (open.length > 0) throw new SessionsError("issue_claimed");
    return;
  }
  if (open.length !== 1 || open[0]?.id !== dispatchId || open[0]?.state !== "pending") {
    throw new SessionsError("issue_claimed");
  }
}

export interface ClaimInTransactionDeps {
  projectAccessCeiling: SessionsProjectAccessCeiling;
  projectAccessAtLeast: SessionsProjectAccessAtLeast;
  hasDueQuestion?: ((tx: DbTransaction, issueId: string) => Promise<boolean>) | undefined;
  evaluateQuestionDeadline: (tx: DbTransaction, issueId: string) => Promise<void>;
  notifyActivity: NotifyActivity;
  onActivity: EnqueueWebhookActivity;
}

export interface ClaimWorkSessionInput {
  issueId: string;
  runId: string;
  purpose: WorkSessionPurpose;
  dispatchId?: string;
  skipQuestionDeadline?: boolean;
}

const RETRY_DEADLINE = Symbol("retry_deadline");
type ClaimAttemptResult = WorkSession | typeof RETRY_DEADLINE;

/** The exact Orrery claim rules, callable inside a caller-owned transaction. */
export async function claimInTransaction(
  tx: DbTransaction,
  identity: AgentIdentity,
  input: ClaimWorkSessionInput,
  deps: ClaimInTransactionDeps,
): Promise<WorkSession> {
  const result = await claimAttemptInTransaction(tx, identity, input, deps);
  if (result !== RETRY_DEADLINE) return result;
  // A caller-owned transaction cannot commit mid-way to retry; preserve the
  // existing contract by re-running the eligibility check directly after the
  // deadline resolved. Callers that hold runner_dispatches (acceptDispatch)
  // pre-check deadlines and pass skipQuestionDeadline: true.
  const retry = await claimAttemptInTransaction(
    tx,
    identity,
    { ...input, skipQuestionDeadline: true },
    deps,
  );
  if (retry !== RETRY_DEADLINE) return retry;
  throw new SessionsError("issue_claimed");
}

async function claimAttemptInTransaction(
  tx: DbTransaction,
  identity: AgentIdentity,
  input: ClaimWorkSessionInput,
  deps: ClaimInTransactionDeps,
): Promise<ClaimAttemptResult> {
  await lockAgentWorkspaceAccess(tx, identity);
  const requireAccess = requireAccessArgs(tx, deps.projectAccessCeiling, deps.projectAccessAtLeast);
  const issue = await lockIssue(tx, input.issueId);
  if (input.skipQuestionDeadline !== true) {
    // If a question crossed its deadline between deadlineCommitted and lockIssue,
    // settle it and commit immediately before touching runner_dispatches so
    // work_sessions (54) is never held while locking runner_dispatches (48).
    if (deps.hasDueQuestion !== undefined) {
      if (await deps.hasDueQuestion(tx, issue.id)) {
        await deps.evaluateQuestionDeadline(tx, issue.id);
        return RETRY_DEADLINE;
      }
    } else {
      await deps.evaluateQuestionDeadline(tx, issue.id);
    }
  }
  await settleDueDispatchesForIssue(tx, issue.id, deps.notifyActivity, deps.onActivity);
  await expireStale(tx, issue.id, deps.notifyActivity, deps.onActivity);

  const [fresh] = await tx
    .select({ status: issues.status, needsInput: issues.needsInput })
    .from(issues)
    .where(eq(issues.id, issue.id))
    .limit(1);
  await requireAccess(
    { kind: "agent", identity },
    issue.projectId,
    ProjectAccessLevel.enum.contribute,
    "issue_not_found",
  );

  await requireRun(tx, identity, input.runId);
  assertClaimAssignee(issue.assigneeHumanId, identity.humanId);

  const existing = await findActive(tx, issue.id);
  if (existing !== undefined) {
    if (isSameRun(existing, identity, input.runId)) {
      return toSession(existing);
    }
    throw new SessionsError("issue_claimed");
  }

  await assertIssueNotReserved(tx, issue.id, input.dispatchId);

  if (fresh?.needsInput ?? false) throw new SessionsError("issue_needs_input");
  // #408: a review attempt holds the issue's single claim but never moves it.
  // A live review requires Review; only implementation claims enter In Progress.
  if (input.purpose === WorkSessionPurpose.enum.review) {
    if (fresh?.status !== "review") throw new SessionsError("issue_blocked");
  } else if (input.purpose === WorkSessionPurpose.enum.implementation) {
    if (fresh?.status !== "todo") throw new SessionsError("issue_blocked");
  } else {
    throw new SessionsError("review_unavailable");
  }

  const created = await insertFreshSession(
    tx,
    issue.id,
    {
      id: randomUUID(),
      agentId: identity.agentId,
      runId: input.runId,
      workspaceId: identity.workspaceId,
      issueId: issue.id,
      status: WorkSessionStatus.enum.active,
      purpose: input.purpose,
      leaseExpiresAt: fiveMinutes,
      createdAt: sql`statement_timestamp()`,
      updatedAt: sql`statement_timestamp()`,
    },
    deps.notifyActivity,
    deps.onActivity,
  );
  if (created !== undefined) {
    if (input.purpose === WorkSessionPurpose.enum.implementation) {
      await tx
        .update(issues)
        .set({ status: "in_progress", updatedAt: sql`statement_timestamp()` })
        .where(and(eq(issues.id, issue.id), eq(issues.status, "todo")));
    }
    return toSession(created);
  }
  throw new SessionsError("issue_claimed");
}

export function createSessionsService({
  db,
  projectAccessCeiling,
  projectAccessAtLeast,
  listIssues,
  questionLeaseDeadline,
  hasDueQuestion,
  evaluateQuestionDeadline,
  dueQuestionIssueIds: dueQuestionIssueIdsDep,
  notifyActivity: notifyActivityDep,
  onActivity = async () => {},
  onRunnerCommand,
  onSessionEnd,
  readReviewInterruptions = async (
    _tx: DbTransaction,
    issueIds: readonly string[],
  ): Promise<Map<string, ReviewInterruption>> =>
    new Map(
      issueIds.map((issueId) => [
        issueId,
        { issueId, visitId: null, attempt: null, warning: null },
      ]),
    ),
  cancelReviewAttempts = async () => [],
  log,
}: SessionsDeps): SessionsService {
  const leaseDeadline = questionLeaseDeadline ?? (async () => null);
  const checkHasDueQuestion = hasDueQuestion ?? (async () => false);
  const checkDeadline = evaluateQuestionDeadline ?? (async () => {});
  const dueQuestionIssueIds = dueQuestionIssueIdsDep ?? (async () => []);
  const notifyActivity: NotifyActivity = notifyActivityDep ?? (async () => {});

  // #199: collect sessions expired by an inner transaction and roll them up
  // only after the outer transaction commits (the rollup uses its own txns).
  const expiredSessions = new Set<string>();
  const trackExpired = (ids: readonly string[]): void => {
    for (const id of ids) expiredSessions.add(id);
  };
  const flushRollups = async (): Promise<void> => {
    if (expiredSessions.size === 0) return;
    const ids = [...expiredSessions];
    expiredSessions.clear();
    for (const id of ids) {
      try {
        await onSessionEnd?.(id);
      } catch {
        // The background rollup safety-net sweep retries transient ObjectStore errors.
      }
    }
  };

  const findDueDispatchIssueIds = async (
    where: SQL | undefined,
    limit: number,
  ): Promise<string[]> =>
    db.transaction(
      async (tx) => {
        const rows = await tx
          .selectDistinct({ issueId: runnerDispatches.issueId })
          .from(runnerDispatches)
          .innerJoin(issues, eq(runnerDispatches.issueId, issues.id))
          .innerJoin(projects, eq(issues.projectId, projects.id))
          .where(
            and(
              dispatchDueCondition(),
              isNull(issues.deletedAt),
              isNull(projects.deletedAt),
              where,
            ),
          )
          .orderBy(asc(runnerDispatches.issueId))
          .limit(limit);
        return rows.map((row) => row.issueId);
      },
      { accessMode: "read only" },
    );

  const authorizeAgentIssueAccess = async (
    identity: AgentIdentity,
    issueId: string,
    runId: string,
  ): Promise<void> => {
    await db.transaction(async (tx) => {
      await lockAgentWorkspaceAccess(tx, identity);
      const issue = await lockIssue(tx, issueId);
      const requireAccess = requireAccessArgs(tx, projectAccessCeiling, projectAccessAtLeast);
      await requireAccess(
        { kind: "agent", identity },
        issue.projectId,
        ProjectAccessLevel.enum.contribute,
        "issue_not_found",
      );
      await requireRun(tx, identity, runId);
    });
  };

  const settleDueDispatchesCommitted = async (issueId: string) => {
    const due = await findDueDispatchIssueIds(eq(runnerDispatches.issueId, issueId), 1);
    if (due.length === 0) return;
    await db.transaction(async (tx) => {
      const issue = await lockIssue(tx, issueId);
      await settleDueDispatchesForIssue(tx, issue.id, notifyActivity, onActivity);
    });
  };

  // Only lock the issue when an expired lease actually exists (matching
  // deadlineCommitted and expireCommittedForProject), and lock issues before
  // work sessions so expireStale cannot invert lock order and deadlock against
  // a concurrent claim.
  const expireCommitted = async (issueId: string) => {
    const [stale] = await db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(
        and(
          eq(workSessions.issueId, issueId),
          eq(workSessions.status, WorkSessionStatus.enum.active),
          lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
        ),
      )
      .limit(1);
    if (stale === undefined) return;
    await db.transaction(async (tx) => {
      await lockIssue(tx, issueId);
      await expireStale(tx, issueId, notifyActivity, onActivity, undefined, trackExpired);
    });
    await flushRollups();
  };

  const deadlineCommitted = async (issueId: string) => {
    if (evaluateQuestionDeadline === undefined) return;
    if (hasDueQuestion !== undefined) {
      const due = await db.transaction((tx) => hasDueQuestion(tx, issueId), {
        accessMode: "read only",
      });
      if (!due) return;
    }
    await db.transaction(async (tx) => {
      const [row] = await lockRows(
        tx,
        tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).limit(1),
        issues,
        { strength: "update" },
      );
      if (row === undefined) return;
      await checkDeadline(tx, issueId);
    });
  };

  const settleDueDispatchesForProject = async (projectId: string) => {
    const dueIssues = await findDueDispatchIssueIds(eq(issues.projectId, projectId), 100);
    if (dueIssues.length === 0) return;
    // Settle each issue in separate phase transactions (matching sweep()) so
    // row locks never interleave backward across issues and no questions or
    // work_sessions lock is held when settleDueDispatchesForIssue locks
    // runner_dispatches -> runner_commands -> dispatch_tokens.
    for (const issueId of sortedLockIds(dueIssues)) {
      await deadlineCommitted(issueId);
      await db.transaction(async (tx) => {
        const [project] = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (project === undefined) return;
        const [locked] = await lockRows(
          tx,
          tx
            .select({ id: issues.id })
            .from(issues)
            .where(
              and(
                eq(issues.id, issueId),
                eq(issues.projectId, projectId),
                isNull(issues.deletedAt),
              ),
            )
            .limit(1),
          issues,
          { strength: "update" },
        );
        if (locked === undefined) return;
        await settleDueDispatchesForIssue(tx, locked.id, notifyActivity, onActivity);
      });
    }
  };

  const expireCommittedForProject = async (projectId: string) => {
    await db.transaction(async (tx) => {
      const stale = await tx
        .select({ issueId: workSessions.issueId })
        .from(workSessions)
        .innerJoin(issues, eq(workSessions.issueId, issues.id))
        .where(
          and(
            eq(issues.projectId, projectId),
            eq(workSessions.status, WorkSessionStatus.enum.active),
            lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
          ),
        );
      const issueIds = [...new Set(stale.map((row) => row.issueId))].toSorted();
      if (issueIds.length === 0) return;
      await lockRows(
        tx,
        tx.select({ id: issues.id }).from(issues).where(inArray(issues.id, issueIds)),
        issues,
        { strength: "update" },
      );

      for (const issueId of issueIds) {
        await expireStale(tx, issueId, notifyActivity, onActivity, projectId, trackExpired);
      }
    });
    await flushRollups();
  };

  const withLiveSession = async <T>(
    actor: AgentActor | null,
    issueId: string,
    sessionId: string | undefined,
    operation: SessionWriteOperation,
    write: (
      tx: DbTransaction,
      session: SessionView,
      issue: { id: string; projectId: string },
    ) => Promise<T | undefined>,
  ): Promise<T> => {
    const identity = requireAgent(actor);
    await deadlineCommitted(issueId);
    await expireCommitted(issueId);
    const result = await db.transaction(async (tx) => {
      await lockAgentWorkspaceAccess(tx, identity);
      const requireAccess = requireAccessArgs(tx, projectAccessCeiling, projectAccessAtLeast);
      const issue = await lockIssue(tx, issueId);
      await expireStale(tx, issue.id, notifyActivity, onActivity, undefined, trackExpired);

      await checkDeadline(tx, issue.id);
      await requireAccess(
        { kind: "agent", identity },
        issue.projectId,
        ProjectAccessLevel.enum.contribute,
        "issue_not_found",
      );
      const [session] = await tx
        .select(sessionColumns)
        .from(workSessions)
        .where(
          and(
            eq(workSessions.issueId, issue.id),
            eq(workSessions.agentId, identity.agentId),
            eq(workSessions.workspaceId, identity.workspaceId),
            eq(workSessions.status, WorkSessionStatus.enum.active),
            liveLease,

            ...(sessionId === undefined ? [] : [eq(workSessions.id, sessionId)]),
          ),
        )
        .limit(1);

      if (session === undefined) throw new SessionsError("session_required");
      // #408: purpose-sensitive authority, checked in the service even when the
      // credential is a general key of the same agent or the transport allowed
      // the route. An omitted session id never widens what a review allows.
      if (!sessionWriteAllowed(session.purpose, identity, operation)) {
        throw new SessionsError("review_scope_forbidden");
      }
      const written = await write(tx, session, issue);
      if (written === undefined) throw new SessionsError("session_required");
      return written;
    });
    await flushRollups();
    return result;
  };

  return {
    async claim(actor, input) {
      const identity = requireAgent(actor);
      await authorizeAgentIssueAccess(identity, input.issueId, input.runId);
      await deadlineCommitted(input.issueId);
      await settleDueDispatchesCommitted(input.issueId);
      await expireCommitted(input.issueId);
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await db.transaction((tx) =>
          claimAttemptInTransaction(
            tx,
            identity,
            { ...input, purpose: WorkSessionPurpose.enum.implementation },
            {
              projectAccessCeiling,
              projectAccessAtLeast,
              hasDueQuestion,
              evaluateQuestionDeadline: checkDeadline,
              notifyActivity,
              onActivity,
            },
          ),
        );
        if (result !== RETRY_DEADLINE) return result;
        await settleDueDispatchesCommitted(input.issueId);
        await expireCommitted(input.issueId);
      }
      throw new SessionsError("issue_needs_input");
    },

    async renew(actor, issueId, sessionId, telemetry) {
      return withLiveSession(actor, issueId, sessionId, "renew", async (tx, session, issue) => {
        // #408: a live review requires Review. Renewal is refused once the issue
        // left Review; the supervisor can still release the stale attempt.
        if (session.purpose === WorkSessionPurpose.enum.review) {
          const [fresh] = await tx
            .select({ status: issues.status })
            .from(issues)
            .where(eq(issues.id, issue.id))
            .limit(1);
          if (fresh?.status !== "review") throw new SessionsError("issue_blocked");
        }
        const deadline = await leaseDeadline(tx, issue.id);
        const lease =
          deadline === null
            ? fiveMinutes
            : sql`least(statement_timestamp() + interval '5 minutes', ${deadline.toISOString()}::timestamptz)`;
        const [updated] = await tx
          .update(workSessions)
          .set({
            leaseExpiresAt: lease,
            updatedAt: sql`statement_timestamp()`,
            ...telemetryUpdate(telemetry),
          })
          .where(
            and(
              eq(workSessions.id, session.id),
              eq(workSessions.status, WorkSessionStatus.enum.active),
              liveLease,
            ),
          )
          .returning(sessionColumns);
        return updated === undefined ? undefined : toSession(updated);
      });
    },

    async progress(actor, issueId, summary, sessionId, telemetry, planSteps) {
      return withLiveSession(actor, issueId, sessionId, "telemetry", async (tx, session) => {
        const [updated] = await tx
          .update(workSessions)
          .set({
            progress: summary,
            progressUpdatedAt: sql`statement_timestamp()`,
            updatedAt: sql`statement_timestamp()`,
            ...(planSteps === undefined ? {} : { planSteps, planStepsSource: "mcp" as const }),
            ...telemetryUpdate(telemetry),
          })
          .where(
            and(
              eq(workSessions.id, session.id),
              eq(workSessions.status, WorkSessionStatus.enum.active),
              liveLease,
            ),
          )
          .returning(sessionColumns);
        return updated === undefined ? undefined : toSession(updated);
      });
    },

    async stop(actor, issueId, outcome, sessionId, telemetry, handoff) {
      const sessionOutcome: WorkSessionOutcome =
        outcome === "released" ? WorkSessionStatus.enum.released : WorkSessionStatus.enum.completed;
      const issueOutcome: WorkCompletionOutcome | null =
        outcome === "released" ? null : outcome === "done" ? "done" : "review";
      if (handoff !== undefined && issueOutcome !== "review") {
        throw new SessionsError("handoff_requires_review");
      }
      if (
        handoff !== undefined &&
        actor !== null &&
        dispatchCredentialSplit(actor.identity).kind !== "implementation-worker"
      ) {
        throw new SessionsError("handoff_requires_dispatch");
      }
      const nextStatus = workSessionMachine.assertTransition("active", sessionOutcome);
      const ended = await withLiveSession(
        actor,
        issueId,
        sessionId,
        "release",
        async (tx, session, issue) => {
          // #408: a review attempt can only be released, never completed: a
          // reviewer cannot close an issue or hand it back to Review.
          if (session.purpose === WorkSessionPurpose.enum.review && outcome !== "released") {
            throw new SessionsError("review_scope_forbidden");
          }
          if (issueOutcome !== null) {
            const [fresh] = await tx
              .select({ status: issues.status, needsInput: issues.needsInput })
              .from(issues)
              .where(eq(issues.id, issue.id))
              .limit(1);
            if (fresh?.needsInput ?? false) throw new SessionsError("issue_needs_input");
            if (fresh?.status !== "in_progress") throw new SessionsError("issue_blocked");
          }

          let reviewDispatchId: string | undefined;
          if (session.purpose === WorkSessionPurpose.enum.review) {
            const [source] = await tx
              .select({ id: runnerDispatches.id })
              .from(runnerDispatches)
              .where(eq(runnerDispatches.workSessionId, session.id))
              .limit(1);
            reviewDispatchId = source?.id;
            if (reviewDispatchId !== undefined) await endReviewDispatch(tx, reviewDispatchId);
          }

          const [updated] = await tx
            .update(workSessions)
            .set({
              status: nextStatus,
              endedAt: sql`statement_timestamp()`,
              updatedAt: sql`statement_timestamp()`,
              ...telemetryUpdate(telemetry),
            })
            .where(
              and(
                eq(workSessions.id, session.id),
                eq(workSessions.status, WorkSessionStatus.enum.active),
                liveLease,
              ),
            )
            .returning(sessionColumns);
          if (updated === undefined) return undefined;

          if (
            session.purpose === WorkSessionPurpose.enum.review &&
            reviewDispatchId !== undefined
          ) {
            // A human stop request marks a deliberate cancellation; any other
            // release is an attempt that exited without a report.
            const reason: ReviewTerminationReason =
              session.stopRequestedAt !== null ? "cancelled" : "failed";
            await settleReviewAttempt(tx, {
              dispatchId: reviewDispatchId,
              issueId: issue.id,
              workSessionId: session.id,
              agentId: session.agentId,
              reason,
              priorState: "active",
              notify: notifyActivity,
              onActivity,
            });
          }

          if (issueOutcome === null) {
            await revertIssueToTodo(tx, issue.id);
            return toSession(updated);
          }

          const done = issueOutcome === "done";
          const issueStatus = issueWorkTarget(
            "in_progress",
            done ? "complete_done" : "handoff_review",
          );
          await tx
            .update(issues)
            .set({
              status: issueStatus,
              closedAt: done ? sql`statement_timestamp()` : null,
              updatedAt: sql`statement_timestamp()`,
            })
            .where(eq(issues.id, issue.id));
          if (!done) {
            // A handoff opens the issue's next visit to Review; a later edit or
            // comment must not move the requirements revision it froze (#404).
            const reviewActor: ReviewActor = { humanId: null, agentId: session.agentId };
            await recordReviewEntry(tx, issue.id, "handoff", reviewActor);

            // Capture the comparison with its source Dispatch and Runner (#405)
            // while the session's dispatch token is still live. An omitted
            // payload means an early agent stop; nothing is invented. Review
            // sessions publish their own report and never own an implementation
            // handoff comparison.
            if (
              handoff !== undefined &&
              session.purpose !== WorkSessionPurpose.enum.implementation
            ) {
              throw new SessionsError("handoff_requires_dispatch");
            }
            if (session.purpose === WorkSessionPurpose.enum.implementation) {
              const [source] = await tx
                .select({
                  dispatchId: runnerDispatches.id,
                  runnerId: runnerDispatches.runnerId,
                  runnerName: runners.displayName,
                  ownerHumanId: runnerHosts.humanId,
                })
                .from(runnerDispatches)
                .innerJoin(runners, eq(runners.id, runnerDispatches.runnerId))
                .innerJoin(runnerHosts, eq(runnerHosts.id, runners.hostId))
                .where(
                  and(
                    eq(runnerDispatches.workSessionId, session.id),
                    eq(runnerDispatches.issueId, issue.id),
                  ),
                )
                .limit(1);
              if (handoff !== undefined && source === undefined) {
                throw new SessionsError("handoff_requires_dispatch");
              }
              const captured = normalizeReviewHandoff(handoff);
              const [visit] = await tx
                .select({ id: issueReviewVisits.id })
                .from(issueReviewVisits)
                .where(
                  and(eq(issueReviewVisits.issueId, issue.id), isNull(issueReviewVisits.exitedAt)),
                )
                .limit(1);
              if (visit === undefined)
                throw new Error(`issue ${issue.id} has no open Review visit`);
              await tx.insert(issueReviewHandoffs).values({
                id: randomUUID(),
                visitId: visit.id,
                sourceDispatchId: source?.dispatchId ?? null,
                sourceRunnerId: source?.runnerId ?? null,
                sourceRunnerName: source?.runnerName ?? null,
                sourceRunnerOwnerHumanId: source?.ownerHumanId ?? null,
                state: captured.state,
                reason: captured.reason,
                baseCommit: captured.baseCommit,
                headCommit: captured.headCommit,
                branchName: captured.branchName,
                createdAt: sql`statement_timestamp()`,
              });
            }
          }
          const activityId = randomUUID();
          await tx.insert(projectActivity).values({
            id: activityId,
            projectId: issue.projectId,
            issueId: issue.id,
            type: done
              ? ProjectActivityType.enum.issue_closed
              : ProjectActivityType.enum.issue_review_handoff,
            actorAgentId: session.agentId,
            summary: done ? "Work completed and issue closed" : "Work handed off for review",
            createdAt: sql`statement_timestamp()`,
          });
          await onActivity(tx, activityId);
          if (!done) {
            await notifyActivity(tx, {
              activityId,
              projectId: issue.projectId,
              issueId: issue.id,
              kind: "handoff",
              summary: "Work handed off for review",
              actorAgentId: session.agentId,
            });
          }
          return toSession(updated);
        },
      );
      // #199: roll the stream up immediately after the end commits; transient
      // ObjectStore failures fall back to the background safety-net sweep.
      try {
        await onSessionEnd?.(ended.id);
      } catch {
        // The commit already succeeded; background sweep will complete the rollup.
      }
      return ended;
    },

    async logActivity(actor, input) {
      return withLiveSession(
        actor,
        input.issueId,
        input.sessionId,
        "telemetry",
        async (tx, session) => {
          const [row] = await tx
            .insert(workSessionActivities)
            .values({
              id: randomUUID(),
              workSessionId: session.id,
              runId: session.runId,
              kind: input.kind,
              summary: input.summary,
              detail: input.detail ?? null,
              createdAt: sql`statement_timestamp()`,
            })
            .returning(activityColumns);
          return row === undefined ? undefined : toActivity(row);
        },
      );
    },

    async requestStop(actor, issueId, reason, expectedReview) {
      if (actor === null) throw new SessionsError("human_sign_in_required");
      if (actor.kind === "agent") throw new SessionsError("agents_cannot_request_stop");
      const humanId = actor.account.humanId;
      const normalized = reason?.trim() === "" ? undefined : reason?.trim();

      const outcome = await db.transaction(async (tx) => {
        const issue = await requireHumanStopAccess(
          tx,
          { projectAccessCeiling, projectAccessAtLeast },
          humanId,
          issueId,
        );
        await lockRows(
          tx,
          tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issue.id)),
          issues,
          { strength: "update" },
        );
        await expireStale(tx, issue.id, notifyActivity, onActivity, undefined, trackExpired);

        if (expectedReview !== undefined) {
          const read = await readReviewInterruptions(tx, [issue.id]);
          const current = read.get(issue.id) ?? {
            issueId: issue.id,
            visitId: null,
            attempt: null,
            warning: null,
          };
          if (!reviewExpectationMatches(expectedReview, current)) {
            return {
              conflict: {
                issueId: issue.id,
                expected: expectedReview,
                current,
              },
            };
          }
        }

        const [session] = await tx
          .select(sessionColumns)
          .from(workSessions)
          .where(
            and(
              eq(workSessions.issueId, issue.id),
              eq(workSessions.status, WorkSessionStatus.enum.active),
              liveLease,
            ),
          )
          .limit(1);
        if (session === undefined) return { error: "session_not_active" as const };
        if (session.stopRequestedAt !== null) return { session: toSession(session) };
        const isReview = session.purpose === WorkSessionPurpose.enum.review;

        const now = sql`statement_timestamp()`;
        if (isReview) {
          // #409: stopping a reviewer ends the session, revokes its tokens,
          // settles the dispatch and (for a live runner) enqueues cancellation
          // in the same transaction. The issue itself stays in Review.
          await cancelReviewAttempts(tx, {
            issueIds: [issue.id],
            reason: normalized ?? "stop_requested",
            notifyActivity,
            onActivity,
          });
        }

        const [updated] = await tx
          .update(workSessions)
          .set(
            isReview
              ? {
                  status: WorkSessionStatus.enum.released,
                  endedAt: now,
                  stopRequestedAt: now,
                  stopRequestedByHumanId: humanId,
                  stopReason: normalized ?? null,
                  updatedAt: now,
                }
              : {
                  stopRequestedAt: now,
                  stopRequestedByHumanId: humanId,
                  stopReason: normalized ?? null,
                  updatedAt: now,
                },
          )
          .where(
            and(
              eq(workSessions.id, session.id),
              isReview
                ? inArray(workSessions.status, [
                    WorkSessionStatus.enum.active,
                    WorkSessionStatus.enum.released,
                  ])
                : eq(workSessions.status, WorkSessionStatus.enum.active),
              ...(isReview ? [] : [liveLease]),
            ),
          )
          .returning(sessionColumns);
        if (updated === undefined) return { error: "session_not_active" as const };
        if (isReview) trackExpired([session.id]);

        const activityId = randomUUID();
        await tx.insert(projectActivity).values({
          id: activityId,
          projectId: issue.projectId,
          type: ProjectActivityType.enum.issue_stop_requested,
          issueId: issue.id,
          actorHumanId: humanId,
          summary: normalized ?? "Stop requested",
          createdAt: sql`statement_timestamp()`,
        });
        await onActivity(tx, activityId);

        if (!isReview) {
          // Any project contributor/manager may stop an agent, even without
          // owning the Runner host. The cancel command is enqueued in this very
          // transaction, so the stop record and the command commit together.
          await onRunnerCommand?.(tx, {
            issueId: issue.id,
            kind: "cancel",
            reason: normalized ?? "stop_requested",
          });
        }
        return { session: toSession(updated) };
      });
      await flushRollups();
      if ("conflict" in outcome) {
        throw new SessionsError("review_conflict", {
          detail: "The review changed before stopping it. Refresh the issue and try again.",
          errors: [
            {
              pointer: "/expectedReview",
              detail: "The review visit, target or open attempt no longer matches.",
            },
          ],
          review: outcome.conflict,
        });
      }
      if ("error" in outcome) throw new SessionsError(outcome.error);
      return outcome.session;
    },

    async activeSessions(actor, workspaceId) {
      const caller = requireActor(actor);

      return db.transaction(
        async (tx) => {
          let projectIds: string[];
          if (caller.kind === "agent") {
            if (caller.identity.workspaceId !== workspaceId) return [];
            const ceiling = await projectAccessCeiling(
              tx,
              workspaceId,
              caller.identity.humanId,
              caller.identity.projects.map((grant) => grant.projectId),
            );
            projectIds = caller.identity.projects
              .filter((grant) => projectAccessAtLeast(grant.level, ProjectAccessLevel.enum.read))
              .filter((grant) => {
                const current = ceiling.get(grant.projectId);
                return (
                  current !== null &&
                  current !== undefined &&
                  projectAccessAtLeast(current, ProjectAccessLevel.enum.read)
                );
              })
              .map((grant) => grant.projectId);
          } else {
            if (!(await humanStillHasWorkspaceAccess(tx, workspaceId, caller.account.humanId))) {
              return [];
            }
            const rows = await tx
              .select({ id: projects.id })
              .from(projects)
              .where(and(eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt)));
            if (rows.length === 0) return [];
            const ceiling = await projectAccessCeiling(
              tx,
              workspaceId,
              caller.account.humanId,
              rows.map((row) => row.id),
            );
            projectIds = rows
              .filter((row) => {
                const level = ceiling.get(row.id);
                return (
                  level !== null &&
                  level !== undefined &&
                  projectAccessAtLeast(level, ProjectAccessLevel.enum.read)
                );
              })
              .map((row) => row.id);
          }
          if (projectIds.length === 0) return [];
          const latestDispatch = tx
            .selectDistinctOn([runnerDispatches.workSessionId], {
              workSessionId: runnerDispatches.workSessionId,
              dispatchId: runnerDispatches.id,
              runnerId: runnerDispatches.runnerId,
              runnerDisplayName: runners.displayName,
              dispatchState: runnerDispatches.state,
              branchName: runnerDispatches.branchName,
              effort: runnerDispatches.effort,
              disconnectedAt: runnerDispatches.disconnectedAt,
            })
            .from(runnerDispatches)
            .innerJoin(runners, eq(runners.id, runnerDispatches.runnerId))
            .where(isNotNull(runnerDispatches.workSessionId))
            .orderBy(
              runnerDispatches.workSessionId,
              sql`case when ${runnerDispatches.state} = 'ended' then 1 else 0 end`,
              desc(runnerDispatches.createdAt),
              desc(runnerDispatches.id),
            )
            .as("latest_dispatch");
          const rows = await tx
            .select({
              ...sessionColumns,
              projectId: issues.projectId,
              dispatchId: latestDispatch.dispatchId,
              runnerId: latestDispatch.runnerId,
              runnerDisplayName: latestDispatch.runnerDisplayName,
              dispatchState: latestDispatch.dispatchState,
              branchName: latestDispatch.branchName,
              effort: latestDispatch.effort,
              disconnectedAt: latestDispatch.disconnectedAt,
            })
            .from(workSessions)
            .innerJoin(issues, eq(workSessions.issueId, issues.id))
            .innerJoin(projects, eq(issues.projectId, projects.id))
            .leftJoin(latestDispatch, eq(latestDispatch.workSessionId, workSessions.id))
            .where(
              and(
                eq(workSessions.workspaceId, workspaceId),
                eq(workSessions.status, WorkSessionStatus.enum.active),
                liveLease,
                inArray(issues.projectId, projectIds),
                isNull(projects.deletedAt),
              ),
            )
            .orderBy(desc(workSessions.createdAt));
          return rows.map((row) =>
            Object.assign(toSession(row), {
              projectId: row.projectId,
              runnerId: row.runnerId,
              runnerDisplayName: row.runnerDisplayName,
              dispatchId: row.dispatchId,
              dispatchState: row.dispatchState,
              branchName: row.branchName,
              effort: row.effort,
              disconnectedAt: iso(row.disconnectedAt),
            }),
          );
        },
        { accessMode: "read only" },
      );
    },

    async resume(actor, input) {
      const identity = requireAgent(actor);

      return db.transaction(
        async (tx) => {
          const requireAccess = requireAccessArgs(tx, projectAccessCeiling, projectAccessAtLeast);
          const [issue] = await tx
            .select({ projectId: issues.projectId })
            .from(issues)
            .where(and(eq(issues.id, input.issueId), isNull(issues.deletedAt)))
            .limit(1);
          if (issue === undefined) throw new SessionsError("issue_not_found");
          await requireAccess(
            { kind: "agent", identity },
            issue.projectId,
            ProjectAccessLevel.enum.read,
            "issue_not_found",
          );
          await requireRun(tx, identity, input.runId);

          const row = await findLatestForRun(tx, input.issueId, identity, input.runId);
          if (row === undefined) {
            return {
              runId: input.runId,
              issueId: input.issueId,
              disposition: "none" as const satisfies ResumeDisposition,
              session: null,
            };
          }

          const effective = WorkSessionStatus.parse(row.effectiveStatus ?? row.status);
          const disposition: ResumeDisposition = resumeDispositionFor(effective);
          return {
            runId: input.runId,
            issueId: input.issueId,
            disposition,
            session: toSession(row),
          };
        },
        { accessMode: "read only" },
      );
    },

    async reacquire(actor, input) {
      const identity = requireAgent(actor);

      await authorizeAgentIssueAccess(identity, input.issueId, input.runId);
      await deadlineCommitted(input.issueId);
      await settleDueDispatchesCommitted(input.issueId);
      await expireCommitted(input.issueId);
      let reacquired: WorkSession | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        const outcome = await db.transaction(async (tx): Promise<ClaimAttemptResult> => {
          await lockAgentWorkspaceAccess(tx, identity);
          const requireAccess = requireAccessArgs(tx, projectAccessCeiling, projectAccessAtLeast);
          const issue = await lockIssue(tx, input.issueId);
          if (hasDueQuestion !== undefined) {
            if (await checkHasDueQuestion(tx, issue.id)) {
              await checkDeadline(tx, issue.id);
              return RETRY_DEADLINE;
            }
          } else {
            await checkDeadline(tx, issue.id);
          }
          await settleDueDispatchesForIssue(tx, issue.id, notifyActivity, onActivity);
          await expireStale(tx, issue.id, notifyActivity, onActivity, undefined, trackExpired);

          const [fresh] = await tx
            .select({ status: issues.status, needsInput: issues.needsInput })
            .from(issues)
            .where(eq(issues.id, issue.id))
            .limit(1);
          await requireAccess(
            { kind: "agent", identity },
            issue.projectId,
            ProjectAccessLevel.enum.contribute,
            "issue_not_found",
          );
          await requireRun(tx, identity, input.runId);

          assertClaimAssignee(issue.assigneeHumanId, identity.humanId);

          const active = await findActive(tx, issue.id);
          if (active !== undefined) {
            if (isSameRun(active, identity, input.runId)) {
              return toSession(active);
            }
            throw new SessionsError("issue_claimed");
          }

          await assertIssueNotReserved(tx, issue.id);

          const prior = await findLatestForRun(tx, issue.id, identity, input.runId);
          if (prior !== undefined && prior.purpose !== WorkSessionPurpose.enum.implementation) {
            // Reacquisition belongs to implementation work; review attempts are a
            // fresh manual request and never revive an earlier review lease.
            throw new SessionsError("review_unavailable");
          }
          const decision = decideReacquire(
            prior?.status,
            fresh?.status ?? issue.status,
            fresh?.needsInput ?? issue.needsInput,
          );
          if (
            prior === undefined ||
            prior.status !== WorkSessionStatus.enum.expired ||
            decision === "session_required"
          ) {
            throw new SessionsError("session_required");
          }

          if (
            fresh?.status !== "todo" ||
            (fresh?.needsInput ?? false) ||
            decision === "issue_blocked"
          ) {
            throw new SessionsError("issue_blocked");
          }

          const created = await insertFreshSession(
            tx,
            issue.id,
            {
              id: randomUUID(),
              agentId: identity.agentId,
              runId: input.runId,
              workspaceId: identity.workspaceId,
              issueId: issue.id,
              status: WorkSessionStatus.enum.active,
              purpose: prior.purpose,
              leaseExpiresAt: fiveMinutes,
              progress: prior.progress,
              progressUpdatedAt: prior.progressUpdatedAt,

              createdAt: sql`statement_timestamp()`,
              updatedAt: sql`statement_timestamp()`,
            },
            notifyActivity,
            onActivity,
          );
          if (created !== undefined) {
            await tx
              .update(issues)
              .set({ status: "in_progress", updatedAt: sql`statement_timestamp()` })
              .where(and(eq(issues.id, issue.id), eq(issues.status, "todo")));
            return toSession(created);
          }

          throw new SessionsError("issue_claimed");
        });
        if (outcome !== RETRY_DEADLINE) {
          reacquired = outcome;
          break;
        }
        await settleDueDispatchesCommitted(input.issueId);
        await expireCommitted(input.issueId);
      }
      if (reacquired === undefined) throw new SessionsError("issue_blocked");
      // expireCommitted above already flushed; this covers expiry seen here.
      await flushRollups();
      return reacquired;
    },

    async getSession(actorArg, issueId) {
      const actor = requireActor(actorArg);
      const reviewerSessionId = requireReviewerOwnSession(actor, issueId);
      return db.transaction(
        async (tx) => {
          const requireAccess = requireAccessArgs(tx, projectAccessCeiling, projectAccessAtLeast);
          const [issue] = await tx
            .select({ projectId: issues.projectId })
            .from(issues)
            .where(and(eq(issues.id, issueId), isNull(issues.deletedAt)))
            .limit(1);
          if (issue === undefined) throw new SessionsError("issue_not_found");
          await requireAccess(
            actor,
            issue.projectId,
            ProjectAccessLevel.enum.read,
            "issue_not_found",
          );
          const [row] = await tx
            .select(sessionColumns)
            .from(workSessions)
            .where(
              reviewerSessionId === undefined
                ? eq(workSessions.issueId, issueId)
                : and(eq(workSessions.issueId, issueId), eq(workSessions.id, reviewerSessionId)),
            )
            .orderBy(desc(workSessions.createdAt))
            .limit(1);
          if (row === undefined) throw new SessionsError("session_required");
          return toSession(row);
        },
        { accessMode: "read only" },
      );
    },

    async listSessions(actorArg, issueId) {
      const actor = requireActor(actorArg);
      forbidReviewerRead(actor);
      return db.transaction(
        async (tx) => {
          const requireAccess = requireAccessArgs(tx, projectAccessCeiling, projectAccessAtLeast);
          const [issue] = await tx
            .select({ projectId: issues.projectId })
            .from(issues)
            .where(and(eq(issues.id, issueId), isNull(issues.deletedAt)))
            .limit(1);
          if (issue === undefined) throw new SessionsError("issue_not_found");
          await requireAccess(
            actor,
            issue.projectId,
            ProjectAccessLevel.enum.read,
            "issue_not_found",
          );
          const rows = await tx
            .select(sessionColumns)
            .from(workSessions)
            .where(eq(workSessions.issueId, issueId))
            .orderBy(desc(workSessions.createdAt));
          return rows.map(toSession);
        },
        { accessMode: "read only" },
      );
    },

    async listActivities(actorArg, issueId, sessionId) {
      const actor = requireActor(actorArg);
      requireReviewerOwnSession(actor, issueId, sessionId);
      return db.transaction(
        async (tx) => {
          await requireActivityReadAccess(
            tx,
            { projectAccessCeiling, projectAccessAtLeast },
            actor,
            issueId,
          );
          const [session] = await tx
            .select({ id: workSessions.id })
            .from(workSessions)
            .where(and(eq(workSessions.id, sessionId), eq(workSessions.issueId, issueId)))
            .limit(1);
          if (session === undefined) throw new SessionsError("session_not_found");

          const rows = await tx
            .select(activityColumns)
            .from(workSessionActivities)
            .where(eq(workSessionActivities.workSessionId, session.id))
            .orderBy(desc(workSessionActivities.createdAt), desc(workSessionActivities.id));
          return rows.map(toActivity);
        },
        { accessMode: "read only" },
      );
    },

    async submitReviewReport(actor, issueId, input) {
      const identity = requireAgent(actor);
      const content = ReviewReportSubmission.parse({
        recommendation: input.recommendation,
        summary: input.summary,
        limitations: input.limitations,
        findings: input.findings,
      });
      const report = await withLiveSession(
        actor,
        issueId,
        input.sessionId,
        "report",
        async (tx, session, issue) => {
          if (session.purpose !== WorkSessionPurpose.enum.review) {
            throw new SessionsError("review_report_not_allowed");
          }
          const scope = identity.dispatchScope;
          if (scope === undefined) throw new SessionsError("review_scope_forbidden");
          const [fresh] = await tx
            .select({
              status: issues.status,
              needsInput: issues.needsInput,
              assigneeHumanId: issues.assigneeHumanId,
            })
            .from(issues)
            .where(eq(issues.id, issue.id))
            .limit(1);
          if (fresh === undefined || fresh.status !== "review" || fresh.needsInput) {
            throw new SessionsError("issue_blocked");
          }
          const [dispatch] = await tx
            .select({
              id: runnerDispatches.id,
              issueId: runnerDispatches.issueId,
              purpose: runnerDispatches.purpose,
              state: runnerDispatches.state,
              harness: runnerDispatches.harness,
              model: runnerDispatches.model,
              requestedByHumanId: runnerDispatches.requestedByHumanId,
            })
            .from(runnerDispatches)
            .where(
              and(
                eq(runnerDispatches.id, scope.dispatchId),
                eq(runnerDispatches.workSessionId, session.id),
                eq(runnerDispatches.issueId, issue.id),
              ),
            )
            .limit(1);
          if (
            dispatch === undefined ||
            dispatch.purpose !== WorkSessionPurpose.enum.review ||
            dispatch.state !== "active"
          ) {
            throw new SessionsError("review_report_not_allowed");
          }
          const [context] = await tx
            .select()
            .from(reviewAttemptContexts)
            .where(eq(reviewAttemptContexts.dispatchId, dispatch.id))
            .limit(1);
          if (context === undefined || context.issueId !== issue.id) {
            throw new SessionsError("review_report_not_allowed");
          }
          const [visit] = await tx
            .select({ id: issueReviewVisits.id, sequence: issueReviewVisits.sequence })
            .from(issueReviewVisits)
            .where(
              and(
                eq(issueReviewVisits.id, context.reviewVisitId),
                eq(issueReviewVisits.issueId, issue.id),
                isNull(issueReviewVisits.exitedAt),
              ),
            )
            .limit(1);
          if (visit === undefined) throw new SessionsError("review_report_not_allowed");
          const [existing] = await tx
            .select({ id: reviewReports.id })
            .from(reviewReports)
            .where(
              or(
                eq(reviewReports.workSessionId, session.id),
                eq(reviewReports.dispatchId, dispatch.id),
              ),
            )
            .limit(1);
          if (existing !== undefined) throw new SessionsError("review_report_exists");

          const [revision] = await tx
            .select({
              id: issueRequirementsRevisions.id,
              revision: issueRequirementsRevisions.revision,
              title: issueRequirementsRevisions.title,
              body: issueRequirementsRevisions.body,
            })
            .from(issueRequirementsRevisions)
            .where(eq(issueRequirementsRevisions.id, context.requirementsRevisionId))
            .limit(1);
          if (revision === undefined) {
            throw new Error(`review attempt ${dispatch.id} lost its requirements snapshot`);
          }
          const [agent] = await tx
            .select({ name: agents.name })
            .from(agents)
            .where(eq(agents.id, session.agentId))
            .limit(1);
          const [run] = await tx
            .select({ harness: runs.harness, model: runs.model })
            .from(runs)
            .where(eq(runs.id, session.runId))
            .limit(1);
          const checkReport = await loadTrustedCheckReport(tx, dispatch.id);
          if (context.mode === "verify" && checkReport === undefined) {
            throw new SessionsError("review_report_not_allowed", {
              detail:
                "A verification report requires the trusted Runner check observations for the selected checks; no report was published.",
            });
          }
          const observedChecks = checkReport?.checks ?? [];
          const runnerChecksReported = checkReport !== undefined;

          // Canonical row-lock order: issue (already held) -> runner dispatch
          // -> dispatch token -> work session -> report row.
          await endReviewDispatch(tx, dispatch.id);
          await lockRows(
            tx,
            tx
              .select({ id: workSessions.id })
              .from(workSessions)
              .where(eq(workSessions.id, session.id))
              .limit(1),
            workSessions,
            { strength: "update" },
          );

          const [inserted] = await tx
            .insert(reviewReports)
            .values({
              id: randomUUID(),
              issueId: issue.id,
              dispatchId: dispatch.id,
              workSessionId: session.id,
              reviewVisitId: context.reviewVisitId,
              requirementsRevisionId: context.requirementsRevisionId,
              requirementsRevision: revision.revision,
              requirementsTitle: revision.title,
              requirementsBody: revision.body,
              discussionCutoffAt: context.discussionCutoffAt,
              baseSha: context.baseSha,
              headSha: context.headSha,
              mode: context.mode,
              checkIds: context.checkIds,
              recommendation: content.recommendation,
              summary: content.summary,
              limitations: content.limitations,
              findings: content.findings,
              observedChecks,
              observedCheckRun: checkReport?.run ?? null,
              runnerChecksReported,
              reviewerAgentId: session.agentId,
              reviewerAgentName: agent?.name ?? session.agentId,
              reviewerHarness: run?.harness ?? dispatch.harness ?? null,
              reviewerModel: run?.model ?? dispatch.model ?? null,
              submittedAt: sql`statement_timestamp()`,
            })
            .returning();
          if (inserted === undefined) throw new Error("review report was not stored");

          // Publication and completion share this transaction: the report row
          // exists before completion, satisfying the completion-requires-report
          // trigger, and a racing duplicate cannot complete twice.
          const [completed] = await tx
            .update(workSessions)
            .set({
              status: WorkSessionStatus.enum.completed,
              endedAt: sql`statement_timestamp()`,
              updatedAt: sql`statement_timestamp()`,
            })
            .where(
              and(
                eq(workSessions.id, session.id),
                eq(workSessions.status, WorkSessionStatus.enum.active),
                liveLease,
              ),
            )
            .returning({ id: workSessions.id });
          if (completed === undefined) throw new SessionsError("session_required");

          const reportView = toReviewReport(inserted, {
            reviewVisitSequence: visit.sequence,
          });
          const activityId = randomUUID();
          const activitySummary = `Review report: ${reviewRecommendationLabel(reportView.recommendation)}`;
          await tx.insert(projectActivity).values({
            id: activityId,
            projectId: issue.projectId,
            issueId: issue.id,
            type: ProjectActivityType.enum.issue_review_report,
            actorAgentId: session.agentId,
            summary: activitySummary,
            createdAt: sql`statement_timestamp()`,
          });
          await onActivity(tx, activityId);
          const recipients = [
            ...new Set(
              [dispatch.requestedByHumanId, fresh.assigneeHumanId].filter(
                (humanId): humanId is string => typeof humanId === "string",
              ),
            ),
          ];
          await notifyActivity(tx, {
            activityId,
            projectId: issue.projectId,
            issueId: issue.id,
            kind: "review_result",
            summary: reviewReportNotificationSummary(reportView),
            actorAgentId: session.agentId,
            recipientHumanIds: recipients,
          });
          return reportView;
        },
      );
      try {
        await onSessionEnd?.(report.workSessionId);
      } catch {
        // The report is already committed; background stream rollup retries it.
      }
      return report;
    },

    async listReviewReports(actorArg, issueId) {
      const actor = requireActor(actorArg);
      forbidReviewerRead(actor);
      return db.transaction(
        async (tx) => {
          await requireIssueReadAccess(
            tx,
            { projectAccessCeiling, projectAccessAtLeast },
            actor,
            issueId,
          );
          return loadReviewReports(tx, issueId);
        },
        { accessMode: "read only" },
      );
    },

    async listReviewAttempts(actorArg, issueId) {
      const actor = requireActor(actorArg);
      forbidReviewerRead(actor);
      return db.transaction(
        async (tx) => {
          await requireIssueReadAccess(
            tx,
            { projectAccessCeiling, projectAccessAtLeast },
            actor,
            issueId,
          );
          return loadReviewAttempts(tx, issueId);
        },
        { accessMode: "read only" },
      );
    },

    async getIssueReviewStatus(actorArg, issueId) {
      const actor = requireActor(actorArg);
      forbidReviewerRead(actor);
      return db.transaction(
        async (tx) => {
          await requireIssueReadAccess(
            tx,
            { projectAccessCeiling, projectAccessAtLeast },
            actor,
            issueId,
          );
          return loadIssueReviewStatus(tx, issueId);
        },
        { accessMode: "read only" },
      );
    },

    async readyWork(actorArg, projectId, filter = "all", labels = []) {
      const actor = requireActor(actorArg);

      // Authorize BEFORE triggering any project-wide settlement writes so
      // unauthorized callers never cause mutations on known project IDs.
      await db.transaction(
        async (tx) => {
          const requireAccess = requireAccessArgs(tx, projectAccessCeiling, projectAccessAtLeast);
          await requireAccess(actor, projectId, ProjectAccessLevel.enum.read, "project_not_found");
        },
        { accessMode: "read only" },
      );

      await settleDueDispatchesForProject(projectId);
      await expireCommittedForProject(projectId);

      const ownHumanId = ownerHumanIdOf(actor);
      const assigneeFilter =
        filter === "unassigned"
          ? isNull(issues.assigneeHumanId)
          : filter === "assignedToMe"
            ? eq(issues.assigneeHumanId, ownHumanId)
            : actor.kind === "agent"
              ? or(isNull(issues.assigneeHumanId), eq(issues.assigneeHumanId, ownHumanId))
              : undefined;

      const eligible = await db.transaction(
        async (tx) => {
          const requireAccess = requireAccessArgs(tx, projectAccessCeiling, projectAccessAtLeast);
          await requireAccess(actor, projectId, ProjectAccessLevel.enum.read, "project_not_found");

          const live = and(
            eq(workSessions.issueId, issues.id),
            eq(workSessions.status, WorkSessionStatus.enum.active),
            gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
          );

          const noOpenBlocker = notExists(
            tx
              .select({ id: issueDependencies.id })
              .from(issueDependencies)
              .innerJoin(blockerIssue, eq(issueDependencies.blockedByIssueId, blockerIssue.id))
              .innerJoin(blockerProject, eq(blockerIssue.projectId, blockerProject.id))
              .where(
                and(
                  eq(issueDependencies.issueId, issues.id),
                  isNull(blockerIssue.deletedAt),
                  isNull(blockerProject.deletedAt),
                  notInArray(blockerIssue.status, ["done", "cancelled"]),
                ),
              ),
          );

          const noOpenDispatch = notExists(
            tx
              .select({ id: runnerDispatches.id })
              .from(runnerDispatches)
              .where(
                and(
                  eq(runnerDispatches.issueId, issues.id),
                  inArray(runnerDispatches.state, ["pending", "active", "uncertain"]),
                ),
              ),
          );

          const conditions = [
            eq(issues.projectId, projectId),
            isNull(issues.deletedAt),
            isNull(projects.deletedAt),
            eq(issues.status, "todo"),
            eq(issues.needsInput, false),
            isNull(workSessions.id),
            noOpenBlocker,
            noOpenDispatch,
          ];
          if (assigneeFilter !== undefined) conditions.push(assigneeFilter);
          // Every requested label must be attached (case-insensitive AND).
          for (const label of wantedLabels(labels)) conditions.push(issueCarriesLabel(tx, label));
          const rows = await tx
            .select({ id: issues.id })
            .from(issues)
            .innerJoin(projects, eq(issues.projectId, projects.id))
            .leftJoin(workSessions, live)
            .where(and(...conditions))
            .orderBy(issues.number);
          return rows.map((row) => row.id);
        },
        { accessMode: "read only" },
      );
      if (eligible.length === 0) return [];
      const ready = new Set(eligible);
      let ordered: Issue[];
      try {
        ordered = (await listIssues(actor, projectId)).filter((issue) => ready.has(issue.id));
      } catch (error) {
        // Access can be revoked after the check above and before this second read.
        // listIssues reports that as a ProjectsError; express it as a SessionsError
        // so the REST and MCP adapters turn it into a Problem instead of a 500.
        if (error instanceof ProjectsError) {
          if (error.kind === "project_not_found") throw new SessionsError("project_not_found");
          if (error.kind === "insufficient_project_access") {
            throw new SessionsError("insufficient_access");
          }
        }
        throw error;
      }

      ordered.sort((a, b) => Number(assignedToActor(b, actor)) - Number(assignedToActor(a, actor)));
      return ordered;
    },

    async sweep() {
      // Discovery is read-only and bounded; each issue is then settled in its own small
      // transaction so one bad issue cannot roll back the whole sweep. Issues are visited
      // in ascending id order, matching the global projects->issues lock order, and the
      // issue row is locked before either transition runs.
      const stale = await db.transaction(
        async (tx) => {
          const rows = await tx
            .select({ issueId: workSessions.issueId })
            .from(workSessions)
            .innerJoin(issues, eq(workSessions.issueId, issues.id))
            .innerJoin(projects, eq(issues.projectId, projects.id))
            .where(
              and(
                eq(workSessions.status, WorkSessionStatus.enum.active),
                lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
                isNull(issues.deletedAt),
                isNull(projects.deletedAt),
              ),
            )
            .orderBy(workSessions.issueId)
            .limit(100);
          return [...new Set(rows.map((row) => row.issueId))];
        },
        { accessMode: "read only" },
      );
      const dueDispatches = await findDueDispatchIssueIds(undefined, 100);
      const due = await dueQuestionIssueIds();
      const issueIds = [...new Set([...stale, ...dueDispatches, ...due])].toSorted();
      for (const issueId of issueIds) {
        try {
          await db.transaction(async (tx) => {
            await lockIssue(tx, issueId);
            // A 1-hour require_human question pause releases the claim itself; running the
            // deadline first avoids a spurious issue_session_expired for that clean pause.
            await checkDeadline(tx, issueId);
            await expireStale(tx, issueId, notifyActivity, onActivity, undefined, trackExpired);
          });
          // Settle due dispatches in a separate transaction after deadline/expiry commit
          // so no questions or work_sessions lock is held while locking runner_dispatches
          // -> runner_commands -> dispatch_tokens.
          await settleDueDispatchesCommitted(issueId);
          await flushRollups();
        } catch (error) {
          log?.warn("expiry sweep skipped an issue", {
            issueId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },

    async agentHoldsSession(tx, agentId, workspaceId, issueId) {
      const [row] = await tx
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(
          and(
            eq(workSessions.issueId, issueId),
            eq(workSessions.agentId, agentId),
            eq(workSessions.workspaceId, workspaceId),
            eq(workSessions.purpose, WorkSessionPurpose.enum.implementation),
            eq(workSessions.status, WorkSessionStatus.enum.active),
            gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
          ),
        )
        .limit(1);
      return row !== undefined;
    },

    async issueHasLiveSession(tx, issueId) {
      await expireStale(tx, issueId, notifyActivity, onActivity, undefined, trackExpired);
      return (await findActive(tx, issueId)) !== undefined;
    },
  };
}

function requireActor(actor: WorkActor | null): WorkActor {
  if (actor === null) throw new SessionsError("not_signed_in");
  return actor;
}
