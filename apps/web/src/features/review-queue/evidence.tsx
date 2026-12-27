import { Heading } from "@astryxdesign/core/Heading";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { reviewReportAnchor, type ReviewQueueItem } from "@orrery/contract";
import { Link } from "../../lib/Link.tsx";
import { ReviewInterruptionWarning, reviewInterruptionMessage } from "../projects/index.ts";
import {
  REVIEW_TERMINATION_LABELS,
  reviewAttemptStateLabel,
  reviewAttemptStateTone,
  reviewRecommendationText,
  reviewRecommendationTone,
} from "../review-reports/index.ts";

export interface ReviewQueueEvidenceSummaryProps {
  item: ReviewQueueItem;
  workspaceId?: string | undefined;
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
  const latestRecommendationIsCurrent =
    latest !== null &&
    latest.reportId !== null &&
    recommendations.some(
      (recommendation) =>
        recommendation.reportId === latest.reportId &&
        recommendation.recommendation === latest.recommendation,
    );

  return (
    <Stack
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
        <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
          Latest attempt
        </Text>
        {latest === null ? (
          <Text
            as="span"
            type="supporting"
            size="xsm"
            color="secondary"
            data-review-evidence-no-attempt=""
          >
            No review attempt yet
          </Text>
        ) : (
          <>
            <Token
              label={reviewAttemptStateLabel(latest.state)}
              color={reviewAttemptStateTone(latest.state)}
              size="sm"
              data-review-latest-attempt-state={latest.state}
            />
            {latest.recommendation !== null && latestRecommendationIsCurrent && (
              <Token
                label={reviewRecommendationText(latest.recommendation)}
                color={reviewRecommendationTone(latest.recommendation)}
                size="sm"
              />
            )}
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
              data-review-attempt-link={latest.dispatchId}
            >
              {attemptIsOpen ? "Open live progress" : "View attempt"}
            </Link>
          </>
        )}
      </Stack>

      <Stack
        direction="horizontal"
        align="center"
        gap={1.5}
        wrap="wrap"
        data-review-evidence-recommendations=""
      >
        <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
          Current recommendations
        </Text>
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
          recommendations.map((recommendation) => (
            <Link
              key={recommendation.reportId}
              to="/issues/$issueId"
              params={{ issueId: item.id }}
              hash={reviewReportAnchor(recommendation.reportId)}
              color="accent"
              hasUnderline
              data-review-report-link={recommendation.reportId}
              data-review-recommendation={recommendation.recommendation}
            >
              {reviewRecommendationText(recommendation.recommendation)}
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

      {interruptionMessage !== null &&
        (isInspector ? (
          <ReviewInterruptionWarning interruption={item.interruption} />
        ) : (
          <Stack data-review-row-interruption={item.interruption?.attempt?.state ?? ""}>
            <ReviewInterruptionWarning interruption={item.interruption} />
          </Stack>
        ))}

      <Stack
        direction="horizontal"
        align="center"
        gap={2}
        wrap="wrap"
        data-review-evidence-links=""
      >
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
    </Stack>
  );
}
