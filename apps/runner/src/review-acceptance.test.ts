import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DispatchCommandPayload,
  HarnessCatalog,
  type HarnessReviewSupport,
} from "@orrery/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { SupervisionConfig } from "./config.ts";
import type { ConfinementBackend, ConfinementProof } from "./confinement.ts";
import type { HarnessDefinition } from "./harnesses.ts";
import type { ReviewChecksConfig } from "./review-checks.ts";
import { reviewChecksCatalogRevision } from "./review-checks.ts";
import {
  ReviewAcceptanceError,
  assertReviewExecutionCatalog,
  verifyReviewDispatchBeforeClaim,
} from "./review-acceptance.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function commitAll(cwd: string, message: string): string {
  git(cwd, ["add", "-A"]);
  git(cwd, [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-q",
    "-m",
    message,
  ]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

function makeRepo(): { repo: string; base: string; head: string } {
  const repo = mkdtempSync(join(tmpdir(), "orrery-review-accept-"));
  roots.push(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "unchanged.txt"), "same in both trees\n");
  writeFileSync(join(repo, "feature.txt"), "before\n");
  const base = commitAll(repo, "base");
  writeFileSync(join(repo, "feature.txt"), "after\n");
  const head = commitAll(repo, "head");
  return { repo, base, head };
}

const config: SupervisionConfig = {
  acp: { command: process.execPath, args: [] },
  acpOverridden: false,
  defaults: {},
  leaseRenewMs: 40_000,
  cancelGraceMs: 1_000,
  worktreeRoot: undefined,
};

const backend: ConfinementBackend = { name: "bubblewrap", executable: "/usr/bin/bwrap" };

const hiddenInspection: HarnessReviewSupport = {
  version: 1,
  inspection: {
    version: 1,
    supported: true,
    mode: "tool_only",
    backend: "bubblewrap",
    network: "isolated",
    denialVerified: true,
  },
};

const verificationLimits = {
  timeoutMs: 60_000,
  maxOutputBytes: 65_536,
  maxCpuSeconds: 60,
  maxAddressSpaceBytes: 1_073_741_824,
  maxFileSizeBytes: 16_777_216,
  maxOpenFiles: 256,
  maxWorkBytes: 67_108_864,
  maxTmpBytes: 16_777_216,
  maxProcesses: 64,
  maxRunMs: 120_000,
};

const checksConfig: ReviewChecksConfig = {
  checks: [
    {
      id: "unit",
      label: "Unit tests",
      command: "/usr/bin/true",
      args: [],
      env: {},
      timeoutMs: 60_000,
      requiresNetwork: false,
      requiredServices: [],
    },
  ],
  runtimePaths: [],
  path: undefined,
  limits: verificationLimits,
};

const checksRevision = reviewChecksCatalogRevision(checksConfig);

const hiddenVerification: HarnessReviewSupport = {
  ...hiddenInspection,
  verification: {
    version: 1,
    supported: true,
    mode: "isolated_checks",
    backend: "bubblewrap",
    network: "isolated",
    denialVerified: true,
    checks: [{ id: "unit", label: "Unit tests" }],
    limits: verificationLimits,
    catalogRevision: checksRevision,
  },
};

const checkProof = {
  backend: "bubblewrap" as const,
  verifiedAt: new Date().toISOString(),
  checks: [],
  verified: true,
};

function proto(harnessId = "review-stub"): HarnessDefinition {
  return {
    id: harnessId,
    displayName: harnessId,
    command: process.execPath,
    args: [],
    review: { integration: "tool-only" },
  };
}

function catalogWith(modelId = "model-a", harnessId = "review-stub"): HarnessCatalog {
  return HarnessCatalog.parse({
    probedAt: new Date().toISOString(),
    reviewSupport: { version: 1, targetResolution: { version: 1, supported: true } },
    harnesses: [
      {
        id: harnessId,
        displayName: harnessId,
        defaultModel: modelId,
        models: [{ id: modelId, reasoningDiscovery: "known", supportedEfforts: ["low"] }],
        probedAt: new Date().toISOString(),
        reviewSupport: hiddenInspection,
      },
    ],
  });
}

function commandFor(
  base: string,
  head: string,
  overrides: Record<string, unknown> = {},
): DispatchCommandPayload {
  return DispatchCommandPayload.parse({
    dispatchId: "dispatch-1",
    dispatchAttemptId: "attempt-1",
    issueId: "issue-1",
    projectId: "project-1",
    workspaceId: "workspace-1",
    agentId: "agent-1",
    purpose: "review",
    harness: "review-stub",
    model: "model-a",
    review: { baseSha: base, headSha: head, mode: "inspect", checkIds: [] },
    ...overrides,
  });
}

