import type {
  HarnessCatalog,
  ProjectAccessLevel,
  ReviewEligibilityReason,
  ReviewEligibilityReasonDetail,
  ReviewPreflightFailureReason,
  ReviewPreflightFailureSide,
  RunnerPresence,
} from "@orrery/contract";
import { reviewTargetResolutionEligibility } from "@orrery/contract";
import { and, desc, eq, gt, inArray, isNull, ne, not, sql } from "drizzle-orm";
import {
  agents,
  humans,
  issueRequirementsRevisions,
  issueReviewVisits,
  issues,
  projects,
  reviewPreflightConfirmations,
  reviewPreflights,
  runnerDispatches,
  runnerHosts,
  runners,
  workSessions,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import type { DbTransaction } from "../../platform/db.ts";
import { dispatchDueCondition } from "../work-sessions/index.ts";
import { runnerPresenceSql } from "./presence.ts";

/**
 * #407 owns human and issue review eligibility. #411 calls the same assessment
 * at dispatch creation and acceptance so a preflight-ready pair cannot drift
 * from the rules that authorize starting a review attempt.
 */
export interface ReviewEligibilityDeps {
  projectAccessCeiling(
    tx: DbTransaction,
    workspaceId: string,
    humanId: string,
    projectIds: readonly string[],
  ): Promise<Map<string, ProjectAccessLevel | null>>;
  projectAccessAtLeast(actual: ProjectAccessLevel, required: ProjectAccessLevel): boolean;
}

export interface ReviewVisitSnapshot {
  id: string;
  sequence: number;
  requirementsRevisionId: string;
  discussionBoundaryAt: Date;
}

export type ReviewIssueSnapshot = {
  id: string;
  projectId: string;
  workspaceId: string;
} & Pick<typeof issues.$inferSelect, "status" | "needsInput" | "assigneeHumanId"> & {
    accessLevel: ProjectAccessLevel | null;
    currentRequirementsRevisionId: string | null;
    visit: ReviewVisitSnapshot | null;
  };

export interface ReviewEligibilityAssessment {
  eligible: boolean;
  reasons: ReviewEligibilityReasonDetail[];
  accessLevel: ProjectAccessLevel | null;
  visit: ReviewVisitSnapshot | null;
  currentRequirementsRevisionId: string | null;
}

export interface ReviewRunnerSnapshot {
  id: string;
  displayName: string;
  workspaceId: string;
  projectId: string;
  agentId: string;
  presence: RunnerPresence;
  maxConcurrency: number;
  activeSlotCount: number;
  activeDispatchCount: number;
  queuedDispatchCount: number;
  revokedAt: Date | null;
  harnessCatalog: HarnessCatalog;
  hostHumanId: string;
  hostRevokedAt: Date | null;
  deactivatedAt: Date | null;
  agentName: string | null;
  agentDeletedAt: Date | null;
}

const reasonMessages: Record<ReviewEligibilityReason, string> = {
  review_unavailable:
    "Review delegation is not enabled on this installation yet. Comparing review targets stays unavailable until the rollout gate opens.",
  not_contributor:
    "You need Contribute or Manage access to this project to request a review comparison.",
  issue_not_in_review: "Move the issue to Review before choosing a comparison.",
  issue_needs_input:
    "This issue is waiting for input. Answer the open question before requesting a review comparison.",
  not_assignee: "Only the issue's assignee can request a review comparison while it is assigned.",
  no_open_visit: "This issue has no open Review visit to attach the comparison to.",
  active_work: "Another work session or dispatch is already in flight for this issue.",
  uncertain_dispatch:
    "Resolve the uncertain dispatch for this issue before requesting a review comparison.",
  runner_not_found: "This Runner is no longer available.",
  runner_not_owned: "Only the human who owns this Runner may request a review comparison on it.",
  runner_unavailable: "This Runner is offline, revoked or deactivated.",
  runner_wrong_project: "This Runner is not registered for the issue's project.",
  agent_unavailable: "This Runner's Agent is deleted or no longer belongs to its owner.",
  review_support_missing:
    "This Runner has not advertised review support. Upgrade the Runner to preview a comparison.",
  review_support_version_unsupported:
    "This Runner advertises a review support version this server does not understand. Upgrade the Runner.",
  review_target_resolution_unsupported:
    "This Runner cannot resolve an explicit Git pair in its checkout.",
};

export function reviewEligibilityReasonDetail(
  code: ReviewEligibilityReason,
): ReviewEligibilityReasonDetail {
  return { code, message: reasonMessages[code] };
}

const failureMessages: Record<ReviewPreflightFailureReason, string> = {
  git_unavailable: "The Runner could not inspect its local Git checkout.",
  invalid_target: "Enter an explicit local branch name or a full commit ID.",
  target_not_found: "This Runner's checkout does not contain that revision.",
  target_not_a_commit: "That revision does not resolve to a commit in this Runner's checkout.",
  base_not_ancestor: "The base commit is not an ancestor of the head commit.",
  empty_change: "The compared revisions have no changes between them.",
  command_expired: "The Runner did not resolve this comparison before its command expired.",
};

export function reviewPreflightFailureMessage(
  reason: ReviewPreflightFailureReason | null,
  side: ReviewPreflightFailureSide | null = null,
): string | null {
  if (reason === null) return null;
  if (side !== null) {
    const label = side === "base" ? "base revision" : "head revision";
    if (reason === "invalid_target") {
      return `The ${label} is not an explicit local branch name or full commit ID.`;
    }
    if (reason === "target_not_found") {
      return `The ${label} is not in this Runner's checkout.`;
    }
    if (reason === "target_not_a_commit") {
      return `The ${label} does not resolve to a commit in this Runner's checkout.`;
    }
  }
  return failureMessages[reason];
}

type ReviewRunnerFailureCode =
  | "review_capability_unsupported"
  | "runner_unavailable"
  | "runner_forbidden"
  | "runner_not_for_issue"
  | "agent_not_found"
  | "review_not_eligible";

/**
 * One mapping from shared Runner eligibility reasons to stable failure codes,
 * used by preflight dispatch, confirmation acceptance and #411 validation.
 */
export function reviewRunnerFailureCode(
  reasons: readonly { code: string }[],
): ReviewRunnerFailureCode {
  const codes = new Set(reasons.map((reason) => reason.code));
  if (
    codes.has("review_support_missing") ||
    codes.has("review_support_version_unsupported") ||
    codes.has("review_target_resolution_unsupported")
  ) {
    return "review_capability_unsupported";
  }
  if (codes.has("runner_unavailable")) return "runner_unavailable";
  if (codes.has("runner_not_owned")) return "runner_forbidden";
  if (codes.has("runner_wrong_project")) return "runner_not_for_issue";
  if (codes.has("agent_unavailable")) return "agent_not_found";
  return "review_not_eligible";
}

function buildAssessment(
  issue: ReviewIssueSnapshot,
  codes: readonly ReviewEligibilityReason[],
): ReviewEligibilityAssessment {
  const details = codes.map(reviewEligibilityReasonDetail);
  return {
    eligible: details.length === 0,
    reasons: details,
    accessLevel: issue.accessLevel,
    visit: issue.visit,
    currentRequirementsRevisionId: issue.currentRequirementsRevisionId,
  };
}

export function eligibilityDetail(assessment: ReviewEligibilityAssessment): string | undefined {
  if (assessment.reasons.length === 0) return undefined;
  return assessment.reasons.map((reason) => reason.message).join(" ");
}

/**
 * Load one issue only when this human may read its workspace and project.
 * Returns null for every non-visible or missing issue so callers keep the
 * 404 non-enumeration boundary.
 */
export async function loadReviewIssueForHuman(
  tx: DbTransaction,
  deps: ReviewEligibilityDeps,
  humanId: string,
  issueId: string,
): Promise<ReviewIssueSnapshot | null> {
  const [row] = await tx
    .select({
      id: issues.id,
      projectId: issues.projectId,
      workspaceId: projects.workspaceId,
      status: issues.status,
      needsInput: issues.needsInput,
      assigneeHumanId: issues.assigneeHumanId,
      deletedAt: issues.deletedAt,
      projectDeletedAt: projects.deletedAt,
    })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(eq(issues.id, issueId))
    .limit(1);
  if (row === undefined || row.deletedAt !== null || row.projectDeletedAt !== null) return null;

  const [workspace] = await tx
    .select({ personalOwnerHumanId: workspaces.personalOwnerHumanId })
    .from(workspaces)
    .where(eq(workspaces.id, row.workspaceId))
    .limit(1);
  if (workspace === undefined) return null;
  let member = workspace.personalOwnerHumanId === humanId;
  if (!member) {
    const [membership] = await tx
      .select({ id: workspaceMemberships.id })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, row.workspaceId),
          eq(workspaceMemberships.humanId, humanId),
          isNull(workspaceMemberships.suspendedAt),
        ),
      )
      .limit(1);
    member = membership !== undefined;
  }
  if (!member) return null;

  const ceiling = await deps.projectAccessCeiling(tx, row.workspaceId, humanId, [row.projectId]);
  const accessLevel = ceiling.get(row.projectId) ?? null;
  if (accessLevel === null) return null;

  const [revision] = await tx
    .select({ id: issueRequirementsRevisions.id })
    .from(issueRequirementsRevisions)
    .where(eq(issueRequirementsRevisions.issueId, issueId))
    .orderBy(desc(issueRequirementsRevisions.revision))
    .limit(1);
  const [visit] = await tx
    .select({
      id: issueReviewVisits.id,
      sequence: issueReviewVisits.sequence,
      requirementsRevisionId: issueReviewVisits.requirementsRevisionId,
      discussionBoundaryAt: issueReviewVisits.discussionBoundaryAt,
    })
    .from(issueReviewVisits)
    .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)))
    .limit(1);

  return {
    id: row.id,
    projectId: row.projectId,
    workspaceId: row.workspaceId,
    status: row.status,
    needsInput: row.needsInput,
    assigneeHumanId: row.assigneeHumanId,
    accessLevel,
    currentRequirementsRevisionId: revision?.id ?? null,
    visit: visit ?? null,
  };
}

