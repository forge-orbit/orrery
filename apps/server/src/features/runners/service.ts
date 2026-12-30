import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  AckCommandsResponse,
  AgentIdentity,
  AutoClaimResponse,
  CatalogProbeRequest,
  CatalogProbeResponse,
  CreateDeviceCodeRequest,
  CreateDispatchRequest,
  DeviceCodeResponse,
  Dispatch,
  DispatchAcceptance,
  DispatchOptions,
  ExchangeDeviceCodeRequest,
  IssueResolveRequest,
  IssueResolveResponse,
  ReadyWorkFilter,
  FleetRunner,
  FleetRunnerHost,
  HeartbeatRequest,
  ConfirmReviewPreflightRequest,
  CreateReviewPreflightRequest,
  ConfirmFixCommitPreflightRequest,
  CreateFixCommitPreflightRequest,
  FixCommitConfirmation,
  FixCommitPreflight,
  FixCommitPreflightResultRequest,
  FixCommitPreflightRunnerOption,
  FixCommitPreflightStateResponse,
  QueueFixRequest,
  ReviewEligibilityReasonDetail,
  ReviewInstructionContext,
  ReviewPreflight,
  ReviewPreflightOpenVisit,
  ReviewPreflightResultRequest,
  ReviewPreflightRunnerOption,
  ReviewPreflightStateResponse,
  ReviewTargetConfirmation,
  RefuseDispatchRequest,
} from "@orrery/contract";
import {
  EMPTY_HARNESS_CATALOG,
  HarnessCatalog,
  mergeHarnessCatalog,
  stripHarnessCatalogReviewSupport,
  pinnedCommitPreflightEligibility,
  REVIEW_PREFLIGHT_MAX_FILES,
  reviewExpectationMatches,
  reviewInspectionEligibility,
  reviewVerificationEligibility,
  RUNNER_TARGETS_MAX_AGENTS,
  RUNNER_TARGETS_MAX_PROJECTS,
  RUNNER_TARGETS_MAX_WORKSPACES,
} from "@orrery/contract";
import type {
  HostCredentialResponse,
  ProjectAccessLevel,
  ReconnectRequest,
  ReconnectResponse,
  RegisterRunnerRequest,
  ResolveUncertainRequest,
  Runner,
  RunnerCommandsResponse,
  RunnerDispatchRequest,
  RunnerHost,
  RunnerPresence,
  RunnerTargetsResponse,
  StreamBatchRequest,
  StreamBatchResponse,
  StreamResponse,
  WorkSession,
  WorkspaceRunnersFleet,
} from "@orrery/contract";
import {
  ReviewMode,
  ReviewCheckId,
  ReviewRunnerCheckReportRequest,
  RunnerCommand,
  SessionDiagnostic,
  Sha256Hex,
  QueueFixResult,
  StreamChunk,
  WorkSessionPurpose,
  WorkSessionStatus,
  type DispatchCredentialRole,
  type DispatchFixCommand,
  type ReviewCheckOutcome,
  type ReviewCheckRunSummary,
  type ReviewReportStatus,
  type ReviewRunnerCheckReport,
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
  lt,
  lte,
  ne,
  not,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  agents,
  dispatchTokens,
  fixCommitConfirmations,
  fixCommitPreflights,
  fixDispatchLinks,
  fixQueueOperations,
  humans,
  issueComments,
  issueDependencies,
  issueLabels,
  issueRequirementsRevisions,
  issueReviewHandoffs,
  issueReviewVisits,
  issues,
  projectActivity,
  projectLabels,
  projects,
  reviewAttemptContexts,
  reviewPreflightConfirmations,
  reviewPreflights,
  reviewCheckReports,
  reviewReports,
  runnerCommands,
  runnerDeviceCodeAttempts,
  runnerDeviceCodes,
  runnerDispatches,
  runnerHosts,
  runners,
  runs,
  storedObjects,
  workSessionActivities,
  workSessionStreamChunks,
  workSessions,
  workspaces,
  workspaceMemberships,
} from "../../db/schema.ts";
import type { DbTransaction, Sql } from "../../platform/db.ts";
import { uniqueConstraintName } from "../../platform/errors.ts";
import type { Logger } from "../../platform/log.ts";
import { lockRows, sortedLockIds } from "../../platform/locks.ts";
import { discardObject, isDeleted } from "../../platform/object-sweep.ts";
import type { ObjectStore } from "../../platform/storage.ts";
import { tokenHash } from "../../platform/tokens.ts";
import type { SessionAccount, SessionReader } from "../accounts/index.ts";
import { newDispatchToken } from "../agents/index.ts";
import type { AttachmentSeams } from "../attachments/index.ts";
import { extractMentionHandles, type NotifyActivity } from "../notifications/index.ts";
import { closeReviewVisit, issueBoardOrder } from "../projects/index.ts";
import { toRun } from "../runs/index.ts";
import type { EnqueueWebhookActivity } from "../webhooks/index.ts";
import {
  dispatchDueCondition,
  issueCarriesLabel,
  loadReviewReportStatus,
  reviewTerminationReasonForSession,
  settleDispatchesWithoutLiveSession,
  settleReviewAttempt,
  SessionsError,
  toSession,
  wantedLabels,
  type ClaimWorkSessionInput,
} from "../work-sessions/index.ts";
import { createCommandNotifier } from "./notifier.ts";
import { runnerPresenceSql } from "./presence.ts";
import {
  assessFixCommitExecutionOptions,
  assessFixCommitIssueEligibility,
  assessFixCommitRunnerEligibility,
  expectedReviewMatches,
  fixCommitEligibilityDetail,
  fixCommitPreflightFailureMessage,
  fixCommitRunnerFailureCode,
  loadFixCommitCandidates,
  normalizeExecutionOptions,
  readCurrentExpectedReviewAttempt,
  validateFixCommitConfirmation,
  type FixCommitEligibilityAssessment,
} from "./fix-commit-preflight.ts";
import {
  assessReviewIssueEligibility,
  assessReviewRunnerEligibility,
  eligibilityDetail,
  loadReviewIssueForHuman,
  loadReviewRunner,
  reviewPreflightFailureMessage,
  reviewRunnerFailureCode,
  validateReviewConfirmation,
  type ReviewEligibilityAssessment,
} from "./review-preflight.ts";
import {
  canAcceptDispatch,
  canApproveDeviceCode,
  canPreviewDeviceCode,
  dispatchTarget,
  effectiveDeviceCodeState,
} from "./state-machine.ts";
import {
  allocateCommandSeqs,
  cancelDispatchesForRunners,
  enqueueCancelForDispatch,
  enqueueRunnerCommand,
  insertRunnerCommand,
  lockDispatchRows,
  readCommandSeqs,
  type SeqAllocator,
} from "./outbox.ts";
import { endReviewSessionsForProject, endReviewSessionsForRunners } from "./review-interruption.ts";
import { loadReviewInstructionContext } from "./review-instructions.ts";
import {
  computeAckedSeq,
  DISPATCH_UNCERTAIN_AFTER_SECONDS,
  latestPlanSnapshot,
  MAX_STREAM_BATCHES_PER_WINDOW,
  mergeChunks,
  milestonesFor,
  parseJsonl,
  sha256Of,
  STREAM_CONTENT_TYPE,
  STREAM_MILESTONE_COALESCE_SECONDS,
  STREAM_WINDOW_SECONDS,
  streamObjectKey,
  toJsonl,
} from "./stream.ts";

const HOST_CREDENTIAL_PREFIX = "orr_rh_";
const DEVICE_CODE_PREFIX = "orr_dc_";
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_FAILED_USER_CODE_ATTEMPTS = 5;
const MAX_FAILED_VERIFIER_ATTEMPTS = 5;

export { RUNNER_ONLINE_WINDOW_SECONDS, runnerPresenceSql } from "./presence.ts";

/** On-demand probes are short-lived and rate limited per runner/harness/model (#242). */
export const PROBE_COOLDOWN_SECONDS = 30;
export const PROBE_COMMAND_TTL_SECONDS = 30;

/** Alias for the blocker side of `issue_dependencies` in readiness queries. */
const blockerIssue = alias(issues, "blocker_issue");
const blockerProject = alias(projects, "blocker_project");

export type RunnersErrorKind =
  | "not_signed_in"
  | "device_code_invalid"
  | "device_code_expired"
  | "device_code_pending"
  | "device_code_used"
  | "invalid_verifier"
  | "too_many_attempts"
  | "device_code_rate_limited"
  | "invalid_credential"
  | "runner_revoked"
  | "slot_count_invalid"
  | "workspace_not_found"
  | "project_not_found"
  | "host_not_found"
  | "runner_not_found"
  | "agent_not_found"
  | "no_default_agent"
  | "issue_not_found"
  | "issue_ambiguous"
  | "runner_forbidden"
  | "runner_unavailable"
  | "runner_not_for_issue"
  | "harness_unavailable"
  | "catalog_too_large"
  | "insufficient_dispatch_access"
  | "dispatch_not_found"
  | "dispatch_not_pending"
  | "dispatch_uncertain"
  | "dispatch_not_uncertain"
  | "issue_not_claimable"
  | "issue_not_dispatchable"
  | "targets_too_large"
  | "stream_unavailable"
  | "stream_attempt_mismatch"
  | "stream_batch_out_of_range"
  | "stream_batch_too_large"
  | "stream_rate_limited"
  | "stream_rollup_failed"
  | "probe_rate_limited"
  | "review_unavailable"
  | "review_not_eligible"
  | "review_capability_unsupported"
  | "review_verification_unavailable"
  | "review_verification_unsupported"
  | "review_verification_unverified"
  | "review_verification_mode_unsupported"
  | "review_check_required"
  | "review_check_not_allowed"
  | "review_catalog_changed"
  | "review_target_unavailable"
  | "review_preflight_not_found"
  | "review_preflight_pending"
  | "review_preflight_failed"
  | "review_preflight_conflict"
  | "review_target_mismatch"
  | "review_confirmation_obsolete"
  | "review_confirmation_required"
  | "review_evidence_not_allowed"
  | "review_evidence_conflict"
  | "review_completion_forbidden"
  | "send_back_redispatch_unavailable"
  | "fix_commit_not_eligible"
  | "pinned_commit_capability_unsupported"
  | "fix_commit_target_unavailable"
  | "fix_commit_preflight_not_found"
  | "fix_commit_preflight_pending"
  | "fix_commit_preflight_failed"
  | "fix_commit_preflight_conflict"
  | "fix_commit_target_mismatch"
  | "fix_commit_confirmation_obsolete"
  | "fix_commit_confirmation_forbidden"
  | "fix_queue_operation_conflict"
  | "review_attempt_active";

const messages: Record<RunnersErrorKind, string> = {
  not_signed_in: "Sign in to approve a Runner host.",
  device_code_invalid: "No pending device code has that user code.",
  device_code_expired: "This device code has expired. Start a new login.",
  device_code_pending: "The device code has not been approved in the browser yet.",
  device_code_used: "This device code has already been exchanged.",
  invalid_verifier: "The device verifier does not match this enrollment.",
  too_many_attempts: "Too many failed verifier attempts. Start a new login.",
  device_code_rate_limited: "Too many incorrect user codes. Try again in ten minutes.",
  invalid_credential: "The Runner host credential is invalid or was revoked.",
  runner_revoked: "This Runner was revoked or lost workspace access. Stop local operation.",
  slot_count_invalid: "activeSlotCount must not exceed the Runner's maxConcurrency.",
  workspace_not_found: "No such workspace is accessible to you.",
  project_not_found: "No such project exists in this workspace.",
  host_not_found: "No such Runner host belongs to you.",
  runner_not_found: "No such Runner exists.",
  agent_not_found: "That Agent is not owned by the Runner host's human.",
  no_default_agent: "The host owner has no Agent to run as by default.",
  issue_not_found: "No such issue is accessible to you.",
  issue_ambiguous: "The issue key matches more than one workspace. Pass --workspace to choose one.",
  runner_forbidden: "Only the human who owns this Runner host may dispatch to it.",
  runner_unavailable: "This Runner is offline or has no free slot.",
  runner_not_for_issue: "This Runner is not registered for the issue's project.",
  harness_unavailable: "This Runner does not have the requested Harness.",
  catalog_too_large: "The published Harness catalog exceeds the 256 KiB limit.",
  insufficient_dispatch_access: "The Runner host owner needs Contribute access to dispatch here.",
  dispatch_not_found: "No such pending Dispatch exists for this Runner.",
  dispatch_not_pending: "This Dispatch was already accepted or ended.",
  dispatch_uncertain: "An uncertain Dispatch must be resolved by a human before re-dispatch.",
  dispatch_not_uncertain: "Only an uncertain Dispatch can be resolved this way.",
  issue_not_claimable: "This issue is not claimable by the selected Agent.",
  issue_not_dispatchable: "The claim could not be made for this Dispatch.",
  targets_too_large:
    "Too many workspaces, projects or agents to list. Pass explicit workspace, project and agent UUIDs instead.",
  stream_unavailable: "Object storage is not configured for stream rollup.",
  stream_attempt_mismatch: "The stream batch does not belong to the active dispatch attempt.",
  stream_batch_out_of_range: "A chunk seq lies outside the declared fromSeq..toSeq window.",
  stream_batch_too_large: "The stream batch contains too many sequences.",
  stream_rate_limited: "Too many stream batches; retry after the indicated interval.",
  stream_rollup_failed: "The stream rollup expired before its blob could be activated.",
  probe_rate_limited:
    "This catalog probe was requested too recently; retry after the indicated interval.",
  review_unavailable:
    "Review delegation is not enabled on this installation until every serving instance enforces it.",
  review_not_eligible: "This issue is not eligible for a review comparison.",
  review_capability_unsupported:
    "The selected Runner does not support the requested review capability.",
  review_verification_unavailable:
    "Review verification is not enabled on this installation until every serving instance passes its check-isolation release checks.",
  review_verification_unsupported:
    "The selected Runner does not support isolated verification on this Harness.",
  review_verification_unverified:
    "This Runner host has not proved that its check sandbox is isolated, so verification stays unavailable.",
  review_verification_mode_unsupported:
    "The selected Runner does not advertise the requested verification mode.",
  review_check_required: "Choose at least one approved check before delegating verification.",
  review_check_not_allowed:
    "The selected Runner does not have every chosen check in its approved set.",
  review_catalog_changed:
    "The Runner's owner-approved check declarations or limits changed since you confirmed them; select the exact checks again.",
  review_target_unavailable:
    "No captured handoff comparison is available for this Review visit; choose two revisions manually.",
  review_preflight_not_found: "No such review comparison preflight is accessible.",
  review_preflight_pending: "The Runner is still resolving this review comparison.",
  review_preflight_failed: "The Runner could not resolve this review comparison.",
  review_preflight_conflict: "This review preflight already settled with a different result.",
  review_target_mismatch: "The confirmation does not match the resolved commit pair or Runner.",
  review_confirmation_obsolete:
    "This confirmation is obsolete because the Review visit or issue requirements changed.",
  review_confirmation_required:
    "Confirm and select one review comparison before delegating a review.",
  review_evidence_not_allowed:
    "Runner-observed checks can only be reported for a live verification attempt; inspection stays Tests not run.",
  review_evidence_conflict:
    "A different runner-observed check report is already recorded for this attempt.",
  review_completion_forbidden: "A review attempt can only complete by publishing a review report.",
  send_back_redispatch_unavailable:
    "Send back & re-dispatch is not enabled on this installation until every serving instance enforces it.",
  fix_commit_not_eligible: "This issue is not eligible for verifying a fix commit.",
  pinned_commit_capability_unsupported:
    "The selected Runner does not support the requested pinned-commit capability.",
  fix_commit_target_unavailable:
    "That handoff or review report target is not available for this Review visit.",
  fix_commit_preflight_not_found: "No such fix-commit preflight is accessible.",
  fix_commit_preflight_pending: "The Runner is still verifying this fix commit.",
  fix_commit_preflight_failed: "The Runner could not verify this fix commit.",
  fix_commit_preflight_conflict:
    "This fix-commit preflight already settled with a different result.",
  fix_commit_target_mismatch:
    "The confirmation does not match the verified commit, Runner, Agent or execution settings.",
  fix_commit_confirmation_obsolete:
    "This confirmation is obsolete because the Review visit, requirements, open review attempt or Runner Agent changed.",
  fix_commit_confirmation_forbidden: "This fix-commit confirmation belongs to another human.",
  fix_queue_operation_conflict:
    "This operation ID was already used with a different confirmation, feedback or instructions.",
  review_attempt_active:
    "This issue has an open review attempt. Wait for it to finish or use Send back without re-dispatch.",
};

export class RunnersError extends Error {
  readonly kind: RunnersErrorKind;
  /** Whole seconds for a 429 Retry-After header; only set for backpressure. */
  readonly retryAfter: number | undefined;
  /** Optional human-readable detail, e.g. the workspaces matching an issue key. */
  readonly detail: string | undefined;

  constructor(kind: RunnersErrorKind, retryAfter?: number, detail?: string) {
    super(messages[kind]);
    this.name = "RunnersError";
    this.kind = kind;
    this.retryAfter = retryAfter;
    this.detail = detail;
  }
}

export type ProjectAccessCeiling = (
  tx: DbTransaction,
  workspaceId: string,
  humanId: string,
  projectIds: readonly string[],
) => Promise<Map<string, ProjectAccessLevel | null>>;

export type ProjectAccessAtLeast = (
  actual: ProjectAccessLevel,
  required: ProjectAccessLevel,
) => boolean;

export type ClaimWorkSession = (
  tx: DbTransaction,
  identity: AgentIdentity,
  input: ClaimWorkSessionInput,
) => Promise<WorkSession>;

export interface RunnersDeps {
  db: PostgresJsDatabase;
  /** Raw client for the dedicated LISTEN connection; optional for thin tests. */
  sql?: Sql | undefined;
  /** Needed for ObjectStore stream rollup; optional for thin outbox/enrollment tests. */
  store?: ObjectStore | undefined;
  /** Lets the feature clear its #199 background ticks inside service.close(). */
  onClose?: (() => void) | undefined;
  log?: Logger | undefined;
  sessionReader: SessionReader;
  publicUrl: string;
  projectAccessCeiling: ProjectAccessCeiling;
  projectAccessAtLeast: ProjectAccessAtLeast;
  claimWorkSession: ClaimWorkSession;
  hasDueQuestion?: ((tx: DbTransaction, issueId: string) => Promise<boolean>) | undefined;
  evaluateQuestionDeadline?: ((tx: DbTransaction, issueId: string) => Promise<void>) | undefined;
  notifyActivity?: NotifyActivity | undefined;
  onActivity?: EnqueueWebhookActivity | undefined;
  /**
   * #408: integration-only opt-in for the private Review acceptance path.
   * Production never sets it, so public review delegation stays closed; the
   * live-runner fixture is the only caller that enables it for legacy seeds.
   */
  integrationReviewAttempts?: boolean | undefined;
  /** #411: production rollout guard for delegated Review inspection (ORRERY_REVIEW_INSPECTION). */
  reviewInspectionEnabled?: boolean | undefined;
  /** #417: separate production rollout guard for isolated verification (ORRERY_REVIEW_VERIFICATION). */
  reviewVerificationEnabled?: boolean | undefined;
  /** #438/#442: separate production rollout guard for send-back & re-dispatch (ORRERY_SEND_BACK_REDISPATCH). */
  sendBackRedispatchEnabled?: boolean | undefined;
  /** #445: sync attachment references for the feedback comment written in the queue-fix transaction. */
  attachmentSeams?: AttachmentSeams | undefined;
}

const randomUserCode = () => {
  let code = "";
  for (let i = 0; i < 8; i += 1) {
    if (i === 4) code += "-";
    const index = randomBytes(1)[0]! % USER_CODE_ALPHABET.length;
    code += USER_CODE_ALPHABET[index];
  }
  return code;
};

function requireAccount(account: SessionAccount | null): SessionAccount {
  if (account === null) throw new RunnersError("not_signed_in");
  return account;
}

const hasAccess = (
  level: ProjectAccessLevel | null | undefined,
  required: ProjectAccessLevel,
  atLeast: ProjectAccessAtLeast,
) => level !== null && level !== undefined && atLeast(level, required);

const runnerFields = {
  id: runners.id,
  hostId: runners.hostId,
  workspaceId: runners.workspaceId,
  projectId: runners.projectId,
  agentId: runners.agentId,
  displayName: runners.displayName,
  repoFingerprint: runners.repoFingerprint,
  capabilities: runners.capabilities,
  harnessCatalog: runners.harnessCatalog,
  maxConcurrency: runners.maxConcurrency,
  activeSlotCount: runners.activeSlotCount,
  lastSeenAt: runners.lastSeenAt,
  disconnectedAt: runners.disconnectedAt,
  revokedAt: runners.revokedAt,
  createdAt: runners.createdAt,
  presence: runnerPresenceSql,
};

type RunnerRow = {
  id: string;
  hostId: string;
  workspaceId: string;
  projectId: string;
  agentId: string;
  displayName: string;
  repoFingerprint: string;
  capabilities: string[];
  harnessCatalog: HarnessCatalog;
  maxConcurrency: number;
  activeSlotCount: number;
  lastSeenAt: Date;
  disconnectedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  presence: RunnerPresence;
};

const toRunnerResponse = (row: RunnerRow): Runner => ({
  id: row.id,
  hostId: row.hostId,
  workspaceId: row.workspaceId,
  projectId: row.projectId,
  agentId: row.agentId,
  displayName: row.displayName,
  repoFingerprint: row.repoFingerprint,
  capabilities: row.capabilities,
  harnessCatalog: row.harnessCatalog,
  maxConcurrency: row.maxConcurrency,
  activeSlotCount: row.activeSlotCount,
  lastSeenAt: row.lastSeenAt.toISOString(),
  disconnectedAt: row.disconnectedAt?.toISOString() ?? null,
  revokedAt: row.revokedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  presence: row.presence,
});

const toHostResponse = (row: {
  id: string;
  humanId: string;
  displayName: string;
  platform: string;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}): RunnerHost => ({
  id: row.id,
  humanId: row.humanId,
  displayName: row.displayName,
  platform: row.platform,
  lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
  revokedAt: row.revokedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
});

/** An empty catalog is the merge identity for Runners without one yet. */
const EMPTY_CATALOG: HarnessCatalog = EMPTY_HARNESS_CATALOG;

/** One validation boundary for every catalog that reaches the database. */
const MAX_CATALOG_BYTES = 256 * 1024;
function validatedCatalog(value: unknown): HarnessCatalog {
  const parsed = HarnessCatalog.parse(value);
  if (Buffer.byteLength(JSON.stringify(parsed), "utf8") > MAX_CATALOG_BYTES) {
    throw new RunnersError("catalog_too_large");
  }
  return parsed;
}

async function joinRunner(tx: DbTransaction, runnerId: string) {
  const [row] = await tx
    .select(runnerFields)
    .from(runners)
    .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
    .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
    .where(eq(runners.id, runnerId));
  return row;
}

async function readHostByCredential(
  tx: DbTransaction,
  credential: string | undefined,
  allowRevoked = false,
) {
  if (credential === undefined || !credential.startsWith(HOST_CREDENTIAL_PREFIX)) {
    throw new RunnersError("invalid_credential");
  }
  const [host] = await tx
    .select({ host: runnerHosts, humanId: humans.id, deactivatedAt: humans.deactivatedAt })
    .from(runnerHosts)
    .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
    .where(
      and(
        eq(runnerHosts.credentialHash, tokenHash(credential)),
        allowRevoked ? undefined : isNull(runnerHosts.revokedAt),
      ),
    );
  if (host === undefined || host.deactivatedAt !== null)
    throw new RunnersError("invalid_credential");
  return host;
}

async function canSeeWorkspace(
  tx: DbTransaction,
  workspaceId: string,
  humanId: string,
): Promise<boolean> {
  const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, workspaceId));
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
    );
  return membership !== undefined;
}

/**
 * Live host-credential authentication for runner-host endpoints: revocation,
 * human deactivation, workspace membership and the project access ceiling are
 * all checked inside the caller's transaction (DB time, never a cached grant).
 */
async function authenticateHostRunnerForDeps(
  deps: RunnersDeps,
  tx: DbTransaction,
  credential: string | undefined,
  runnerId: string,
  lock = true,
  minLevel: ProjectAccessLevel = "read",
) {
  const host = await readHostByCredential(tx, credential);
  const query = tx.select().from(runners).where(eq(runners.id, runnerId)).limit(1);
  const [runner] = lock ? await lockRows(tx, query, runners, { strength: "update" }) : await query;
  if (runner === undefined || runner.hostId !== host.host.id) {
    throw new RunnersError("runner_not_found");
  }
  if (runner.revokedAt !== null) throw new RunnersError("runner_revoked");
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, runner.projectId), isNull(projects.deletedAt)))
    .limit(1);
  if (project === undefined) throw new RunnersError("runner_revoked");
  if (!(await canSeeWorkspace(tx, runner.workspaceId, host.humanId))) {
    throw new RunnersError("runner_revoked");
  }
  const ceiling = await deps.projectAccessCeiling(tx, runner.workspaceId, host.humanId, [
    runner.projectId,
  ]);
  const level = ceiling.get(runner.projectId);
  if (!hasAccess(level, minLevel, deps.projectAccessAtLeast)) {
    throw new RunnersError("runner_revoked");
  }
  return { host, runner, level };
}

/** DB-time expiry flag shared by every device-code read/write decision. */
const dispatchBaseFields = {
  id: runnerDispatches.id,
  runnerId: runnerDispatches.runnerId,
  workspaceId: runnerDispatches.workspaceId,
  projectId: runnerDispatches.projectId,
  issueId: runnerDispatches.issueId,
  requestedByHumanId: runnerDispatches.requestedByHumanId,
  agentId: runnerDispatches.agentId,
  dispatchAttemptId: runnerDispatches.dispatchAttemptId,
  state: runnerDispatches.state,
  purpose: runnerDispatches.purpose,
  prompt: runnerDispatches.prompt,
  harness: runnerDispatches.harness,
  model: runnerDispatches.model,
  effort: runnerDispatches.effort,
  runId: runnerDispatches.runId,
  workSessionId: runnerDispatches.workSessionId,
  lastUpSeq: runnerDispatches.lastUpSeq,
  lastDownSeq: runnerDispatches.lastDownSeq,
  branchName: runnerDispatches.branchName,
  dirtyWorktree: runnerDispatches.dirtyWorktree,
  createdAt: runnerDispatches.createdAt,
  acceptedAt: runnerDispatches.acceptedAt,
  endedAt: runnerDispatches.endedAt,
};

const dispatchFields = { ...dispatchBaseFields, hostId: runnerHosts.id };

type DispatchRow = {
  id: string;
  runnerId: string;
  hostId: string;
  workspaceId: string;
  projectId: string;
  issueId: string;
  requestedByHumanId: string;
  agentId: string;
  dispatchAttemptId: string;
  state: Dispatch["state"];
  purpose: Dispatch["purpose"];
  prompt: string | null;
  harness: string | null;
  model: string | null;
  effort: string | null;
  runId: string | null;
  workSessionId: string | null;
  lastUpSeq: number;
  lastDownSeq: number;
  branchName: string | null;
  dirtyWorktree: boolean;
  createdAt: Date;
  acceptedAt: Date | null;
  endedAt: Date | null;
};

const toDispatch = (row: DispatchRow): Dispatch => ({
  id: row.id,
  runnerId: row.runnerId,
  hostId: row.hostId,
  workspaceId: row.workspaceId,
  projectId: row.projectId,
  issueId: row.issueId,
  requestedByHumanId: row.requestedByHumanId,
  agentId: row.agentId,
  dispatchAttemptId: row.dispatchAttemptId,
  state: row.state,
  purpose: row.purpose,
  prompt: row.prompt,
  harness: row.harness,
  model: row.model,
  effort: row.effort,
  runId: row.runId,
  workSessionId: row.workSessionId,
  lastUpSeq: row.lastUpSeq,
  lastDownSeq: row.lastDownSeq,
  branchName: row.branchName,
  dirtyWorktree: row.dirtyWorktree,
  createdAt: row.createdAt.toISOString(),
  acceptedAt: row.acceptedAt?.toISOString() ?? null,
  endedAt: row.endedAt?.toISOString() ?? null,
});

const readDispatch = async (tx: DbTransaction, dispatchId: string) => {
  const [row] = await tx
    .select(dispatchFields)
    .from(runnerDispatches)
    .innerJoin(runners, eq(runnerDispatches.runnerId, runners.id))
    .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
    .innerJoin(projects, eq(runnerDispatches.projectId, projects.id))
    .innerJoin(issues, eq(runnerDispatches.issueId, issues.id))
    .where(
      and(eq(runnerDispatches.id, dispatchId), isNull(projects.deletedAt), isNull(issues.purgedAt)),
    )
    .limit(1);
  if (row === undefined) throw new RunnersError("dispatch_not_found");
  return row;
};

export interface EndDispatchesOptions {
  notifyActivity?: NotifyActivity | undefined;
  onActivity?: EnqueueWebhookActivity | undefined;
}

const openDispatchStates = ["pending", "active", "uncertain"] as const;

/**
 * A dispatch whose work session is no longer live is no longer "Running" in
 * the UI, even if no explicit end command arrived: derive the settled state
 * from the session in database time and persist it. Also settle any pending
 * dispatch whose outbox command has expired in database time so it never
 * permanently blocks auto-claim or leaks a concurrency slot.
 */
async function endDispatchesWithoutLiveSession(
  tx: DbTransaction,
  where: SQL | undefined,
  options: EndDispatchesOptions = {},
): Promise<void> {
  await settleDispatchesWithoutLiveSession(tx, where, {
    notifyActivity: options.notifyActivity,
    onActivity: options.onActivity,
  });
}

/**
 * Retire work whose lease lapsed in database time before assessing review
 * eligibility. Review leases leave the issue in Review; only dispatches
 * without a live session are ended, never an uncertain attempt.
 */
