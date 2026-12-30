import type {
  DispatchOptions,
  FixCommitCandidate,
  FixCommitEligibilityReason,
  FixCommitEligibilityReasonDetail,
  FixCommitPreflightFailureReason,
  HarnessCatalog,
  ReviewInterruption,
} from "@orrery/contract";
import {
  pinnedCommitExecutionEligibility,
  pinnedCommitPreflightEligibility,
} from "@orrery/contract";
import { and, desc, eq, gt, inArray, ne, not, sql } from "drizzle-orm";
import {
  fixCommitConfirmations,
  fixCommitPreflights,
  issueReviewHandoffs,
  reviewReports,
  runnerDispatches,
  workSessions,
} from "../../db/schema.ts";
import type { DbTransaction } from "../../platform/db.ts";
import { dispatchDueCondition } from "../work-sessions/index.ts";
import { readReviewInterruptions } from "./review-interruption.ts";
import {
  loadReviewIssueForHuman,
  loadReviewRunner,
  type ReviewEligibilityDeps,
  type ReviewIssueSnapshot,
  type ReviewRunnerSnapshot,
  type ReviewVisitSnapshot,
} from "./review-preflight.ts";

export interface FixCommitEligibilityAssessment {
  eligible: boolean;
  reasons: FixCommitEligibilityReasonDetail[];
  accessLevel: ReviewIssueSnapshot["accessLevel"];
  visit: ReviewVisitSnapshot | null;
  currentRequirementsRevisionId: string | null;
}

export interface NormalizedExecutionOptions {
  harness: string | null;
  model: string | null;
  effort: string | null;
}

export function normalizeExecutionOptions(execution?: {
  harness?: string | null | undefined;
  model?: string | null | undefined;
  effort?: string | null | undefined;
}): NormalizedExecutionOptions {
  return {
    harness: execution?.harness ?? null,
    model: execution?.model ?? null,
    effort: execution?.effort ?? null,
  };
}

const reasonMessages: Record<FixCommitEligibilityReason, string> = {
  send_back_redispatch_unavailable:
    "Send back & re-dispatch is not enabled on this installation yet.",
  not_contributor: "You need Contribute or Manage access to this project to verify a fix commit.",
  issue_not_in_review: "Move the issue to Review before verifying a fix commit.",
  issue_needs_input:
    "This issue is waiting for input. Answer the open question before verifying a fix commit.",
  not_assignee: "Only the issue's assignee can verify a fix commit while it is assigned.",
  no_open_visit: "This issue has no open Review visit to attach the fix preflight to.",
  active_work: "Another implementation session or dispatch is already in flight for this issue.",
  uncertain_dispatch:
    "Resolve the uncertain dispatch for this issue before verifying a fix commit.",
  runner_not_found: "This Runner is no longer available.",
  runner_not_owned: "Only the human who owns this Runner may verify a fix commit on it.",
  runner_unavailable: "This Runner is offline, revoked or deactivated.",
  runner_wrong_project: "This Runner is not registered for the issue's project.",
  agent_unavailable: "This Runner's Agent is deleted or no longer belongs to its owner.",
  harness_unavailable: "This Runner does not advertise the requested Harness.",
  model_unavailable: "This Runner does not advertise the requested model for that Harness.",
  effort_unavailable:
    "This Runner does not advertise the requested reasoning effort for that model.",
  pinned_commit_support_missing:
    "This Runner has not advertised pinned-commit support. Upgrade the Runner to verify a fix commit.",
  pinned_commit_support_version_unsupported:
    "This Runner advertises a pinned-commit support version this server does not understand. Upgrade the Runner.",
  pinned_commit_preflight_unsupported:
    "This Runner cannot verify a local starting commit in its checkout.",
  pinned_commit_execution_unsupported:
    "This Runner cannot start an implementation worktree from a pinned commit yet.",
};

export function fixCommitEligibilityReasonDetail(
  code: FixCommitEligibilityReason,
  customMessage?: string,
): FixCommitEligibilityReasonDetail {
  return { code, message: customMessage ?? reasonMessages[code] };
}

const failureMessages: Record<FixCommitPreflightFailureReason, string> = {
  git_unavailable: "The Runner could not inspect its local Git checkout.",
  invalid_target: "Enter an explicit local branch name or a full commit ID.",
  target_not_found: "This Runner's checkout does not contain that revision.",
  target_not_a_commit: "That revision does not resolve to a commit in this Runner's checkout.",
  command_expired: "The Runner did not verify this commit before its command expired.",
};

