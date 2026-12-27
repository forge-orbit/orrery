import {
  hasOpposingReviewRecommendations,
  type IssueReviewStatus,
  type ReviewFreshnessReason,
  type ReviewReport,
  type ReviewReportAssessment,
  type ReviewReportFreshness,
  type ReviewStatusComparison,
  type ReviewStatusOpenVisit,
} from "@orrery/contract";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  issueComments,
  issueRequirementsRevisions,
  issueReviewHandoffs,
  issueReviewVisits,
  reviewAttemptContexts,
  reviewPreflightConfirmations,
  reviewReports,
  runnerDispatches,
} from "../../db/schema.ts";
import type { DbTransaction } from "../../platform/db.ts";
import { loadReviewAttempts, loadReviewReports } from "./review-reports.ts";

export interface ReviewFreshnessContext {
  openVisitId: string | null;
  /** The issue's latest requirements revision at read time (not the visit entry snapshot). */
  currentRequirementsRevisionId: string;
  currentComparison: { baseSha: string; headSha: string } | null;
  newerCommentCounts: ReadonlyMap<string, number>;
}

/**
 * Derive one report's freshness. Visit, comparison and requirements decide
 * currency; comments after the report's frozen cutoff are a separate advisory
 * flag and never make a report outdated. An unavailable local commit is not
 * part of this assessment: it only blocks a later rerun preflight.
 */
export function deriveReviewReportFreshness(
  report: ReviewReport,
  context: ReviewFreshnessContext,
): ReviewReportFreshness {
  const sameVisit =
    context.openVisitId !== null && report.snapshot.reviewVisitId === context.openVisitId;
  const comparisonChanged =
    context.currentComparison !== null &&
    (report.snapshot.baseSha !== context.currentComparison.baseSha ||
      report.snapshot.headSha !== context.currentComparison.headSha);
  const requirementsChanged =
    report.snapshot.requirementsRevisionId !== context.currentRequirementsRevisionId;
  const newerCommentCount = context.newerCommentCounts.get(report.id) ?? 0;

  let state: ReviewReportFreshness["state"];
  let reasons: ReviewFreshnessReason[];
  if (!sameVisit) {
    state = "historical";
    reasons = ["earlier_visit"];
  } else if (comparisonChanged || requirementsChanged) {
    state = "outdated";
    reasons = [];
    if (comparisonChanged) reasons.push("comparison_changed");
    if (requirementsChanged) reasons.push("requirements_changed");
  } else {
    state = "current";
    reasons = [];
  }

  return {
    state,
    reasons,
    sameVisit,
    comparisonChanged,
    requirementsChanged,
    newerDiscussion: newerCommentCount > 0,
    newerCommentCount,
  };
}

async function loadCurrentComparison(
  tx: DbTransaction,
  issueId: string,
  openVisitId: string | null,
): Promise<ReviewStatusComparison | null> {
  if (openVisitId === null) return null;

  // A confirmed comparison is the most explicit human selection in the open
  // visit. Failed or pending preflights never select a comparison, so a local
  // missing object cannot rewrite report freshness.
  const [confirmation] = await tx
    .select({
      baseSha: reviewPreflightConfirmations.baseCommit,
      headSha: reviewPreflightConfirmations.headCommit,
    })
    .from(reviewPreflightConfirmations)
    .where(
      and(
        eq(reviewPreflightConfirmations.issueId, issueId),
        eq(reviewPreflightConfirmations.reviewVisitId, openVisitId),
      ),
    )
    .orderBy(desc(reviewPreflightConfirmations.createdAt), desc(reviewPreflightConfirmations.id))
    .limit(1);
  if (confirmation !== undefined) {
    return { ...confirmation, source: "confirmation" };
  }

  const [attempt] = await tx
    .select({
      baseSha: reviewAttemptContexts.baseSha,
      headSha: reviewAttemptContexts.headSha,
    })
    .from(reviewAttemptContexts)
    .innerJoin(runnerDispatches, eq(runnerDispatches.id, reviewAttemptContexts.dispatchId))
    .where(
      and(
        eq(reviewAttemptContexts.issueId, issueId),
        eq(reviewAttemptContexts.reviewVisitId, openVisitId),
      ),
    )
    .orderBy(desc(runnerDispatches.createdAt), desc(runnerDispatches.id))
    .limit(1);
  if (attempt !== undefined) {
    return { ...attempt, source: "attempt" };
  }

  const [handoff] = await tx
    .select({
      baseSha: issueReviewHandoffs.baseCommit,
      headSha: issueReviewHandoffs.headCommit,
    })
    .from(issueReviewHandoffs)
    .where(
      and(eq(issueReviewHandoffs.visitId, openVisitId), eq(issueReviewHandoffs.state, "captured")),
    )
    .orderBy(desc(issueReviewHandoffs.createdAt), desc(issueReviewHandoffs.id))
    .limit(1);
  if (handoff?.baseSha != null && handoff.headSha != null) {
    return {
      baseSha: handoff.baseSha,
      headSha: handoff.headSha,
      source: "handoff",
    };
  }
  return null;
}

