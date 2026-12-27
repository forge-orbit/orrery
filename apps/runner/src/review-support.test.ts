import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_HARNESS_CATALOG,
  HarnessCatalog,
  mergeHarnessCatalog,
  reviewTargetResolutionEligibility,
  reviewVerificationEligibility,
} from "@orrery/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfinementBackend, ConfinementProof } from "./confinement.ts";
import type { HarnessDefinition } from "./harnesses.ts";
import {
  assertCheckVerification,
  assertConfinedInspection,
  detectReviewSupport,
  ReviewCapabilityError,
  withReviewSupport,
} from "./review-support.ts";
import {
  parseReviewChecksConfig,
  reviewChecksCatalogRevision,
  type ReviewCheckIsolationProof,
} from "./review-checks.ts";
import { catalogWithProbedModel } from "./catalog.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "orrery-review-support-"));
  roots.push(root);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", root, "config", "user.name", "Test"]);
  execFileSync("git", [
    "-C",
    root,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "base",
  ]);
  return root;
}

const fakeBackend: ConfinementBackend = { name: "bubblewrap", executable: "/usr/bin/bwrap" };

function verifiedProof(): ConfinementProof {
  return {
    backend: "bubblewrap",
    verifiedAt: new Date().toISOString(),
    verified: true,
    checks: [],
  };
}

function passedCheckProof(): ReviewCheckIsolationProof {
  return {
    backend: "bubblewrap",
    verifiedAt: new Date().toISOString(),
    checks: [],
    verified: true,
  };
}

function harness(
  id: string,
  command: string,
  review?: HarnessDefinition["review"],
): HarnessDefinition {
  return {
    id,
    displayName: id,
    command,
    args: [],
    ...(review === undefined ? {} : { review }),
  };
}

describe("deriveReviewSupport", () => {
  it("advertises target resolution and refuses inspection without a proven backend", async () => {
    const repo = makeRepo();
    const support = await detectReviewSupport({
      repoPath: repo,
      harnesses: [harness("opencode", process.execPath, { integration: "tool-only" })],
      backend: undefined,
      pathEnv: "/definitely/not/a/path",
    });

    expect(support.runner.version).toBe(1);
    expect(support.runner.targetResolution).toEqual({ version: 1, supported: true });
    expect(reviewTargetResolutionEligibility(support.runner)).toEqual({ supported: true });
    expect(support.harnesses.opencode).toMatchObject({
      version: 1,
      inspection: {
        version: 1,
        supported: false,
        denialVerified: false,
        reason: expect.stringContaining("bubblewrap"),
      },
    });
  });

  it("refuses target resolution outside a git work tree", async () => {
    const directory = mkdtempSync(join(tmpdir(), "orrery-review-support-plain-"));
    roots.push(directory);
    const support = await detectReviewSupport({
      repoPath: directory,
      harnesses: [],
      backend: undefined,
      pathEnv: "/definitely/not/a/path",
    });

    expect(support.runner.targetResolution).toMatchObject({
      supported: false,
      reason: expect.stringContaining("Git"),
    });
  });

  it("only qualifies harnesses once the denial proof passed", async () => {
    const repo = makeRepo();
    const support = await detectReviewSupport({
      repoPath: repo,
      harnesses: [harness("opencode", process.execPath, { integration: "tool-only" })],
      backend: fakeBackend,
      prove: async () => verifiedProof(),
    });

    expect(support.harnesses.opencode).toMatchObject({
      version: 1,
      inspection: {
        version: 1,
        supported: true,
        mode: "tool_only",
        backend: "bubblewrap",
        network: "isolated",
        denialVerified: true,
      },
    });
    expect(support.harnesses.opencode?.verification).toMatchObject({
      supported: false,
      denialVerified: false,
      reason: expect.stringContaining("checks.json"),
    });
    expect(support.proof?.verified).toBe(true);
  });

  it("keeps an unverified backend from advertising inspection", async () => {
    const repo = makeRepo();
    const support = await detectReviewSupport({
      repoPath: repo,
      harnesses: [harness("opencode", process.execPath, { integration: "tool-only" })],
      backend: fakeBackend,
      prove: async () => ({
        backend: "bubblewrap",
        verifiedAt: new Date().toISOString(),
        verified: false,
        checks: [],
        failure: "setting up uid map: Permission denied",
      }),
    });

    expect(support.harnesses.opencode?.inspection).toMatchObject({
      supported: false,
      denialVerified: false,
      reason: expect.stringContaining("Permission denied"),
    });
  });

  it("only qualifies explicitly declared tool-only harnesses", async () => {
    const repo = makeRepo();
    const support = await detectReviewSupport({
      repoPath: repo,
      harnesses: [
        // The built-in coding presets are agentic: undeclared means ineligible.
        harness("opencode", process.execPath),
        harness("missing-binary", "definitely-not-installed-harness-xyz", {
          integration: "tool-only",
        }),
        harness("needs-config", process.execPath, {
          integration: "tool-only",
          readOnlyPaths: ["/definitely/missing/config"],
        }),
        harness("fine", process.execPath, { integration: "tool-only" }),
      ],
      backend: fakeBackend,
      prove: async () => verifiedProof(),
    });

    expect(support.harnesses.opencode?.inspection).toMatchObject({
      supported: false,
      reason: expect.stringContaining("not declared as a tool-only review"),
    });
    expect(support.harnesses["missing-binary"]?.inspection).toMatchObject({ supported: false });
    expect(support.harnesses["needs-config"]?.inspection).toMatchObject({ supported: false });
    expect(support.harnesses.fine?.inspection.supported).toBe(true);
  });
});

