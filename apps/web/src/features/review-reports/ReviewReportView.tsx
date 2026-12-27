import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Link as AstryxLink } from "@astryxdesign/core/Link";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import {
  reviewFindingAnchor,
  reviewReportAnchor,
  summarizeObservedChecks,
  type ReviewCheckOutcome,
  type ReviewReport,
} from "@orrery/contract";
import { useCallback } from "react";
import { formatFullDateTime } from "../../lib/time.ts";
import { scrollReviewHashTarget } from "./hash-scroll.ts";
import { reviewFindingLocation } from "./review-findings.ts";
import {
  REVIEW_CHECK_STATUS_LABELS,
  REVIEW_MODE_LABELS,
  reviewRecommendationText,
  reviewRecommendationTone,
  shortReviewReportCommit,
} from "./review-report.ts";

export interface ReviewReportViewProps {
  report: ReviewReport;
  freshnessLabel?: string;
}

const checkTones: Record<ReviewCheckOutcome["status"], "green" | "red" | "orange" | "gray"> = {
  passed: "green",
  failed: "red",
  skipped: "orange",
  unrun: "gray",
};

const checkTone = (check: ReviewCheckOutcome): "green" | "red" | "orange" | "gray" =>
  checkTones[check.status];

const durationText = (ms: number): string =>
  ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;

/**
 * Reusable durable review report view (#410). It keeps the reviewer's
 * assessment (recommendation, findings, limitations) visibly separate from the
 * trusted Runner-observed checks, discloses missing coverage and inspection
 * mode, and links each finding by its stable report-local anchor. #411 wires
 * this view into the live issue and review-queue surfaces.
 */
