import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import {
  groupReviewReportAssessments,
  type IssueReviewStatus,
  type ReviewAttempt,
  type ReviewFreshnessReason,
  type ReviewReportAssessment,
  type ReviewReportFreshnessState,
} from "@orrery/contract";
import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { problemMessage } from "../../lib/api.ts";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { Link } from "../../lib/Link.tsx";
import { formatFullDateTime } from "../../lib/time.ts";
import { issueReviewStatusQuery } from "./queries.ts";
import { scrollReviewHashTarget } from "./hash-scroll.ts";
import { ReviewReportView } from "./ReviewReportView.tsx";
import {
  REVIEW_TERMINATION_LABELS,
  reviewAttemptStateLabel,
  reviewAttemptStateTone,
  reviewRecommendationText,
  reviewRecommendationTone,
  shortReviewReportCommit,
} from "./review-report.ts";

const FRESHNESS_LABELS: Record<ReviewReportFreshnessState, string> = {
  current: "Current",
  outdated: "Outdated",
  historical: "Historical",
};

const FRESHNESS_TONES: Record<ReviewReportFreshnessState, "green" | "orange" | "gray"> = {
  current: "green",
  outdated: "orange",
  historical: "gray",
};

const FRESHNESS_REASON_LABELS: Record<ReviewFreshnessReason, string> = {
  earlier_visit: "Earlier visit",
  comparison_changed: "Comparison changed",
  requirements_changed: "Requirements changed",
};

function LatestAttemptSummary({
  attempt,
  workspaceId,
}: {
  attempt: ReviewAttempt;
  workspaceId?: string | undefined;
}) {
  const stateLabel = reviewAttemptStateLabel(attempt.state);
  const attemptIsOpen =
    attempt.state === "queued" || attempt.state === "running" || attempt.state === "uncertain";
  const liveSearch =
    workspaceId === undefined
      ? { issueId: attempt.issueId }
      : { issueId: attempt.issueId, workspaceId };
  const timeline = [
    `queued ${formatFullDateTime(attempt.queuedAt)}`,
    ...(attempt.acceptedAt === null ? [] : [`accepted ${formatFullDateTime(attempt.acceptedAt)}`]),
    ...(attempt.endedAt === null ? [] : [`ended ${formatFullDateTime(attempt.endedAt)}`]),
  ].join(" · ");

  return (
    <Stack
      gap={2}
      data-review-latest-attempt={attempt.state}
      data-review-latest-attempt-dispatch={attempt.dispatchId}
    >
      <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
        <Heading level={3} color="inherit">
          Latest attempt
        </Heading>
        <Token label={stateLabel} color={reviewAttemptStateTone(attempt.state)} size="sm" />
        {attempt.recommendation !== null && (
          <Token
            label={reviewRecommendationText(attempt.recommendation)}
            color={reviewRecommendationTone(attempt.recommendation)}
            size="sm"
          />
        )}
        <Link
          to="/live/$runnerId/$dispatchId"
          params={{ runnerId: attempt.runnerId, dispatchId: attempt.dispatchId }}
          search={liveSearch}
          color="accent"
          hasUnderline
          data-review-attempt-link={attempt.dispatchId}
        >
          {attemptIsOpen ? "Open live progress" : "View attempt"}
        </Link>
      </Stack>
      <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
        {`Review attempt · ${timeline}`}
      </Text>
      {attempt.terminationReason !== null && (
        <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
          {REVIEW_TERMINATION_LABELS[attempt.terminationReason]}
        </Text>
      )}
      <Text
        as="p"
        display="block"
        type="supporting"
        size="xsm"
        color="secondary"
        data-review-latest-attempt-note=""
      >
        The latest attempt is shown separately from completed reports, so a newer failure,
        cancellation or timeout never hides earlier evidence.
      </Text>
    </Stack>
  );
}

function AssessmentCard({
  assessment,
  status,
}: {
  assessment: ReviewReportAssessment;
  status: IssueReviewStatus;
}) {
  const { report, freshness } = assessment;
  const historical = freshness.state === "historical";
  const outdated = freshness.state === "outdated";
  const comparison = status.currentComparison;

  return (
    <Stack
      gap={2}
      data-review-report-assessment={report.id}
      data-review-report-freshness={freshness.state}
    >
      <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
        <Token
          label={FRESHNESS_LABELS[freshness.state]}
          color={FRESHNESS_TONES[freshness.state]}
          size="sm"
        />
        <Text as="span" type="supporting" size="xsm" color="secondary">
          {`Visit #${report.snapshot.reviewVisitSequence}`}
        </Text>
        {outdated &&
          freshness.reasons.map((reason) => (
            <Token
              key={reason}
              label={FRESHNESS_REASON_LABELS[reason]}
              color="orange"
              size="sm"
              data-review-freshness-reason={reason}
            />
          ))}
      </Stack>

      {historical && (
        <Text
          as="p"
          display="block"
          type="supporting"
          size="xsm"
          color="secondary"
          data-review-earlier-visit=""
        >
          {`Earlier Review visit #${report.snapshot.reviewVisitSequence}. This report remains as historical evidence and never counts as current advice.`}
        </Text>
      )}
      {outdated && freshness.requirementsChanged && (
        <Text
          as="p"
          display="block"
          type="supporting"
          size="xsm"
          color="secondary"
          data-review-requirements-changed=""
        >
          {`Requirements changed after this report; the issue is now at revision #${status.currentRequirements.revision}.`}
        </Text>
      )}
      {outdated && freshness.comparisonChanged && comparison !== null && (
        <Text
          as="p"
          display="block"
          type="supporting"
          size="xsm"
          color="secondary"
          data-review-comparison-changed=""
        >
          {`Selected comparison changed to ${shortReviewReportCommit(comparison.baseSha)}..${shortReviewReportCommit(comparison.headSha)} after this report.`}
        </Text>
      )}
      {freshness.newerDiscussion && (
        <Text
          as="p"
          display="block"
          type="supporting"
          size="xsm"
          color="secondary"
          data-review-newer-discussion=""
        >
          {`Newer discussion: ${freshness.newerCommentCount} ${
            freshness.newerCommentCount === 1 ? "comment" : "comments"
          } arrived after this report's discussion boundary. Comments alone do not make a report outdated.`}
        </Text>
      )}

      <ReviewReportView report={report} />
    </Stack>
  );
}

