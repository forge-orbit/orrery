import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Divider } from "@astryxdesign/core/Divider";
import { Heading } from "@astryxdesign/core/Heading";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type {
  ConfirmReviewPreflightRequest,
  CreateReviewPreflightRequest,
  ReviewPreflightStateResponse,
} from "@orrery/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { problemMessage } from "../../lib/api.ts";
import { invalidateIssueReviewQueries } from "../../lib/review-query-keys.ts";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { TextField } from "../../lib/fields.tsx";
import { formatFullDateTime } from "../../lib/time.ts";
import { confirmReviewPreflight, createReviewPreflight } from "./commands.ts";
import {
  reviewPreflightFileLine,
  reviewPreflightIsCurrent,
  reviewPreflightPairLine,
  reviewPreflightSourceLabel,
  reviewPreflightSummaryLine,
  reviewPreflightTruncationNote,
  reviewPreflightVisibleFiles,
  summarizeReviewPreflight,
} from "./review-preflight.ts";
import { reviewPreflightStateQuery } from "./queries.ts";

export interface ReviewPreflightCardProps {
  issueId: string;
  /** Captured handoff availability from the current Review visit. */
  hasCapturedHandoff?: boolean | undefined;
}

/**
 * #407 reusable review comparison preview and confirmation card. It shows
 * typed human/Runner eligibility reasons, resolves explicit local branches or
 * full commit ids on the selected Runner, displays the exact pair, changed
 * file count and bounded summary, and binds a confirmation to that pair,
 * Runner, Review visit and requirements revision. #411 wires the confirmed
 * pair into a real review dispatch.
 */
export function ReviewPreflightCard({
  issueId,
  hasCapturedHandoff = false,
}: ReviewPreflightCardProps) {
  const stateQuery = useQuery(reviewPreflightStateQuery(issueId));

  return (
    <Card padding={4}>
      {stateQuery.isPending ? (
        <Stack gap={2} data-review-preflight-loading="">
          <Heading level={2} color="inherit">
            1. Review comparison
          </Heading>
          <Text as="p" display="block" type="supporting" color="secondary">
            Checking comparison eligibility and your Runners…
          </Text>
        </Stack>
      ) : stateQuery.isError ? (
        <Stack gap={3}>
          <Heading level={2} color="inherit">
            1. Review comparison
          </Heading>
          <FeedbackBanner
            status="error"
            role="alert"
            title="Could not load review comparison"
            description={problemMessage(stateQuery.error, "Could not load the review comparison.")}
          />
        </Stack>
      ) : stateQuery.data === undefined ? null : (
        <ReviewPreflightForm
          key={`${issueId}:${stateQuery.data.openVisit?.id ?? "no-visit"}`}
          issueId={issueId}
          state={stateQuery.data}
          hasCapturedHandoff={hasCapturedHandoff}
        />
      )}
    </Card>
  );
}

export interface ReviewPreflightFormProps {
  issueId: string;
  state: ReviewPreflightStateResponse;
  hasCapturedHandoff?: boolean | undefined;
}