export function ReviewReportView({ report, freshnessLabel }: ReviewReportViewProps) {
  const modeLabel = REVIEW_MODE_LABELS[report.mode];
  const anchorId = reviewReportAnchor(report.id);
  const anchorRef = useCallback(
    (node: HTMLElement | null) => scrollReviewHashTarget(node, anchorId),
    [anchorId],
  );
  const checksLabel = report.testsNotRun
    ? "Tests not run"
    : report.observedChecks.length === 0
      ? "No runner-observed checks reported"
      : `Runner-observed checks: ${summarizeObservedChecks(report.observedChecks)}`;
  const selectedCheckLabels = report.checkIds.map((id) => {
    const observed = report.observedChecks.find((check) => check.id === id);
    return observed === undefined ? id : `${observed.label} (${id})`;
  });

  return (
    <Card padding={4}>
      <Stack
        ref={anchorRef}
        id={anchorId}
        tabIndex={-1}
        gap={4}
        data-review-report={report.id}
        data-review-report-mode={report.mode}
        data-review-report-recommendation={report.recommendation}
      >
        <Stack gap={2}>
          <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
            <Heading level={2} color="inherit">
              Review report
            </Heading>
            <Token
              label={reviewRecommendationText(report.recommendation)}
              color={reviewRecommendationTone(report.recommendation)}
              size="sm"
            />
            <Token label={modeLabel} color={report.testsNotRun ? "orange" : "blue"} size="sm" />
          </Stack>
          <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
            {`Reviewer ${report.reviewer.name}${
              report.reviewer.harness === null
                ? ""
                : ` · ${report.reviewer.harness}${report.reviewer.model === null ? "" : ` · ${report.reviewer.model}`}`
            } · Submitted ${formatFullDateTime(report.submittedAt)}`}
          </Text>
          <Text as="p" display="block" size="sm" color="primary">
            {report.summary}
          </Text>
        </Stack>

        <Text weight="semibold">
          {freshnessLabel && freshnessLabel + " · "}
          {report.findings.length} {report.findings.length === 1 ? "finding" : "findings"} ·{" "}
          {checksLabel}
        </Text>
        {report.missingContent.length > 0 && (
          <Stack gap={1} data-review-report-missing="">
            <Heading level={3} color="inherit">
              Coverage gaps
            </Heading>
            {report.missingContent.map((item) => (
              <Text
                key={item}
                as="p"
                display="block"
                type="supporting"
                size="xsm"
                color="secondary"
              >
                {item}
              </Text>
            ))}
          </Stack>
        )}

        <Stack gap={2} data-review-report-findings="">
          <Heading level={3} color="inherit">
            Reviewer findings
          </Heading>
          {report.findings.length === 0 ? (
            <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
              No findings were recorded.
            </Text>
          ) : (
            <Stack gap={3} data-review-report-finding-list="">
              {report.findings.map((finding) => {
                const location = reviewFindingLocation(finding);
                const findingAnchor = reviewFindingAnchor(report.id, finding.id);
                return (
                  <Stack
                    key={finding.id}
                    id={findingAnchor}
                    tabIndex={-1}
                    ref={(node) => scrollReviewHashTarget(node, findingAnchor)}
                    gap={1}
                    data-review-finding={finding.id}
                  >
                    {freshnessLabel !== undefined && (
                      <Text
                        type="supporting"
                        size="xsm"
                        weight="semibold"
                        data-review-finding-freshness=""
                      >
                        {freshnessLabel}
                      </Text>
                    )}
                    <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
                      <Token
                        label={finding.severity}
                        color={
                          finding.severity === "blocker"
                            ? "red"
                            : finding.severity === "major"
                              ? "orange"
                              : "gray"
                        }
                        size="sm"
                      />
                      <AstryxLink href={finding.link} data-review-finding-link={finding.id}>
                        {finding.id}
                      </AstryxLink>
                      {location !== null && (
                        <Text as="span" type="code" size="sm" color="secondary">
                          {location}
                        </Text>
                      )}
                    </Stack>
                    <Text as="p" display="block" size="sm" color="primary">
                      {finding.evidence}
                    </Text>
                    <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
                      {`Suggested action: ${finding.suggestedAction}`}
                    </Text>
                  </Stack>
                );
              })}
            </Stack>
          )}
        </Stack>

        {report.checkIds.length > 0 && (
          <Stack gap={1} data-review-report-selected-checks="">
            <Heading level={3} color="inherit">
              Selected checks
            </Heading>
            <Text
              as="p"
              display="block"
              type="supporting"
              size="xsm"
              color="secondary"
              data-review-report-check-ids={report.checkIds.join(",")}
            >
              {selectedCheckLabels.join(", ")}
            </Text>
          </Stack>
        )}

        <Stack gap={2} data-review-report-observed-checks="">
          <Heading level={3} color="inherit">
            Runner-observed checks
          </Heading>

          {report.observedCheckRun !== null && (
            <Text
              as="p"
              display="block"
              type="supporting"
              size="xsm"
              color="secondary"
              data-review-report-check-run=""
              data-review-report-check-backend={report.observedCheckRun.backend}
            >
              {`Trusted isolated run: backend ${report.observedCheckRun.backend} · network ${report.observedCheckRun.network} · ${report.observedCheckRun.exported.files} exported file(s), ${report.observedCheckRun.exported.bytes} bytes${
                report.observedCheckRun.catalogRevision === undefined
                  ? ""
                  : ` · catalog revision ${report.observedCheckRun.catalogRevision.slice(0, 12)}…`
              }`}
            </Text>
          )}
          {!report.testsNotRun && (
            <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
              These results were recorded by the trusted Runner separately from the reviewer's text.
            </Text>
          )}
          {report.testsNotRun ? (
            <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
              Inspection mode does not execute repository code, so no tests were run.
            </Text>
          ) : report.observedChecks.length === 0 ? (
            <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
              The trusted runner did not report observed test results for this attempt.
            </Text>
          ) : (
            <Stack gap={2} data-review-report-check-list="">
              {report.observedChecks.map((check) => (
                <Stack key={check.id} gap={1} data-review-check={check.id}>
                  <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
                    <Token
                      label={REVIEW_CHECK_STATUS_LABELS[check.status]}
                      color={checkTone(check)}
                      size="sm"
                    />
                    <Text as="span" size="sm" color="primary">
                      {check.label}
                    </Text>
                    <Text as="span" type="supporting" size="xsm" color="secondary">
                      {durationText(check.durationMs)}
                    </Text>
                    {check.timedOut && <Token label="Timed out" color="red" size="sm" />}
                    {check.outputExceeded && (
                      <Token label="Output exceeded" color="red" size="sm" />
                    )}
                    {check.processLimitExceeded && (
                      <Token label="Process limit" color="red" size="sm" />
                    )}
                  </Stack>
                  {check.skipReason !== undefined && (
                    <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
                      {`Skip reason: ${check.skipReason.replaceAll("_", " ")}`}
                    </Text>
                  )}
                  {check.detail !== undefined && (
                    <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
                      {check.detail}
                    </Text>
                  )}
                </Stack>
              ))}
            </Stack>
          )}
        </Stack>

        {report.limitations.length > 0 && (
          <Stack gap={1} data-review-report-limitations="">
            <Heading level={3} color="inherit">
              Reviewer limitations
            </Heading>
            {report.limitations.map((limitation) => (
              <Text
                key={limitation}
                as="p"
                display="block"
                type="supporting"
                size="xsm"
                color="secondary"
              >
                {limitation}
              </Text>
            ))}
          </Stack>
        )}
        <Collapsible
          defaultIsOpen={false}
          trigger={
            <Text weight="semibold">
              Assessed snapshot · {shortReviewReportCommit(report.snapshot.baseSha)}..
              {shortReviewReportCommit(report.snapshot.headSha)}
            </Text>
          }
        >
          <Stack gap={1} data-review-report-snapshot="">
            <Heading level={3} color="inherit">
              Comparison
            </Heading>
            <Text as="span" type="code" size="sm" color="primary">
              {`${report.snapshot.baseSha}..${report.snapshot.headSha}`}
            </Text>
            <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
              {`Visit #${report.snapshot.reviewVisitSequence} · Requirements revision #${report.snapshot.requirementsRevision} · ${report.snapshot.requirementsTitle}`}
            </Text>
            <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
              {`Discussion boundary ${formatFullDateTime(report.snapshot.discussionCutoffAt)}`}
            </Text>
            <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
              Requirements snapshot
            </Text>
            <Text as="p" display="block" size="sm" color="primary">
              {report.snapshot.requirementsBody}
            </Text>
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  );
}