export function fixCommitPreflightFailureMessage(
  reason: FixCommitPreflightFailureReason | null,
): string | null {
  if (reason === null) return null;
  return failureMessages[reason];
}

export type FixCommitRunnerFailureCode =
  | "pinned_commit_capability_unsupported"
  | "runner_unavailable"
  | "runner_forbidden"
  | "runner_not_for_issue"
  | "agent_not_found"
  | "harness_unavailable"
  | "fix_commit_not_eligible";

export function fixCommitRunnerFailureCode(
  reasons: readonly { code: string }[],
): FixCommitRunnerFailureCode {
  const codes = new Set(reasons.map((reason) => reason.code));
  if (
    codes.has("pinned_commit_support_missing") ||
    codes.has("pinned_commit_support_version_unsupported") ||
    codes.has("pinned_commit_preflight_unsupported") ||
    codes.has("pinned_commit_execution_unsupported")
  ) {
    return "pinned_commit_capability_unsupported";
  }
  if (codes.has("runner_unavailable")) return "runner_unavailable";
  if (codes.has("runner_not_owned")) return "runner_forbidden";
  if (codes.has("runner_wrong_project")) return "runner_not_for_issue";
  if (codes.has("agent_unavailable")) return "agent_not_found";
  if (
    codes.has("harness_unavailable") ||
    codes.has("model_unavailable") ||
    codes.has("effort_unavailable")
  ) {
    return "harness_unavailable";
  }
  return "fix_commit_not_eligible";
}

export function fixCommitEligibilityDetail(
  assessment: Pick<FixCommitEligibilityAssessment, "reasons">,
): string | undefined {
  if (assessment.reasons.length === 0) return undefined;
  return assessment.reasons.map((reason) => reason.message).join(" ");
}

/**
 * Assess issue-level eligibility for verifying a fix commit (#438/#443).
 *
 * Unlike review preflight (#407), an open queued/running review attempt IS
 * allowed because Send back & re-dispatch may interrupt it under ADR-0016; its
 * id is captured and bound into the confirmation. Uncertain dispatches and
 * active implementation sessions still block.
 */
