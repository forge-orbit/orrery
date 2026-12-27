import {
  unknownReviewChecksDetail,
  type DispatchCommandPayload,
  type HarnessCatalog,
  type HarnessReviewSupport,
  type ReviewDispatchRefusalReason,
} from "@orrery/contract";
import {
  detectConfinementBackend,
  proveConfinement,
  type ConfinementBackend,
  type ConfinementProof,
} from "./confinement.ts";
import type { SupervisionConfig } from "./config.ts";
import { resolveHarness, type HarnessDefinition } from "./harnesses.ts";
import {
  loadReviewChecksConfig,
  proveCheckIsolation,
  resolvePrlimit,
  reviewChecksCatalogRevision,
  type ReviewCheckIsolationOptions,
  type ReviewCheckIsolationProof,
  type ReviewChecksConfig,
} from "./review-checks.ts";
import { verifyPinnedReviewContent, ReviewExportError } from "./review-export.ts";
import { resolveReviewTarget, ReviewTargetError } from "./review-git.ts";
import {
  assertCheckVerification,
  assertConfinedInspection,
  ReviewCapabilityError,
} from "./review-support.ts";

/**
 * Local pre-claim revalidation for a Review Dispatch (#401, #411, #417).
 *
 * The Server already checked the human's eligibility, the confirmed pair, the
 * exact selected checks and the Runner's advertised capability before queueing.
 * The Runner is still the only party that can prove the pinned Git
 * objects/content, the local Harness and model, the typed support, the current
 * owner-approved check catalog and the confinement/check-isolation denial
 * proofs are true on THIS host at acceptance time. A refusal therefore happens
 * before `acceptDispatch` is called, so no Run, Work session or attempt
 * credential is ever created; the caller reports it through the authenticated
 * host refusal channel and acknowledges the command so it is never
 * auto-retried.
 */
export class ReviewAcceptanceError extends Error {
  readonly reason: ReviewDispatchRefusalReason;

  constructor(reason: ReviewDispatchRefusalReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReviewAcceptanceError";
    this.reason = reason;
  }
}

export interface ReviewAcceptanceCheckOptions {
  repoPath: string;
  command: DispatchCommandPayload;
  config: SupervisionConfig;
  /** Local registry view; defaults to resolving the explicit Harness id. */
  definitions?: readonly HarnessDefinition[] | undefined;
  reviewSupport?: Readonly<Record<string, HarnessReviewSupport>> | undefined;
  /** Local published catalog; when present, verifies the confirmed model. */
  catalog?: HarnessCatalog | undefined;
  /** Backend already detected at startup, if any. */
  backend?: ConfinementBackend | undefined;
  /** Test seam: replace the real confinement denial proof. */
  prove?: ((backend: ConfinementBackend) => Promise<ConfinementProof>) | undefined;
  proofTimeoutMs?: number | undefined;
  /** Current owner-approved checks; defaults to loading checks.json fresh. */
  reviewChecks?: ReviewChecksConfig | undefined;
  /** Test seam for prlimit discovery. */
  prlimitPath?: string | undefined;
  /** Test seam: replace the real check-isolation denial proof. */
  proveChecks?:
    | ((options: ReviewCheckIsolationOptions) => Promise<ReviewCheckIsolationProof>)
    | undefined;
  checksProofTimeoutMs?: number | undefined;
}

const fullCommitSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function refusalReason(error: ReviewCapabilityError): ReviewDispatchRefusalReason {
  switch (error.reason) {
    case "review_inspection_unverified":
      return "review_inspection_unverified";
    case "review_inspection_unsupported":
    case "review_inspection_mode_unsupported":
      return "review_inspection_unsupported";
    case "review_verification_unsupported":
      return "review_verification_unsupported";
    case "review_verification_unverified":
      return "review_verification_unverified";
    case "review_verification_mode_unsupported":
      return "review_verification_mode_unsupported";
    case "review_check_not_allowed":
      return "review_check_not_allowed";
    case "review_catalog_changed":
      return "review_catalog_changed";
    case "review_support_missing":
      return "review_support_missing";
    case "review_support_version_unsupported":
      return "review_support_version_unsupported";
    case "review_target_resolution_unsupported":
      return "review_target_unavailable";
    default:
      return "review_inspection_unsupported";
  }
}

