import { randomUUID } from "node:crypto";
import type { ReviewAttemptState } from "@orrery/contract";
import {
  missingReviewContent,
  ReviewMode,
  ReviewRecommendation,
  ReviewTerminationReason,
  reviewFindingLink,
  WorkSessionPurpose,
  type ReviewAttempt,
  type ReviewFinding,
  type ReviewFindingInput,
  type ReviewReport,
  type ReviewReportStatus,
} from "@orrery/contract";
import { and, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import {
  issueReviewVisits,
  reviewAttemptContexts,
  reviewAttemptTerminations,
  reviewCheckReports,
  reviewReports,
  runnerDispatches,
  workSessions,
} from "../../db/schema.ts";
import type { DbTransaction } from "../../platform/db.ts";

export type ReviewReportRow = typeof reviewReports.$inferSelect;
export type ReviewCheckReportRow = typeof reviewCheckReports.$inferSelect;

interface ReportSnapshotFields {
  reviewVisitSequence: number;
}

export function toReviewFinding(reportId: string, finding: ReviewFindingInput): ReviewFinding {
  return {
    id: finding.id,
    severity: finding.severity,
    evidence: finding.evidence,
    suggestedAction: finding.suggestedAction,
    ...(finding.path === undefined ? {} : { path: finding.path }),
    ...(finding.line === undefined ? {} : { line: finding.line }),
    link: reviewFindingLink(reportId, finding.id),
  };
}

/** Build one durable report view; the snapshot comes from the immutable row. */
export function toReviewReport(row: ReviewReportRow, snapshot: ReportSnapshotFields): ReviewReport {
  const observedChecks = row.observedChecks;
  const mode = ReviewMode.parse(row.mode);
  const missingContent = missingReviewContent({
    mode,
    runnerChecksReported: row.runnerChecksReported,
    observedChecks,
  });
  return {
    id: row.id,
    issueId: row.issueId,
    dispatchId: row.dispatchId,
    workSessionId: row.workSessionId,
    snapshot: {
      baseSha: row.baseSha,
      headSha: row.headSha,
      reviewVisitId: row.reviewVisitId,
      reviewVisitSequence: snapshot.reviewVisitSequence,
      requirementsRevisionId: row.requirementsRevisionId,
      requirementsRevision: row.requirementsRevision,
      requirementsTitle: row.requirementsTitle,
      requirementsBody: row.requirementsBody,
      discussionCutoffAt: row.discussionCutoffAt.toISOString(),
    },
    mode,
    checkIds: row.checkIds,
    recommendation: ReviewRecommendation.parse(row.recommendation),
    summary: row.summary,
    limitations: row.limitations,
    findings: row.findings.map((finding) => toReviewFinding(row.id, finding)),
    reviewer: {
      agentId: row.reviewerAgentId,
      name: row.reviewerAgentName,
      harness: row.reviewerHarness,
      model: row.reviewerModel,
    },
    observedChecks,
    observedCheckRun: row.observedCheckRun,
    runnerChecksReported: row.runnerChecksReported,
    testsNotRun: mode === "inspect",
    missingContent,
    submittedAt: row.submittedAt.toISOString(),
  };
}

/** Every durable report for one issue, newest publication first. */
export async function loadReviewReports(
  tx: DbTransaction,
  issueId: string,
): Promise<ReviewReport[]> {
  const rows = await tx
    .select({
      ...getTableColumns(reviewReports),
      reviewVisitSequence: issueReviewVisits.sequence,
    })
    .from(reviewReports)
    .innerJoin(issueReviewVisits, eq(issueReviewVisits.id, reviewReports.reviewVisitId))
    .where(eq(reviewReports.issueId, issueId))
    .orderBy(desc(reviewReports.submittedAt), desc(reviewReports.id));
  return rows.map((row) => toReviewReport(row, { reviewVisitSequence: row.reviewVisitSequence }));
}

type AttemptRow = {
  dispatchId: string;
  issueId: string;
  runnerId: string;
  workSessionId: string | null;
  dispatchState: string;
  agentId: string;
  queuedAt: Date;
  acceptedAt: Date | null;
  endedAt: Date | null;
  sessionStatus: string | null;
  sessionIsLive: boolean | null;
  reportId: string | null;
  recommendation: string | null;
  terminationReason: string | null;
  baseSha: string | null;
  headSha: string | null;
  reviewVisitId: string | null;
  requirementsRevisionId: string | null;
  mode: string | null;
  checkIds: string[] | null;
  catalogRevision: string | null;
};

function toReviewAttempt(row: AttemptRow): ReviewAttempt {
  const recommendation =
    row.recommendation === null ? null : ReviewRecommendation.parse(row.recommendation);
  let state: ReviewAttemptState;
  let terminationReason: ReviewTerminationReason | null = null;
  if (row.reportId !== null) {
    state = "reported";
  } else if (row.dispatchState === "pending") {
    state = "queued";
  } else if (row.dispatchState === "uncertain") {
    state = "uncertain";
  } else if (row.sessionIsLive === true) {
    state = "running";
  } else if (row.terminationReason !== null) {
    terminationReason = ReviewTerminationReason.parse(row.terminationReason);
    state = terminationReason;
  } else if (
    row.sessionStatus === "expired" ||
    (row.sessionStatus === "active" && (row.sessionIsLive === false || row.sessionIsLive === null))
  ) {
    state = "expired";
    terminationReason = "expired";
  } else if (row.sessionStatus === "released") {
    state = "cancelled";
    terminationReason = "cancelled";
  } else {
    state = "failed";
    terminationReason = "failed";
  }
  return {
    dispatchId: row.dispatchId,
    issueId: row.issueId,
    runnerId: row.runnerId,
    workSessionId: row.workSessionId,
    state,
    terminationReason,
    recommendation,
    reportId: row.reportId,
    agentId: row.agentId,
    baseSha: row.baseSha,
    headSha: row.headSha,
    reviewVisitId: row.reviewVisitId,
    requirementsRevisionId: row.requirementsRevisionId,
    mode: row.mode === null ? null : ReviewMode.parse(row.mode),
    checkIds: row.checkIds ?? [],
    catalogRevision: row.catalogRevision,
    queuedAt: row.queuedAt.toISOString(),
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
  };
}

const attemptColumns = {
  dispatchId: runnerDispatches.id,
  issueId: runnerDispatches.issueId,
  runnerId: runnerDispatches.runnerId,
  workSessionId: runnerDispatches.workSessionId,
  dispatchState: runnerDispatches.state,
  agentId: runnerDispatches.agentId,
  queuedAt: runnerDispatches.createdAt,
  acceptedAt: runnerDispatches.acceptedAt,
  endedAt: runnerDispatches.endedAt,
  sessionStatus: workSessions.status,
  sessionIsLive: sql<
    boolean | null
  >`${workSessions.id} is not null and ${workSessions.status} = 'active' and ${workSessions.leaseExpiresAt} > statement_timestamp()`,
  reportId: reviewReports.id,
  recommendation: reviewReports.recommendation,
  terminationReason: reviewAttemptTerminations.reason,
  baseSha: reviewAttemptContexts.baseSha,
  headSha: reviewAttemptContexts.headSha,
  reviewVisitId: reviewAttemptContexts.reviewVisitId,
  requirementsRevisionId: reviewAttemptContexts.requirementsRevisionId,
  mode: reviewAttemptContexts.mode,
  checkIds: reviewAttemptContexts.checkIds,
  catalogRevision: reviewAttemptContexts.catalogRevision,
};

function selectAttempts(tx: DbTransaction) {
  return tx
    .select(attemptColumns)
    .from(runnerDispatches)
    .leftJoin(workSessions, eq(workSessions.id, runnerDispatches.workSessionId))
    .leftJoin(reviewReports, eq(reviewReports.dispatchId, runnerDispatches.id))
    .leftJoin(
      reviewAttemptTerminations,
      eq(reviewAttemptTerminations.dispatchId, runnerDispatches.id),
    )
    .leftJoin(reviewAttemptContexts, eq(reviewAttemptContexts.dispatchId, runnerDispatches.id));
}

/** Every review-purpose Dispatch for one issue with its derived attempt state. */
export async function loadReviewAttempts(
  tx: DbTransaction,
  issueId: string,
): Promise<ReviewAttempt[]> {
  const rows = await selectAttempts(tx)
    .where(
      and(
        eq(runnerDispatches.issueId, issueId),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
      ),
    )
    .orderBy(desc(runnerDispatches.createdAt), desc(runnerDispatches.id));
  return rows.map(toReviewAttempt);
}

/**
 * The latest review-purpose Dispatch per issue in one bounded query; the
 * Review queue uses this instead of loading every historical attempt per row.
 */
export async function loadLatestReviewAttempts(
  tx: DbTransaction,
  issueIds: readonly string[],
): Promise<Map<string, ReviewAttempt>> {
  const ids = [...new Set(issueIds)].toSorted();
  const result = new Map<string, ReviewAttempt>();
  if (ids.length === 0) return result;
  const rows = await tx
    .selectDistinctOn([runnerDispatches.issueId], attemptColumns)
    .from(runnerDispatches)
    .leftJoin(workSessions, eq(workSessions.id, runnerDispatches.workSessionId))
    .leftJoin(reviewReports, eq(reviewReports.dispatchId, runnerDispatches.id))
    .leftJoin(
      reviewAttemptTerminations,
      eq(reviewAttemptTerminations.dispatchId, runnerDispatches.id),
    )
    .leftJoin(reviewAttemptContexts, eq(reviewAttemptContexts.dispatchId, runnerDispatches.id))
    .where(
      and(
        inArray(runnerDispatches.issueId, ids),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
      ),
    )
    .orderBy(runnerDispatches.issueId, desc(runnerDispatches.createdAt), desc(runnerDispatches.id));
  for (const row of rows) {
    result.set(row.issueId, toReviewAttempt(row));
  }
  return result;
}

/** Lost-reply reconciliation: the authenticated Runner asks what happened. */
export async function loadReviewReportStatus(
  tx: DbTransaction,
  dispatchId: string,
): Promise<ReviewReportStatus | undefined> {
  const [dispatch] = await tx
    .select({
      id: runnerDispatches.id,
      issueId: runnerDispatches.issueId,
      purpose: runnerDispatches.purpose,
    })
    .from(runnerDispatches)
    .where(eq(runnerDispatches.id, dispatchId))
    .limit(1);
  if (dispatch === undefined || dispatch.purpose !== WorkSessionPurpose.enum.review) {
    return undefined;
  }
  const attempts = await loadReviewAttempts(tx, dispatch.issueId);
  const attempt = attempts.find((item) => item.dispatchId === dispatchId);
  if (attempt === undefined) return undefined;
  const reports = await loadReviewReports(tx, dispatch.issueId);
  const report = reports.find((item) => item.dispatchId === dispatchId) ?? null;
  return {
    dispatchId,
    issueId: dispatch.issueId,
    state: attempt.state,
    terminationReason: attempt.terminationReason,
    report,
  };
}

/**
 * Record one terminal non-report reason for a review attempt. Returns false
 * when a report already exists or the reason was recorded by a racing path.
 */
export async function recordReviewTermination(
  tx: DbTransaction,
  input: {
    dispatchId: string;
    issueId: string;
    workSessionId: string | null;
    reason: ReviewTerminationReason;
  },
): Promise<boolean> {
  if (input.workSessionId !== null) {
    const [existingReport] = await tx
      .select({ id: reviewReports.id })
      .from(reviewReports)
      .where(eq(reviewReports.workSessionId, input.workSessionId))
      .limit(1);
    if (existingReport !== undefined) return false;
  }
  const [inserted] = await tx
    .insert(reviewAttemptTerminations)
    .values({
      id: randomUUID(),
      dispatchId: input.dispatchId,
      issueId: input.issueId,
      workSessionId: input.workSessionId,
      reason: input.reason,
      createdAt: sql`statement_timestamp()`,
    })
    .onConflictDoNothing()
    .returning({ id: reviewAttemptTerminations.id });
  return inserted !== undefined;
}

export async function loadTrustedCheckReport(
  tx: DbTransaction,
  dispatchId: string,
): Promise<ReviewCheckReportRow | undefined> {
  const [row] = await tx
    .select()
    .from(reviewCheckReports)
    .where(eq(reviewCheckReports.dispatchId, dispatchId))
    .limit(1);
  return row;
}