/**
 * Issue-level eligibility shared by preflight creation, confirmation and
 * (with ignoreDispatchId for its own pending attempt) #411 dispatch and
 * acceptance. A caller with only Read access was already filtered out as a
 * missing issue; Read-only project members see the refusal here.
 */
export async function assessReviewIssueEligibility(
  tx: DbTransaction,
  deps: ReviewEligibilityDeps,
  humanId: string,
  issue: ReviewIssueSnapshot,
  options: {
    gateEnabled: boolean;
    ignoreDispatchId?: string | undefined;
    ignoreWorkSessionId?: string | undefined;
  },
): Promise<ReviewEligibilityAssessment> {
  const reasons: ReviewEligibilityReason[] = [];
  if (!options.gateEnabled) reasons.push("review_unavailable");
  if (issue.accessLevel === null || !deps.projectAccessAtLeast(issue.accessLevel, "contribute")) {
    reasons.push("not_contributor");
  }
  if (issue.status !== "review") reasons.push("issue_not_in_review");
  if (issue.needsInput) reasons.push("issue_needs_input");
  if (issue.assigneeHumanId !== null && issue.assigneeHumanId !== humanId) {
    reasons.push("not_assignee");
  }
  if (issue.visit === null) reasons.push("no_open_visit");

  if (issue.visit !== null) {
    const [liveSession] = await tx
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(
        and(
          eq(workSessions.issueId, issue.id),
          eq(workSessions.status, "active"),
          gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
          ...(options.ignoreWorkSessionId === undefined
            ? []
            : [ne(workSessions.id, options.ignoreWorkSessionId)]),
        ),
      )
      .limit(1);
    if (liveSession !== undefined) reasons.push("active_work");

    const uncertain = await tx
      .select({ id: runnerDispatches.id })
      .from(runnerDispatches)
      .where(
        and(
          eq(runnerDispatches.issueId, issue.id),
          eq(runnerDispatches.state, "uncertain"),
          ...(options.ignoreDispatchId === undefined
            ? []
            : [ne(runnerDispatches.id, options.ignoreDispatchId)]),
        ),
      )
      .limit(1);
    if (uncertain.length > 0) reasons.push("uncertain_dispatch");

    const inFlight = await tx
      .select({ id: runnerDispatches.id })
      .from(runnerDispatches)
      .where(
        and(
          eq(runnerDispatches.issueId, issue.id),
          inArray(runnerDispatches.state, ["pending", "active"]),
          not(dispatchDueCondition()),
          ...(options.ignoreDispatchId === undefined
            ? []
            : [ne(runnerDispatches.id, options.ignoreDispatchId)]),
        ),
      )
      .limit(1);
    if (inFlight.length > 0 && liveSession === undefined) reasons.push("active_work");
  }

  return buildAssessment(issue, reasons);
}

