import type {
  DispatchCommandPayload,
  HarnessCatalog,
  HarnessReviewSupport,
  ReviewDispatchRefusalReason,
} from "@orrery/contract";
import {
  detectConfinementBackend,
  proveConfinement,
  type ConfinementBackend,
  type ConfinementProof,
} from "./confinement.ts";
import type { SupervisionConfig } from "./config.ts";
import { resolveHarness, type HarnessDefinition } from "./harnesses.ts";
import { verifyPinnedReviewContent, ReviewExportError } from "./review-export.ts";
import { resolveReviewTarget, ReviewTargetError } from "./review-git.ts";
import { assertConfinedInspection, ReviewCapabilityError } from "./review-support.ts";

/**
 * Local pre-claim revalidation for a Review Dispatch (#401, #411).
 *
 * The Server already checked the human's eligibility, the confirmed pair and
 * the Runner's advertised capability before queueing. The Runner is still the
 * only party that can prove the pinned Git objects/content, the local Harness
 * and model, the typed support and the confinement denial proof are true on
 * THIS host at acceptance time. A refusal therefore happens before
 * `acceptDispatch` is called, so no Run, Work session or attempt credential is
 * ever created; the caller reports it through the authenticated host refusal
 * channel and acknowledges the command so it is never auto-retried.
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
}

const fullCommitSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function refusalReason(error: ReviewCapabilityError): ReviewDispatchRefusalReason {
  if (error.reason === "review_inspection_unverified") return "review_inspection_unverified";
  if (error.reason === "review_verification_unverified") return "review_inspection_unverified";
  if (error.reason === "review_target_resolution_unsupported") return "review_target_unavailable";
  return "review_inspection_unsupported";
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
  if (pinned.mode !== "inspect") {
    throw new ReviewAcceptanceError(
      "review_verification_unsupported",
      `Review mode '${pinned.mode}' is not enabled on this Runner; only confined inspection is supported.`,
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
  let eligibility: ReturnType<typeof assertConfinedInspection>;
  try {
    eligibility = assertConfinedInspection(support, harness.id, "tool_only");
  } catch (error) {
    if (error instanceof ReviewCapabilityError) {
      throw new ReviewAcceptanceError(refusalReason(error), error.detail, { cause: error });
    }
    throw new ReviewAcceptanceError(
      "review_inspection_unsupported",
      `Harness '${harness.id}' cannot run a confined review inspection.`,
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
}
