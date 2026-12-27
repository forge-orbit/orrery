import { z } from "zod";
import { Timestamp } from "./common.ts";
import { ReviewMode } from "./review.ts";
import {
  ReviewCheckId,
  ReviewCheckOutcome,
  ReviewCheckRunSummary,
  Sha256Hex,
} from "./runners.ts";

/**
 * Durable delegated-review reports (#401, #410).
 *
 * A report is one immutable publication of a live Review attempt. The reviewer
 * supplies its assessment (recommendation, summary, limitations and findings).
 * Runner-observed check outcomes arrive separately through the trusted Runner
 * host channel and are frozen into the report at publication, so the report
 * never confuses an agent statement with an observed test result.
 */

export const MAX_REVIEW_SUMMARY_LENGTH = 8_000;
export const MAX_REVIEW_LIMITATIONS = 20;
export const MAX_REVIEW_LIMITATION_LENGTH = 500;
export const MAX_REVIEW_FINDINGS = 50;
export const MAX_REVIEW_FINDING_EVIDENCE_LENGTH = 4_000;
export const MAX_REVIEW_FINDING_ACTION_LENGTH = 4_000;
export const MAX_REVIEW_FINDING_PATH_LENGTH = 1_000;
export const MAX_REVIEW_CHECKS = 32;

/** The three advisory recommendations a report may carry. */
export const ReviewRecommendation = z
  .enum(["recommend_approval", "request_changes", "inconclusive"])
  .meta({ id: "ReviewRecommendation" });
export type ReviewRecommendation = z.infer<typeof ReviewRecommendation>;

/** Severity of one reviewer finding. */
export const ReviewFindingSeverity = z
  .enum(["blocker", "major", "minor", "info"])
  .meta({ id: "ReviewFindingSeverity" });
export type ReviewFindingSeverity = z.infer<typeof ReviewFindingSeverity>;

/** Stable report-local key for one finding; used for its anchor link. */
export const ReviewFindingId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "Use a lowercase slug finding id")
  .meta({ id: "ReviewFindingId" });
export type ReviewFindingId = z.infer<typeof ReviewFindingId>;

/** A path relative to the pinned head tree, never an absolute host path. */
export const ReviewFindingPath = z
  .string()
  .trim()
  .min(1)
  .max(MAX_REVIEW_FINDING_PATH_LENGTH)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.split("/").includes("..") &&
      !value.split("/").includes("."),
    { message: "Use a revision-relative path without host traversal." },
  )
  .meta({ id: "ReviewFindingPath" });
export type ReviewFindingPath = z.infer<typeof ReviewFindingPath>;

export const ReviewLimitation = z
  .string()
  .trim()
  .min(1)
  .max(MAX_REVIEW_LIMITATION_LENGTH)
  .meta({ id: "ReviewLimitation" });
export type ReviewLimitation = z.infer<typeof ReviewLimitation>;

const ReviewFindingFields = {
  id: ReviewFindingId,
  severity: ReviewFindingSeverity,
  evidence: z.string().trim().min(1).max(MAX_REVIEW_FINDING_EVIDENCE_LENGTH),
  suggestedAction: z.string().trim().min(1).max(MAX_REVIEW_FINDING_ACTION_LENGTH),
  path: ReviewFindingPath.optional(),
  line: z.int().positive().optional(),
};

/** Reviewer-submitted finding; the link is derived by the server. */
export const ReviewFindingInput = z
  .object(ReviewFindingFields)
  .refine((finding) => finding.line === undefined || finding.path !== undefined, {
    message: "A finding line requires its revision-relative path.",
    path: ["line"],
  })
  .meta({ id: "ReviewFindingInput" });
export type ReviewFindingInput = z.infer<typeof ReviewFindingInput>;

/** Stable element id for one finding, unique across independent reports. */
export function reviewFindingAnchor(reportId: string, findingId: string): string {
  return `review-${reportId}-finding-${findingId}`;
}

/** Stable link within one report; namespaced by report id for multi-report pages. */
export function reviewFindingLink(reportId: string, findingId: string): string {
  return `#${reviewFindingAnchor(reportId, findingId)}`;
}

/** Stable element id for one report; lets the Review queue link to its history card. */
export function reviewReportAnchor(reportId: string): string {
  return `review-report-${reportId}`;
}

/** Stored finding with its stable report-local anchor link. */
export const ReviewFinding = z
  .object({
    ...ReviewFindingFields,
    /** Stable link within this report: `#review-<reportId>-finding-<id>`. */
    link: z.string().min(1).max(200),
  })
  .meta({ id: "ReviewFinding" });