async function retireExpiredWorkForIssue(
  tx: DbTransaction,
  issueId: string,
  options: EndDispatchesOptions = {},
): Promise<void> {
  // End dispatches and revoke their tokens first: runner_dispatches and
  // dispatch_tokens precede work_sessions in the canonical lock order.
  await endDispatchesWithoutLiveSession(tx, eq(runnerDispatches.issueId, issueId), options);
  const expired = await lockRows(
    tx,
    tx
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(
        and(
          eq(workSessions.issueId, issueId),
          eq(workSessions.status, WorkSessionStatus.enum.active),
          lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
        ),
      ),
    workSessions,
    { strength: "update" },
  );
  if (expired.length === 0) return;
  await tx
    .update(workSessions)
    .set({
      status: WorkSessionStatus.enum.expired,
      endedAt: sql`statement_timestamp()`,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      inArray(
        workSessions.id,
        expired.map((row) => row.id),
      ),
    );
}

/**
 * #445: purge scrubs copied fix feedback from queued Dispatch commands so no
 * feedback or retry metadata survives beyond the issue lifecycle. Callers
 * already hold the issue rows in the purge transaction.
 */
export async function scrubFixFeedbackForIssues(
  tx: DbTransaction,
  issueIds: readonly string[],
): Promise<void> {
  if (issueIds.length === 0) return;
  const fixPattern = or(
    sql`${runnerCommands.payload} ? 'feedback'`,
    sql`${runnerCommands.payload} ? 'fix'`,
  );
  const candidates = await tx
    .select({
      dispatchId: runnerDispatches.id,
      runnerId: runnerDispatches.runnerId,
      commandId: runnerCommands.id,
    })
    .from(runnerDispatches)
    .innerJoin(runnerCommands, eq(runnerCommands.dispatchId, runnerDispatches.id))
    .where(and(inArray(runnerDispatches.issueId, [...issueIds]), fixPattern));
  if (candidates.length === 0) return;
  const runnerIds = sortedLockIds([...new Set(candidates.map((row) => row.runnerId))]);
  const dispatchIds = sortedLockIds([...new Set(candidates.map((row) => row.dispatchId))]);
  const commandIds = sortedLockIds([...new Set(candidates.map((row) => row.commandId))]);
  await lockRows(
    tx,
    tx.select({ id: runners.id }).from(runners).where(inArray(runners.id, runnerIds)),
    runners,
    { strength: "update" },
  );
  await lockRows(
    tx,
    tx
      .select({ id: runnerDispatches.id })
      .from(runnerDispatches)
      .where(inArray(runnerDispatches.id, dispatchIds)),
    runnerDispatches,
    { strength: "update" },
  );
  await lockRows(
    tx,
    tx
      .select({ dispatchId: fixDispatchLinks.dispatchId })
      .from(fixDispatchLinks)
      .where(inArray(fixDispatchLinks.issueId, [...issueIds]))
      .orderBy(asc(fixDispatchLinks.dispatchId)),
    fixDispatchLinks,
    { strength: "update", orderById: false },
  );
  await lockRows(
    tx,
    tx
      .select({ operationId: fixQueueOperations.operationId })
      .from(fixQueueOperations)
      .where(inArray(fixQueueOperations.issueId, [...issueIds]))
      .orderBy(
        asc(fixQueueOperations.humanId),
        asc(fixQueueOperations.issueId),
        asc(fixQueueOperations.operationId),
      ),
    fixQueueOperations,
    { strength: "update", orderById: false },
  );
  await lockRows(
    tx,
    tx
      .select({ id: runnerCommands.id })
      .from(runnerCommands)
      .where(inArray(runnerCommands.id, commandIds)),
    runnerCommands,
    { strength: "update" },
  );
  await tx
    .update(runnerDispatches)
    .set({ prompt: null })
    .where(inArray(runnerDispatches.id, dispatchIds));
  await tx
    .update(runnerDispatches)
    .set({
      state: "ended",
      endedAt: sql`statement_timestamp()`,
      needsHumanResolution: false,
    })
    .where(and(inArray(runnerDispatches.id, dispatchIds), eq(runnerDispatches.state, "pending")));
  await tx
    .update(runnerCommands)
    .set({
      payload: sql`${runnerCommands.payload} - 'feedback' - 'fix' - 'prompt'`,
      ackedAt: sql`coalesce(${runnerCommands.ackedAt}, statement_timestamp())`,
    })
    .where(inArray(runnerCommands.id, commandIds));
}

/**
 * #445: restore re-arms undelivered pending fix dispatch commands hidden while
 * the issue was in Trash. Re-sequencing above the Runner's prior cursor keeps
 * the command deliverable even when later commands advanced that cursor; the
 * caller already holds the restored issue row lock.
 */
export async function restoreFixDispatchCommandsForIssues(
  tx: DbTransaction,
  issueIds: readonly string[],
): Promise<void> {
  if (issueIds.length === 0) return;
  const pendingFixCommandIds = new Set<string>();
  const pendingFixCommands = () =>
    tx
      .select({
        commandId: runnerCommands.id,
        dispatchId: runnerDispatches.id,
        runnerId: runnerDispatches.runnerId,
      })
      .from(runnerCommands)
      .innerJoin(runnerDispatches, eq(runnerDispatches.id, runnerCommands.dispatchId))
      .where(
        and(
          inArray(runnerDispatches.issueId, [...issueIds]),
          eq(runnerDispatches.state, "pending"),
          eq(runnerCommands.kind, "dispatch"),
          isNull(runnerCommands.ackedAt),
          gt(runnerCommands.expiresAt, sql`statement_timestamp()`),
          sql`${runnerCommands.payload} ? 'feedback'`,
          pendingFixCommandIds.size === 0
            ? undefined
            : inArray(runnerCommands.id, sortedLockIds([...pendingFixCommandIds])),
        ),
      );
  const probe = await pendingFixCommands();
  if (probe.length === 0) return;
  const seqs = await allocateCommandSeqs(
    tx,
    sortedLockIds([...new Set(probe.map((row) => row.runnerId))]),
  );
  for (const row of probe) pendingFixCommandIds.add(row.commandId);
  const targets = await pendingFixCommands();
  if (targets.length === 0) return;
  await lockDispatchRows(tx, sortedLockIds([...new Set(targets.map((row) => row.dispatchId))]));
  await lockRows(
    tx,
    tx
      .select({ id: runnerCommands.id })
      .from(runnerCommands)
      .where(inArray(runnerCommands.id, sortedLockIds(targets.map((row) => row.commandId)))),
    runnerCommands,
    { strength: "update" },
  );
  const locked = await pendingFixCommands();
  if (locked.length === 0) return;
  const runnerIds = new Set<string>();
  for (const row of locked) {
    const seq = seqs.next(row.runnerId);
    await tx.update(runnerCommands).set({ seq }).where(eq(runnerCommands.id, row.commandId));
    await tx
      .update(runnerDispatches)
      .set({ lastDownSeq: sql`greatest(${runnerDispatches.lastDownSeq}, ${seq})` })
      .where(eq(runnerDispatches.id, row.dispatchId));
    runnerIds.add(row.runnerId);
  }
  for (const runnerId of sortedLockIds([...runnerIds])) {
    await tx.execute(sql`select pg_notify('runner_commands', ${runnerId})`);
  }
}

/**
 * A resolve command is hidden from the poll after its expiry. Settle any such
 * pending preflight as failed in the same transaction so the partial
 * one-pending-preflight index cannot permanently block a retry.
 */
async function expireStaleReviewPreflights(tx: DbTransaction, issueId: string): Promise<void> {
  await tx
    .update(reviewPreflights)
    .set({
      state: "failed",
      failureReason: "command_expired",
      failureSide: null,
      resolvedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        eq(reviewPreflights.issueId, issueId),
        eq(reviewPreflights.state, "pending"),
        sql`exists (
          select 1 from "runner_commands" rc
          where rc."kind" = 'resolve_review_target'
            and rc."payload" ->> 'preflightId' = ${reviewPreflights.id}
            and rc."expires_at" <= statement_timestamp()
        )`,
      ),
    );
}

/**
 * Settle any pending single-commit fix preflight whose resolve command expired
 * so the partial one-pending-preflight index cannot permanently block retries.
 */
async function expireStaleFixCommitPreflights(tx: DbTransaction, issueId: string): Promise<void> {
  await tx
    .update(fixCommitPreflights)
    .set({
      state: "failed",
      failureReason: "command_expired",
      resolvedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        eq(fixCommitPreflights.issueId, issueId),
        eq(fixCommitPreflights.state, "pending"),
        sql`exists (
          select 1 from "runner_commands" rc
          where rc."kind" = 'resolve_fix_commit'
            and rc."payload" ->> 'preflightId' = ${fixCommitPreflights.id}
            and rc."expires_at" <= statement_timestamp()
        )`,
      ),
    );
}

/** The existing claim rules, checked without writing the issue's assignee. */
async function assertIssueDispatchable(
  tx: DbTransaction,
  issueId: string,
  ownerHumanId: string,
): Promise<void> {
  let [issue] = await lockRows(
    tx,
    tx
      .select({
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
  if (issue === undefined) throw new RunnersError("issue_not_found");
  // Retire a lease that lapsed in database time before checking claimability,
  // mirroring the work-session service's lazy expiry.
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
    .returning({ id: workSessions.id });
  if (expired.length > 0) {
    await tx
      .update(issues)
      .set({ status: "todo", updatedAt: sql`statement_timestamp()` })
      .where(and(eq(issues.id, issueId), eq(issues.status, "in_progress")));
    [issue] = await tx
      .select({
        status: issues.status,
        needsInput: issues.needsInput,
        assigneeHumanId: issues.assigneeHumanId,
      })
      .from(issues)
      .innerJoin(projects, eq(issues.projectId, projects.id))
      .where(and(eq(issues.id, issueId), isNull(issues.deletedAt), isNull(projects.deletedAt)))
      .limit(1);
  }
  if (issue === undefined) throw new RunnersError("issue_not_found");
  if (
    issue.status !== "todo" ||
    issue.needsInput ||
    (issue.assigneeHumanId !== null && issue.assigneeHumanId !== ownerHumanId)
  ) {
    throw new RunnersError("issue_not_claimable");
  }
  const [active] = await tx
    .select({ id: workSessions.id })
    .from(workSessions)
    .where(
      and(
        eq(workSessions.issueId, issueId),
        eq(workSessions.status, "active"),
        sql`${workSessions.leaseExpiresAt} > statement_timestamp()`,
      ),
    )
    .limit(1);
  if (active !== undefined) throw new RunnersError("issue_not_claimable");
}

export interface RevokeRunnerOptions {
  notifyActivity?: NotifyActivity | undefined;
  onActivity?: EnqueueWebhookActivity | undefined;
  /** The member-removal cascade already locked the full canonical row union. */
  locksHeld?: boolean | undefined;
}

type RunnerRevocationRowSet = {
  issueIds: readonly string[];
  runnerIds: readonly string[];
  runnerHostIds?: readonly string[];
  dispatchIds: readonly string[];
  commandIds: readonly string[];
  tokenIds: readonly string[];
  workSessionIds: readonly string[];
};

function combinedFilter(conditions: readonly SQL[]): SQL | undefined {
  if (conditions.length === 0) return undefined;
  const first = conditions[0];
  if (conditions.length === 1) return first;
  return or(...conditions);
}

/**
 * Collect every issue, runner, dispatch, command, token, host and Work session
 * row touched by a runner revocation before the caller locks the sorted union.
 */
async function collectRunnerRevocationRows(
  tx: DbTransaction,
  input: {
    runnerIds: readonly string[];
    workspaceId?: string | undefined;
    projectId?: string | undefined;
  },
): Promise<RunnerRevocationRowSet> {
  const initialRunnerIds = sortedLockIds(input.runnerIds);
  const dispatchFilters: SQL[] = [];
  const dispatchPredicate = or(
    inArray(runnerDispatches.state, [...openDispatchStates]),
    eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
    sql`exists (select 1 from ${dispatchTokens} dt where dt.dispatch_id = ${runnerDispatches.id} and dt.revoked_at is null)`,
  );
  if (initialRunnerIds.length > 0) {
    const runnerScoped = and(
      inArray(runnerDispatches.runnerId, initialRunnerIds),
      dispatchPredicate,
    );
    if (runnerScoped !== undefined) dispatchFilters.push(runnerScoped);
  }
  if (input.workspaceId !== undefined && input.projectId !== undefined) {
    const scopeScoped = and(
      eq(runnerDispatches.workspaceId, input.workspaceId),
      eq(runnerDispatches.projectId, input.projectId),
      dispatchPredicate,
    );
    if (scopeScoped !== undefined) dispatchFilters.push(scopeScoped);
  }
  const dispatchFilter = combinedFilter(dispatchFilters);
  const dispatches =
    dispatchFilter === undefined
      ? []
      : await tx
          .select({
            id: runnerDispatches.id,
            issueId: runnerDispatches.issueId,
            runnerId: runnerDispatches.runnerId,
            purpose: runnerDispatches.purpose,
            workSessionId: runnerDispatches.workSessionId,
          })
          .from(runnerDispatches)
          .where(dispatchFilter)
          .orderBy(asc(runnerDispatches.id));

  const dispatchIds = sortedLockIds(dispatches.map((row) => row.id));
  const tokenFilters: SQL[] = [];
  if (initialRunnerIds.length > 0) {
    tokenFilters.push(inArray(dispatchTokens.runnerId, initialRunnerIds));
  }
  if (dispatchIds.length > 0) {
    tokenFilters.push(inArray(dispatchTokens.dispatchId, dispatchIds));
  }
  if (input.workspaceId !== undefined && input.projectId !== undefined) {
    const scopedTokens = and(
      eq(dispatchTokens.workspaceId, input.workspaceId),
      eq(dispatchTokens.projectId, input.projectId),
      isNull(dispatchTokens.revokedAt),
    );
    if (scopedTokens !== undefined) tokenFilters.push(scopedTokens);
  }
  const tokenFilter = combinedFilter(tokenFilters);
  const tokens =
    tokenFilter === undefined
      ? []
      : await tx
          .select({
            id: dispatchTokens.id,
            issueId: dispatchTokens.issueId,
            runnerId: dispatchTokens.runnerId,
            dispatchId: dispatchTokens.dispatchId,
          })
          .from(dispatchTokens)
          .where(tokenFilter);

  const commands =
    dispatchIds.length === 0
      ? []
      : await tx
          .select({ id: runnerCommands.id })
          .from(runnerCommands)
          .where(inArray(runnerCommands.dispatchId, dispatchIds));

  return {
    issueIds: sortedLockIds([
      ...dispatches.map((row) => row.issueId),
      ...tokens.map((row) => row.issueId),
    ]),
    runnerIds: sortedLockIds([
      ...initialRunnerIds,
      ...dispatches.map((row) => row.runnerId),
      ...tokens.map((row) => row.runnerId),
    ]),
    dispatchIds,
    commandIds: sortedLockIds(commands.map((row) => row.id)),
    tokenIds: sortedLockIds(tokens.map((row) => row.id)),
    workSessionIds: sortedLockIds(
      dispatches.flatMap((row) =>
        row.purpose === WorkSessionPurpose.enum.review && row.workSessionId !== null
          ? [row.workSessionId]
          : [],
      ),
    ),
  };
}

/**
 * Lock the complete runner-revocation row union once in canonical table order:
 * issues -> runners -> runner_hosts -> runner_dispatches -> runner_commands ->
 * dispatch_tokens -> work_sessions. Returns the command-sequence allocator
 * already serialized by the runner row locks.
 */
async function lockRunnerRevocationRows(
  tx: DbTransaction,
  sets: RunnerRevocationRowSet,
): Promise<SeqAllocator> {
  const issueIds = sortedLockIds(sets.issueIds);
  if (issueIds.length > 0) {
    await lockRows(
      tx,
      tx.select({ id: issues.id }).from(issues).where(inArray(issues.id, issueIds)),
      issues,
      { strength: "update" },
    );
  }
  const runnerIds = sortedLockIds(sets.runnerIds);
  const seqs = await allocateCommandSeqs(tx, runnerIds);
  const hostIds = sortedLockIds(sets.runnerHostIds ?? []);
  if (hostIds.length > 0) {
    await lockRows(
      tx,
      tx.select({ id: runnerHosts.id }).from(runnerHosts).where(inArray(runnerHosts.id, hostIds)),
      runnerHosts,
      { strength: "update" },
    );
  }
  const dispatchIds = sortedLockIds(sets.dispatchIds);
  if (dispatchIds.length > 0) await lockDispatchRows(tx, dispatchIds);
  const commandIds = sortedLockIds(sets.commandIds);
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
  const tokenIds = sortedLockIds(sets.tokenIds);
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
  const sessionIds = sortedLockIds(sets.workSessionIds);
  if (sessionIds.length > 0) {
    await lockRows(
      tx,
      tx
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(inArray(workSessions.id, sessionIds)),
      workSessions,
      { strength: "update" },
    );
  }
  return seqs;
}

/** Mutate an already-locked runner-revocation row union. */
async function revokeLockedRunners(
  tx: DbTransaction,
  runnerIds: readonly string[],
  reason: string,
  options: RevokeRunnerOptions,
  seqs: SeqAllocator,
): Promise<void> {
  const ids = sortedLockIds(runnerIds);
  if (ids.length === 0) return;
  // Capture the open review attempts under the locks so each still receives
  // durable termination history; an uncertain attempt awaits human resolution.
  const openReview = await tx
    .select({
      dispatchId: runnerDispatches.id,
      issueId: runnerDispatches.issueId,
      runnerId: runnerDispatches.runnerId,
      dispatchAttemptId: runnerDispatches.dispatchAttemptId,
      workSessionId: runnerDispatches.workSessionId,
      agentId: runnerDispatches.agentId,
      state: runnerDispatches.state,
      sessionStatus: workSessions.status,
      sessionLive: sql<
        boolean | null
      >`${workSessions.id} is not null and ${workSessions.status} = 'active' and ${workSessions.leaseExpiresAt} > statement_timestamp()`,
    })
    .from(runnerDispatches)
    .leftJoin(workSessions, eq(workSessions.id, runnerDispatches.workSessionId))
    .where(
      and(
        inArray(runnerDispatches.runnerId, ids),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
        inArray(runnerDispatches.state, [...openDispatchStates]),
        isNull(runnerDispatches.endedAt),
      ),
    )
    .orderBy(asc(runnerDispatches.id));
  for (const row of openReview) {
    if (row.state === "uncertain") continue;
    const terminationReason = reviewTerminationReasonForSession(
      row.sessionStatus === null
        ? null
        : { status: row.sessionStatus, live: row.sessionLive === true },
    );
    await settleReviewAttempt(tx, {
      dispatchId: row.dispatchId,
      issueId: row.issueId,
      workSessionId: row.workSessionId,
      agentId: row.agentId,
      reason: terminationReason,
      priorState: row.state,
      cancel: {
        runnerId: row.runnerId,
        dispatchAttemptId: row.dispatchAttemptId,
        reason,
        enqueueCancel: enqueueCancelForDispatch,
        seqs,
        dispatchLocked: true,
      },
      notify: options.notifyActivity,
      onActivity: options.onActivity,
    });
  }
  // Cancel commands and dispatch settlement share this transaction with the
  // host/member/human revocation that called us.
  await cancelDispatchesForRunners(tx, ids, reason, { seqs, prelocked: true });
  // #409: a cancelled review attempt also ends its live Work session in the
  // same transaction; the issue stays in Review.
  await endReviewSessionsForRunners(tx, ids);
  await tx
    .update(dispatchTokens)
    .set({ revokedAt: sql`statement_timestamp()` })
    .where(and(inArray(dispatchTokens.runnerId, ids), isNull(dispatchTokens.revokedAt)));
}

/**
 * Commands visible to Runner polling: Trash hides only fix feedback copied
 * into a queued dispatch command, never ordinary cancel/input commands.
 */
function commandVisibleCondition(): SQL {
  const condition = or(
    sql`${runnerCommands.kind} <> 'dispatch' or not (${runnerCommands.payload} ? 'feedback')`,
    sql`not exists (
      select 1 from ${runnerDispatches}
      inner join ${issues} on ${issues.id} = ${runnerDispatches.issueId}
      inner join ${projects} on ${projects.id} = ${runnerDispatches.projectId}
      where ${runnerDispatches.id} = ${runnerCommands.dispatchId}
        and (${issues.deletedAt} is not null or ${issues.purgedAt} is not null or ${projects.deletedAt} is not null)
    )`,
  );
  if (condition === undefined) throw new Error("command visibility condition is empty");
  return condition;
}

/** One ack write shared by implicit cursor advance and the explicit ack route. */
async function acknowledgeCommands(tx: DbTransaction, runnerId: string, upToSeq: number) {
  await tx
    .update(runnerCommands)
    .set({ ackedAt: sql`statement_timestamp()` })
    .where(
      and(
        eq(runnerCommands.runnerId, runnerId),
        lte(runnerCommands.seq, upToSeq),
        isNull(runnerCommands.ackedAt),
        commandVisibleCondition(),
      ),
    );
}

async function hasUnackedCancel(tx: DbTransaction, runnerId: string) {
  const [row] = await tx
    .select({ id: runnerCommands.id })
    .from(runnerCommands)
    .where(
      and(
        eq(runnerCommands.runnerId, runnerId),
        eq(runnerCommands.kind, "cancel"),
        isNull(runnerCommands.ackedAt),
        gt(runnerCommands.expiresAt, sql`statement_timestamp()`),
      ),
    )
    .limit(1);
  return row !== undefined;
}

const deviceCodeNotExpired = sql<boolean>`${runnerDeviceCodes.expiresAt} > statement_timestamp()`;
const attemptWindowExpired = sql<boolean>`${runnerDeviceCodeAttempts.windowStartedAt} <= statement_timestamp() - interval '10 minutes'`;

/**
 * #199: runner-to-server streams. All decisions live here; the REST layer only
 * validates shapes. Every write serializes on the work_sessions row after the
 * global `issues -> runners -> runner_dispatches -> work_sessions` lock order.
 */
/**
 * Claim-first JSONL rollup (#199). The blob is written under a unique key,
 * claimed as `pending` in Postgres BEFORE the put, and activated only inside
 * the committing transaction after re-checking (under the global row lock)
 * that no late chunk arrived. A lost race discards the pending blob and leaves
 * every hot chunk for the next rollup — no active blob is ever overwritten.
 */
async function rollUpSessionById(
  db: PostgresJsDatabase,
  objectStore: ObjectStore,
  sessionId: string,
): Promise<boolean> {
  // Step 1: snapshot outside the committing write lock.
  const [snapshot] = await db
    .select({
      issueId: workSessions.issueId,
      status: workSessions.status,
      streamObjectId: workSessions.streamObjectId,
    })
    .from(workSessions)
    .where(eq(workSessions.id, sessionId))
    .limit(1);
  if (snapshot === undefined || !["completed", "released", "expired"].includes(snapshot.status)) {
    return false;
  }
  const hot = await db
    .select({ seq: workSessionStreamChunks.seq, payload: workSessionStreamChunks.payload })
    .from(workSessionStreamChunks)
    .where(eq(workSessionStreamChunks.workSessionId, sessionId))
    .orderBy(asc(workSessionStreamChunks.seq));
  // Zero-chunk sessions skip rollup (stored_objects.byte_size > 0) and are not
  // re-selected forever by the sweep.
  if (hot.length === 0) return false;
  const rolledSeqs = hot.map((row) => row.seq);
  let prior: { id: string; key: string } | undefined;
  const archived: StreamChunk[] = [];
  if (snapshot.streamObjectId !== null) {
    const [object] = await db
      .select({ id: storedObjects.id, key: storedObjects.key })
      .from(storedObjects)
      .where(eq(storedObjects.id, snapshot.streamObjectId))
      .limit(1);
    if (object !== undefined) {
      prior = object;
      const stored = await objectStore.get(object.key);
      if (stored !== null) archived.push(...parseJsonl(stored.data));
    }
  }
  const merged = mergeChunks(
    archived,
    hot.map((row) => row.payload),
  );
  const bytes = toJsonl(merged);
  if (merged.length === 0 || bytes.byteLength === 0) return false;
  const sha256 = sha256Of(bytes);
  const objectId = randomUUID();
  const key = streamObjectKey(sessionId, objectId);

  // Step 2: commit the pending claim before any blob I/O.
  await db.insert(storedObjects).values({
    id: objectId,
    key,
    status: "pending",
    contentType: STREAM_CONTENT_TYPE,
    byteSize: bytes.byteLength,
    sha256,
  });

  let discard: { id: string; key: string } | undefined;
  try {
    // Step 3: blob I/O outside any transaction.
    await objectStore.put(key, bytes, STREAM_CONTENT_TYPE);

    // Step 4: committing transaction in global lock order.
    const activated = await db.transaction(async (tx) => {
      await lockRows(
        tx,
        tx.select({ id: issues.id }).from(issues).where(eq(issues.id, snapshot.issueId)).limit(1),
        issues,
        { strength: "update" },
      );
      const [dispatch] = await tx
        .select({ id: runnerDispatches.id, runnerId: runnerDispatches.runnerId })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.workSessionId, sessionId))
        .orderBy(desc(runnerDispatches.createdAt))
        .limit(1);
      if (dispatch !== undefined) {
        await lockRows(
          tx,
          tx
            .select({ id: runners.id })
            .from(runners)
            .where(eq(runners.id, dispatch.runnerId))
            .limit(1),
          runners,
          { strength: "update" },
        );
        await lockRows(
          tx,
          tx
            .select({ id: runnerDispatches.id })
            .from(runnerDispatches)
            .where(eq(runnerDispatches.id, dispatch.id))
            .limit(1),
          runnerDispatches,
          { strength: "update" },
        );
      }
      const [fresh] = await lockRows(
        tx,
        tx
          .select({ status: workSessions.status, streamObjectId: workSessions.streamObjectId })
          .from(workSessions)
          .where(eq(workSessions.id, sessionId))
          .limit(1),
        workSessions,
        { strength: "update" },
      );
      const abort = (): false => {
        discard = { id: objectId, key };
        return false;
      };
      if (
        fresh === undefined ||
        !["completed", "released", "expired"].includes(fresh.status) ||
        fresh.streamObjectId !== snapshot.streamObjectId
      ) {
        return abort();
      }
      const late = await tx
        .select({ seq: workSessionStreamChunks.seq })
        .from(workSessionStreamChunks)
        .where(
          and(
            eq(workSessionStreamChunks.workSessionId, sessionId),
            notInArray(workSessionStreamChunks.seq, rolledSeqs),
          ),
        )
        .limit(1);
      if (late.length > 0) return abort(); // a late or gap-filling batch arrived: retry later

      const [activatedRow] = await tx
        .update(storedObjects)
        .set({ status: "active", deletedAt: null })
        .where(and(eq(storedObjects.id, objectId), eq(storedObjects.status, "pending")))
        .returning({ id: storedObjects.id });
      if (activatedRow === undefined) return abort(); // the orphan sweep won the claim
      if (prior !== undefined) {
        await tx
          .update(storedObjects)
          .set({ status: "deleted", deletedAt: sql`statement_timestamp()` })
          .where(and(eq(storedObjects.id, prior.id), eq(storedObjects.status, "active")));
      }
      await tx
        .update(workSessions)
        .set({ streamObjectId: objectId })
        .where(eq(workSessions.id, sessionId));
      await tx
        .delete(workSessionStreamChunks)
        .where(
          and(
            eq(workSessionStreamChunks.workSessionId, sessionId),
            inArray(workSessionStreamChunks.seq, rolledSeqs),
          ),
        );
      return true;
    });
    return activated;
  } catch (error) {
    discard = { id: objectId, key };
    throw error;
  } finally {
    if (discard !== undefined) {
      // Claim still-pending rows before the blob delete, then let the shared
      // sweep finish the discarded row exactly once. If the committing
      // transaction actually succeeded and only the driver surfaced an error
      // afterwards, the row is `active` and bound to the session: the claim
      // matches nothing and the live blob must stay (mirrors the avatar path).
      const claimed = await db
        .update(storedObjects)
        .set({ status: "deleted", deletedAt: sql`statement_timestamp()` })
        .where(and(eq(storedObjects.id, discard.id), eq(storedObjects.status, "pending")))
        .returning({ id: storedObjects.id });
      if (claimed.length > 0) {
        await discardObject(db, objectStore, discard, isDeleted);
      }
    }
  }
}

function createStreamHelpers(deps: RunnersDeps) {
  const { db, projectAccessCeiling, projectAccessAtLeast } = deps;
  const store = deps.store;

  function requireStore(): ObjectStore {
    if (store === undefined) throw new RunnersError("stream_unavailable");
    return store;
  }

  async function authenticateHostRunner(
    tx: DbTransaction,
    credential: string | undefined,
    runnerId: string,
    lock = true,
  ) {
    return authenticateHostRunnerForDeps(deps, tx, credential, runnerId, lock);
  }

  async function ingest(
    credential: string | undefined,
    runnerId: string,
    dispatchId: string,
    input: StreamBatchRequest,
  ): Promise<StreamBatchResponse> {
    return db.transaction(async (tx) => {
      // Do not lock `runners` here: ingest only mutates runner_dispatches and
      // work_session_stream_chunks, avoiding AB-BA deadlocks with stop/cancel.
      await authenticateHostRunner(tx, credential, runnerId, false);
      // Global lock order: issues -> runner_dispatches -> work_sessions. The
      // issue lock is essential: renew/rollup also lock issues before the
      // session, so skipping it here creates a 40P01 cycle with a live lease.
      const [peek] = await tx
        .select({ issueId: runnerDispatches.issueId })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.id, dispatchId))
        .limit(1);
      if (peek === undefined) throw new RunnersError("dispatch_not_found");
      await lockRows(
        tx,
        tx.select({ id: issues.id }).from(issues).where(eq(issues.id, peek.issueId)).limit(1),
        issues,
        { strength: "update" },
      );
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
      const dispatch = await readDispatch(tx, dispatchId);
      if (dispatch.runnerId !== runnerId) throw new RunnersError("dispatch_not_found");
      if (dispatch.dispatchAttemptId !== input.dispatchAttemptId) {
        throw new RunnersError("stream_attempt_mismatch");
      }
      if (
        (dispatch.state !== "active" && dispatch.state !== "uncertain") ||
        dispatch.workSessionId === null
      ) {
        throw new RunnersError("dispatch_not_pending");
      }
      const sessionId = dispatch.workSessionId;
      const [session] = await lockRows(
        tx,
        tx
          .select({ id: workSessions.id, runId: workSessions.runId })
          .from(workSessions)
          .where(eq(workSessions.id, sessionId))
          .limit(1),
        workSessions,
        { strength: "update" },
      );
      if (session === undefined) throw new RunnersError("dispatch_not_pending");

      if (input.toSeq - input.fromSeq + 1 > 1000) {
        throw new RunnersError("stream_batch_too_large");
      }
      const [window] = await tx
        .select({
          expired: sql<boolean>`${runnerDispatches.streamWindowStartedAt} is null
            or ${runnerDispatches.streamWindowStartedAt} <= statement_timestamp() - make_interval(secs => ${STREAM_WINDOW_SECONDS})`,
        })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.id, dispatchId));
      if (window?.expired === true) {
        await tx
          .update(runnerDispatches)
          .set({ streamWindowStartedAt: sql`statement_timestamp()`, streamBatchCount: 1 })
          .where(eq(runnerDispatches.id, dispatchId));
      } else {
        const [updated] = await tx
          .update(runnerDispatches)
          .set({
            streamBatchCount: sql`least(${runnerDispatches.streamBatchCount} + 1, ${MAX_STREAM_BATCHES_PER_WINDOW + 1})`,
          })
          .where(eq(runnerDispatches.id, dispatchId))
          .returning({ count: runnerDispatches.streamBatchCount });
        if ((updated?.count ?? 0) > MAX_STREAM_BATCHES_PER_WINDOW) {
          const [wait] = await tx
            .select({
              seconds: sql<number>`greatest(1, ceil(extract(epoch from (
                ${runnerDispatches.streamWindowStartedAt} + make_interval(secs => ${STREAM_WINDOW_SECONDS})
                - statement_timestamp()))))::int`,
            })
            .from(runnerDispatches)
            .where(eq(runnerDispatches.id, dispatchId));
          throw new RunnersError("stream_rate_limited", wait?.seconds ?? STREAM_WINDOW_SECONDS);
        }
      }

      const chunkRows = input.chunks.map((chunk) => {
        if (chunk.seq < input.fromSeq || chunk.seq > input.toSeq) {
          throw new RunnersError("stream_batch_out_of_range");
        }
        // Raw stdout is always owner_only, whatever the client declared.
        const stored: StreamChunk =
          chunk.kind === "raw_output" ? { ...chunk, visibility: "owner_only" } : chunk;
        return {
          workSessionId: sessionId,
          seq: stored.seq,
          kind: stored.kind,
          visibility: stored.visibility,
          payload: stored,
          createdAt: sql`statement_timestamp()`,
        };
      });
      if (chunkRows.length > 0) {
        await tx.insert(workSessionStreamChunks).values(chunkRows).onConflictDoNothing();
      }

      // A structured plan snapshot only advances while the session is live,
      // only for a strictly newer stream seq, and never overwrites an explicit
      // MCP progress plan; replays and late terminal chunks leave the stored
      // plan and progress timestamp untouched.
      const plan = latestPlanSnapshot(input.chunks);
      if (plan !== undefined) {
        await tx
          .update(workSessions)
          .set({
            planSteps: plan.planSteps,
            planStepsSeq: plan.seq,
            planStepsSource: "stream",
            progressUpdatedAt: sql`statement_timestamp()`,
          })
          .where(
            and(
              eq(workSessions.id, sessionId),
              eq(workSessions.status, WorkSessionStatus.enum.active),
              gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
              lt(workSessions.planStepsSeq, plan.seq),
              sql`${workSessions.planStepsSource} is distinct from 'mcp'`,
            ),
          );
      }

      // Curated milestones are coalesced by summary within a DB-time window:
      // raw stdout never reaches work_session_activities.
      for (const milestone of milestonesFor(input.chunks)) {
        const [recent] = await tx
          .select({ id: workSessionActivities.id })
          .from(workSessionActivities)
          .where(
            and(
              eq(workSessionActivities.workSessionId, sessionId),
              eq(workSessionActivities.summary, milestone.summary),
              gt(
                workSessionActivities.createdAt,
                sql`statement_timestamp() - make_interval(secs => ${STREAM_MILESTONE_COALESCE_SECONDS})`,
              ),
            ),
          )
          .limit(1);
        if (recent !== undefined) continue;
        await tx.insert(workSessionActivities).values({
          id: randomUUID(),
          workSessionId: sessionId,
          runId: session.runId,
          kind: milestone.kind,
          summary: milestone.summary,
          detail: milestone.detail,
          createdAt: sql`statement_timestamp()`,
        });
      }

      const rows = await tx
        .select({ seq: workSessionStreamChunks.seq })
        .from(workSessionStreamChunks)
        .where(
          and(
            eq(workSessionStreamChunks.workSessionId, sessionId),
            gt(workSessionStreamChunks.seq, dispatch.lastUpSeq),
            lte(workSessionStreamChunks.seq, input.toSeq),
          ),
        )
        .orderBy(asc(workSessionStreamChunks.seq));
      const ackedSeq = computeAckedSeq(
        dispatch.lastUpSeq,
        input.toSeq,
        rows.map((row) => row.seq),
      );
      if (ackedSeq > dispatch.lastUpSeq) {
        await tx
          .update(runnerDispatches)
          .set({ lastUpSeq: ackedSeq })
          .where(eq(runnerDispatches.id, dispatchId));
      }
      return { ackedSeq };
    });
  }

  async function read(
    credential: string | undefined,
    account: SessionAccount | null,
    runnerId: string,
    dispatchId: string,
    afterSeq: number,
  ): Promise<StreamResponse> {
    const objectStore = requireStore();
    // Authenticate FIRST: an anonymous caller gets 401, never a 404/401 oracle
    // that depends on whether the dispatch id exists.
    if (account === null) {
      await db.transaction((tx) => authenticateHostRunner(tx, credential, runnerId, false));
    }

    const snapshot = await db.transaction(async (tx) => {
      const dispatch = await readDispatch(tx, dispatchId);
      if (dispatch.runnerId !== runnerId) throw new RunnersError("dispatch_not_found");
      let viewerHumanId: string;
      if (account !== null) {
        viewerHumanId = account.humanId;
        if (!(await canSeeWorkspace(tx, dispatch.workspaceId, viewerHumanId))) {
          throw new RunnersError("dispatch_not_found");
        }
        const ceiling = await projectAccessCeiling(tx, dispatch.workspaceId, viewerHumanId, [
          dispatch.projectId,
        ]);
        if (!hasAccess(ceiling.get(dispatch.projectId), "read", projectAccessAtLeast)) {
          throw new RunnersError("dispatch_not_found");
        }
      } else {
        const host = await readHostByCredential(tx, credential);
        if (dispatch.hostId !== host.host.id) throw new RunnersError("dispatch_not_found");
        viewerHumanId = host.humanId;
      }
      // Re-check inside the same transaction as the read (no stale grant).
      const [host] = await tx
        .select({ humanId: runnerHosts.humanId })
        .from(runnerHosts)
        .where(eq(runnerHosts.id, dispatch.hostId))
        .limit(1);
      return { dispatch, viewerHumanId, isOwner: host?.humanId === viewerHumanId };
    });

    const sessionId = snapshot.dispatch.workSessionId;
    if (sessionId === null) return { chunks: [], nextAfterSeq: afterSeq, rolledUp: false };
    const [session] = await db
      .select({ streamObjectId: workSessions.streamObjectId })
      .from(workSessions)
      .where(eq(workSessions.id, sessionId))
      .limit(1);
    if (session === undefined) throw new RunnersError("dispatch_not_found");

    // Blob I/O outside any DB transaction.
    let archived: StreamChunk[] = [];
    if (session.streamObjectId !== null) {
      const [object] = await db
        .select({ key: storedObjects.key })
        .from(storedObjects)
        .where(eq(storedObjects.id, session.streamObjectId))
        .limit(1);
      if (object !== undefined) {
        const stored = await objectStore.get(object.key);
        if (stored !== null) archived = parseJsonl(stored.data);
      }
    }

    return db.transaction(async (tx) => {
      const hot = await tx
        .select({ payload: workSessionStreamChunks.payload })
        .from(workSessionStreamChunks)
        .where(
          and(
            eq(workSessionStreamChunks.workSessionId, sessionId),
            gt(workSessionStreamChunks.seq, afterSeq),
          ),
        )
        .orderBy(asc(workSessionStreamChunks.seq));
      const all = mergeChunks(
        archived,
        hot.map((row) => row.payload),
      ).filter((chunk) => chunk.seq > afterSeq);
      const nextAfterSeq = all.reduce((max, chunk) => Math.max(max, chunk.seq), afterSeq);

      // Server diagnostics (e.g. runner_disconnected) live in the curated
      // activity trail. Surface them as virtual chunks in the reserved high
      // sequence range so they never collide with (or stall) spool seqs.
      const activityRows = await tx
        .select({ detail: workSessionActivities.detail })
        .from(workSessionActivities)
        .where(eq(workSessionActivities.workSessionId, sessionId))
        .orderBy(desc(workSessionActivities.createdAt))
        .limit(50);
      let virtualSeq = Number.MAX_SAFE_INTEGER - 10;
      const virtual: StreamChunk[] = [];
      for (const row of activityRows) {
        const parsed = SessionDiagnostic.safeParse(row.detail?.diagnostic);
        if (!parsed.success || parsed.data.kind !== "runner_disconnected") continue;
        virtual.push(
          StreamChunk.parse({
            seq: virtualSeq--,
            kind: "diagnostic",
            visibility: "project_readers",
            diagnostic: parsed.data,
          }),
        );
      }
      const merged = [...all, ...virtual];
      const chunks = snapshot.isOwner
        ? merged
        : merged.filter(
            (chunk) => chunk.visibility !== "owner_only" && chunk.kind !== "raw_output",
          );
      return { chunks, nextAfterSeq, rolledUp: session.streamObjectId !== null };
    });
  }

  async function reconnect(
    credential: string | undefined,
    runnerId: string,
    input: ReconnectRequest,
  ): Promise<ReconnectResponse> {
    return db.transaction(async (tx) => {
      const { host } = await authenticateHostRunner(tx, credential, runnerId);
      const active = new Map(
        input.activeAttempts.map((attempt) => [attempt.dispatchAttemptId, attempt.lastSeq]),
      );
      // runner is locked by authenticateHostRunner; dispatches then work
      // sessions follow the global lock order.
      const rows = await lockRows(
        tx,
        tx
          .select(dispatchFields)
          .from(runnerDispatches)
          .innerJoin(runners, eq(runnerDispatches.runnerId, runners.id))
          .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
          .where(
            and(
              eq(runnerDispatches.runnerId, runnerId),
              inArray(runnerDispatches.state, ["active", "uncertain"]),
            ),
          ),
        runnerDispatches,
        { strength: "update" },
      );
      const sessionIds = [
        ...new Set(rows.map((row) => row.workSessionId).filter((id) => id !== null)),
      ].toSorted();
      if (sessionIds.length > 0) {
        await lockRows(
          tx,
          tx
            .select({ id: workSessions.id })
            .from(workSessions)
            .where(inArray(workSessions.id, sortedLockIds(sessionIds))),
          workSessions,
          { strength: "update" },
        );
      }
      const resolutions: ReconnectResponse["resolutions"] = [];
      for (const row of rows) {
        const reportedSeq = active.get(row.dispatchAttemptId);
        let state = row.state;
        let resumed = false;
        // Never advance last_up_seq to a client-reported number: only ingestion
        // that persisted those chunks may move the durable cursor.
        const durableSeq = row.lastUpSeq;
        const session =
          row.workSessionId === null
            ? undefined
            : (
                await tx
                  .select({
                    status: workSessions.status,
                    live: sql<boolean>`${workSessions.leaseExpiresAt} > statement_timestamp()`,
                  })
                  .from(workSessions)
                  .where(eq(workSessions.id, row.workSessionId))
                  .limit(1)
              )[0];
        const claimLive = session?.status === "active" && session.live;

        if (reportedSeq !== undefined && claimLive) {
          if (row.state === "uncertain") {
            await tx
              .update(runnerDispatches)
              .set({
                state: "active",
                disconnectedAt: null,
                needsHumanResolution: false,
              })
              .where(eq(runnerDispatches.id, row.id));
            state = "active";
            resumed = true;
          }
          if (row.workSessionId !== null && row.runId !== null) {
            await tx.insert(workSessionActivities).values({
              id: randomUUID(),
              workSessionId: row.workSessionId,
              runId: row.runId,
              kind: "status",
              summary: "Runner reconnected; stream resumed",
              detail: {
                dispatchAttemptId: row.dispatchAttemptId,
                serverLastUpSeq: durableSeq,
                reportedLastSeq: reportedSeq,
              },
              createdAt: sql`statement_timestamp()`,
            });
          }
        } else {
          // Absent from the active list (even when still `active` because the
          // disconnect sweep has not run yet), or the claim ended/expired:
          // never assume the write did not happen, and require a human.
          if (row.state !== "uncertain") dispatchTarget(row.state, "disconnected");
          await tx
            .update(runnerDispatches)
            .set({
              state: "uncertain",
              needsHumanResolution: true,
              disconnectedAt: sql`coalesce(${runnerDispatches.disconnectedAt}, statement_timestamp())`,
            })
            .where(eq(runnerDispatches.id, row.id));
          state = "uncertain";
          const message =
            reportedSeq === undefined
              ? "Reconnecting Runner did not report this active attempt."
              : "The dispatch claim expired or ended; explicit human re-dispatch is required.";
          if (row.workSessionId !== null && row.runId !== null) {
            await tx.insert(workSessionActivities).values({
              id: randomUUID(),
              workSessionId: row.workSessionId,
              runId: row.runId,
              kind: "status",
              summary: "Uncertain attempt requires human resolution",
              detail: {
                dispatchAttemptId: row.dispatchAttemptId,
                diagnostic: { kind: "runner_disconnected", version: 1, message },
              },
              createdAt: sql`statement_timestamp()`,
            });
          }
        }
        resolutions.push({
          dispatchId: row.id,
          dispatchAttemptId: row.dispatchAttemptId,
          state,
          resumed,
          // Durable server cursor: the runner replays (lastUpSeq + 1)..localLastSeq.
          lastSeq: durableSeq,
        });
      }
      // A reconnect report is also a heartbeat in database time.
      await tx
        .update(runners)
        .set({ lastSeenAt: sql`statement_timestamp()`, disconnectedAt: null })
        .where(eq(runners.id, runnerId));
      await tx
        .update(runnerHosts)
        .set({ lastSeenAt: sql`statement_timestamp()` })
        .where(eq(runnerHosts.id, host.host.id));
      return { resolutions };
    });
  }

  /** Missed heartbeats make an active attempt uncertain, never auto-stop it. */
  async function markDisconnected(windowSeconds = DISPATCH_UNCERTAIN_AFTER_SECONDS) {
    return db.transaction(async (tx) => {
      const candidates = await tx
        .select({
          dispatchId: runnerDispatches.id,
          issueId: runnerDispatches.issueId,
          runnerId: runnerDispatches.runnerId,
          workSessionId: runnerDispatches.workSessionId,
          runId: runnerDispatches.runId,
          dispatchAttemptId: runnerDispatches.dispatchAttemptId,
        })
        .from(runnerDispatches)
        .innerJoin(runners, eq(runnerDispatches.runnerId, runners.id))
        .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
        .where(
          and(
            eq(runnerDispatches.state, "active"),
            isNotNull(runnerDispatches.workSessionId),
            isNull(runnerDispatches.disconnectedAt),
            isNull(runners.revokedAt),
            isNull(runnerHosts.revokedAt),
            lt(
              runners.lastSeenAt,
              sql`statement_timestamp() - make_interval(secs => ${windowSeconds})`,
            ),
          ),
        )
        .orderBy(asc(runnerDispatches.id));
      if (candidates.length === 0) return 0;

      // One FOR UPDATE pass per table in global lock order, never inside a loop.
      const issueIds = sortedLockIds(candidates.map((c) => c.issueId));
      await lockRows(
        tx,
        tx.select({ id: issues.id }).from(issues).where(inArray(issues.id, issueIds)),
        issues,
        { strength: "update" },
      );
      const runnerIds = sortedLockIds(candidates.map((c) => c.runnerId));
      await lockRows(
        tx,
        tx.select({ id: runners.id }).from(runners).where(inArray(runners.id, runnerIds)),
        runners,
        { strength: "update" },
      );
      const dispatchIds = sortedLockIds(candidates.map((c) => c.dispatchId));
      await lockRows(
        tx,
        tx
          .select({ id: runnerDispatches.id })
          .from(runnerDispatches)
          .where(inArray(runnerDispatches.id, dispatchIds)),
        runnerDispatches,
        { strength: "update" },
      );
      const sessionIds = sortedLockIds(
        candidates.flatMap((c) => (c.workSessionId === null ? [] : [c.workSessionId])),
      );
      if (sessionIds.length > 0) {
        await lockRows(
          tx,
          tx
            .select({ id: workSessions.id })
            .from(workSessions)
            .where(inArray(workSessions.id, sessionIds)),
          workSessions,
          { strength: "update" },
        );
      }

      let marked = 0;
      for (const candidate of candidates) {
        // Re-check AFTER the row locks: a heartbeat or reconnect that won the
        // race must not be clobbered into `uncertain`.
        const [fresh] = await tx
          .select({
            state: runnerDispatches.state,
            disconnectedAt: runnerDispatches.disconnectedAt,
            stillStale: sql<boolean>`${runners.lastSeenAt} < statement_timestamp() - make_interval(secs => ${windowSeconds})`,
            runnerRevoked: runners.revokedAt,
            hostRevoked: runnerHosts.revokedAt,
          })
          .from(runnerDispatches)
          .innerJoin(runners, eq(runnerDispatches.runnerId, runners.id))
          .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
          .where(eq(runnerDispatches.id, candidate.dispatchId));
        if (
          fresh === undefined ||
          fresh.state !== "active" ||
          fresh.disconnectedAt !== null ||
          fresh.runnerRevoked !== null ||
          fresh.hostRevoked !== null ||
          !fresh.stillStale
        ) {
          continue;
        }
        await tx
          .update(runnerDispatches)
          .set({ state: "uncertain", disconnectedAt: sql`statement_timestamp()` })
          .where(eq(runnerDispatches.id, candidate.dispatchId));
        if (candidate.workSessionId !== null && candidate.runId !== null) {
          const diagnostic = {
            kind: "runner_disconnected",
            version: 1,
            message: "Runner missed heartbeats during an active dispatch; state is uncertain.",
          };
          await tx.insert(workSessionActivities).values({
            id: randomUUID(),
            workSessionId: candidate.workSessionId,
            runId: candidate.runId,
            kind: "status",
            summary: "Runner disconnected during dispatch",
            detail: { dispatchAttemptId: candidate.dispatchAttemptId, diagnostic },
            createdAt: sql`statement_timestamp()`,
          });
        }
        marked += 1;
      }
      return marked;
    });
  }

  /** Explicit human settlement of an uncertain attempt before any re-dispatch. */
  async function resolveUncertain(
    account: SessionAccount | null,
    dispatchId: string,
    outcome: ResolveUncertainRequest["outcome"],
  ): Promise<Dispatch> {
    const human = requireAccount(account);
    // Visibility FIRST, read-only: an invisible dispatch is uniformly 404,
    // never a 409 state oracle or a 403 that confirms the id exists.
    await db.transaction(
      async (tx) => {
        const visibleDispatch = await readDispatch(tx, dispatchId);
        const visible =
          (await canSeeWorkspace(tx, visibleDispatch.workspaceId, human.humanId)) &&
          hasAccess(
            (
              await projectAccessCeiling(tx, visibleDispatch.workspaceId, human.humanId, [
                visibleDispatch.projectId,
              ])
            ).get(visibleDispatch.projectId),
            "read",
            projectAccessAtLeast,
          );
        if (!visible) throw new RunnersError("dispatch_not_found");
      },
      { accessMode: "read only" },
    );

    let sessionToRollUp: string | undefined;
    const resolved = await db.transaction(async (tx) => {
      const [peek] = await tx
        .select({ issueId: runnerDispatches.issueId, runnerId: runnerDispatches.runnerId })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.id, dispatchId))
        .limit(1);
      if (peek === undefined) throw new RunnersError("dispatch_not_found");
      // Global lock order: issues -> runners -> runner_dispatches -> work_sessions.
      await lockRows(
        tx,
        tx.select({ id: issues.id }).from(issues).where(eq(issues.id, peek.issueId)).limit(1),
        issues,
        { strength: "update" },
      );
      await lockRows(
        tx,
        tx.select({ id: runners.id }).from(runners).where(eq(runners.id, peek.runnerId)).limit(1),
        runners,
        { strength: "update" },
      );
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
      const dispatch = await readDispatch(tx, dispatchId);
      // Re-check visibility inside the committing transaction, before state.
      if (
        !(await canSeeWorkspace(tx, dispatch.workspaceId, human.humanId)) ||
        !hasAccess(
          (
            await projectAccessCeiling(tx, dispatch.workspaceId, human.humanId, [
              dispatch.projectId,
            ])
          ).get(dispatch.projectId),
          "read",
          projectAccessAtLeast,
        )
      ) {
        throw new RunnersError("dispatch_not_found");
      }
      if (dispatch.state !== "uncertain") throw new RunnersError("dispatch_not_uncertain");
      const ceiling = await projectAccessCeiling(tx, dispatch.workspaceId, human.humanId, [
        dispatch.projectId,
      ]);
      const [host] = await tx
        .select({ humanId: runnerHosts.humanId })
        .from(runnerHosts)
        .where(eq(runnerHosts.id, dispatch.hostId))
        .limit(1);
      const authorized =
        human.humanId === dispatch.requestedByHumanId ||
        human.humanId === host?.humanId ||
        hasAccess(ceiling.get(dispatch.projectId), "manage", projectAccessAtLeast);
      if (!authorized) throw new RunnersError("runner_forbidden");

      const isReview = dispatch.purpose === WorkSessionPurpose.enum.review;
      if (isReview && outcome === "completed") {
        throw new RunnersError("review_completion_forbidden");
      }
      if (isReview) {
        // Revoke tokens before touching the session (dispatch -> tokens ->
        // work session); the Dispatch itself stays uncertain until settlement
        // so the helper can enqueue its active-runner cancel command.
        await lockRows(
          tx,
          tx
            .select({ id: dispatchTokens.id })
            .from(dispatchTokens)
            .where(eq(dispatchTokens.dispatchId, dispatchId)),
          dispatchTokens,
          { strength: "update" },
        );
        await tx
          .update(dispatchTokens)
          .set({ revokedAt: sql`statement_timestamp()` })
          .where(and(eq(dispatchTokens.dispatchId, dispatchId), isNull(dispatchTokens.revokedAt)));
      }

      let reviewExpiredSession = false;
      if (dispatch.workSessionId !== null) {
        sessionToRollUp = dispatch.workSessionId;
        const [sessionBefore] = await lockRows(
          tx,
          tx
            .select({
              id: workSessions.id,
              status: workSessions.status,
              live: sql<boolean>`${workSessions.leaseExpiresAt} > statement_timestamp()`,
            })
            .from(workSessions)
            .where(eq(workSessions.id, dispatch.workSessionId))
            .limit(1),
          workSessions,
          { strength: "update" },
        );
        const expiredThisSession = await tx
          .update(workSessions)
          .set({
            status: WorkSessionStatus.enum.expired,
            endedAt: sql`statement_timestamp()`,
            updatedAt: sql`statement_timestamp()`,
          })
          .where(
            and(
              eq(workSessions.id, dispatch.workSessionId),
              eq(workSessions.status, WorkSessionStatus.enum.active),
              lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
            ),
          )
          .returning({ id: workSessions.id });
        const settledThisSession = await tx
          .update(workSessions)
          .set({
            status: outcome,
            endedAt: sql`statement_timestamp()`,
            updatedAt: sql`statement_timestamp()`,
          })
          .where(
            and(
              eq(workSessions.id, dispatch.workSessionId),
              eq(workSessions.status, WorkSessionStatus.enum.active),
              gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
            ),
          )
          .returning({ id: workSessions.id });
        if (expiredThisSession.length > 0 || settledThisSession.length > 0) {
          await tx
            .update(issues)
            .set({ status: "todo", updatedAt: sql`statement_timestamp()` })
            .where(and(eq(issues.id, dispatch.issueId), eq(issues.status, "in_progress")));
        }
        reviewExpiredSession =
          expiredThisSession.length > 0 ||
          (sessionBefore !== undefined &&
            (sessionBefore.status === WorkSessionStatus.enum.expired ||
              (sessionBefore.status === WorkSessionStatus.enum.active && !sessionBefore.live)));
      }
      if (isReview) {
        // An uncertain attempt may already have had its session ended by a
        // deactivation/release or the expiry sweep before the human resolves
        // the Dispatch; still record durable termination history (deduplicated
        // by the helper) and notify for expiry exactly like other expiry paths.
        await settleReviewAttempt(tx, {
          dispatchId,
          issueId: dispatch.issueId,
          workSessionId: dispatch.workSessionId,
          agentId: dispatch.agentId,
          reason: reviewExpiredSession ? "expired" : "cancelled",
          priorState: "uncertain",
          cancel: {
            runnerId: dispatch.runnerId,
            dispatchAttemptId: dispatch.dispatchAttemptId,
            reason: "uncertain_resolved",
            enqueueCancel: enqueueCancelForDispatch,
          },
          notify: deps.notifyActivity,
          onActivity: deps.onActivity,
        });
        await tx
          .update(runnerDispatches)
          .set({
            state: "ended",
            endedAt: sql`statement_timestamp()`,
            needsHumanResolution: false,
          })
          .where(eq(runnerDispatches.id, dispatchId));
      }
      if (!isReview) {
        await tx
          .update(runnerDispatches)
          .set({
            state: "ended",
            endedAt: sql`statement_timestamp()`,
            needsHumanResolution: false,
          })
          .where(eq(runnerDispatches.id, dispatchId));
        await tx
          .update(dispatchTokens)
          .set({ revokedAt: sql`statement_timestamp()` })
          .where(and(eq(dispatchTokens.dispatchId, dispatchId), isNull(dispatchTokens.revokedAt)));
      }
      return toDispatch(await readDispatch(tx, dispatchId));
    });
    // The settlement ends the claim; roll its stream up immediately (after
    // commit) instead of waiting for the background safety-net sweep.
    if (sessionToRollUp !== undefined) {
      try {
        await rollUpSessionById(db, requireStore(), sessionToRollUp);
      } catch {
        // The settlement already committed; the background sweep will retry.
      }
    }
    return resolved;
  }

  /** Called at session end and by the lease-expiry sweep; never for live rows. */
  async function rollUp(limit = 20): Promise<number> {
    const objectStore = requireStore();
    // Only sessions that still have hot chunks; otherwise the first N ended
    // sessions would be re-uploaded forever and starve the rest.
    const hasHotChunks = exists(
      db
        .select({ one: sql`1` })
        .from(workSessionStreamChunks)
        .where(eq(workSessionStreamChunks.workSessionId, workSessions.id)),
    );
    const candidates = await db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(
        and(
          inArray(workSessions.status, ["completed", "released", "expired"]),
          isNotNull(workSessions.endedAt),
          hasHotChunks,
        ),
      )
      .orderBy(asc(workSessions.id))
      .limit(limit);
    let rolled = 0;
    for (const candidate of candidates) {
      if (await rollUpSessionById(db, objectStore, candidate.id)) rolled += 1;
    }
    return rolled;
  }

  return {
    ingest,
    read,
    reconnect,
    markDisconnected,
    resolveUncertain,
    rollUp,
    rollUpSession: (sessionId: string) => rollUpSessionById(db, requireStore(), sessionId),
  };
}