function optionsFor(repo: { repo: string; base: string; head: string }) {
  return {
    repoPath: repo.repo,
    command: commandFor(repo.base, repo.head),
    config,
    definitions: [proto()],
    reviewSupport: { "review-stub": hiddenInspection },
    catalog: catalogWith(),
    backend,
    prove: async (): Promise<ConfinementProof> => ({
      backend: "bubblewrap",
      verifiedAt: new Date().toISOString(),
      verified: true,
      checks: [],
    }),
  };
}

async function refusalOf(run: () => Promise<void>): Promise<ReviewAcceptanceError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ReviewAcceptanceError) return error;
    throw error;
  }
  throw new Error("expected a ReviewAcceptanceError");
}

describe("verifyReviewDispatchBeforeClaim", () => {
  it("accepts an intact pinned pair with the confirmed Harness, model, support and proof", async () => {
    const repo = makeRepo();
    const options = optionsFor(repo);
    let proved = 0;
    await expect(
      verifyReviewDispatchBeforeClaim({
        ...options,
        prove: async (candidate) => {
          proved += 1;
          expect(candidate.name).toBe("bubblewrap");
          return {
            backend: "bubblewrap",
            verifiedAt: new Date().toISOString(),
            verified: true,
            checks: [],
          };
        },
      }),
    ).resolves.toBeUndefined();
    expect(proved).toBe(1);
  });

  it("leaves legacy/implementation commands untouched", async () => {
    const command = DispatchCommandPayload.parse({
      dispatchId: "dispatch-1",
      dispatchAttemptId: "attempt-1",
      issueId: "issue-1",
      projectId: "project-1",
      workspaceId: "workspace-1",
      agentId: "agent-1",
    });
    await expect(
      verifyReviewDispatchBeforeClaim({
        repoPath: "/not/a/repository",
        command,
        config,
        definitions: [],
        reviewSupport: {},
        catalog: catalogWith(),
        backend,
        prove: async () => {
          throw new Error("proof must not run for legacy implementation commands");
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("refuses a review command without its pinned pair or a verify selection", async () => {
    const repo = makeRepo();
    const missing = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...optionsFor(repo),
        command: commandFor(repo.base, repo.head, { review: undefined }),
      }),
    );
    expect(missing.reason).toBe("review_target_required");
    const emptySelection = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...optionsFor(repo),
        command: commandFor(repo.base, repo.head, {
          review: {
            baseSha: repo.base,
            headSha: repo.head,
            mode: "verify",
            checkIds: [],
            catalogRevision: checksRevision,
          },
        }),
      }),
    );
    expect(emptySelection.reason).toBe("review_check_not_allowed");
    const unsupported = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...optionsFor(repo),
        command: commandFor(repo.base, repo.head, {
          review: {
            baseSha: repo.base,
            headSha: repo.head,
            mode: "verify",
            checkIds: ["unit"],
            catalogRevision: checksRevision,
          },
        }),
      }),
    );
    expect(unsupported.reason).toBe("review_verification_unsupported");
    const inspectWithChecks = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...optionsFor(repo),
        command: commandFor(repo.base, repo.head, {
          review: { baseSha: repo.base, headSha: repo.head, mode: "inspect", checkIds: ["unit"] },
        }),
      }),
    );
    expect(inspectWithChecks.reason).toBe("review_check_not_allowed");
  });

  it("refuses missing/non-tool-only Harness and missing/unknown models before resolution", async () => {
    const repo = makeRepo();
    const missingHarness = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({ ...optionsFor(repo), definitions: [] }),
    );
    expect(missingHarness.reason).toBe("review_harness_unavailable");
    const notToolOnly = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...optionsFor(repo),
        definitions: [{ ...proto(), review: undefined }],
      }),
    );
    expect(notToolOnly.reason).toBe("review_inspection_unsupported");
    const noModel = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...optionsFor(repo),
        command: commandFor(repo.base, repo.head, { model: undefined }),
      }),
    );
    expect(noModel.reason).toBe("review_model_unavailable");
    const badModel = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...optionsFor(repo),
        command: commandFor(repo.base, repo.head, { model: "unreported" }),
      }),
    );
    expect(badModel.reason).toBe("review_model_unavailable");
  });

  it("refuses unverified support and a failed fresh confinement proof", async () => {
    const repo = makeRepo();
    const unsupported = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...optionsFor(repo),
        reviewSupport: {},
      }),
    );
    expect(unsupported.reason).toBe("review_support_missing");
    const failedProof = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...optionsFor(repo),
        prove: async () => ({
          backend: "bubblewrap",
          verifiedAt: new Date().toISOString(),
          verified: false,
          failure: "denial proof failed",
          checks: [],
        }),
      }),
    );
    expect(failedProof.reason).toBe("review_inspection_unverified");
    expect(failedProof.message).toContain("denial proof failed");
  });

  it("accepts verify only after re-proving the selected catalog and check isolation", async () => {
    const repo = makeRepo();
    let inspectionProofs = 0;
    let checkProofs = 0;
    await expect(
      verifyReviewDispatchBeforeClaim({
        ...optionsFor(repo),
        command: commandFor(repo.base, repo.head, {
          review: {
            baseSha: repo.base,
            headSha: repo.head,
            mode: "verify",
            checkIds: ["unit"],
            catalogRevision: checksRevision,
          },
        }),
        reviewSupport: { "review-stub": hiddenVerification },
        reviewChecks: checksConfig,
        prlimitPath: "/usr/bin/prlimit",
        prove: async () => {
          inspectionProofs += 1;
          return {
            backend: "bubblewrap",
            verifiedAt: new Date().toISOString(),
            checks: [],
            verified: true,
          };
        },
        proveChecks: async (checkOptions) => {
          checkProofs += 1;
          expect(checkOptions.repoPath).toBe(repo.repo);
          expect(checkOptions.limits.maxProcesses).toBe(64);
          return checkProof;
        },
      }),
    ).resolves.toBeUndefined();
    expect(inspectionProofs).toBe(1);
    expect(checkProofs).toBe(1);
  });

  it("refuses verify when the local catalog or check-isolation proof changed", async () => {
    const repo = makeRepo();
    const verifyCommand = commandFor(repo.base, repo.head, {
      review: {
        baseSha: repo.base,
        headSha: repo.head,
        mode: "verify",
        checkIds: ["unit"],
        catalogRevision: checksRevision,
      },
    });
    const base = {
      ...optionsFor(repo),
      command: verifyCommand,
      reviewSupport: { "review-stub": hiddenVerification },
      reviewChecks: checksConfig,
      prlimitPath: "/usr/bin/prlimit",
    };
    const unknown = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({ ...base, reviewChecks: undefined }),
    );
    expect(unknown.reason).toBe("review_verification_unsupported");
    const changed = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...base,
        reviewChecks: {
          ...checksConfig,
          checks: [{ ...checksConfig.checks[0]!, label: "Changed label" }],
        },
      }),
    );
    expect(changed.reason).toBe("review_catalog_changed");
    const changedArgsSameIdLabel = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...base,
        reviewChecks: {
          ...checksConfig,
          checks: [{ ...checksConfig.checks[0]!, args: ["--changed-command"] }],
        },
      }),
    );
    expect(changedArgsSameIdLabel.reason).toBe("review_catalog_changed");
    const changedLimitsSameIdLabel = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...base,
        reviewChecks: {
          ...checksConfig,
          limits: { ...checksConfig.limits, maxProcesses: checksConfig.limits.maxProcesses - 1 },
        },
      }),
    );
    expect(changedLimitsSameIdLabel.reason).toBe("review_catalog_changed");
    expect(
      reviewChecksCatalogRevision({
        ...checksConfig,
        checks: [{ ...checksConfig.checks[0]!, args: ["--changed-command"] }],
      }),
    ).not.toBe(checksRevision);
    expect(
      reviewChecksCatalogRevision({
        ...checksConfig,
        limits: { ...checksConfig.limits, maxProcesses: checksConfig.limits.maxProcesses - 1 },
      }),
    ).not.toBe(checksRevision);
    const failedProof = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...base,
        proveChecks: async () => ({
          ...checkProof,
          verified: false,
          failure: "socket allowed",
        }),
      }),
    );
    expect(failedProof.reason).toBe("review_verification_unverified");
    expect(failedProof.message).toContain("socket allowed");
    const removedCheck = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim({
        ...base,
        reviewChecks: { ...checksConfig, checks: [] },
      }),
    );
    expect(removedCheck.reason).toBe("review_verification_unsupported");

    const savedConfigDir = process.env.ORRERY_RUNNER_CONFIG_DIR;
    process.env.ORRERY_RUNNER_CONFIG_DIR = "/usr/bin";
    try {
      const runtimeChecks = { ...checksConfig, runtimePaths: ["/usr/bin/env"] };
      const runtimeRevision = reviewChecksCatalogRevision(runtimeChecks);
      const runtimeSupport: HarnessReviewSupport = {
        ...hiddenVerification,
        verification: {
          ...hiddenVerification.verification!,
          catalogRevision: runtimeRevision,
        },
      };
      const blockedRuntimePath = await refusalOf(() =>
        verifyReviewDispatchBeforeClaim({
          ...optionsFor(repo),
          command: commandFor(repo.base, repo.head, {
            review: {
              baseSha: repo.base,
              headSha: repo.head,
              mode: "verify",
              checkIds: ["unit"],
              catalogRevision: runtimeRevision,
            },
          }),
          reviewSupport: { "review-stub": runtimeSupport },
          reviewChecks: runtimeChecks,
          prlimitPath: "/usr/bin/prlimit",
        }),
      );
      expect(blockedRuntimePath.reason).toBe("review_verification_unverified");
      expect(blockedRuntimePath.message).toContain("inside Runner or repository state");
    } finally {
      if (savedConfigDir === undefined) delete process.env.ORRERY_RUNNER_CONFIG_DIR;
      else process.env.ORRERY_RUNNER_CONFIG_DIR = savedConfigDir;
    }
  });

  it("refuses a missing commit or missing required unchanged content", async () => {
    const repo = makeRepo();
    const headPath = join(repo.repo, ".git", "objects", repo.head.slice(0, 2), repo.head.slice(2));
    rmSync(headPath);
    const missingCommit = await refusalOf(() => verifyReviewDispatchBeforeClaim(optionsFor(repo)));
    expect(missingCommit.reason).toBe("review_target_unavailable");

    const intact = makeRepo();
    const blob = git(intact.repo, ["rev-parse", `${intact.base}:unchanged.txt`]);
    rmSync(join(intact.repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const missingContent = await refusalOf(() =>
      verifyReviewDispatchBeforeClaim(optionsFor(intact)),
    );
    expect(missingContent.reason).toBe("review_content_unavailable");
  });

  it("rechecks capability, catalog revision and selection again before execution", async () => {
    const intact = {
      support: hiddenVerification,
      harnessId: "review-stub",
      checkIds: ["unit"] as const,
      catalogRevision: checksRevision,
      reviewChecks: checksConfig,
    };
    expect(assertReviewExecutionCatalog(intact)).toBe(checksConfig);

    const lostCapability = await refusalOf(async () => {
      assertReviewExecutionCatalog({
        ...intact,
        support: {
          ...hiddenVerification,
          verification: {
            ...hiddenVerification.verification!,
            denialVerified: false,
            reason: "proof lost",
          },
        },
      });
    });
    expect(lostCapability.reason).toBe("review_verification_unverified");

    const changedAdvertisedCatalog = await refusalOf(async () => {
      assertReviewExecutionCatalog({
        ...intact,
        support: {
          ...hiddenVerification,
          verification: {
            ...hiddenVerification.verification!,
            catalogRevision: "b".repeat(64),
          },
        },
      });
    });
    expect(changedAdvertisedCatalog.reason).toBe("review_catalog_changed");

    const changedDeclaration = await refusalOf(async () => {
      assertReviewExecutionCatalog({
        ...intact,
        reviewChecks: {
          ...checksConfig,
          checks: [{ ...checksConfig.checks[0]!, args: ["--changed-after-claim"] }],
        },
      });
    });
    expect(changedDeclaration.reason).toBe("review_catalog_changed");

    const missingRevision = await refusalOf(async () => {
      assertReviewExecutionCatalog({ ...intact, catalogRevision: null });
    });
    expect(missingRevision.reason).toBe("review_catalog_changed");

    const unknownCheck = await refusalOf(async () => {
      assertReviewExecutionCatalog({ ...intact, checkIds: ["not-approved"] });
    });
    expect(unknownCheck.reason).toBe("review_check_not_allowed");

    const noChecksConfigured = await refusalOf(async () => {
      assertReviewExecutionCatalog({ ...intact, reviewChecks: { ...checksConfig, checks: [] } });
    });
    expect(noChecksConfigured.reason).toBe("review_verification_unsupported");
  });
});
