import {
  hasOpposingReviewRecommendations,
  type IssueReviewStatus,
  type ReviewFreshnessReason,
  type ReviewQueueEvidence,
  type ReviewQueueRecommendation,
  type ReviewReport,
  type ReviewReportAssessment,
  type ReviewReportFreshness,
  type ReviewStatusComparison,
  type ReviewStatusOpenVisit,
} from "@orrery/contract";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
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
import {
  loadLatestReviewAttempts,
  loadReviewAttempts,
  loadReviewReports,
} from "./review-reports.ts";

export interface ReviewFreshnessContext {
  openVisitId: string | null;
  /** The issue's latest requirements revision at read time (not the visit entry snapshot). */
  currentRequirementsRevisionId: string;
  currentComparison: { baseSha: string; headSha: string } | null;
  newerCommentCounts: ReadonlyMap<string, number>;
}

/** Minimal report facts needed for freshness; full report bodies stay out. */
export interface ReviewFreshnessReport {
  id: string;
  snapshot: Pick<
    ReviewReport["snapshot"],
    "reviewVisitId" | "requirementsRevisionId" | "baseSha" | "headSha"
  >;
}

/**
 * Derive one report's freshness. Visit, comparison and requirements decide
 * currency; comments after the report's frozen cutoff are a separate advisory
 * flag and never make a report outdated. An unavailable local commit is not
 * part of this assessment: it only blocks a later rerun preflight.
 */