interface ReviewAttemptCreationContext {
  confirmationId: string;
  reviewVisitId: string;
  requirementsRevisionId: string;
  discussionCutoffAt: Date;
  baseSha: string;
  headSha: string;
  mode: ReviewMode;
  /** Canonical declared-order selection confirmed by the human (#417). */
  checkIds: ReviewCheckId[];
  /** Opaque owner-approved catalog revision confirmed by the human (#417); null for inspect. */
  catalogRevision: string | null;
}

interface FixDispatchCreationContext {
  fix: DispatchFixCommand;
  feedback: string;
}

interface DispatchCreationInput extends DispatchOptions {
  runnerId: string;
  issueId: string;
  workspaceId: string;
  projectId: string;
  agentId: string;
  requestedByHumanId: string;
  prompt: string | undefined;
  purpose: WorkSessionPurpose;
  reviewContext?: ReviewAttemptCreationContext | undefined;
  fixContext?: FixDispatchCreationContext | undefined;
}

/**
 * #411: resolve the requested mode and Harness locally from the Runner's
 * advertised, verified catalog. A missing or unverified capability is refused
 * before queueing and cannot silently degrade to inspection or another harness.
 */
function assertReviewHarnessCapability(
  catalog: HarnessCatalog | null | undefined,
  harness: string | undefined,
  model: string | undefined,
  mode: ReviewMode,
  requestedCheckIds: readonly string[],
  verificationEnabled: boolean,
  catalogRevision?: string | null,
): asserts harness is string {
  if (harness === undefined) {
    throw new RunnersError(
      "review_capability_unsupported",
      undefined,
      "Choose a review-capable Harness explicitly; the Runner will not pick one silently.",
    );
  }
  if (mode === "verify" && !verificationEnabled) {
    throw new RunnersError(
      "review_verification_unavailable",
      undefined,
      "Review verification is not enabled on this installation. Enable ORRERY_REVIEW_VERIFICATION only after every serving instance passes its check-isolation release checks.",
    );
  }
  const entry = catalog?.harnesses.find((candidate) => candidate.id === harness);
  if (entry === undefined) {
    throw new RunnersError(
      "harness_unavailable",
      undefined,
      catalog?.harnesses.length
        ? `This Runner reports: ${catalog.harnesses.map((candidate) => candidate.id).join(", ")}.`
        : "This Runner has no Harnesses installed.",
    );
  }
  if (mode === "inspect") {
    if (requestedCheckIds.length > 0) {
      throw new RunnersError(
        "review_check_not_allowed",
        undefined,
        "Inspection runs no checks; leave check ids empty or choose Verify with tests.",
      );
    }
    if (catalogRevision !== undefined && catalogRevision !== null) {
      throw new RunnersError(
        "review_check_not_allowed",
        undefined,
        "Inspection runs no checks; leave the check catalog revision unset or choose Verify with tests.",
      );
    }
    const eligibility = reviewInspectionEligibility(entry.reviewSupport);
    if (!eligibility.supported) {
      throw new RunnersError("review_capability_unsupported", undefined, eligibility.detail);
    }
  } else {
    if (requestedCheckIds.length === 0) {
      throw new RunnersError("review_check_required");
    }
    if (new Set(requestedCheckIds).size !== requestedCheckIds.length) {
      throw new RunnersError(
        "review_check_not_allowed",
        undefined,
        "Each approved check may be selected once.",
      );
    }
    for (const id of requestedCheckIds) ReviewCheckId.parse(id);
    const eligibility = reviewVerificationEligibility(
      entry.reviewSupport,
      "isolated_checks",
      requestedCheckIds,
      catalogRevision ?? undefined,
    );
    if (!eligibility.supported) {
      if (eligibility.reason === "review_catalog_changed") {
        throw new RunnersError("review_catalog_changed", undefined, eligibility.detail);
      }
      if (eligibility.reason === "review_verification_unverified") {
        throw new RunnersError("review_verification_unverified", undefined, eligibility.detail);
      }
      if (eligibility.reason === "review_verification_mode_unsupported") {
        throw new RunnersError(
          "review_verification_mode_unsupported",
          undefined,
          eligibility.detail,
        );
      }
      if (eligibility.reason === "review_check_not_allowed") {
        throw new RunnersError("review_check_not_allowed", undefined, eligibility.detail);
      }
      if (eligibility.reason === "review_verification_unsupported") {
        throw new RunnersError("review_verification_unsupported", undefined, eligibility.detail);
      }
      throw new RunnersError("review_capability_unsupported", undefined, eligibility.detail);
    }
    if (
      catalogRevision === undefined ||
      catalogRevision === null ||
      !Sha256Hex.safeParse(catalogRevision).success
    ) {
      throw new RunnersError(
        "review_catalog_changed",
        undefined,
        "Verification requires the exact opaque owner-approved catalog revision you confirmed.",
      );
    }
    if (eligibility.catalogRevision !== catalogRevision) {
      throw new RunnersError(
        "review_catalog_changed",
        undefined,
        "The Runner's owner-approved check catalog changed since confirmation; confirm the exact checks again.",
      );
    }
  }
  if (entry.models.length > 0) {
    if (model === undefined) {
      throw new RunnersError(
        "review_capability_unsupported",
        undefined,
        `Choose a reviewer model explicitly; this Harness reports: ${entry.models
          .map((candidate) => candidate.id)
          .join(", ")}.`,
      );
    }
    if (!entry.models.some((candidate) => candidate.id === model)) {
      throw new RunnersError(
        "review_capability_unsupported",
        undefined,
        `This Harness reports models: ${entry.models.map((candidate) => candidate.id).join(", ")}.`,
      );
    }
  }
}

/**
 * Resolve and persist the exact human-selected check list in declared order.
 * Verification never accepts an empty or unknown selection, and inspection
 * never silently ignores a nonempty selection.
 */
function reviewSelectionForCapability(
  catalog: HarnessCatalog | null | undefined,
  harness: string | undefined,
  model: string | undefined,
  mode: ReviewMode,
  requestedCheckIds: readonly string[],
  verificationEnabled: boolean,
  catalogRevision?: string | null,
): { checkIds: ReviewCheckId[]; catalogRevision: string | null } {
  assertReviewHarnessCapability(
    catalog,
    harness,
    model,
    mode,
    requestedCheckIds,
    verificationEnabled,
    catalogRevision,
  );
  if (mode === "inspect") return { checkIds: [], catalogRevision: null };
  const entry = catalog?.harnesses.find((candidate) => candidate.id === harness);
  const eligibility = reviewVerificationEligibility(
    entry?.reviewSupport,
    "isolated_checks",
    requestedCheckIds,
    catalogRevision ?? undefined,
  );
  if (!eligibility.supported) {
    throw new RunnersError("review_verification_unsupported", undefined, eligibility.detail);
  }
  return { checkIds: eligibility.checkIds, catalogRevision: eligibility.catalogRevision };
}

function sameObservedChecks(
  left: readonly ReviewCheckOutcome[],
  right: readonly ReviewCheckOutcome[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((check, index) => {
    const other = right[index];
    if (other === undefined) return false;
    return (
      check.id === other.id &&
      check.label === other.label &&
      check.status === other.status &&
      check.durationMs === other.durationMs &&
      check.exitCode === other.exitCode &&
      check.timedOut === other.timedOut &&
      check.outputExceeded === other.outputExceeded &&
      check.processLimitExceeded === other.processLimitExceeded &&
      check.skipReason === other.skipReason &&
      check.detail === other.detail
    );
  });
}

function toReviewCheckReport(row: typeof reviewCheckReports.$inferSelect): ReviewRunnerCheckReport {
  return {
    dispatchId: row.dispatchId,
    issueId: row.issueId,
    runnerId: row.runnerId,
    reportedAt: row.reportedAt.toISOString(),
    checks: row.checks,
    run: row.run,
  };
}

function sameObservedCheckRun(
  left: ReviewCheckRunSummary | null | undefined,
  right: ReviewCheckRunSummary | null | undefined,
): boolean {
  const a = left ?? null;
  const b = right ?? null;
  if (a === null || b === null) return a === b;
  return (
    a.backend === b.backend &&
    a.network === b.network &&
    a.catalogRevision === b.catalogRevision &&
    a.exported.files === b.exported.files &&
    a.exported.bytes === b.exported.bytes &&
    a.limits.timeoutMs === b.limits.timeoutMs &&
    a.limits.maxOutputBytes === b.limits.maxOutputBytes &&
    a.limits.maxCpuSeconds === b.limits.maxCpuSeconds &&
    a.limits.maxAddressSpaceBytes === b.limits.maxAddressSpaceBytes &&
    a.limits.maxFileSizeBytes === b.limits.maxFileSizeBytes &&
    a.limits.maxOpenFiles === b.limits.maxOpenFiles &&
    a.limits.maxWorkBytes === b.limits.maxWorkBytes &&
    a.limits.maxTmpBytes === b.limits.maxTmpBytes &&
    a.limits.maxProcesses === b.limits.maxProcesses &&
    a.limits.maxRunMs === b.limits.maxRunMs
  );
}

export interface ReviewAttemptSeedInput {
  runnerId: string;
  issueId: string;
  /** Exact comparison commits the attempt is pinned to. */
  baseSha: string;
  headSha: string;
  /** Advertised mode; omitted keeps inspection (the default). */
  mode?: ReviewMode | undefined;
  /** Exact selected check ids for verify seeds (#417). */
  checkIds?: string[] | undefined;
  /** Opaque approved catalog revision for verify seeds; defaults to a fixture digest. */
  catalogRevision?: string | undefined;
}

export interface ReviewAttemptSeed {
  dispatch: Dispatch;
  session: WorkSession;
  /** Reviewer credential: scoped reads, own-session telemetry, report. */
  reviewerToken: string;
  /** Supervisor credential: attempt-bound renewal and release only. */
  supervisorToken: string;
  context: {
    reviewVisitId: string;
    requirementsRevisionId: string;
    discussionCutoffAt: string;
    baseSha: string;
    headSha: string;
    mode: ReviewMode;
    checkIds: ReviewCheckId[];
    catalogRevision: string | null;
  };
}

export interface PendingReviewAttemptSeed {
  dispatch: Dispatch;
  context: {
    reviewVisitId: string;
    requirementsRevisionId: string;
    discussionCutoffAt: string;
    baseSha: string;
    headSha: string;
  };
}

const fullCommitSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Fields a Dispatch token is minted for; the role chooses which half of review authority it carries. */
interface AttemptTokenScope {
  runnerHostId: string;
  runnerId: string;
  dispatchId: string;
  dispatchAttemptId: string;
  agentId: string;
  workspaceId: string;
  projectId: string;
  issueId: string;
  runId: string;
  workSessionId: string;
}

async function insertAttemptToken(
  tx: DbTransaction,
  scope: AttemptTokenScope,
  role: DispatchCredentialRole,
): Promise<string> {
  const secret = newDispatchToken();
  await tx.insert(dispatchTokens).values({
    id: randomUUID(),
    tokenHash: tokenHash(secret),
    ...scope,
    role,
    createdAt: sql`statement_timestamp()`,
  });
  return secret;
}

/**
 * Re-check every readiness rule while the issue row is locked. This closes the
 * scan-to-lock race between concurrent `autoClaim` and `createDispatch` calls:
 * a second transaction waits for the lock, then sees the first Dispatch and
 * skips the issue instead of claiming it again. The filter and labels are also
 * re-evaluated under the lock so a re-assignment or label removal during the
 * scan cannot be misread.
 */
async function assertIssueStillDispatchable(
  tx: DbTransaction,
  issueId: string,
  ownerHumanId: string,
  filter: ReadyWorkFilter,
  labels: readonly string[] = [],
  options: EndDispatchesOptions = {},
): Promise<void> {
  const [issue] = await tx
    .select({
      deletedAt: issues.deletedAt,
      status: issues.status,
      needsInput: issues.needsInput,
      assigneeHumanId: issues.assigneeHumanId,
    })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(and(eq(issues.id, issueId), isNull(issues.deletedAt), isNull(projects.deletedAt)))
    .limit(1);
  if (
    issue === undefined ||
    issue.deletedAt !== null ||
    issue.status !== "todo" ||
    issue.needsInput
  ) {
    throw new RunnersError("issue_not_claimable");
  }
  const unassigned = issue.assigneeHumanId === null;
  const mine = issue.assigneeHumanId === ownerHumanId;
  const matches =
    filter === "unassigned" ? unassigned : filter === "assignedToMe" ? mine : unassigned || mine;
  if (!matches) throw new RunnersError("issue_not_claimable");

  const requiredLabels = wantedLabels(labels);
  if (requiredLabels.length > 0) {
    const attached = await tx
      .select({ name: projectLabels.name })
      .from(issueLabels)
      .innerJoin(projectLabels, eq(projectLabels.id, issueLabels.labelId))
      .where(eq(issueLabels.issueId, issueId));
    const present = new Set(attached.map((row) => row.name.toLowerCase()));
    if (!requiredLabels.every((label) => present.has(label))) {
      throw new RunnersError("issue_not_claimable");
    }
  }

  const [blocker] = await tx
    .select({ id: issueDependencies.id })
    .from(issueDependencies)
    .innerJoin(blockerIssue, eq(issueDependencies.blockedByIssueId, blockerIssue.id))
    .innerJoin(blockerProject, eq(blockerIssue.projectId, blockerProject.id))
    .where(
      and(
        eq(issueDependencies.issueId, issueId),
        isNull(blockerIssue.deletedAt),
        isNull(blockerProject.deletedAt),
        notInArray(blockerIssue.status, ["done", "cancelled"]),
      ),
    )
    .limit(1);
  if (blocker !== undefined) throw new RunnersError("issue_not_claimable");

  await endDispatchesWithoutLiveSession(tx, eq(runnerDispatches.issueId, issueId), options);
  const [dispatch] = await tx
    .select({ id: runnerDispatches.id })
    .from(runnerDispatches)
    .where(
      and(
        eq(runnerDispatches.issueId, issueId),
        inArray(runnerDispatches.state, ["pending", "active", "uncertain"]),
      ),
    )
    .limit(1);
  if (dispatch !== undefined) throw new RunnersError("issue_not_claimable");
}

/**
 * The Runner is the authority on what its Harnesses can do, but an id it never
 * published can never resolve locally: refuse it before creating a Dispatch
 * when the Runner has a non-empty Harness catalog (issue #241).
 */
function assertHarnessAvailable(
  catalog: HarnessCatalog | null | undefined,
  harness: string | undefined,
): void {
  const publishedHarnesses = catalog?.harnesses ?? [];
  if (
    harness !== undefined &&
    publishedHarnesses.length > 0 &&
    !publishedHarnesses.some((entry) => entry.id === harness)
  ) {
    throw new RunnersError(
      "harness_unavailable",
      undefined,
      `This Runner reports: ${publishedHarnesses.map((entry) => entry.id).join(", ")}.`,
    );
  }
}

/** Database time for a frozen review context cutoff (#411). */
async function databaseStatementTime(tx: DbTransaction): Promise<Date> {
  const [clock] = await tx.execute<{ now: string | Date }>(
    sql`select statement_timestamp() as now`,
  );
  if (clock === undefined) throw new Error("Could not read the database clock.");
  return clock.now instanceof Date ? clock.now : new Date(clock.now);
}

/**
 * Insert one pending Dispatch row and build its outbox payload so callers
 * enqueue the command in the same transaction without drifting fields.
 */
async function insertDispatchRow(tx: DbTransaction, input: DispatchCreationInput) {
  const [created] = await tx
    .insert(runnerDispatches)
    .values({
      id: randomUUID(),
      runnerId: input.runnerId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      issueId: input.issueId,
      requestedByHumanId: input.requestedByHumanId,
      agentId: input.agentId,
      dispatchAttemptId: randomUUID(),
      purpose: input.purpose,
      state: "pending",
      prompt: input.prompt ?? null,
      harness: input.harness ?? null,
      model: input.model ?? null,
      effort: input.effort ?? null,
      createdAt: sql`statement_timestamp()`,
    })
    .returning({ id: runnerDispatches.id });
  const createdId = created!.id;
  if (input.fixContext !== undefined) {
    await tx.insert(fixDispatchLinks).values({
      dispatchId: createdId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      issueId: input.issueId,
      confirmationId: input.fixContext.fix.confirmationId,
      commentId: input.fixContext.fix.commentId,
      startCommit: input.fixContext.fix.startCommit,
      originalBaseCommit: input.fixContext.fix.originalBaseCommit,
      createdAt: sql`statement_timestamp()`,
    });
  }
  if (input.reviewContext !== undefined) {
    await tx.insert(reviewAttemptContexts).values({
      id: randomUUID(),
      dispatchId: createdId,
      issueId: input.issueId,
      reviewVisitId: input.reviewContext.reviewVisitId,
      requirementsRevisionId: input.reviewContext.requirementsRevisionId,
      preflightConfirmationId: input.reviewContext.confirmationId,
      discussionCutoffAt: input.reviewContext.discussionCutoffAt,
      baseSha: input.reviewContext.baseSha,
      headSha: input.reviewContext.headSha,
      mode: input.reviewContext.mode,
      checkIds: input.reviewContext.checkIds,
      catalogRevision: input.reviewContext.catalogRevision,
      createdAt: sql`statement_timestamp()`,
    });
  }
  const row = await readDispatch(tx, createdId);
  const payload = {
    dispatchId: row.id,
    dispatchAttemptId: row.dispatchAttemptId,
    issueId: input.issueId,
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    purpose: input.purpose,
    ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    ...(input.harness === undefined ? {} : { harness: input.harness }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.effort === undefined ? {} : { effort: input.effort }),
    ...(input.reviewContext === undefined
      ? {}
      : {
          review: {
            baseSha: input.reviewContext.baseSha,
            headSha: input.reviewContext.headSha,
            mode: input.reviewContext.mode,
            checkIds: input.reviewContext.checkIds,
            catalogRevision: input.reviewContext.catalogRevision,
          },
        }),
    ...(input.fixContext === undefined
      ? {}
      : {
          feedback: input.fixContext.feedback,
          fix: input.fixContext.fix,
        }),
  };
  return { row, payload };
}

/** Create a Dispatch when the caller already holds the project and issue FOR UPDATE locks. */
async function insertDispatchLocked(
  tx: DbTransaction,
  input: DispatchCreationInput,
): Promise<Dispatch> {
  const [uncertain] = await tx
    .select({ id: runnerDispatches.id })
    .from(runnerDispatches)
    .where(
      and(eq(runnerDispatches.issueId, input.issueId), eq(runnerDispatches.state, "uncertain")),
    )
    .limit(1);
  if (uncertain !== undefined) throw new RunnersError("dispatch_uncertain");
  if (input.purpose === WorkSessionPurpose.enum.implementation) {
    // Every call site sets requestedByHumanId to the Runner host's owner human.
    await assertIssueDispatchable(tx, input.issueId, input.requestedByHumanId);
  } else if (input.reviewContext === undefined) {
    throw new RunnersError("review_confirmation_required");
  }
  const { row, payload } = await insertDispatchRow(tx, input);
  await enqueueRunnerCommand(tx, {
    runnerId: input.runnerId,
    dispatch: { id: row.id, dispatchAttemptId: row.dispatchAttemptId },
    kind: "dispatch",
    payload,
  });
  return toDispatch(row);
}

type ParsedIssueTarget =
  | { kind: "id"; id: string }
  | { kind: "key"; prefix: string; number: number; projectKeyHint: string | undefined };

function parseIssueTarget(target: string): ParsedIssueTarget {
  let value = target.trim();
  let projectKeyHint: string | undefined;
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      const parts = parsed.pathname.split("/").filter((part) => part !== "");
      const issueIndex = parts.lastIndexOf("issues");
      const candidate = issueIndex >= 0 ? parts[issueIndex + 1] : parts.at(-1);
      if (candidate === undefined) throw new Error("no issue in URL");
      const projectIndex = parts.indexOf("projects");
      if (projectIndex >= 0) projectKeyHint = parts[projectIndex + 1];
      value = decodeURIComponent(candidate);
    } catch (error) {
      throw new RunnersError(
        "issue_not_found",
        undefined,
        `Could not read an issue from the URL: ${String(error)}`,
      );
    }
  }
  const key = /^([A-Z][A-Z0-9]{1,9})-(\d+)$/i.exec(value);
  if (key !== null && key[1] !== undefined && key[2] !== undefined) {
    // `issues.number` is int4; an oversized key must be a clean 404, never a
    // Postgres 22003 overflow surfacing as a 500.
    const number = Number(key[2]);
    if (!Number.isSafeInteger(number) || number < 1 || number > 2_147_483_647) {
      throw new RunnersError("issue_not_found");
    }
    return {
      kind: "key",
      prefix: key[1].toUpperCase(),
      number,
      projectKeyHint: projectKeyHint?.toUpperCase(),
    };
  }
  return { kind: "id", id: value };
}

const workspaceSlug = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");

/**
 * Every workspace a human can see: their personal workspace plus non-suspended
 * shared memberships, deduplicated and in stable id order. Shared by
 * `resolveIssueForHost` and `listTargets` (#265).
 */
async function listHostWorkspaces(tx: DbTransaction, humanId: string) {
  const personal = await tx
    .select({ id: workspaces.id, name: workspaces.name, kind: workspaces.kind })
    .from(workspaces)
    .where(eq(workspaces.personalOwnerHumanId, humanId))
    .orderBy(workspaces.id);
  const shared = await tx
    .select({ id: workspaces.id, name: workspaces.name, kind: workspaces.kind })
    .from(workspaces)
    .innerJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, workspaces.id),
        eq(workspaceMemberships.humanId, humanId),
        isNull(workspaceMemberships.suspendedAt),
      ),
    )
    .orderBy(workspaces.id);
  return [...new Map([...personal, ...shared].map((row) => [row.id, row])).values()];
}

/**
 * Resolve a CLI target across every workspace the Runner host owner can see,
 * requiring Contribute access. A key matching two workspaces is never guessed:
 * the error lists them so the caller can pass --workspace.
 */
async function resolveIssueForHost(
  deps: RunnersDeps,
  tx: DbTransaction,
  credential: string | undefined,
  request: IssueResolveRequest,
): Promise<IssueResolveResponse> {
  const host = await readHostByCredential(tx, credential);
  const parsed = parseIssueTarget(request.target);
  const scopes = await listHostWorkspaces(tx, host.humanId);
  const candidates =
    request.workspace === undefined
      ? scopes
      : scopes.filter(
          (scope) =>
            scope.id === request.workspace ||
            scope.name.toLowerCase() === request.workspace?.toLowerCase() ||
            workspaceSlug(scope.name) === request.workspace?.toLowerCase(),
        );
  if (candidates.length === 0) throw new RunnersError("workspace_not_found");

  const matches: IssueResolveResponse[] = [];
  for (const scope of candidates) {
    const projectsInScope = await tx
      .select({ id: projects.id, key: projects.key })
      .from(projects)
      .where(and(eq(projects.workspaceId, scope.id), isNull(projects.deletedAt)));
    if (projectsInScope.length === 0) continue;
    const ceiling = await deps.projectAccessCeiling(
      tx,
      scope.id,
      host.humanId,
      projectsInScope.map((project) => project.id),
    );
    const actionable = projectsInScope.filter(
      (project) =>
        (parsed.kind !== "key" ||
          parsed.projectKeyHint === undefined ||
          project.key.toUpperCase() === parsed.projectKeyHint) &&
        hasAccess(ceiling.get(project.id), "contribute", deps.projectAccessAtLeast),
    );
    if (actionable.length === 0) continue;
    const projectIds = actionable.map((project) => project.id);
    const rows = await tx
      .select({
        id: issues.id,
        projectId: issues.projectId,
        number: issues.number,
        title: issues.title,
        deletedAt: issues.deletedAt,
        key: projects.key,
      })
      .from(issues)
      .innerJoin(projects, eq(issues.projectId, projects.id))
      .where(
        and(
          inArray(issues.projectId, projectIds),
          isNull(issues.deletedAt),
          isNull(projects.deletedAt),
          parsed.kind === "id"
            ? eq(issues.id, parsed.id)
            : and(eq(projects.key, parsed.prefix), eq(issues.number, parsed.number)),
        ),
      )
      .limit(5);
    for (const row of rows) {
      matches.push({
        issueId: row.id,
        workspaceId: scope.id,
        workspaceName: scope.name,
        projectId: row.projectId,
        projectKey: row.key,
        identifier: `${row.key}-${row.number}`,
        number: row.number,
        title: row.title,
      });
    }
  }
  if (matches.length === 0) throw new RunnersError("issue_not_found");
  if (matches.length > 1) {
    const listing = matches
      .map((match) => `${match.identifier} in ${match.workspaceName} (${match.workspaceId})`)
      .join("; ");
    throw new RunnersError(
      "issue_ambiguous",
      undefined,
      `Matches ${matches.length} workspaces: ${listing}`,
    );
  }
  return matches[0]!;
}

type ReviewPreflightRow = typeof reviewPreflights.$inferSelect;
type ReviewConfirmationRow = typeof reviewPreflightConfirmations.$inferSelect;
type FixCommitPreflightRow = typeof fixCommitPreflights.$inferSelect;
type FixCommitConfirmationRow = typeof fixCommitConfirmations.$inferSelect;

function fixQueueRequestHash(input: {
  confirmationId: string;
  body: string;
  prompt: string | undefined;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        confirmationId: input.confirmationId,
        body: input.body,
        prompt: input.prompt ?? null,
      }),
    )
    .digest("hex");
}

