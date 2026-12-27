import type { ReviewFinding, ReviewReport } from "@orrery/contract";

/** Stable report-local selection key for one finding. */
export function reviewFindingSelectionKey(reportId: string, findingId: string): string {
  return `${reportId}:${findingId}`;
}

/** Revision-relative location for a finding, when it names a path. */
export function reviewFindingLocation(finding: ReviewFinding): string | null {
  if (finding.path === undefined) return null;
  return finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
}

/**
 * Format one finding as editable markdown feedback for Send back (#412). The
 * quote uses the server-provided report-local link so independent reports
 * never collide on the same finding id.
 */
export function formatReviewFindingQuote(report: ReviewReport, finding: ReviewFinding): string {
  const location = reviewFindingLocation(finding);
  const heading =
    `Review finding [${finding.id}](${finding.link}) ` +
    `(${finding.severity}, ${report.reviewer.name}, visit ${report.snapshot.reviewVisitSequence})` +
    `${location === null ? "" : ` at ${location}`}:`;
  return [heading, finding.evidence, `Suggested action: ${finding.suggestedAction}`].join("\n");
}

/** Whether appending this quote keeps the editable feedback within the contract limit. */
export function reviewFindingQuoteFits(body: string, quote: string, maxLength: number): boolean {
  return appendReviewFindingQuote(body, quote).length <= maxLength;
}

/** Append a quote once while preserving the human's editable feedback. */
export function appendReviewFindingQuote(body: string, quote: string): string {
  if (body.includes(quote)) return body;
  const trimmed = body.replace(/\s+$/u, "");
  return trimmed === "" ? quote : `${trimmed}\n\n${quote}`;
}

/** Remove an unedited quote block; human-edited text is preserved. */
export function removeReviewFindingQuote(body: string, quote: string): string {
  const index = body.indexOf(quote);
  if (index === -1) return body;
  const before = body.slice(0, index).replace(/\s+$/u, "");
  const after = body.slice(index + quote.length).replace(/^\s+/u, "");
  if (before === "") return after;
  if (after === "") return before;
  return `${before}\n\n${after}`;
}

/** Add or remove one finding's generated quote block from the feedback draft. */
export function toggleReviewFindingQuote(
  body: string,
  report: ReviewReport,
  finding: ReviewFinding,
  include: boolean,
): string {
  const quote = formatReviewFindingQuote(report, finding);
  if (include && body.includes(finding.link)) return body;
  return include ? appendReviewFindingQuote(body, quote) : removeReviewFindingQuote(body, quote);
}
