import {
  REVIEW_SUPPORT_VERSION,
  type HarnessCatalog,
  type HarnessReviewSupport,
  type ReviewCapabilityRefusal,
  type ReviewConfinementBackend,
  type ReviewInspectionMode,
  type ReviewInspectionNetwork,
  type ReviewSupport,
  type ReviewTargetResolutionSupport,
  type ReviewVerificationMode,
  type ReviewVerificationSupport,
  reviewInspectionEligibility,
  reviewVerificationEligibility,
} from "@orrery/contract";
import {
  ConfinementError,
  detectConfinementBackend,
  proveConfinement,
  resolveExecutable,
  resolveReadOnlyPath,
  type ConfinementBackend,
  type ConfinementProof,
} from "./confinement.ts";
import type { HarnessDefinition } from "./harnesses.ts";
import {
  proveCheckIsolation,
  resolvePrlimit,
  verificationSupportFor,
  type ReviewCheckIsolationOptions,
  type ReviewCheckIsolationProof,
  type ReviewChecksConfig,
} from "./review-checks.ts";
import { runHardenedGit } from "./review-git.ts";

/**
 * The typed, versioned review-capability advertisement (#401, #406).
 *
 * A capability is only advertised after the work behind it actually exists on
 * this host: target resolution needs a readable Git work tree, and inspection
 * needs a confinement backend whose denial proof passed. Everything else is
 * reported as an explicit, non-recoverable-by-the-server reason.
 */

export interface ReviewSupportDetection {
  runner: ReviewSupport;
  harnesses: Record<string, HarnessReviewSupport>;
  backend?: ConfinementBackend;
  proof?: ConfinementProof;
}

export interface DetectReviewSupportOptions {
  repoPath: string;
  harnesses: readonly HarnessDefinition[];
  /** Test/operator seam: a backend already resolved by the caller. */
  backend?: ConfinementBackend | undefined;
  pathEnv?: string | undefined;
  scratchRoot?: string | undefined;
  /** Bounds the denial proof; a hung backend must not delay Runner startup. */
  proofTimeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Test seam: replace the (real) denial proof. */
  prove?: ((backend: ConfinementBackend) => Promise<ConfinementProof>) | undefined;
  /**
   * The owner-configured fixed check set (#416). `null`/`undefined` means this
   * Runner has no local allowlist, so verification is advertised unsupported.
   * Production callers pass `loadReviewChecksConfig()`; tests pass a fixture.
   */
  checks?: ReviewChecksConfig | null | undefined;
  /** Test seam for `prlimit` discovery. */
  prlimitPath?: string | undefined;
  checksProofTimeoutMs?: number | undefined;
  /** Test seam: replace the real check-isolation proof. */
  proveChecks?:
    | ((options: ReviewCheckIsolationOptions) => Promise<ReviewCheckIsolationProof>)
    | undefined;
}

const MAX_REASON_CHARS = 500;

function reasonOf(message: string, fallback: string): string {
  const trimmed = message.replace(/\s+/g, " ").trim();
  return (trimmed === "" ? fallback : trimmed).slice(0, MAX_REASON_CHARS);
}

function clampReason(message: string): string {
  return reasonOf(message, "Review inspection is unavailable on this host.");
}

async function detectTargetResolution(repoPath: string): Promise<ReviewTargetResolutionSupport> {
  try {
    const result = await runHardenedGit(repoPath, ["rev-parse", "--git-dir"]);
    if (result.code === 0) {
      return { version: REVIEW_SUPPORT_VERSION, supported: true };
    }
    return {
      version: REVIEW_SUPPORT_VERSION,
      supported: false,
      reason: clampReason(
        `This checkout is not a readable Git work tree: ${result.stderr.trim() || `git exited ${String(result.code)}`}.`,
      ),
    };
  } catch (error) {
    return {
      version: REVIEW_SUPPORT_VERSION,
      supported: false,
      reason: clampReason(
        `Git is not available to this Runner: ${error instanceof Error ? error.message : String(error)}.`,
      ),
    };
  }
}

function inspectionRefusal(reason: string, detail?: string): HarnessReviewSupport["inspection"] {
  return {
    version: REVIEW_SUPPORT_VERSION,
    supported: false,
    denialVerified: false,
    reason: clampReason(detail === undefined ? reason : `${reason} ${detail}`),
  };
}

function supportedInspection(backend: ConfinementBackend): HarnessReviewSupport["inspection"] {
  return {
    version: REVIEW_SUPPORT_VERSION,
    supported: true,
    mode: "tool_only",
    backend: backend.name,
    network: "isolated",
    denialVerified: true,
  };
}