function toFixCommitConfirmation(row: FixCommitConfirmationRow): FixCommitConfirmation {
  return {
    id: row.id,
    preflightId: row.preflightId,
    issueId: row.issueId,
    reviewVisitId: row.reviewVisitId,
    requirementsRevisionId: row.requirementsRevisionId,
    expectedReviewDispatchId: row.expectedReviewDispatchId,
    expectedReviewAttemptId: row.expectedReviewAttemptId,
    runnerId: row.runnerId,
    agentId: row.agentId,
    harness: row.harness,
    model: row.model,
    effort: row.effort,
    resolvedCommit: row.resolvedCommit,
    confirmedByHumanId: row.confirmedByHumanId,
    createdAt: row.createdAt.toISOString(),
  };
}

function toFixCommitPreflight(
  row: FixCommitPreflightRow,
  runnerDisplayName: string | null,
  confirmation: FixCommitConfirmationRow | undefined,
  includeConfirmation: boolean,
): FixCommitPreflight {
  return {
    id: row.id,
    issueId: row.issueId,
    runnerId: row.runnerId,
    runnerDisplayName,
    agentId: row.agentId,
    harness: row.harness,
    model: row.model,
    effort: row.effort,
    reviewVisitId: row.reviewVisitId,
    requirementsRevisionId: row.requirementsRevisionId,
    expectedReviewDispatchId: row.expectedReviewDispatchId,
    expectedReviewAttemptId: row.expectedReviewAttemptId,
    source: row.source,
    sourceReportId: row.sourceReportId,
    state: row.state,
    revisionInput: row.revisionInput,
    resolvedCommit: row.resolvedCommit,
    failureReason: row.failureReason,
    failureMessage: fixCommitPreflightFailureMessage(row.failureReason),
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    confirmation:
      includeConfirmation && confirmation !== undefined
        ? toFixCommitConfirmation(confirmation)
        : null,
  };
}

function throwFixCommitIssueEligibilityFailure(assessment: FixCommitEligibilityAssessment): never {
  throw new RunnersError(
    "fix_commit_not_eligible",
    undefined,
    fixCommitEligibilityDetail(assessment),
  );
}

function throwFixCommitRunnerEligibilityFailure(assessment: FixCommitEligibilityAssessment): never {
  const kind = fixCommitRunnerFailureCode(assessment.reasons);
  const detail = fixCommitEligibilityDetail(assessment);
  if (
    kind === "pinned_commit_capability_unsupported" ||
    kind === "harness_unavailable" ||
    kind === "fix_commit_not_eligible"
  ) {
    throw new RunnersError(kind, undefined, detail);
  }
  throw new RunnersError(kind);
}

function toReviewTargetConfirmation(row: ReviewConfirmationRow): ReviewTargetConfirmation {
  return {
    id: row.id,
    preflightId: row.preflightId,
    issueId: row.issueId,
    runnerId: row.runnerId,
    reviewVisitId: row.reviewVisitId,
    requirementsRevisionId: row.requirementsRevisionId,
    baseCommit: row.baseCommit,
    headCommit: row.headCommit,
    confirmedByHumanId: row.confirmedByHumanId,
    createdAt: row.createdAt.toISOString(),
  };
}

function toReviewPreflight(
  row: ReviewPreflightRow,
  runnerDisplayName: string | null,
  confirmation: ReviewConfirmationRow | undefined,
  includeConfirmation: boolean,
): ReviewPreflight {
  return {
    id: row.id,
    issueId: row.issueId,
    runnerId: row.runnerId,
    runnerDisplayName,
    reviewVisitId: row.reviewVisitId,
    requirementsRevisionId: row.requirementsRevisionId,
    source: row.source,
    state: row.state,
    baseInput: row.baseInput,
    headInput: row.headInput,
    baseCommit: row.baseCommit,
    headCommit: row.headCommit,
    fileCount: row.fileCount,
    additions: row.additions,
    deletions: row.deletions,
    files: row.files,
    filesTruncated: row.filesTruncated,
    failureReason: row.failureReason,
    failureSide: row.failureSide,
    failureMessage: reviewPreflightFailureMessage(row.failureReason, row.failureSide),
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    confirmation:
      includeConfirmation && confirmation !== undefined
        ? toReviewTargetConfirmation(confirmation)
        : null,
  };
}

function throwIssueEligibilityFailure(assessment: ReviewEligibilityAssessment): never {
  throw new RunnersError("review_not_eligible", undefined, eligibilityDetail(assessment));
}

function throwRunnerEligibilityFailure(assessment: ReviewEligibilityAssessment): never {
  const kind = reviewRunnerFailureCode(assessment.reasons);
  const detail = assessment.reasons.map((reason) => reason.message).join(" ");
  if (kind === "review_capability_unsupported" || kind === "review_not_eligible") {
    throw new RunnersError(kind, undefined, detail);
  }
  throw new RunnersError(kind);
}

