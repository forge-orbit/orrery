import { describe, expect, it } from "vitest";
import {
  FixCommitConfirmation,
  FixCommitPreflight,
  FixCommitPreflightResultRequest,
  FixCommitPreflightStateResponse,
  HarnessCatalog,
  PINNED_COMMIT_SUPPORT_VERSION,
  type PinnedCommitSupport,
  ResolveFixCommitCommandPayload,
  RunnerCommand,
  mergeHarnessCatalog,
  pinnedCommitExecutionEligibility,
  pinnedCommitPreflightEligibility,
  stripHarnessCatalogReviewSupport,
} from "@orrery/contract";

const COMMIT_A = "a".repeat(40);
const NOW = "2026-12-29T00:00:00.000Z";

const capablePinnedSupport: PinnedCommitSupport = {
  version: PINNED_COMMIT_SUPPORT_VERSION,
  preflight: { version: PINNED_COMMIT_SUPPORT_VERSION, supported: true },
  execution: {
    version: PINNED_COMMIT_SUPPORT_VERSION,
    supported: false,
    reason: "Pinned-commit execution is not implemented in this Runner yet.",
  },
};

const fullPinnedSupport: PinnedCommitSupport = {
  version: PINNED_COMMIT_SUPPORT_VERSION,
  preflight: { version: PINNED_COMMIT_SUPPORT_VERSION, supported: true },
  execution: { version: PINNED_COMMIT_SUPPORT_VERSION, supported: true },
};

