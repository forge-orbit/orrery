import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { OverlayDialog, OverlayDialogActions } from "../../lib/Overlay.tsx";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";

import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import {
  reviewInspectionEligibility,
  type ActiveWorkSession,
  type CreateDispatchRequest,
  type ReviewMode,
  type ReviewPreflight,
  type ReviewPreflightStateResponse,
  type WorkspaceRunnersFleet,
} from "@orrery/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Send } from "lucide-react";
import { useState } from "react";
import { problemMessage } from "../../lib/api.ts";
import { invalidateIssueReviewQueries } from "../../lib/review-query-keys.ts";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { createDispatch } from "./commands.ts";
import {
  issueDispatchesQueryKey,
  reviewPreflightStateQuery,
  workspaceRunnersQuery,
  workspaceRunnersQueryKey,
} from "./queries.ts";
import { reviewPreflightIsCurrent } from "./review-preflight.ts";
import {
  reviewDelegationModeSummary,
  reviewHarnessVerification,
  reviewVerificationModeAvailable,
  reviewVerificationSelection,
  sameReviewSelection,
} from "./review-delegation.ts";

export interface ReviewImplementationInfo {
  agentName?: string | null | undefined;
  harness?: string | null | undefined;
  model?: string | null | undefined;
}

export interface ReviewDelegationCardProps {
  issueId: string;
  issueLabel?: string | undefined;
  workspaceId: string;
  canDelegate: boolean;
  /** A live implementation or review session disables another review start. */
  activeSession?: ActiveWorkSession | undefined;
  /** Known implementation surface from the captured handoff (#411). */
  implementation?: ReviewImplementationInfo | null | undefined;
}

const effortLabel = (level: string): string =>
  level === "" ? level : `${level.charAt(0).toUpperCase()}${level.slice(1)}`;

const shortCommit = (commit: string): string => commit.slice(0, 7);

/**
 * #411: the live review delegation surface. It selects one currently confirmed
 * preflight pair, shows the implementation surface and known Runner catalog,
 * requires explicit review Harness and model choices (never silently switching
 * providers on catalog refresh), confirms the exact selection in a dialog and
 * creates a review-purpose Dispatch behind the server rollout gate.
 */
export function ReviewDelegationCard({
  issueId,
  issueLabel,
  workspaceId,
  canDelegate,
  activeSession,
  implementation,
}: ReviewDelegationCardProps) {
  const stateQuery = useQuery(reviewPreflightStateQuery(issueId));
  const fleetQuery = useQuery({
    ...workspaceRunnersQuery(workspaceId, false),
    enabled: canDelegate,
  });

  if (stateQuery.isError || stateQuery.data === undefined) {
    return (
      <Card padding={4}>
        <Stack gap={2} data-review-delegation="loading">
          <Heading level={2} color="inherit">
            2. Delegate review
          </Heading>
          {stateQuery.isError ? (
            <FeedbackBanner
              status="error"
              role="alert"
              title="Could not load review delegation"
              description={problemMessage(
                stateQuery.error,
                "Could not load the review delegation options.",
              )}
            />
          ) : (
            <Text as="p" display="block" type="supporting" color="secondary">
              Checking review eligibility and your Runners…
            </Text>
          )}
        </Stack>
      </Card>
    );
  }

  return (
    <ReviewDelegationForm
      key={`${issueId}:${stateQuery.data.openVisit?.id ?? "no-visit"}`}
      issueId={issueId}
      issueLabel={issueLabel}
      workspaceId={workspaceId}
      state={stateQuery.data}
      fleetData={fleetQuery.data}
      fleetLoaded={fleetQuery.isSuccess}
      retryFleet={fleetQuery.isError ? () => void fleetQuery.refetch() : undefined}
      canDelegate={canDelegate}
      activeSession={activeSession}
      implementation={implementation}
    />
  );
}

export interface ReviewDelegationFormProps {
  issueId: string;
  issueLabel?: string | undefined;
  workspaceId?: string | undefined;
  state: ReviewPreflightStateResponse;
  fleetData: WorkspaceRunnersFleet | undefined;
  fleetLoaded: boolean;
  retryFleet?: (() => void) | undefined;
  canDelegate: boolean;
  activeSession?: ActiveWorkSession | undefined;
  implementation?: ReviewImplementationInfo | null | undefined;
}