export function createRunnersService(deps: RunnersDeps) {
  const { db, publicUrl, projectAccessCeiling, projectAccessAtLeast, claimWorkSession } = deps;
  const stream = createStreamHelpers(deps);
  // ONE listener for the whole replica, lazily started on the first long-poll.
  const notifier = deps.sql === undefined ? undefined : createCommandNotifier(deps.sql);
  const reviewGateEnabled = () =>
    deps.reviewInspectionEnabled === true || deps.integrationReviewAttempts === true;
  const reviewVerificationGateEnabled = () =>
    deps.reviewVerificationEnabled === true && reviewGateEnabled();
  // #442: independent of AI review gates so send-back & re-dispatch rolls out on its own flag.
  const fixCommitGateEnabled = () => deps.sendBackRedispatchEnabled === true;

  /** Live host/runner/workspace/project check shared by poll and ack. */
  const readRunnerAccessForCommands = async (
    tx: DbTransaction,
    credential: string | undefined,
    runnerId: string,
  ) => {
    const host = await readHostByCredential(tx, credential, true);
    const [joined] = await tx
      .select({
        hostId: runners.hostId,
        workspaceId: runners.workspaceId,
        projectId: runners.projectId,
        runnerRevokedAt: runners.revokedAt,
        hostRevokedAt: runnerHosts.revokedAt,
        projectDeletedAt: projects.deletedAt,
      })
      .from(runners)
      .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
      .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
      .innerJoin(projects, eq(runners.projectId, projects.id))
      .where(eq(runners.id, runnerId))
      .limit(1);
    if (joined === undefined || joined.hostId !== host.host.id) {
      throw new RunnersError("runner_not_found");
    }
    let revoked =
      joined.runnerRevokedAt !== null ||
      joined.hostRevokedAt !== null ||
      joined.projectDeletedAt !== null ||
      host.deactivatedAt !== null;
    if (!revoked && !(await canSeeWorkspace(tx, joined.workspaceId, host.humanId))) {
      revoked = true;
    }
    if (!revoked) {
      const ceiling = await projectAccessCeiling(tx, joined.workspaceId, host.humanId, [
        joined.projectId,
      ]);
      if (!hasAccess(ceiling.get(joined.projectId), "read", projectAccessAtLeast)) {
        revoked = true;
      }
    }
    return { host, joined, revoked };
  };

  return {
    async createDeviceCode(input: CreateDeviceCodeRequest): Promise<DeviceCodeResponse> {
      const deviceCode = `${DEVICE_CODE_PREFIX}${randomBytes(32).toString("hex")}`;
      const userCode = randomUserCode();
      const [row] = await db
        .insert(runnerDeviceCodes)
        .values({
          id: randomUUID(),
          deviceCodeHash: tokenHash(deviceCode),
          userCode,
          verifierHash: input.verifierHash,
          hostDisplayName: input.hostDisplayName,
          platform: input.platform,
          expiresAt: sql`statement_timestamp() + interval '10 minutes'`,
        })
        .returning({ expiresAt: runnerDeviceCodes.expiresAt });
      return {
        deviceCode,
        userCode,
        verificationUri: `${publicUrl.replace(/\/$/, "")}/device?code=${encodeURIComponent(userCode)}`,
        expiresAt: row!.expiresAt.toISOString(),
      };
    },

    async previewDeviceCode(userCode: string) {
      const [row] = await db
        .select({ code: runnerDeviceCodes, notExpired: deviceCodeNotExpired })
        .from(runnerDeviceCodes)
        .where(
          and(
            eq(runnerDeviceCodes.userCode, userCode),
            isNull(runnerDeviceCodes.usedAt),
            isNull(runnerDeviceCodes.approvedAt),
          ),
        );
      if (row === undefined) throw new RunnersError("device_code_invalid");
      const state = effectiveDeviceCodeState({
        approved: row.code.approvedAt !== null,
        used: row.code.usedAt !== null,
        expired: !row.notExpired,
      });
      if (!canPreviewDeviceCode(state) || row.code.failedAttempts >= MAX_FAILED_VERIFIER_ATTEMPTS) {
        throw new RunnersError("device_code_invalid");
      }
      return {
        userCode: row.code.userCode,
        hostDisplayName: row.code.hostDisplayName,
        platform: row.code.platform,
        expiresAt: row.code.expiresAt.toISOString(),
      };
    },

    async approveDeviceCode(account: SessionAccount | null, userCode: string) {
      const human = requireAccount(account);
      // Failures are returned from the transaction (rather than thrown) so that
      // the rate-limit increment commits before the caller sees the error.
      const result = await db.transaction(async (tx) => {
        // Lock the human's attempt row so concurrent typos cannot bypass the cap.
        await tx
          .insert(runnerDeviceCodeAttempts)
          .values({ humanId: human.humanId, failedCount: 0 })
          .onConflictDoNothing();
        const [attempt] = await lockRows(
          tx,
          tx
            .select({
              failedCount: runnerDeviceCodeAttempts.failedCount,
              expired: attemptWindowExpired,
            })
            .from(runnerDeviceCodeAttempts)
            .where(eq(runnerDeviceCodeAttempts.humanId, human.humanId)),
          runnerDeviceCodeAttempts,
          { strength: "update", orderById: false },
        );
        let failedCount = attempt?.failedCount ?? 0;
        if (attempt?.expired === true && failedCount > 0) {
          await tx
            .update(runnerDeviceCodeAttempts)
            .set({ failedCount: 0, windowStartedAt: sql`statement_timestamp()` })
            .where(eq(runnerDeviceCodeAttempts.humanId, human.humanId));
          failedCount = 0;
        }
        if (failedCount >= MAX_FAILED_USER_CODE_ATTEMPTS) {
          return { error: "device_code_rate_limited" as const };
        }

        const [row] = await lockRows(
          tx,
          tx
            .select({ code: runnerDeviceCodes, notExpired: deviceCodeNotExpired })
            .from(runnerDeviceCodes)
            .where(
              and(
                eq(runnerDeviceCodes.userCode, userCode),
                isNull(runnerDeviceCodes.usedAt),
                isNull(runnerDeviceCodes.approvedAt),
                sql`${runnerDeviceCodes.failedAttempts} < ${MAX_FAILED_VERIFIER_ATTEMPTS}`,
              ),
            ),
          runnerDeviceCodes,
          { strength: "update" },
        );
        if (row === undefined) {
          await tx
            .update(runnerDeviceCodeAttempts)
            .set({
              failedCount: sql`least(${runnerDeviceCodeAttempts.failedCount} + 1, ${MAX_FAILED_USER_CODE_ATTEMPTS})`,
            })
            .where(eq(runnerDeviceCodeAttempts.humanId, human.humanId));
          return { error: "device_code_invalid" as const };
        }
        const state = effectiveDeviceCodeState({
          approved: row.code.approvedAt !== null,
          used: row.code.usedAt !== null,
          expired: !row.notExpired,
        });
        if (state === "expired") return { error: "device_code_expired" as const };
        if (!canApproveDeviceCode(state)) return { error: "device_code_invalid" as const };

        await tx
          .update(runnerDeviceCodes)
          .set({ humanId: human.humanId, approvedAt: sql`statement_timestamp()` })
          .where(eq(runnerDeviceCodes.id, row.code.id));
        // A successful approval clears the human's failed-attempt window.
        await tx
          .delete(runnerDeviceCodeAttempts)
          .where(eq(runnerDeviceCodeAttempts.humanId, human.humanId));
        return { hostDisplayName: row.code.hostDisplayName, platform: row.code.platform };
      });
      if ("error" in result) throw new RunnersError(result.error);
      return result;
    },

    async exchangeDeviceCode(input: ExchangeDeviceCodeRequest): Promise<HostCredentialResponse> {
      // As above, verifier failures must commit their capped increment.
      const result = await db.transaction(async (tx) => {
        const [row] = await lockRows(
          tx,
          tx
            .select({ code: runnerDeviceCodes, notExpired: deviceCodeNotExpired })
            .from(runnerDeviceCodes)
            .where(eq(runnerDeviceCodes.deviceCodeHash, tokenHash(input.deviceCode))),
          runnerDeviceCodes,
          { strength: "update" },
        );
        if (row === undefined) return { error: "device_code_invalid" as const };
        const state = effectiveDeviceCodeState({
          approved: row.code.approvedAt !== null && row.code.humanId !== null,
          used: row.code.usedAt !== null,
          expired: !row.notExpired,
        });
        if (state === "used") return { error: "device_code_used" as const };
        if (state === "expired") return { error: "device_code_expired" as const };
        if (state !== "approved") return { error: "device_code_pending" as const };
        if (row.code.failedAttempts >= MAX_FAILED_VERIFIER_ATTEMPTS)
          return { error: "too_many_attempts" as const };

        if (row.code.verifierHash !== tokenHash(input.verifier)) {
          await tx
            .update(runnerDeviceCodes)
            .set({
              failedAttempts: sql`least(${runnerDeviceCodes.failedAttempts} + 1, ${MAX_FAILED_VERIFIER_ATTEMPTS})`,
            })
            .where(eq(runnerDeviceCodes.id, row.code.id));
          return { error: "invalid_verifier" as const };
        }

        const humanId = row.code.humanId;
        if (humanId === null) return { error: "device_code_pending" as const };
        const [human] = await tx
          .select({ deactivatedAt: humans.deactivatedAt })
          .from(humans)
          .where(eq(humans.id, humanId));
        if (human === undefined || human.deactivatedAt !== null)
          return { error: "invalid_credential" as const };

        const credential = `${HOST_CREDENTIAL_PREFIX}${randomBytes(32).toString("hex")}`;
        const [host] = await tx
          .insert(runnerHosts)
          .values({
            id: randomUUID(),
            humanId,
            displayName: row.code.hostDisplayName,
            platform: row.code.platform,
            credentialHash: tokenHash(credential),
            lastSeenAt: sql`statement_timestamp()`,
          })
          .returning();
        await tx
          .update(runnerDeviceCodes)
          .set({ usedAt: sql`statement_timestamp()` })
          .where(eq(runnerDeviceCodes.id, row.code.id));
        return {
          credential: {
            hostId: host!.id,
            credential,
            displayName: host!.displayName,
            platform: host!.platform,
          },
        };
      });
      if ("error" in result) throw new RunnersError(result.error);
      return result.credential;
    },

    async registerRunner(
      credential: string | undefined,
      input: RegisterRunnerRequest,
    ): Promise<Runner> {
      const attempt = () =>
        db.transaction(async (tx) => {
          const host = await readHostByCredential(tx, credential);
          // Hold FOR SHARE on the host owner's humans row (conflicts with
          // deactivation's FOR NO KEY UPDATE on deactivated_at) so a concurrent
          // deactivation cannot miss a newly inserted runner.
          const [owner] = await lockRows(
            tx,
            tx
              .select({ id: humans.id, deactivatedAt: humans.deactivatedAt })
              .from(humans)
              .where(eq(humans.id, host.humanId))
              .limit(1),
            humans,
            { strength: "share" },
          );
          if (owner === undefined || owner.deactivatedAt !== null) {
            throw new RunnersError("invalid_credential");
          }
          // Workspace first: never reveal whether a project id exists in a workspace
          // the host owner cannot see.
          if (!(await canSeeWorkspace(tx, input.workspaceId, host.humanId))) {
            throw new RunnersError("workspace_not_found");
          }
          const [project] = await tx
            .select()
            .from(projects)
            .where(
              and(
                eq(projects.id, input.projectId),
                eq(projects.workspaceId, input.workspaceId),
                isNull(projects.deletedAt),
              ),
            );
          if (project === undefined) throw new RunnersError("project_not_found");
          const ceiling = await projectAccessCeiling(tx, input.workspaceId, host.humanId, [
            input.projectId,
          ]);
          if (!hasAccess(ceiling.get(input.projectId), "contribute", projectAccessAtLeast)) {
            throw new RunnersError("project_not_found");
          }

          let agentId: string;
          if (input.agentId === undefined) {
            const [defaultAgent] = await lockRows(
              tx,
              tx
                .select({ id: agents.id })
                .from(agents)
                .where(and(eq(agents.humanId, host.humanId), isNull(agents.deletedAt)))
                .orderBy(agents.createdAt, agents.id)
                .limit(1),
              agents,
              { strength: "key share", orderById: false },
            );
            if (defaultAgent === undefined) throw new RunnersError("no_default_agent");
            agentId = defaultAgent.id;
          } else {
            const [ownedAgent] = await lockRows(
              tx,
              tx
                .select({ id: agents.id, deletedAt: agents.deletedAt })
                .from(agents)
                .where(and(eq(agents.id, input.agentId), eq(agents.humanId, host.humanId))),
              agents,
              { strength: "key share" },
            );
            if (ownedAgent === undefined || ownedAgent.deletedAt !== null) {
              throw new RunnersError("agent_not_found");
            }
            agentId = ownedAgent.id;
          }

          // Hold FOR SHARE on a shared-workspace membership through runner
          // insertion so a concurrent member removal or deactivation (which
          // takes FOR UPDATE) cannot miss a newly inserted runner.
          const [workspace] = await tx
            .select({ kind: workspaces.kind })
            .from(workspaces)
            .where(eq(workspaces.id, input.workspaceId))
            .limit(1);
          if (workspace?.kind === "shared") {
            const [membership] = await lockRows(
              tx,
              tx
                .select({
                  id: workspaceMemberships.id,
                  suspendedAt: workspaceMemberships.suspendedAt,
                })
                .from(workspaceMemberships)
                .where(
                  and(
                    eq(workspaceMemberships.workspaceId, input.workspaceId),
                    eq(workspaceMemberships.humanId, host.humanId),
                  ),
                )
                .limit(1),
              workspaceMemberships,
              { strength: "share" },
            );
            if (membership === undefined || membership.suspendedAt !== null) {
              throw new RunnersError("workspace_not_found");
            }
          }

          // The runner sends an opaque digest of its checkout, never a local path.
          // Ephemeral one-shot runners are single-use: salt their stored fingerprint
          // so they can coexist with a persistent Runner on the same checkout without
          // colliding on the partial unique index or clobbering its state.
          const fingerprint = input.ephemeral
            ? tokenHash(`ephemeral:${randomUUID()}:${input.repoFingerprint}`)
            : input.repoFingerprint;
          const [existing] = input.ephemeral
            ? []
            : await lockRows(
                tx,
                tx
                  .select({ id: runners.id, harnessCatalog: runners.harnessCatalog })
                  .from(runners)
                  .where(
                    and(
                      eq(runners.hostId, host.host.id),
                      eq(runners.workspaceId, input.workspaceId),
                      eq(runners.projectId, input.projectId),
                      eq(runners.repoFingerprint, fingerprint),
                      isNull(runners.revokedAt),
                    ),
                  ),
                runners,
                { strength: "update" },
              );
          if (existing !== undefined) {
            // A re-register starts a new Runner process whose denial proofs have
            // not run yet. Keep ordinary cached discovery data (harnesses,
            // models, known efforts) when the catalog is omitted, empty or
            // partial, but never carry forward reviewSupport from an older process.
            const priorCatalog = stripHarnessCatalogReviewSupport(existing.harnessCatalog);
            const nextCatalog =
              input.harnessCatalog === undefined || input.harnessCatalog.harnesses.length === 0
                ? priorCatalog
                : validatedCatalog(mergeHarnessCatalog(priorCatalog, input.harnessCatalog));
            await tx
              .update(runners)
              .set({
                agentId,
                displayName: input.displayName ?? host.host.displayName,
                capabilities: input.capabilities,
                maxConcurrency: input.maxConcurrency,
                activeSlotCount: 0,
                lastSeenAt: sql`statement_timestamp()`,
                disconnectedAt: null,
                harnessCatalog: nextCatalog,
              })
              .where(eq(runners.id, existing.id));
            const row = await joinRunner(tx, existing.id);
            if (row === undefined) throw new RunnersError("runner_not_found");
            return toRunnerResponse(row);
          }

          const [created] = await tx
            .insert(runners)
            .values({
              id: randomUUID(),
              hostId: host.host.id,
              workspaceId: input.workspaceId,
              projectId: input.projectId,
              agentId,
              displayName: input.displayName ?? host.host.displayName,
              repoFingerprint: fingerprint,
              capabilities: input.capabilities,
              maxConcurrency: input.maxConcurrency,
              activeSlotCount: 0,
              harnessCatalog:
                input.harnessCatalog === undefined
                  ? EMPTY_CATALOG
                  : validatedCatalog(input.harnessCatalog),
            })
            .returning({ id: runners.id });
          const row = await joinRunner(tx, created!.id);
          if (row === undefined) throw new RunnersError("runner_not_found");
          return toRunnerResponse(row);
        });

      try {
        return await attempt();
      } catch (error) {
        if (
          !input.ephemeral &&
          uniqueConstraintName(error) === "runners_one_per_host_workspace_project_fingerprint"
        ) {
          return attempt();
        }
        throw error;
      }
    },

    /**
     * Publishes a Runner's live Harness catalog. The submitted catalog is
     * merged with the stored one so a slower startup probe or later refresh
     * never regresses a previously known model's effort levels (issue #240).
     */
    async updateRunnerCatalog(
      credential: string | undefined,
      runnerId: string,
      input: HarnessCatalog,
    ): Promise<Runner> {
      return db.transaction(async (tx) => {
        const { runner } = await authenticateHostRunnerForDeps(deps, tx, credential, runnerId);
        const merged = validatedCatalog(mergeHarnessCatalog(runner.harnessCatalog, input));
        await tx.update(runners).set({ harnessCatalog: merged }).where(eq(runners.id, runnerId));
        const row = await joinRunner(tx, runnerId);
        if (row === undefined) throw new RunnersError("runner_not_found");
        return toRunnerResponse(row);
      });
    },

    async heartbeat(credential: string | undefined, runnerId: string, input: HeartbeatRequest) {
      return db.transaction(async (tx) => {
        const host = await readHostByCredential(tx, credential);
        const [runner] = await lockRows(
          tx,
          tx.select().from(runners).where(eq(runners.id, runnerId)),
          runners,
          { strength: "update" },
        );
        if (runner === undefined || runner.hostId !== host.host.id)
          throw new RunnersError("runner_not_found");
        if (runner.revokedAt !== null) throw new RunnersError("runner_revoked");
        if (!(await canSeeWorkspace(tx, runner.workspaceId, host.humanId))) {
          throw new RunnersError("runner_revoked");
        }
        const ceiling = await projectAccessCeiling(tx, runner.workspaceId, host.humanId, [
          runner.projectId,
        ]);
        const [project] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.id, runner.projectId), isNull(projects.deletedAt)))
          .limit(1);
        if (
          project === undefined ||
          !hasAccess(ceiling.get(runner.projectId), "read", projectAccessAtLeast)
        ) {
          throw new RunnersError("runner_revoked");
        }
        if (input.activeSlotCount > runner.maxConcurrency)
          throw new RunnersError("slot_count_invalid");

        await tx
          .update(runners)
          .set({
            lastSeenAt: sql`statement_timestamp()`,
            activeSlotCount: input.activeSlotCount,
            disconnectedAt: null,
          })
          .where(eq(runners.id, runnerId));
        await tx
          .update(runnerHosts)
          .set({ lastSeenAt: sql`statement_timestamp()` })
          .where(eq(runnerHosts.id, host.host.id));
        const row = await joinRunner(tx, runnerId);
        if (row === undefined) throw new RunnersError("runner_not_found");
        return toRunnerResponse(row);
      });
    },

    /**
     * Owner-only on-demand discovery (#242). The runner row is locked before the
     * cooldown read, so two concurrent requests for the same runner serialize
     * and the second sees the first committed command under READ COMMITTED.
     */
    async probeCatalog(
      account: SessionAccount | null,
      runnerId: string,
      input: CatalogProbeRequest,
    ): Promise<CatalogProbeResponse> {
      const human = requireAccount(account);
      return db.transaction(async (tx) => {
        const [joined] = await tx
          .select({
            runner: runnerFields,
            hostHumanId: runnerHosts.humanId,
            hostRevokedAt: runnerHosts.revokedAt,
            deactivatedAt: humans.deactivatedAt,
          })
          .from(runners)
          .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
          .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
          .where(eq(runners.id, runnerId))
          .limit(1);
        if (joined === undefined) throw new RunnersError("runner_not_found");

        // Live workspace/project access for the human deciding to probe: a
        // non-member gets 404, a teammate who is not the owner gets 403.
        if (!(await canSeeWorkspace(tx, joined.runner.workspaceId, human.humanId))) {
          throw new RunnersError("workspace_not_found");
        }
        const callerCeiling = await projectAccessCeiling(
          tx,
          joined.runner.workspaceId,
          human.humanId,
          [joined.runner.projectId],
        );
        if (!hasAccess(callerCeiling.get(joined.runner.projectId), "read", projectAccessAtLeast)) {
          throw new RunnersError("project_not_found");
        }
        if (joined.hostHumanId !== human.humanId) throw new RunnersError("runner_forbidden");
        if (
          joined.hostRevokedAt !== null ||
          joined.runner.revokedAt !== null ||
          joined.deactivatedAt !== null ||
          joined.runner.presence === "offline"
        ) {
          throw new RunnersError("runner_unavailable");
        }
        const hostCeiling = await projectAccessCeiling(
          tx,
          joined.runner.workspaceId,
          joined.hostHumanId,
          [joined.runner.projectId],
        );
        if (!hasAccess(hostCeiling.get(joined.runner.projectId), "read", projectAccessAtLeast)) {
          throw new RunnersError("runner_unavailable");
        }

        const kind = input.kind === "model" ? "probe_model" : "probe_catalog";
        let payload: { harness: string; model: string } | Record<string, never>;
        if (input.kind === "model") {
          const harnesses = joined.runner.harnessCatalog?.harnesses ?? [];
          const entry = harnesses.find((item) => item.id === input.harness);
          if (harnesses.length > 0 && entry === undefined) {
            throw new RunnersError("harness_unavailable", undefined, input.harness);
          }
          if (entry !== undefined && !entry.models.some((model) => model.id === input.model)) {
            throw new RunnersError("harness_unavailable", undefined, input.model);
          }
          payload = { harness: input.harness, model: input.model };
        } else {
          payload = {};
        }

        // allocateCommandSeqs locks the runner row in ascending id order; every
        // outbox writer follows that order, so the cooldown check cannot race.
        const seqs = await allocateCommandSeqs(tx, [runnerId]);
        const filters = [
          eq(runnerCommands.runnerId, runnerId),
          eq(runnerCommands.kind, kind),
          gt(
            runnerCommands.createdAt,
            sql`statement_timestamp() - make_interval(secs => ${PROBE_COOLDOWN_SECONDS})`,
          ),
        ];
        if (input.kind === "model") {
          filters.push(sql`${runnerCommands.payload} @> ${JSON.stringify(payload)}::jsonb`);
        }
        const [recent] = await tx
          .select({ id: runnerCommands.id })
          .from(runnerCommands)
          .where(and(...filters))
          .limit(1);
        if (recent !== undefined) {
          throw new RunnersError("probe_rate_limited", PROBE_COOLDOWN_SECONDS);
        }

        const seq = seqs.next(runnerId);
        const command =
          input.kind === "model"
            ? await insertRunnerCommand(tx, {
                runnerId,
                kind: "probe_model",
                payload: { harness: input.harness, model: input.model },
                seq,
                ttlSeconds: PROBE_COMMAND_TTL_SECONDS,
              })
            : await insertRunnerCommand(tx, {
                runnerId,
                kind: "probe_catalog",
                payload: {},
                seq,
                ttlSeconds: PROBE_COMMAND_TTL_SECONDS,
              });
        if (command === undefined) throw new RunnersError("runner_not_found");
        return {
          commandId: command.id,
          kind,
          cooldownSeconds: PROBE_COOLDOWN_SECONDS,
        };
      });
    },
    async listWorkspaceRunners(
      account: SessionAccount | null,
      workspaceId: string,
    ): Promise<WorkspaceRunnersFleet> {
      const human = requireAccount(account);
      return db.transaction(async (tx) => {
        if (!(await canSeeWorkspace(tx, workspaceId, human.humanId))) {
          throw new RunnersError("workspace_not_found");
        }
        const rows = await tx
          .select({ runner: runnerFields, host: runnerHosts })
          .from(runners)
          .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
          .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
          .innerJoin(projects, eq(runners.projectId, projects.id))
          .where(
            and(
              eq(runners.workspaceId, workspaceId),
              isNull(runners.revokedAt),
              isNull(runnerHosts.revokedAt),
              isNull(humans.deactivatedAt),
              isNull(projects.deletedAt),
            ),
          );
        const projectIds = [...new Set(rows.map((row) => row.runner.projectId))];
        const ceiling = await projectAccessCeiling(tx, workspaceId, human.humanId, projectIds);
        const visible = rows.filter((row) =>
          hasAccess(ceiling.get(row.runner.projectId), "read", projectAccessAtLeast),
        );

        const byHost = new Map<string, FleetRunnerHost>();
        for (const row of visible) {
          const runner = toRunnerResponse(row.runner);
          const canRevoke = row.host.humanId === human.humanId;
          let group = byHost.get(row.host.id);
          if (group === undefined) {
            group = { host: toHostResponse(row.host), presence: "offline", canRevoke, runners: [] };
            byHost.set(row.host.id, group);
          }
          const fleetRunner: FleetRunner = {
            ...runner,
            hostDisplayName: row.host.displayName,
            hostPlatform: row.host.platform,
            canRevoke,
          };
          group.runners.push(fleetRunner);
          if (
            runner.presence === "busy" ||
            (group.presence === "offline" && runner.presence === "online")
          ) {
            group.presence = runner.presence === "busy" ? "busy" : "online";
          }
        }
        return { hosts: [...byHost.values()] };
      });
    },

    /**
     * Owner-only manual dispatch. A teammate with project access can see the
     * Runner in the Fleet but gets 403 here; a non-member gets 404 on the issue.
     */
    async createDispatch(
      account: SessionAccount | null,
      issueId: string,
      runnerId: string,
      input: CreateDispatchRequest,
    ): Promise<Dispatch> {
      const human = requireAccount(account);
      const purpose = input.purpose ?? WorkSessionPurpose.enum.implementation;
      return db.transaction(async (tx) => {
        const [issue] = await tx
          .select({
            id: issues.id,
            projectId: issues.projectId,
            workspaceId: projects.workspaceId,
            deletedAt: issues.deletedAt,
          })
          .from(issues)
          .innerJoin(projects, eq(issues.projectId, projects.id))
          .where(and(eq(issues.id, issueId), isNull(projects.deletedAt)))
          .limit(1);
        if (
          issue === undefined ||
          issue.deletedAt !== null ||
          !(await canSeeWorkspace(tx, issue.workspaceId, human.humanId))
        ) {
          throw new RunnersError("issue_not_found");
        }
        const callerCeiling = await projectAccessCeiling(tx, issue.workspaceId, human.humanId, [
          issue.projectId,
        ]);
        if (!hasAccess(callerCeiling.get(issue.projectId), "read", projectAccessAtLeast)) {
          throw new RunnersError("issue_not_found");
        }

        const [joined] = await tx
          .select({
            runner: runnerFields,
            hostHumanId: runnerHosts.humanId,
            hostRevokedAt: runnerHosts.revokedAt,
            deactivatedAt: humans.deactivatedAt,
          })
          .from(runners)
          .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
          .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
          .where(eq(runners.id, runnerId))
          .limit(1);
        if (joined === undefined) throw new RunnersError("runner_not_found");
        if (joined.hostHumanId !== human.humanId) throw new RunnersError("runner_forbidden");
        if (
          joined.hostRevokedAt !== null ||
          joined.runner.revokedAt !== null ||
          joined.deactivatedAt !== null
        ) {
          throw new RunnersError("runner_unavailable");
        }
        if (
          joined.runner.workspaceId !== issue.workspaceId ||
          joined.runner.projectId !== issue.projectId
        ) {
          throw new RunnersError("runner_not_for_issue");
        }
        if (
          joined.runner.presence === "offline" ||
          (joined.runner.presence === "busy" &&
            joined.runner.activeSlotCount >= joined.runner.maxConcurrency)
        ) {
          throw new RunnersError("runner_unavailable");
        }
        assertHarnessAvailable(joined.runner.harnessCatalog, input.harness);

        const isReview = purpose === WorkSessionPurpose.enum.review;
        const agentId = isReview ? joined.runner.agentId : (input.agentId ?? joined.runner.agentId);
        // A prompt that is only whitespace is the same as no prompt; a kept
        // prompt is stored trimmed so Live Studio never shows padding.
        const requestedPrompt = input.prompt ?? "";
        const prompt = requestedPrompt.trim() === "" ? undefined : requestedPrompt.trim();
        const [agent] = await lockRows(
          tx,
          tx
            .select({ id: agents.id, name: agents.name, deletedAt: agents.deletedAt })
            .from(agents)
            .where(and(eq(agents.id, agentId), eq(agents.humanId, joined.hostHumanId)))
            .limit(1),
          agents,
          { strength: "key share" },
        );
        if (agent === undefined || agent.deletedAt !== null) {
          throw new RunnersError("agent_not_found");
        }
        const ceiling = await projectAccessCeiling(tx, issue.workspaceId, joined.hostHumanId, [
          issue.projectId,
        ]);
        if (!hasAccess(ceiling.get(issue.projectId), "contribute", projectAccessAtLeast)) {
          throw new RunnersError("insufficient_dispatch_access");
        }
        // Refuse review only after the caller has passed the same non-enumeration
        // and ownership checks as implementation; the rollout gate must not
        // turn a 404/403 into a feature-state oracle.
        if (isReview && !reviewGateEnabled()) throw new RunnersError("review_unavailable");
        let reviewSelection:
          | { checkIds: ReviewCheckId[]; catalogRevision: string | null }
          | undefined;
        if (isReview) {
          if (input.agentId !== undefined && input.agentId !== joined.runner.agentId) {
            throw new RunnersError(
              "review_not_eligible",
              undefined,
              "A review attempt runs as the selected Runner's own Agent.",
            );
          }
          if (input.reviewConfirmationId === undefined) {
            throw new RunnersError("review_confirmation_required");
          }
        }
        // Lock the project row first, then the issue row (global lock order:
        // projects -> issues) before checking uncertain dispatches so
        // markDisconnected and project Trash cannot race this check.
        const [activeProject] = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, issue.projectId),
                eq(projects.workspaceId, issue.workspaceId),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (activeProject === undefined) throw new RunnersError("issue_not_found");
        const [lockedIssue] = await lockRows(
          tx,
          tx
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.id, issueId), isNull(issues.deletedAt)))
            .limit(1),
          issues,
          { strength: "update" },
        );
        if (lockedIssue === undefined) throw new RunnersError("issue_not_found");
        // Lock the runner in global projects -> issues -> runners order and
        // re-check revocation under lock so a concurrent offboard/revoke cannot
        // leave an orphaned pending dispatch on a revoked runner.
        const [lockedRunner] = await lockRows(
          tx,
          tx
            .select({ id: runners.id, harnessCatalog: runners.harnessCatalog })
            .from(runners)
            .where(and(eq(runners.id, runnerId), isNull(runners.revokedAt)))
            .limit(1),
          runners,
          { strength: "update" },
        );
        if (lockedRunner === undefined) throw new RunnersError("runner_unavailable");
        // Validate review catalog selection against the locked Runner snapshot,
        // never the pre-lock read.
        if (isReview) {
          reviewSelection = reviewSelectionForCapability(
            lockedRunner.harnessCatalog,
            input.harness,
            input.model,
            input.mode ?? "inspect",
            input.checkIds ?? [],
            reviewVerificationGateEnabled(),
            input.catalogRevision ?? null,
          );
        }
        // A disconnected write may have happened but not been acknowledged.
        // Never start a second attempt on this issue until a human resolves it.
        const [uncertain] = await tx
          .select({ id: runnerDispatches.id })
          .from(runnerDispatches)
          .where(
            and(eq(runnerDispatches.issueId, issueId), eq(runnerDispatches.state, "uncertain")),
          )
          .limit(1);
        if (uncertain !== undefined) throw new RunnersError("dispatch_uncertain");
        await endDispatchesWithoutLiveSession(tx, eq(runnerDispatches.issueId, issueId), {
          notifyActivity: deps.notifyActivity,
          onActivity: deps.onActivity,
        });
        const [inFlight] = await tx
          .select({ id: runnerDispatches.id })
          .from(runnerDispatches)
          .where(
            and(
              eq(runnerDispatches.issueId, issueId),
              inArray(runnerDispatches.state, ["pending", "active"]),
            ),
          )
          .limit(1);
        if (inFlight !== undefined) throw new RunnersError("issue_not_claimable");
        let reviewContext: ReviewAttemptCreationContext | undefined;
        if (isReview) {
          const confirmationId = input.reviewConfirmationId;
          if (confirmationId === undefined) throw new RunnersError("review_confirmation_required");
          const validation = await validateReviewConfirmation(tx, deps, {
            confirmationId,
            humanId: human.humanId,
            gateEnabled: reviewGateEnabled(),
            expected: { issueId, runnerId },
          });
          if (!validation.valid) {
            throw new RunnersError(validation.code, undefined, validation.detail);
          }
          if (validation.issue.visit === null) {
            throw new RunnersError("review_confirmation_obsolete");
          }
          reviewContext = {
            confirmationId: validation.confirmation.id,
            reviewVisitId: validation.confirmation.reviewVisitId,
            requirementsRevisionId: validation.confirmation.requirementsRevisionId,
            // Freeze discussion at dispatch, including comments posted after
            // this Review visit opened but before the human delegated (#401).
            discussionCutoffAt: await databaseStatementTime(tx),
            baseSha: validation.confirmation.baseCommit,
            headSha: validation.confirmation.headCommit,
            mode: input.mode ?? "inspect",
            checkIds: reviewSelection?.checkIds ?? [],
            catalogRevision: reviewSelection?.catalogRevision ?? null,
          };
        } else {
          // Validate with Orrery's claim rules, without mutating issues.assignee.
          await assertIssueDispatchable(tx, issueId, joined.hostHumanId);
        }

        const { row, payload } = await insertDispatchRow(tx, {
          runnerId,
          issueId,
          workspaceId: issue.workspaceId,
          projectId: issue.projectId,
          agentId,
          requestedByHumanId: human.humanId,
          prompt,
          purpose,
          harness: input.harness,
          model: input.model,
          effort: input.effort,
          reviewContext,
        });
        await enqueueRunnerCommand(tx, {
          runnerId,
          dispatch: { id: row.id, dispatchAttemptId: row.dispatchAttemptId },
          kind: "dispatch",
          payload,
        });
        return toDispatch(row);
      });
    },

    /**
     * #438/#443: read single-commit fix preflight state for an issue in Review.
     * Gated independently on `ORRERY_SEND_BACK_REDISPATCH` (#442). Leaves the
     * issue, visit and comments unchanged.
     */
    async getFixCommitPreflightState(
      account: SessionAccount | null,
      issueId: string,
    ): Promise<FixCommitPreflightStateResponse> {
      const human = requireAccount(account);
      return db.transaction(async (tx) => {
        const issue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (issue === null) throw new RunnersError("issue_not_found");
        await expireStaleFixCommitPreflights(tx, issueId);
        const gateEnabled = fixCommitGateEnabled();
        const issueAssessment = await assessFixCommitIssueEligibility(
          tx,
          deps,
          human.humanId,
          issue,
          {
            gateEnabled,
          },
        );
        const expectedReview = await readCurrentExpectedReviewAttempt(tx, issueId);

        const runnerRows = await tx
          .select({ id: runners.id })
          .from(runners)
          .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
          .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
          .where(
            and(
              eq(runners.workspaceId, issue.workspaceId),
              eq(runners.projectId, issue.projectId),
              eq(runnerHosts.humanId, human.humanId),
            ),
          )
          .orderBy(asc(runners.createdAt))
          .limit(64);
        const runnerOptions: FixCommitPreflightRunnerOption[] = [];
        const runnerById = new Map<string, Awaited<ReturnType<typeof loadReviewRunner>>>();
        for (const runnerRow of runnerRows) {
          const runner = await loadReviewRunner(tx, runnerRow.id);
          if (runner === undefined) continue;
          runnerById.set(runner.id, runner);
          const preflightAssessment = assessFixCommitRunnerEligibility(
            human.humanId,
            issue,
            runner,
          );
          const executionAssessment = assessFixCommitRunnerEligibility(
            human.humanId,
            issue,
            runner,
            undefined,
            { requireExecutionSupport: true },
          );
          const combinedPreflight = new Map(issueAssessment.reasons.map((r) => [r.code, r]));
          for (const r of preflightAssessment.reasons) combinedPreflight.set(r.code, r);
          const combinedExecution = new Map(issueAssessment.reasons.map((r) => [r.code, r]));
          for (const r of executionAssessment.reasons) combinedExecution.set(r.code, r);
          runnerOptions.push({
            id: runner.id,
            displayName: runner.displayName,
            agentId: runner.agentId,
            agentName: runner.agentName ?? "Unavailable Agent",
            presence: runner.presence,
            eligible: combinedPreflight.size === 0,
            reasons: [...combinedPreflight.values()],
            executionEligible: combinedExecution.size === 0,
            executionReasons: [...combinedExecution.values()],
            harnesses: runner.harnessCatalog?.harnesses ?? [],
          });
        }

        let openVisit: ReviewPreflightOpenVisit | null = null;
        let candidates: Awaited<ReturnType<typeof loadFixCommitCandidates>> = [];
        const preflights: FixCommitPreflight[] = [];
        if (issue.visit !== null) {
          const requirementsChanged =
            issue.currentRequirementsRevisionId === null ||
            issue.visit.requirementsRevisionId !== issue.currentRequirementsRevisionId;
          openVisit = {
            id: issue.visit.id,
            sequence: issue.visit.sequence,
            requirementsRevisionId: issue.visit.requirementsRevisionId,
            currentRequirementsRevisionId: issue.currentRequirementsRevisionId,
            requirementsChanged,
          };
          candidates = await loadFixCommitCandidates(tx, issueId, issue.visit.id);
          const rows = await tx
            .select({ preflight: fixCommitPreflights, runnerDisplayName: runners.displayName })
            .from(fixCommitPreflights)
            .innerJoin(runners, eq(fixCommitPreflights.runnerId, runners.id))
            .where(
              and(
                eq(fixCommitPreflights.issueId, issueId),
                eq(fixCommitPreflights.reviewVisitId, issue.visit.id),
              ),
            )
            .orderBy(desc(fixCommitPreflights.createdAt), desc(fixCommitPreflights.id))
            .limit(20);
          const confirmations =
            rows.length === 0
              ? []
              : await tx
                  .select()
                  .from(fixCommitConfirmations)
                  .where(
                    inArray(
                      fixCommitConfirmations.preflightId,
                      rows.map((row) => row.preflight.id),
                    ),
                  );
          const byPreflight = new Map(confirmations.map((c) => [c.preflightId, c]));
          for (const row of rows) {
            const runner = runnerById.get(row.preflight.runnerId);
            const runnerStillValid =
              runner !== undefined &&
              runner.agentId === row.preflight.agentId &&
              assessFixCommitRunnerEligibility(human.humanId, issue, runner, {
                harness: row.preflight.harness,
                model: row.preflight.model,
                effort: row.preflight.effort,
              }).eligible;
            const confirmation = byPreflight.get(row.preflight.id);
            const ownConfirmation =
              confirmation?.confirmedByHumanId === human.humanId ? confirmation : undefined;
            const confirmationIsCurrent =
              ownConfirmation !== undefined &&
              issueAssessment.eligible &&
              runnerStillValid &&
              row.preflight.requirementsRevisionId === issue.currentRequirementsRevisionId &&
              expectedReviewMatches(
                {
                  dispatchId: row.preflight.expectedReviewDispatchId,
                  attemptId: row.preflight.expectedReviewAttemptId,
                },
                expectedReview,
              );
            preflights.push(
              toFixCommitPreflight(
                row.preflight,
                row.runnerDisplayName,
                ownConfirmation,
                confirmationIsCurrent,
              ),
            );
          }
        }

        return {
          issueId,
          enabled: gateEnabled,
          openVisit,
          interruption: expectedReview.interruption,
          eligibility: {
            eligible: issueAssessment.eligible,
            reasons: issueAssessment.reasons,
          },
          candidates,
          runners: runnerOptions,
          preflights,
        };
      });
    },

    /**
     * #438/#443: ask one eligible Runner to verify one local commit (captured
     * handoff, reviewed report target, or explicit local revision) without
     * requiring a report or comparison base. Leaves issue, visit and comments
     * unchanged.
     */
    async createFixCommitPreflight(
      account: SessionAccount | null,
      issueId: string,
      input: CreateFixCommitPreflightRequest,
    ): Promise<FixCommitPreflight> {
      const human = requireAccount(account);
      return db.transaction(async (tx) => {
        const visibleIssue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (visibleIssue === null) throw new RunnersError("issue_not_found");
        const visibleRunner = await loadReviewRunner(tx, input.runnerId);
        if (visibleRunner === undefined) throw new RunnersError("runner_not_found");
        if (visibleRunner.hostHumanId !== human.humanId) {
          throw new RunnersError("runner_forbidden");
        }
        if (!fixCommitGateEnabled()) throw new RunnersError("send_back_redispatch_unavailable");
        if (
          visibleRunner.hostRevokedAt !== null ||
          visibleRunner.revokedAt !== null ||
          visibleRunner.deactivatedAt !== null
        ) {
          throw new RunnersError("runner_unavailable");
        }
        if (
          visibleRunner.workspaceId !== visibleIssue.workspaceId ||
          visibleRunner.projectId !== visibleIssue.projectId
        ) {
          throw new RunnersError("runner_not_for_issue");
        }
        if (visibleRunner.agentName === null || visibleRunner.agentDeletedAt !== null) {
          throw new RunnersError("agent_not_found");
        }
        const hostCeiling = await projectAccessCeiling(
          tx,
          visibleIssue.workspaceId,
          human.humanId,
          [visibleIssue.projectId],
        );
        if (
          !hasAccess(hostCeiling.get(visibleIssue.projectId), "contribute", projectAccessAtLeast)
        ) {
          throw new RunnersError("insufficient_dispatch_access");
        }
        if (visibleRunner.presence === "offline") {
          throw new RunnersError("runner_unavailable");
        }
        const preSupport = pinnedCommitPreflightEligibility(
          visibleRunner.harnessCatalog?.pinnedCommitSupport,
        );
        if (!preSupport.supported) {
          throw new RunnersError(
            "pinned_commit_capability_unsupported",
            undefined,
            preSupport.detail,
          );
        }
        const optionReasons = assessFixCommitExecutionOptions(
          visibleRunner.harnessCatalog,
          input.execution,
        );
        if (optionReasons.length > 0) {
          throw new RunnersError(
            "harness_unavailable",
            undefined,
            optionReasons.map((r) => r.message).join(" "),
          );
        }

        // Global lock order: humans/agents -> projects -> issues -> runners.
        const [activeHuman] = await lockRows(
          tx,
          tx
            .select({ id: humans.id })
            .from(humans)
            .where(and(eq(humans.id, human.humanId), isNull(humans.deactivatedAt))),
          humans,
          { strength: "key share" },
        );
        if (activeHuman === undefined) throw new RunnersError("not_signed_in");
        const [agent] = await lockRows(
          tx,
          tx
            .select({ id: agents.id })
            .from(agents)
            .where(
              and(
                eq(agents.id, visibleRunner.agentId),
                eq(agents.humanId, visibleRunner.hostHumanId),
                isNull(agents.deletedAt),
              ),
            )
            .limit(1),
          agents,
          { strength: "key share" },
        );
        if (agent === undefined) throw new RunnersError("agent_not_found");
        const [activeProject] = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, visibleIssue.projectId),
                eq(projects.workspaceId, visibleIssue.workspaceId),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (activeProject === undefined) throw new RunnersError("issue_not_found");
        const [lockedIssue] = await lockRows(
          tx,
          tx
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.id, issueId), isNull(issues.deletedAt)))
            .limit(1),
          issues,
          { strength: "update" },
        );
        if (lockedIssue === undefined) throw new RunnersError("issue_not_found");
        await expireStaleFixCommitPreflights(tx, issueId);
        const [lockedRunner] = await lockRows(
          tx,
          tx
            .select({ id: runners.id })
            .from(runners)
            .where(and(eq(runners.id, input.runnerId), isNull(runners.revokedAt)))
            .limit(1),
          runners,
          { strength: "update" },
        );
        if (lockedRunner === undefined) throw new RunnersError("runner_unavailable");

        const issue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (issue === null) throw new RunnersError("issue_not_found");
        const runner = await loadReviewRunner(tx, input.runnerId);
        if (runner === undefined) throw new RunnersError("runner_unavailable");
        await retireExpiredWorkForIssue(tx, issueId, {
          notifyActivity: deps.notifyActivity,
          onActivity: deps.onActivity,
        });

        const issueAssessment = await assessFixCommitIssueEligibility(
          tx,
          deps,
          human.humanId,
          issue,
          {
            gateEnabled: true,
          },
        );
        if (!issueAssessment.eligible) throwFixCommitIssueEligibilityFailure(issueAssessment);
        const execution = normalizeExecutionOptions(input.execution);
        const runnerAssessment = assessFixCommitRunnerEligibility(
          human.humanId,
          issue,
          runner,
          execution,
        );
        if (!runnerAssessment.eligible) throwFixCommitRunnerEligibilityFailure(runnerAssessment);
        if (issue.visit === null || issue.currentRequirementsRevisionId === null) {
          throw new RunnersError("fix_commit_not_eligible");
        }

        const expectedReview = await readCurrentExpectedReviewAttempt(tx, issueId);
        if (
          input.expectedReview !== undefined &&
          !reviewExpectationMatches(input.expectedReview, expectedReview.interruption)
        ) {
          throw new RunnersError(
            "fix_commit_confirmation_obsolete",
            undefined,
            "The open Review visit or attempt changed before starting verification.",
          );
        }

        let source: "handoff" | "report" | "manual";
        let sourceReportId: string | null = null;
        let revisionInput: string;
        if (input.target.kind === "handoff") {
          const [handoff] = await tx
            .select({
              state: issueReviewHandoffs.state,
              headCommit: issueReviewHandoffs.headCommit,
            })
            .from(issueReviewHandoffs)
            .where(eq(issueReviewHandoffs.visitId, issue.visit.id))
            .limit(1);
          if (
            handoff === undefined ||
            handoff.state !== "captured" ||
            handoff.headCommit === null
          ) {
            throw new RunnersError("fix_commit_target_unavailable");
          }
          source = "handoff";
          revisionInput = handoff.headCommit;
        } else if (input.target.kind === "report") {
          const [report] = await tx
            .select({
              id: reviewReports.id,
              headSha: reviewReports.headSha,
            })
            .from(reviewReports)
            .where(
              and(
                eq(reviewReports.id, input.target.reportId),
                eq(reviewReports.issueId, issueId),
                eq(reviewReports.reviewVisitId, issue.visit.id),
              ),
            )
            .limit(1);
          if (report === undefined) {
            throw new RunnersError("fix_commit_target_unavailable");
          }
          source = "report";
          sourceReportId = report.id;
          revisionInput = report.headSha;
        } else {
          source = "manual";
          revisionInput = input.target.revision;
        }

        const [pending] = await tx
          .select({ id: fixCommitPreflights.id })
          .from(fixCommitPreflights)
          .where(
            and(
              eq(fixCommitPreflights.issueId, issueId),
              eq(fixCommitPreflights.runnerId, input.runnerId),
              eq(fixCommitPreflights.state, "pending"),
            ),
          )
          .limit(1);
        if (pending !== undefined) throw new RunnersError("fix_commit_preflight_conflict");

        const preflightId = randomUUID();
        const [created] = await tx
          .insert(fixCommitPreflights)
          .values({
            id: preflightId,
            workspaceId: issue.workspaceId,
            projectId: issue.projectId,
            issueId,
            reviewVisitId: issue.visit.id,
            requirementsRevisionId: issue.currentRequirementsRevisionId,
            expectedReviewDispatchId: expectedReview.dispatchId,
            expectedReviewAttemptId: expectedReview.attemptId,
            runnerId: input.runnerId,
            agentId: runner.agentId,
            harness: execution.harness,
            model: execution.model,
            effort: execution.effort,
            requestedByHumanId: human.humanId,
            source,
            sourceReportId,
            state: "pending",
            revisionInput,
          })
          .returning();
        if (created === undefined) throw new RunnersError("fix_commit_preflight_conflict");
        await enqueueRunnerCommand(tx, {
          runnerId: input.runnerId,
          kind: "resolve_fix_commit",
          payload: {
            preflightId,
            issueId,
            revision: revisionInput,
          },
        });
        return toFixCommitPreflight(created, runner.displayName, undefined, false);
      });
    },

    /**
     * #438/#443: confirm one resolved single-commit fix preflight. Binds to
     * the exact issue, visit, latest requirements revision, expected review
     * attempt, Runner, Agent, execution settings and resolved commit. An
     * unrelated comment alone leaves the confirmation valid.
     */
    async confirmFixCommitPreflight(
      account: SessionAccount | null,
      issueId: string,
      preflightId: string,
      input: ConfirmFixCommitPreflightRequest,
    ): Promise<FixCommitConfirmation> {
      const human = requireAccount(account);
      return db.transaction(async (tx) => {
        const visibleIssue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (visibleIssue === null) throw new RunnersError("issue_not_found");
        const visibleRunner = await loadReviewRunner(tx, input.runnerId);
        if (visibleRunner === undefined) throw new RunnersError("runner_not_found");
        if (visibleRunner.hostHumanId !== human.humanId) {
          throw new RunnersError("runner_forbidden");
        }
        if (!fixCommitGateEnabled()) throw new RunnersError("send_back_redispatch_unavailable");

        const [activeHuman] = await lockRows(
          tx,
          tx
            .select({ id: humans.id })
            .from(humans)
            .where(and(eq(humans.id, human.humanId), isNull(humans.deactivatedAt))),
          humans,
          { strength: "key share" },
        );
        if (activeHuman === undefined) throw new RunnersError("not_signed_in");
        const [agent] = await lockRows(
          tx,
          tx
            .select({ id: agents.id })
            .from(agents)
            .where(
              and(
                eq(agents.id, visibleRunner.agentId),
                eq(agents.humanId, visibleRunner.hostHumanId),
                isNull(agents.deletedAt),
              ),
            )
            .limit(1),
          agents,
          { strength: "key share" },
        );
        if (agent === undefined) throw new RunnersError("agent_not_found");
        const [activeProject] = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, visibleIssue.projectId),
                eq(projects.workspaceId, visibleIssue.workspaceId),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (activeProject === undefined) throw new RunnersError("issue_not_found");
        const [lockedIssue] = await lockRows(
          tx,
          tx
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.id, issueId), isNull(issues.deletedAt)))
            .limit(1),
          issues,
          { strength: "update" },
        );
        if (lockedIssue === undefined) throw new RunnersError("issue_not_found");
        await expireStaleFixCommitPreflights(tx, issueId);
        const [lockedRunner] = await lockRows(
          tx,
          tx
            .select({ id: runners.id })
            .from(runners)
            .where(and(eq(runners.id, input.runnerId), isNull(runners.revokedAt)))
            .limit(1),
          runners,
          { strength: "key share" },
        );
        if (lockedRunner === undefined) throw new RunnersError("runner_unavailable");

        const issue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (issue === null) throw new RunnersError("issue_not_found");
        const runner = await loadReviewRunner(tx, input.runnerId);
        if (runner === undefined) throw new RunnersError("runner_unavailable");
        await retireExpiredWorkForIssue(tx, issueId, {
          notifyActivity: deps.notifyActivity,
          onActivity: deps.onActivity,
        });

        const expectedReview = await readCurrentExpectedReviewAttempt(tx, issueId);
        if (
          issue.status !== "review" ||
          issue.visit === null ||
          issue.visit.id !== input.reviewVisitId ||
          issue.currentRequirementsRevisionId !== input.requirementsRevisionId ||
          !expectedReviewMatches(
            {
              dispatchId: input.expectedReviewDispatchId,
              attemptId: input.expectedReviewAttemptId,
            },
            expectedReview,
          )
        ) {
          throw new RunnersError("fix_commit_confirmation_obsolete");
        }

        const [preflight] = await tx
          .select()
          .from(fixCommitPreflights)
          .where(
            and(
              eq(fixCommitPreflights.id, preflightId),
              eq(fixCommitPreflights.issueId, issueId),
              eq(fixCommitPreflights.runnerId, input.runnerId),
            ),
          )
          .limit(1);
        if (preflight === undefined) throw new RunnersError("fix_commit_preflight_not_found");
        if (
          preflight.reviewVisitId !== input.reviewVisitId ||
          preflight.requirementsRevisionId !== input.requirementsRevisionId ||
          !expectedReviewMatches(
            {
              dispatchId: preflight.expectedReviewDispatchId,
              attemptId: preflight.expectedReviewAttemptId,
            },
            {
              dispatchId: input.expectedReviewDispatchId,
              attemptId: input.expectedReviewAttemptId,
            },
          ) ||
          runner.agentId !== preflight.agentId
        ) {
          throw new RunnersError("fix_commit_confirmation_obsolete");
        }
        if (preflight.state === "pending") throw new RunnersError("fix_commit_preflight_pending");
        if (preflight.state === "failed") {
          throw new RunnersError(
            "fix_commit_preflight_failed",
            undefined,
            fixCommitPreflightFailureMessage(preflight.failureReason) ?? undefined,
          );
        }
        const execution = normalizeExecutionOptions(input);
        if (
          preflight.resolvedCommit !== input.resolvedCommit ||
          preflight.agentId !== input.agentId ||
          preflight.harness !== execution.harness ||
          preflight.model !== execution.model ||
          preflight.effort !== execution.effort
        ) {
          throw new RunnersError("fix_commit_target_mismatch");
        }

        const issueAssessment = await assessFixCommitIssueEligibility(
          tx,
          deps,
          human.humanId,
          issue,
          {
            gateEnabled: true,
          },
        );
        if (!issueAssessment.eligible) {
          if (
            issueAssessment.reasons.some(
              (reason) => reason.code === "no_open_visit" || reason.code === "issue_not_in_review",
            )
          ) {
            throw new RunnersError(
              "fix_commit_confirmation_obsolete",
              undefined,
              fixCommitEligibilityDetail(issueAssessment),
            );
          }
          throwFixCommitIssueEligibilityFailure(issueAssessment);
        }
        const runnerAssessment = assessFixCommitRunnerEligibility(
          human.humanId,
          issue,
          runner,
          execution,
        );
        if (!runnerAssessment.eligible) throwFixCommitRunnerEligibilityFailure(runnerAssessment);

        const [existing] = await tx
          .select()
          .from(fixCommitConfirmations)
          .where(eq(fixCommitConfirmations.preflightId, preflightId))
          .limit(1);
        if (existing !== undefined) {
          if (existing.confirmedByHumanId !== human.humanId) {
            throw new RunnersError("fix_commit_confirmation_forbidden");
          }
          return toFixCommitConfirmation(existing);
        }

        const [created] = await tx
          .insert(fixCommitConfirmations)
          .values({
            id: randomUUID(),
            preflightId,
            workspaceId: issue.workspaceId,
            projectId: issue.projectId,
            issueId,
            reviewVisitId: issue.visit.id,
            requirementsRevisionId: input.requirementsRevisionId,
            expectedReviewDispatchId: input.expectedReviewDispatchId,
            expectedReviewAttemptId: input.expectedReviewAttemptId,
            runnerId: input.runnerId,
            agentId: preflight.agentId,
            harness: execution.harness,
            model: execution.model,
            effort: execution.effort,
            confirmedByHumanId: human.humanId,
            resolvedCommit: input.resolvedCommit,
          })
          .returning();
        if (created === undefined) throw new RunnersError("fix_commit_preflight_not_found");
        return toFixCommitConfirmation(created);
      });
    },

    /**
     * #438/#443: Runner host credential result report for one single-commit
     * resolve command. Only the preflight's own Runner may settle it, once;
     * repeating the same result is idempotent and a different result conflicts.
     */
    async reportFixCommitPreflightResult(
      credential: string | undefined,
      runnerId: string,
      preflightId: string,
      input: FixCommitPreflightResultRequest,
    ): Promise<FixCommitPreflight> {
      return db.transaction(async (tx) => {
        const auth = await authenticateHostRunnerForDeps(
          deps,
          tx,
          credential,
          runnerId,
          false,
          "read",
        );
        if (!fixCommitGateEnabled()) throw new RunnersError("send_back_redispatch_unavailable");
        const [found] = await tx
          .select()
          .from(fixCommitPreflights)
          .where(
            and(
              eq(fixCommitPreflights.id, preflightId),
              eq(fixCommitPreflights.runnerId, runnerId),
            ),
          )
          .limit(1);
        if (found === undefined) throw new RunnersError("fix_commit_preflight_not_found");
        await expireStaleFixCommitPreflights(tx, found.issueId);
        const [preflight] = await tx
          .select()
          .from(fixCommitPreflights)
          .where(
            and(
              eq(fixCommitPreflights.id, preflightId),
              eq(fixCommitPreflights.runnerId, runnerId),
            ),
          )
          .limit(1);
        if (preflight === undefined) throw new RunnersError("fix_commit_preflight_not_found");
        const settledMatches = (row: FixCommitPreflightRow): boolean => {
          if (input.state === "failed") {
            return row.state === "failed" && row.failureReason === input.reason;
          }
          return row.state === "resolved" && row.resolvedCommit === input.resolvedCommit;
        };
        if (preflight.state !== "pending") {
          if (settledMatches(preflight)) {
            return toFixCommitPreflight(preflight, auth.runner.displayName, undefined, false);
          }
          throw new RunnersError("fix_commit_preflight_conflict");
        }
        let updated: FixCommitPreflightRow | undefined;
        if (input.state === "resolved") {
          [updated] = await tx
            .update(fixCommitPreflights)
            .set({
              state: "resolved",
              resolvedCommit: input.resolvedCommit,
              resolvedAt: sql`statement_timestamp()`,
            })
            .where(
              and(
                eq(fixCommitPreflights.id, preflightId),
                eq(fixCommitPreflights.state, "pending"),
              ),
            )
            .returning();
        } else {
          [updated] = await tx
            .update(fixCommitPreflights)
            .set({
              state: "failed",
              failureReason: input.reason,
              resolvedAt: sql`statement_timestamp()`,
            })
            .where(
              and(
                eq(fixCommitPreflights.id, preflightId),
                eq(fixCommitPreflights.state, "pending"),
              ),
            )
            .returning();
        }
        if (updated === undefined) {
          const [fresh] = await tx
            .select()
            .from(fixCommitPreflights)
            .where(eq(fixCommitPreflights.id, preflightId))
            .limit(1);
          if (fresh !== undefined && settledMatches(fresh)) {
            return toFixCommitPreflight(fresh, auth.runner.displayName, undefined, false);
          }
          throw new RunnersError("fix_commit_preflight_conflict");
        }
        return toFixCommitPreflight(updated, auth.runner.displayName, undefined, false);
      });
    },

    /**
     * #438/#445: queue one implementation fix from an idle Review visit.
     * Atomically posts the final feedback comment, closes the visit, moves the
     * issue to Todo (assignee unchanged), links and inserts one pending
     * implementation Dispatch at the confirmed commit, enqueues its Runner
     * command, records activity/webhooks/notifications and stores the
     * operation-ID reconciliation result. One open review attempt is refused
     * here; #448 owns interrupting it.
     */
    async queueFix(
      account: SessionAccount | null,
      issueId: string,
      input: QueueFixRequest,
    ): Promise<QueueFixResult> {
      const human = requireAccount(account);
      const confirmationId = input.confirmationId;
      const body = input.body;
      const prompt =
        input.prompt === undefined || input.prompt.trim() === "" ? undefined : input.prompt.trim();
      const operationId = input.operationId;
      const requestHash = fixQueueRequestHash({ confirmationId, body, prompt });
      // Lazy expiry settlement must commit independently of the atomic queue
      // transaction so a stale/invalid confirmation 409 cannot roll it back.
      await db.transaction(async (tx) => {
        const visibleIssue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (
          visibleIssue === null ||
          !hasAccess(visibleIssue.accessLevel, "contribute", projectAccessAtLeast) ||
          !fixCommitGateEnabled()
        ) {
          return;
        }
        await settleDispatchesWithoutLiveSession(tx, eq(runnerDispatches.issueId, issueId), {
          notifyActivity: deps.notifyActivity,
          onActivity: deps.onActivity,
        });
      });
      return db.transaction(async (tx) => {
        const visibleIssue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (visibleIssue === null) throw new RunnersError("issue_not_found");
        if (!hasAccess(visibleIssue.accessLevel, "contribute", projectAccessAtLeast)) {
          throw new RunnersError("insufficient_dispatch_access");
        }

        // Unlocked peek only chooses the canonical lock rows; every decision
        // below re-reads under lock.
        const [confirmationPeek] = await tx
          .select({
            id: fixCommitConfirmations.id,
            runnerId: fixCommitConfirmations.runnerId,
            agentId: fixCommitConfirmations.agentId,
          })
          .from(fixCommitConfirmations)
          .where(
            and(
              eq(fixCommitConfirmations.id, confirmationId),
              eq(fixCommitConfirmations.issueId, issueId),
            ),
          )
          .limit(1);

        // Global lock order: humans -> agents -> projects -> issues -> visits
        // -> runners -> dispatches/commands/tokens -> attachments.
        const [activeHuman] = await lockRows(
          tx,
          tx
            .select({ id: humans.id })
            .from(humans)
            .where(and(eq(humans.id, human.humanId), isNull(humans.deactivatedAt))),
          humans,
          { strength: "key share" },
        );
        if (activeHuman === undefined) throw new RunnersError("not_signed_in");
        if (confirmationPeek !== undefined) {
          await lockRows(
            tx,
            tx
              .select({ id: agents.id })
              .from(agents)
              .where(eq(agents.id, confirmationPeek.agentId)),
            agents,
            { strength: "key share" },
          );
        }
        const [activeProject] = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, visibleIssue.projectId),
                eq(projects.workspaceId, visibleIssue.workspaceId),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (activeProject === undefined) throw new RunnersError("issue_not_found");
        const [lockedIssue] = await lockRows(
          tx,
          tx
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.id, issueId), isNull(issues.deletedAt)))
            .limit(1),
          issues,
          { strength: "update" },
        );
        if (lockedIssue === undefined) throw new RunnersError("issue_not_found");

        const issue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (issue === null) throw new RunnersError("issue_not_found");
        if (!hasAccess(issue.accessLevel, "contribute", projectAccessAtLeast)) {
          throw new RunnersError("insufficient_dispatch_access");
        }

        if (!fixCommitGateEnabled()) throw new RunnersError("send_back_redispatch_unavailable");

        // Reconcile before requiring Review status: the original request
        // already moved the issue to Todo. Live access and the rollout gate
        // are still checked above, so a disabled instance fails closed.
        const [existingOperation] = await tx
          .select()
          .from(fixQueueOperations)
          .where(
            and(
              eq(fixQueueOperations.humanId, human.humanId),
              eq(fixQueueOperations.issueId, issueId),
              eq(fixQueueOperations.operationId, operationId),
            ),
          )
          .limit(1);
        if (existingOperation !== undefined) {
          if (existingOperation.requestHash !== requestHash) {
            throw new RunnersError(
              "fix_queue_operation_conflict",
              undefined,
              "Resend the original confirmation, feedback and instructions, or use a new operation ID.",
            );
          }
          return QueueFixResult.parse(existingOperation.result);
        }

        if (confirmationPeek === undefined) {
          throw new RunnersError("fix_commit_preflight_not_found");
        }

        // Lock the open visit before any higher-ranked runner/dispatch lock so
        // closing it later cannot invert the canonical row-lock order.
        await lockRows(
          tx,
          tx
            .select({ id: issueReviewVisits.id })
            .from(issueReviewVisits)
            .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt))),
          issueReviewVisits,
          { strength: "update" },
        );
        const [issueText] = await tx
          .select({ title: issues.title, createdByHumanId: issues.createdByHumanId })
          .from(issues)
          .where(eq(issues.id, issueId))
          .limit(1);
        if (issueText === undefined) throw new RunnersError("issue_not_found");
        const issueTitle = issueText.title;

        // Lower-ranked feedback/activity/notification rows are written before
        // runner/dispatch locks; validation failures still roll back the whole
        // transaction so no partial write is ever observable.
        const commentId = randomUUID();
        const [createdComment] = await tx
          .insert(issueComments)
          .values({
            id: commentId,
            issueId,
            body,
            createdByHumanId: human.humanId,
            createdByAgentId: null,
            createdAt: sql`statement_timestamp()`,
          })
          .returning({ id: issueComments.id });
        if (createdComment === undefined) throw new Error("the feedback comment was not created");

        const recordFixActivity = async (
          type: "issue_commented" | "issue_edited",
          detail?: {
            kind: "issue_edited";
            changes: { kind: "status"; from: "review"; to: "todo" }[];
          },
        ): Promise<string> => {
          const activityId = randomUUID();
          await tx.insert(projectActivity).values({
            id: activityId,
            projectId: issue.projectId,
            type,
            actorHumanId: human.humanId,
            actorAgentId: null,
            issueId,
            summary: issueTitle,
            detail: detail ?? null,
            createdAt: sql`statement_timestamp()`,
          });
          if (deps.onActivity !== undefined) await deps.onActivity(tx, activityId);
          return activityId;
        };
        const mentionHandles = extractMentionHandles(body);
        const commentActivityId = await recordFixActivity("issue_commented");
        if (deps.notifyActivity !== undefined && mentionHandles.length > 0) {
          await deps.notifyActivity(tx, {
            activityId: commentActivityId,
            projectId: issue.projectId,
            issueId,
            kind: "issue_mentioned",
            summary: issueTitle,
            actorHumanId: human.humanId,
            actorAgentId: null,
            mentionHandles,
          });
        }
        const editActivityId = await recordFixActivity("issue_edited", {
          kind: "issue_edited",
          changes: [{ kind: "status", from: "review", to: "todo" }],
        });
        if (
          deps.notifyActivity !== undefined &&
          issue.assigneeHumanId === null &&
          issueText.createdByHumanId !== null &&
          issueText.createdByHumanId !== human.humanId
        ) {
          await deps.notifyActivity(tx, {
            activityId: editActivityId,
            projectId: issue.projectId,
            issueId,
            kind: "handoff",
            summary: "Fix queued for implementation",
            actorHumanId: human.humanId,
            actorAgentId: null,
          });
        }

        const [lockedRunner] = await lockRows(
          tx,
          tx
            .select({ id: runners.id })
            .from(runners)
            .where(eq(runners.id, confirmationPeek.runnerId))
            .limit(1),
          runners,
          { strength: "update" },
        );
        if (lockedRunner === undefined) throw new RunnersError("runner_unavailable");

        // Settle expired pending/active Dispatches (no work_sessions lock) so
        // an expired review attempt leaves no open attempt behind, then
        // validate the confirmation under the locked issue and Runner.
        await settleDispatchesWithoutLiveSession(tx, eq(runnerDispatches.issueId, issueId), {
          notifyActivity: deps.notifyActivity,
          onActivity: deps.onActivity,
        });

        const validation = await validateFixCommitConfirmation(tx, deps, {
          confirmationId,
          humanId: human.humanId,
          gateEnabled: true,
          expected: { issueId, runnerId: confirmationPeek.runnerId },
          requireExecutionSupport: true,
          requireCapacity: true,
        });
        if (!validation.valid) {
          throw new RunnersError(validation.code, undefined, validation.detail);
        }
        if (
          validation.expectedReview.dispatchId !== null ||
          validation.expectedReview.attemptId !== null
        ) {
          throw new RunnersError(
            "review_attempt_active",
            undefined,
            "Finish or cancel the open review attempt before queueing a fix, or use ordinary Send back.",
          );
        }
        const confirmation = validation.confirmation;
        const preflight = validation.preflight;

        let originalBaseCommit: string | null = null;
        if (preflight.source === "report" && preflight.sourceReportId !== null) {
          const [report] = await tx
            .select({ baseSha: reviewReports.baseSha })
            .from(reviewReports)
            .where(
              and(
                eq(reviewReports.id, preflight.sourceReportId),
                eq(reviewReports.issueId, issueId),
                eq(reviewReports.reviewVisitId, confirmation.reviewVisitId),
              ),
            )
            .limit(1);
          if (report !== undefined && report.baseSha !== confirmation.resolvedCommit) {
            originalBaseCommit = report.baseSha;
          }
        }
        if (originalBaseCommit === null) {
          const [handoff] = await tx
            .select({
              state: issueReviewHandoffs.state,
              baseCommit: issueReviewHandoffs.baseCommit,
              headCommit: issueReviewHandoffs.headCommit,
            })
            .from(issueReviewHandoffs)
            .where(eq(issueReviewHandoffs.visitId, confirmation.reviewVisitId))
            .limit(1);
          const handoffBase =
            handoff !== undefined &&
            handoff.state === "captured" &&
            handoff.headCommit === confirmation.resolvedCommit &&
            handoff.baseCommit !== null &&
            handoff.baseCommit !== confirmation.resolvedCommit
              ? handoff.baseCommit
              : null;
          if (preflight.source === "manual") {
            // A manual selection inherits a base only when every captured
            // handoff or current-visit report for this exact head agrees.
            const bases = new Set<string>();
            if (handoffBase !== null) bases.add(handoffBase);
            const reportBases = await tx
              .selectDistinct({ baseSha: reviewReports.baseSha })
              .from(reviewReports)
              .where(
                and(
                  eq(reviewReports.issueId, issueId),
                  eq(reviewReports.reviewVisitId, confirmation.reviewVisitId),
                  eq(reviewReports.headSha, confirmation.resolvedCommit),
                ),
              );
            for (const row of reportBases) {
              if (row.baseSha !== confirmation.resolvedCommit) bases.add(row.baseSha);
            }
            if (bases.size === 1) originalBaseCommit = [...bases][0]!;
          } else if (handoffBase !== null) {
            originalBaseCommit = handoffBase;
          }
        }

        await tx
          .update(issues)
          .set({
            status: "todo",
            closedAt: null,
            updatedByHumanId: human.humanId,
            updatedByAgentId: null,
            updatedAt: sql`statement_timestamp()`,
          })
          .where(eq(issues.id, issueId));
        await closeReviewVisit(tx, issueId, "sent_back");

        const { row, payload } = await insertDispatchRow(tx, {
          runnerId: confirmation.runnerId,
          issueId,
          workspaceId: issue.workspaceId,
          projectId: issue.projectId,
          agentId: confirmation.agentId,
          requestedByHumanId: human.humanId,
          prompt,
          purpose: WorkSessionPurpose.enum.implementation,
          harness: confirmation.harness ?? undefined,
          model: confirmation.model ?? undefined,
          effort: confirmation.effort ?? undefined,
          fixContext: {
            fix: {
              commentId,
              confirmationId: confirmation.id,
              startCommit: confirmation.resolvedCommit,
              originalBaseCommit,
            },
            feedback: body,
          },
        });
        const result: QueueFixResult = {
          outcome: "queued",
          issueId,
          commentId,
          confirmationId: confirmation.id,
          dispatch: {
            id: row.id,
            dispatchAttemptId: row.dispatchAttemptId,
            runnerId: confirmation.runnerId,
            agentId: confirmation.agentId,
            state: "pending",
            purpose: "implementation",
            harness: confirmation.harness,
            model: confirmation.model,
            effort: confirmation.effort,
            startCommit: confirmation.resolvedCommit,
            originalBaseCommit,
          },
        };
        await tx.insert(fixQueueOperations).values({
          humanId: human.humanId,
          issueId,
          operationId,
          requestHash,
          confirmationId: confirmation.id,
          commentId,
          dispatchId: row.id,
          result,
          createdAt: sql`statement_timestamp()`,
        });
        await enqueueRunnerCommand(tx, {
          runnerId: confirmation.runnerId,
          dispatch: { id: row.id, dispatchAttemptId: row.dispatchAttemptId },
          kind: "dispatch",
          payload,
        });
        if (deps.attachmentSeams !== undefined) {
          await deps.attachmentSeams.syncReferences(tx, {
            holderType: "comment",
            holderId: commentId,
            projectId: issue.projectId,
            body,
          });
        }
        return result;
      });
    },

    /**
     * #407: read the review comparison state for an issue in Review. Only a
     * human with project Read can see the issue; confirmations are hidden from
     * every caller not currently eligible to confirm them, and no local path
     * ever leaves the Runner.
     */
    async getReviewPreflightState(
      account: SessionAccount | null,
      issueId: string,
    ): Promise<ReviewPreflightStateResponse> {
      const human = requireAccount(account);
      return db.transaction(async (tx) => {
        const issue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (issue === null) throw new RunnersError("issue_not_found");
        await expireStaleReviewPreflights(tx, issueId);
        const gateEnabled = reviewGateEnabled();
        const issueAssessment = await assessReviewIssueEligibility(tx, deps, human.humanId, issue, {
          gateEnabled,
        });

        const runnerRows = await tx
          .select({ id: runners.id })
          .from(runners)
          .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
          .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
          .where(
            and(
              eq(runners.workspaceId, issue.workspaceId),
              eq(runners.projectId, issue.projectId),
              eq(runnerHosts.humanId, human.humanId),
            ),
          )
          .orderBy(asc(runners.createdAt))
          .limit(64);
        const runnerOptions: ReviewPreflightRunnerOption[] = [];
        const runnerEligibility = new Map<string, boolean>();
        for (const runnerRow of runnerRows) {
          const runner = await loadReviewRunner(tx, runnerRow.id);
          if (runner === undefined) continue;
          const runnerAssessment = assessReviewRunnerEligibility(human.humanId, issue, runner);
          const reasons = new Map<string, ReviewEligibilityReasonDetail>();
          for (const reason of issueAssessment.reasons) reasons.set(reason.code, reason);
          for (const reason of runnerAssessment.reasons) reasons.set(reason.code, reason);
          const combined = [...reasons.values()];
          runnerEligibility.set(runner.id, combined.length === 0);
          runnerOptions.push({
            id: runner.id,
            displayName: runner.displayName,
            agentId: runner.agentId,
            agentName: runner.agentName ?? "Unavailable Agent",
            presence: runner.presence,
            eligible: combined.length === 0,
            reasons: combined,
          });
        }

        let openVisit: ReviewPreflightOpenVisit | null = null;
        const preflights: ReviewPreflight[] = [];
        if (issue.visit !== null) {
          const requirementsChanged =
            issue.currentRequirementsRevisionId === null ||
            issue.visit.requirementsRevisionId !== issue.currentRequirementsRevisionId;
          openVisit = {
            id: issue.visit.id,
            sequence: issue.visit.sequence,
            requirementsRevisionId: issue.visit.requirementsRevisionId,
            currentRequirementsRevisionId: issue.currentRequirementsRevisionId,
            requirementsChanged,
          };
          const rows = await tx
            .select({ preflight: reviewPreflights, runnerDisplayName: runners.displayName })
            .from(reviewPreflights)
            .innerJoin(runners, eq(reviewPreflights.runnerId, runners.id))
            .where(
              and(
                eq(reviewPreflights.issueId, issueId),
                eq(reviewPreflights.reviewVisitId, issue.visit.id),
              ),
            )
            .orderBy(desc(reviewPreflights.createdAt), desc(reviewPreflights.id))
            .limit(20);
          const confirmations =
            rows.length === 0
              ? []
              : await tx
                  .select()
                  .from(reviewPreflightConfirmations)
                  .where(
                    inArray(
                      reviewPreflightConfirmations.preflightId,
                      rows.map((row) => row.preflight.id),
                    ),
                  );
          const byPreflight = new Map(
            confirmations.map((confirmation) => [confirmation.preflightId, confirmation]),
          );
          for (const row of rows) {
            const confirmationIsCurrent =
              issueAssessment.eligible &&
              row.preflight.requirementsRevisionId === issue.currentRequirementsRevisionId &&
              runnerEligibility.get(row.preflight.runnerId) === true;
            preflights.push(
              toReviewPreflight(
                row.preflight,
                row.runnerDisplayName,
                byPreflight.get(row.preflight.id),
                confirmationIsCurrent,
              ),
            );
          }
        }

        return {
          issueId,
          openVisit,
          eligibility: {
            eligible: issueAssessment.eligible,
            reasons: issueAssessment.reasons,
          },
          runners: runnerOptions,
          preflights,
          verificationEnabled: reviewVerificationGateEnabled(),
        };
      });
    },

    /** #407: ask one eligible Runner to resolve a handoff or manual pair. */
    async createReviewPreflight(
      account: SessionAccount | null,
      issueId: string,
      input: CreateReviewPreflightRequest,
    ): Promise<ReviewPreflight> {
      const human = requireAccount(account);
      return db.transaction(async (tx) => {
        const visibleIssue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (visibleIssue === null) throw new RunnersError("issue_not_found");
        const visibleRunner = await loadReviewRunner(tx, input.runnerId);
        if (visibleRunner === undefined) throw new RunnersError("runner_not_found");
        if (visibleRunner.hostHumanId !== human.humanId) {
          throw new RunnersError("runner_forbidden");
        }
        if (!reviewGateEnabled()) throw new RunnersError("review_unavailable");
        if (
          visibleRunner.hostRevokedAt !== null ||
          visibleRunner.revokedAt !== null ||
          visibleRunner.deactivatedAt !== null
        ) {
          throw new RunnersError("runner_unavailable");
        }
        if (
          visibleRunner.workspaceId !== visibleIssue.workspaceId ||
          visibleRunner.projectId !== visibleIssue.projectId
        ) {
          throw new RunnersError("runner_not_for_issue");
        }
        if (visibleRunner.agentName === null || visibleRunner.agentDeletedAt !== null) {
          throw new RunnersError("agent_not_found");
        }
        const hostCeiling = await projectAccessCeiling(
          tx,
          visibleIssue.workspaceId,
          human.humanId,
          [visibleIssue.projectId],
        );
        if (
          !hasAccess(hostCeiling.get(visibleIssue.projectId), "contribute", projectAccessAtLeast)
        ) {
          throw new RunnersError("insufficient_dispatch_access");
        }
        if (visibleRunner.presence === "offline") {
          throw new RunnersError("runner_unavailable");
        }
        const preflightSupport = assessReviewRunnerEligibility(
          human.humanId,
          visibleIssue,
          visibleRunner,
        );
        if (
          preflightSupport.reasons.some(
            (reason) =>
              reason.code === "review_support_missing" ||
              reason.code === "review_support_version_unsupported" ||
              reason.code === "review_target_resolution_unsupported",
          )
        ) {
          throwRunnerEligibilityFailure(preflightSupport);
        }

        // Global lock order: humans/agents -> projects -> issues -> runners.
        const [activeHuman] = await lockRows(
          tx,
          tx
            .select({ id: humans.id })
            .from(humans)
            .where(and(eq(humans.id, human.humanId), isNull(humans.deactivatedAt))),
          humans,
          { strength: "key share" },
        );
        if (activeHuman === undefined) throw new RunnersError("not_signed_in");
        const [agent] = await lockRows(
          tx,
          tx
            .select({ id: agents.id })
            .from(agents)
            .where(
              and(
                eq(agents.id, visibleRunner.agentId),
                eq(agents.humanId, visibleRunner.hostHumanId),
                isNull(agents.deletedAt),
              ),
            )
            .limit(1),
          agents,
          { strength: "key share" },
        );
        if (agent === undefined) throw new RunnersError("agent_not_found");
        const [activeProject] = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, visibleIssue.projectId),
                eq(projects.workspaceId, visibleIssue.workspaceId),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (activeProject === undefined) throw new RunnersError("issue_not_found");
        const [lockedIssue] = await lockRows(
          tx,
          tx
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.id, issueId), isNull(issues.deletedAt)))
            .limit(1),
          issues,
          { strength: "update" },
        );
        if (lockedIssue === undefined) throw new RunnersError("issue_not_found");
        await expireStaleReviewPreflights(tx, issueId);
        const [lockedRunner] = await lockRows(
          tx,
          tx
            .select({ id: runners.id })
            .from(runners)
            .where(and(eq(runners.id, input.runnerId), isNull(runners.revokedAt)))
            .limit(1),
          runners,
          { strength: "update" },
        );
        if (lockedRunner === undefined) throw new RunnersError("runner_unavailable");

        const issue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (issue === null) throw new RunnersError("issue_not_found");
        const runner = await loadReviewRunner(tx, input.runnerId);
        if (runner === undefined) throw new RunnersError("runner_unavailable");
        await retireExpiredWorkForIssue(tx, issueId, {
          notifyActivity: deps.notifyActivity,
          onActivity: deps.onActivity,
        });
        const issueAssessment = await assessReviewIssueEligibility(tx, deps, human.humanId, issue, {
          gateEnabled: true,
        });
        if (!issueAssessment.eligible) throwIssueEligibilityFailure(issueAssessment);
        const runnerAssessment = assessReviewRunnerEligibility(human.humanId, issue, runner);
        if (!runnerAssessment.eligible) throwRunnerEligibilityFailure(runnerAssessment);
        if (issue.visit === null) throw new RunnersError("review_not_eligible");
        if (issue.currentRequirementsRevisionId === null) {
          throw new RunnersError("review_not_eligible");
        }

        let source: "handoff" | "manual";
        let baseInput: string;
        let headInput: string;
        if (input.target.kind === "handoff") {
          const [handoff] = await tx
            .select({
              state: issueReviewHandoffs.state,
              baseCommit: issueReviewHandoffs.baseCommit,
              headCommit: issueReviewHandoffs.headCommit,
            })
            .from(issueReviewHandoffs)
            .where(eq(issueReviewHandoffs.visitId, issue.visit.id))
            .limit(1);
          if (
            handoff === undefined ||
            handoff.state !== "captured" ||
            handoff.baseCommit === null ||
            handoff.headCommit === null
          ) {
            throw new RunnersError("review_target_unavailable");
          }
          source = "handoff";
          baseInput = handoff.baseCommit;
          headInput = handoff.headCommit;
        } else {
          source = "manual";
          baseInput = input.target.base;
          headInput = input.target.head;
        }

        const [pending] = await tx
          .select({ id: reviewPreflights.id })
          .from(reviewPreflights)
          .where(
            and(
              eq(reviewPreflights.issueId, issueId),
              eq(reviewPreflights.runnerId, input.runnerId),
              eq(reviewPreflights.state, "pending"),
            ),
          )
          .limit(1);
        if (pending !== undefined) throw new RunnersError("review_preflight_conflict");

        const preflightId = randomUUID();
        const [created] = await tx
          .insert(reviewPreflights)
          .values({
            id: preflightId,
            workspaceId: issue.workspaceId,
            projectId: issue.projectId,
            issueId,
            reviewVisitId: issue.visit.id,
            requirementsRevisionId: issue.currentRequirementsRevisionId,
            runnerId: input.runnerId,
            requestedByHumanId: human.humanId,
            source,
            state: "pending",
            baseInput,
            headInput,
          })
          .returning();
        if (created === undefined) throw new RunnersError("review_preflight_conflict");
        await enqueueRunnerCommand(tx, {
          runnerId: input.runnerId,
          kind: "resolve_review_target",
          payload: {
            preflightId,
            issueId,
            base: baseInput,
            head: headInput,
          },
        });
        return toReviewPreflight(created, runner.displayName, undefined, false);
      });
    },

    /**
     * #407: bind a human's confirmation to one resolved preflight pair,
     * Runner, Review visit and requirements revision. Only the eligible human
     * owner can confirm; obsolete visits or changed requirements are refused.
     */
    async confirmReviewPreflight(
      account: SessionAccount | null,
      issueId: string,
      preflightId: string,
      input: ConfirmReviewPreflightRequest,
    ): Promise<ReviewTargetConfirmation> {
      const human = requireAccount(account);
      return db.transaction(async (tx) => {
        const visibleIssue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (visibleIssue === null) throw new RunnersError("issue_not_found");
        const visibleRunner = await loadReviewRunner(tx, input.runnerId);
        if (visibleRunner === undefined) throw new RunnersError("runner_not_found");
        if (visibleRunner.hostHumanId !== human.humanId) {
          throw new RunnersError("runner_forbidden");
        }
        if (!reviewGateEnabled()) throw new RunnersError("review_unavailable");

        const [activeHuman] = await lockRows(
          tx,
          tx
            .select({ id: humans.id })
            .from(humans)
            .where(and(eq(humans.id, human.humanId), isNull(humans.deactivatedAt))),
          humans,
          { strength: "key share" },
        );
        if (activeHuman === undefined) throw new RunnersError("not_signed_in");
        const [agent] = await lockRows(
          tx,
          tx
            .select({ id: agents.id })
            .from(agents)
            .where(
              and(
                eq(agents.id, visibleRunner.agentId),
                eq(agents.humanId, visibleRunner.hostHumanId),
                isNull(agents.deletedAt),
              ),
            )
            .limit(1),
          agents,
          { strength: "key share" },
        );
        if (agent === undefined) throw new RunnersError("agent_not_found");
        const [activeProject] = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, visibleIssue.projectId),
                eq(projects.workspaceId, visibleIssue.workspaceId),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (activeProject === undefined) throw new RunnersError("issue_not_found");
        const [lockedIssue] = await lockRows(
          tx,
          tx
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.id, issueId), isNull(issues.deletedAt)))
            .limit(1),
          issues,
          { strength: "update" },
        );
        if (lockedIssue === undefined) throw new RunnersError("issue_not_found");
        await expireStaleReviewPreflights(tx, issueId);
        const [lockedRunner] = await lockRows(
          tx,
          tx
            .select({ id: runners.id })
            .from(runners)
            .where(and(eq(runners.id, input.runnerId), isNull(runners.revokedAt)))
            .limit(1),
          runners,
          { strength: "key share" },
        );
        if (lockedRunner === undefined) throw new RunnersError("runner_unavailable");

        const issue = await loadReviewIssueForHuman(tx, deps, human.humanId, issueId);
        if (issue === null) throw new RunnersError("issue_not_found");
        const runner = await loadReviewRunner(tx, input.runnerId);
        if (runner === undefined) throw new RunnersError("runner_unavailable");
        await retireExpiredWorkForIssue(tx, issueId, {
          notifyActivity: deps.notifyActivity,
          onActivity: deps.onActivity,
        });

        if (
          issue.status !== "review" ||
          issue.visit === null ||
          issue.visit.id !== input.reviewVisitId ||
          issue.currentRequirementsRevisionId !== input.requirementsRevisionId
        ) {
          throw new RunnersError("review_confirmation_obsolete");
        }
        const [preflight] = await tx
          .select()
          .from(reviewPreflights)
          .where(
            and(
              eq(reviewPreflights.id, preflightId),
              eq(reviewPreflights.issueId, issueId),
              eq(reviewPreflights.runnerId, input.runnerId),
            ),
          )
          .limit(1);
        if (preflight === undefined) throw new RunnersError("review_preflight_not_found");
        if (
          preflight.reviewVisitId !== input.reviewVisitId ||
          preflight.requirementsRevisionId !== input.requirementsRevisionId
        ) {
          throw new RunnersError("review_confirmation_obsolete");
        }
        if (preflight.state === "pending") throw new RunnersError("review_preflight_pending");
        if (preflight.state === "failed") {
          throw new RunnersError(
            "review_preflight_failed",
            undefined,
            preflight.failureReason === null
              ? undefined
              : (reviewPreflightFailureMessage(preflight.failureReason, preflight.failureSide) ??
                  undefined),
          );
        }
        if (
          preflight.baseCommit !== input.baseCommit ||
          preflight.headCommit !== input.headCommit
        ) {
          throw new RunnersError("review_target_mismatch");
        }

        const issueAssessment = await assessReviewIssueEligibility(tx, deps, human.humanId, issue, {
          gateEnabled: true,
        });
        if (!issueAssessment.eligible) {
          if (
            issueAssessment.reasons.some(
              (reason) => reason.code === "no_open_visit" || reason.code === "issue_not_in_review",
            )
          ) {
            throw new RunnersError(
              "review_confirmation_obsolete",
              undefined,
              eligibilityDetail(issueAssessment),
            );
          }
          throwIssueEligibilityFailure(issueAssessment);
        }
        const runnerAssessment = assessReviewRunnerEligibility(human.humanId, issue, runner);
        if (!runnerAssessment.eligible) throwRunnerEligibilityFailure(runnerAssessment);

        const [existing] = await tx
          .select()
          .from(reviewPreflightConfirmations)
          .where(eq(reviewPreflightConfirmations.preflightId, preflightId))
          .limit(1);
        if (existing !== undefined) return toReviewTargetConfirmation(existing);

        const [created] = await tx
          .insert(reviewPreflightConfirmations)
          .values({
            id: randomUUID(),
            preflightId,
            workspaceId: issue.workspaceId,
            projectId: issue.projectId,
            issueId,
            reviewVisitId: issue.visit.id,
            requirementsRevisionId: input.requirementsRevisionId,
            runnerId: input.runnerId,
            confirmedByHumanId: human.humanId,
            baseCommit: input.baseCommit,
            headCommit: input.headCommit,
          })
          .returning();
        if (created === undefined) throw new RunnersError("review_preflight_not_found");
        return toReviewTargetConfirmation(created);
      });
    },

    /**
     * #407: Runner host credential result report for one resolve command.
     * Only the preflight's own Runner may settle it, once; repeating the same
     * result is idempotent and a different result is refused.
     */
    async reportReviewPreflightResult(
      credential: string | undefined,
      runnerId: string,
      preflightId: string,
      input: ReviewPreflightResultRequest,
    ): Promise<ReviewPreflight> {
      return db.transaction(async (tx) => {
        const auth = await authenticateHostRunnerForDeps(
          deps,
          tx,
          credential,
          runnerId,
          false,
          "read",
        );
        if (!reviewGateEnabled()) throw new RunnersError("review_unavailable");
        const [preflight] = await tx
          .select()
          .from(reviewPreflights)
          .where(and(eq(reviewPreflights.id, preflightId), eq(reviewPreflights.runnerId, runnerId)))
          .limit(1);
        if (preflight === undefined) throw new RunnersError("review_preflight_not_found");
        const settledMatches = (row: ReviewPreflightRow): boolean => {
          if (input.state === "failed") {
            return (
              row.state === "failed" &&
              row.failureReason === input.reason &&
              row.failureSide === (input.side ?? null)
            );
          }
          return (
            row.state === "resolved" &&
            row.baseCommit === input.baseCommit &&
            row.headCommit === input.headCommit &&
            row.fileCount === input.fileCount &&
            row.additions === input.additions &&
            row.deletions === input.deletions
          );
        };
        if (preflight.state !== "pending") {
          if (settledMatches(preflight)) {
            return toReviewPreflight(preflight, auth.runner.displayName, undefined, false);
          }
          throw new RunnersError("review_preflight_conflict");
        }
        let updated: ReviewPreflightRow | undefined;
        if (input.state === "resolved") {
          const files = input.files.slice(0, Math.min(REVIEW_PREFLIGHT_MAX_FILES, input.fileCount));
          [updated] = await tx
            .update(reviewPreflights)
            .set({
              state: "resolved",
              baseCommit: input.baseCommit,
              headCommit: input.headCommit,
              fileCount: input.fileCount,
              additions: input.additions,
              deletions: input.deletions,
              files,
              filesTruncated: input.fileCount > files.length,
              resolvedAt: sql`statement_timestamp()`,
            })
            .where(and(eq(reviewPreflights.id, preflightId), eq(reviewPreflights.state, "pending")))
            .returning();
        } else {
          [updated] = await tx
            .update(reviewPreflights)
            .set({
              state: "failed",
              failureReason: input.reason,
              failureSide: input.side ?? null,
              resolvedAt: sql`statement_timestamp()`,
            })
            .where(and(eq(reviewPreflights.id, preflightId), eq(reviewPreflights.state, "pending")))
            .returning();
        }
        if (updated === undefined) {
          const [fresh] = await tx
            .select()
            .from(reviewPreflights)
            .where(eq(reviewPreflights.id, preflightId))
            .limit(1);
          if (fresh !== undefined && settledMatches(fresh)) {
            return toReviewPreflight(fresh, auth.runner.displayName, undefined, false);
          }
          throw new RunnersError("review_preflight_conflict");
        }
        return toReviewPreflight(updated, auth.runner.displayName, undefined, false);
      });
    },

    /**
     * `--auto-claim`: atomically pick the next ready issue for this Runner's
     * bound project and Agent through the very same Dispatch creation path as
     * manual delegation. A null result means "nothing dispatchable right now".
     */
    async autoClaim(
      credential: string | undefined,
      runnerId: string,
      filter: ReadyWorkFilter = "assignedToMe",
      labels: readonly string[] = [],
    ): Promise<AutoClaimResponse> {
      // Labels match case-insensitively; resolve once for the scan and the lock re-check.
      const wanted = wantedLabels(labels);
      return db.transaction(async (tx) => {
        // Read-only live checks first. Locking `runners` here would invert the
        // global issues -> runners -> runner_dispatches order when we later
        // lock the issue row, so the locking check happens after the scan.
        const scanned = await authenticateHostRunnerForDeps(
          deps,
          tx,
          credential,
          runnerId,
          false,
          "contribute",
        );
        const scannedAgentId = scanned.runner.agentId;

        // Mirrors work-sessions' `readyWork` readiness rules, plus dispatch
        // state: no live session, no open blocker, no pending/active/uncertain
        // Dispatch, and never a trashed, closed or input-blocked issue.
        const liveSession = and(
          eq(workSessions.issueId, issues.id),
          eq(workSessions.status, "active"),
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
        const noActiveDispatch = notExists(
          tx
            .select({ id: runnerDispatches.id })
            .from(runnerDispatches)
            .where(
              and(
                eq(runnerDispatches.issueId, issues.id),
                inArray(runnerDispatches.state, ["pending", "active", "uncertain"]),
                not(dispatchDueCondition()),
              ),
            ),
        );
        // `assignedToMe` means the host human's issues; another human's
        // assigned issues are never candidates for this runner.
        const ownerHumanId = scanned.host.humanId;
        const assignee =
          filter === "unassigned"
            ? isNull(issues.assigneeHumanId)
            : filter === "assignedToMe"
              ? eq(issues.assigneeHumanId, ownerHumanId)
              : or(isNull(issues.assigneeHumanId), eq(issues.assigneeHumanId, ownerHumanId));
        const candidateConditions = [
          eq(issues.projectId, scanned.runner.projectId),
          isNull(issues.deletedAt),
          isNull(projects.deletedAt),
          eq(issues.status, "todo"),
          eq(issues.needsInput, false),
          isNull(workSessions.id),
          noOpenBlocker,
          noActiveDispatch,
          assignee,
        ];
        // Every requested label must be attached (case-insensitive AND).
        for (const label of wanted) candidateConditions.push(issueCarriesLabel(tx, label));
        const candidates = await tx
          .select({ id: issues.id })
          .from(issues)
          .innerJoin(projects, eq(issues.projectId, projects.id))
          .leftJoin(workSessions, liveSession)
          .where(and(...candidateConditions))
          .orderBy(
            sql`case when ${issues.assigneeHumanId} = ${ownerHumanId} then 0 else 1 end`,
            ...issueBoardOrder,
          )
          .limit(10);
        if (candidates.length === 0) return { dispatch: null };

        // Lock the project first, then every candidate issue in ONE ascending
        // pass (global lock order: projects -> issues -> runners).
        const [activeProject] = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, scanned.runner.projectId),
                eq(projects.workspaceId, scanned.runner.workspaceId),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (activeProject === undefined) return { dispatch: null };

        // Include issues with any due retirement so the cleanup below never
        // locks an issue after the runner lock (canonical issues -> runners).
        const dueIssues = await tx
          .selectDistinct({ issueId: runnerDispatches.issueId })
          .from(runnerDispatches)
          .where(and(eq(runnerDispatches.runnerId, runnerId), dispatchDueCondition()));
        const locked = await lockRows(
          tx,
          tx
            .select({ id: issues.id })
            .from(issues)
            .where(
              inArray(
                issues.id,
                sortedLockIds([
                  ...candidates.map((row) => row.id),
                  ...dueIssues.map((row) => row.issueId),
                ]),
              ),
            ),
          issues,
          { strength: "update" },
        );
        const held = new Set(locked.map((row) => row.id));

        // Only now lock the runner and re-verify revocation, membership,
        // contribute access and the slot ceiling under that lock.
        const { host, runner } = await authenticateHostRunnerForDeps(
          deps,
          tx,
          credential,
          runnerId,
          true,
          "contribute",
        );
        if (runner.agentId !== scannedAgentId) return { dispatch: null };
        const heldIssueIds = sortedLockIds([...held]);
        if (heldIssueIds.length > 0) {
          await endDispatchesWithoutLiveSession(
            tx,
            and(
              eq(runnerDispatches.runnerId, runnerId),
              inArray(runnerDispatches.issueId, heldIssueIds),
            ),
            {
              notifyActivity: deps.notifyActivity,
              onActivity: deps.onActivity,
            },
          );
        }

        const [active] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(runnerDispatches)
          .where(
            and(
              eq(runnerDispatches.runnerId, runnerId),
              inArray(runnerDispatches.state, ["active", "uncertain"]),
            ),
          );
        const [queued] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(runnerDispatches)
          .where(
            and(eq(runnerDispatches.runnerId, runnerId), eq(runnerDispatches.state, "pending")),
          );
        // `activeSlotCount` can lag between acceptDispatch and the next
        // heartbeat; the live active-dispatch count is the safer upper bound.
        if (
          Math.max(runner.activeSlotCount, active?.count ?? 0) + (queued?.count ?? 0) >=
          runner.maxConcurrency
        ) {
          return { dispatch: null };
        }

        for (const candidate of candidates) {
          if (!held.has(candidate.id)) continue;
          try {
            await assertIssueStillDispatchable(tx, candidate.id, host.humanId, filter, wanted, {
              notifyActivity: deps.notifyActivity,
              onActivity: deps.onActivity,
            });
            const dispatch = await insertDispatchLocked(tx, {
              runnerId,
              issueId: candidate.id,
              workspaceId: runner.workspaceId,
              projectId: runner.projectId,
              agentId: runner.agentId,
              requestedByHumanId: host.humanId,
              prompt: undefined,
              purpose: WorkSessionPurpose.enum.implementation,
              harness: undefined,
              model: undefined,
              effort: undefined,
            });
            return { dispatch };
          } catch (error) {
            // A candidate can become unclaimable between the scan and the
            // lock; skip it and try the next one in the same transaction.
            if (
              error instanceof RunnersError &&
              (error.kind === "issue_not_claimable" ||
                error.kind === "issue_not_dispatchable" ||
                error.kind === "issue_not_found" ||
                error.kind === "dispatch_uncertain")
            ) {
              continue;
            }
            throw error;
          }
        }
        return { dispatch: null };
      });
    },

    /** One-shot `orrery-runner work`: create one Dispatch for a resolved issue. */
    async createRunnerDispatch(
      credential: string | undefined,
      runnerId: string,
      input: RunnerDispatchRequest,
    ): Promise<Dispatch> {
      const issueId = input.issueId;
      const requestedPrompt = input.prompt ?? "";
      // Same normalization as the manual path: trimmed, empty means omitted.
      const prompt = requestedPrompt.trim() === "" ? undefined : requestedPrompt.trim();
      const purpose = input.purpose ?? WorkSessionPurpose.enum.implementation;
      return db.transaction(async (tx) => {
        // Read-only live check, then lock projects -> issues -> runners.
        const scanned = await authenticateHostRunnerForDeps(
          deps,
          tx,
          credential,
          runnerId,
          false,
          "contribute",
        );
        const [project] = await lockRows(
          tx,
          tx
            .select({ workspaceId: projects.workspaceId })
            .from(projects)
            .where(
              and(
                eq(projects.id, scanned.runner.projectId),
                eq(projects.workspaceId, scanned.runner.workspaceId),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (project === undefined) throw new RunnersError("issue_not_found");
        const [issue] = await lockRows(
          tx,
          tx
            .select({
              projectId: issues.projectId,
              workspaceId: projects.workspaceId,
              deletedAt: issues.deletedAt,
            })
            .from(issues)
            .innerJoin(projects, eq(issues.projectId, projects.id))
            .where(
              and(eq(issues.id, issueId), isNull(issues.deletedAt), isNull(projects.deletedAt)),
            )
            .limit(1),
          issues,
          { strength: "update" },
        );
        const { host, runner } = await authenticateHostRunnerForDeps(
          deps,
          tx,
          credential,
          runnerId,
          true,
          "contribute",
        );
        if (
          issue === undefined ||
          issue.deletedAt !== null ||
          project.workspaceId !== runner.workspaceId ||
          issue.projectId !== runner.projectId
        ) {
          throw new RunnersError("issue_not_found");
        }
        assertHarnessAvailable(runner.harnessCatalog, input.harness);
        const isReview = purpose === WorkSessionPurpose.enum.review;
        // Same order as the manual path: authenticate and resolve the target
        // before revealing that review is closed.
        if (isReview && !reviewGateEnabled()) throw new RunnersError("review_unavailable");
        let reviewContext: ReviewAttemptCreationContext | undefined;
        if (isReview) {
          if (input.reviewConfirmationId === undefined) {
            throw new RunnersError("review_confirmation_required");
          }
          const reviewSelection = reviewSelectionForCapability(
            runner.harnessCatalog,
            input.harness,
            input.model,
            input.mode ?? "inspect",
            input.checkIds ?? [],
            reviewVerificationGateEnabled(),
            input.catalogRevision ?? null,
          );
          await endDispatchesWithoutLiveSession(tx, eq(runnerDispatches.issueId, issueId), {
            notifyActivity: deps.notifyActivity,
            onActivity: deps.onActivity,
          });
          const validation = await validateReviewConfirmation(tx, deps, {
            confirmationId: input.reviewConfirmationId,
            humanId: host.humanId,
            gateEnabled: reviewGateEnabled(),
            expected: { issueId, runnerId },
          });
          if (!validation.valid) {
            throw new RunnersError(validation.code, undefined, validation.detail);
          }
          if (validation.issue.visit === null) {
            throw new RunnersError("review_confirmation_obsolete");
          }
          reviewContext = {
            confirmationId: validation.confirmation.id,
            reviewVisitId: validation.confirmation.reviewVisitId,
            requirementsRevisionId: validation.confirmation.requirementsRevisionId,
            // Freeze discussion at dispatch, including comments posted after
            // this Review visit opened but before the human delegated (#401).
            discussionCutoffAt: await databaseStatementTime(tx),
            baseSha: validation.confirmation.baseCommit,
            headSha: validation.confirmation.headCommit,
            mode: input.mode ?? "inspect",
            checkIds: reviewSelection.checkIds,
            catalogRevision: reviewSelection.catalogRevision,
          };
        } else {
          await assertIssueStillDispatchable(tx, issueId, host.humanId, "all", [], {
            notifyActivity: deps.notifyActivity,
            onActivity: deps.onActivity,
          });
        }
        return await insertDispatchLocked(tx, {
          runnerId,
          issueId,
          workspaceId: project.workspaceId,
          projectId: issue.projectId,
          agentId: runner.agentId,
          requestedByHumanId: host.humanId,
          prompt,
          purpose,
          harness: input.harness,
          model: input.model,
          effort: input.effort,
          reviewContext,
        });
      });
    },

    /** Resolve a CLI target across workspaces without guessing an ambiguous key. */
    async resolveIssue(
      credential: string | undefined,
      request: IssueResolveRequest,
    ): Promise<IssueResolveResponse> {
      return db.transaction((tx) => resolveIssueForHost(deps, tx, credential, request));
    },

    /**
     * Host-authenticated target discovery (#229). Authenticates exclusively
     * with the enrolled host credential: human session cookies, Agent API
     * keys (`orr_ak_...`) and Dispatch tokens (`orr_dt_...`) all fail
     * `readHostByCredential` with 401. Returns the host owner's personal
     * workspace and non-suspended shared memberships (keeping workspaces with
     * zero `Contribute+` projects), only non-trashed projects at the live
     * `Contribute` ceiling, and the owner's own installation-wide agents with
     * `registerRunner`'s deterministic `(createdAt, id)` default.
     */
    async listTargets(credential: string | undefined): Promise<RunnerTargetsResponse> {
      return db.transaction(async (tx) => {
        const host = await readHostByCredential(tx, credential);
        const scopes = await listHostWorkspaces(tx, host.humanId);
        if (scopes.length > RUNNER_TARGETS_MAX_WORKSPACES) {
          throw new RunnersError("targets_too_large");
        }
        const ownedAgents = await tx
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.humanId, host.humanId), isNull(agents.deletedAt)))
          .orderBy(agents.createdAt, agents.id);
        if (ownedAgents.length > RUNNER_TARGETS_MAX_AGENTS) {
          throw new RunnersError("targets_too_large");
        }
        const listed: RunnerTargetsResponse["workspaces"] = [];
        let projectTotal = 0;
        for (const scope of scopes) {
          const candidateProjects = await tx
            .select({ id: projects.id, key: projects.key, name: projects.name })
            .from(projects)
            .where(and(eq(projects.workspaceId, scope.id), isNull(projects.deletedAt)))
            .orderBy(projects.id);
          const ceiling =
            candidateProjects.length === 0
              ? new Map<string, ProjectAccessLevel | null>()
              : await deps.projectAccessCeiling(
                  tx,
                  scope.id,
                  host.humanId,
                  candidateProjects.map((project) => project.id),
                );
          const visible = [];
          for (const project of candidateProjects) {
            const level = ceiling.get(project.id);
            if (!hasAccess(level, "contribute", deps.projectAccessAtLeast)) continue;
            visible.push({
              id: project.id,
              key: project.key,
              name: project.name,
              accessLevel: level!,
            });
          }
          projectTotal += visible.length;
          if (projectTotal > RUNNER_TARGETS_MAX_PROJECTS) {
            throw new RunnersError("targets_too_large");
          }
          listed.push({
            id: scope.id,
            name: scope.name,
            slug: workspaceSlug(scope.name),
            kind: scope.kind,
            projects: visible,
          });
        }
        return {
          workspaces: listed,
          agents: ownedAgents,
          defaultAgentId: ownedAgents[0]?.id ?? null,
        };
      });
    },

    /** Ephemeral one-shot teardown: revoke the Runner and its Dispatch tokens. */
    async markRunnerOffline(
      credential: string | undefined,
      runnerId: string,
    ): Promise<{ runnerId: string; revokedRunners: number }> {
      return db.transaction(async (tx) => {
        const host = await readHostByCredential(tx, credential);
        // Read first for validation/idempotence; lock order below is issues ->
        // runners -> runner_dispatches so this path serializes with reports.
        const [peek] = await tx.select().from(runners).where(eq(runners.id, runnerId)).limit(1);
        if (peek === undefined || peek.hostId !== host.host.id) {
          throw new RunnersError("runner_not_found");
        }
        if (!(await canSeeWorkspace(tx, peek.workspaceId, host.humanId))) {
          throw new RunnersError("runner_revoked");
        }
        const peekCeiling = await deps.projectAccessCeiling(tx, peek.workspaceId, host.humanId, [
          peek.projectId,
        ]);
        if (!hasAccess(peekCeiling.get(peek.projectId), "read", deps.projectAccessAtLeast)) {
          throw new RunnersError("runner_revoked");
        }
        if (peek.revokedAt !== null) return { runnerId, revokedRunners: 0 };

        const sets = await collectRunnerRevocationRows(tx, { runnerIds: [runnerId] });
        const seqs = await lockRunnerRevocationRows(tx, sets);
        const [runner] = await lockRows(
          tx,
          tx.select().from(runners).where(eq(runners.id, runnerId)).limit(1),
          runners,
          { strength: "update" },
        );
        if (runner === undefined || runner.hostId !== host.host.id) {
          throw new RunnersError("runner_not_found");
        }
        // Idempotent teardown: a retry (e.g. after a SIGTERM race) is a clean
        // no-op, never a 401 that would leave an orphaned Runner behind.
        if (runner.revokedAt !== null) return { runnerId, revokedRunners: 0 };

        // Revokes every token AND enqueues cancel/settles any stranded
        // pending/active/uncertain dispatch in this same transaction.
        await revokeLockedRunners(
          tx,
          [runnerId],
          "runner_offline",
          {
            notifyActivity: deps.notifyActivity,
            onActivity: deps.onActivity,
          },
          seqs,
        );
        await tx
          .update(runners)
          .set({ revokedAt: sql`statement_timestamp()`, activeSlotCount: 0 })
          .where(and(eq(runners.id, runnerId), isNull(runners.revokedAt)));
        return { runnerId, revokedRunners: 1 };
      });
    },

    /** List a human's dispatches for an issue (never a cross-member directory). */
    async listIssueDispatches(
      account: SessionAccount | null,
      issueId: string,
    ): Promise<Dispatch[]> {
      const human = requireAccount(account);
      return db.transaction(async (tx) => {
        const [issue] = await tx
          .select({
            id: issues.id,
            projectId: issues.projectId,
            workspaceId: projects.workspaceId,
            deletedAt: issues.deletedAt,
          })
          .from(issues)
          .innerJoin(projects, eq(issues.projectId, projects.id))
          .where(and(eq(issues.id, issueId), isNull(issues.deletedAt), isNull(projects.deletedAt)))
          .limit(1);
        if (
          issue === undefined ||
          issue.deletedAt !== null ||
          !(await canSeeWorkspace(tx, issue.workspaceId, human.humanId))
        ) {
          throw new RunnersError("issue_not_found");
        }
        const ceiling = await projectAccessCeiling(tx, issue.workspaceId, human.humanId, [
          issue.projectId,
        ]);
        if (!hasAccess(ceiling.get(issue.projectId), "read", projectAccessAtLeast)) {
          throw new RunnersError("issue_not_found");
        }
        await endDispatchesWithoutLiveSession(tx, eq(runnerDispatches.issueId, issueId), {
          notifyActivity: deps.notifyActivity,
          onActivity: deps.onActivity,
        });
        const rows = await tx
          .select(dispatchFields)
          .from(runnerDispatches)
          .innerJoin(runners, eq(runnerDispatches.runnerId, runners.id))
          .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
          .innerJoin(projects, eq(runnerDispatches.projectId, projects.id))
          // Project readers (not just the host owner) see Recent dispatches;
          // access was already checked above (#239 reader visibility). #257:
          // hide dispatches whose project is in the Trash.
          .where(and(eq(runnerDispatches.issueId, issueId), isNull(projects.deletedAt)));
        return rows.map(toDispatch);
      });
    },

    /**
     * One Dispatch's metadata, including its prompt, for the Live Session
     * Studio. Project readers may view it (issue #239); workspace members
     * without project Read access keep receiving 404, never a 403 oracle.
     */
    async getDispatch(
      credential: string | undefined,
      account: SessionAccount | null,
      dispatchId: string,
    ): Promise<Dispatch> {
      if (account === null) {
        // Authenticate first: an anonymous or invalid host credential gets 401,
        // never a 404 that would leak whether the dispatch id exists.
        await db.transaction((tx) => readHostByCredential(tx, credential));
      }
      return db.transaction(async (tx) => {
        const dispatch = await readDispatch(tx, dispatchId);
        const [issue] = await tx
          .select({ deletedAt: issues.deletedAt, projectDeletedAt: projects.deletedAt })
          .from(issues)
          .innerJoin(projects, eq(issues.projectId, projects.id))
          .where(eq(issues.id, dispatch.issueId))
          .limit(1);
        if (issue === undefined || issue.deletedAt !== null || issue.projectDeletedAt !== null) {
          throw new RunnersError("dispatch_not_found");
        }
        if (account !== null) {
          if (!(await canSeeWorkspace(tx, dispatch.workspaceId, account.humanId))) {
            throw new RunnersError("dispatch_not_found");
          }
          const ceiling = await projectAccessCeiling(tx, dispatch.workspaceId, account.humanId, [
            dispatch.projectId,
          ]);
          if (!hasAccess(ceiling.get(dispatch.projectId), "read", projectAccessAtLeast)) {
            throw new RunnersError("dispatch_not_found");
          }
          return toDispatch(dispatch);
        }
        // Runner host credential: a still-valid credential alone is not enough.
        // Re-check the owner's live Runner, workspace membership and project
        // Read in this transaction. Every denial is a 404, never an oracle for
        // a Dispatch id the host can no longer see (#239 live ACL).
        const host = await readHostByCredential(tx, credential);
        const [runner] = await tx
          .select({ revokedAt: runners.revokedAt })
          .from(runners)
          .where(eq(runners.id, dispatch.runnerId))
          .limit(1);
        if (
          dispatch.hostId !== host.host.id ||
          runner === undefined ||
          runner.revokedAt !== null ||
          !(await canSeeWorkspace(tx, dispatch.workspaceId, host.humanId))
        ) {
          throw new RunnersError("dispatch_not_found");
        }
        const ceiling = await projectAccessCeiling(tx, dispatch.workspaceId, host.humanId, [
          dispatch.projectId,
        ]);
        if (!hasAccess(ceiling.get(dispatch.projectId), "read", projectAccessAtLeast)) {
          throw new RunnersError("dispatch_not_found");
        }
        return toDispatch(dispatch);
      });
    },

    /**
     * #401/#411: a Runner refused a pending Review Dispatch after local
     * pre-claim revalidation (exact objects/content, Harness/model, support or
     * confinement proof). Settle the pending Dispatch as a failed attempt with
     * history through the authenticated host channel, before any claim exists:
     * never create a Run or Work session, never auto-retry, and make replays
     * idempotent. A Dispatch already accepted/active is not rewritten here.
     */
    async refuseDispatch(
      credential: string | undefined,
      runnerId: string,
      dispatchId: string,
      input: RefuseDispatchRequest,
    ): Promise<Dispatch> {
      return db.transaction(async (tx) => {
        const { runner } = await authenticateHostRunnerForDeps(
          deps,
          tx,
          credential,
          runnerId,
          false,
          "read",
        );
        const [peek] = await tx
          .select({
            issueId: runnerDispatches.issueId,
            runnerId: runnerDispatches.runnerId,
            purpose: runnerDispatches.purpose,
            dispatchAttemptId: runnerDispatches.dispatchAttemptId,
          })
          .from(runnerDispatches)
          .where(eq(runnerDispatches.id, dispatchId))
          .limit(1);
        if (
          peek === undefined ||
          peek.runnerId !== runner.id ||
          peek.purpose !== WorkSessionPurpose.enum.review
        ) {
          throw new RunnersError("dispatch_not_found");
        }
        if (peek.dispatchAttemptId !== input.dispatchAttemptId) {
          throw new RunnersError(
            "dispatch_not_pending",
            undefined,
            "This refusal names a different Dispatch attempt.",
          );
        }
        // Canonical lock order for Dispatch settlement: issue -> runner
        // dispatch. The runner lock is unnecessary because no Runner row is
        // mutated; host authentication already rechecked live access.
        const [issue] = await lockRows(
          tx,
          tx.select({ id: issues.id }).from(issues).where(eq(issues.id, peek.issueId)).limit(1),
          issues,
          { strength: "update" },
        );
        if (issue === undefined) throw new RunnersError("dispatch_not_found");
        const [dispatch] = await lockRows(
          tx,
          tx
            .select({
              id: runnerDispatches.id,
              issueId: runnerDispatches.issueId,
              projectId: runnerDispatches.projectId,
              agentId: runnerDispatches.agentId,
              state: runnerDispatches.state,
              purpose: runnerDispatches.purpose,
              dispatchAttemptId: runnerDispatches.dispatchAttemptId,
            })
            .from(runnerDispatches)
            .where(
              and(eq(runnerDispatches.id, dispatchId), eq(runnerDispatches.runnerId, runnerId)),
            )
            .limit(1),
          runnerDispatches,
          { strength: "update" },
        );
        if (dispatch === undefined || dispatch.purpose !== WorkSessionPurpose.enum.review) {
          throw new RunnersError("dispatch_not_found");
        }
        if (dispatch.state === "ended") {
          // A retried refusal after a lost reply is idempotent and never
          // records a second termination or notification.
          return toDispatch(await readDispatch(tx, dispatchId));
        }
        if (dispatch.state !== "pending") {
          throw new RunnersError("dispatch_not_pending");
        }
        await tx
          .update(runnerDispatches)
          .set({
            state: "ended",
            endedAt: sql`statement_timestamp()`,
            needsHumanResolution: false,
          })
          .where(eq(runnerDispatches.id, dispatchId));
        // A pending Dispatch should be tokenless; revoke defensively so an
        // anomalous token can never outlive its ended attempt.
        await tx
          .update(dispatchTokens)
          .set({ revokedAt: sql`statement_timestamp()` })
          .where(and(eq(dispatchTokens.dispatchId, dispatchId), isNull(dispatchTokens.revokedAt)));
        await settleReviewAttempt(tx, {
          dispatchId,
          issueId: dispatch.issueId,
          workSessionId: null,
          projectId: dispatch.projectId,
          agentId: dispatch.agentId,
          reason: "failed",
          priorState: "pending",
          cancel: {
            runnerId,
            dispatchAttemptId: dispatch.dispatchAttemptId,
            reason: "review_refused",
          },
          notify: deps.notifyActivity,
          onActivity: deps.onActivity,
        });
        return toDispatch(await readDispatch(tx, dispatchId));
      });
    },

    /**
     * Runner-host acceptance. Run registration, claim and token minting share
     * one transaction, so an interrupted accept leaves no partial credential.
     */
    async acceptDispatch(
      credential: string | undefined,
      runnerId: string,
      dispatchId: string,
    ): Promise<DispatchAcceptance> {
      type AcceptOutcome = DispatchAcceptance | { error: RunnersError } | { retryDeadline: true };
      const attemptOnce = (): Promise<AcceptOutcome> =>
        db.transaction(async (tx): Promise<AcceptOutcome> => {
          const host = await readHostByCredential(tx, credential);
          const [joined] = await tx
            .select({
              runner: runnerFields,
              hostRevokedAt: runnerHosts.revokedAt,
              projectName: projects.name,
              projectDeletedAt: projects.deletedAt,
            })
            .from(runners)
            .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
            .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
            .innerJoin(projects, eq(runners.projectId, projects.id))
            .where(eq(runners.id, runnerId))
            .limit(1);
          if (joined === undefined || joined.runner.hostId !== host.host.id) {
            throw new RunnersError("runner_not_found");
          }
          if (
            joined.runner.revokedAt !== null ||
            joined.hostRevokedAt !== null ||
            joined.projectDeletedAt !== null
          ) {
            throw new RunnersError("runner_revoked");
          }
          if (!(await canSeeWorkspace(tx, joined.runner.workspaceId, host.humanId))) {
            throw new RunnersError("runner_revoked");
          }
          const hostCeiling = await projectAccessCeiling(
            tx,
            joined.runner.workspaceId,
            host.humanId,
            [joined.runner.projectId],
          );
          const hostLevel = hostCeiling.get(joined.runner.projectId);
          if (!hasAccess(hostLevel, "contribute", projectAccessAtLeast)) {
            throw new RunnersError("runner_revoked");
          }

          // Read the dispatch's issue/agent without locking, then take the
          // global lock order: humans/agents/workspace_memberships (FOR KEY
          // SHARE) -> projects -> issues -> runners -> runner_dispatches.
          // Locking membership before projects/issues/dispatches prevents an AB-BA
          // deadlock with workspace member removal (which deletes membership first,
          // then locks runner_dispatches to cancel dispatches).
          const [peek] = await tx
            .select({
              issueId: runnerDispatches.issueId,
              agentId: runnerDispatches.agentId,
            })
            .from(runnerDispatches)
            .where(
              and(eq(runnerDispatches.id, dispatchId), eq(runnerDispatches.runnerId, runnerId)),
            )
            .limit(1);
          if (peek === undefined) throw new RunnersError("dispatch_not_found");
          const [activeOwner] = await lockRows(
            tx,
            tx
              .select({ id: humans.id })
              .from(humans)
              .where(and(eq(humans.id, host.humanId), isNull(humans.deactivatedAt))),
            humans,
            { strength: "key share" },
          );
          if (activeOwner === undefined) throw new RunnersError("runner_revoked");
          await lockRows(
            tx,
            tx.select({ id: agents.id }).from(agents).where(eq(agents.id, peek.agentId)),
            agents,
            { strength: "key share" },
          );
          const [ws] = await tx
            .select({ personalOwnerHumanId: workspaces.personalOwnerHumanId })
            .from(workspaces)
            .where(eq(workspaces.id, joined.runner.workspaceId))
            .limit(1);
          if (ws === undefined) throw new RunnersError("runner_revoked");
          if (ws.personalOwnerHumanId !== host.humanId) {
            const [membership] = await lockRows(
              tx,
              tx
                .select({ id: workspaceMemberships.id })
                .from(workspaceMemberships)
                .where(
                  and(
                    eq(workspaceMemberships.workspaceId, joined.runner.workspaceId),
                    eq(workspaceMemberships.humanId, host.humanId),
                    isNull(workspaceMemberships.suspendedAt),
                  ),
                ),
              workspaceMemberships,
              { strength: "key share" },
            );
            if (membership === undefined) throw new RunnersError("runner_revoked");
          }

          const [activeProject] = await lockRows(
            tx,
            tx
              .select({ id: projects.id })
              .from(projects)
              .where(
                and(
                  eq(projects.id, joined.runner.projectId),
                  eq(projects.workspaceId, joined.runner.workspaceId),
                  isNull(projects.deletedAt),
                ),
              )
              .limit(1),
            projects,
            { strength: "no key update" },
          );
          if (activeProject === undefined) throw new RunnersError("runner_revoked");
          await lockRows(
            tx,
            tx.select({ id: issues.id }).from(issues).where(eq(issues.id, peek.issueId)).limit(1),
            issues,
            { strength: "update" },
          );
          // Resolve any overdue question BEFORE locking runners / runner_dispatches
          // and commit immediately so questions (45) -> runners (46) ->
          // runner_dispatches (48) -> work_sessions (54) is never inverted.
          const deadlineProbe = deps.hasDueQuestion;
          const deadlineEvaluator = deps.evaluateQuestionDeadline;
          if (deadlineProbe !== undefined && deadlineEvaluator === undefined) {
            throw new Error("question deadline evaluator is not wired");
          }
          const prechecksDeadline = deadlineProbe !== undefined && deadlineEvaluator !== undefined;
          if (
            deadlineProbe !== undefined &&
            deadlineEvaluator !== undefined &&
            (await deadlineProbe(tx, peek.issueId))
          ) {
            await deadlineEvaluator(tx, peek.issueId);
            return { retryDeadline: true };
          }
          // Lock the runner in global projects -> issues -> runners ->
          // runner_dispatches order and re-check revocation so a concurrent
          // host revocation or offline teardown cannot race token minting or
          // AB-BA deadlock on runner_dispatches -> runners.
          const [lockedRunner] = await lockRows(
            tx,
            tx
              .select({ id: runners.id, harnessCatalog: runners.harnessCatalog })
              .from(runners)
              .where(and(eq(runners.id, runnerId), isNull(runners.revokedAt)))
              .limit(1),
            runners,
            { strength: "update" },
          );
          if (lockedRunner === undefined) throw new RunnersError("runner_revoked");
          const [dispatch] = await lockRows(
            tx,
            tx
              .select()
              .from(runnerDispatches)
              .where(
                and(eq(runnerDispatches.id, dispatchId), eq(runnerDispatches.runnerId, runnerId)),
              )
              .limit(1),
            runnerDispatches,
            { strength: "update" },
          );
          if (dispatch === undefined) throw new RunnersError("dispatch_not_found");
          if (dispatch.purpose !== WorkSessionPurpose.enum.implementation && !reviewGateEnabled()) {
            throw new RunnersError("review_unavailable");
          }
          if (dispatch.state === "pending") {
            const [expiredCommand] = await tx
              .select({ id: runnerCommands.id })
              .from(runnerCommands)
              .where(
                and(
                  eq(runnerCommands.dispatchId, dispatchId),
                  eq(runnerCommands.kind, "dispatch"),
                  lte(runnerCommands.expiresAt, sql`statement_timestamp()`),
                ),
              )
              .limit(1);
            if (expiredCommand !== undefined) {
              await endDispatchesWithoutLiveSession(tx, eq(runnerDispatches.id, dispatchId), {
                notifyActivity: deps.notifyActivity,
                onActivity: deps.onActivity,
              });
              return { error: new RunnersError("dispatch_not_pending") };
            }
          }
          const rejectReviewAcceptance = async (
            row: NonNullable<typeof dispatch>,
            kind: RunnersErrorKind,
            detail?: string,
          ) => {
            const activeRedelivery = row.state === "active";
            // Settle while the Dispatch is still pending/active so the shared
            // helper can retire queued work or enqueue its cancel command
            // before the row ends.
            await settleReviewAttempt(tx, {
              dispatchId: row.id,
              issueId: row.issueId,
              workSessionId: row.workSessionId,
              projectId: row.projectId,
              agentId: row.agentId,
              reason: "failed",
              priorState: activeRedelivery ? "active" : "pending",
              cancel: activeRedelivery
                ? {
                    runnerId,
                    dispatchAttemptId: row.dispatchAttemptId,
                    reason: "review_refused",
                    enqueueCancel: enqueueCancelForDispatch,
                  }
                : {
                    runnerId,
                    dispatchAttemptId: row.dispatchAttemptId,
                    reason: "review_refused",
                  },
              notify: deps.notifyActivity,
              onActivity: deps.onActivity,
            });
            await tx
              .update(dispatchTokens)
              .set({ revokedAt: sql`statement_timestamp()` })
              .where(and(eq(dispatchTokens.dispatchId, row.id), isNull(dispatchTokens.revokedAt)));
            if (activeRedelivery && row.workSessionId !== null) {
              await tx
                .update(workSessions)
                .set({
                  status: WorkSessionStatus.enum.released,
                  endedAt: sql`statement_timestamp()`,
                  updatedAt: sql`statement_timestamp()`,
                })
                .where(
                  and(
                    eq(workSessions.id, row.workSessionId),
                    eq(workSessions.status, WorkSessionStatus.enum.active),
                  ),
                );
            }
            await tx
              .update(runnerDispatches)
              .set({
                state: "ended",
                endedAt: sql`statement_timestamp()`,
                needsHumanResolution: false,
              })
              .where(eq(runnerDispatches.id, row.id));
            return { error: new RunnersError(kind, undefined, detail) };
          };
          if (!canAcceptDispatch(dispatch.state)) {
            // A redelivered dispatch command (the ack had not committed) must be
            // idempotent: reuse the existing Run and Work session, never claim a
            // second one. A fresh fenced token is minted for this same scope.
            if (
              dispatch.state === "active" &&
              dispatch.runId !== null &&
              dispatch.workSessionId !== null
            ) {
              const [existingSession] = await tx
                .select()
                .from(workSessions)
                .where(
                  and(
                    eq(workSessions.id, dispatch.workSessionId),
                    eq(workSessions.status, WorkSessionStatus.enum.active),
                    gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
                  ),
                )
                .limit(1);
              const [existingRun] = await tx
                .select()
                .from(runs)
                .where(eq(runs.id, dispatch.runId))
                .limit(1);
              if (existingSession !== undefined && existingRun !== undefined) {
                if (dispatch.purpose === WorkSessionPurpose.enum.review) {
                  // Redelivery must not mint a fresh reviewer/supervisor pair
                  // for a private-seeded attempt or a now-invalid comparison.
                  const [retryContext] = await tx
                    .select()
                    .from(reviewAttemptContexts)
                    .where(eq(reviewAttemptContexts.dispatchId, dispatchId))
                    .limit(1);
                  if (retryContext === undefined || retryContext.preflightConfirmationId === null) {
                    return await rejectReviewAcceptance(
                      dispatch,
                      "review_confirmation_required",
                      "This review Dispatch has no confirmed comparison context.",
                    );
                  }
                  try {
                    assertReviewHarnessCapability(
                      lockedRunner.harnessCatalog,
                      dispatch.harness ?? undefined,
                      dispatch.model ?? undefined,
                      retryContext.mode,
                      retryContext.checkIds,
                      reviewVerificationGateEnabled(),
                      retryContext.catalogRevision,
                    );
                  } catch (error) {
                    if (error instanceof RunnersError) {
                      return await rejectReviewAcceptance(dispatch, error.kind, error.detail);
                    }
                    throw error;
                  }
                  const retryValidation = await validateReviewConfirmation(tx, deps, {
                    confirmationId: retryContext.preflightConfirmationId,
                    humanId: host.humanId,
                    gateEnabled: reviewGateEnabled(),
                    expected: {
                      issueId: dispatch.issueId,
                      runnerId,
                      reviewVisitId: retryContext.reviewVisitId,
                      requirementsRevisionId: retryContext.requirementsRevisionId,
                      baseCommit: retryContext.baseSha,
                      headCommit: retryContext.headSha,
                    },
                    ignoreDispatchId: dispatchId,
                    ignoreWorkSessionId: existingSession.id,
                    allowSupersededRequirements: true,
                  });
                  if (!retryValidation.valid) {
                    return await rejectReviewAcceptance(
                      dispatch,
                      retryValidation.code,
                      retryValidation.detail,
                    );
                  }
                }
                const retryScope: AttemptTokenScope = {
                  runnerHostId: joined.runner.hostId,
                  runnerId,
                  dispatchId,
                  dispatchAttemptId: dispatch.dispatchAttemptId,
                  agentId: dispatch.agentId,
                  workspaceId: joined.runner.workspaceId,
                  projectId: joined.runner.projectId,
                  issueId: dispatch.issueId,
                  runId: dispatch.runId,
                  workSessionId: dispatch.workSessionId,
                };
                // Fence the superseded secret before minting its replacement:
                // at most one dispatch token may be live for an attempt, or a
                // leaked first token would stay valid for the whole dispatch.
                await tx
                  .update(dispatchTokens)
                  .set({ revokedAt: sql`statement_timestamp()` })
                  .where(
                    and(
                      eq(dispatchTokens.dispatchId, dispatchId),
                      isNull(dispatchTokens.revokedAt),
                    ),
                  );
                if (dispatch.purpose === WorkSessionPurpose.enum.review) {
                  const reviewerToken = await insertAttemptToken(tx, retryScope, "reviewer");
                  const supervisorToken = await insertAttemptToken(tx, retryScope, "supervisor");
                  const context = await loadReviewInstructionContext(tx, dispatchId);
                  if (context === undefined) {
                    return await rejectReviewAcceptance(
                      dispatch,
                      "review_confirmation_required",
                      "This review Dispatch has no confirmed comparison context.",
                    );
                  }
                  return {
                    dispatch: toDispatch({ ...dispatch, hostId: joined.runner.hostId }),
                    run: toRun(existingRun),
                    session: toSession({
                      ...existingSession,
                      effectiveStatus: existingSession.status,
                    }),
                    dispatchToken: reviewerToken,
                    review: { reviewerToken, supervisorToken, context },
                  };
                }
                const retrySecret = newDispatchToken();
                await tx.insert(dispatchTokens).values({
                  id: randomUUID(),
                  tokenHash: tokenHash(retrySecret),
                  ...retryScope,
                  createdAt: sql`statement_timestamp()`,
                });
                return {
                  dispatch: toDispatch({ ...dispatch, hostId: joined.runner.hostId }),
                  run: toRun(existingRun),
                  session: toSession({
                    ...existingSession,
                    effectiveStatus: existingSession.status,
                  }),
                  dispatchToken: retrySecret,
                };
              }
              // An accepted dispatch whose Work session is no longer live (lease
              // lapsed in DB time) must never be resumed by a redelivered command.
              throw new RunnersError("issue_not_dispatchable");
            }
            throw new RunnersError("dispatch_not_pending");
          }
          const [agent] = await tx
            .select({ id: agents.id, name: agents.name, deletedAt: agents.deletedAt })
            .from(agents)
            .where(and(eq(agents.id, dispatch.agentId), eq(agents.humanId, host.humanId)))
            .limit(1);
          if (agent === undefined || agent.deletedAt !== null) {
            throw new RunnersError("agent_not_found");
          }

          let chosenReviewHarness: string | undefined;
          if (dispatch.purpose === WorkSessionPurpose.enum.review) {
            const [contextRow] = await tx
              .select()
              .from(reviewAttemptContexts)
              .where(eq(reviewAttemptContexts.dispatchId, dispatchId))
              .limit(1);
            if (contextRow === undefined || contextRow.preflightConfirmationId === null) {
              return await rejectReviewAcceptance(
                dispatch,
                "review_confirmation_required",
                "This review Dispatch has no confirmed comparison context.",
              );
            }
            try {
              const requestedHarness = dispatch.harness ?? undefined;
              assertReviewHarnessCapability(
                lockedRunner.harnessCatalog,
                requestedHarness,
                dispatch.model ?? undefined,
                contextRow.mode,
                contextRow.checkIds,
                reviewVerificationGateEnabled(),
                contextRow.catalogRevision,
              );
              chosenReviewHarness = requestedHarness;
            } catch (error) {
              if (error instanceof RunnersError) {
                return await rejectReviewAcceptance(dispatch, error.kind, error.detail);
              }
              throw error;
            }
            const validation = await validateReviewConfirmation(tx, deps, {
              confirmationId: contextRow.preflightConfirmationId,
              humanId: host.humanId,
              gateEnabled: reviewGateEnabled(),
              expected: {
                issueId: dispatch.issueId,
                runnerId,
                reviewVisitId: contextRow.reviewVisitId,
                requirementsRevisionId: contextRow.requirementsRevisionId,
                baseCommit: contextRow.baseSha,
                headCommit: contextRow.headSha,
              },
              ignoreDispatchId: dispatchId,
            });
            if (!validation.valid) {
              return await rejectReviewAcceptance(dispatch, validation.code, validation.detail);
            }
          }

          // The chosen Harness and model are recorded on the Run (issue #241);
          // a Dispatch that left them to the Runner keeps the previous fallback.
          const harness =
            dispatch.purpose === WorkSessionPurpose.enum.review
              ? (chosenReviewHarness ?? dispatch.harness ?? "opencode")
              : (dispatch.harness ?? joined.runner.capabilities[0] ?? "opencode");
          const runId = randomUUID();
          const [insertedRun] = await tx
            .insert(runs)
            .values({
              id: runId,
              agentId: agent.id,
              workspaceId: joined.runner.workspaceId,
              harness,
              model: dispatch.model,
              nativeSessionId: dispatch.dispatchAttemptId,
              createdAt: sql`statement_timestamp()`,
              updatedAt: sql`statement_timestamp()`,
            })
            .onConflictDoNothing()
            .returning();
          let runRow = insertedRun;
          if (runRow === undefined) {
            const [existing] = await lockRows(
              tx,
              tx
                .select()
                .from(runs)
                .where(
                  and(
                    eq(runs.agentId, agent.id),
                    eq(runs.workspaceId, joined.runner.workspaceId),
                    eq(runs.harness, harness),
                    eq(runs.nativeSessionId, dispatch.dispatchAttemptId),
                  ),
                )
                .limit(1),
              runs,
              { strength: "update" },
            );
            if (existing === undefined) throw new RunnersError("dispatch_not_found");
            runRow = existing;
          }

          const secret = newDispatchToken();
          const tokenId = randomUUID();
          // Claim first so the scope carries the real work-session id, never a
          // placeholder. The claim uses Orrery's own rules inside this transaction.
          const claimIdentity: AgentIdentity = {
            agentId: agent.id,
            name: agent.name,
            humanId: host.humanId,
            keyId: tokenId,
            workspaceId: joined.runner.workspaceId,
            validity: "never",
            projects: [
              {
                projectId: joined.runner.projectId,
                projectName: joined.projectName,
                level: hostLevel!,
              },
            ],
          };
          let session: WorkSession;
          try {
            session = await claimWorkSession(tx, claimIdentity, {
              issueId: dispatch.issueId,
              runId: runRow.id,
              purpose: dispatch.purpose,
              dispatchId,
              skipQuestionDeadline: prechecksDeadline,
            });
          } catch (error) {
            if (error instanceof SessionsError) {
              // Commit the dispatch settlement so a refused accept never leaves
              // the row stranded in `pending` (which would block auto-claim and
              // leak a concurrency slot forever). Clean up the unused Run row.
              if (insertedRun !== undefined) {
                await tx.delete(runs).where(eq(runs.id, insertedRun.id));
              }
              if (dispatch.purpose === WorkSessionPurpose.enum.review) {
                return await rejectReviewAcceptance(dispatch, "issue_not_dispatchable");
              }
              await tx
                .update(runnerDispatches)
                .set({ state: "ended", endedAt: sql`statement_timestamp()` })
                .where(eq(runnerDispatches.id, dispatchId));
              return { error: new RunnersError("issue_not_dispatchable") };
            }
            throw error;
          }
          const scope: AttemptTokenScope = {
            runnerHostId: joined.runner.hostId,
            runnerId,
            dispatchId,
            dispatchAttemptId: dispatch.dispatchAttemptId,
            agentId: agent.id,
            workspaceId: joined.runner.workspaceId,
            projectId: joined.runner.projectId,
            issueId: dispatch.issueId,
            runId: runRow.id,
            workSessionId: session.id,
          };
          let reviewerToken: string | undefined;
          let supervisorToken: string | undefined;
          let reviewInstructions: ReviewInstructionContext | undefined;
          if (dispatch.purpose === WorkSessionPurpose.enum.review) {
            reviewerToken = await insertAttemptToken(tx, scope, "reviewer");
            supervisorToken = await insertAttemptToken(tx, scope, "supervisor");
            reviewInstructions = await loadReviewInstructionContext(tx, dispatchId);
            if (reviewInstructions === undefined) {
              throw new RunnersError("review_confirmation_required");
            }
          } else {
            await tx.insert(dispatchTokens).values({
              id: tokenId,
              tokenHash: tokenHash(secret),
              ...scope,
              createdAt: sql`statement_timestamp()`,
            });
          }
          const [updated] = await tx
            .update(runnerDispatches)
            .set({
              state: "active",
              runId: runRow.id,
              workSessionId: session.id,
              acceptedAt: sql`statement_timestamp()`,
            })
            .where(eq(runnerDispatches.id, dispatchId))
            .returning(dispatchBaseFields);
          if (updated === undefined) throw new RunnersError("dispatch_not_found");
          if (
            dispatch.purpose === WorkSessionPurpose.enum.review &&
            reviewerToken !== undefined &&
            supervisorToken !== undefined &&
            reviewInstructions !== undefined
          ) {
            return {
              dispatch: toDispatch({ ...updated, hostId: joined.runner.hostId }),
              run: toRun(runRow),
              session,
              dispatchToken: reviewerToken,
              review: { reviewerToken, supervisorToken, context: reviewInstructions },
            };
          }
          return {
            dispatch: toDispatch({ ...updated, hostId: joined.runner.hostId }),
            run: toRun(runRow),
            session,
            dispatchToken: secret,
          };
        });
      let outcome: AcceptOutcome = { retryDeadline: true };
      for (let attempt = 0; attempt < 3; attempt++) {
        outcome = await attemptOnce();
        if (!("retryDeadline" in outcome)) break;
      }
      if ("retryDeadline" in outcome) throw new RunnersError("issue_not_dispatchable");
      if ("error" in outcome) throw outcome.error;
      return outcome;
    },

    /**
     * #408: private acceptance of one Review attempt for the integration
     * fixture. Not reachable over REST or MCP; it refuses unless the feature
     * was wired with the integration-only opt-in. It follows acceptDispatch's
     * lifecycle with review rules: the issue must be in Review with an open
     * visit, holding the claim never moves the issue, and the attempt gets a
     * reviewer credential plus an attempt-bound supervisor credential.
     */
    async seedReviewAttempt(input: ReviewAttemptSeedInput): Promise<ReviewAttemptSeed> {
      if (deps.integrationReviewAttempts !== true) throw new RunnersError("review_unavailable");
      if (!fullCommitSha.test(input.baseSha) || !fullCommitSha.test(input.headSha)) {
        throw new RunnersError("issue_not_dispatchable");
      }
      const mode = ReviewMode.parse(input.mode ?? "inspect");
      const requestedCheckIds = input.checkIds ?? [];
      if (mode === "inspect" && requestedCheckIds.length > 0) {
        throw new RunnersError(
          "review_check_not_allowed",
          undefined,
          "Inspection seeds run no checks; leave check ids empty.",
        );
      }
      if (mode === "inspect" && input.catalogRevision !== undefined) {
        throw new RunnersError(
          "review_check_not_allowed",
          undefined,
          "Inspection seeds bind no check catalog revision.",
        );
      }
      if (mode === "verify" && requestedCheckIds.length === 0) {
        throw new RunnersError("review_check_required");
      }
      if (new Set(requestedCheckIds).size !== requestedCheckIds.length) {
        throw new RunnersError(
          "review_check_not_allowed",
          undefined,
          "Each approved check may be selected once.",
        );
      }
      const checkIds = requestedCheckIds.map((id) => ReviewCheckId.parse(id));
      const catalogRevision =
        mode === "verify" ? Sha256Hex.parse(input.catalogRevision ?? "0".repeat(64)) : null;
      return db.transaction(async (tx) => {
        const [joined] = await tx
          .select({
            runner: runnerFields,
            hostRevokedAt: runnerHosts.revokedAt,
            humanId: runnerHosts.humanId,
            projectName: projects.name,
            projectDeletedAt: projects.deletedAt,
          })
          .from(runners)
          .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
          .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
          .innerJoin(projects, eq(runners.projectId, projects.id))
          .where(eq(runners.id, input.runnerId))
          .limit(1);
        if (joined === undefined) throw new RunnersError("runner_not_found");
        if (
          joined.runner.revokedAt !== null ||
          joined.hostRevokedAt !== null ||
          joined.projectDeletedAt !== null
        ) {
          throw new RunnersError("runner_revoked");
        }
        const hostHumanId = joined.humanId;
        if (!(await canSeeWorkspace(tx, joined.runner.workspaceId, hostHumanId))) {
          throw new RunnersError("runner_revoked");
        }
        const hostCeiling = await projectAccessCeiling(tx, joined.runner.workspaceId, hostHumanId, [
          joined.runner.projectId,
        ]);
        const hostLevel = hostCeiling.get(joined.runner.projectId);
        if (
          hostLevel === null ||
          hostLevel === undefined ||
          !hasAccess(hostLevel, "contribute", projectAccessAtLeast)
        ) {
          throw new RunnersError("runner_revoked");
        }

        // Global lock order, same chain as acceptDispatch:
        // humans/agents/workspace_memberships -> projects -> issues -> runners.
        const [activeOwner] = await lockRows(
          tx,
          tx
            .select({ id: humans.id })
            .from(humans)
            .where(and(eq(humans.id, hostHumanId), isNull(humans.deactivatedAt))),
          humans,
          { strength: "key share" },
        );
        if (activeOwner === undefined) throw new RunnersError("runner_revoked");
        const [agent] = await tx
          .select({ id: agents.id, name: agents.name, deletedAt: agents.deletedAt })
          .from(agents)
          .where(and(eq(agents.id, joined.runner.agentId), eq(agents.humanId, hostHumanId)))
          .limit(1);
        if (agent === undefined || agent.deletedAt !== null) {
          throw new RunnersError("agent_not_found");
        }
        await lockRows(
          tx,
          tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agent.id)),
          agents,
          { strength: "key share" },
        );
        const [ws] = await tx
          .select({ personalOwnerHumanId: workspaces.personalOwnerHumanId })
          .from(workspaces)
          .where(eq(workspaces.id, joined.runner.workspaceId))
          .limit(1);
        if (ws === undefined) throw new RunnersError("runner_revoked");
        if (ws.personalOwnerHumanId !== hostHumanId) {
          const [membership] = await lockRows(
            tx,
            tx
              .select({ id: workspaceMemberships.id })
              .from(workspaceMemberships)
              .where(
                and(
                  eq(workspaceMemberships.workspaceId, joined.runner.workspaceId),
                  eq(workspaceMemberships.humanId, hostHumanId),
                  isNull(workspaceMemberships.suspendedAt),
                ),
              ),
            workspaceMemberships,
            { strength: "key share" },
          );
          if (membership === undefined) throw new RunnersError("runner_revoked");
        }
        const [activeProject] = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, joined.runner.projectId),
                eq(projects.workspaceId, joined.runner.workspaceId),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (activeProject === undefined) throw new RunnersError("runner_revoked");
        const [issue] = await lockRows(
          tx,
          tx
            .select({
              status: issues.status,
              needsInput: issues.needsInput,
              assigneeHumanId: issues.assigneeHumanId,
              deletedAt: issues.deletedAt,
              projectId: issues.projectId,
            })
            .from(issues)
            .where(eq(issues.id, input.issueId))
            .limit(1),
          issues,
          { strength: "update" },
        );
        if (
          issue === undefined ||
          issue.deletedAt !== null ||
          issue.projectId !== joined.runner.projectId
        ) {
          throw new RunnersError("issue_not_found");
        }
        const [lockedRunner] = await lockRows(
          tx,
          tx
            .select({ id: runners.id })
            .from(runners)
            .where(and(eq(runners.id, input.runnerId), isNull(runners.revokedAt)))
            .limit(1),
          runners,
          { strength: "update" },
        );
        if (lockedRunner === undefined) throw new RunnersError("runner_revoked");
        // Retire leases/dispatches in canonical runner_dispatches -> runs ->
        // work_sessions lock order; a review lease lapsing leaves Review.
        await retireExpiredWorkForIssue(tx, input.issueId, {
          notifyActivity: deps.notifyActivity,
          onActivity: deps.onActivity,
        });

        const [fresh] = await tx
          .select({
            status: issues.status,
            needsInput: issues.needsInput,
            assigneeHumanId: issues.assigneeHumanId,
          })
          .from(issues)
          .where(eq(issues.id, input.issueId))
          .limit(1);
        if (fresh === undefined) throw new RunnersError("issue_not_found");
        if (
          fresh.status !== "review" ||
          fresh.needsInput ||
          (fresh.assigneeHumanId !== null && fresh.assigneeHumanId !== hostHumanId)
        ) {
          throw new RunnersError("issue_not_claimable");
        }
        const [blocking] = await tx
          .select({ id: runnerDispatches.id, state: runnerDispatches.state })
          .from(runnerDispatches)
          .where(
            and(
              eq(runnerDispatches.issueId, input.issueId),
              inArray(runnerDispatches.state, ["pending", "active", "uncertain"]),
            ),
          )
          .limit(1);
        if (blocking !== undefined) {
          throw new RunnersError(
            blocking.state === "uncertain" ? "dispatch_uncertain" : "issue_not_dispatchable",
          );
        }
        const [visit] = await tx
          .select({
            id: issueReviewVisits.id,
            discussionBoundaryAt: issueReviewVisits.discussionBoundaryAt,
          })
          .from(issueReviewVisits)
          .where(
            and(eq(issueReviewVisits.issueId, input.issueId), isNull(issueReviewVisits.exitedAt)),
          )
          .limit(1);
        if (visit === undefined) throw new RunnersError("issue_not_dispatchable");
        const [currentRevision] = await tx
          .select({ id: issueRequirementsRevisions.id })
          .from(issueRequirementsRevisions)
          .where(eq(issueRequirementsRevisions.issueId, input.issueId))
          .orderBy(desc(issueRequirementsRevisions.revision))
          .limit(1);
        if (currentRevision === undefined) {
          throw new RunnersError("issue_not_dispatchable");
        }

        const dispatchId = randomUUID();
        const dispatchAttemptId = randomUUID();
        await tx.insert(runnerDispatches).values({
          id: dispatchId,
          runnerId: input.runnerId,
          workspaceId: joined.runner.workspaceId,
          projectId: joined.runner.projectId,
          issueId: input.issueId,
          requestedByHumanId: hostHumanId,
          agentId: agent.id,
          dispatchAttemptId,
          purpose: WorkSessionPurpose.enum.review,
          state: "pending",
          createdAt: sql`statement_timestamp()`,
        });
        await tx.insert(reviewAttemptContexts).values({
          id: randomUUID(),
          dispatchId,
          issueId: input.issueId,
          reviewVisitId: visit.id,
          requirementsRevisionId: currentRevision.id,
          discussionCutoffAt: visit.discussionBoundaryAt,
          baseSha: input.baseSha,
          headSha: input.headSha,
          mode,
          checkIds,
          catalogRevision,
          createdAt: sql`statement_timestamp()`,
        });

        const harness = joined.runner.capabilities[0] ?? "opencode";
        const runId = randomUUID();
        const [runRow] = await tx
          .insert(runs)
          .values({
            id: runId,
            agentId: agent.id,
            workspaceId: joined.runner.workspaceId,
            harness,
            nativeSessionId: dispatchAttemptId,
            createdAt: sql`statement_timestamp()`,
            updatedAt: sql`statement_timestamp()`,
          })
          .returning();
        if (runRow === undefined) throw new RunnersError("dispatch_not_found");

        const claimIdentity: AgentIdentity = {
          agentId: agent.id,
          name: agent.name,
          humanId: hostHumanId,
          keyId: randomUUID(),
          workspaceId: joined.runner.workspaceId,
          validity: "never",
          projects: [
            {
              projectId: joined.runner.projectId,
              projectName: joined.projectName,
              level: hostLevel,
            },
          ],
        };
        const session = await claimWorkSession(tx, claimIdentity, {
          issueId: input.issueId,
          runId,
          purpose: WorkSessionPurpose.enum.review,
          dispatchId,
          skipQuestionDeadline: true,
        });
        const scope: AttemptTokenScope = {
          runnerHostId: joined.runner.hostId,
          runnerId: input.runnerId,
          dispatchId,
          dispatchAttemptId,
          agentId: agent.id,
          workspaceId: joined.runner.workspaceId,
          projectId: joined.runner.projectId,
          issueId: input.issueId,
          runId,
          workSessionId: session.id,
        };
        const reviewerToken = await insertAttemptToken(tx, scope, "reviewer");
        const supervisorToken = await insertAttemptToken(tx, scope, "supervisor");
        const [updated] = await tx
          .update(runnerDispatches)
          .set({
            state: "active",
            runId,
            workSessionId: session.id,
            acceptedAt: sql`statement_timestamp()`,
          })
          .where(eq(runnerDispatches.id, dispatchId))
          .returning(dispatchBaseFields);
        if (updated === undefined) throw new RunnersError("dispatch_not_found");
        return {
          dispatch: toDispatch({ ...updated, hostId: joined.runner.hostId }),
          session,
          reviewerToken,
          supervisorToken,
          context: {
            reviewVisitId: visit.id,
            requirementsRevisionId: currentRevision.id,
            discussionCutoffAt: visit.discussionBoundaryAt.toISOString(),
            baseSha: input.baseSha,
            headSha: input.headSha,
            mode,
            checkIds,
            catalogRevision,
          },
        };
      });
    },

    /**
     * #410: the trusted Runner component reports observed checks over the host
     * credential, distinct from the reviewer's report submission. Only a live
     * verification attempt accepts outcomes; inspect stays Tests not run.
     */
    async reportReviewChecks(
      credential: string | undefined,
      runnerId: string,
      dispatchId: string,
      input: unknown,
    ): Promise<ReviewRunnerCheckReport> {
      const parsed = ReviewRunnerCheckReportRequest.parse(input);
      return db.transaction(async (tx) => {
        const { runner: authorizedRunner } = await authenticateHostRunnerForDeps(
          deps,
          tx,
          credential,
          runnerId,
          false,
        );
        const [dispatch] = await tx
          .select({
            id: runnerDispatches.id,
            runnerId: runnerDispatches.runnerId,
            issueId: runnerDispatches.issueId,
            workSessionId: runnerDispatches.workSessionId,
            purpose: runnerDispatches.purpose,
          })
          .from(runnerDispatches)
          .where(and(eq(runnerDispatches.id, dispatchId), eq(runnerDispatches.runnerId, runnerId)))
          .limit(1);
        if (dispatch === undefined) throw new RunnersError("dispatch_not_found");
        if (dispatch.purpose !== WorkSessionPurpose.enum.review) {
          throw new RunnersError("review_evidence_not_allowed");
        }
        if (dispatch.workSessionId === null) throw new RunnersError("dispatch_not_pending");
        // Serialize trusted evidence with report publication: both lock the
        // issue first (then work session), so checks cannot race publication
        // after the report snapshot was read. Canonical order: issue -> work session.
        const [lockedIssue] = await lockRows(
          tx,
          tx
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.id, dispatch.issueId), isNull(issues.deletedAt)))
            .limit(1),
          issues,
          { strength: "update" },
        );
        if (lockedIssue === undefined) throw new RunnersError("dispatch_not_found");
        const [context] = await tx
          .select({
            mode: reviewAttemptContexts.mode,
            checkIds: reviewAttemptContexts.checkIds,
            catalogRevision: reviewAttemptContexts.catalogRevision,
          })
          .from(reviewAttemptContexts)
          .where(eq(reviewAttemptContexts.dispatchId, dispatchId))
          .limit(1);
        if (context === undefined || context.mode !== "verify") {
          throw new RunnersError("review_evidence_not_allowed");
        }
        if (
          parsed.run?.catalogRevision !== undefined &&
          parsed.run.catalogRevision !== context.catalogRevision
        ) {
          throw new RunnersError(
            "review_evidence_not_allowed",
            undefined,
            "The reported check run catalog revision does not match the confirmed attempt selection.",
          );
        }
        const [session] = await lockRows(
          tx,
          tx
            .select({
              id: workSessions.id,
              live: sql<boolean>`${workSessions.status} = 'active' and ${workSessions.leaseExpiresAt} > statement_timestamp()`,
            })
            .from(workSessions)
            .where(eq(workSessions.id, dispatch.workSessionId))
            .limit(1),
          workSessions,
          { strength: "update" },
        );
        if (session === undefined || !session.live) throw new RunnersError("dispatch_not_pending");
        const [existing] = await tx
          .select()
          .from(reviewCheckReports)
          .where(eq(reviewCheckReports.dispatchId, dispatchId))
          .limit(1);
        if (existing !== undefined) {
          if (
            sameObservedChecks(existing.checks, parsed.checks) &&
            sameObservedCheckRun(existing.run, parsed.run ?? null)
          ) {
            return toReviewCheckReport(existing);
          }
          throw new RunnersError("review_evidence_conflict");
        }
        const reportedIds = parsed.checks.map((check) => check.id);
        if (
          reportedIds.length !== context.checkIds.length ||
          new Set(reportedIds).size !== reportedIds.length ||
          context.checkIds.some((id) => !reportedIds.includes(id))
        ) {
          throw new RunnersError(
            "review_evidence_not_allowed",
            undefined,
            "Reported checks must match the exact approved checks selected for this attempt.",
          );
        }
        const [inserted] = await tx
          .insert(reviewCheckReports)
          .values({
            id: randomUUID(),
            dispatchId,
            issueId: dispatch.issueId,
            workSessionId: session.id,
            runnerId: authorizedRunner.id,
            checks: parsed.checks,
            run: parsed.run ?? null,
            reportedAt: sql`statement_timestamp()`,
          })
          .onConflictDoNothing()
          .returning();
        if (inserted === undefined) {
          const [raced] = await tx
            .select()
            .from(reviewCheckReports)
            .where(eq(reviewCheckReports.dispatchId, dispatchId))
            .limit(1);
          if (
            raced !== undefined &&
            sameObservedChecks(raced.checks, parsed.checks) &&
            sameObservedCheckRun(raced.run, parsed.run ?? null)
          ) {
            return toReviewCheckReport(raced);
          }
          throw new RunnersError("review_evidence_conflict");
        }
        return toReviewCheckReport(inserted);
      });
    },

    /**
     * #410: authenticated Runner status for reconciling a lost report-publish
     * reply after publication invalidates the reviewer credential. Host
     * credential only; it returns the same live-visibility masking as reads.
     */
    async readReviewStatus(
      credential: string | undefined,
      runnerId: string,
      dispatchId: string,
    ): Promise<ReviewReportStatus> {
      return db.transaction(
        async (tx) => {
          const { runner: authorizedRunner } = await authenticateHostRunnerForDeps(
            deps,
            tx,
            credential,
            runnerId,
            false,
          );
          const [dispatch] = await tx
            .select({
              id: runnerDispatches.id,
              runnerId: runnerDispatches.runnerId,
              purpose: runnerDispatches.purpose,
              issueDeletedAt: issues.deletedAt,
              projectDeletedAt: projects.deletedAt,
            })
            .from(runnerDispatches)
            .innerJoin(issues, eq(issues.id, runnerDispatches.issueId))
            .innerJoin(projects, eq(projects.id, runnerDispatches.projectId))
            .where(eq(runnerDispatches.id, dispatchId))
            .limit(1);
          if (
            dispatch === undefined ||
            dispatch.runnerId !== authorizedRunner.id ||
            dispatch.purpose !== WorkSessionPurpose.enum.review ||
            dispatch.issueDeletedAt !== null ||
            dispatch.projectDeletedAt !== null
          ) {
            throw new RunnersError("dispatch_not_found");
          }
          const status = await loadReviewReportStatus(tx, dispatchId);
          if (status === undefined) throw new RunnersError("dispatch_not_found");
          return status;
        },
        { accessMode: "read only" },
      );
    },

    async revokeRunnerHost(account: SessionAccount | null, hostId: string) {
      const human = requireAccount(account);
      const [host] = await db
        .select()
        .from(runnerHosts)
        .where(
          and(
            eq(runnerHosts.id, hostId),
            eq(runnerHosts.humanId, human.humanId),
            isNull(runnerHosts.revokedAt),
          ),
        );
      if (host === undefined) throw new RunnersError("host_not_found");
      return db.transaction(async (tx) => {
        const activeRunners = await tx
          .select({ id: runners.id })
          .from(runners)
          .where(and(eq(runners.hostId, hostId), isNull(runners.revokedAt)));
        const runnerIds = sortedLockIds(activeRunners.map((row) => row.id));
        const sets = await collectRunnerRevocationRows(tx, { runnerIds });
        const seqs = await lockRunnerRevocationRows(tx, { ...sets, runnerHostIds: [hostId] });
        if (runnerIds.length > 0) {
          await revokeLockedRunners(
            tx,
            runnerIds,
            "host_revoked",
            {
              notifyActivity: deps.notifyActivity,
              onActivity: deps.onActivity,
            },
            seqs,
          );
          await tx
            .update(runners)
            .set({ revokedAt: sql`statement_timestamp()` })
            .where(inArray(runners.id, runnerIds));
        }
        await tx
          .update(runnerHosts)
          .set({ revokedAt: sql`statement_timestamp()` })
          .where(eq(runnerHosts.id, hostId));
        return { hostId, revokedRunners: runnerIds.length };
      });
    },

    /**
     * Integration-only pending review acceptance (#409): creates the queued
     * Dispatch, its pinned context and its outbox command without starting a
     * session, so interruption tests can prove queued work is cancelled before
     * any runner accepts it. Not reachable over REST or MCP.
     */
    async seedPendingReviewAttempt(
      input: ReviewAttemptSeedInput,
    ): Promise<PendingReviewAttemptSeed> {
      if (deps.integrationReviewAttempts !== true) throw new RunnersError("review_unavailable");
      if (!fullCommitSha.test(input.baseSha) || !fullCommitSha.test(input.headSha)) {
        throw new RunnersError("issue_not_dispatchable");
      }
      return db.transaction(async (tx) => {
        const [joined] = await tx
          .select({
            runner: runnerFields,
            hostRevokedAt: runnerHosts.revokedAt,
            humanId: runnerHosts.humanId,
            projectName: projects.name,
            projectDeletedAt: projects.deletedAt,
          })
          .from(runners)
          .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
          .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
          .innerJoin(projects, eq(runners.projectId, projects.id))
          .where(eq(runners.id, input.runnerId))
          .limit(1);
        if (joined === undefined) throw new RunnersError("runner_not_found");
        if (
          joined.runner.revokedAt !== null ||
          joined.hostRevokedAt !== null ||
          joined.projectDeletedAt !== null
        ) {
          throw new RunnersError("runner_revoked");
        }
        const hostHumanId = joined.humanId;
        if (!(await canSeeWorkspace(tx, joined.runner.workspaceId, hostHumanId))) {
          throw new RunnersError("runner_revoked");
        }
        const hostCeiling = await projectAccessCeiling(tx, joined.runner.workspaceId, hostHumanId, [
          joined.runner.projectId,
        ]);
        const hostLevel = hostCeiling.get(joined.runner.projectId);
        if (!hasAccess(hostLevel, "contribute", projectAccessAtLeast)) {
          throw new RunnersError("runner_revoked");
        }
        const [activeOwner] = await lockRows(
          tx,
          tx
            .select({ id: humans.id })
            .from(humans)
            .where(and(eq(humans.id, hostHumanId), isNull(humans.deactivatedAt))),
          humans,
          { strength: "key share" },
        );
        if (activeOwner === undefined) throw new RunnersError("runner_revoked");
        const [agent] = await tx
          .select({ id: agents.id, name: agents.name, deletedAt: agents.deletedAt })
          .from(agents)
          .where(and(eq(agents.id, joined.runner.agentId), eq(agents.humanId, hostHumanId)))
          .limit(1);
        if (agent === undefined || agent.deletedAt !== null) {
          throw new RunnersError("agent_not_found");
        }
        await lockRows(
          tx,
          tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agent.id)),
          agents,
          { strength: "key share" },
        );
        const [ws] = await tx
          .select({ personalOwnerHumanId: workspaces.personalOwnerHumanId })
          .from(workspaces)
          .where(eq(workspaces.id, joined.runner.workspaceId))
          .limit(1);
        if (ws === undefined) throw new RunnersError("runner_revoked");
        if (ws.personalOwnerHumanId !== hostHumanId) {
          const [membership] = await lockRows(
            tx,
            tx
              .select({ id: workspaceMemberships.id })
              .from(workspaceMemberships)
              .where(
                and(
                  eq(workspaceMemberships.workspaceId, joined.runner.workspaceId),
                  eq(workspaceMemberships.humanId, hostHumanId),
                  isNull(workspaceMemberships.suspendedAt),
                ),
              ),
            workspaceMemberships,
            { strength: "key share" },
          );
          if (membership === undefined) throw new RunnersError("runner_revoked");
        }
        const [activeProject] = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, joined.runner.projectId),
                eq(projects.workspaceId, joined.runner.workspaceId),
                isNull(projects.deletedAt),
              ),
            )
            .limit(1),
          projects,
          { strength: "no key update" },
        );
        if (activeProject === undefined) throw new RunnersError("runner_revoked");
        const [issue] = await lockRows(
          tx,
          tx
            .select({
              status: issues.status,
              needsInput: issues.needsInput,
              assigneeHumanId: issues.assigneeHumanId,
              deletedAt: issues.deletedAt,
              projectId: issues.projectId,
            })
            .from(issues)
            .where(eq(issues.id, input.issueId))
            .limit(1),
          issues,
          { strength: "update" },
        );
        if (
          issue === undefined ||
          issue.deletedAt !== null ||
          issue.projectId !== joined.runner.projectId
        ) {
          throw new RunnersError("issue_not_found");
        }
        const [lockedRunner] = await lockRows(
          tx,
          tx
            .select({ id: runners.id })
            .from(runners)
            .where(and(eq(runners.id, input.runnerId), isNull(runners.revokedAt)))
            .limit(1),
          runners,
          { strength: "update" },
        );
        if (lockedRunner === undefined) throw new RunnersError("runner_revoked");
        await tx
          .update(workSessions)
          .set({
            status: WorkSessionStatus.enum.expired,
            endedAt: sql`statement_timestamp()`,
            updatedAt: sql`statement_timestamp()`,
          })
          .where(
            and(
              eq(workSessions.issueId, input.issueId),
              eq(workSessions.status, WorkSessionStatus.enum.active),
              lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
            ),
          );
        await endDispatchesWithoutLiveSession(tx, eq(runnerDispatches.issueId, input.issueId), {
          notifyActivity: deps.notifyActivity,
          onActivity: deps.onActivity,
        });
        const [fresh] = await tx
          .select({
            status: issues.status,
            needsInput: issues.needsInput,
            assigneeHumanId: issues.assigneeHumanId,
          })
          .from(issues)
          .where(eq(issues.id, input.issueId))
          .limit(1);
        if (fresh === undefined) throw new RunnersError("issue_not_found");
        if (
          fresh.status !== "review" ||
          fresh.needsInput ||
          (fresh.assigneeHumanId !== null && fresh.assigneeHumanId !== hostHumanId)
        ) {
          throw new RunnersError("issue_not_claimable");
        }
        const [blocking] = await tx
          .select({ id: runnerDispatches.id, state: runnerDispatches.state })
          .from(runnerDispatches)
          .where(
            and(
              eq(runnerDispatches.issueId, input.issueId),
              inArray(runnerDispatches.state, ["pending", "active", "uncertain"]),
            ),
          )
          .limit(1);
        if (blocking !== undefined) {
          throw new RunnersError(
            blocking.state === "uncertain" ? "dispatch_uncertain" : "issue_not_dispatchable",
          );
        }
        const [visit] = await tx
          .select({
            id: issueReviewVisits.id,
            discussionBoundaryAt: issueReviewVisits.discussionBoundaryAt,
          })
          .from(issueReviewVisits)
          .where(
            and(eq(issueReviewVisits.issueId, input.issueId), isNull(issueReviewVisits.exitedAt)),
          )
          .limit(1);
        if (visit === undefined) throw new RunnersError("issue_not_dispatchable");
        const [currentRevision] = await tx
          .select({ id: issueRequirementsRevisions.id })
          .from(issueRequirementsRevisions)
          .where(eq(issueRequirementsRevisions.issueId, input.issueId))
          .orderBy(desc(issueRequirementsRevisions.revision))
          .limit(1);
        if (currentRevision === undefined) throw new RunnersError("issue_not_dispatchable");

        const dispatchId = randomUUID();
        const dispatchAttemptId = randomUUID();
        const [created] = await tx
          .insert(runnerDispatches)
          .values({
            id: dispatchId,
            runnerId: input.runnerId,
            workspaceId: joined.runner.workspaceId,
            projectId: joined.runner.projectId,
            issueId: input.issueId,
            requestedByHumanId: hostHumanId,
            agentId: agent.id,
            dispatchAttemptId,
            purpose: WorkSessionPurpose.enum.review,
            state: "pending",
            createdAt: sql`statement_timestamp()`,
          })
          .returning(dispatchBaseFields);
        if (created === undefined) throw new RunnersError("dispatch_not_found");
        await tx.insert(reviewAttemptContexts).values({
          id: randomUUID(),
          dispatchId,
          issueId: input.issueId,
          reviewVisitId: visit.id,
          requirementsRevisionId: currentRevision.id,
          discussionCutoffAt: visit.discussionBoundaryAt,
          baseSha: input.baseSha,
          headSha: input.headSha,
          createdAt: sql`statement_timestamp()`,
        });
        await enqueueRunnerCommand(tx, {
          runnerId: input.runnerId,
          kind: "dispatch",
          payload: {
            dispatchId,
            dispatchAttemptId,
            issueId: input.issueId,
            projectId: joined.runner.projectId,
            workspaceId: joined.runner.workspaceId,
            agentId: agent.id,
            purpose: WorkSessionPurpose.enum.review,
            review: {
              baseSha: input.baseSha,
              headSha: input.headSha,
              mode: "inspect",
              checkIds: [],
              catalogRevision: null,
            },
          },
          dispatch: { id: dispatchId, dispatchAttemptId },
        });
        return {
          dispatch: toDispatch({ ...created, hostId: joined.runner.hostId }),
          context: {
            reviewVisitId: visit.id,
            requirementsRevisionId: currentRevision.id,
            discussionCutoffAt: visit.discussionBoundaryAt.toISOString(),
            baseSha: input.baseSha,
            headSha: input.headSha,
          },
        };
      });
    },

    /**
     * Query-before-wait delivery from the durable outbox. Advancing `afterSeq`
     * acknowledges everything below it; a revoked runner may drain ONLY cancel
     * commands, then every later poll is a 401 stop-all-slots signal.
     */
    async pollCommands(
      credential: string | undefined,
      runnerId: string,
      afterSeq: number,
      waitMs: number,
      signal?: AbortSignal,
    ): Promise<RunnerCommandsResponse> {
      const read = () =>
        db.transaction(async (tx) => {
          const { revoked } = await readRunnerAccessForCommands(tx, credential, runnerId);
          await acknowledgeCommands(tx, runnerId, afterSeq);
          const rows = await tx
            .select()
            .from(runnerCommands)
            .where(
              and(
                eq(runnerCommands.runnerId, runnerId),
                gt(runnerCommands.seq, afterSeq),
                isNull(runnerCommands.ackedAt),
                gt(runnerCommands.expiresAt, sql`statement_timestamp()`),
                commandVisibleCondition(),
              ),
            )
            .orderBy(asc(runnerCommands.seq))
            .limit(200);

          // A revoked host/runner never receives dispatch or input_resolved.
          const visible = revoked ? rows.filter((row) => row.kind === "cancel") : rows;
          if (revoked && visible.length === 0) {
            throw new RunnersError("runner_revoked");
          }
          return visible.map((row) => {
            const base = {
              commandId: row.id,
              runnerId: row.runnerId,
              seq: row.seq,
              dispatchId: row.dispatchId,
              dispatchAttemptId: row.dispatchAttemptId,
              createdAt: row.createdAt.toISOString(),
              expiresAt: row.expiresAt.toISOString(),
            };
            // The kind/payload correlation is enforced by a Postgres CHECK and
            // re-validated here at the contract boundary.
            return RunnerCommand.parse(
              Object.assign(base, { kind: row.kind, payload: row.payload }),
            );
          });
        });

      const controller = new AbortController();
      const abortSignal =
        signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
      try {
        let commands = await read();
        const deadline = Date.now() + waitMs;
        while (commands.length === 0 && !abortSignal.aborted && Date.now() < deadline) {
          // pg_notify is a latency doorbell; the one-second cap is the fallback
          // poll that recovers from dropped notifications or a listener restart.
          const slice = Math.min(1000, deadline - Date.now());
          if (notifier === undefined) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                abortSignal.removeEventListener("abort", onAbort);
                resolve();
              }, slice);
              const onAbort = () => {
                clearTimeout(timer);
                resolve();
              };
              if (abortSignal.aborted) {
                onAbort();
                return;
              }
              abortSignal.addEventListener("abort", onAbort, { once: true });
            });
          } else {
            await notifier.wait(runnerId, slice, abortSignal);
          }
          if (abortSignal.aborted) break;
          commands = await read();
        }
        return { commands };
      } finally {
        // Always drop this poller's waiter; the LISTEN connection is shared.
        controller.abort();
      }
    },

    async ackCommands(
      credential: string | undefined,
      runnerId: string,
      upToSeq: number,
    ): Promise<AckCommandsResponse> {
      return db.transaction(async (tx) => {
        const { revoked } = await readRunnerAccessForCommands(tx, credential, runnerId);
        // A revoked runner may only acknowledge while final cancels remain.
        if (revoked && !(await hasUnackedCancel(tx, runnerId))) {
          throw new RunnersError("runner_revoked");
        }
        await acknowledgeCommands(tx, runnerId, upToSeq);
        return { ackedSeq: upToSeq };
      });
    },

    async close(): Promise<void> {
      deps.onClose?.();
      await notifier?.close();
    },

    // Structured stream ingestion & reconciliation (#199). These sit after
    // close() so the existing command-outbox service surface stays untouched.
    async ingestStream(
      credential: string | undefined,
      runnerId: string,
      dispatchId: string,
      input: StreamBatchRequest,
    ): Promise<StreamBatchResponse> {
      return stream.ingest(credential, runnerId, dispatchId, input);
    },

    async readStream(
      credential: string | undefined,
      account: SessionAccount | null,
      runnerId: string,
      dispatchId: string,
      afterSeq: number,
    ): Promise<StreamResponse> {
      return stream.read(credential, account, runnerId, dispatchId, afterSeq);
    },

    async reconnectRunner(
      credential: string | undefined,
      runnerId: string,
      input: ReconnectRequest,
    ): Promise<ReconnectResponse> {
      return stream.reconnect(credential, runnerId, input);
    },

    async markDisconnectedDispatches(windowSeconds?: number): Promise<number> {
      return stream.markDisconnected(windowSeconds);
    },

    async resolveUncertainDispatch(
      account: SessionAccount | null,
      dispatchId: string,
      outcome: ResolveUncertainRequest["outcome"],
    ): Promise<Dispatch> {
      return stream.resolveUncertain(account, dispatchId, outcome);
    },

    async rollUpStreams(limit?: number): Promise<number> {
      return stream.rollUp(limit);
    },

    /** Immediate, single-session rollup wired into work-session end/expiry. */
    async rollUpSession(sessionId: string): Promise<boolean> {
      return stream.rollUpSession(sessionId);
    },
  };
}