describe("pinned-commit capability contract (#443)", () => {
  it("fails closed when support is missing, wrong version, or unsupported", () => {
    expect(pinnedCommitPreflightEligibility(undefined)).toMatchObject({
      supported: false,
      reason: "pinned_commit_support_missing",
    });
    expect(pinnedCommitExecutionEligibility(null)).toMatchObject({
      supported: false,
      reason: "pinned_commit_support_missing",
    });
    expect(
      pinnedCommitPreflightEligibility({
        ...capablePinnedSupport,
        version: 2,
      }),
    ).toMatchObject({
      supported: false,
      reason: "pinned_commit_support_version_unsupported",
    });
    expect(
      pinnedCommitPreflightEligibility({
        ...capablePinnedSupport,
        preflight: { version: 2, supported: true },
      }),
    ).toMatchObject({
      supported: false,
      reason: "pinned_commit_support_version_unsupported",
    });
    expect(
      pinnedCommitExecutionEligibility({
        ...capablePinnedSupport,
        execution: { version: 2, supported: true },
      }),
    ).toMatchObject({
      supported: false,
      reason: "pinned_commit_support_version_unsupported",
    });
    expect(
      pinnedCommitPreflightEligibility({
        ...capablePinnedSupport,
        preflight: { version: 1, supported: false, reason: "no git" },
      }),
    ).toMatchObject({
      supported: false,
      reason: "pinned_commit_preflight_unsupported",
      detail: "no git",
    });
    expect(pinnedCommitExecutionEligibility(capablePinnedSupport)).toMatchObject({
      supported: false,
      reason: "pinned_commit_execution_unsupported",
      detail: "Pinned-commit execution is not implemented in this Runner yet.",
    });
  });

  it("accepts matching version and supported capabilities", () => {
    expect(pinnedCommitPreflightEligibility(capablePinnedSupport)).toEqual({ supported: true });
    expect(pinnedCommitExecutionEligibility(capablePinnedSupport).supported).toBe(false);
    expect(pinnedCommitExecutionEligibility(fullPinnedSupport)).toEqual({ supported: true });
  });

  it("strips pinnedCommitSupport across restarts and preserves it during catalog merges", () => {
    const withSupport = HarnessCatalog.parse({
      probedAt: NOW,
      pinnedCommitSupport: capablePinnedSupport,
      harnesses: [
        {
          id: "opencode",
          displayName: "OpenCode",
          defaultModel: "gpt-5",
          models: [
            {
              id: "gpt-5",
              reasoningDiscovery: "known",
              supportedEfforts: ["low", "high"],
              probedAt: NOW,
            },
          ],
          probedAt: NOW,
        },
      ],
    });
    const stripped = stripHarnessCatalogReviewSupport(withSupport);
    expect(stripped.pinnedCommitSupport).toBeUndefined();
    expect(stripped.harnesses[0]?.models[0]?.supportedEfforts).toEqual(["low", "high"]);

    const partialRefresh = HarnessCatalog.parse({
      probedAt: "2026-12-29T00:01:00.000Z",
      harnesses: [
        {
          id: "opencode",
          displayName: "OpenCode",
          defaultModel: "gpt-5",
          models: [
            {
              id: "gpt-5",
              reasoningDiscovery: "unknown",
              probedAt: "2026-12-29T00:01:00.000Z",
            },
          ],
          probedAt: "2026-12-29T00:01:00.000Z",
        },
      ],
    });
    const merged = mergeHarnessCatalog(withSupport, partialRefresh);
    expect(merged.pinnedCommitSupport).toEqual(capablePinnedSupport);
    expect(merged.harnesses[0]?.models[0]?.supportedEfforts).toEqual(["low", "high"]);

    const downgraded = mergeHarnessCatalog(
      withSupport,
      HarnessCatalog.parse({
        probedAt: "2026-12-29T00:02:00.000Z",
        pinnedCommitSupport: {
          ...capablePinnedSupport,
          preflight: { version: 1, supported: false, reason: "broken" },
        },
        harnesses: [],
      }),
    );
    expect(downgraded.pinnedCommitSupport?.preflight.supported).toBe(false);
  });

  it("parses resolve_fix_commit commands and single-commit preflight/confirmation schemas", () => {
    const payload = ResolveFixCommitCommandPayload.parse({
      preflightId: "pf-1",
      issueId: "issue-1",
      revision: "feature/fix",
    });
    const command = RunnerCommand.parse({
      commandId: "cmd-1",
      runnerId: "run-1",
      seq: 1,
      createdAt: NOW,
      expiresAt: NOW,
      dispatchId: null,
      dispatchAttemptId: null,
      kind: "resolve_fix_commit",
      payload,
    });
    expect(command.kind).toBe("resolve_fix_commit");

    expect(
      FixCommitPreflightResultRequest.parse({ state: "resolved", resolvedCommit: COMMIT_A }),
    ).toEqual({ state: "resolved", resolvedCommit: COMMIT_A });
    expect(
      FixCommitPreflightResultRequest.parse({ state: "failed", reason: "target_not_found" }),
    ).toEqual({ state: "failed", reason: "target_not_found" });
    expect(
      FixCommitPreflightResultRequest.safeParse({ state: "resolved", resolvedCommit: "short" })
        .success,
    ).toBe(false);

    const confirmation = FixCommitConfirmation.parse({
      id: "conf-1",
      preflightId: "pf-1",
      issueId: "issue-1",
      reviewVisitId: "visit-1",
      requirementsRevisionId: "rev-1",
      expectedReviewDispatchId: null,
      expectedReviewAttemptId: null,
      runnerId: "run-1",
      agentId: "agent-1",
      harness: "opencode",
      model: "gpt-5",
      effort: "high",
      resolvedCommit: COMMIT_A,
      confirmedByHumanId: "human-1",
      createdAt: NOW,
    });
    expect(confirmation.resolvedCommit).toBe(COMMIT_A);

    const preflight = FixCommitPreflight.parse({
      id: "pf-1",
      issueId: "issue-1",
      runnerId: "run-1",
      runnerDisplayName: "runner-a",
      agentId: "agent-1",
      harness: "opencode",
      model: "gpt-5",
      effort: "high",
      reviewVisitId: "visit-1",
      requirementsRevisionId: "rev-1",
      expectedReviewDispatchId: null,
      expectedReviewAttemptId: null,
      source: "manual",
      sourceReportId: null,
      state: "resolved",
      revisionInput: "feature/fix",
      resolvedCommit: COMMIT_A,
      failureReason: null,
      failureMessage: null,
      createdAt: NOW,
      resolvedAt: NOW,
      confirmation,
    });
    expect(preflight.source).toBe("manual");

    const state = FixCommitPreflightStateResponse.parse({
      issueId: "issue-1",
      enabled: true,
      openVisit: {
        id: "visit-1",
        sequence: 1,
        requirementsRevisionId: "rev-1",
        currentRequirementsRevisionId: "rev-1",
        requirementsChanged: false,
      },
      interruption: {
        issueId: "issue-1",
        visitId: "visit-1",
        attempt: null,
        warning: null,
      },
      eligibility: { eligible: true, reasons: [] },
      candidates: [],
      runners: [],
      preflights: [preflight],
    });
    expect(state.enabled).toBe(true);
  });
});