describe("withReviewSupport", () => {
  it("attaches the typed advertisement to the catalog and its harness entries", async () => {
    const repo = makeRepo();
    const support = await detectReviewSupport({
      repoPath: repo,
      harnesses: [harness("opencode", process.execPath, { integration: "tool-only" })],
      backend: fakeBackend,
      prove: async () => verifiedProof(),
    });
    const catalog = withReviewSupport(
      {
        probedAt: new Date().toISOString(),
        harnesses: [
          {
            id: "opencode",
            displayName: "OpenCode",
            defaultModel: "stub-fast",
            models: [],
            probedAt: new Date().toISOString(),
          },
        ],
      },
      support,
    );

    const parsed = HarnessCatalog.parse(JSON.parse(JSON.stringify(catalog)));
    expect(parsed.reviewSupport?.targetResolution.supported).toBe(true);
    expect(parsed.harnesses[0]?.reviewSupport?.inspection.supported).toBe(true);
    expect(withReviewSupport(EMPTY_HARNESS_CATALOG, support).reviewSupport).toBeDefined();
  });

  it("keeps the runner-level capability through a model-probe refresh", () => {
    const reviewSupport = {
      version: 1,
      targetResolution: { version: 1, supported: true },
    };
    const refreshed = catalogWithProbedModel(
      { ...EMPTY_HARNESS_CATALOG, reviewSupport },
      { id: "local-reviewer", displayName: "Local reviewer", command: "agent", args: [] },
      { id: "model-1", reasoningDiscovery: "known", supportedEfforts: [] },
    );

    expect(refreshed.reviewSupport).toEqual(reviewSupport);
  });

  it("survives a catalog merge so a later model refresh cannot erase the capability", async () => {
    const repo = makeRepo();
    const support = await detectReviewSupport({
      repoPath: repo,
      harnesses: [harness("opencode", process.execPath, { integration: "tool-only" })],
      backend: fakeBackend,
      prove: async () => verifiedProof(),
    });
    const probedAt = new Date().toISOString();
    const stored = withReviewSupport(
      {
        probedAt,
        harnesses: [
          {
            id: "opencode",
            displayName: "OpenCode",
            defaultModel: "stub-fast",
            models: [],
            probedAt,
          },
        ],
      },
      support,
    );
    const refreshed = mergeHarnessCatalog(stored, {
      probedAt: new Date(Date.now() + 1000).toISOString(),
      harnesses: [
        {
          id: "opencode",
          displayName: "OpenCode",
          defaultModel: "stub-fast",
          models: [],
          probedAt: new Date(Date.now() + 1000).toISOString(),
        },
      ],
    });

    expect(refreshed.reviewSupport?.targetResolution.supported).toBe(true);
    expect(refreshed.harnesses[0]?.reviewSupport?.inspection.supported).toBe(true);
  });
});