export type RunnersService = ReturnType<typeof createRunnersService>;

/**
 * Lock the complete deactivation revocation row union once in canonical table
 * order: issues -> runners -> runner_hosts -> runner_dispatches ->
 * runner_commands -> dispatch_tokens -> work_sessions.
 */
export async function lockHumanRevocationRows(tx: DbTransaction, humanId: string): Promise<void> {
  const activeHosts = await tx
    .select({ id: runnerHosts.id })
    .from(runnerHosts)
    .where(and(eq(runnerHosts.humanId, humanId), isNull(runnerHosts.revokedAt)));
  const hostIds = sortedLockIds(activeHosts.map((row) => row.id));
  const activeRunners =
    hostIds.length === 0
      ? []
      : await tx
          .select({ id: runners.id })
          .from(runners)
          .where(and(inArray(runners.hostId, hostIds), isNull(runners.revokedAt)));
  const runnerIds = sortedLockIds(activeRunners.map((row) => row.id));

  const ownedAgents = tx.select({ id: agents.id }).from(agents).where(eq(agents.humanId, humanId));
  const claims = await tx
    .select({ id: workSessions.id, issueId: workSessions.issueId, purpose: workSessions.purpose })
    .from(workSessions)
    .where(
      and(
        eq(workSessions.status, WorkSessionStatus.enum.active),
        inArray(workSessions.agentId, ownedAgents),
      ),
    );
  const reviewClaimIds = claims
    .filter((claim) => claim.purpose === WorkSessionPurpose.enum.review)
    .map((claim) => claim.id);
  const reviewDispatches =
    reviewClaimIds.length === 0
      ? []
      : await tx
          .select({
            id: runnerDispatches.id,
            issueId: runnerDispatches.issueId,
            runnerId: runnerDispatches.runnerId,
          })
          .from(runnerDispatches)
          .where(
            and(
              inArray(runnerDispatches.workSessionId, reviewClaimIds),
              eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
            ),
          );
  const reviewDispatchIds = sortedLockIds(reviewDispatches.map((row) => row.id));
  const reviewCommands =
    reviewDispatchIds.length === 0
      ? []
      : await tx
          .select({ id: runnerCommands.id })
          .from(runnerCommands)
          .where(inArray(runnerCommands.dispatchId, reviewDispatchIds));
  const reviewTokens =
    reviewDispatchIds.length === 0
      ? []
      : await tx
          .select({ id: dispatchTokens.id })
          .from(dispatchTokens)
          .where(inArray(dispatchTokens.dispatchId, reviewDispatchIds));

  const combinedRunnerIds = sortedLockIds([
    ...runnerIds,
    ...reviewDispatches.map((row) => row.runnerId),
  ]);
  const runnerSets = await collectRunnerRevocationRows(tx, { runnerIds: combinedRunnerIds });
  await lockRunnerRevocationRows(tx, {
    issueIds: sortedLockIds([
      ...runnerSets.issueIds,
      ...claims.map((claim) => claim.issueId),
      ...reviewDispatches.map((row) => row.issueId),
    ]),
    runnerIds: sortedLockIds([...runnerSets.runnerIds, ...combinedRunnerIds]),
    runnerHostIds: hostIds,
    dispatchIds: sortedLockIds([...runnerSets.dispatchIds, ...reviewDispatchIds]),
    commandIds: sortedLockIds([...runnerSets.commandIds, ...reviewCommands.map((row) => row.id)]),
    tokenIds: sortedLockIds([...runnerSets.tokenIds, ...reviewTokens.map((row) => row.id)]),
    workSessionIds: sortedLockIds([
      ...runnerSets.workSessionIds,
      ...claims.map((claim) => claim.id),
    ]),
  });
}