/** The loaded review delegation form, exported for deterministic component tests. */
export function ReviewDelegationForm({
  issueId,
  issueLabel,
  workspaceId,
  state,
  fleetData,
  fleetLoaded,
  retryFleet,
  canDelegate,
  activeSession,
  implementation,
}: ReviewDelegationFormProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [confirmationChoice, setConfirmationChoice] = useState<string | undefined>(undefined);
  const [harnessChoice, setHarnessChoice] = useState("");
  const [modelChoice, setModelChoice] = useState("");
  const [effortChoice, setEffortChoice] = useState("");
  const [modeChoice, setModeChoice] = useState<ReviewMode>("inspect");
  const [checkChoices, setCheckChoices] = useState<string[]>([]);
  const [authorized, setAuthorized] = useState<CreateDispatchRequest | null>(null);

  const confirmed = state.preflights.filter(
    (
      preflight,
    ): preflight is ReviewPreflight & {
      confirmation: NonNullable<ReviewPreflight["confirmation"]>;
    } =>
      preflight.state === "resolved" &&
      preflight.confirmation !== null &&
      reviewPreflightIsCurrent(preflight, state),
  );
  const selectedPreflight =
    confirmationChoice === undefined
      ? confirmed[0]
      : confirmed.find((preflight) => preflight.id === confirmationChoice);
  const staleConfirmation =
    confirmationChoice !== undefined &&
    !confirmed.some((preflight) => preflight.id === confirmationChoice);

  const runnerOption = state.runners.find((runner) => runner.id === selectedPreflight?.runnerId);
  const fleetRunners =
    fleetData === undefined ? [] : fleetData.hosts.flatMap((host) => host.runners);
  const fleetRunner =
    selectedPreflight === undefined
      ? undefined
      : fleetRunners.find((runner) => runner.id === selectedPreflight.runnerId);
  const catalog = fleetRunner?.harnessCatalog?.harnesses ?? [];
  const catalogLoaded = fleetLoaded && fleetRunner !== undefined;
  const assessments = catalog.map((entry) => ({
    entry,
    eligibility: reviewInspectionEligibility(entry.reviewSupport),
  }));
  const reviewHarnesses = assessments.filter(
    (item): item is typeof item & { eligibility: { supported: true } } =>
      item.eligibility.supported,
  );
  const selectedHarness = reviewHarnesses.find((item) => item.entry.id === harnessChoice);
  const staleHarness = harnessChoice !== "" && selectedHarness === undefined;
  const models = selectedHarness?.entry.models ?? [];
  const selectedModel = models.find((model) => model.id === modelChoice);
  const harnessVerification = reviewHarnessVerification(selectedHarness?.entry.reviewSupport);
  const verificationAvailable = reviewVerificationModeAvailable(
    state.verificationEnabled,
    harnessVerification,
  );
  const selectedCheckIds = reviewVerificationSelection(harnessVerification.checks, checkChoices);
  const verificationReady =
    modeChoice === "inspect" || (verificationAvailable && selectedCheckIds.length > 0);
  const staleModel =
    modelChoice !== "" && selectedHarness !== undefined && selectedModel === undefined;
  const modelRequired = models.length > 0;
  const supportedEfforts = selectedModel?.supportedEfforts ?? [];
  const effectiveEffort = supportedEfforts.includes(effortChoice) ? effortChoice : "";
  const unsupportedReasons = assessments
    .filter((item) => !item.eligibility.supported)
    .map(
      (item) =>
        `${item.entry.displayName}: ${item.eligibility.supported ? "" : item.eligibility.detail}`,
    );
  const suggestedModel =
    implementation?.model !== undefined && implementation?.model !== null
      ? (models.find((model) => model.id !== implementation.model)?.id ?? null)
      : null;
  const runnerMissing = selectedPreflight !== undefined && fleetLoaded && fleetRunner === undefined;

  const reasons: Array<{ code: string; message: string }> = [];
  const seen = new Set<string>();
  const addReason = (code: string, message: string) => {
    if (seen.has(code)) return;
    seen.add(code);
    reasons.push({ code, message });
  };
  for (const reason of state.eligibility.reasons) addReason(reason.code, reason.message);
  if (activeSession !== undefined) {
    addReason(
      "active_work",
      "Another work session or dispatch is already in flight for this issue. Wait for it to end before starting a review.",
    );
  } else {
    for (const reason of runnerOption?.reasons ?? []) addReason(reason.code, reason.message);
    if (runnerMissing) {
      addReason("runner_unavailable", "This Runner is no longer available for the project.");
    }
    if (selectedPreflight !== undefined && catalogLoaded && reviewHarnesses.length === 0) {
      addReason(
        "review_inspection_unsupported",
        unsupportedReasons.length > 0
          ? `No review-capable Harness is available on this Runner. ${unsupportedReasons.join(" ")}`
          : "This Runner has not advertised a verified tool-only review Harness.",
      );
    }
    if (staleConfirmation) {
      addReason(
        "review_confirmation_obsolete",
        "The selected comparison is no longer current (requirements, visit or Runner eligibility changed). Choose another confirmed comparison or confirm a fresh one above.",
      );
    }
    if (staleHarness) {
      addReason(
        "harness_unavailable",
        "The selected Harness is no longer offered by this Runner. Choose another review Harness.",
      );
    }
    if (staleModel) {
      addReason(
        "model_unavailable",
        "The selected model is no longer offered by this Harness. Choose another model.",
      );
    }
    if (modeChoice === "verify") {
      if (!state.verificationEnabled) {
        addReason(
          "review_verification_unavailable",
          "Verification is disabled on this installation. Choose Inspect explicitly to continue without checks.",
        );
      } else if (!harnessVerification.available) {
        addReason(
          "review_verification_unavailable",
          harnessVerification.detail ??
            "This Harness has not advertised proven isolated verification. Choose Inspect explicitly or select another Harness.",
        );
      } else if (harnessVerification.checks.length === 0) {
        addReason(
          "review_verification_unavailable",
          "This Runner has no owner-approved checks configured for verification.",
        );
      } else if (selectedCheckIds.length === 0) {
        addReason(
          "review_check_required",
          "Choose at least one approved check to run in isolation before delegating verification.",
        );
      }
    }
  }

  const ready =
    canDelegate &&
    state.eligibility.eligible &&
    activeSession === undefined &&
    selectedPreflight !== undefined &&
    !staleConfirmation &&
    runnerOption?.eligible === true &&
    !runnerMissing &&
    catalogLoaded &&
    selectedHarness !== undefined &&
    !staleHarness &&
    !staleModel &&
    verificationReady &&
    (!modelRequired || selectedModel !== undefined);

  const nextStep =
    activeSession !== undefined
      ? undefined
      : !canDelegate
        ? "Only a human with Contribute or Manage access who owns a Runner can delegate a review."
        : confirmed.length === 0
          ? "Preview and confirm a comparison in Review comparison above before delegating a review."
          : selectedPreflight === undefined
            ? "Choose a confirmed comparison."
            : selectedHarness === undefined
              ? "Choose a review-capable Harness and model for this Runner."
              : modelRequired && selectedModel === undefined
                ? "Choose the reviewer model."
                : modeChoice === "verify" && !verificationAvailable
                  ? "Verification is unavailable for this selection. Choose Inspect explicitly if you want a review without checks."
                  : modeChoice === "verify" && selectedCheckIds.length === 0
                    ? "Choose the exact approved checks to verify."
                    : undefined;

  const selection: CreateDispatchRequest | null =
    ready && selectedPreflight && selectedHarness
      ? {
          runnerId: selectedPreflight.runnerId,
          purpose: "review",
          reviewConfirmationId: selectedPreflight.confirmation.id,
          harness: selectedHarness.entry.id,
          ...(modelChoice === "" ? {} : { model: modelChoice }),
          ...(effectiveEffort === "" ? {} : { effort: effectiveEffort }),
          mode: modeChoice,
          ...(modeChoice === "verify"
            ? {
                checkIds: selectedCheckIds,
                catalogRevision: harnessVerification.catalogRevision ?? undefined,
              }
            : {}),
        }
      : null;
  const changed = authorized !== null && !sameReviewSelection(authorized, selection);
  const mutation = useMutation({
    mutationFn: (request: CreateDispatchRequest) => createDispatch(issueId, request),
    onError: async () => {
      // A stale confirmation, changed catalog or conflict must immediately refresh
      // the pair, visit, requirements and Runner catalog behind the selection.
      await Promise.all([
        invalidateIssueReviewQueries(queryClient, issueId),
        ...(workspaceId === undefined
          ? []
          : [
              queryClient.invalidateQueries({
                queryKey: workspaceRunnersQueryKey(workspaceId),
              }),
            ]),
      ]);
    },
    onSuccess: async (dispatch) => {
      toast({
        body: `Delegated review to ${
          fleetRunner?.displayName ?? selectedPreflight?.runnerDisplayName ?? "Runner"
        }.`,
      });
      setAuthorized(null);
      await Promise.all([
        invalidateIssueReviewQueries(queryClient, issueId),
        queryClient.invalidateQueries({ queryKey: issueDispatchesQueryKey(issueId) }),
        queryClient.invalidateQueries({ queryKey: ["runners", dispatch.runnerId] }),
      ]);
    },
  });

  const implementationLine =
    implementation === null || implementation === undefined
      ? null
      : [
          implementation.agentName === null || implementation.agentName === undefined
            ? null
            : `Agent ${implementation.agentName}`,
          implementation.harness === null || implementation.harness === undefined
            ? null
            : `Harness ${implementation.harness}`,
          implementation.model === null || implementation.model === undefined
            ? null
            : `Model ${implementation.model}`,
        ]
          .filter((part): part is string => part !== null)
          .join(" · ");

  return (
    <Card padding={4}>
      <Stack
        gap={3}
        data-review-delegation={ready ? "ready" : "unavailable"}
        data-review-delegation-issue={issueId}
      >
        <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
          <Heading level={2} color="inherit">
            2. Delegate review
          </Heading>
          <Token
            label={
              ready
                ? "Ready"
                : activeSession
                  ? "Session active"
                  : !canDelegate || !state.eligibility.eligible || retryFleet
                    ? "Unavailable"
                    : !confirmed.length
                      ? "Awaiting confirmation"
                      : "Choose reviewer and mode"
            }
            color={ready ? "green" : "gray"}
            size="sm"
          />
          {state.openVisit !== null && (
            <Text as="span" type="supporting" size="xsm" color="secondary">
              {`Visit #${state.openVisit.sequence}`}
            </Text>
          )}
        </Stack>

        <Text as="p" display="block" type="supporting" color="secondary">
          Choose who will review the confirmed changes. Inspect runs no tests. Verify runs only the
          owner-approved checks you select in isolation.
        </Text>

        {implementationLine !== null && (
          <Text
            as="p"
            display="block"
            type="supporting"
            size="sm"
            color="secondary"
            data-review-delegation-implementation=""
          >
            {`Implementation: ${implementationLine}`}
          </Text>
        )}

        {reasons.length > 0 && (
          <Stack gap={1} data-review-delegation-reasons="">
            {reasons.map((reason) => (
              <Text
                key={reason.code}
                as="p"
                display="block"
                type="supporting"
                color="secondary"
                data-review-delegation-reason={reason.code}
              >
                {reason.message}
              </Text>
            ))}
          </Stack>
        )}

        {retryFleet && (
          <FeedbackBanner status="error" title="Could not load the Runner catalog" role="alert">
            <Button type="button" size="sm" label="Retry" onClick={retryFleet} />
          </FeedbackBanner>
        )}
        {canDelegate && confirmed.length > 0 && (
          <>
            <Selector
              label="Confirmed comparison"
              placement="below"
              width="min(100%, 36rem)"
              placeholder={
                confirmed.length === 0
                  ? "Confirm a comparison above first"
                  : "Choose a confirmed comparison"
              }
              options={confirmed.map((preflight) => ({
                value: preflight.id,
                label: `${shortCommit(preflight.baseCommit ?? "")}..${shortCommit(
                  preflight.headCommit ?? "",
                )} · ${preflight.runnerDisplayName ?? "Runner"} · ${
                  preflight.fileCount ?? 0
                } file${preflight.fileCount === 1 ? "" : "s"}`,
              }))}
              value={selectedPreflight?.id ?? ""}
              onChange={(value) => {
                setConfirmationChoice(value ?? "");
                setHarnessChoice("");
                setModelChoice("");
                setEffortChoice("");
                setModeChoice("inspect");
                setCheckChoices([]);
                setAuthorized(null);
                mutation.reset();
              }}
              isDisabled={confirmed.length === 0 || mutation.isPending}
              data-review-delegation-confirmation=""
            />

            {selectedPreflight !== undefined && (
              <Stack gap={1} data-review-delegation-selection="">
                <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                  {`Pair ${selectedPreflight.baseCommit}..${selectedPreflight.headCommit}`}
                </Text>
                <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                  {`Runner ${runnerOption?.displayName ?? fleetRunner?.displayName ?? "Unavailable"} · ${
                    runnerOption?.agentName ?? "Runner Agent"
                  }`}
                </Text>
                <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                  {reviewDelegationModeSummary(
                    modeChoice,
                    harnessVerification.checks,
                    selectedCheckIds,
                  )}
                </Text>
              </Stack>
            )}

            {selectedPreflight !== undefined && (
              <Stack direction="horizontal" gap={2} wrap="wrap" vAlign="end">
                <StackItem size="fill">
                  <Selector
                    label="Reviewer Harness"
                    placement="below"
                    width="100%"
                    placeholder={
                      retryFleet
                        ? "Runner catalog unavailable"
                        : !fleetLoaded
                          ? "Loading Runner catalog…"
                          : reviewHarnesses.length === 0
                            ? "No review-capable Harness"
                            : "Choose a review Harness"
                    }
                    options={reviewHarnesses.map((item) => ({
                      value: item.entry.id,
                      label: item.entry.displayName,
                    }))}
                    value={selectedHarness?.entry.id ?? ""}
                    onChange={(value) => {
                      const next = value ?? "";
                      setHarnessChoice(next);
                      const entry = reviewHarnesses.find((item) => item.entry.id === next);
                      setModelChoice(entry?.entry.defaultModel ?? entry?.entry.models[0]?.id ?? "");
                      setEffortChoice("");
                      setCheckChoices([]);
                      setAuthorized(null);
                      mutation.reset();
                    }}
                    isDisabled={
                      !catalogLoaded || reviewHarnesses.length === 0 || mutation.isPending
                    }
                    data-review-delegation-harness=""
                  />
                </StackItem>
                <StackItem size="fill">
                  <Selector
                    label="Reviewer model"
                    placement="below"
                    width="100%"
                    placeholder={
                      selectedHarness === undefined
                        ? "Choose a Harness first"
                        : !modelRequired
                          ? "Use the Harness default model"
                          : "Choose a reviewer model"
                    }
                    options={models.map((model) => ({
                      value: model.id,
                      label: model.label ?? model.id,
                    }))}
                    value={selectedModel?.id ?? ""}
                    onChange={(value) => {
                      setModelChoice(value ?? "");
                      setEffortChoice("");
                      mutation.reset();
                    }}
                    isDisabled={
                      selectedHarness === undefined || !modelRequired || mutation.isPending
                    }
                    data-review-delegation-model=""
                  />
                </StackItem>
              </Stack>
            )}

            {selectedHarness !== undefined && (
              <Stack gap={2} data-review-delegation-mode-control="">
                <SegmentedControl
                  label="Review mode"
                  size="sm"
                  value={modeChoice}
                  onChange={(value) => {
                    if (value === "verify" && !verificationAvailable) return;
                    setModeChoice(value === "verify" ? "verify" : "inspect");
                    setAuthorized(null);
                    mutation.reset();
                  }}
                  isDisabled={mutation.isPending}
                >
                  <SegmentedControlItem value="inspect" label="Inspect (Tests not run)" />
                  <SegmentedControlItem
                    value="verify"
                    label="Verify with tests"
                    isDisabled={!verificationAvailable || mutation.isPending}
                  />
                </SegmentedControl>
                {!state.verificationEnabled && (
                  <Text
                    as="p"
                    display="block"
                    type="supporting"
                    size="xsm"
                    color="secondary"
                    data-review-delegation-verification-disabled=""
                  >
                    Verification is disabled by this installation. Inspect remains available without
                    checks.
                  </Text>
                )}
                {state.verificationEnabled && !harnessVerification.available && (
                  <Text
                    as="p"
                    display="block"
                    type="supporting"
                    size="xsm"
                    color="secondary"
                    data-review-delegation-verification-unavailable=""
                  >
                    {`Verification is unavailable for this Harness: ${
                      harnessVerification.detail ?? "isolated checks were not proven."
                    }`}
                  </Text>
                )}
                {modeChoice === "verify" && verificationAvailable && (
                  <Stack gap={1} data-review-delegation-checks="">
                    <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                      Approved checks (choose exactly what the isolated Runner will execute)
                    </Text>
                    {harnessVerification.catalogRevision !== null && (
                      <Text
                        as="p"
                        display="block"
                        type="supporting"
                        size="xsm"
                        color="secondary"
                        data-review-delegation-catalog-revision={
                          harnessVerification.catalogRevision
                        }
                      >
                        {`Catalog revision ${harnessVerification.catalogRevision.slice(0, 12)}…`}
                      </Text>
                    )}
                    {harnessVerification.checks.map((check) => (
                      <Stack key={check.id} data-review-delegation-check={check.id}>
                        <CheckboxInput
                          label={check.label}
                          description={check.id}
                          value={selectedCheckIds.includes(check.id)}
                          onChange={(checked) => {
                            setCheckChoices((previous) =>
                              checked
                                ? [...previous.filter((id) => id !== check.id), check.id]
                                : previous.filter((id) => id !== check.id),
                            );
                            setAuthorized(null);
                            mutation.reset();
                          }}
                          isDisabled={mutation.isPending}
                        />
                      </Stack>
                    ))}
                  </Stack>
                )}
              </Stack>
            )}

            {suggestedModel !== null && suggestedModel !== selectedModel?.id && (
              <Text
                as="p"
                display="block"
                type="supporting"
                size="sm"
                color="secondary"
                data-review-delegation-suggestion=""
              >
                {`Different model suggestion: ${suggestedModel}. The implementation used ${
                  implementation?.model ?? "a different model"
                }; choose explicitly above.`}
              </Text>
            )}

            {selectedModel !== undefined && supportedEfforts.length > 0 && (
              <Selector
                label="Effort"
                isOptional
                placement="below"
                width="min(100%, 20rem)"
                placeholder="Use the model default effort"
                options={supportedEfforts.map((level) => ({
                  value: level,
                  label: effortLabel(level),
                }))}
                value={effectiveEffort}
                onChange={(value) => setEffortChoice(value ?? "")}
                hasClear
                isDisabled={mutation.isPending}
                data-review-delegation-effort=""
              />
            )}
          </>
        )}

        {nextStep !== undefined && (
          <Text
            as="p"
            display="block"
            type="supporting"
            color="secondary"
            data-review-delegation-next-step=""
          >
            {nextStep}
          </Text>
        )}

        {mutation.error !== null && (
          <FeedbackBanner
            status="error"
            role="alert"
            title="Could not delegate review"
            description={problemMessage(mutation.error, "Could not delegate this review attempt.")}
          />
        )}

        <Stack direction="horizontal" gap={2} wrap="wrap" vAlign="center">
          <Button
            type="button"
            variant="primary"
            size="sm"
            label="Delegate review"
            icon={<Icon icon={Send} />}
            isDisabled={!ready || mutation.isPending}
            onClick={() => {
              mutation.reset();
              setConfirmationChoice(selectedPreflight?.id);
              setAuthorized(selection);
            }}
            data-review-delegation-trigger=""
          />
        </Stack>

        <OverlayDialog
          isOpen={authorized !== null}
          onOpenChange={(open) => {
            if (!open && !mutation.isPending) setAuthorized(null);
          }}
          title="Confirm review selection"
          subtitle={issueLabel ?? issueId}
          width="36rem"
          purpose="form"
          footer={
            <OverlayDialogActions
              confirmLabel="Confirm and delegate review"
              isConfirmLoading={mutation.isPending}
              isConfirmDisabled={changed || !authorized || mutation.isPending}
              onConfirm={() => {
                if (authorized && !changed) mutation.mutate(authorized);
              }}
            />
          }
        >
          <Stack gap={3} data-review-delegation-dialog="">
            {changed && (
              <FeedbackBanner
                status="error"
                role="alert"
                title="Selection changed"
                description="The selected comparison, Runner, Harness or model is no longer current. Close this dialog and choose again."
                collapsible={false}
              />
            )}
            {!changed && selectedPreflight !== undefined && (
              <Stack gap={3} data-review-delegation-dialog-selection="">
                <Stack gap={1} data-review-delegation-dialog-comparison="">
                  <Heading level={3} color="inherit">
                    Issue and comparison
                  </Heading>
                  <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                    {`Runner ${runnerOption?.displayName ?? fleetRunner?.displayName ?? "Unavailable"} · Visit #${state.openVisit?.sequence ?? "?"}`}
                  </Text>
                  <Text
                    as="p"
                    display="block"
                    type="code"
                    size="sm"
                    color="primary"
                  >{`Base ${selectedPreflight.baseCommit}`}</Text>
                  <Text
                    as="p"
                    display="block"
                    type="code"
                    size="sm"
                    color="primary"
                  >{`Head ${selectedPreflight.headCommit}`}</Text>
                  <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
                    {`Requirements revision ${selectedPreflight.requirementsRevisionId}`}
                  </Text>
                </Stack>

                <Stack gap={1} data-review-delegation-dialog-reviewer="">
                  <Heading level={3} color="inherit">
                    Reviewer
                  </Heading>
                  <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                    {`Agent ${runnerOption?.agentName ?? "Runner Agent"} · Harness ${
                      selectedHarness?.entry.displayName ?? "unavailable"
                    } · Model ${
                      selectedModel?.label ??
                      selectedModel?.id ??
                      (modelChoice || "Harness default")
                    }${effectiveEffort === "" ? "" : ` · Effort ${effortLabel(effectiveEffort)}`}`}
                  </Text>
                </Stack>

                <Stack gap={1} data-review-delegation-dialog-execution="">
                  <Heading level={3} color="inherit">
                    Execution
                  </Heading>
                  <Text as="p" display="block" size="sm" weight="semibold" color="primary">
                    {modeChoice === "verify" ? "Verify with tests" : "Inspect · Tests not run"}
                  </Text>
                  {modeChoice === "verify" && verificationAvailable && (
                    <Stack gap={1} data-review-delegation-dialog-checks="">
                      <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                        {`Isolated checks selected (${selectedCheckIds.length}):`}
                      </Text>
                      {harnessVerification.checks
                        .filter((check) => selectedCheckIds.includes(check.id))
                        .map((check) => (
                          <Text
                            key={check.id}
                            as="p"
                            display="block"
                            type="supporting"
                            size="sm"
                            color="primary"
                            data-review-delegation-dialog-check={check.id}
                          >
                            {`${check.label} (${check.id}) · backend ${harnessVerification.backend ?? "bubblewrap"} · network isolated`}
                          </Text>
                        ))}
                      {harnessVerification.catalogRevision !== null && (
                        <Text
                          as="p"
                          display="block"
                          type="code"
                          size="xsm"
                          color="secondary"
                          data-review-delegation-dialog-catalog-revision={
                            harnessVerification.catalogRevision
                          }
                        >
                          {`Catalog revision ${harnessVerification.catalogRevision}`}
                        </Text>
                      )}
                    </Stack>
                  )}
                </Stack>

                <Stack gap={1} data-review-delegation-dialog-restrictions="">
                  <Heading level={3} color="inherit">
                    Restrictions
                  </Heading>
                  <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                    {modeChoice === "verify"
                      ? "The reviewer cannot access the implementation conversation, network or host. Only the selected checks may run. The Runner records results separately from the reviewer’s assessment."
                      : "The reviewer has no access to the implementation conversation, commands, network or host."}
                  </Text>
                </Stack>
              </Stack>
            )}
            {mutation.error !== null && (
              <FeedbackBanner
                status="error"
                role="alert"
                title="Could not delegate review"
                description={problemMessage(
                  mutation.error,
                  "Could not delegate this review attempt.",
                )}
              />
            )}
          </Stack>
        </OverlayDialog>
      </Stack>
    </Card>
  );
}