export function deriveReviewReportFreshness(
  report: ReviewFreshnessReport,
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

async function loadCurrentComparisons(
  tx: DbTransaction,
  openVisitByIssue: ReadonlyMap<string, string>,
): Promise<Map<string, ReviewStatusComparison>> {
  const result = new Map<string, ReviewStatusComparison>();
  const issueIds = [...openVisitByIssue.keys()].toSorted();
  if (issueIds.length === 0) return result;
  const visitIds = [...new Set(openVisitByIssue.values())].toSorted();

  // A confirmed comparison is the most explicit human selection in the open
  // visit. Failed or pending preflights never select a comparison, so a local
  // missing object cannot rewrite report freshness.
  const confirmations = await tx
    .selectDistinctOn([reviewPreflightConfirmations.issueId], {
      issueId: reviewPreflightConfirmations.issueId,
      reviewVisitId: reviewPreflightConfirmations.reviewVisitId,
      baseSha: reviewPreflightConfirmations.baseCommit,
      headSha: reviewPreflightConfirmations.headCommit,
    })
    .from(reviewPreflightConfirmations)
    .where(
      and(
        inArray(reviewPreflightConfirmations.issueId, issueIds),
        inArray(reviewPreflightConfirmations.reviewVisitId, visitIds),
      ),
    )
    .orderBy(
      reviewPreflightConfirmations.issueId,
      desc(reviewPreflightConfirmations.createdAt),
      desc(reviewPreflightConfirmations.id),
    );
  for (const row of confirmations) {
    if (openVisitByIssue.get(row.issueId) !== row.reviewVisitId) continue;
    result.set(row.issueId, {
      baseSha: row.baseSha,
      headSha: row.headSha,
      source: "confirmation",
    });
  }

  const attempts = await tx
    .selectDistinctOn([reviewAttemptContexts.issueId], {
      issueId: reviewAttemptContexts.issueId,
      reviewVisitId: reviewAttemptContexts.reviewVisitId,
      baseSha: reviewAttemptContexts.baseSha,
      headSha: reviewAttemptContexts.headSha,
    })
    .from(reviewAttemptContexts)
    .innerJoin(runnerDispatches, eq(runnerDispatches.id, reviewAttemptContexts.dispatchId))
    .where(
      and(
        inArray(reviewAttemptContexts.issueId, issueIds),
        inArray(reviewAttemptContexts.reviewVisitId, visitIds),
      ),
    )
    .orderBy(
      reviewAttemptContexts.issueId,
      desc(runnerDispatches.createdAt),
      desc(runnerDispatches.id),
    );
  for (const row of attempts) {
    if (result.has(row.issueId)) continue;
    if (openVisitByIssue.get(row.issueId) !== row.reviewVisitId) continue;
    result.set(row.issueId, {
      baseSha: row.baseSha,
      headSha: row.headSha,
      source: "attempt",
    });
  }

  const handoffs = await tx
    .selectDistinctOn([issueReviewVisits.issueId], {
      issueId: issueReviewVisits.issueId,
      visitId: issueReviewVisits.id,
      baseSha: issueReviewHandoffs.baseCommit,
      headSha: issueReviewHandoffs.headCommit,
    })
    .from(issueReviewHandoffs)
    .innerJoin(issueReviewVisits, eq(issueReviewVisits.id, issueReviewHandoffs.visitId))
    .where(
      and(
        inArray(issueReviewHandoffs.visitId, visitIds),
        eq(issueReviewHandoffs.state, "captured"),
        isNotNull(issueReviewHandoffs.baseCommit),
        isNotNull(issueReviewHandoffs.headCommit),
      ),
    )
    .orderBy(
      issueReviewVisits.issueId,
      desc(issueReviewHandoffs.createdAt),
      desc(issueReviewHandoffs.id),
    );
  for (const row of handoffs) {
    if (result.has(row.issueId)) continue;
    if (openVisitByIssue.get(row.issueId) !== row.visitId) continue;
    if (row.baseSha === null || row.headSha === null) continue;
    result.set(row.issueId, {
      baseSha: row.baseSha,
      headSha: row.headSha,
      source: "handoff",
    });
  }
  return result;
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

  const openVisitByIssue = new Map<string, string>();
  if (openVisitRow !== undefined) openVisitByIssue.set(issueId, openVisitRow.id);
  const currentComparison =
    (await loadCurrentComparisons(tx, openVisitByIssue)).get(issueId) ?? null;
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

function emptyQueueEvidence(): ReviewQueueEvidence {
  return { latestAttempt: null, currentRecommendations: [], reviewersDisagree: false };
}

interface QueueReportFacts {
  reportId: string;
  recommendation: ReviewQueueRecommendation["recommendation"];
  freshness: ReviewReportFreshness;
}

/**
 * Load compact Review queue evidence for many issues in a bounded set of
 * batched queries: the latest attempt per issue and only the report id,
 * recommendation and freshness facts needed to derive current advice. Full
 * report bodies and findings never load, and the freshness/disagreement rules
 * are the exact #413 derivation shared with the issue review-status read.
 */
export async function loadReviewQueueEvidence(
  tx: DbTransaction,
  issueIds: readonly string[],
): Promise<Map<string, ReviewQueueEvidence>> {
  const ids = [...new Set(issueIds)].toSorted();
  const result = new Map<string, ReviewQueueEvidence>(
    ids.map((issueId) => [issueId, emptyQueueEvidence()]),
  );
  if (ids.length === 0) return result;

  const latestAttempts = await loadLatestReviewAttempts(tx, ids);
  for (const [issueId, attempt] of latestAttempts) {
    const evidence = result.get(issueId);
    if (evidence !== undefined) evidence.latestAttempt = attempt;
  }

  const revisions = await tx
    .selectDistinctOn([issueRequirementsRevisions.issueId], {
      issueId: issueRequirementsRevisions.issueId,
      id: issueRequirementsRevisions.id,
    })
    .from(issueRequirementsRevisions)
    .where(inArray(issueRequirementsRevisions.issueId, ids))
    .orderBy(issueRequirementsRevisions.issueId, desc(issueRequirementsRevisions.revision));
  const revisionByIssue = new Map(revisions.map((row) => [row.issueId, row.id]));

  const openVisits = await tx
    .select({ issueId: issueReviewVisits.issueId, id: issueReviewVisits.id })
    .from(issueReviewVisits)
    .where(and(inArray(issueReviewVisits.issueId, ids), isNull(issueReviewVisits.exitedAt)));
  const openVisitByIssue = new Map(openVisits.map((row) => [row.issueId, row.id]));
  if (openVisitByIssue.size === 0) return result;

  const comparisons = await loadCurrentComparisons(tx, openVisitByIssue);
  const reportRows = await tx
    .select({
      id: reviewReports.id,
      issueId: reviewReports.issueId,
      recommendation: reviewReports.recommendation,
      reviewVisitId: reviewReports.reviewVisitId,
      requirementsRevisionId: reviewReports.requirementsRevisionId,
      baseSha: reviewReports.baseSha,
      headSha: reviewReports.headSha,
    })
    .from(reviewReports)
    .where(
      and(
        inArray(reviewReports.issueId, ids),
        inArray(reviewReports.reviewVisitId, [...openVisitByIssue.values()]),
      ),
    )
    .orderBy(desc(reviewReports.submittedAt), desc(reviewReports.id));

  const factsByIssue = new Map<string, QueueReportFacts[]>();
  for (const row of reportRows) {
    const openVisitId = openVisitByIssue.get(row.issueId);
    const revisionId = revisionByIssue.get(row.issueId);
    if (openVisitId === undefined || revisionId === undefined) continue;
    const comparison = comparisons.get(row.issueId) ?? null;
    const freshness = deriveReviewReportFreshness(
      {
        id: row.id,
        snapshot: {
          reviewVisitId: row.reviewVisitId,
          requirementsRevisionId: row.requirementsRevisionId,
          baseSha: row.baseSha,
          headSha: row.headSha,
        },
      },
      {
        openVisitId,
        currentRequirementsRevisionId: revisionId,
        currentComparison:
          comparison === null ? null : { baseSha: comparison.baseSha, headSha: comparison.headSha },
        newerCommentCounts: new Map(),
      },
    );
    const facts = factsByIssue.get(row.issueId) ?? [];
    facts.push({ reportId: row.id, recommendation: row.recommendation, freshness });
    factsByIssue.set(row.issueId, facts);
  }

  for (const [issueId, facts] of factsByIssue) {
    const evidence = result.get(issueId);
    if (evidence === undefined) continue;
    evidence.currentRecommendations = facts
      .filter((fact) => fact.freshness.state === "current")
      .map((fact) => ({ reportId: fact.reportId, recommendation: fact.recommendation }));
    evidence.reviewersDisagree = hasOpposingReviewRecommendations(
      facts.map((fact) => ({
        report: { recommendation: fact.recommendation },
        freshness: fact.freshness,
      })),
    );
  }
  return result;
}