export async function loadReviewRunner(
  tx: DbTransaction,
  runnerId: string,
  options: { excludeIssueId?: string | undefined } = {},
): Promise<ReviewRunnerSnapshot | undefined> {
  const excludeIssue =
    options.excludeIssueId === undefined
      ? sql`true`
      : sql`${runnerDispatches.issueId} <> ${options.excludeIssueId}`;
  const [row] = await tx
    .select({
      id: runners.id,
      displayName: runners.displayName,
      workspaceId: runners.workspaceId,
      projectId: runners.projectId,
      agentId: runners.agentId,
      presence: runnerPresenceSql,
      maxConcurrency: runners.maxConcurrency,
      activeSlotCount: runners.activeSlotCount,
      activeDispatchCount: sql<number>`(select count(*)::int from ${runnerDispatches} where ${runnerDispatches.runnerId} = ${runners.id} and ${excludeIssue} and ${runnerDispatches.state} in ('active', 'uncertain') and not (${dispatchDueCondition()}))`,
      queuedDispatchCount: sql<number>`(select count(*)::int from ${runnerDispatches} where ${runnerDispatches.runnerId} = ${runners.id} and ${excludeIssue} and ${runnerDispatches.state} = 'pending' and not (${dispatchDueCondition()}))`,
      revokedAt: runners.revokedAt,
      harnessCatalog: runners.harnessCatalog,
      hostHumanId: runnerHosts.humanId,
      hostRevokedAt: runnerHosts.revokedAt,
      deactivatedAt: humans.deactivatedAt,
      agentName: agents.name,
      agentDeletedAt: agents.deletedAt,
    })
    .from(runners)
    .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
    .innerJoin(humans, eq(runnerHosts.humanId, humans.id))
    .leftJoin(agents, and(eq(agents.id, runners.agentId), eq(agents.humanId, runnerHosts.humanId)))
    .where(eq(runners.id, runnerId))
    .limit(1);
  return row;
}