function refuseVerification(
  verification: ReviewVerificationSupport | undefined,
  reason: string,
): ReviewVerificationSupport {
  return {
    version: REVIEW_SUPPORT_VERSION,
    supported: false,
    denialVerified: false,
    checks: verification?.checks ?? [],
    reason: clampReason(reason),
  };
}

function harnessSupport(
  inspection: HarnessReviewSupport["inspection"],
  verification: ReviewVerificationSupport,
): HarnessReviewSupport {
  return {
    version: REVIEW_SUPPORT_VERSION,
    inspection,
    verification,
  };
}

/**
 * Qualify one Harness against the proven backend. A Harness that opts out, an
 * unresolvable executable, or a declared read-only path that does not exist
 * keeps inspection off for that Harness even when the host itself qualifies.
 * Verification is attached only when inspection is eligible: a verify request
 * is never downgraded to a checks-only run without the reviewer reading the
 * pinned change.
 */
function qualifyHarness(
  definition: HarnessDefinition,
  backend: ConfinementBackend,
  verified: boolean,
  failure: string | undefined,
  verification: ReviewVerificationSupport,
): HarnessReviewSupport {
  if (definition.review?.integration !== "tool-only") {
    const reason =
      'This Harness is not declared as a tool-only review integration (review.integration: "tool-only").';
    return harnessSupport(inspectionRefusal(reason), refuseVerification(verification, reason));
  }
  if (!verified) {
    const reason = "The confinement denial proof failed on this host.";
    return harnessSupport(
      inspectionRefusal(reason, failure === undefined ? "" : failure),
      refuseVerification(verification, reason),
    );
  }
  try {
    resolveExecutable(definition.command);
    for (const path of definition.review?.readOnlyPaths ?? []) {
      resolveReadOnlyPath("Harness read-only path", path);
    }
  } catch (error) {
    const reason = "This Harness cannot be confined for inspection.";
    return harnessSupport(
      inspectionRefusal(reason, error instanceof ConfinementError ? error.message : undefined),
      refuseVerification(verification, reason),
    );
  }
  return harnessSupport(supportedInspection(backend), verification);
}

/**
 * Discover what this Runner can offer for review, proving inspection before
 * advertising it. The proof is skipped only when no Harness could use it.
 */
