import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import {
  reviewInspectionEligibility,
  type ActiveWorkSession,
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
import { reviewAttemptsQueryKey, reviewReportsQueryKey } from "../review-reports/index.ts";
import { createDispatch } from "./commands.ts";
import {
  issueDispatchesQueryKey,
  reviewPreflightStateQuery,
  workspaceRunnersQuery,
} from "./queries.ts";
import { reviewPreflightIsCurrent } from "./review-preflight.ts";

export interface ReviewImplementationInfo {
  agentName?: string | null | undefined;
  harness?: string | null | undefined;
  model?: string | null | undefined;
}

export interface ReviewDelegationCardProps {
  issueId: string;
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
            Delegate review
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
      state={stateQuery.data}
      fleetData={fleetQuery.data}
      fleetLoaded={fleetQuery.isSuccess}
      canDelegate={canDelegate}
      activeSession={activeSession}
      implementation={implementation}
    />
  );
}

export interface ReviewDelegationFormProps {
  issueId: string;
  state: ReviewPreflightStateResponse;
  fleetData: WorkspaceRunnersFleet | undefined;
  fleetLoaded: boolean;
  canDelegate: boolean;
  activeSession?: ActiveWorkSession | undefined;
  implementation?: ReviewImplementationInfo | null | undefined;
}

/** The loaded review delegation form, exported for deterministic component tests. */
export function ReviewDelegationForm({
  issueId,
  state,
  fleetData,
  fleetLoaded,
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
  const [dialogOpen, setDialogOpen] = useState(false);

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
  }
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
    (!modelRequired || selectedModel !== undefined);

  const nextStep = !canDelegate
    ? "Only a human with Contribute or Manage access who owns a Runner can delegate a review."
    : confirmed.length === 0
      ? "Preview and confirm a comparison in Review comparison above before delegating a review."
      : selectedPreflight === undefined
        ? "Choose a confirmed comparison."
        : selectedHarness === undefined
          ? "Choose a review-capable Harness and model for this Runner."
          : modelRequired && selectedModel === undefined
            ? "Choose the reviewer model."
            : undefined;

  const mutation = useMutation({
    mutationFn: () => {
      if (
        selectedPreflight === undefined ||
        selectedHarness === undefined ||
        fleetRunner === undefined
      ) {
        throw new Error("The review selection is incomplete.");
      }
      return createDispatch(issueId, {
        runnerId: selectedPreflight.runnerId,
        purpose: "review",
        reviewConfirmationId: selectedPreflight.confirmation.id,
        harness: selectedHarness.entry.id,
        ...(modelChoice === "" ? {} : { model: modelChoice }),
        ...(effectiveEffort === "" ? {} : { effort: effectiveEffort }),
        mode: "inspect",
      });
    },
    onError: async () => {
      // A stale confirmation or conflict must immediately refresh the pair,
      // visit and requirements state behind the selection.
      await invalidateIssueReviewQueries(queryClient, issueId);
    },
    onSuccess: async (dispatch) => {
      toast({
        body: `Delegated review to ${
          fleetRunner?.displayName ?? selectedPreflight?.runnerDisplayName ?? "Runner"
        }.`,
      });
      setDialogOpen(false);
      await Promise.all([
        invalidateIssueReviewQueries(queryClient, issueId),
        queryClient.invalidateQueries({ queryKey: issueDispatchesQueryKey(issueId) }),
        queryClient.invalidateQueries({ queryKey: reviewAttemptsQueryKey(issueId) }),
        queryClient.invalidateQueries({ queryKey: reviewReportsQueryKey(issueId) }),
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
            Delegate review
          </Heading>
          <Token
            label={ready ? "Ready" : "Unavailable"}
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
          Start a fresh, confined, tool-only inspection of one confirmed comparison. Need input on
          the issue or a pending handoff first? Waiting work stays separate from the selected
          comparison.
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

        {canDelegate && (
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
                } file(s)`,
              }))}
              value={selectedPreflight?.id ?? ""}
              onChange={(value) => {
                setConfirmationChoice(value ?? "");
                setHarnessChoice("");
                setModelChoice("");
                setEffortChoice("");
                setDialogOpen(false);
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
                  {"Mode Inspect (Tests not run)"}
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
                      !fleetLoaded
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
              setDialogOpen(true);
            }}
            data-review-delegation-trigger=""
          />
        </Stack>

        <Dialog
          isOpen={dialogOpen}
          onOpenChange={(open) => {
            if (!open) setDialogOpen(false);
          }}
          width={480}
          purpose="form"
        >
          <Layout
            header={
              <DialogHeader
                title="Confirm review selection"
                hasDivider
                onOpenChange={(open) => {
                  if (!open) setDialogOpen(false);
                }}
              />
            }
            content={
              <LayoutContent isScrollable>
                <Stack gap={3} data-review-delegation-dialog="">
                  {!ready && (
                    <FeedbackBanner
                      status="error"
                      role="alert"
                      title="Selection changed"
                      description="The selected comparison, Runner, Harness or model is no longer current. Close this dialog and choose again."
                      collapsible={false}
                    />
                  )}
                  {selectedPreflight !== undefined && (
                    <Stack gap={1} data-review-delegation-dialog-selection="">
                      <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                        {`Issue visit #${state.openVisit?.sequence ?? "?"} · Pair ${selectedPreflight.baseCommit}..${selectedPreflight.headCommit}`}
                      </Text>
                      <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                        {`Runner ${runnerOption?.displayName ?? fleetRunner?.displayName ?? "Unavailable"} · Agent ${
                          runnerOption?.agentName ?? "Runner Agent"
                        }`}
                      </Text>
                      <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                        {`Harness ${selectedHarness?.entry.displayName ?? "unavailable"} · Model ${
                          selectedModel?.label ??
                          selectedModel?.id ??
                          (modelChoice || "Harness default")
                        }${effectiveEffort === "" ? "" : ` · Effort ${effortLabel(effectiveEffort)}`}`}
                      </Text>
                      <Text as="p" display="block" type="supporting" size="sm" color="secondary">
                        Mode Inspect (Tests not run). This starts a fresh review run in an isolated
                        confinement with no implementation conversation, commands, network or host
                        access.
                      </Text>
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
              </LayoutContent>
            }
            footer={
              <LayoutFooter hasDivider>
                <Stack direction="horizontal" gap={2} justify="end">
                  <Button
                    type="button"
                    variant="secondary"
                    label="Cancel"
                    isDisabled={mutation.isPending}
                    onClick={() => setDialogOpen(false)}
                  />
                  <Button
                    type="button"
                    variant="primary"
                    label="Confirm and delegate review"
                    icon={<Icon icon={Send} />}
                    isDisabled={!ready || mutation.isPending}
                    isLoading={mutation.isPending}
                    onClick={() => mutation.mutate()}
                    data-review-delegation-confirm=""
                  />
                </Stack>
              </LayoutFooter>
            }
          />
        </Dialog>
      </Stack>
    </Card>
  );
}