export async function assessFixCommitIssueEligibility(
  tx: DbTransaction,
  deps: ReviewEligibilityDeps,
  humanId: string,
  issue: ReviewIssueSnapshot,
  options: {
    gateEnabled: boolean;
    ignoreDispatchId?: string | undefined;
    ignoreWorkSessionId?: string | undefined;
  },
): Promise<FixCommitEligibilityAssessment> {
  const reasons: FixCommitEligibilityReasonDetail[] = [];
  if (!options.gateEnabled) {
    reasons.push(fixCommitEligibilityReasonDetail("send_back_redispatch_unavailable"));
  }
  if (issue.accessLevel === null || !deps.projectAccessAtLeast(issue.accessLevel, "contribute")) {
    reasons.push(fixCommitEligibilityReasonDetail("not_contributor"));
  }
  if (issue.status !== "review") {
    reasons.push(fixCommitEligibilityReasonDetail("issue_not_in_review"));
  }
  if (issue.needsInput) {
    reasons.push(fixCommitEligibilityReasonDetail("issue_needs_input"));
  }
  if (issue.assigneeHumanId !== null && issue.assigneeHumanId !== humanId) {
    reasons.push(fixCommitEligibilityReasonDetail("not_assignee"));
  }
  if (issue.visit === null) {
    reasons.push(fixCommitEligibilityReasonDetail("no_open_visit"));
  }

  if (issue.visit !== null) {
    const [liveImplementationSession] = await tx
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(
        and(
          eq(workSessions.issueId, issue.id),
          eq(workSessions.status, "active"),
          ne(workSessions.purpose, "review"),
          gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
          ...(options.ignoreWorkSessionId === undefined
            ? []
            : [ne(workSessions.id, options.ignoreWorkSessionId)]),
        ),
      )
      .limit(1);
    if (liveImplementationSession !== undefined) {
      reasons.push(fixCommitEligibilityReasonDetail("active_work"));
    }

    const [uncertain] = await tx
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
    if (uncertain !== undefined) {
      reasons.push(fixCommitEligibilityReasonDetail("uncertain_dispatch"));
    }

    const [inFlightImplementation] = await tx
      .select({ id: runnerDispatches.id })
      .from(runnerDispatches)
      .where(
        and(
          eq(runnerDispatches.issueId, issue.id),
          ne(runnerDispatches.purpose, "review"),
          inArray(runnerDispatches.state, ["pending", "active"]),
          not(dispatchDueCondition()),
          ...(options.ignoreDispatchId === undefined
            ? []
            : [ne(runnerDispatches.id, options.ignoreDispatchId)]),
        ),
      )
      .limit(1);
    if (inFlightImplementation !== undefined && liveImplementationSession === undefined) {
      reasons.push(fixCommitEligibilityReasonDetail("active_work"));
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    accessLevel: issue.accessLevel,
    visit: issue.visit,
    currentRequirementsRevisionId: issue.currentRequirementsRevisionId,
  };
}

/** Validate optional harness/model/effort against the Runner's live catalog. */
export function assessFixCommitExecutionOptions(
  catalog: HarnessCatalog | null | undefined,
  execution: DispatchOptions | NormalizedExecutionOptions | undefined,
): FixCommitEligibilityReasonDetail[] {
  const normalized = normalizeExecutionOptions(execution);
  const reasons: FixCommitEligibilityReasonDetail[] = [];
  const published = catalog?.harnesses ?? [];
  const harnessEntry =
    normalized.harness === null
      ? undefined
      : published.find((entry) => entry.id === normalized.harness);

  if (normalized.harness !== null && published.length > 0 && harnessEntry === undefined) {
    reasons.push(
      fixCommitEligibilityReasonDetail(
        "harness_unavailable",
        `This Runner reports: ${published.map((entry) => entry.id).join(", ")}.`,
      ),
    );
    return reasons;
  }

  if (normalized.model !== null) {
    if (normalized.harness === null && published.length > 0) {
      reasons.push(
        fixCommitEligibilityReasonDetail(
          "harness_unavailable",
          "Select a Harness before choosing a model.",
        ),
      );
      return reasons;
    }
    if (harnessEntry !== undefined && harnessEntry.models.length > 0) {
      const modelEntry = harnessEntry.models.find((model) => model.id === normalized.model);
      if (modelEntry === undefined) {
        reasons.push(
          fixCommitEligibilityReasonDetail(
            "model_unavailable",
            `Harness '${harnessEntry.id}' does not advertise model '${normalized.model}'.`,
          ),
        );
        return reasons;
      }
      if (
        normalized.effort !== null &&
        modelEntry.reasoningDiscovery === "known" &&
        (modelEntry.supportedEfforts?.length ?? 0) > 0 &&
        !(modelEntry.supportedEfforts ?? []).includes(normalized.effort)
      ) {
        reasons.push(
          fixCommitEligibilityReasonDetail(
            "effort_unavailable",
            `Model '${modelEntry.id}' supports efforts: ${(modelEntry.supportedEfforts ?? []).join(", ")}.`,
          ),
        );
      }
      return reasons;
    }
  }

  if (normalized.effort !== null && (normalized.harness === null || normalized.model === null)) {
    reasons.push(
      fixCommitEligibilityReasonDetail(
        "effort_unavailable",
        "Select a Harness and model before choosing a reasoning effort.",
      ),
    );
  }
  return reasons;
}

export function assessFixCommitRunnerEligibility(
  humanId: string,
  issue: Pick<ReviewIssueSnapshot, "workspaceId" | "projectId">,
  runner: ReviewRunnerSnapshot,
  execution?: DispatchOptions | NormalizedExecutionOptions,
  options: {
    requireExecutionSupport?: boolean | undefined;
    requireCapacity?: boolean | undefined;
  } = {},
): FixCommitEligibilityAssessment {
  const reasons: FixCommitEligibilityReasonDetail[] = [];
  if (runner.hostHumanId !== humanId) {
    reasons.push(fixCommitEligibilityReasonDetail("runner_not_owned"));
  }
  if (
    runner.hostRevokedAt !== null ||
    runner.revokedAt !== null ||
    runner.deactivatedAt !== null ||
    runner.presence === "offline"
  ) {
    reasons.push(fixCommitEligibilityReasonDetail("runner_unavailable"));
  } else if (
    options.requireCapacity === true &&
    Math.max(runner.activeSlotCount, runner.activeDispatchCount) + runner.queuedDispatchCount >=
      runner.maxConcurrency
  ) {
    reasons.push(
      fixCommitEligibilityReasonDetail("runner_unavailable", "This Runner is at capacity."),
    );
  }
  if (runner.workspaceId !== issue.workspaceId || runner.projectId !== issue.projectId) {
    reasons.push(fixCommitEligibilityReasonDetail("runner_wrong_project"));
  }
  if (runner.agentName === null || runner.agentDeletedAt !== null) {
    reasons.push(fixCommitEligibilityReasonDetail("agent_unavailable"));
  }
  reasons.push(...assessFixCommitExecutionOptions(runner.harnessCatalog, execution));
  const preflightSupport = pinnedCommitPreflightEligibility(
    runner.harnessCatalog?.pinnedCommitSupport,
  );
  if (!preflightSupport.supported) {
    reasons.push(
      fixCommitEligibilityReasonDetail(preflightSupport.reason, preflightSupport.detail),
    );
  }
  if (options.requireExecutionSupport === true) {
    const executionSupport = pinnedCommitExecutionEligibility(
      runner.harnessCatalog?.pinnedCommitSupport,
    );
    if (!executionSupport.supported) {
      reasons.push(
        fixCommitEligibilityReasonDetail(executionSupport.reason, executionSupport.detail),
      );
    }
  }
  return {
    eligible: reasons.length === 0,
    reasons,
    accessLevel: null,
    visit: null,
    currentRequirementsRevisionId: null,
  };
}

export async function loadFixCommitCandidates(
  tx: DbTransaction,
  issueId: string,
  visitId: string,
): Promise<FixCommitCandidate[]> {
  const candidates: FixCommitCandidate[] = [];
  const [handoff] = await tx
    .select({
      state: issueReviewHandoffs.state,
      baseCommit: issueReviewHandoffs.baseCommit,
      headCommit: issueReviewHandoffs.headCommit,
      branchName: issueReviewHandoffs.branchName,
    })
    .from(issueReviewHandoffs)
    .where(eq(issueReviewHandoffs.visitId, visitId))
    .limit(1);
  if (handoff !== undefined && handoff.state === "captured" && handoff.headCommit !== null) {
    candidates.push({
      source: "handoff",
      revision: handoff.headCommit,
      reportId: null,
      baseCommit: handoff.baseCommit,
      branchName: handoff.branchName,
      label:
        handoff.branchName === null
          ? `Captured handoff ${handoff.headCommit.slice(0, 12)}`
          : `Captured handoff (${handoff.branchName}) ${handoff.headCommit.slice(0, 12)}`,
    });
  }

  const reports = await tx
    .select({
      id: reviewReports.id,
      baseSha: reviewReports.baseSha,
      headSha: reviewReports.headSha,
      reviewerAgentName: reviewReports.reviewerAgentName,
      recommendation: reviewReports.recommendation,
    })
    .from(reviewReports)
    .where(and(eq(reviewReports.issueId, issueId), eq(reviewReports.reviewVisitId, visitId)))
    .orderBy(desc(reviewReports.submittedAt), desc(reviewReports.id))
    .limit(39);
  for (const report of reports) {
    candidates.push({
      source: "report",
      revision: report.headSha,
      reportId: report.id,
      baseCommit: report.baseSha,
      branchName: null,
      label: `Reviewed by ${report.reviewerAgentName} (${report.recommendation}) ${report.headSha.slice(0, 12)}`,
    });
  }
  return candidates;
}

export interface ExpectedReviewAttemptSnapshot {
  dispatchId: string | null;
  attemptId: string | null;
  interruption: ReviewInterruption;
}

export async function readCurrentExpectedReviewAttempt(
  tx: DbTransaction,
  issueId: string,
): Promise<ExpectedReviewAttemptSnapshot> {
  const map = await readReviewInterruptions(tx, [issueId]);
  const interruption = map.get(issueId) ?? {
    issueId,
    visitId: null,
    attempt: null,
    warning: null,
  };
  return {
    dispatchId: interruption.attempt?.dispatchId ?? null,
    attemptId: interruption.attempt?.dispatchAttemptId ?? null,
    interruption,
  };
}

export function expectedReviewMatches(
  expected: { dispatchId: string | null; attemptId: string | null },
  actual: { dispatchId: string | null; attemptId: string | null },
): boolean {
  return expected.dispatchId === actual.dispatchId && expected.attemptId === actual.attemptId;
}

export interface FixCommitConfirmationExpectation {
  issueId: string;
  runnerId: string;
  agentId?: string | undefined;
  reviewVisitId?: string | undefined;
  requirementsRevisionId?: string | undefined;
  expectedReviewDispatchId?: string | null | undefined;
  expectedReviewAttemptId?: string | null | undefined;
  harness?: string | null | undefined;
  model?: string | null | undefined;
  effort?: string | null | undefined;
  resolvedCommit?: string | undefined;
}

export type FixCommitConfirmationFailureCode =
  | "send_back_redispatch_unavailable"
  | "fix_commit_confirmation_forbidden"
  | "fix_commit_preflight_not_found"
  | "fix_commit_target_mismatch"
  | "fix_commit_confirmation_obsolete"
  | "fix_commit_not_eligible"
  | "pinned_commit_capability_unsupported"
  | "runner_forbidden"
  | "runner_unavailable"
  | "runner_not_for_issue"
  | "agent_not_found"
  | "harness_unavailable";

export type FixCommitConfirmationValidation =
  | {
      valid: true;
      confirmation: typeof fixCommitConfirmations.$inferSelect;
      preflight: typeof fixCommitPreflights.$inferSelect;
      issue: ReviewIssueSnapshot;
      runner: ReviewRunnerSnapshot;
      assessment: FixCommitEligibilityAssessment;
      expectedReview: ExpectedReviewAttemptSnapshot;
    }
  | {
      valid: false;
      code: FixCommitConfirmationFailureCode;
      detail: string | undefined;
      assessment?: FixCommitEligibilityAssessment | undefined;
    };

/**
 * Revalidate a stored single-commit confirmation against live access, rollout
 * gate, visit, latest requirements revision, expected open review attempt,
 * Runner, Agent, execution settings and pinned-commit capability. An unrelated
 * comment alone never invalidates a valid confirmation.
 */
export async function validateFixCommitConfirmation(
  tx: DbTransaction,
  deps: ReviewEligibilityDeps,
  input: {
    confirmationId: string;
    humanId: string;
    gateEnabled: boolean;
    expected: FixCommitConfirmationExpectation;
    requireExecutionSupport?: boolean | undefined;
    requireCapacity?: boolean | undefined;
    ignoreDispatchId?: string | undefined;
    ignoreWorkSessionId?: string | undefined;
  },
): Promise<FixCommitConfirmationValidation> {
  if (!input.gateEnabled) {
    return { valid: false, code: "send_back_redispatch_unavailable", detail: undefined };
  }
  const [row] = await tx
    .select({
      confirmation: fixCommitConfirmations,
      preflight: fixCommitPreflights,
    })
    .from(fixCommitConfirmations)
    .innerJoin(fixCommitPreflights, eq(fixCommitPreflights.id, fixCommitConfirmations.preflightId))
    .where(eq(fixCommitConfirmations.id, input.confirmationId))
    .limit(1);
  if (row === undefined || row.confirmation.issueId !== input.expected.issueId) {
    return { valid: false, code: "fix_commit_preflight_not_found", detail: undefined };
  }
  const { confirmation, preflight } = row;
  if (confirmation.confirmedByHumanId !== input.humanId) {
    return {
      valid: false,
      code: "fix_commit_confirmation_forbidden",
      detail: "This confirmation belongs to another human.",
    };
  }
  if (
    confirmation.runnerId !== input.expected.runnerId ||
    (input.expected.agentId !== undefined && confirmation.agentId !== input.expected.agentId) ||
    (input.expected.resolvedCommit !== undefined &&
      confirmation.resolvedCommit !== input.expected.resolvedCommit) ||
    (input.expected.harness !== undefined && confirmation.harness !== input.expected.harness) ||
    (input.expected.model !== undefined && confirmation.model !== input.expected.model) ||
    (input.expected.effort !== undefined && confirmation.effort !== input.expected.effort)
  ) {
    return { valid: false, code: "fix_commit_target_mismatch", detail: undefined };
  }
  if (
    (input.expected.reviewVisitId !== undefined &&
      confirmation.reviewVisitId !== input.expected.reviewVisitId) ||
    (input.expected.requirementsRevisionId !== undefined &&
      confirmation.requirementsRevisionId !== input.expected.requirementsRevisionId) ||
    (input.expected.expectedReviewDispatchId !== undefined &&
      confirmation.expectedReviewDispatchId !== input.expected.expectedReviewDispatchId) ||
    (input.expected.expectedReviewAttemptId !== undefined &&
      confirmation.expectedReviewAttemptId !== input.expected.expectedReviewAttemptId)
  ) {
    return { valid: false, code: "fix_commit_confirmation_obsolete", detail: undefined };
  }
  if (
    preflight.state !== "resolved" ||
    preflight.runnerId !== confirmation.runnerId ||
    preflight.agentId !== confirmation.agentId ||
    preflight.resolvedCommit !== confirmation.resolvedCommit ||
    preflight.reviewVisitId !== confirmation.reviewVisitId ||
    preflight.requirementsRevisionId !== confirmation.requirementsRevisionId ||
    preflight.expectedReviewDispatchId !== confirmation.expectedReviewDispatchId ||
    preflight.expectedReviewAttemptId !== confirmation.expectedReviewAttemptId ||
    preflight.harness !== confirmation.harness ||
    preflight.model !== confirmation.model ||
    preflight.effort !== confirmation.effort
  ) {
    return { valid: false, code: "fix_commit_target_mismatch", detail: undefined };
  }

  const issue = await loadReviewIssueForHuman(tx, deps, input.humanId, confirmation.issueId);
  if (issue === null) {
    return { valid: false, code: "fix_commit_preflight_not_found", detail: undefined };
  }
  if (
    issue.status !== "review" ||
    issue.visit === null ||
    issue.visit.id !== confirmation.reviewVisitId ||
    issue.currentRequirementsRevisionId !== confirmation.requirementsRevisionId
  ) {
    return {
      valid: false,
      code: "fix_commit_confirmation_obsolete",
      detail: "The Review visit or the issue's latest requirements revision changed.",
    };
  }

  const expectedReview = await readCurrentExpectedReviewAttempt(tx, confirmation.issueId);
  if (
    !expectedReviewMatches(
      {
        dispatchId: confirmation.expectedReviewDispatchId,
        attemptId: confirmation.expectedReviewAttemptId,
      },
      expectedReview,
    )
  ) {
    return {
      valid: false,
      code: "fix_commit_confirmation_obsolete",
      detail: "The open review attempt changed since this commit was verified.",
    };
  }

  const runner = await loadReviewRunner(
    tx,
    confirmation.runnerId,
    input.requireCapacity === true ? { excludeIssueId: input.expected.issueId } : undefined,
  );
  if (runner === undefined) {
    return { valid: false, code: "runner_unavailable", detail: undefined };
  }
  if (runner.hostHumanId !== input.humanId) {
    return { valid: false, code: "runner_forbidden", detail: undefined };
  }
  if (runner.workspaceId !== issue.workspaceId || runner.projectId !== issue.projectId) {
    return { valid: false, code: "runner_not_for_issue", detail: undefined };
  }
  if (runner.agentId !== confirmation.agentId) {
    return {
      valid: false,
      code: "fix_commit_confirmation_obsolete",
      detail: "The Runner's bound Agent changed since this commit was verified.",
    };
  }

  const assessment = await assessFixCommitIssueEligibility(tx, deps, input.humanId, issue, {
    gateEnabled: input.gateEnabled,
    ignoreDispatchId: input.ignoreDispatchId,
    ignoreWorkSessionId: input.ignoreWorkSessionId,
  });
  if (!assessment.eligible) {
    return {
      valid: false,
      code: "fix_commit_not_eligible",
      detail: fixCommitEligibilityDetail(assessment),
      assessment,
    };
  }

  const runnerAssessment = assessFixCommitRunnerEligibility(
    input.humanId,
    issue,
    runner,
    {
      harness: confirmation.harness,
      model: confirmation.model,
      effort: confirmation.effort,
    },
    {
      requireExecutionSupport: input.requireExecutionSupport,
      requireCapacity: input.requireCapacity,
    },
  );
  if (!runnerAssessment.eligible) {
    const code = fixCommitRunnerFailureCode(runnerAssessment.reasons);
    return {
      valid: false,
      code,
      detail: fixCommitEligibilityDetail(runnerAssessment),
      assessment: runnerAssessment,
    };
  }

  return { valid: true, confirmation, preflight, issue, runner, assessment, expectedReview };
}
