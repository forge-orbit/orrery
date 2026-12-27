import { Button } from "@astryxdesign/core/Button";
import { useQuery } from "@tanstack/react-query";
import { issueReviewStatusQuery } from "./queries.ts";
import { MAX_SEND_BACK_BODY_LENGTH, type ReviewReportAssessment } from "@orrery/contract";
import {
  formatReviewFindingQuote,
  reviewFindingQuoteFits,
  appendReviewFindingQuote,
} from "./review-findings.ts";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { reviewRecommendationLabel, type ReviewFinding, type ReviewReport } from "@orrery/contract";
import { useId, useState } from "react";
import { reviewFindingLocation, reviewFindingSelectionKey } from "./review-findings.ts";
import { FRESHNESS_LABELS, FRESHNESS_REASON_LABELS } from "./review-report.ts";

export interface ReviewFindingPickerProps {
  assessments: readonly ReviewReportAssessment[];
  body: string;
  onChange: (body: string) => void;
  isDisabled?: boolean | undefined;
}

/**
 * Selectable report findings for the editable Send back feedback (#412).
 * Selecting a finding quotes its evidence, suggested action and stable
 * report-local link; no ticket or separate resolution flow is created.
 */
export function ReviewFindingPicker({
  assessments,
  body,
  onChange,
  isDisabled = false,
}: ReviewFindingPickerProps) {
  const [showEarlier, setShowEarlier] = useState(false);
  const withFindings = assessments.filter(({ report }) => report.findings.length > 0);
  const current = withFindings.filter((a) => a.freshness.state === "current");
  const earlier = withFindings.filter((a) => a.freshness.state !== "current");
  if (withFindings.length === 0) return null;

  return (
    <Stack gap={2} data-review-finding-picker="">
      <Stack gap={0.5}>
        <Text as="p" display="block" type="body" size="sm" weight="semibold" color="primary">
          Review findings
        </Text>
        <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
          Insert a finding, then edit or remove the quote in Feedback.
        </Text>
      </Stack>
      {earlier.length > 0 && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          label={showEarlier ? "Hide earlier reports" : `Show earlier reports (${earlier.length})`}
          onClick={() => setShowEarlier(!showEarlier)}
        />
      )}
      {(showEarlier ? [...current, ...earlier] : current).map(({ report, freshness }) => (
        <Stack key={report.id} gap={2} data-review-report-findings={report.id}>
          {freshness.state !== "current" && (
            <Text size="xsm" weight="semibold" data-review-finding-earlier-evidence="">
              {`Earlier evidence · ${[
                FRESHNESS_LABELS[freshness.state],
                ...freshness.reasons.map((reason) => FRESHNESS_REASON_LABELS[reason]),
              ].join(" · ")}`}
            </Text>
          )}
          <Text
            as="p"
            display="block"
            type="supporting"
            size="xsm"
            weight="semibold"
            color="secondary"
          >
            {`${report.reviewer.name} · Visit #${report.snapshot.reviewVisitSequence} · Requirements #${report.snapshot.requirementsRevision} · ${report.snapshot.headSha.slice(0, 7)} · ${reviewRecommendationLabel(report.recommendation)}`}
          </Text>
          {report.findings.map((finding) => {
            const key = reviewFindingSelectionKey(report.id, finding.id);
            return (
              <FindingOption
                key={key}
                report={report}
                finding={finding}
                selectionKey={key}
                body={body}
                onChange={onChange}
                isDisabled={isDisabled}
              />
            );
          })}
        </Stack>
      ))}
    </Stack>
  );
}

function FindingOption({
  report,
  finding,
  selectionKey,
  body,
  onChange,
  isDisabled,
}: {
  report: ReviewReport;
  finding: ReviewFinding;
  selectionKey: string;
  body: string;
  onChange: (body: string) => void;
  isDisabled: boolean;
}) {
  const detailsId = useId();
  const quote = formatReviewFindingQuote(report, finding);
  const inserted = body.includes(finding.link);
  const fits = reviewFindingQuoteFits(body, quote, MAX_SEND_BACK_BODY_LENGTH);
  const location = reviewFindingLocation(finding);
  return (
    <Stack
      gap={1}
      data-review-finding-option={selectionKey}
      data-review-finding-link={finding.link}
    >
      <Button
        type="button"
        variant="secondary"
        size="sm"
        label={`${inserted ? "Inserted" : "Insert"} ${finding.id} · ${finding.severity}`}
        onClick={() => onChange(appendReviewFindingQuote(body, quote))}
        isDisabled={isDisabled || inserted || !fits}
        aria-describedby={detailsId}
      />
      {!fits && !inserted && <Text type="supporting">This quote exceeds the feedback limit.</Text>}
      <Stack gap={1} id={detailsId}>
        {location !== null && (
          <Text as="p" display="block" type="code" size="xsm" color="secondary">
            {location}
          </Text>
        )}
        <Text as="p" display="block" size="sm" color="primary">
          {finding.evidence}
        </Text>
        <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
          {`Suggested action: ${finding.suggestedAction}`}
        </Text>
      </Stack>
    </Stack>
  );
}

export function SendBackFindings({
  issueId,
  ...props
}: Omit<ReviewFindingPickerProps, "assessments"> & { issueId: string }) {
  const query = useQuery(issueReviewStatusQuery(issueId, true));
  if (query.isError)
    return <Text role="status">Could not load review findings. You can still write feedback.</Text>;
  if (!query.data) return <Text role="status">Checking for review findings…</Text>;
  return <ReviewFindingPicker assessments={query.data.reports} {...props} />;
}