export type ReviewFinding = z.infer<typeof ReviewFinding>;

const reportContentFields = {
  recommendation: ReviewRecommendation,
  summary: z.string().trim().min(1).max(MAX_REVIEW_SUMMARY_LENGTH),
  limitations: z.array(ReviewLimitation).max(MAX_REVIEW_LIMITATIONS),
  findings: z.array(ReviewFindingInput).max(MAX_REVIEW_FINDINGS),
};

type ReportContentLike = {
  recommendation: ReviewRecommendation;
  limitations: readonly string[];
  findings: readonly ReviewFindingInput[];
};

/** Recommendation/finding/limitation invariants shared by REST and MCP. */
function refineReportContent(value: ReportContentLike, ctx: z.RefinementCtx): void {
  const ids = new Set<string>();
  for (const [index, finding] of value.findings.entries()) {
    if (ids.has(finding.id)) {
      ctx.addIssue({
        code: "custom",
        message: `Finding id '${finding.id}' is duplicated.`,
        path: ["findings", index, "id"],
      });
    }
    ids.add(finding.id);
  }
  if (value.recommendation === "request_changes" && value.findings.length === 0) {
    ctx.addIssue({
      code: "custom",
      message: "Request changes requires at least one actionable finding.",
      path: ["findings"],
    });
  }
  if (value.recommendation === "inconclusive" && value.limitations.length === 0) {
    ctx.addIssue({
      code: "custom",
      message: "Inconclusive requires at least one limitation explaining the missing evidence.",
      path: ["limitations"],
    });
  }
  if (
    value.recommendation === "recommend_approval" &&
    value.findings.some((finding) => finding.severity === "blocker")
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Recommend approval cannot carry a blocker finding.",
      path: ["recommendation"],
    });
  }
}

/** The reviewer's assessment content, independent of transport. */
export const ReviewReportSubmission = z
  .object(reportContentFields)
  .superRefine(refineReportContent)
  .meta({ id: "ReviewReportSubmission" });
export type ReviewReportSubmission = z.infer<typeof ReviewReportSubmission>;