export async function detectReviewSupport(
  options: DetectReviewSupportOptions,
): Promise<ReviewSupportDetection> {
  const targetResolution = await detectTargetResolution(options.repoPath);
  const harnesses: Record<string, HarnessReviewSupport> = {};
  const checks = options.checks ?? null;
  const prlimitPath =
    checks === null
      ? undefined
      : (options.prlimitPath ?? resolvePrlimit(options.pathEnv ?? process.env.PATH ?? ""));
  const runner: ReviewSupport = {
    version: REVIEW_SUPPORT_VERSION,
    targetResolution,
  };
  if (options.harnesses.length === 0) {
    return { runner, harnesses };
  }
  const unconfigured = verificationSupportFor(checks ?? undefined, {
    backend: undefined,
    prlimitPath,
    proof: undefined,
  });
  const attachUnsupported = (reason: string): void => {
    for (const definition of options.harnesses) {
      harnesses[definition.id] = harnessSupport(
        inspectionRefusal(reason),
        refuseVerification(unconfigured, reason),
      );
    }
  };
  // Nothing to prove (and no bwrap startup cost) until an operator declares a
  // tool-only harness; every undeclared Harness is refused for that reason.
  const declaredToolOnly = options.harnesses.filter(
    (definition) => definition.review?.integration === "tool-only",
  );
  if (declaredToolOnly.length === 0) {
    attachUnsupported(
      'No Harness is declared as a tool-only review integration (harnesses.json: "review": { "integration": "tool-only" }).',
    );
    return { runner, harnesses };
  }
  const backend =
    options.backend ?? detectConfinementBackend(options.pathEnv ?? process.env.PATH ?? "");
  if (backend === undefined) {
    attachUnsupported(
      "No OS confinement backend (bubblewrap) is available on this Runner host, so bounded inspection cannot be provided.",
    );
    return { runner, harnesses };
  }
  const prove =
    options.prove ??
    ((candidate: ConfinementBackend) =>
      proveConfinement({
        backend: candidate,
        timeoutMs: options.proofTimeoutMs ?? 10_000,
        ...(options.scratchRoot === undefined ? {} : { scratchRoot: options.scratchRoot }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }));
  let proof: ConfinementProof;
  try {
    proof = await prove(backend);
  } catch (error) {
    proof = {
      backend: backend.name,
      verifiedAt: new Date().toISOString(),
      checks: [],
      verified: false,
      failure: clampReason(error instanceof Error ? error.message : String(error)),
    };
  }
  // Verification is a separate capability (#416): prove the check sandbox only
  // when an owner-configured allowlist exists and prlimit can bound it.
  let checkProof: ReviewCheckIsolationProof | undefined;
  let checkFailure: string | undefined;
  if (checks !== null && checks.checks.length > 0 && prlimitPath !== undefined) {
    try {
      checkProof = await (options.proveChecks ?? proveCheckIsolation)({
        backend,
        config: checks,
        limits: checks.limits,
        prlimitPath,
        repoPath: options.repoPath,
        timeoutMs: options.checksProofTimeoutMs ?? 30_000,
        ...(options.scratchRoot === undefined ? {} : { scratchRoot: options.scratchRoot }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      checkFailure = clampReason(error instanceof Error ? error.message : String(error));
    }
  }
  const verification = verificationSupportFor(checks ?? undefined, {
    backend,
    prlimitPath,
    proof: checkProof,
    ...(checkFailure === undefined ? {} : { reason: checkFailure }),
  });
  runner.verification = verification;
  for (const definition of options.harnesses) {
    harnesses[definition.id] = qualifyHarness(
      definition,
      backend,
      proof.verified,
      proof.failure,
      verification,
    );
  }
  return { runner, harnesses, backend, proof };
}

/**
 * Fold a detection into the catalog that is actually published, so the server
 * (and any later dispatch preflight) reads the same typed capability.
 */
export function withReviewSupport(
  catalog: HarnessCatalog,
  support: ReviewSupportDetection,
): HarnessCatalog {
  return {
    ...catalog,
    reviewSupport: support.runner,
    harnesses: catalog.harnesses.map((entry) => {
      const reviewSupport = support.harnesses[entry.id];
      if (reviewSupport !== undefined) return { ...entry, reviewSupport };
      // A fresh detection is authoritative: never let an old per-Harness
      // advertisement survive for an entry this process did not qualify.
      const copy = { ...entry };
      delete copy.reviewSupport;
      return copy;
    }),
  };
}

/** A local refusal: the Runner must never start an inspection it cannot hold. */
export class ReviewCapabilityError extends Error {
  readonly reason: ReviewCapabilityRefusal;
  readonly detail: string;

  constructor(reason: ReviewCapabilityRefusal, detail: string) {
    super(detail);
    this.name = "ReviewCapabilityError";
    this.reason = reason;
    this.detail = detail;
  }
}

/**
 * Recheck the advertised capability locally before an inspection starts. The
 * server's queue-time check can be stale (a Runner restarted on a host whose
 * user-namespace policy changed), and this is the last fence.
 */
export function assertConfinedInspection(
  support: HarnessReviewSupport | undefined | null,
  harnessId: string,
  requestedMode: ReviewInspectionMode = "tool_only",
): {
  mode: ReviewInspectionMode;
  backend: ReviewConfinementBackend;
  network: ReviewInspectionNetwork;
} {
  const eligibility = reviewInspectionEligibility(support, requestedMode);
  if (!eligibility.supported) {
    throw new ReviewCapabilityError(
      eligibility.reason,
      `Harness '${harnessId}' cannot run a confined review inspection: ${eligibility.detail}`,
    );
  }
  return {
    mode: eligibility.mode,
    backend: eligibility.backend,
    network: eligibility.network,
  };
}

/**
 * Recheck verification capability locally before the executor starts (#416).
 * The server's queue-time check can be stale, and a runner must refuse an
 * unknown check id or a lost proof instead of downgrading to inspection.
 */
export function assertCheckVerification(
  support: HarnessReviewSupport | undefined | null,
  harnessId: string,
  requestedMode: ReviewVerificationMode = "isolated_checks",
  requestedCheckIds: readonly string[] = [],
  requestedCatalogRevision?: string,
): {
  mode: ReviewVerificationMode;
  backend: ReviewConfinementBackend;
  network: ReviewInspectionNetwork;
  checkIds: string[];
  catalogRevision: string;
} {
  const eligibility = reviewVerificationEligibility(
    support,
    requestedMode,
    requestedCheckIds,
    requestedCatalogRevision,
  );
  if (!eligibility.supported) {
    throw new ReviewCapabilityError(
      eligibility.reason,
      `Harness '${harnessId}' cannot run isolated checks: ${eligibility.detail}`,
    );
  }
  return {
    mode: eligibility.mode,
    backend: eligibility.backend,
    network: eligibility.network,
    checkIds: eligibility.checkIds,
    catalogRevision: eligibility.catalogRevision,
  };
}
