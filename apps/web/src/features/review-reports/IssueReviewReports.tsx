import { Stack } from "@astryxdesign/core/Stack";
import { useQuery } from "@tanstack/react-query";
import { reviewReportsQuery } from "./queries.ts";
import { ReviewReportView } from "./ReviewReportView.tsx";

export interface IssueReviewReportsProps {
  issueId: string;
  /** Poll while the issue is in Review so a published report appears live. */
  live?: boolean | undefined;
}

/**
 * #411: render the durable reports published for this issue using the #410
 * report view. Freshness, historical-visit grouping and disagreement notes are
 * added by #413 without changing the report view itself.
 */
export function IssueReviewReports({ issueId, live = false }: IssueReviewReportsProps) {
  const reports = useQuery(reviewReportsQuery(issueId, live));
  if (reports.isPending || reports.isError || reports.data === undefined) return null;
  if (reports.data.length === 0) return null;
  return (
    <Stack gap={3} data-issue-review-reports="">
      {reports.data.map((report) => (
        <ReviewReportView key={report.id} report={report} />
      ))}
    </Stack>
  );
}