export function assessReviewRunnerEligibility(
  humanId: string,
  issue: Pick<ReviewIssueSnapshot, "workspaceId" | "projectId">,
  runner: ReviewRunnerSnapshot,
): ReviewEligibilityAssessment {
  const reasons: ReviewEligibilityReason[] = [];
  if (runner.hostHumanId !== humanId) reasons.push("runner_not_owned");
  if (
    runner.hostRevokedAt !== null ||
    runner.revokedAt !== null ||
    runner.deactivatedAt !== null ||
    runner.presence === "offline"
  ) {
    reasons.push("runner_unavailable");
  }
  if (runner.workspaceId !== issue.workspaceId || runner.projectId !== issue.projectId) {
    reasons.push("runner_wrong_project");
  }
  if (runner.agentName === null || runner.agentDeletedAt !== null) {
    reasons.push("agent_unavailable");
  }
  const support = reviewTargetResolutionEligibility(runner.harnessCatalog?.reviewSupport);
  if (!support.supported) {
    reasons.push(
      support.reason === "review_support_missing" ||
        support.reason === "review_support_version_unsupported" ||
        support.reason === "review_target_resolution_unsupported"
        ? support.reason
        : "review_target_resolution_unsupported",
    );
  }
  return {
    eligible: reasons.length === 0,
    reasons: reasons.map(reviewEligibilityReasonDetail),
    accessLevel: null,
    visit: null,
    currentRequirementsRevisionId: null,
  };
}

export interface ReviewConfirmationExpectation {
  issueId: string;
  runnerId: string;
  reviewVisitId?: string | undefined;
  requirementsRevisionId?: string | undefined;
  baseCommit?: string | undefined;
  headCommit?: string | undefined;
}

export type ReviewConfirmationFailureCode =
  | "review_unavailable"
  | "review_preflight_not_found"
  | "review_target_mismatch"
  | "review_confirmation_obsolete"
  | "review_not_eligible"
  | "review_capability_unsupported"
  | "runner_forbidden"
  | "runner_unavailable"
  | "runner_not_for_issue"
  | "agent_not_found";

export type ReviewConfirmationValidation =
  | {
      valid: true;
      confirmation: typeof reviewPreflightConfirmations.$inferSelect;
      preflight: typeof reviewPreflights.$inferSelect;
      issue: ReviewIssueSnapshot;
      runner: ReviewRunnerSnapshot;
      assessment: ReviewEligibilityAssessment;
    }
  | {
      valid: false;
      code: ReviewConfirmationFailureCode;
      detail: string | undefined;
      assessment?: ReviewEligibilityAssessment | undefined;
    };

/**
 * Validate a stored confirmation for #411 dispatch creation and acceptance.
 * Rechecks the rollout gate, the exact Runner/visit/requirements-revision
 * binding, the shared human eligibility rules (ignoring the caller's own
 * pending dispatch when supplied), and that the Runner still owns the
 * capability that resolved the pair.
 */