async function loadNewerCommentCounts(
  tx: DbTransaction,
  issueId: string,
): Promise<Map<string, number>> {
  // Compare stored timestamps in SQL; round-tripping a timestamptz through JS
  // truncates microseconds and could misclassify a boundary comment.
  const rows = await tx
    .select({
      reportId: reviewReports.id,
      newerCommentCount: sql<number>`count(${issueComments.id}) filter (where ${issueComments.createdAt} > ${reviewReports.discussionCutoffAt})::int`,
    })
    .from(reviewReports)
    .leftJoin(issueComments, eq(issueComments.issueId, reviewReports.issueId))
    .where(eq(reviewReports.issueId, issueId))
    .groupBy(reviewReports.id);
  return new Map(rows.map((row) => [row.reportId, row.newerCommentCount]));
}

/**
 * Load the complete derived review status for one issue. Exported through the
 * work-sessions feature index so #414 can build Review queue summaries from
 * the exact same rules without re-implementing freshness.
 */
export async function loadIssueReviewStatus(
  tx: DbTransaction,
  issueId: string,
): Promise<IssueReviewStatus> {
  const [currentRevision] = await tx
    .select({
      id: issueRequirementsRevisions.id,
      revision: issueRequirementsRevisions.revision,
    })
    .from(issueRequirementsRevisions)
    .where(eq(issueRequirementsRevisions.issueId, issueId))
    .orderBy(desc(issueRequirementsRevisions.revision))
    .limit(1);
  if (currentRevision === undefined) {
    throw new Error(`issue ${issueId} has no requirements revision`);
  }

  const [openVisitRow] = await tx
    .select({
      id: issueReviewVisits.id,
      sequence: issueReviewVisits.sequence,
      requirementsRevisionId: issueReviewVisits.requirementsRevisionId,
      discussionBoundaryAt: issueReviewVisits.discussionBoundaryAt,
    })
    .from(issueReviewVisits)
    .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)))
    .limit(1);
  const openVisit: ReviewStatusOpenVisit | null =
    openVisitRow === undefined
      ? null
      : {
          id: openVisitRow.id,
          sequence: openVisitRow.sequence,
          requirementsRevisionId: openVisitRow.requirementsRevisionId,
          discussionBoundary: openVisitRow.discussionBoundaryAt.toISOString(),
        };

  const currentComparison = await loadCurrentComparison(tx, issueId, openVisitRow?.id ?? null);
  const reports = await loadReviewReports(tx, issueId);
  const newerCommentCounts = await loadNewerCommentCounts(tx, issueId);
  const context: ReviewFreshnessContext = {
    openVisitId: openVisitRow?.id ?? null,
    currentRequirementsRevisionId: currentRevision.id,
    currentComparison:
      currentComparison === null
        ? null
        : { baseSha: currentComparison.baseSha, headSha: currentComparison.headSha },
    newerCommentCounts,
  };
  const assessments: ReviewReportAssessment[] = reports.map((report) => ({
    report,
    freshness: deriveReviewReportFreshness(report, context),
  }));
  const attempts = await loadReviewAttempts(tx, issueId);
  return {
    issueId,
    currentRequirements: { id: currentRevision.id, revision: currentRevision.revision },
    openVisit,
    currentComparison,
    reports: assessments,
    latestAttempt: attempts[0] ?? null,
    reviewersDisagree: hasOpposingReviewRecommendations(assessments),
  };
}