/**
 * Deactivation cascade: revoke every installation-wide Runner host of a human
 * and all of its runners inside the caller's transaction.
 */
export async function revokeRunnerHostsForHuman(
  tx: DbTransaction,
  humanId: string,
  options: RevokeRunnerOptions = {},
): Promise<number> {
  const active = await tx
    .select({ id: runnerHosts.id })
    .from(runnerHosts)
    .where(and(eq(runnerHosts.humanId, humanId), isNull(runnerHosts.revokedAt)));
  if (active.length === 0) return 0;
  const hostIds = sortedLockIds(active.map((row) => row.id));
  const revokedAt = sql`statement_timestamp()`;
  const runnerRows = await tx
    .select({ id: runners.id })
    .from(runners)
    .where(and(inArray(runners.hostId, hostIds), isNull(runners.revokedAt)));
  const runnerIds = sortedLockIds(runnerRows.map((row) => row.id));
  let seqs: SeqAllocator;
  if (options.locksHeld === true) {
    // The deactivation cascade already locked these runner and host rows in order.
    seqs = await readCommandSeqs(tx, runnerIds);
  } else {
    const sets = await collectRunnerRevocationRows(tx, { runnerIds });
    seqs = await lockRunnerRevocationRows(tx, { ...sets, runnerHostIds: hostIds });
  }
  if (runnerIds.length > 0) {
    await revokeLockedRunners(tx, runnerIds, "human_deactivated", options, seqs);
    await tx.update(runners).set({ revokedAt }).where(inArray(runners.id, runnerIds));
  }
  await tx.update(runnerHosts).set({ revokedAt }).where(inArray(runnerHosts.id, hostIds));
  return hostIds.length;
}