describe("assertConfinedInspection", () => {
  const supported = {
    version: 1,
    inspection: {
      version: 1,
      supported: true,
      mode: "tool_only" as const,
      backend: "bubblewrap" as const,
      network: "isolated" as const,
      denialVerified: true,
    },
  };

  it("returns the enforced mode and backend when the harness qualifies", () => {
    expect(assertConfinedInspection(supported, "opencode")).toEqual({
      mode: "tool_only",
      backend: "bubblewrap",
      network: "isolated",
    });
  });

  it("refuses an older Runner, an unknown version and an unverified host locally", () => {
    const missing = capture(() => assertConfinedInspection(undefined, "opencode"));
    expect(missing).toBeInstanceOf(ReviewCapabilityError);
    expect(capabilityReason(missing)).toBe("review_support_missing");

    const future = capture(() =>
      assertConfinedInspection({ ...supported, version: 2 }, "opencode"),
    );
    expect(capabilityReason(future)).toBe("review_support_version_unsupported");

    const unverified = capture(() =>
      assertConfinedInspection(
        {
          version: 1,
          inspection: {
            version: 1,
            supported: true,
            mode: "tool_only",
            backend: "bubblewrap",
            network: "isolated",
            denialVerified: false,
          },
        },
        "opencode",
      ),
    );
    expect(capabilityReason(unverified)).toBe("review_inspection_unverified");
  });
});