export async function validateReviewConfirmation(
  tx: DbTransaction,
  deps: ReviewEligibilityDeps,
  input: {
    confirmationId: string;
    humanId: string;
    gateEnabled: boolean;
    expected: ReviewConfirmationExpectation;
    ignoreDispatchId?: string | undefined;
    ignoreWorkSessionId?: string | undefined;
    /** Active redelivery stays bound to its frozen snapshot even after requirements change. */
    allowSupersededRequirements?: boolean | undefined;
  },
): Promise<ReviewConfirmationValidation> {
  if (!input.gateEnabled) {
    return { valid: false, code: "review_unavailable", detail: undefined };
  }
  const [row] = await tx
    .select({
      confirmation: reviewPreflightConfirmations,
      preflight: reviewPreflights,
    })
    .from(reviewPreflightConfirmations)
    .innerJoin(reviewPreflights, eq(reviewPreflights.id, reviewPreflightConfirmations.preflightId))
    .where(eq(reviewPreflightConfirmations.id, input.confirmationId))
    .limit(1);
  if (row === undefined || row.confirmation.issueId !== input.expected.issueId) {
    return { valid: false, code: "review_preflight_not_found", detail: undefined };
  }
  const { confirmation, preflight } = row;
  if (confirmation.runnerId !== input.expected.runnerId) {
    return { valid: false, code: "review_target_mismatch", detail: undefined };
  }
  if (
    (input.expected.baseCommit !== undefined &&
      confirmation.baseCommit !== input.expected.baseCommit) ||
    (input.expected.headCommit !== undefined &&
      confirmation.headCommit !== input.expected.headCommit)
  ) {
    return { valid: false, code: "review_target_mismatch", detail: undefined };
  }
  if (
    (input.expected.reviewVisitId !== undefined &&
      confirmation.reviewVisitId !== input.expected.reviewVisitId) ||
    (input.expected.requirementsRevisionId !== undefined &&
      confirmation.requirementsRevisionId !== input.expected.requirementsRevisionId)
  ) {
    return { valid: false, code: "review_confirmation_obsolete", detail: undefined };
  }
  if (
    preflight.state !== "resolved" ||
    preflight.runnerId !== confirmation.runnerId ||
    preflight.baseCommit !== confirmation.baseCommit ||
    preflight.headCommit !== confirmation.headCommit ||
    preflight.reviewVisitId !== confirmation.reviewVisitId ||
    preflight.requirementsRevisionId !== confirmation.requirementsRevisionId
  ) {
    return { valid: false, code: "review_target_mismatch", detail: undefined };
  }

  const issue = await loadReviewIssueForHuman(tx, deps, input.humanId, confirmation.issueId);
  if (issue === null) {
    return { valid: false, code: "review_preflight_not_found", detail: undefined };
  }
  if (
    issue.status !== "review" ||
    issue.visit === null ||
    issue.visit.id !== confirmation.reviewVisitId ||
    (!input.allowSupersededRequirements &&
      issue.currentRequirementsRevisionId !== confirmation.requirementsRevisionId)
  ) {
    return {
      valid: false,
      code: "review_confirmation_obsolete",
      detail: "The Review visit or the issue's latest requirements revision changed.",
    };
  }

  const runner = await loadReviewRunner(tx, confirmation.runnerId);
  if (runner === undefined) {
    return { valid: false, code: "runner_unavailable", detail: undefined };
  }
  if (runner.hostHumanId !== input.humanId) {
    return { valid: false, code: "runner_forbidden", detail: undefined };
  }
  if (runner.workspaceId !== issue.workspaceId || runner.projectId !== issue.projectId) {
    return { valid: false, code: "runner_not_for_issue", detail: undefined };
  }

  const assessment = await assessReviewIssueEligibility(tx, deps, input.humanId, issue, {
    gateEnabled: input.gateEnabled,
    ignoreDispatchId: input.ignoreDispatchId,
    ignoreWorkSessionId: input.ignoreWorkSessionId,
  });
  if (!assessment.eligible) {
    return {
      valid: false,
      code: "review_not_eligible",
      detail: eligibilityDetail(assessment),
      assessment,
    };
  }

  const runnerAssessment = assessReviewRunnerEligibility(input.humanId, issue, runner);
  if (!runnerAssessment.eligible) {
    const code = reviewRunnerFailureCode(runnerAssessment.reasons);
    return {
      valid: false,
      code,
      detail:
        code === "review_capability_unsupported" || code === "review_not_eligible"
          ? runnerAssessment.reasons.map((reason) => reason.message).join(" ")
          : undefined,
      assessment: runnerAssessment,
    };
  }

  return { valid: true, confirmation, preflight, issue, runner, assessment };
}