/** The loaded form is exported separately so tests can render every state without a network. */
export function ReviewPreflightForm({
  issueId,
  state,
  hasCapturedHandoff = false,
}: ReviewPreflightFormProps) {
  const queryClient = useQueryClient();
  const [runnerChoice, setRunnerChoice] = useState<string | null>(null);
  const [targetMode, setTargetMode] = useState<"handoff" | "manual">(
    hasCapturedHandoff ? "handoff" : "manual",
  );
  const [showAll, setShowAll] = useState(false);
  const [base, setBase] = useState("");
  const [head, setHead] = useState("");

  const fallbackRunner = state.runners.find((runner) => runner.eligible) ?? state.runners[0];
  const selectedRunnerId =
    runnerChoice !== null && state.runners.some((runner) => runner.id === runnerChoice)
      ? runnerChoice
      : (fallbackRunner?.id ?? "");
  const selectedRunner = state.runners.find((runner) => runner.id === selectedRunnerId);
  const effectiveTarget = hasCapturedHandoff ? targetMode : "manual";
  const manualReady = base.trim() !== "" && head.trim() !== "";
  const canPreview =
    state.eligibility.eligible &&
    selectedRunner?.eligible === true &&
    (effectiveTarget === "handoff" || manualReady);

  const invalidate = () => invalidateIssueReviewQueries(queryClient, issueId);

  const createMutation = useMutation({
    mutationFn: (input: CreateReviewPreflightRequest) => createReviewPreflight(issueId, input),
    onSuccess: async () => {
      await invalidate();
    },
    onError: async () => {
      await invalidate();
    },
  });
  const confirmMutation = useMutation({
    mutationFn: (input: { preflightId: string; body: ConfirmReviewPreflightRequest }) =>
      confirmReviewPreflight(issueId, input.preflightId, input.body),
    onSuccess: async () => {
      await invalidate();
    },
    onError: async () => {
      await invalidate();
    },
  });
  const busy = createMutation.isPending || confirmMutation.isPending;
  const issueReasonCodes = new Set(state.eligibility.reasons.map((reason) => reason.code));
  const runnerReasons =
    selectedRunner?.reasons.filter((reason) => !issueReasonCodes.has(reason.code)) ?? [];

  return (
    <Stack
      gap={3}
      data-review-preflight={state.eligibility.eligible ? "eligible" : "ineligible"}
      data-review-preflight-issue={issueId}
    >
      <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
        <Heading level={2} color="inherit">
          1. Review comparison
        </Heading>
        <Token
          label={state.eligibility.eligible ? "Ready" : "Unavailable"}
          color={state.eligibility.eligible ? "green" : "gray"}
          size="sm"
        />
        {state.openVisit !== null && (
          <Text as="span" type="supporting" size="xsm" color="secondary">
            {`Visit #${state.openVisit.sequence}`}
          </Text>
        )}
      </Stack>

      <Text as="p" display="block" type="supporting" color="secondary">
        Preview an exact base and head pair on one of your Runners before a review attempt. The
        Runner resolves both locally; Orrery never fetches or falls back to HEAD.
      </Text>

      {state.eligibility.reasons.length > 0 && (
        <Stack gap={1} data-review-preflight-reasons="">
          {state.eligibility.reasons.map((reason) => (
            <Text
              key={reason.code}
              as="p"
              display="block"
              type="supporting"
              color="secondary"
              data-review-preflight-reason={reason.code}
            >
              {reason.message}
            </Text>
          ))}
        </Stack>
      )}

      {state.openVisit?.requirementsChanged === true && (
        <Text
          as="p"
          display="block"
          type="supporting"
          size="sm"
          color="secondary"
          data-review-preflight-requirements-changed=""
        >
          The issue requirements changed during this Review visit. Earlier previews cannot be
          confirmed; preview the comparison again to confirm against the latest requirements.
        </Text>
      )}

      {state.runners.length === 0 ? (
        <Text as="p" display="block" type="supporting" color="secondary">
          No Runner of yours is registered for this project yet. Enroll a Runner and bind it to this
          project to preview a comparison.
        </Text>
      ) : (
        <Stack gap={2} data-review-preflight-runner-options="">
          <Selector
            label="Runner"
            placement="below"
            width="min(100%, 32rem)"
            placeholder="Choose a Runner"
            options={state.runners.map((runner) => ({
              value: runner.id,
              label: `${runner.displayName} · ${runner.presence}`,
              description: runner.eligible
                ? undefined
                : runner.reasons.map((reason) => reason.message).join(" "),
              disabled: !runner.eligible,
            }))}
            value={selectedRunnerId}
            onChange={(value) => setRunnerChoice(value ?? "")}
            isDisabled={busy}
            data-review-preflight-runner=""
          />
          {runnerReasons.length > 0 && (
            <Stack gap={1} data-review-preflight-runner-reasons="">
              {runnerReasons.map((reason) => (
                <Text
                  key={reason.code}
                  as="p"
                  display="block"
                  type="supporting"
                  color="secondary"
                  data-review-preflight-runner-reason={reason.code}
                >
                  {reason.message}
                </Text>
              ))}
            </Stack>
          )}
        </Stack>
      )}

      {hasCapturedHandoff && (
        <SegmentedControl
          label="Comparison target"
          value={targetMode}
          onChange={(value) => setTargetMode(value === "handoff" ? "handoff" : "manual")}
          isDisabled={busy}
        >
          <SegmentedControlItem value="handoff" label="Captured handoff" />
          <SegmentedControlItem value="manual" label="Choose revisions" />
        </SegmentedControl>
      )}

      {effectiveTarget === "handoff" ? (
        <Text as="p" display="block" type="supporting" color="secondary">
          Uses the captured handoff pair for this Review visit and asks the Runner to resolve those
          exact commits in its own checkout.
        </Text>
      ) : (
        <Stack gap={2} data-review-preflight-manual="">
          <TextField
            id={`review-preflight-base-${issueId}`}
            label="Base revision"
            placeholder="main or full commit id"
            value={base}
            onChange={setBase}
            description="Exact local branch name or full 40/64-character commit id in the Runner's checkout."
            isDisabled={busy}
            data-review-preflight-base=""
          />
          <TextField
            id={`review-preflight-head-${issueId}`}
            label="Head revision"
            placeholder="feature branch or full commit id"
            value={head}
            onChange={setHead}
            description="Must be a commit this Runner already has and must descend from the base."
            isDisabled={busy}
            data-review-preflight-head=""
          />
        </Stack>
      )}

      <Stack direction="horizontal" gap={2} wrap="wrap" vAlign="center">
        <Button
          type="button"
          variant="primary"
          size="sm"
          label="Preview comparison"
          isLoading={createMutation.isPending}
          isDisabled={!canPreview || busy}
          onClick={() => {
            if (selectedRunnerId === "") return;
            const target: CreateReviewPreflightRequest["target"] =
              effectiveTarget === "handoff"
                ? { kind: "handoff" }
                : { kind: "manual", base: base.trim(), head: head.trim() };
            createMutation.mutate({ runnerId: selectedRunnerId, target });
          }}
          data-review-preflight-preview=""
        />
        {state.eligibility.eligible &&
          state.runners.length > 0 &&
          selectedRunner?.eligible !== true && (
            <Text as="span" type="supporting" size="sm" color="secondary">
              Select an eligible Runner to preview a comparison.
            </Text>
          )}
      </Stack>

      {createMutation.error !== null && (
        <FeedbackBanner
          status="error"
          role="alert"
          title="Could not preview comparison"
          description={problemMessage(
            createMutation.error,
            "Could not preview the review comparison.",
          )}
        />
      )}
      {confirmMutation.error !== null && (
        <FeedbackBanner
          status="error"
          role="alert"
          title="Could not confirm comparison"
          description={problemMessage(
            confirmMutation.error,
            "Could not confirm the review comparison.",
          )}
        />
      )}

      {state.preflights.length > 0 && (
        <Stack gap={3} data-review-preflights="">
          <Divider />
          <Heading level={3} color="inherit">
            Recent previews
          </Heading>
          {state.preflights.length > 2 && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              label={
                showAll ? "Show latest previews" : `Show all ${state.preflights.length} previews`
              }
              onClick={() => setShowAll(!showAll)}
            />
          )}
          {(showAll ? state.preflights : state.preflights.slice(0, 2)).map((preflight) => {
            const summary =
              reviewPreflightIsCurrent(preflight, state) || !preflight.confirmation
                ? summarizeReviewPreflight(preflight)
                : {
                    title: "Previously confirmed",
                    label: "Outdated",
                    tone: "orange" as const,
                    description: "Requirements changed. Preview again to use this comparison.",
                  };
            const files = reviewPreflightVisibleFiles(preflight.files);
            const truncation = reviewPreflightTruncationNote(preflight);
            const summaryLine = reviewPreflightSummaryLine(preflight);
            const runnerOption = state.runners.find((runner) => runner.id === preflight.runnerId);
            const current = reviewPreflightIsCurrent(preflight, state);
            const confirmDisabled =
              !current ||
              !state.eligibility.eligible ||
              runnerOption?.eligible !== true ||
              confirmMutation.isPending;
            const confirmReason =
              preflight.confirmation !== null
                ? null
                : !current
                  ? "The issue requirements changed after this preview. Preview the comparison again to confirm against the latest requirements."
                  : !state.eligibility.eligible
                    ? state.eligibility.reasons.map((reason) => reason.message).join(" ")
                    : runnerOption === undefined
                      ? "This Runner is no longer available for the project."
                      : runnerOption.eligible
                        ? null
                        : runnerOption.reasons.map((reason) => reason.message).join(" ");
            const confirmed = preflight.confirmation;
            return (
              <Stack
                key={preflight.id}
                gap={2}
                data-review-preflight-item={preflight.id}
                data-review-preflight-status={preflight.state}
                data-review-preflight-current={String(current)}
              >
                <Stack direction="horizontal" gap={2} wrap="wrap" vAlign="center">
                  <Token label={summary.label} color={summary.tone} size="sm" />
                  <Text
                    role="status"
                    as="span"
                    type="supporting"
                    size="sm"
                    weight="semibold"
                    color="primary"
                  >
                    {summary.title}
                  </Text>
                  <Text as="span" type="supporting" size="xsm" color="secondary">
                    {`${reviewPreflightSourceLabel(preflight)} · ${preflight.runnerDisplayName ?? "Runner"}`}
                  </Text>
                </Stack>
                <Text as="p" display="block" type="supporting" color="secondary">
                  {summary.description}
                </Text>
                <Text
                  as="p"
                  display="block"
                  type="code"
                  size="sm"
                  color="primary"
                  data-review-preflight-pair=""
                >
                  {reviewPreflightPairLine(preflight)}
                </Text>
                {summaryLine !== "" && (
                  <Text
                    as="p"
                    display="block"
                    type="supporting"
                    size="sm"
                    weight="semibold"
                    color="primary"
                    data-review-preflight-summary=""
                  >
                    {summaryLine}
                  </Text>
                )}
                {preflight.files.length > 0 && (
                  <Stack as="ul" gap={0.5} data-review-preflight-files="">
                    {files.visible.map((file) => (
                      <Stack as="li" key={`${file.previousPath ?? ""}:${file.path}`}>
                        <Text type="code" size="xsm" color="secondary">
                          {reviewPreflightFileLine(file)}
                        </Text>
                      </Stack>
                    ))}
                    {files.remaining > 0 && (
                      <Stack as="li">
                        <Text type="supporting" size="xsm" color="secondary">
                          {`and ${files.remaining} more files`}
                        </Text>
                      </Stack>
                    )}
                  </Stack>
                )}
                {truncation !== null && (
                  <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
                    {truncation}
                  </Text>
                )}
                {confirmed !== null && current ? (
                  <Stack direction="horizontal" gap={2} wrap="wrap" vAlign="center">
                    <Token label="Confirmed" color="green" size="sm" />
                    <Text
                      as="span"
                      type="supporting"
                      size="xsm"
                      color="secondary"
                      data-review-preflight-confirmed={confirmed.id}
                    >
                      {`Confirmed ${formatFullDateTime(confirmed.createdAt)} for this Review visit.`}
                    </Text>
                  </Stack>
                ) : confirmed !== null ? (
                  <Text
                    as="p"
                    display="block"
                    type="supporting"
                    size="xsm"
                    color="secondary"
                    data-review-preflight-previously-confirmed={confirmed.id}
                  >
                    Previously confirmed before requirements changed. Preview again to confirm the
                    current requirements.
                  </Text>
                ) : preflight.state === "resolved" &&
                  preflight.baseCommit !== null &&
                  preflight.headCommit !== null ? (
                  <Stack direction="horizontal" gap={2} wrap="wrap" vAlign="center">
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      label="Confirm comparison"
                      isDisabled={confirmDisabled}
                      isLoading={
                        confirmMutation.isPending &&
                        confirmMutation.variables?.preflightId === preflight.id
                      }
                      onClick={() => {
                        confirmMutation.mutate({
                          preflightId: preflight.id,
                          body: {
                            runnerId: preflight.runnerId,
                            reviewVisitId: preflight.reviewVisitId,
                            requirementsRevisionId: preflight.requirementsRevisionId,
                            baseCommit: preflight.baseCommit!,
                            headCommit: preflight.headCommit!,
                          },
                        });
                      }}
                      data-review-preflight-confirm={preflight.id}
                    />
                    {confirmReason !== null && confirmReason !== "" && (
                      <Text as="span" type="supporting" size="xsm" color="secondary">
                        {confirmReason}
                      </Text>
                    )}
                  </Stack>
                ) : null}
              </Stack>
            );
          })}
        </Stack>
      )}
    </Stack>
  );
}