describe("verification capability (#416)", () => {
  const checks = parseReviewChecksConfig(
    [
      { id: "unit", label: "Unit tests", command: process.execPath, args: ["--test"] },
      { id: "lint", label: "Lint", command: process.execPath, args: ["lint.mjs"] },
    ],
    "test-checks.json",
  );
  const catalogRevision = reviewChecksCatalogRevision(checks);

  it("advertises verification per runner and harness only after the check proof passed", async () => {
    const repo = makeRepo();
    const support = await detectReviewSupport({
      repoPath: repo,
      harnesses: [
        harness("opencode", process.execPath, { integration: "tool-only" }),
        harness("plain", process.execPath),
      ],
      backend: fakeBackend,
      prove: async () => verifiedProof(),
      checks,
      prlimitPath: "/usr/bin/prlimit",
      proveChecks: async (checkOptions) => {
        expect(checkOptions.repoPath).toBe(repo);
        return passedCheckProof();
      },
    });

    expect(support.runner.verification).toMatchObject({
      version: 1,
      supported: true,
      mode: "isolated_checks",
      backend: "bubblewrap",
      network: "isolated",
      denialVerified: true,
      checks: [
        { id: "unit", label: "Unit tests" },
        { id: "lint", label: "Lint" },
      ],
    });
    expect(support.harnesses.opencode?.verification?.supported).toBe(true);
    // A harness that cannot inspect can never silently run checks instead.
    expect(support.harnesses.plain?.verification).toMatchObject({
      supported: false,
      denialVerified: false,
      reason: expect.stringContaining("not declared as a tool-only"),
    });
    expect(support.harnesses.opencode?.inspection.mode).toBe("tool_only");
    expect(reviewVerificationEligibility(support.harnesses.opencode)).toEqual({
      supported: true,
      mode: "isolated_checks",
      backend: "bubblewrap",
      network: "isolated",
      checkIds: ["unit", "lint"],
      catalogRevision,
    });
    expect(
      assertCheckVerification(support.harnesses.opencode, "opencode", "isolated_checks", ["lint"]),
    ).toEqual({
      mode: "isolated_checks",
      backend: "bubblewrap",
      network: "isolated",
      checkIds: ["lint"],
      catalogRevision,
    });
  });

  it("refuses verification when the check proof fails or no allowlist exists", async () => {
    const repo = makeRepo();
    const failed = await detectReviewSupport({
      repoPath: repo,
      harnesses: [harness("opencode", process.execPath, { integration: "tool-only" })],
      backend: fakeBackend,
      prove: async () => verifiedProof(),
      checks,
      prlimitPath: "/usr/bin/prlimit",
      proveChecks: async () => ({
        backend: "bubblewrap",
        verifiedAt: new Date().toISOString(),
        checks: [],
        verified: false,
        failure: "user namespaces are restricted",
      }),
    });
    expect(failed.harnesses.opencode?.verification).toMatchObject({
      supported: false,
      denialVerified: false,
      reason: expect.stringContaining("user namespaces"),
    });

    const unconfigured = await detectReviewSupport({
      repoPath: repo,
      harnesses: [harness("opencode", process.execPath, { integration: "tool-only" })],
      backend: fakeBackend,
      prove: async () => verifiedProof(),
    });
    expect(unconfigured.runner.verification).toMatchObject({ supported: false });
    expect(unconfigured.harnesses.opencode?.verification?.reason).toContain("checks.json");
  });

  it("refuses verification when an approved runtime path lies inside the repository", async () => {
    const withToolchain = { ...checks, runtimePaths: ["/usr/bin/env"] };
    const support = await detectReviewSupport({
      repoPath: "/usr/bin",
      harnesses: [harness("opencode", process.execPath, { integration: "tool-only" })],
      backend: fakeBackend,
      prove: async () => verifiedProof(),
      checks: withToolchain,
      prlimitPath: "/usr/bin/prlimit",
    });
    expect(support.runner.verification).toMatchObject({
      supported: false,
      denialVerified: false,
      reason: expect.stringContaining("inside Runner or repository state"),
    });
    expect(support.harnesses.opencode?.verification).toMatchObject({
      supported: false,
      denialVerified: false,
      reason: expect.stringContaining("inside Runner or repository state"),
    });
  });

  it("refuses verification when an approved runtime path lies inside Runner config or state", async () => {
    const repo = makeRepo();
    const saved = process.env.ORRERY_RUNNER_CONFIG_DIR;
    process.env.ORRERY_RUNNER_CONFIG_DIR = "/usr/bin";
    try {
      const support = await detectReviewSupport({
        repoPath: repo,
        harnesses: [harness("opencode", process.execPath, { integration: "tool-only" })],
        backend: fakeBackend,
        prove: async () => verifiedProof(),
        checks: { ...checks, runtimePaths: ["/usr/bin/env"] },
        prlimitPath: "/usr/bin/prlimit",
      });
      expect(support.runner.verification).toMatchObject({
        supported: false,
        denialVerified: false,
        reason: expect.stringContaining("inside Runner or repository state"),
      });
      expect(support.harnesses.opencode?.verification).toMatchObject({
        supported: false,
        denialVerified: false,
        reason: expect.stringContaining("inside Runner or repository state"),
      });
    } finally {
      if (saved === undefined) delete process.env.ORRERY_RUNNER_CONFIG_DIR;
      else process.env.ORRERY_RUNNER_CONFIG_DIR = saved;
    }
  });

  it("refuses an unknown check id and an older runner without a verification advertisement", () => {
    const older = {
      version: 1,
      inspection: {
        version: 1,
        supported: true,
        mode: "tool_only" as const,
        backend: "bubblewrap" as const,
        network: "isolated" as const,
        denialVerified: true,
      },
    };
    expect(reviewVerificationEligibility(older)).toMatchObject({
      supported: false,
      reason: "review_verification_unsupported",
    });

    const modernRevision = "c".repeat(64);
    const modern = {
      ...older,
      verification: {
        version: 1,
        supported: true,
        mode: "isolated_checks" as const,
        backend: "bubblewrap" as const,
        network: "isolated" as const,
        denialVerified: true,
        checks: [{ id: "unit", label: "Unit tests" }],
        catalogRevision: modernRevision,
      },
    };
    expect(reviewVerificationEligibility(modern, "isolated_checks", ["unit"])).toMatchObject({
      supported: true,
      checkIds: ["unit"],
      catalogRevision: modernRevision,
    });
    expect(
      reviewVerificationEligibility(modern, "isolated_checks", ["unit"], "d".repeat(64)),
    ).toMatchObject({
      supported: false,
      reason: "review_catalog_changed",
    });
    expect(reviewVerificationEligibility(modern, "isolated_checks", ["other"])).toMatchObject({
      supported: false,
      reason: "review_check_not_allowed",
    });
    const refusal = capture(() =>
      assertCheckVerification(modern, "opencode", "isolated_checks", ["other"]),
    );
    expect(capabilityReason(refusal)).toBe("review_check_not_allowed");
  });
});

function capabilityReason(error: unknown): string | undefined {
  return error instanceof ReviewCapabilityError ? error.reason : undefined;
}

function capture(run: () => unknown): unknown {
  try {
    run();
    return undefined;
  } catch (error) {
    return error;
  }
}