function loadCurrentChecks(
  configuredChecks: ReviewChecksConfig | undefined,
  checkIds: readonly string[],
  expectedCatalogRevision: string | null,
): ReviewChecksConfig {
  let checks: ReviewChecksConfig | undefined;
  try {
    checks = configuredChecks ?? loadReviewChecksConfig();
  } catch (error) {
    throw new ReviewAcceptanceError(
      "review_verification_unsupported",
      `The local checks.json is invalid: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (checks === undefined || checks.checks.length === 0) {
    throw new ReviewAcceptanceError(
      "review_verification_unsupported",
      "No approved checks are configured locally (checks.json), so verification cannot run.",
    );
  }
  const declarations = new Map(checks.checks.map((check) => [check.id, check.label]));
  const unknown = checkIds.filter((id) => !declarations.has(id));
  if (unknown.length > 0) {
    throw new ReviewAcceptanceError("review_check_not_allowed", unknownReviewChecksDetail(unknown));
  }
  if (expectedCatalogRevision === null) {
    throw new ReviewAcceptanceError(
      "review_catalog_changed",
      "A verification Dispatch must carry the owner-approved catalog revision; select the checks again.",
    );
  }
  if (reviewChecksCatalogRevision(checks) !== expectedCatalogRevision) {
    throw new ReviewAcceptanceError(
      "review_catalog_changed",
      "The locally approved check declarations or limits changed since verification was confirmed; select the checks again.",
    );
  }
  return checks;
}

/**
 * Recheck capability, selected ids and the approved declaration revision
 * immediately before check execution (#417). Used by the supervisor after the
 * claim so a catalog/capability change between claim and execution refuses the
 * attempt instead of running a different declaration or downgrading.
 */
export function assertReviewExecutionCatalog(input: {
  support: HarnessReviewSupport | undefined | null;
  harnessId: string;
  checkIds: readonly string[];
  catalogRevision: string | null;
  reviewChecks?: ReviewChecksConfig;
}): ReviewChecksConfig {
  const { catalogRevision } = input;
  if (catalogRevision === null) {
    throw new ReviewAcceptanceError(
      "review_catalog_changed",
      "A verification execution must carry the owner-approved catalog revision; select the checks again.",
    );
  }
  try {
    assertCheckVerification(
      input.support,
      input.harnessId,
      "isolated_checks",
      input.checkIds,
      catalogRevision,
    );
  } catch (error) {
    if (error instanceof ReviewCapabilityError) {
      throw new ReviewAcceptanceError(refusalReason(error), error.detail, { cause: error });
    }
    throw error;
  }
  return loadCurrentChecks(input.reviewChecks, input.checkIds, catalogRevision);
}

/**
 * Throws `ReviewAcceptanceError` on any local refusal. Implementation
 * commands (and legacy commands with no purpose) are a no-op so older servers
 * keep their exact dispatch behavior.
 */
export async function verifyReviewDispatchBeforeClaim(
  options: ReviewAcceptanceCheckOptions,
): Promise<void> {
  const { command } = options;
  if (command.purpose !== "review") return;

  const pinned = command.review;
  if (pinned === undefined) {
    throw new ReviewAcceptanceError(
      "review_target_required",
      "A Review Dispatch command must carry its pinned comparison pair.",
    );
  }
  if (pinned.mode === "inspect" && pinned.checkIds.length > 0) {
    throw new ReviewAcceptanceError(
      "review_check_not_allowed",
      "Inspection commands must not select checks; choose verify with tests to run checks.",
    );
  }
  if (pinned.mode === "verify" && pinned.checkIds.length === 0) {
    throw new ReviewAcceptanceError(
      "review_check_not_allowed",
      "Verification requires at least one explicitly selected approved check.",
    );
  }
  if (!fullCommitSha.test(pinned.baseSha) || !fullCommitSha.test(pinned.headSha)) {
    throw new ReviewAcceptanceError(
      "review_target_mismatch",
      "A pinned Review comparison must use full 40- or 64-character commit ids.",
    );
  }

  const harnessId = command.harness;
  if (harnessId === undefined) {
    throw new ReviewAcceptanceError(
      "review_harness_unavailable",
      "A Review Dispatch must name its Harness explicitly.",
    );
  }
  const harness =
    options.definitions?.find((definition) => definition.id === harnessId) ??
    (await resolveHarness(
      harnessId,
      options.config.acpOverridden
        ? { command: options.config.acp.command, args: options.config.acp.args }
        : undefined,
    ));
  if (harness === undefined) {
    throw new ReviewAcceptanceError(
      "review_harness_unavailable",
      `Harness '${harnessId}' is not installed on this Runner.`,
    );
  }
  if (harness.review?.integration !== "tool-only") {
    throw new ReviewAcceptanceError(
      "review_inspection_unsupported",
      `${harness.id} is not declared as a tool-only review integration.`,
    );
  }

  const support = options.reviewSupport?.[harness.id];
  let eligibility: { backend: "bubblewrap" };
  let checksConfig: ReviewChecksConfig | undefined;
  try {
    if (pinned.mode === "verify") {
      if (pinned.catalogRevision === null) {
        throw new ReviewAcceptanceError(
          "review_catalog_changed",
          "A verification Dispatch must carry the owner-approved catalog revision; select the checks again.",
        );
      }
      eligibility = assertCheckVerification(
        support,
        harness.id,
        "isolated_checks",
        pinned.checkIds,
        pinned.catalogRevision,
      );
      checksConfig = loadCurrentChecks(
        options.reviewChecks,
        pinned.checkIds,
        pinned.catalogRevision,
      );
    } else {
      eligibility = assertConfinedInspection(support, harness.id, "tool_only");
    }
  } catch (error) {
    if (error instanceof ReviewAcceptanceError) throw error;
    if (error instanceof ReviewCapabilityError) {
      throw new ReviewAcceptanceError(refusalReason(error), error.detail, { cause: error });
    }
    throw new ReviewAcceptanceError(
      pinned.mode === "verify"
        ? "review_verification_unsupported"
        : "review_inspection_unsupported",
      `Harness '${harness.id}' cannot run the requested review mode.`,
      { cause: error },
    );
  }

  const catalogEntry = options.catalog?.harnesses.find((entry) => entry.id === harness.id);
  if (
    options.catalog !== undefined &&
    options.catalog.harnesses.length > 0 &&
    catalogEntry === undefined
  ) {
    throw new ReviewAcceptanceError(
      "review_harness_unavailable",
      `Harness '${harness.id}' is not in this Runner's advertised catalog.`,
    );
  }
  if (catalogEntry !== undefined && catalogEntry.models.length > 0) {
    const model = command.model;
    if (model === undefined) {
      throw new ReviewAcceptanceError(
        "review_model_unavailable",
        `Choose a reviewer model explicitly; Harness '${harness.id}' reports: ${catalogEntry.models
          .map((candidate) => candidate.id)
          .join(", ")}.`,
      );
    }
    if (!catalogEntry.models.some((candidate) => candidate.id === model)) {
      throw new ReviewAcceptanceError(
        "review_model_unavailable",
        `Harness '${harness.id}' does not report model '${model}'.`,
      );
    }
  }

  let target: Awaited<ReturnType<typeof resolveReviewTarget>>;
  try {
    target = await resolveReviewTarget(options.repoPath, {
      base: pinned.baseSha,
      head: pinned.headSha,
      includeDiff: false,
    });
  } catch (error) {
    if (error instanceof ReviewTargetError) {
      throw new ReviewAcceptanceError("review_target_unavailable", error.message, { cause: error });
    }
    throw new ReviewAcceptanceError("review_target_unavailable", String(error), { cause: error });
  }
  if (target.base.commit !== pinned.baseSha || target.head.commit !== pinned.headSha) {
    throw new ReviewAcceptanceError(
      "review_target_mismatch",
      "The locally resolved comparison does not match the pinned commit pair.",
    );
  }
  try {
    await verifyPinnedReviewContent(options.repoPath, {
      base: target.base.commit,
      head: target.head.commit,
    });
  } catch (error) {
    const detail =
      error instanceof ReviewExportError || error instanceof Error ? error.message : String(error);
    throw new ReviewAcceptanceError("review_content_unavailable", detail, { cause: error });
  }

  // Re-prove the confinement boundary now, immediately before the claim; the
  // supervisor runs its own recheck again after acceptance before spawning.
  const backend = options.backend ?? detectConfinementBackend();
  if (backend === undefined || backend.name !== eligibility.backend) {
    throw new ReviewAcceptanceError(
      "review_inspection_unverified",
      "The advertised confinement backend is no longer available on this Runner host.",
    );
  }
  let proof: ConfinementProof;
  try {
    proof = await (
      options.prove ??
      ((candidate: ConfinementBackend) =>
        proveConfinement({
          backend: candidate,
          timeoutMs: options.proofTimeoutMs ?? 10_000,
        }))
    )(backend);
  } catch (error) {
    throw new ReviewAcceptanceError(
      "review_inspection_unverified",
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  if (!proof.verified) {
    throw new ReviewAcceptanceError(
      "review_inspection_unverified",
      proof.failure ?? "The confinement denial proof did not pass on this Runner.",
    );
  }

  if (pinned.mode === "verify" && checksConfig !== undefined) {
    const prlimitPath = options.prlimitPath ?? resolvePrlimit();
    if (prlimitPath === undefined) {
      throw new ReviewAcceptanceError(
        "review_verification_unsupported",
        "prlimit (util-linux) is required to bound check resources and is not available on this Runner.",
      );
    }
    let checkProof: ReviewCheckIsolationProof;
    try {
      checkProof = await (
        options.proveChecks ??
        ((checkOptions: ReviewCheckIsolationOptions) => proveCheckIsolation(checkOptions))
      )({
        backend,
        config: checksConfig,
        limits: checksConfig.limits,
        prlimitPath,
        repoPath: options.repoPath,
        timeoutMs: options.checksProofTimeoutMs ?? 30_000,
      });
    } catch (error) {
      throw new ReviewAcceptanceError(
        "review_verification_unverified",
        `The check isolation proof could not run: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!checkProof.verified) {
      throw new ReviewAcceptanceError(
        "review_verification_unverified",
        checkProof.failure ?? "The check isolation proof did not pass on this Runner.",
      );
    }
  }
}