function ReportGroup({
  heading,
  group,
  items,
  status,
}: {
  heading: string;
  group: ReviewReportFreshnessState;
  items: readonly ReviewReportAssessment[];
  status: IssueReviewStatus;
}) {
  if (items.length === 0) return null;
  return (
    <Stack gap={3} data-review-report-group={group}>
      <Heading level={2} color="inherit" weight="semibold">
        {`${heading} · ${items.length}`}
      </Heading>
      {items.map((assessment) => (
        <AssessmentCard key={assessment.report.id} assessment={assessment} status={status} />
      ))}
    </Stack>
  );
}

/**
 * Pure rendered view for the issue's review history (#413): current reports
 * (with a disagreement flag when approval and change requests coexist),
 * outdated reports with their reason, historical reports from earlier visits,
 * and the latest attempt kept separate. #414 reuses the same API derivation.
 */
export function ReviewHistoryView({
  status,
  workspaceId,
}: {
  status: IssueReviewStatus;
  workspaceId?: string | undefined;
}) {
  const grouped = groupReviewReportAssessments(status.reports);
  const hasReports = status.reports.length > 0;
  const historyRef = useCallback(
    (node: HTMLElement | null) => scrollReviewHashTarget(node, "review-history"),
    [],
  );

  return (
    <Stack
      ref={historyRef}
      id="review-history"
      gap={4}
      data-review-history={status.issueId}
      data-review-disagreement={String(status.reviewersDisagree)}
    >
      <Card padding={4}>
        <Stack gap={3}>
          <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
            <Heading level={2} color="inherit">
              Review history
            </Heading>
            {status.openVisit !== null && (
              <Text
                as="span"
                type="supporting"
                size="xsm"
                color="secondary"
                data-review-history-visit={String(status.openVisit.sequence)}
              >
                {`Visit #${status.openVisit.sequence}`}
              </Text>
            )}
            <Text as="span" type="supporting" size="xsm" color="secondary">
              {`Requirements #${status.currentRequirements.revision}`}
            </Text>
            {status.reviewersDisagree && (
              <Token
                label="Reviewers disagree"
                color="orange"
                size="sm"
                data-review-reviewers-disagree=""
              />
            )}
          </Stack>
          {status.currentComparison !== null && (
            <Text
              as="p"
              display="block"
              type="supporting"
              size="xsm"
              color="secondary"
              data-review-history-comparison=""
            >
              {`Selected comparison ${shortReviewReportCommit(status.currentComparison.baseSha)}..${shortReviewReportCommit(status.currentComparison.headSha)}`}
            </Text>
          )}
          {status.reviewersDisagree && (
            <Text
              as="p"
              display="block"
              size="sm"
              color="primary"
              data-review-disagreement-message=""
            >
              Current reviewers disagree: approval and change requests are both recorded, and
              neither recommendation hides the other.
            </Text>
          )}
          {status.latestAttempt !== null && (
            <LatestAttemptSummary attempt={status.latestAttempt} workspaceId={workspaceId} />
          )}
          {!hasReports && (
            <Text
              as="p"
              display="block"
              type="supporting"
              color="secondary"
              data-review-history-empty=""
            >
              No review reports yet.
            </Text>
          )}
        </Stack>
      </Card>

      {hasReports && (
        <Stack gap={4}>
          <ReportGroup
            heading="Current reports"
            group="current"
            items={grouped.current}
            status={status}
          />
          <ReportGroup
            heading="Outdated reports"
            group="outdated"
            items={grouped.outdated}
            status={status}
          />
          <ReportGroup
            heading="Historical reports"
            group="historical"
            items={grouped.historical}
            status={status}
          />
        </Stack>
      )}
    </Stack>
  );
}

export interface ReviewHistorySectionProps {
  issueId: string;
  workspaceId?: string | undefined;
  isInReview?: boolean | undefined;
}

/**
 * Issue-detail review history loader. History stays visible in every status;
 * an issue with no reports or attempts outside Review renders nothing.
 */
export function ReviewHistorySection({
  issueId,
  workspaceId,
  isInReview = false,
}: ReviewHistorySectionProps) {
  const statusQuery = useQuery(issueReviewStatusQuery(issueId, isInReview));

  if (statusQuery.isError) {
    return (
      <Card padding={4}>
        <Stack gap={2} data-review-history-error="">
          <Heading level={2} color="inherit">
            Review history
          </Heading>
          <FeedbackBanner
            status="error"
            role="alert"
            title="Could not load review history"
            description={problemMessage(statusQuery.error, "Could not load review history.")}
          />
        </Stack>
      </Card>
    );
  }
  if (statusQuery.data === undefined) return null;
  const status = statusQuery.data;
  const hasHistory = status.reports.length > 0 || status.latestAttempt !== null;
  if (!isInReview && !hasHistory) return null;
  return <ReviewHistoryView status={status} workspaceId={workspaceId} />;
}
