import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { reviewRecommendationLabel, type ReviewFinding, type ReviewReport } from "@orrery/contract";
import { useId } from "react";
import { reviewFindingLocation, reviewFindingSelectionKey } from "./review-findings.ts";

export interface ReviewFindingPickerProps {
  reports: readonly ReviewReport[];
  selectedKeys: ReadonlySet<string>;
  onToggle: (report: ReviewReport, finding: ReviewFinding, selected: boolean) => void;
  isDisabled?: boolean | undefined;
}

/**
 * Selectable report findings for the editable Send back feedback (#412).
 * Selecting a finding quotes its evidence, suggested action and stable
 * report-local link; no ticket or separate resolution flow is created.
 */
export function ReviewFindingPicker({
  reports,
  selectedKeys,
  onToggle,
  isDisabled = false,
}: ReviewFindingPickerProps) {
  const withFindings = reports.filter((report) => report.findings.length > 0);
  if (withFindings.length === 0) return null;

  return (
    <Stack gap={2} data-review-finding-picker="">
      <Stack gap={0.5}>
        <Text as="p" display="block" type="body" size="sm" weight="semibold" color="primary">
          Review findings
        </Text>
        <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
          Select findings to quote in the editable feedback below.
        </Text>
      </Stack>
      {withFindings.map((report) => (
        <Stack key={report.id} gap={2} data-review-report-findings={report.id}>
          <Text
            as="p"
            display="block"
            type="supporting"
            size="xsm"
            weight="semibold"
            color="secondary"
          >
            {`${report.reviewer.name} · Visit #${report.snapshot.reviewVisitSequence} · ${reviewRecommendationLabel(report.recommendation)}`}
          </Text>
          {report.findings.map((finding) => {
            const key = reviewFindingSelectionKey(report.id, finding.id);
            return (
              <FindingOption
                key={key}
                report={report}
                finding={finding}
                selectionKey={key}
                isSelected={selectedKeys.has(key)}
                onToggle={onToggle}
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
  isSelected,
  onToggle,
  isDisabled,
}: {
  report: ReviewReport;
  finding: ReviewFinding;
  selectionKey: string;
  isSelected: boolean;
  onToggle: (report: ReviewReport, finding: ReviewFinding, selected: boolean) => void;
  isDisabled: boolean;
}) {
  const detailsId = useId();
  const location = reviewFindingLocation(finding);
  return (
    <Stack
      gap={1}
      data-review-finding-option={selectionKey}
      data-review-finding-link={finding.link}
    >
      <CheckboxInput
        label={`${finding.id} · ${finding.severity}`}
        value={isSelected}
        onChange={(checked) => onToggle(report, finding, checked)}
        isDisabled={isDisabled}
        aria-describedby={detailsId}
        size="sm"
      />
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