/** REST body for report publication; an optional session id fences a delayed retry. */
export const SubmitReviewReportBody = z
  .object({
    ...reportContentFields,
    sessionId: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine(refineReportContent)
  .meta({ id: "SubmitReviewReportBody" });
export type SubmitReviewReportBody = z.infer<typeof SubmitReviewReportBody>;

/** MCP input for report publication. */
export const SubmitReviewReportInput = z
  .object({
    issueId: z.string().trim().min(1).max(200),
    ...reportContentFields,
    sessionId: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine(refineReportContent)
  .meta({ id: "SubmitReviewReportInput" });
export type SubmitReviewReportInput = z.infer<typeof SubmitReviewReportInput>;

/** Exact Git object id pinned by a review attempt (SHA-1 or SHA-256 commit id). */
export const ReviewReportCommit = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
  .meta({ id: "ReviewReportCommit" });
export type ReviewReportCommit = z.infer<typeof ReviewReportCommit>;

/** Immutable snapshot of what the report assessed. */
export const ReviewReportSnapshot = z
  .object({
    baseSha: ReviewReportCommit,
    headSha: ReviewReportCommit,
    reviewVisitId: z.string(),
    reviewVisitSequence: z.int().positive(),
    requirementsRevisionId: z.string(),
    requirementsRevision: z.int().positive(),
    requirementsTitle: z.string(),
    requirementsBody: z.string(),
    discussionCutoffAt: Timestamp,
  })
  .meta({ id: "ReviewReportSnapshot" });
export type ReviewReportSnapshot = z.infer<typeof ReviewReportSnapshot>;

/** Identity and actual execution surface of the reviewer. */
export const ReviewReportReviewer = z
  .object({
    agentId: z.string(),
    name: z.string(),
    harness: z.string().nullable(),
    model: z.string().nullable(),
  })
  .meta({ id: "ReviewReportReviewer" });
export type ReviewReportReviewer = z.infer<typeof ReviewReportReviewer>;

/**
 * One durable review report. `observedChecks` are trusted runner-observed
 * outcomes; summary, limitations and findings are reviewer statements. Raw
 * logs, credentials and owner-only output never appear here.
 */
export const ReviewReport = z
  .object({
    id: z.string(),
    issueId: z.string(),
    dispatchId: z.string(),
    workSessionId: z.string(),
    snapshot: ReviewReportSnapshot,
    mode: ReviewMode,
    /** Exact owner-approved check ids selected for this attempt (#417). */
    checkIds: z.array(ReviewCheckId).max(MAX_REVIEW_CHECKS).default([]),
    recommendation: ReviewRecommendation,
    summary: z.string(),
    limitations: z.array(z.string()),
    findings: z.array(ReviewFinding),
    reviewer: ReviewReportReviewer,
    observedChecks: z.array(ReviewCheckOutcome),
    /** Bounded isolation/limits metadata of the trusted check run (#416/#417). */
    observedCheckRun: ReviewCheckRunSummary.nullable().default(null),
    runnerChecksReported: z.boolean(),
    /** True for inspection, where repository tests are never executed. */
    testsNotRun: z.boolean(),
    /** Explicit gaps the reader must see when judging coverage. */
    missingContent: z.array(z.string()),
    submittedAt: Timestamp,
  })
  .meta({ id: "ReviewReport" });
export type ReviewReport = z.infer<typeof ReviewReport>;

export const ReviewReportsResponse = z
  .array(ReviewReport)
  .meta({ id: "ReviewReportsResponse" });
export type ReviewReportsResponse = z.infer<typeof ReviewReportsResponse>;

export const ReviewTerminationReason = z
  .enum(["failed", "cancelled", "expired"])
  .meta({ id: "ReviewTerminationReason" });
export type ReviewTerminationReason = z.infer<typeof ReviewTerminationReason>;

/**
 * Attempt display state. `reported` is separate from the terminal non-report
 * states; an inconclusive report is still a reported attempt, never a failure.
 */
export const ReviewAttemptState = z
  .enum(["queued", "running", "failed", "cancelled", "expired", "uncertain", "reported"])
  .meta({ id: "ReviewAttemptState" });
export type ReviewAttemptState = z.infer<typeof ReviewAttemptState>;

export const ReviewAttempt = z
  .object({
    dispatchId: z.string(),
    issueId: z.string(),
    /** Runner bound to the review attempt; needed to link live progress (#414). */
    runnerId: z.string(),
    workSessionId: z.string().nullable(),
    state: ReviewAttemptState,
    terminationReason: ReviewTerminationReason.nullable(),
    recommendation: ReviewRecommendation.nullable(),
    reportId: z.string().nullable(),
    agentId: z.string(),
    baseSha: ReviewReportCommit.nullable(),
    headSha: ReviewReportCommit.nullable(),
    reviewVisitId: z.string().nullable(),
    requirementsRevisionId: z.string().nullable(),
    mode: ReviewMode.nullable(),
    /** Exact selected check ids for a verify attempt; empty for inspection (#417). */
    checkIds: z.array(ReviewCheckId).max(MAX_REVIEW_CHECKS).default([]),
    /** Opaque approved catalog revision frozen for a verify attempt (#417). */
    catalogRevision: Sha256Hex.nullable().default(null),
    queuedAt: Timestamp,
    acceptedAt: Timestamp.nullable(),
    endedAt: Timestamp.nullable(),
  })
  .meta({ id: "ReviewAttempt" });
export type ReviewAttempt = z.infer<typeof ReviewAttempt>;

export const ReviewAttemptsResponse = z
  .array(ReviewAttempt)
  .meta({ id: "ReviewAttemptsResponse" });
export type ReviewAttemptsResponse = z.infer<typeof ReviewAttemptsResponse>;

/** Authenticated runner status for reconciling a lost report-stable reply. */
export const ReviewReportStatus = z
  .object({
    dispatchId: z.string(),
    issueId: z.string(),
    state: ReviewAttemptState,
    terminationReason: ReviewTerminationReason.nullable(),
    report: ReviewReport.nullable(),
  })
  .meta({ id: "ReviewReportStatus" });
export type ReviewReportStatus = z.infer<typeof ReviewReportStatus>;

/** Trusted runner component's observed check report, distinct from the reviewer. */
export const ReviewRunnerCheckReportRequest = z
  .object({
    checks: z
      .array(ReviewCheckOutcome)
      .max(MAX_REVIEW_CHECKS)
      .refine((checks) => new Set(checks.map((check) => check.id)).size === checks.length, {
        message: "Each check id must appear once.",
      }),
    /** Isolation backend, effective limits and export size observed by the Runner. */
    run: ReviewCheckRunSummary.optional(),
  })
  .meta({ id: "ReviewRunnerCheckReportRequest" });
export type ReviewRunnerCheckReportRequest = z.infer<
  typeof ReviewRunnerCheckReportRequest
>;

export const ReviewRunnerCheckReport = z
  .object({
    dispatchId: z.string(),
    issueId: z.string(),
    runnerId: z.string(),
    reportedAt: Timestamp,
    checks: z.array(ReviewCheckOutcome),
    run: ReviewCheckRunSummary.nullable().default(null),
  })
  .meta({ id: "ReviewRunnerCheckReport" });
export type ReviewRunnerCheckReport = z.infer<typeof ReviewRunnerCheckReport>;

export const REVIEW_RECOMMENDATION_LABELS: Record<ReviewRecommendation, string> = {
  recommend_approval: "Recommend approval",
  request_changes: "Request changes",
  inconclusive: "Inconclusive",
};

export function reviewRecommendationLabel(recommendation: ReviewRecommendation): string {
  return REVIEW_RECOMMENDATION_LABELS[recommendation];
}

export interface ReviewReportCoverage {
  mode: ReviewMode;
  runnerChecksReported: boolean;
  observedChecks: readonly ReviewCheckOutcome[];
}

/**
 * Disclose what the report does not cover. Inspection never runs tests; a
 * verification attempt without runner-observed checks or with skipped/unrun
 * checks says so instead of implying coverage.
 */
export function missingReviewContent(coverage: ReviewReportCoverage): string[] {
  const missing: string[] = [];
  if (coverage.mode === "inspect") {
    missing.push("Tests not run: inspection mode does not execute repository code.");
  } else if (!coverage.runnerChecksReported || coverage.observedChecks.length === 0) {
    missing.push("No runner-observed check results were reported.");
  }
  if (coverage.mode === "verify") {
    const notRun = coverage.observedChecks.filter(
      (check) => check.status === "skipped" || check.status === "unrun",
    ).length;
    if (notRun > 0) {
      missing.push(
        `${notRun} runner-observed check${notRun === 1 ? "" : "s"} did not run.`,
      );
    }
  }
  return missing;
}

export function summarizeObservedChecks(checks: readonly ReviewCheckOutcome[]): string {
  if (checks.length === 0) return "none";
  const count = (status: ReviewCheckOutcome["status"]) =>
    checks.filter((check) => check.status === status).length;
  const parts: string[] = [];
  for (const status of ["passed", "failed", "skipped", "unrun"] as const) {
    const n = count(status);
    if (n > 0) parts.push(`${n} ${status}`);
  }
  return parts.join(", ");
}

/**
 * Metadata-only notification text. It labels the reviewer assessment as the
 * agent's statement, names the runner-observed check summary and discloses
 * missing coverage without copying report bodies or raw output.
 */
export function reviewReportNotificationSummary(
  report: Pick<
    ReviewReport,
    | "recommendation"
    | "findings"
    | "limitations"
    | "reviewer"
    | "mode"
    | "observedChecks"
    | "runnerChecksReported"
    | "missingContent"
  >,
): string {
  const label = reviewRecommendationLabel(report.recommendation);
  const findings = report.findings.length;
  const reviewerParts = [`reviewer ${report.reviewer.name}`];
  const surface = [report.reviewer.harness, report.reviewer.model].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  if (surface.length > 0) reviewerParts.push(`(${surface.join(" / ")})`);
  const observed =
    report.mode === "inspect"
      ? "Tests not run (inspection)."
      : report.observedChecks.length === 0
        ? "No runner-observed checks reported."
        : `Runner-observed checks: ${summarizeObservedChecks(report.observedChecks)}.`;
  const missing = report.missingContent.filter(
    (item) =>
      item !== "Tests not run: inspection mode does not execute repository code." &&
      item !== "No runner-observed check results were reported." &&
      !item.endsWith(" did not run."),
  );
  const missingText = missing.length > 0 ? ` Missing: ${missing.join(" ")}` : "";
  const limitationsText =
    report.limitations.length > 0
      ? ` Reviewer disclosed ${report.limitations.length} limitation${report.limitations.length === 1 ? "" : "s"}.`
      : "";
  return (
    `Reviewer assessment: ${label} — ${findings} finding${findings === 1 ? "" : "s"}; ` +
    `${reviewerParts.join(" ")}. ${observed}${limitationsText}${missingText}`
  ).slice(0, 500);
}
