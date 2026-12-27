import { Heading } from "@astryxdesign/core/Heading";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { useQuery } from "@tanstack/react-query";
import {
  summarizeObservedChecks,
  reviewReportAnchor,
  type ReviewQueueItem,
} from "@orrery/contract";
import { Link } from "../../lib/Link.tsx";
import { ReviewInterruptionWarning, reviewInterruptionMessage } from "../projects/index.ts";
import {
  REVIEW_TERMINATION_LABELS,
  reviewAttemptStateLabel,
  reviewAttemptStateTone,
  reviewRecommendationText,
  issueReviewStatusQuery,
} from "../review-reports/index.ts";

export interface ReviewQueueEvidenceSummaryProps {
  item: ReviewQueueItem;
  workspaceId?: string | undefined;
  canDelegate?: boolean;
  variant: "row" | "inspector";
}

/**
 * Compact review evidence shared by queue rows and the inspector (#414):
 * latest attempt separate from current recommendations, links to report
 * anchors, live progress, review history and the delegate-review action on
 * the issue, plus the #409 interruption warning.
 */
export function ReviewQueueEvidenceSummary({
  item,
  workspaceId,
  variant,
  canDelegate = false,
}: ReviewQueueEvidenceSummaryProps) {
  const isInspector = variant === "inspector";
  const latest = item.latestAttempt;
  const recommendations = item.currentRecommendations;
  const interruptionMessage = reviewInterruptionMessage(item.interruption);
  const liveSearch =
    workspaceId === undefined ? { issueId: item.id } : { issueId: item.id, workspaceId };
  const attemptIsOpen =
    latest !== null &&
    (latest.state === "queued" || latest.state === "running" || latest.state === "uncertain");
  return (
    <Stack
      direction={isInspector ? "vertical" : "horizontal"}
      wrap="wrap"
      gap={isInspector ? 3 : 1.5}
      data-review-evidence={variant}
      data-review-queue-latest-attempt={latest?.state ?? "none"}
      data-review-queue-current-recommendations={String(recommendations.length)}
      data-review-queue-disagree={String(item.reviewersDisagree)}
    >
      {isInspector && (
        <Heading level={3} color="inherit">
          Review evidence
        </Heading>
      )}

      <Stack
        direction="horizontal"
        align="center"
        gap={1.5}
        wrap="wrap"
        data-review-evidence-attempt=""
      >
        {isInspector && (
          <Text type="supporting" weight="semibold">
            Latest attempt
          </Text>
        )}
        {latest === null ? (
          <Text
            as="span"
            type="supporting"
            size="xsm"
            color="secondary"
            data-review-evidence-no-attempt=""
          >
            No review yet
          </Text>
        ) : (
          <>
            <Token
              label={reviewAttemptStateLabel(latest.state)}
              color={reviewAttemptStateTone(latest.state)}
              size="sm"
              data-review-latest-attempt-state={latest.state}
            />
            {latest.terminationReason !== null && (
              <Text as="span" type="supporting" size="xsm" color="secondary">
                {REVIEW_TERMINATION_LABELS[latest.terminationReason]}
              </Text>
            )}
            <Link
              to="/live/$runnerId/$dispatchId"
              params={{ runnerId: latest.runnerId, dispatchId: latest.dispatchId }}
              search={liveSearch}
              color="accent"
              hasUnderline
              aria-label={`${attemptIsOpen ? "Open live progress" : "View attempt"} for ${item.identifier}`}
              data-review-attempt-link={latest.dispatchId}
            >
              {attemptIsOpen ? "Open live progress" : "View attempt"}
            </Link>
          </>
        )}
      </Stack>

      {(isInspector || recommendations.length > 0 || latest?.state === "reported") && (
        <Stack
          direction="horizontal"
          align="center"
          gap={1.5}
          wrap="wrap"
          data-review-evidence-recommendations=""
        >
          {isInspector && (
            <Text type="supporting" weight="semibold">
              Current recommendations
            </Text>
          )}
          {recommendations.length === 0 ? (
            <Text
              as="span"
              type="supporting"
              size="xsm"
              color="secondary"
              data-review-no-current-recommendations=""
            >
              No current recommendations
            </Text>
          ) : (
            recommendations.map((recommendation, index) => (
              <Link
                key={recommendation.reportId}
                to="/issues/$issueId"
                params={{ issueId: item.id }}
                hash={reviewReportAnchor(recommendation.reportId)}
                color="accent"
                hasUnderline
                aria-label={`View report ${index + 1} for ${item.identifier} · ${reviewRecommendationText(recommendation.recommendation)}`}
                data-review-report-link={recommendation.reportId}
                data-review-recommendation={recommendation.recommendation}
              >
                View report · {reviewRecommendationText(recommendation.recommendation)}
              </Link>
            ))
          )}
          {item.reviewersDisagree && (
            <Token
              label="Reviewers disagree"
              color="orange"
              size="sm"
              data-review-disagree-token=""
            />
          )}
        </Stack>
      )}
      {isInspector && recommendations.length > 0 && <InspectorCoverage item={item} />}

      {interruptionMessage !== null &&
        (isInspector ? (
          <ReviewInterruptionWarning interruption={item.interruption} />
        ) : (
          <Stack data-review-row-interruption={item.interruption?.attempt?.state ?? ""}>
            <ReviewInterruptionWarning interruption={item.interruption} />
          </Stack>
        ))}

      {isInspector && (
        <Stack
          direction="horizontal"
          align="center"
          gap={2}
          wrap="wrap"
          data-review-evidence-links=""
        >
          {canDelegate && (
            <Link
              to="/issues/$issueId"
              params={{ issueId: item.id }}
              hash="delegate-review"
              color="accent"
              hasUnderline
              data-review-delegate-link=""
            >
              Delegate review
            </Link>
          )}
          <Link
            to="/issues/$issueId"
            params={{ issueId: item.id }}
            hash="review-history"
            color="accent"
            hasUnderline
            data-review-history-link=""
          >
            Review history
          </Link>
        </Stack>
      )}
    </Stack>
  );
}

/** Load report details for the inspected issue only. Never attach an older result to a new recommendation. */
function InspectorCoverage({ item }: { item: ReviewQueueItem }) {
  const status = useQuery(issueReviewStatusQuery(item.id, true));
  if (status.isError)
    return <Text role="status">Coverage unavailable. Open review history for details.</Text>;
  if (!status.data) return <Text role="status">Checking coverage…</Text>;
  return (
    <Stack gap={2}>
      {item.currentRecommendations.map(({ reportId }, index) => {
        const assessment = status.data.reports.find((entry) => entry.report.id === reportId);
        if (assessment?.freshness.state !== "current")
          return <Text key={reportId}>Report changed. Check review history before acting.</Text>;
        const { report } = assessment;
        return (
          <Stack key={reportId} gap={1}>
            <Text size="sm" weight="semibold">
              Report {index + 1} · {report.reviewer.name} · {report.findings.length}{" "}
              {report.findings.length === 1 ? "finding" : "findings"}
            </Text>
            <Text size="sm">
              {report.testsNotRun
                ? "Tests not run"
                : report.observedChecks.length
                  ? `Runner checks · ${summarizeObservedChecks(report.observedChecks)}`
                  : "No observed checks"}
            </Text>
            {report.missingContent.map((gap) => (
              <Text key={gap} type="supporting">
                {gap}
              </Text>
            ))}
          </Stack>
        );
      })}
    </Stack>
  );
}