/**
 * Workspace member removal cascade: revoke only the removed member's runners
 * bound to this workspace, never their installation-wide Runner host.
 */
export async function revokeWorkspaceRunnersForMember(
  tx: DbTransaction,
  workspaceId: string,
  humanId: string,
  options: RevokeRunnerOptions = {},
): Promise<number> {
  const active = await tx
    .select({ id: runners.id })
    .from(runners)
    .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
    .where(
      and(
        eq(runners.workspaceId, workspaceId),
        eq(runnerHosts.humanId, humanId),
        isNull(runners.revokedAt),
        isNull(runnerHosts.revokedAt),
      ),
    );
  if (active.length === 0) return 0;
  const activeIds = sortedLockIds(active.map((row) => row.id));
  let seqs: SeqAllocator;
  if (options.locksHeld === true) {
    // The member-removal cascade already locked these runner rows in order.
    seqs = await readCommandSeqs(tx, activeIds);
  } else {
    const sets = await collectRunnerRevocationRows(tx, { runnerIds: activeIds });
    seqs = await lockRunnerRevocationRows(tx, sets);
  }
  await revokeLockedRunners(tx, activeIds, "member_removed", options, seqs);
  await tx
    .update(runners)
    .set({ revokedAt: sql`statement_timestamp()` })
    .where(inArray(runners.id, activeIds));
  return active.length;
}

/**
 * Project transfer cascade: revoke every source-workspace Runner bound to the
 * transferred project and settle any remaining non-uncertain open dispatches so
 * stale pending/active attempts never block dispatch in the destination
 * workspace. Uncertain review attempts require explicit human resolution and
 * are never settled or bulk-ended here.
 */
export async function revokeProjectRunners(
  tx: DbTransaction,
  workspaceId: string,
  projectId: string,
  options: RevokeRunnerOptions = {},
): Promise<number> {
  const active = await tx
    .select({ id: runners.id })
    .from(runners)
    .where(
      and(
        eq(runners.workspaceId, workspaceId),
        eq(runners.projectId, projectId),
        isNull(runners.revokedAt),
      ),
    );
  const activeIds = sortedLockIds(active.map((row) => row.id));
  // Lock the sorted union of every project-scoped and runner-scoped row this
  // cascade can read or mutate before any settlement/token/dispatch update.
  const sets = await collectRunnerRevocationRows(tx, {
    runnerIds: activeIds,
    workspaceId,
    projectId,
  });
  const seqs = await lockRunnerRevocationRows(tx, sets);
  // Settle non-uncertain open review attempts through the shared helper before
  // the transfer cascade ends Dispatches: history is recorded, never silently
  // dropped. Uncertain review attempts remain open for explicit human resolution.
  const openReview = await tx
    .select({
      dispatchId: runnerDispatches.id,
      issueId: runnerDispatches.issueId,
      runnerId: runnerDispatches.runnerId,
      dispatchAttemptId: runnerDispatches.dispatchAttemptId,
      workSessionId: runnerDispatches.workSessionId,
      agentId: runnerDispatches.agentId,
      state: runnerDispatches.state,
      sessionStatus: workSessions.status,
      sessionLive: sql<
        boolean | null
      >`${workSessions.id} is not null and ${workSessions.status} = 'active' and ${workSessions.leaseExpiresAt} > statement_timestamp()`,
    })
    .from(runnerDispatches)
    .leftJoin(workSessions, eq(workSessions.id, runnerDispatches.workSessionId))
    .where(
      and(
        eq(runnerDispatches.workspaceId, workspaceId),
        eq(runnerDispatches.projectId, projectId),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
        inArray(runnerDispatches.state, [...openDispatchStates]),
        isNull(runnerDispatches.endedAt),
      ),
    )
    .orderBy(asc(runnerDispatches.id));
  for (const row of openReview) {
    if (row.state === "uncertain") continue;
    const terminationReason = reviewTerminationReasonForSession(
      row.sessionStatus === null
        ? null
        : { status: row.sessionStatus, live: row.sessionLive === true },
    );
    await settleReviewAttempt(tx, {
      dispatchId: row.dispatchId,
      issueId: row.issueId,
      workSessionId: row.workSessionId,
      agentId: row.agentId,
      reason: terminationReason,
      priorState: row.state,
      cancel: {
        runnerId: row.runnerId,
        dispatchAttemptId: row.dispatchAttemptId,
        reason: "project_transferred",
        enqueueCancel: enqueueCancelForDispatch,
        seqs,
        dispatchLocked: true,
      },
      notify: options.notifyActivity,
      onActivity: options.onActivity,
    });
  }
  if (activeIds.length > 0) {
    await revokeLockedRunners(tx, activeIds, "project_transferred", options, seqs);
    await tx
      .update(runners)
      .set({ revokedAt: sql`statement_timestamp()` })
      .where(inArray(runners.id, activeIds));
  }
  await tx
    .update(dispatchTokens)
    .set({ revokedAt: sql`statement_timestamp()` })
    .where(
      and(
        eq(dispatchTokens.workspaceId, workspaceId),
        eq(dispatchTokens.projectId, projectId),
        isNull(dispatchTokens.revokedAt),
      ),
    );
  await tx
    .update(runnerDispatches)
    .set({
      state: "ended",
      endedAt: sql`statement_timestamp()`,
      needsHumanResolution: false,
    })
    .where(
      and(
        eq(runnerDispatches.workspaceId, workspaceId),
        eq(runnerDispatches.projectId, projectId),
        inArray(runnerDispatches.state, [...openDispatchStates]),
        or(
          ne(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
          ne(runnerDispatches.state, "uncertain"),
        ),
      ),
    );
  await endReviewSessionsForProject(tx, projectId);
  return active.length;
}
