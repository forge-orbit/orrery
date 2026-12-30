import { z } from "zod";
import { Timestamp, WorkspaceKind } from "./common.ts";
import {
  MAX_SEND_BACK_BODY_LENGTH,
  ProjectAccessLevel,
  ReviewHandoffCommit,
  ReviewHandoffReason,
  ReviewHandoffState,
} from "./projects.ts";
import { ExpectedReview, ReviewInterruption, ReviewMode } from "./review.ts";
import { Run } from "./runs.ts";
import { DispatchState, LabelFilter, ReadyWorkFilter, WorkSession, WorkSessionPurpose } from "./sessions.ts";

/** A stable, opaque identity for a runner-related resource. */
export const RunnerId = z.string().min(1).max(200).meta({ id: "RunnerId" });
export type RunnerId = z.infer<typeof RunnerId>;

/** An enrolled machine owns Runners across every workspace. */
export const RunnerHostId = z.string().min(1).max(200).meta({ id: "RunnerHostId" });
export type RunnerHostId = z.infer<typeof RunnerHostId>;

/** The operating-system family a Runner host reports at enrollment. */
export const RunnerPlatform = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "Use lowercase letters, digits, dots, underscores or hyphens.")
  .meta({ id: "RunnerPlatform" });
export type RunnerPlatform = z.infer<typeof RunnerPlatform>;

/** A human-readable name for an enrolled machine. */
export const MAX_RUNNER_HOST_DISPLAY_NAME_LENGTH = 120;

/**
 * The display-name bound is measured in Unicode code points, the same unit as
 * Postgres `char_length`. Zod's string `.max` would count UTF-16 code units,
 * so the limit is expressed as a refinement over the trimmed value instead.
 * `maxLength` is repeated in `.meta` so the generated OpenAPI/JSON Schema
 * keeps the language-neutral `maxLength: 120` constraint for Go/Rust ports.
 */
export const RunnerHostDisplayName = z
  .string()
  .trim()
  .min(1, "Enter a display name.")
  .refine((value) => Array.from(value).length <= MAX_RUNNER_HOST_DISPLAY_NAME_LENGTH, {
    message: "Use at most 120 characters.",
  })
  .meta({ id: "RunnerHostDisplayName", maxLength: MAX_RUNNER_HOST_DISPLAY_NAME_LENGTH });
export type RunnerHostDisplayName = z.infer<typeof RunnerHostDisplayName>;

/** A 64-character lowercase hex digest. Local paths are never sent as this value. */
export const Sha256Hex = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "Expected a 64-character lowercase hex digest.")
  .meta({ id: "Sha256Hex" });
export type Sha256Hex = z.infer<typeof Sha256Hex>;

/** The human-entered code shown in the browser, formatted `XXXX-XXXX`. */
export const UserCode = z
  .string()
  .regex(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/, "Enter the 8-character code shown by the runner.")
  .meta({ id: "UserCode" });
export type UserCode = z.infer<typeof UserCode>;

/** A secret only the CLI knows, used to bind device-code enrollment. */
export const DeviceVerifier = z.string().min(32).max(256).meta({ id: "DeviceVerifier" });
export type DeviceVerifier = z.infer<typeof DeviceVerifier>;

/** A short-lived secret the CLI exchanges once for a host credential. */
export const DeviceCode = z.string().min(32).max(256).meta({ id: "DeviceCode" });
export type DeviceCode = z.infer<typeof DeviceCode>;

/** The long-lived credential stored locally by an enrolled Runner host. */
export const HostCredential = z.string().min(32).max(256).meta({ id: "HostCredential" });
export type HostCredential = z.infer<typeof HostCredential>;

/** Derived in database time from heartbeats, revocation and live sessions. */
export const RunnerPresence = z
  .enum(["online", "busy", "offline"])
  .meta({ id: "RunnerPresence" });
export type RunnerPresence = z.infer<typeof RunnerPresence>;

export const RunnerHost = z
  .object({
    id: RunnerHostId,
    humanId: z.string(),
    displayName: RunnerHostDisplayName,
    platform: RunnerPlatform,
    lastSeenAt: Timestamp.nullable(),
    revokedAt: Timestamp.nullable(),
    createdAt: Timestamp,
  })
  .meta({ id: "RunnerHost" });
export type RunnerHost = z.infer<typeof RunnerHost>;

/**
 * How much a Runner currently knows about one model's reasoning-effort
 * options: `"known"` only when the Harness advertised them.
 */
export const HarnessEffortDiscovery = z
  .enum(["known", "unknown"])
  .meta({ id: "HarnessEffortDiscovery" });
export type HarnessEffortDiscovery = z.infer<typeof HarnessEffortDiscovery>;

/** One model an ACP harness advertised during a discovery probe. */
export const HarnessModel = z
  .object({
    id: z.string().trim().min(1).max(200),
    label: z.string().trim().min(1).max(200).optional(),
    reasoningDiscovery: HarnessEffortDiscovery,
    /** Supported effort levels in ascending order, e.g. `["low", "high"]`. */
    supportedEfforts: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    defaultEffort: z.string().trim().min(1).max(64).optional(),
    /** When the Runner last parsed this model's discovery payload. */
    probedAt: Timestamp.optional(),
  })
  .meta({ id: "HarnessModel" });
export type HarnessModel = z.infer<typeof HarnessModel>;

/** Where a Runner found a Harness: a built-in preset, `--acp-command`, or `harnesses.json`. */
export const HarnessSource = z.enum(["preset", "override", "user"]).meta({ id: "HarnessSource" });
export type HarnessSource = z.infer<typeof HarnessSource>;

/**
 * Version of the typed review-capability advertisement (#401, #406). The
 * capabilities travel with the live Harness catalog, but each half is
 * versioned on its own so a consumer refuses a shape it does not understand
 * instead of guessing at it.
 */
export const REVIEW_SUPPORT_VERSION = 1;

/**
 * How a Runner lets a reviewer model read the pinned trees. `tool_only` means
 * the sandbox exposes no shell, interpreter command, repository code or
 * network: the only way to read the pin is the Runner's trusted stdio MCP tool
 * surface. A newer Runner advertising another mode is refused by the
 * eligibility check rather than silently downgraded.
 */
export const ReviewInspectionMode = z.enum(["tool_only"]).meta({ id: "ReviewInspectionMode" });
export type ReviewInspectionMode = z.infer<typeof ReviewInspectionMode>;

/** Network policy enforced for a review inspection. Only isolation ships. */
export const ReviewInspectionNetwork = z
  .enum(["isolated"])
  .meta({ id: "ReviewInspectionNetwork" });
export type ReviewInspectionNetwork = z.infer<typeof ReviewInspectionNetwork>;

/** The OS confinement backend that actually enforced an inspection. */
export const ReviewConfinementBackend = z
  .enum(["bubblewrap"])
  .meta({ id: "ReviewConfinementBackend" });
export type ReviewConfinementBackend = z.infer<typeof ReviewConfinementBackend>;

/**
 * How a Runner runs owner-approved checks for a review (#416). The only mode
 * is a separate, disposable sandbox that executes a fixed local set; no mode
 * ever accepts a command from the model or the server.
 */
export const ReviewVerificationMode = z
  .enum(["isolated_checks"])
  .meta({ id: "ReviewVerificationMode" });
export type ReviewVerificationMode = z.infer<typeof ReviewVerificationMode>;

/** Stable ID of one locally approved check; the model cannot invent another. */
export const ReviewCheckId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Use lowercase letters, digits and _ or -")
  .meta({ id: "ReviewCheckId" });
export type ReviewCheckId = z.infer<typeof ReviewCheckId>;

/** One locally approved check, advertised so a requester knows what can run. */
export const ReviewCheckDeclaration = z
  .object({
    id: ReviewCheckId,
    label: z.string().trim().min(1).max(200),
  })
  .meta({ id: "ReviewCheckDeclaration" });
export type ReviewCheckDeclaration = z.infer<typeof ReviewCheckDeclaration>;

/** What happened to one check. `unrun` is not a skip: the run never reached it. */
export const ReviewCheckStatus = z
  .enum(["passed", "failed", "skipped", "unrun"])
  .meta({ id: "ReviewCheckStatus" });
export type ReviewCheckStatus = z.infer<typeof ReviewCheckStatus>;

/** Why a check did not run; the report shows this, never a silent omission. */
export const ReviewCheckSkipReason = z
  .enum([
    "network_unavailable",
    "service_unavailable",
    "tool_unavailable",
    "cancelled",
    "budget_exhausted",
  ])
  .meta({ id: "ReviewCheckSkipReason" });
export type ReviewCheckSkipReason = z.infer<typeof ReviewCheckSkipReason>;

/**
 * Runner-observed outcome of one check. `detail` is bounded and must explain a
 * failure or skip without carrying raw logs, credentials or owner-only output.
 */
export const ReviewCheckOutcome = z
  .object({
    id: ReviewCheckId,
    label: z.string().trim().min(1).max(200),
    status: ReviewCheckStatus,
    durationMs: z.int().nonnegative(),
    exitCode: z.int().nullable().optional(),
    timedOut: z.boolean(),
    outputExceeded: z.boolean(),
    /** True when the sandbox process tree exceeded `ReviewCheckLimits.maxProcesses`. */
    processLimitExceeded: z.boolean(),
    skipReason: ReviewCheckSkipReason.optional(),
    detail: z.string().trim().max(500).optional(),
  })
  .meta({ id: "ReviewCheckOutcome" });
export type ReviewCheckOutcome = z.infer<typeof ReviewCheckOutcome>;

/** Effective budgets a Runner enforces around every check environment. */
export const ReviewCheckLimits = z
  .object({
    timeoutMs: z.int().positive().max(900_000),
    maxOutputBytes: z.int().positive().max(16 * 1024 * 1024),
    maxCpuSeconds: z.int().positive().max(900),
    maxAddressSpaceBytes: z.int().positive().max(16 * 1024 * 1024 * 1024),
    maxFileSizeBytes: z.int().positive().max(1024 * 1024 * 1024),
    maxOpenFiles: z.int().positive().max(65536),
    /** Sized tmpfs for the writable copy of the pinned export. */
    maxWorkBytes: z.int().positive().max(8 * 1024 * 1024 * 1024),
    /** Sized tmpfs for `/tmp` (and the sandbox home). */
    maxTmpBytes: z.int().positive().max(4 * 1024 * 1024 * 1024),
    /** Descendant task cap enforced by the Runner's process monitor. */
    maxProcesses: z.int().positive().max(1024),
    maxRunMs: z.int().positive().max(3_600_000),
  })
  .meta({ id: "ReviewCheckLimits" });
export type ReviewCheckLimits = z.infer<typeof ReviewCheckLimits>;

/** Bound metadata for one isolated check execution (#416/#417). */
export const ReviewCheckRunSummary = z
  .object({
    backend: ReviewConfinementBackend,
    network: ReviewInspectionNetwork,
    limits: ReviewCheckLimits,
    exported: z
      .object({
        files: z.int().nonnegative(),
        bytes: z.int().nonnegative(),
      })
      .meta({ id: "ReviewCheckExportSummary" }),
    /** Opaque owner-approved catalog revision executed, when reported (#417). */
    catalogRevision: Sha256Hex.optional(),
  })
  .meta({ id: "ReviewCheckRunSummary" });
export type ReviewCheckRunSummary = z.infer<typeof ReviewCheckRunSummary>;

/**
 * A Harness's verification support: a separate executor runs the declared
 * checks against a fresh export of the pinned head. `supported` is only true
 * when the check sandbox's denial self-test passed on this host; `checks` is
 * the complete, fixed local allowlist (empty only when none are configured).
 */
export const ReviewVerificationSupport = z
  .object({
    version: z.int().positive(),
    supported: z.boolean(),
    /** Set only when `supported`; the only mode a request may ask for. */
    mode: ReviewVerificationMode.optional(),
    /** Set only when `supported`; the enforced isolation backend. */
    backend: ReviewConfinementBackend.optional(),
    /** Set only when `supported`; the enforced network policy. */
    network: ReviewInspectionNetwork.optional(),
    /** True only after the check sandbox proved host, socket, credential and
     * Git-state denial while still running one approved command. */
    denialVerified: z.boolean(),
    checks: z.array(ReviewCheckDeclaration).max(32),
    limits: ReviewCheckLimits.optional(),
    /** Nonsecret opaque digest of the full owner-approved declarations,
     * including command, args, env, limits and runtime paths (#417). Raw paths
     * and command strings are never sent to the server or browser. */
    catalogRevision: Sha256Hex.optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .meta({ id: "ReviewVerificationSupport" });
export type ReviewVerificationSupport = z.infer<typeof ReviewVerificationSupport>;

/** Why a Runner cannot offer a typed review capability. Never a silent no. */
export const ReviewCapabilityRefusal = z
  .enum([
    "review_support_missing",
    "review_support_version_unsupported",
    "review_target_resolution_unsupported",
    "review_inspection_unsupported",
    "review_inspection_unverified",
    "review_inspection_mode_unsupported",
    "review_verification_unsupported",
    "review_verification_unverified",
    "review_verification_mode_unsupported",
    "review_check_not_allowed",
    "review_catalog_changed",
  ])
  .meta({ id: "ReviewCapabilityRefusal" });
export type ReviewCapabilityRefusal = z.infer<typeof ReviewCapabilityRefusal>;

/**
 * One Harness's bounded inspection support. `supported` is only true when a
 * real confinement backend is present AND its denial self-test passed
 * (`denialVerified`); `reason` explains every refusal.
 */
export const ReviewInspectionSupport = z
  .object({
    version: z.int().positive(),
    supported: z.boolean(),
    /** Set only when `supported`; the mode a request may ask for. */
    mode: ReviewInspectionMode.optional(),
    /** Set only when `supported`; the enforced backend. */
    backend: ReviewConfinementBackend.optional(),
    /** Set only when `supported`; the enforced network policy. */
    network: ReviewInspectionNetwork.optional(),
    /** True only after this host proved host access, symlinks, commands,
     * credentials and sockets are denied, not merely after a backend was found. */
    denialVerified: z.boolean(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .meta({ id: "ReviewInspectionSupport" });
export type ReviewInspectionSupport = z.infer<typeof ReviewInspectionSupport>;

/** Owner-only target resolution support: resolve a base/head pair locally. */
export const ReviewTargetResolutionSupport = z
  .object({
    version: z.int().positive(),
    supported: z.boolean(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .meta({ id: "ReviewTargetResolutionSupport" });
export type ReviewTargetResolutionSupport = z.infer<typeof ReviewTargetResolutionSupport>;

/** Runner-level review capability, published with the Harness catalog. */
export const ReviewSupport = z
  .object({
    version: z.int().positive(),
    targetResolution: ReviewTargetResolutionSupport,
    /** Owner-configured check verification; absent on Runners without it. */
    verification: ReviewVerificationSupport.optional(),
  })
  .meta({ id: "ReviewSupport" });
export type ReviewSupport = z.infer<typeof ReviewSupport>;

/** One Harness's review capability, attached to its catalog entry. */
export const HarnessReviewSupport = z
  .object({
    version: z.int().positive(),
    inspection: ReviewInspectionSupport,
    /** Additive verification support; absent on older Runners (#416). */
    verification: ReviewVerificationSupport.optional(),
  })
  .meta({ id: "HarnessReviewSupport" });
export type HarnessReviewSupport = z.infer<typeof HarnessReviewSupport>;

/** One ACP harness discovered on a Runner host, with its probed model list. */
export const HarnessCatalogEntry = z
  .object({
    id: z.string().trim().min(1).max(64),
    displayName: z.string().trim().min(1).max(120),
    source: HarnessSource.optional(),
    defaultModel: z.string().trim().min(1).max(200),
    models: z.array(HarnessModel).max(200),
    probedAt: Timestamp,
    /** Typed review support for this Harness; absent on older Runners. */
    reviewSupport: HarnessReviewSupport.optional(),
  })
  .meta({ id: "HarnessCatalogEntry" });
export type HarnessCatalogEntry = z.infer<typeof HarnessCatalogEntry>;

/**
 * Version of the typed pinned-commit capability advertised on a Runner's
 * Harness catalog (#438/#443). Independent of AI review support so the
 * send-back & re-dispatch flow can roll out on its own gate.
 */
export const PINNED_COMMIT_SUPPORT_VERSION = 1;

/**
 * One Runner-level pinned-commit capability. `preflight` proves local
 * single-commit resolution works; `execution` is only true when the Runner can
 * actually create a fresh implementation worktree at the pinned commit (#447).
 */
export const PinnedCommitCapabilitySupport = z
  .object({
    version: z.int().positive(),
    supported: z.boolean(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .meta({ id: "PinnedCommitCapabilitySupport" });
export type PinnedCommitCapabilitySupport = z.infer<typeof PinnedCommitCapabilitySupport>;

export const PinnedCommitSupport = z
  .object({
    version: z.int().positive(),
    preflight: PinnedCommitCapabilitySupport,
    execution: PinnedCommitCapabilitySupport,
  })
  .meta({ id: "PinnedCommitSupport" });
export type PinnedCommitSupport = z.infer<typeof PinnedCommitSupport>;

/** Why a Runner cannot offer a pinned-commit capability. Never a silent no. */
export const PinnedCommitCapabilityRefusal = z
  .enum([
    "pinned_commit_support_missing",
    "pinned_commit_support_version_unsupported",
    "pinned_commit_preflight_unsupported",
    "pinned_commit_execution_unsupported",
  ])
  .meta({ id: "PinnedCommitCapabilityRefusal" });
export type PinnedCommitCapabilityRefusal = z.infer<typeof PinnedCommitCapabilityRefusal>;

/**
 * A live Runner's locally discovered harnesses plus its typed review support,
 * published separately from heartbeats. Additive fields stay optional so an
 * older Runner's catalog still parses and an older server ignores them.
 */
export const HarnessCatalog = z
  .object({
    harnesses: z.array(HarnessCatalogEntry).max(64),
    probedAt: Timestamp,
    /** Runner-level review support; absent on older Runners. */
    reviewSupport: ReviewSupport.optional(),
    /** Runner-level pinned-commit preflight and execution support (#438/#443); absent on older Runners. */
    pinnedCommitSupport: PinnedCommitSupport.optional(),
  })
  .meta({ id: "HarnessCatalog" });
export type HarnessCatalog = z.infer<typeof HarnessCatalog>;

/** Check whether a Runner can verify a single local commit (#443). Fails closed. */
export function pinnedCommitPreflightEligibility(
  support: PinnedCommitSupport | undefined | null,
):
  | { supported: true }
  | { supported: false; reason: PinnedCommitCapabilityRefusal; detail: string } {
  if (support === undefined || support === null) {
    return {
      supported: false,
      reason: "pinned_commit_support_missing",
      detail: "This Runner has not advertised pinned-commit support.",
    };
  }
  if (
    support.version !== PINNED_COMMIT_SUPPORT_VERSION ||
    support.preflight.version !== PINNED_COMMIT_SUPPORT_VERSION
  ) {
    return {
      supported: false,
      reason: "pinned_commit_support_version_unsupported",
      detail: `This server understands pinned-commit support version ${PINNED_COMMIT_SUPPORT_VERSION}, not ${support.version}/${support.preflight.version}.`,
    };
  }
  if (!support.preflight.supported) {
    return {
      supported: false,
      reason: "pinned_commit_preflight_unsupported",
      detail:
        support.preflight.reason ??
        "This Runner cannot verify a local starting commit in its checkout.",
    };
  }
  return { supported: true };
}

/**
 * Check whether a Runner can actually start an implementation worktree at a
 * pinned commit (#447). Fails closed; #443 never advertises execution support.
 */
export function pinnedCommitExecutionEligibility(
  support: PinnedCommitSupport | undefined | null,
):
  | { supported: true }
  | { supported: false; reason: PinnedCommitCapabilityRefusal; detail: string } {
  if (support === undefined || support === null) {
    return {
      supported: false,
      reason: "pinned_commit_support_missing",
      detail: "This Runner has not advertised pinned-commit support.",
    };
  }
  if (
    support.version !== PINNED_COMMIT_SUPPORT_VERSION ||
    support.execution.version !== PINNED_COMMIT_SUPPORT_VERSION
  ) {
    return {
      supported: false,
      reason: "pinned_commit_support_version_unsupported",
      detail: `This server understands pinned-commit support version ${PINNED_COMMIT_SUPPORT_VERSION}, not ${support.version}/${support.execution.version}.`,
    };
  }
  if (!support.execution.supported) {
    return {
      supported: false,
      reason: "pinned_commit_execution_unsupported",
      detail:
        support.execution.reason ??
        "This Runner cannot start an implementation worktree from a pinned commit.",
    };
  }
  return { supported: true };
}

/**
 * Read one Harness's typed inspection support. An unsupported or unverified
 * advertisement is refused with a stable reason so the server can answer a
 * typed Problem instead of queueing work the Runner cannot honour.
 */
export function reviewInspectionEligibility(
  support: HarnessReviewSupport | undefined | null,
  requestedMode: ReviewInspectionMode = "tool_only",
): {
  supported: true;
  mode: ReviewInspectionMode;
  backend: ReviewConfinementBackend;
  network: ReviewInspectionNetwork;
} | {
  supported: false;
  reason: ReviewCapabilityRefusal;
  detail: string;
} {
  if (support === undefined || support === null) {
    return {
      supported: false,
      reason: "review_support_missing",
      detail: "This Runner has not advertised review inspection support.",
    };
  }
  if (support.version !== REVIEW_SUPPORT_VERSION) {
    return {
      supported: false,
      reason: "review_support_version_unsupported",
      detail: `This server understands review support version ${REVIEW_SUPPORT_VERSION}, not ${support.version}.`,
    };
  }
  const inspection = support.inspection;
  if (inspection.version !== REVIEW_SUPPORT_VERSION) {
    return {
      supported: false,
      reason: "review_support_version_unsupported",
      detail: `This server understands review inspection version ${REVIEW_SUPPORT_VERSION}, not ${inspection.version}.`,
    };
  }
  if (!inspection.supported) {
    return {
      supported: false,
      reason: "review_inspection_unsupported",
      detail: inspection.reason ?? "This Harness cannot be confined for inspection.",
    };
  }
  if (!inspection.denialVerified) {
    return {
      supported: false,
      reason: "review_inspection_unverified",
      detail:
        inspection.reason ??
        "This host has not proved that inspection is confined, so inspection stays unavailable.",
    };
  }
  if (inspection.mode !== requestedMode) {
    return {
      supported: false,
      reason: "review_inspection_mode_unsupported",
      detail: `Requested inspection mode '${requestedMode}' is not one this Harness advertises.`,
    };
  }
  if (inspection.backend === undefined) {
    return {
      supported: false,
      reason: "review_inspection_unverified",
      detail: "This Harness advertised inspection without naming the confinement backend.",
    };
  }
  if (inspection.network !== "isolated") {
    return {
      supported: false,
      reason: "review_inspection_mode_unsupported",
      detail: "Inspection must advertise an isolated network policy.",
    };
  }
  return {
    supported: true,
    mode: inspection.mode,
    backend: inspection.backend,
    network: inspection.network,
  };
}

/**
 * Shared refusal detail for requested check ids that are not in the Runner's
 * declared allowlist (#416). The server eligibility check and the Runner's
 * executor use the same wording so a refusal does not depend on where it was
 * produced.
 */
export function unknownReviewChecksDetail(unknown: readonly string[]): string {
  const shown = unknown.slice(0, 5);
  return `This Runner has no approved check${unknown.length === 1 ? "" : "s"} named ${shown.map((id) => `'${id}'`).join(", ")}${unknown.length > shown.length ? ", ..." : ""}.`;
}

/**
 * Read one Harness's typed verification support (#416). Verification is
 * independent of the reviewer model, but a review session still inspects the
 * pinned change, so an ineligible inspection refuses verification too: a Runner
 * never silently downgrades a verify request to inspection.
 *
 * `requestedCheckIds` selects from the fixed local allowlist. An empty request
 * means every declared check, in declared order; unknown ids are refused before
 * anything is queued or executed. `requestedCatalogRevision` binds the human's
 * confirmed opaque catalog digest to the Runner's advertised declaration; the
 * same id/label with different command, args, env or limits is a new revision.
 */
export function reviewVerificationEligibility(
  support: HarnessReviewSupport | undefined | null,
  requestedMode: ReviewVerificationMode = "isolated_checks",
  requestedCheckIds: readonly string[] = [],
  requestedCatalogRevision?: string,
): {
  supported: true;
  mode: ReviewVerificationMode;
  backend: ReviewConfinementBackend;
  network: ReviewInspectionNetwork;
  checkIds: string[];
  catalogRevision: string;
} | {
  supported: false;
  reason: ReviewCapabilityRefusal;
  detail: string;
} {
  const inspection = reviewInspectionEligibility(support);
  if (!inspection.supported) {
    return {
      supported: false,
      reason: inspection.reason,
      detail: inspection.detail,
    };
  }
  if (support === undefined || support === null) {
    // Unreachable after the inspection check, but keeps the narrowing explicit.
    return {
      supported: false,
      reason: "review_support_missing",
      detail: "This Runner has not advertised review verification support.",
    };
  }
  const verification = support.verification;
  if (verification === undefined) {
    return {
      supported: false,
      reason: "review_verification_unsupported",
      detail: "This Runner has not advertised isolated check verification.",
    };
  }
  if (verification.version !== REVIEW_SUPPORT_VERSION) {
    return {
      supported: false,
      reason: "review_support_version_unsupported",
      detail: `This server understands review verification version ${REVIEW_SUPPORT_VERSION}, not ${verification.version}.`,
    };
  }
  if (!verification.supported) {
    return {
      supported: false,
      reason: "review_verification_unsupported",
      detail: verification.reason ?? "This Runner cannot run isolated checks.",
    };
  }
  if (!verification.denialVerified) {
    return {
      supported: false,
      reason: "review_verification_unverified",
      detail:
        verification.reason ??
        "This host has not proved that the check sandbox is isolated, so verification stays unavailable.",
    };
  }
  if (verification.mode !== requestedMode) {
    return {
      supported: false,
      reason: "review_verification_mode_unsupported",
      detail: `Requested verification mode '${requestedMode}' is not one this Runner advertises.`,
    };
  }
  if (verification.backend === undefined) {
    return {
      supported: false,
      reason: "review_verification_unverified",
      detail: "This Runner advertised verification without naming the isolation backend.",
    };
  }
  if (verification.network !== "isolated") {
    return {
      supported: false,
      reason: "review_verification_mode_unsupported",
      detail: "Verification must advertise an isolated network policy.",
    };
  }
  const catalogRevision = verification.catalogRevision;
  if (catalogRevision === undefined || !Sha256Hex.safeParse(catalogRevision).success) {
    return {
      supported: false,
      reason: "review_catalog_changed",
      detail:
        "This Runner did not advertise a valid opaque approved-check catalog revision; select the checks again.",
    };
  }
  if (requestedCatalogRevision !== undefined && requestedCatalogRevision !== catalogRevision) {
    return {
      supported: false,
      reason: "review_catalog_changed",
      detail:
        "The Runner's owner-approved check catalog changed since confirmation; confirm the exact checks again.",
    };
  }
  const declared = verification.checks.map((check) => check.id);
  if (requestedCheckIds.length === 0) {
    if (declared.length === 0) {
      return {
        supported: false,
        reason: "review_verification_unsupported",
        detail: "This Runner has no approved checks configured.",
      };
    }
  } else {
    const unknown = [...new Set(requestedCheckIds)].filter((id) => !declared.includes(id));
    if (unknown.length > 0) {
      return {
        supported: false,
        reason: "review_check_not_allowed",
        detail: unknownReviewChecksDetail(unknown),
      };
    }
  }
  const selected =
    requestedCheckIds.length === 0
      ? declared
      : declared.filter((id) => requestedCheckIds.includes(id));
  return {
    supported: true,
    mode: verification.mode,
    backend: verification.backend,
    network: verification.network,
    checkIds: selected,
    catalogRevision,
  };
}

/** Read the Runner's target-resolution support, independently of any Harness. */
export function reviewTargetResolutionEligibility(
  support: ReviewSupport | undefined | null,
): { supported: true } | { supported: false; reason: ReviewCapabilityRefusal; detail: string } {
  if (support === undefined || support === null) {
    return {
      supported: false,
      reason: "review_support_missing",
      detail: "This Runner has not advertised review support.",
    };
  }
  if (support.version !== REVIEW_SUPPORT_VERSION) {
    return {
      supported: false,
      reason: "review_support_version_unsupported",
      detail: `This server understands review support version ${REVIEW_SUPPORT_VERSION}, not ${support.version}.`,
    };
  }
  if (support.targetResolution.version !== REVIEW_SUPPORT_VERSION) {
    return {
      supported: false,
      reason: "review_support_version_unsupported",
      detail: `This server understands target resolution version ${REVIEW_SUPPORT_VERSION}, not ${support.targetResolution.version}.`,
    };
  }
  if (!support.targetResolution.supported) {
    return {
      supported: false,
      reason: "review_target_resolution_unsupported",
      detail:
        support.targetResolution.reason ??
        "This Runner cannot resolve a local review target in its checkout.",
    };
  }
  return { supported: true };
}

/**
 * Review comparison preflight (#407). A human asks one eligible Runner to
 * resolve an explicit local base/head pair; the Server stores the exact pair,
 * file count and bounded change summary, and binds a later confirmation to the
 * pair, Runner, Review visit and requirements revision. No local checkout path
 * is ever part of this wire shape.
 */
export const REVIEW_PREFLIGHT_MAX_FILES = 200;

export const ReviewRevisionInput = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .meta({ id: "ReviewRevisionInput" });
export type ReviewRevisionInput = z.infer<typeof ReviewRevisionInput>;

export const ReviewPreflightSource = z
  .enum(["handoff", "manual"])
  .meta({ id: "ReviewPreflightSource" });
export type ReviewPreflightSource = z.infer<typeof ReviewPreflightSource>;

export const ReviewPreflightState = z
  .enum(["pending", "resolved", "failed"])
  .meta({ id: "ReviewPreflightState" });
export type ReviewPreflightState = z.infer<typeof ReviewPreflightState>;

/** The stable refusal reasons the Runner's hardened Git resolver produces. */
export const ReviewPreflightFailureReason = z
  .enum([
    "git_unavailable",
    "invalid_target",
    "target_not_found",
    "target_not_a_commit",
    "base_not_ancestor",
    "empty_change",
    "command_expired",
  ])
  .meta({ id: "ReviewPreflightFailureReason" });
export type ReviewPreflightFailureReason = z.infer<typeof ReviewPreflightFailureReason>;

/** Which side of the pair a hardened resolver refused, when that is known. */
export const ReviewPreflightFailureSide = z
  .enum(["base", "head"])
  .meta({ id: "ReviewPreflightFailureSide" });
export type ReviewPreflightFailureSide = z.infer<typeof ReviewPreflightFailureSide>;

export const ReviewPreflightFileStatus = z
  .enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"])
  .meta({ id: "ReviewPreflightFileStatus" });
export type ReviewPreflightFileStatus = z.infer<typeof ReviewPreflightFileStatus>;

export const ReviewPreflightFile = z
  .object({
    path: z.string().min(1).max(4096),
    previousPath: z.string().min(1).max(4096).optional(),
    status: ReviewPreflightFileStatus,
    additions: z.int().nonnegative(),
    deletions: z.int().nonnegative(),
    binary: z.boolean(),
  })
  .meta({ id: "ReviewPreflightFile" });
export type ReviewPreflightFile = z.infer<typeof ReviewPreflightFile>;

/** Every reason a human or Runner cannot start a review comparison. */
export const ReviewEligibilityReason = z
  .enum([
    "review_unavailable",
    "not_contributor",
    "issue_not_in_review",
    "issue_needs_input",
    "not_assignee",
    "no_open_visit",
    "active_work",
    "uncertain_dispatch",
    "runner_not_found",
    "runner_not_owned",
    "runner_unavailable",
    "runner_wrong_project",
    "agent_unavailable",
    "review_support_missing",
    "review_support_version_unsupported",
    "review_target_resolution_unsupported",
  ])
  .meta({ id: "ReviewEligibilityReason" });
export type ReviewEligibilityReason = z.infer<typeof ReviewEligibilityReason>;

export const ReviewEligibilityReasonDetail = z
  .object({
    code: ReviewEligibilityReason,
    message: z.string().trim().min(1).max(400),
  })
  .meta({ id: "ReviewEligibilityReasonDetail" });
export type ReviewEligibilityReasonDetail = z.infer<typeof ReviewEligibilityReasonDetail>;

export const ReviewPreflightEligibility = z
  .object({
    eligible: z.boolean(),
    reasons: z.array(ReviewEligibilityReasonDetail).max(20),
  })
  .meta({ id: "ReviewPreflightEligibility" });
export type ReviewPreflightEligibility = z.infer<typeof ReviewPreflightEligibility>;

export const ReviewPreflightRunnerOption = z
  .object({
    id: RunnerId,
    displayName: RunnerHostDisplayName,
    agentId: z.string(),
    agentName: z.string(),
    presence: RunnerPresence,
    eligible: z.boolean(),
    reasons: z.array(ReviewEligibilityReasonDetail).max(20),
  })
  .meta({ id: "ReviewPreflightRunnerOption" });
export type ReviewPreflightRunnerOption = z.infer<typeof ReviewPreflightRunnerOption>;

export const ReviewPreflightTarget = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("handoff") }),
    z.object({
      kind: z.literal("manual"),
      base: ReviewRevisionInput,
      head: ReviewRevisionInput,
    }),
  ])
  .meta({ id: "ReviewPreflightTarget" });
export type ReviewPreflightTarget = z.infer<typeof ReviewPreflightTarget>;

export const CreateReviewPreflightRequest = z
  .object({
    runnerId: RunnerId,
    target: ReviewPreflightTarget,
  })
  .meta({ id: "CreateReviewPreflightRequest" });
export type CreateReviewPreflightRequest = z.infer<typeof CreateReviewPreflightRequest>;

export const ReviewTargetConfirmation = z
  .object({
    id: z.string(),
    preflightId: z.string(),
    issueId: z.string(),
    runnerId: RunnerId,
    reviewVisitId: z.string(),
    requirementsRevisionId: z.string(),
    baseCommit: ReviewHandoffCommit,
    headCommit: ReviewHandoffCommit,
    confirmedByHumanId: z.string(),
    createdAt: Timestamp,
  })
  .meta({ id: "ReviewTargetConfirmation" });
export type ReviewTargetConfirmation = z.infer<typeof ReviewTargetConfirmation>;

export const ReviewPreflight = z
  .object({
    id: z.string(),
    issueId: z.string(),
    runnerId: RunnerId,
    runnerDisplayName: RunnerHostDisplayName.nullable(),
    reviewVisitId: z.string(),
    requirementsRevisionId: z.string(),
    source: ReviewPreflightSource,
    state: ReviewPreflightState,
    baseInput: ReviewRevisionInput,
    headInput: ReviewRevisionInput,
    baseCommit: ReviewHandoffCommit.nullable(),
    headCommit: ReviewHandoffCommit.nullable(),
    fileCount: z.int().nonnegative().nullable(),
    additions: z.int().nonnegative().nullable(),
    deletions: z.int().nonnegative().nullable(),
    files: z.array(ReviewPreflightFile).max(REVIEW_PREFLIGHT_MAX_FILES),
    filesTruncated: z.boolean(),
    failureReason: ReviewPreflightFailureReason.nullable(),
    /** Base or head input the Runner refused to resolve locally, when known. */
    failureSide: ReviewPreflightFailureSide.nullable(),
    /** Safe server-generated explanation; never a Runner error or a raw path. */
    failureMessage: z.string().max(400).nullable(),
    createdAt: Timestamp,
    resolvedAt: Timestamp.nullable(),
    /** Present only for a caller currently eligible to confirm it. */
    confirmation: ReviewTargetConfirmation.nullable(),
  })
  .meta({ id: "ReviewPreflight" });
export type ReviewPreflight = z.infer<typeof ReviewPreflight>;

export const ReviewPreflightOpenVisit = z
  .object({
    id: z.string(),
    sequence: z.int().positive(),
    /** Frozen entry snapshot on the Review visit; not necessarily the latest revision. */
    requirementsRevisionId: z.string(),
    /** Latest requirements revision for the issue at read time. */
    currentRequirementsRevisionId: z.string().nullable(),
    requirementsChanged: z.boolean(),
  })
  .meta({ id: "ReviewPreflightOpenVisit" });
export type ReviewPreflightOpenVisit = z.infer<typeof ReviewPreflightOpenVisit>;

export const ReviewPreflightStateResponse = z
  .object({
    issueId: z.string(),
    openVisit: ReviewPreflightOpenVisit.nullable(),
    eligibility: ReviewPreflightEligibility,
    runners: z.array(ReviewPreflightRunnerOption).max(64),
    preflights: z.array(ReviewPreflight).max(20),
    /** Separate default-off rollout gate for isolated verification (#417). */
    verificationEnabled: z.boolean().default(false),
  })
  .meta({ id: "ReviewPreflightStateResponse" });
export type ReviewPreflightStateResponse = z.infer<typeof ReviewPreflightStateResponse>;

export const ConfirmReviewPreflightRequest = z
  .object({
    runnerId: RunnerId,
    reviewVisitId: z.string().min(1).max(200),
    requirementsRevisionId: z.string().min(1).max(200),
    baseCommit: ReviewHandoffCommit,
    headCommit: ReviewHandoffCommit,
  })
  .meta({ id: "ConfirmReviewPreflightRequest" });
export type ConfirmReviewPreflightRequest = z.infer<typeof ConfirmReviewPreflightRequest>;

export const ReviewPreflightResultRequest = z
  .discriminatedUnion("state", [
    z
      .object({
        state: z.literal("resolved"),
        baseCommit: ReviewHandoffCommit,
        headCommit: ReviewHandoffCommit,
        fileCount: z.int().positive(),
        additions: z.int().nonnegative(),
        deletions: z.int().nonnegative(),
        files: z.array(ReviewPreflightFile).max(REVIEW_PREFLIGHT_MAX_FILES),
      })
      .refine((value) => value.baseCommit !== value.headCommit, {
        message: "A resolved comparison needs two different commits.",
      }),
    z.object({
      state: z.literal("failed"),
      reason: ReviewPreflightFailureReason,
      /** The base or head input that could not be resolved locally. */
      side: ReviewPreflightFailureSide.optional(),
    }),
  ])
  .meta({ id: "ReviewPreflightResultRequest" });
export type ReviewPreflightResultRequest = z.infer<typeof ReviewPreflightResultRequest>;

/** Resolve one explicit local base/head pair inside the Runner checkout. */
export const ResolveReviewTargetCommandPayload = z
  .object({
    preflightId: z.string().min(1).max(200),
    issueId: z.string().min(1).max(200),
    base: ReviewRevisionInput,
    head: ReviewRevisionInput,
  })
  .meta({ id: "ResolveReviewTargetCommandPayload" });
export type ResolveReviewTargetCommandPayload = z.infer<
  typeof ResolveReviewTargetCommandPayload
>;

/** One discussion comment frozen into a review prompt at dispatch/acceptance (#411). */
export const ReviewContextComment = z
  .object({
    id: z.string(),
    authorName: z.string().min(1).max(300),
    body: z.string().max(20_000),
    createdAt: Timestamp,
  })
  .meta({ id: "ReviewContextComment" });
export type ReviewContextComment = z.infer<typeof ReviewContextComment>;

/** The implementation attempt's known surface, shown before selecting a reviewer (#411). */
export const ReviewImplementationSummary = z
  .object({
    agentId: z.string().nullable(),
    agentName: z.string().nullable(),
    harness: z.string().nullable(),
    model: z.string().nullable(),
  })
  .meta({ id: "ReviewImplementationSummary" });
export type ReviewImplementationSummary = z.infer<typeof ReviewImplementationSummary>;

/** The captured handoff subset needed by a review prompt (no local paths). */
export const ReviewContextHandoff = z
  .object({
    state: ReviewHandoffState,
    reason: ReviewHandoffReason.nullable(),
    baseCommit: ReviewHandoffCommit.nullable(),
    headCommit: ReviewHandoffCommit.nullable(),
    branchName: z.string().nullable(),
    sourceDispatchId: z.string().nullable(),
  })
  .meta({ id: "ReviewContextHandoff" });
export type ReviewContextHandoff = z.infer<typeof ReviewContextHandoff>;

/**
 * Everything a fresh review Run needs for its initial prompt (#401, #411):
 * the pinned requirements revision, the visit's frozen discussion boundary,
 * the captured handoff (if any) and the known implementation surface. It never
 * contains the implementation conversation, earlier review reports, local
 * checkout paths or credentials.
 */
export const ReviewInstructionContext = z
  .object({
    issueId: z.string(),
    reviewVisitId: z.string(),
    reviewVisitSequence: z.int().positive(),
    requirementsRevisionId: z.string(),
    requirementsRevision: z.int().positive(),
    requirementsTitle: z.string(),
    requirementsBody: z.string(),
    discussionCutoffAt: Timestamp,
    discussionTotal: z.int().nonnegative(),
    discussion: z.array(ReviewContextComment).max(20),
    baseSha: ReviewHandoffCommit,
    headSha: ReviewHandoffCommit,
    mode: ReviewMode,
    /** Exact selected check ids for verify; empty for inspection. */
    checkIds: z.array(ReviewCheckId).max(32).default([]),
    /** Opaque approved catalog revision confirmed for verify; null for inspection. */
    catalogRevision: Sha256Hex.nullable().default(null),
    handoff: ReviewContextHandoff.nullable(),
    implementation: ReviewImplementationSummary.nullable(),
  })
  .meta({ id: "ReviewInstructionContext" });
export type ReviewInstructionContext = z.infer<typeof ReviewInstructionContext>;

/** The split attempt credentials and frozen prompt inputs returned at acceptance. */
export const ReviewAcceptance = z
  .object({
    reviewerToken: z.string().min(1),
    supervisorToken: z.string().min(1),
    context: ReviewInstructionContext,
  })
  .meta({ id: "ReviewAcceptance" });
export type ReviewAcceptance = z.infer<typeof ReviewAcceptance>;

/** Newly registered Runners start with an empty catalog until their first probe. */
export const EMPTY_HARNESS_CATALOG: HarnessCatalog = {
  harnesses: [],
  probedAt: "1970-01-01T00:00:00.000Z",
};

const laterTimestamp = (a: string, b: string): string => (Date.parse(a) >= Date.parse(b) ? a : b);

/**
 * Strip review capability advertisements from a catalog while preserving
 * ordinary Harness discovery data (harnesses, models, known efforts,
 * timestamps). Used across process restarts so a Runner never inherits a
 * previous process's denial proofs.
 */
export function stripHarnessCatalogReviewSupport(catalog: HarnessCatalog): HarnessCatalog {
  const stripped: HarnessCatalog = {
    ...catalog,
    harnesses: catalog.harnesses.map((entry) => {
      const copy = { ...entry };
      delete copy.reviewSupport;
      return copy;
    }),
  };
  delete stripped.reviewSupport;
  delete stripped.pinnedCommitSupport;
  return stripped;
}

/**
 * Fold a slower/stale catalog refresh into the last published one. A model whose
 * effort levels were discovered once must never regress to `unknown` just because
 * a later probe only saw its default model (or a delayed refresh arrives late).
 * Harnesses that are no longer advertised are dropped, so the catalog reflects
 * what is installed now (#240).
 */
export function mergeHarnessCatalog(
  stored: HarnessCatalog | undefined | null,
  incoming: HarnessCatalog,
): HarnessCatalog {
  if (stored === undefined || stored === null) return HarnessCatalog.parse(incoming);
  const known = new Map<string, HarnessModel>();
  for (const harness of stored.harnesses) {
    for (const model of harness.models) {
      if (model.reasoningDiscovery === "known") {
        known.set(`${harness.id}\u0000${model.id}`, model);
      }
    }
  }
  return HarnessCatalog.parse({
    probedAt: laterTimestamp(stored.probedAt, incoming.probedAt),
    // The live process is the only authority for its review capabilities: a
    // cached/partial refresh without them must not erase what this Runner has
    // already proved (and a fresh advertisement always wins).
    ...(incoming.reviewSupport === undefined && stored.reviewSupport === undefined
      ? {}
      : { reviewSupport: incoming.reviewSupport ?? stored.reviewSupport }),
    ...(incoming.pinnedCommitSupport === undefined && stored.pinnedCommitSupport === undefined
      ? {}
      : { pinnedCommitSupport: incoming.pinnedCommitSupport ?? stored.pinnedCommitSupport }),
    harnesses: incoming.harnesses.map((harness) => {
      const previous = stored.harnesses.find((item) => item.id === harness.id);
      return {
        ...harness,
        ...(previous === undefined ? {} : { probedAt: laterTimestamp(previous.probedAt, harness.probedAt) }),
        ...(harness.reviewSupport === undefined && previous?.reviewSupport !== undefined
          ? { reviewSupport: previous.reviewSupport }
          : {}),
        models: harness.models.map((model) => {
          const key = `${harness.id}\u0000${model.id}`;
          const prior = known.get(key);
          // A known entry with no effort levels is not evidence that the
          // previously discovered levels disappeared (#242 partial probes).
          if (
            model.reasoningDiscovery === "known" &&
            prior !== undefined &&
            (model.supportedEfforts?.length ?? 0) === 0 &&
            (prior.supportedEfforts?.length ?? 0) > 0
          ) {
            return prior;
          }
          if (model.reasoningDiscovery === "known") return model;
          if (prior === undefined) return model;
          return {
            ...model,
            ...(prior.label === undefined ? {} : { label: prior.label }),
            reasoningDiscovery: "known",
            ...(prior.supportedEfforts === undefined
              ? {}
              : { supportedEfforts: [...prior.supportedEfforts] }),
            ...(prior.defaultEffort === undefined ? {} : { defaultEffort: prior.defaultEffort }),
            probedAt: model.probedAt ?? prior.probedAt,
          };
        }),
      };
    }),
  });
}

export const Runner = z
  .object({
    id: RunnerId,
    hostId: RunnerHostId,
    workspaceId: z.string(),
    projectId: z.string(),
    agentId: z.string(),
    displayName: RunnerHostDisplayName,
    repoFingerprint: Sha256Hex,
    capabilities: z.array(z.string().min(1).max(64)).max(64),
    /** The live Harness catalog this Runner published, or null before discovery. */
    harnessCatalog: HarnessCatalog,
    maxConcurrency: z.int().min(1).max(64),
    activeSlotCount: z.int().min(0).max(64),
    lastSeenAt: Timestamp,
    disconnectedAt: Timestamp.nullable(),
    revokedAt: Timestamp.nullable(),
    createdAt: Timestamp,
    presence: RunnerPresence,
  })
  .meta({ id: "Runner" });
export type Runner = z.infer<typeof Runner>;

/** A runner plus the host it belongs to, for the workspace Runners Fleet. */
export const FleetRunner = Runner.extend({
  hostDisplayName: RunnerHostDisplayName,
  hostPlatform: RunnerPlatform,
  canRevoke: z.boolean(),
}).meta({ id: "FleetRunner" });
export type FleetRunner = z.infer<typeof FleetRunner>;

/** Runners grouped under the installation-wide host that owns them. */
export const FleetRunnerHost = z
  .object({
    host: RunnerHost,
    presence: RunnerPresence,
    canRevoke: z.boolean(),
    runners: z.array(FleetRunner),
  })
  .meta({ id: "FleetRunnerHost" });
export type FleetRunnerHost = z.infer<typeof FleetRunnerHost>;

export const WorkspaceRunnersFleet = z
  .object({ hosts: z.array(FleetRunnerHost) })
  .meta({ id: "WorkspaceRunnersFleet" });
export type WorkspaceRunnersFleet = z.infer<typeof WorkspaceRunnersFleet>;

export const CreateDeviceCodeRequest = z
  .object({
    hostDisplayName: RunnerHostDisplayName,
    platform: RunnerPlatform,
    verifierHash: Sha256Hex,
  })
  .meta({ id: "CreateDeviceCodeRequest" });
export type CreateDeviceCodeRequest = z.infer<typeof CreateDeviceCodeRequest>;

export const DeviceCodeResponse = z
  .object({
    deviceCode: DeviceCode,
    userCode: UserCode,
    verificationUri: z.string(),
    expiresAt: Timestamp,
  })
  .meta({ id: "DeviceCodeResponse" });
export type DeviceCodeResponse = z.infer<typeof DeviceCodeResponse>;

/** Preview only: a GET can never approve a device code. */
export const DeviceCodePreview = z
  .object({
    userCode: UserCode,
    hostDisplayName: RunnerHostDisplayName,
    platform: RunnerPlatform,
    expiresAt: Timestamp,
  })
  .meta({ id: "DeviceCodePreview" });
export type DeviceCodePreview = z.infer<typeof DeviceCodePreview>;

export const ApproveDeviceCodeResponse = z
  .object({
    hostDisplayName: RunnerHostDisplayName,
    platform: RunnerPlatform,
  })
  .meta({ id: "ApproveDeviceCodeResponse" });
export type ApproveDeviceCodeResponse = z.infer<typeof ApproveDeviceCodeResponse>;

export const ExchangeDeviceCodeRequest = z
  .object({ deviceCode: DeviceCode, verifier: DeviceVerifier })
  .meta({ id: "ExchangeDeviceCodeRequest" });
export type ExchangeDeviceCodeRequest = z.infer<typeof ExchangeDeviceCodeRequest>;

export const HostCredentialResponse = z
  .object({
    hostId: RunnerId,
    credential: HostCredential,
    displayName: RunnerHostDisplayName,
    platform: RunnerPlatform,
  })
  .meta({ id: "HostCredentialResponse" });
export type HostCredentialResponse = z.infer<typeof HostCredentialResponse>;

export const RegisterRunnerRequest = z
  .object({
    workspaceId: z.string().min(1).max(200),
    projectId: z.string().min(1).max(200),
    agentId: z.string().min(1).max(200).optional(),
    displayName: RunnerHostDisplayName.optional(),
    repoFingerprint: Sha256Hex,
    capabilities: z.array(z.string().min(1).max(64)).max(64).default([]),
    maxConcurrency: z.int().min(1).max(64).default(1),
    /** One-shot `orrery-runner work` runners never reuse a persistent row. */
    ephemeral: z.boolean().default(false),
    /** Optional initial Harness catalog, typically seeded from the local cache. */
    harnessCatalog: HarnessCatalog.optional(),
  })
  .meta({ id: "RegisterRunnerRequest" });
export type RegisterRunnerRequest = z.infer<typeof RegisterRunnerRequest>;

export const HeartbeatRequest = z
  .object({ activeSlotCount: z.int().min(0).max(64).default(0) })
  .meta({ id: "HeartbeatRequest" });
export type HeartbeatRequest = z.infer<typeof HeartbeatRequest>;

export const RevokeRunnerHostResponse = z
  .object({
    hostId: RunnerHostId,
    revokedRunners: z.int().min(0),
  })
  .meta({ id: "RevokeRunnerHostResponse" });
export type RevokeRunnerHostResponse = z.infer<typeof RevokeRunnerHostResponse>;

/** A stable, opaque identity for one delivery of work to a Runner. */
export const DispatchId = z.string().min(1).max(200).meta({ id: "DispatchId" });
export type DispatchId = z.infer<typeof DispatchId>;

/** Fences a local execution attempt: a reconnect reuses the same id. */
export const DispatchAttemptId = z.string().min(1).max(200).meta({ id: "DispatchAttemptId" });
export type DispatchAttemptId = z.infer<typeof DispatchAttemptId>;

/**
 * Bounded target discovery (#229): collections past these limits answer
 * `409 targets_too_large` so the CLI resolves explicit UUIDs instead.
 */
export const RUNNER_TARGETS_MAX_WORKSPACES = 200;
export const RUNNER_TARGETS_MAX_PROJECTS = 2000;
export const RUNNER_TARGETS_MAX_AGENTS = 200;

/**
 * Optional steering text the requester attaches to a Dispatch. The Runner
 * appends it after its operational worktree/MCP preamble; every project reader
 * may see it, so it must never carry secrets.
 */
export const MAX_DISPATCH_PROMPT_LENGTH = 16_000;

/**
 * The prompt bound is measured in Unicode code points, the same unit as
 * Postgres `char_length`. Zod's string `.max` would count UTF-16 code units,
 * so the limit is expressed as a refinement over the trimmed value instead.
 */
export const DispatchPrompt = z
  .string()
  .trim()
  .refine((value) => Array.from(value).length <= MAX_DISPATCH_PROMPT_LENGTH, {
    message: "Use at most 16,000 characters.",
  })
  .meta({ id: "DispatchPrompt" });
export type DispatchPrompt = z.infer<typeof DispatchPrompt>;

/**
 * Only the response field is nullable; requests keep blank-as-omitted. The
 * separate component id keeps the shared `DispatchPrompt` schema string-only
 * in OpenAPI instead of inheriting nullability from `.nullable()`.
 */
export const NullableDispatchPrompt = DispatchPrompt.nullable().meta({
  id: "NullableDispatchPrompt",
});

/**
 * Per-dispatch execution options (issue #241). The Runner is the authority for
 * what `harness`, `model` and `effort` mean locally: the server only carries
 * opaque ids it validated against that Runner's published Harness catalog.
 */
export const DispatchHarness = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .meta({ id: "DispatchHarness" });
export type DispatchHarness = z.infer<typeof DispatchHarness>;

export const NullableDispatchHarness = DispatchHarness.nullable().meta({
  id: "NullableDispatchHarness",
});

export const DispatchModel = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .meta({ id: "DispatchModel" });
export type DispatchModel = z.infer<typeof DispatchModel>;

export const NullableDispatchModel = DispatchModel.nullable().meta({
  id: "NullableDispatchModel",
});

export const DispatchEffort = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .meta({ id: "DispatchEffort" });
export type DispatchEffort = z.infer<typeof DispatchEffort>;

export const NullableDispatchEffort = DispatchEffort.nullable().meta({
  id: "NullableDispatchEffort",
});

/**
 * Optional per-dispatch execution options. One shape shared by every request,
 * command payload and local Runner default so the data clump cannot drift.
 */
export const DispatchOptions = z
  .object({
    harness: DispatchHarness.optional(),
    model: DispatchModel.optional(),
    effort: DispatchEffort.optional(),
  })
  .meta({ id: "DispatchOptions" });
export type DispatchOptions = z.infer<typeof DispatchOptions>;

/** Thin delivery bridge; it never changes the issue's assignee. */
export const Dispatch = z
  .object({
    id: DispatchId,
    runnerId: RunnerId,
    hostId: RunnerHostId,
    workspaceId: z.string(),
    projectId: z.string(),
    issueId: z.string(),
    requestedByHumanId: z.string(),
    agentId: z.string(),
    dispatchAttemptId: DispatchAttemptId,
    state: DispatchState,
    /**
     * Defaulted to implementation so older servers keep producing parseable
     * Dispatches while the fleet upgrades. The server always sets it.
     */
    purpose: WorkSessionPurpose.default(WorkSessionPurpose.enum.implementation),
    prompt: NullableDispatchPrompt,
    /** The chosen Harness id, or null when the Runner's local default applies. */
    harness: NullableDispatchHarness,
    /** The chosen model id, or null when the Harness default is passed explicitly. */
    model: NullableDispatchModel,
    /** The chosen reasoning effort, or null when effort was not requested. */
    effort: NullableDispatchEffort,
    runId: z.string().nullable(),
    workSessionId: z.string().nullable(),
    lastUpSeq: z.int().min(0),
    lastDownSeq: z.int().min(0),
    branchName: z.string().nullable(),
    dirtyWorktree: z.boolean(),
    createdAt: Timestamp,
    acceptedAt: Timestamp.nullable(),
    endedAt: Timestamp.nullable(),
  })
  .meta({ id: "Dispatch" });
export type Dispatch = z.infer<typeof Dispatch>;

export const CreateDispatchRequest = z
  .object({
    runnerId: RunnerId,
    agentId: z.string().min(1).max(200).optional(),
    prompt: DispatchPrompt.optional(),
    /** Omitted means implementation; review is refused until the rollout gate opens. */
    purpose: WorkSessionPurpose.optional(),
    /** Required for a review Dispatch: the exact confirmed preflight pair (#407, #411). */
    reviewConfirmationId: z.string().trim().min(1).max(200).optional(),
    /** Review execution mode; inspection is the default and verification is gated separately. */
    mode: ReviewMode.optional(),
    /** Exact owner-approved checks selected for a verify Dispatch (#417). */
    checkIds: z.array(ReviewCheckId).max(32).optional(),
    /** Opaque approved check catalog revision the human confirmed (#417). */
    catalogRevision: Sha256Hex.optional(),
  })
  .extend(DispatchOptions.shape)
  .meta({ id: "CreateDispatchRequest" });
export type CreateDispatchRequest = z.infer<typeof CreateDispatchRequest>;

/** On-demand discovery requested by the Runner's owner (ADR-0011, #242). */
export const CatalogProbeRequest = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("model"),
      harness: DispatchHarness,
      model: DispatchModel,
    }),
    z.object({ kind: z.literal("catalog") }),
  ])
  .meta({ id: "CatalogProbeRequest" });
export type CatalogProbeRequest = z.infer<typeof CatalogProbeRequest>;

export const CatalogProbeResponse = z
  .object({
    commandId: z.string(),
    kind: z.enum(["probe_model", "probe_catalog"]),
    cooldownSeconds: z.int().nonnegative(),
  })
  .meta({ id: "CatalogProbeResponse" });
export type CatalogProbeResponse = z.infer<typeof CatalogProbeResponse>;

export const IssueDispatchesResponse = z
  .object({ dispatches: z.array(Dispatch) })
  .meta({ id: "IssueDispatchesResponse" });
export type IssueDispatchesResponse = z.infer<typeof IssueDispatchesResponse>;

/**
 * `--auto-claim` asks the server to select the next ready issue atomically.
 * `assignedToMe` never picks up an unassigned (potentially human) issue.
 */
export const AutoClaimRequest = z
  .object({
    filter: ReadyWorkFilter.default("assignedToMe"),
    labels: LabelFilter.optional(),
  })
  .meta({ id: "AutoClaimRequest" });
export type AutoClaimRequest = z.infer<typeof AutoClaimRequest>;

export const AutoClaimResponse = z
  .object({ dispatch: Dispatch.nullable() })
  .meta({ id: "AutoClaimResponse" });
export type AutoClaimResponse = z.infer<typeof AutoClaimResponse>;

/** A one-shot `orrery-runner work` dispatch targets one explicitly resolved issue. */
export const RunnerDispatchRequest = z
  .object({
    issueId: z.string().min(1).max(200),
    prompt: DispatchPrompt.optional(),
    /** Omitted means implementation; review is refused until the rollout gate opens. */
    purpose: WorkSessionPurpose.optional(),
    /** Required for a review Dispatch: the exact confirmed preflight pair (#407, #411). */
    reviewConfirmationId: z.string().trim().min(1).max(200).optional(),
    /** Review execution mode; inspection is the default and verification is gated separately. */
    mode: ReviewMode.optional(),
    /** Exact owner-approved checks selected for a verify Dispatch (#417). */
    checkIds: z.array(ReviewCheckId).max(32).optional(),
    /** Opaque approved check catalog revision the human confirmed (#417). */
    catalogRevision: Sha256Hex.optional(),
  })
  .extend(DispatchOptions.shape)
  .meta({ id: "RunnerDispatchRequest" });
export type RunnerDispatchRequest = z.infer<typeof RunnerDispatchRequest>;

/** An issue target may be a UUID, a full URL, or a `KEY-42` issue key. */
export const IssueResolveRequest = z
  .object({
    target: z.string().trim().min(1).max(2000),
    workspace: z.string().trim().min(1).max(200).optional(),
  })
  .meta({ id: "IssueResolveRequest" });
export type IssueResolveRequest = z.infer<typeof IssueResolveRequest>;

/** The unambiguous scope an ephemeral one-shot Runner is registered against. */
export const IssueResolveResponse = z
  .object({
    issueId: z.string(),
    workspaceId: z.string(),
    workspaceName: z.string(),
    projectId: z.string(),
    projectKey: z.string(),
    identifier: z.string(),
    number: z.int(),
    title: z.string(),
  })
  .meta({ id: "IssueResolveResponse" });
export type IssueResolveResponse = z.infer<typeof IssueResolveResponse>;

/** A one-shot Runner reports itself offline (revoked) during teardown. */
export const RunnerOfflineResponse = z
  .object({
    runnerId: RunnerId,
    revokedRunners: z.int().min(0),
  })
  .meta({ id: "RunnerOfflineResponse" });
export type RunnerOfflineResponse = z.infer<typeof RunnerOfflineResponse>;

/**
 * Host-authenticated target discovery (`GET /api/runners/targets`, #229): the
 * enrolled host owner's bindable workspaces, non-trashed `Contribute+`
 * projects and installation-wide agents, so the CLI can resolve human-readable
 * `--workspace`, `--project` and `--agent` flags without weakening live RBAC.
 */
export const RunnerTargetProject = z
  .object({
    id: z.string().min(1).max(200),
    key: z.string().min(1).max(200),
    name: z.string().min(1),
    accessLevel: ProjectAccessLevel,
  })
  .meta({ id: "RunnerTargetProject" });
export type RunnerTargetProject = z.infer<typeof RunnerTargetProject>;

export const RunnerTargetWorkspace = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().min(1),
    /** Derived exactly like `issue-resolve`; empty for non-ASCII names. */
    slug: z.string().max(200),
    kind: WorkspaceKind,
    /** Empty when the host owner holds no `Contribute+` project here. */
    projects: z.array(RunnerTargetProject).max(RUNNER_TARGETS_MAX_PROJECTS),
  })
  .meta({ id: "RunnerTargetWorkspace" });
export type RunnerTargetWorkspace = z.infer<typeof RunnerTargetWorkspace>;

export const RunnerTargetAgent = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().min(1),
  })
  .meta({ id: "RunnerTargetAgent" });
export type RunnerTargetAgent = z.infer<typeof RunnerTargetAgent>;

export const RunnerTargetsResponse = z
  .object({
    workspaces: z.array(RunnerTargetWorkspace).max(RUNNER_TARGETS_MAX_WORKSPACES),
    /** Top-level: agents are installation-wide, never nested per workspace. */
    agents: z.array(RunnerTargetAgent).max(RUNNER_TARGETS_MAX_AGENTS),
    /** First-created agent, sharing `registerRunner`'s deterministic ordering. */
    defaultAgentId: z.string().min(1).max(200).nullable(),
  })
  .meta({ id: "RunnerTargetsResponse" });
export type RunnerTargetsResponse = z.infer<typeof RunnerTargetsResponse>;

/**
 * Why a Runner refused a queued Review Dispatch before claiming (#401, #411).
 * Refusal is reported through the authenticated host channel so the pending
 * Dispatch is settled as failed without creating a Work session; the record
 * carries a single failure reason and the detailed message stays in the
 * Runner's local log.
 */
export const ReviewDispatchRefusalReason = z
  .enum([
    "review_target_required",
    "review_target_unavailable",
    "review_target_mismatch",
    "review_content_unavailable",
    "review_harness_unavailable",
    "review_model_unavailable",
    "review_inspection_unsupported",
    "review_inspection_unverified",
    "review_support_missing",
    "review_support_version_unsupported",
    "review_verification_unsupported",
    "review_verification_unverified",
    "review_verification_mode_unsupported",
    "review_check_not_allowed",
    "review_catalog_changed",
  ])
  .meta({ id: "ReviewDispatchRefusalReason" });
export type ReviewDispatchRefusalReason = z.infer<typeof ReviewDispatchRefusalReason>;

export const RefuseDispatchRequest = z
  .object({
    dispatchAttemptId: DispatchAttemptId,
    reason: ReviewDispatchRefusalReason,
  })
  .meta({ id: "RefuseDispatchRequest" });
export type RefuseDispatchRequest = z.infer<typeof RefuseDispatchRequest>;

/**
 * The `orr_dt_...` secret is returned exactly once. Only its SHA-256 digest is
 * persisted, bound to every id in `DispatchScope`.
 */
export const DispatchAcceptance = z
  .object({
    dispatch: Dispatch,
    run: Run,
    session: WorkSession,
    /** For Review, the reviewer half of the split attempt authority (#408). */
    dispatchToken: z.string().min(1),
    /** Present only for a review-purpose Dispatch (#411): supervisor secret + prompt inputs. */
    review: ReviewAcceptance.optional(),
  })
  .meta({ id: "DispatchAcceptance" });
export type DispatchAcceptance = z.infer<typeof DispatchAcceptance>;

/** Every id a Dispatch token is fenced to; a tool may touch only these rows. */
export const DispatchScope = z
  .object({
    runnerHostId: RunnerHostId,
    runnerId: RunnerId,
    dispatchId: DispatchId,
    dispatchAttemptId: DispatchAttemptId,
    agentId: z.string(),
    workspaceId: z.string(),
    projectId: z.string(),
    issueId: z.string(),
    runId: z.string(),
    workSessionId: z.string(),
  })
  .meta({ id: "DispatchScope" });
export type DispatchScope = z.infer<typeof DispatchScope>;

/**
 * Single-commit fix preflight (#438/#443). Resolves one exact local commit
 * without requiring an AI review report or comparison base. No local checkout
 * path is ever part of this wire shape.
 */
export const FixCommitPreflightSource = z
  .enum(["handoff", "report", "manual"])
  .meta({ id: "FixCommitPreflightSource" });
export type FixCommitPreflightSource = z.infer<typeof FixCommitPreflightSource>;

export const FixCommitPreflightState = z
  .enum(["pending", "resolved", "failed"])
  .meta({ id: "FixCommitPreflightState" });
export type FixCommitPreflightState = z.infer<typeof FixCommitPreflightState>;

export const FixCommitPreflightFailureReason = z
  .enum([
    "git_unavailable",
    "invalid_target",
    "target_not_found",
    "target_not_a_commit",
    "command_expired",
  ])
  .meta({ id: "FixCommitPreflightFailureReason" });
export type FixCommitPreflightFailureReason = z.infer<typeof FixCommitPreflightFailureReason>;

export const FixCommitEligibilityReason = z
  .enum([
    "send_back_redispatch_unavailable",
    "not_contributor",
    "issue_not_in_review",
    "issue_needs_input",
    "not_assignee",
    "no_open_visit",
    "active_work",
    "uncertain_dispatch",
    "runner_not_found",
    "runner_not_owned",
    "runner_unavailable",
    "runner_wrong_project",
    "agent_unavailable",
    "harness_unavailable",
    "model_unavailable",
    "effort_unavailable",
    "pinned_commit_support_missing",
    "pinned_commit_support_version_unsupported",
    "pinned_commit_preflight_unsupported",
    "pinned_commit_execution_unsupported",
  ])
  .meta({ id: "FixCommitEligibilityReason" });
export type FixCommitEligibilityReason = z.infer<typeof FixCommitEligibilityReason>;

export const FixCommitEligibilityReasonDetail = z
  .object({
    code: FixCommitEligibilityReason,
    message: z.string().trim().min(1).max(400),
  })
  .meta({ id: "FixCommitEligibilityReasonDetail" });
export type FixCommitEligibilityReasonDetail = z.infer<typeof FixCommitEligibilityReasonDetail>;

export const FixCommitPreflightEligibility = z
  .object({
    eligible: z.boolean(),
    reasons: z.array(FixCommitEligibilityReasonDetail).max(24),
  })
  .meta({ id: "FixCommitPreflightEligibility" });
export type FixCommitPreflightEligibility = z.infer<typeof FixCommitPreflightEligibility>;

export const FixCommitCandidate = z
  .object({
    source: z.enum(["handoff", "report"]),
    revision: ReviewHandoffCommit,
    reportId: z.string().nullable(),
    baseCommit: ReviewHandoffCommit.nullable(),
    branchName: z.string().nullable(),
    label: z.string().trim().min(1).max(240),
  })
  .meta({ id: "FixCommitCandidate" });
export type FixCommitCandidate = z.infer<typeof FixCommitCandidate>;

export const FixCommitPreflightRunnerOption = z
  .object({
    id: RunnerId,
    displayName: RunnerHostDisplayName,
    agentId: z.string(),
    agentName: z.string(),
    presence: RunnerPresence,
    /** Eligible to verify a starting commit on this Runner now (#443). */
    eligible: z.boolean(),
    reasons: z.array(FixCommitEligibilityReasonDetail).max(24),
    /** Eligible to actually start an implementation worktree at a pinned commit (#447). */
    executionEligible: z.boolean(),
    executionReasons: z.array(FixCommitEligibilityReasonDetail).max(24),
    harnesses: z.array(HarnessCatalogEntry).max(64),
  })
  .meta({ id: "FixCommitPreflightRunnerOption" });
export type FixCommitPreflightRunnerOption = z.infer<typeof FixCommitPreflightRunnerOption>;

export const FixCommitPreflightTarget = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("handoff") }),
    z.object({
      kind: z.literal("report"),
      reportId: z.string().trim().min(1).max(200),
    }),
    z.object({
      kind: z.literal("manual"),
      revision: ReviewRevisionInput,
    }),
  ])
  .meta({ id: "FixCommitPreflightTarget" });
export type FixCommitPreflightTarget = z.infer<typeof FixCommitPreflightTarget>;

export const CreateFixCommitPreflightRequest = z
  .object({
    runnerId: RunnerId,
    target: FixCommitPreflightTarget,
    execution: DispatchOptions.optional(),
    expectedReview: ExpectedReview.optional(),
  })
  .meta({ id: "CreateFixCommitPreflightRequest" });
export type CreateFixCommitPreflightRequest = z.infer<typeof CreateFixCommitPreflightRequest>;

export const FixCommitConfirmation = z
  .object({
    id: z.string(),
    preflightId: z.string(),
    issueId: z.string(),
    reviewVisitId: z.string(),
    requirementsRevisionId: z.string(),
    expectedReviewDispatchId: z.string().nullable(),
    expectedReviewAttemptId: z.string().nullable(),
    runnerId: RunnerId,
    agentId: z.string(),
    harness: NullableDispatchHarness,
    model: NullableDispatchModel,
    effort: NullableDispatchEffort,
    resolvedCommit: ReviewHandoffCommit,
    confirmedByHumanId: z.string(),
    createdAt: Timestamp,
  })
  .meta({ id: "FixCommitConfirmation" });
export type FixCommitConfirmation = z.infer<typeof FixCommitConfirmation>;

export const FixCommitPreflight = z
  .object({
    id: z.string(),
    issueId: z.string(),
    runnerId: RunnerId,
    runnerDisplayName: RunnerHostDisplayName.nullable(),
    agentId: z.string(),
    harness: NullableDispatchHarness,
    model: NullableDispatchModel,
    effort: NullableDispatchEffort,
    reviewVisitId: z.string(),
    requirementsRevisionId: z.string(),
    expectedReviewDispatchId: z.string().nullable(),
    expectedReviewAttemptId: z.string().nullable(),
    source: FixCommitPreflightSource,
    sourceReportId: z.string().nullable(),
    state: FixCommitPreflightState,
    revisionInput: ReviewRevisionInput,
    resolvedCommit: ReviewHandoffCommit.nullable(),
    failureReason: FixCommitPreflightFailureReason.nullable(),
    failureMessage: z.string().max(400).nullable(),
    createdAt: Timestamp,
    resolvedAt: Timestamp.nullable(),
    /** Present only for a caller currently eligible to confirm it. */
    confirmation: FixCommitConfirmation.nullable(),
  })
  .meta({ id: "FixCommitPreflight" });
export type FixCommitPreflight = z.infer<typeof FixCommitPreflight>;

export const FixCommitPreflightStateResponse = z
  .object({
    issueId: z.string(),
    /** Controlled by ORRERY_SEND_BACK_REDISPATCH (#442), independent of AI review gates. */
    enabled: z.boolean(),
    openVisit: ReviewPreflightOpenVisit.nullable(),
    interruption: ReviewInterruption,
    eligibility: FixCommitPreflightEligibility,
    candidates: z.array(FixCommitCandidate).max(40),
    runners: z.array(FixCommitPreflightRunnerOption).max(64),
    preflights: z.array(FixCommitPreflight).max(20),
  })
  .meta({ id: "FixCommitPreflightStateResponse" });
export type FixCommitPreflightStateResponse = z.infer<typeof FixCommitPreflightStateResponse>;

export const ConfirmFixCommitPreflightRequest = z
  .object({
    runnerId: RunnerId,
    agentId: z.string().min(1).max(200),
    reviewVisitId: z.string().min(1).max(200),
    requirementsRevisionId: z.string().min(1).max(200),
    expectedReviewDispatchId: z.string().min(1).max(200).nullable(),
    expectedReviewAttemptId: z.string().min(1).max(200).nullable(),
    harness: DispatchHarness.nullable().optional(),
    model: DispatchModel.nullable().optional(),
    effort: DispatchEffort.nullable().optional(),
    resolvedCommit: ReviewHandoffCommit,
  })
  .meta({ id: "ConfirmFixCommitPreflightRequest" });
export type ConfirmFixCommitPreflightRequest = z.infer<typeof ConfirmFixCommitPreflightRequest>;

export const FixCommitPreflightResultRequest = z
  .discriminatedUnion("state", [
    z.object({
      state: z.literal("resolved"),
      resolvedCommit: ReviewHandoffCommit,
    }),
    z.object({
      state: z.literal("failed"),
      reason: FixCommitPreflightFailureReason,
    }),
  ])
  .meta({ id: "FixCommitPreflightResultRequest" });
export type FixCommitPreflightResultRequest = z.infer<typeof FixCommitPreflightResultRequest>;

/** Nullable full commit component, so generated clients see `string | null`. */
export const NullableReviewHandoffCommit = ReviewHandoffCommit.nullable().meta({
  id: "NullableReviewHandoffCommit",
});
export type NullableReviewHandoffCommit = z.infer<typeof NullableReviewHandoffCommit>;

/**
 * Full feedback delivered to a fix implementation (#438/#445). This stays
 * separate from the optional 16,000-character Dispatch instructions (`prompt`)
 * and uses the same 20,000-character bound as a posted comment. The bound is
 * measured in Unicode code points, the same unit as Postgres `char_length`,
 * rather than Zod `.max`'s UTF-16 code units. Trash hides it with the issue;
 * purge scrubs it from command payloads.
 */
export const DispatchFeedback = z
  .string()
  .trim()
  .min(1, "Write feedback for the fix.")
  .refine((value) => Array.from(value).length <= MAX_SEND_BACK_BODY_LENGTH, {
    message: `Use at most ${MAX_SEND_BACK_BODY_LENGTH.toLocaleString("en-US")} characters.`,
  })
  .meta({ id: "DispatchFeedback", maxLength: MAX_SEND_BACK_BODY_LENGTH });
export type DispatchFeedback = z.infer<typeof DispatchFeedback>;

/**
 * Fixed metadata for an implementation Dispatch started from a confirmed fix
 * revision (#438/#445). The exact start commit is stored separately from the
 * original comparison base, which is null when no report or captured handoff
 * supplied one.
 */
export const DispatchFixCommand = z
  .object({
    commentId: z.string().min(1).max(200),
    confirmationId: z.string().min(1).max(200),
    startCommit: ReviewHandoffCommit,
    originalBaseCommit: NullableReviewHandoffCommit,
  })
  .meta({ id: "DispatchFixCommand" });
export type DispatchFixCommand = z.infer<typeof DispatchFixCommand>;

/** Scope a queue-fix operation ID to one human and issue (#438/#445). */
export const FixQueueOperationId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .meta({ id: "FixQueueOperationId" });
export type FixQueueOperationId = z.infer<typeof FixQueueOperationId>;

/**
 * Human HTTP request to save feedback and queue one fresh implementation
 * Dispatch at the confirmed fix commit. Identical resubmission with the same
 * human, issue and operationId returns the original result; changed input
 * under the same ID is a 409 Problem.
 */
export const QueueFixRequest = z
  .object({
    operationId: FixQueueOperationId,
    confirmationId: z.string().trim().min(1).max(200),
    body: DispatchFeedback,
    prompt: DispatchPrompt.optional(),
  })
  .meta({ id: "QueueFixRequest" });
export type QueueFixRequest = z.infer<typeof QueueFixRequest>;

/** Non-secret reference to the pending implementation Dispatch a fix queued. */
export const FixQueueDispatchReference = z
  .object({
    id: DispatchId,
    dispatchAttemptId: DispatchAttemptId,
    runnerId: RunnerId,
    agentId: z.string().trim().min(1).max(200),
    state: z.literal("pending"),
    purpose: z.literal("implementation"),
    harness: NullableDispatchHarness,
    model: NullableDispatchModel,
    effort: NullableDispatchEffort,
    startCommit: ReviewHandoffCommit,
    originalBaseCommit: NullableReviewHandoffCommit,
  })
  .meta({ id: "FixQueueDispatchReference" });
export type FixQueueDispatchReference = z.infer<typeof FixQueueDispatchReference>;

/**
 * The durable outcome of queueing one fix. No Dispatch token is minted until
 * the selected Runner accepts the pending Dispatch.
 */
export const QueueFixResult = z
  .object({
    outcome: z.literal("queued"),
    issueId: z.string(),
    commentId: z.string(),
    confirmationId: z.string(),
    dispatch: FixQueueDispatchReference,
  })
  .meta({ id: "QueueFixResult" });
export type QueueFixResult = z.infer<typeof QueueFixResult>;

/** Verify one explicit local revision inside the Runner checkout (#443). */
export const ResolveFixCommitCommandPayload = z
  .object({
    preflightId: z.string().min(1).max(200),
    issueId: z.string().min(1).max(200),
    revision: ReviewRevisionInput,
  })
  .meta({ id: "ResolveFixCommitCommandPayload" });
export type ResolveFixCommitCommandPayload = z.infer<typeof ResolveFixCommitCommandPayload>;

/** Server-to-runner control commands carried by the transactional outbox. */
export const RunnerCommandKind = z
  .enum([
    "dispatch",
    "cancel",
    "input_resolved",
    "probe_model",
    "probe_catalog",
    "resolve_review_target",
    "resolve_fix_commit",
  ])
  .meta({ id: "RunnerCommandKind" });
export type RunnerCommandKind = z.infer<typeof RunnerCommandKind>;

/**
 * Review-only pinned target sent with a Dispatch command (#401, #411). The
 * Runner re-validates the exact commit pair and required tree content locally
 * before claiming; implementation commands omit it and keep legacy behavior.
 */
export const ReviewDispatchCommand = z
  .object({
    baseSha: ReviewHandoffCommit,
    headSha: ReviewHandoffCommit,
    mode: ReviewMode,
    /** Exact selected check ids for verify; empty for inspection. */
    checkIds: z.array(ReviewCheckId).max(32).default([]),
    /** Opaque approved catalog revision confirmed for verify; null for inspection. */
    catalogRevision: Sha256Hex.nullable().default(null),
  })
  .meta({ id: "ReviewDispatchCommand" });
export type ReviewDispatchCommand = z.infer<typeof ReviewDispatchCommand>;

export const DispatchCommandPayload = z
  .object({
    dispatchId: DispatchId,
    dispatchAttemptId: DispatchAttemptId,
    issueId: z.string(),
    projectId: z.string(),
    workspaceId: z.string(),
    agentId: z.string(),
    /** Optional for older Runner commands; omitted means implementation. */
    purpose: WorkSessionPurpose.optional(),
    prompt: DispatchPrompt.optional(),
    /** Present on review-purpose commands; omitted on legacy implementation commands. */
    review: ReviewDispatchCommand.optional(),
    /** Full posted feedback for a confirmed fix Dispatch, separate from `prompt` (#445). */
    feedback: DispatchFeedback.optional(),
    /** Pinned fix start and original comparison base metadata (#445). */
    fix: DispatchFixCommand.optional(),
  })
  .extend(DispatchOptions.shape)
  .meta({ id: "DispatchCommandPayload" });
export type DispatchCommandPayload = z.infer<typeof DispatchCommandPayload>;

export const CancelCommandPayload = z
  .object({
    dispatchId: DispatchId,
    dispatchAttemptId: DispatchAttemptId,
    issueId: z.string(),
    reason: z.string(),
  })
  .meta({ id: "CancelCommandPayload" });
export type CancelCommandPayload = z.infer<typeof CancelCommandPayload>;

export const InputResolvedCommandPayload = z
  .object({
    dispatchId: DispatchId,
    dispatchAttemptId: DispatchAttemptId,
    issueId: z.string(),
    questionId: z.string(),
    resolution: z.enum(["answered", "fallback_used"]),
    answer: z.string(),
  })
  .meta({ id: "InputResolvedCommandPayload" });
export type InputResolvedCommandPayload = z.infer<typeof InputResolvedCommandPayload>;

/**
 * Runner-level probes carry only opaque local identifiers. No path, command or
 * flag from the control plane is ever executed by the Runner (ADR-0011).
 */
export const ProbeModelCommandPayload = z
  .object({
    harness: DispatchHarness,
    model: DispatchModel,
  })
  .meta({ id: "ProbeModelCommandPayload" });
export type ProbeModelCommandPayload = z.infer<typeof ProbeModelCommandPayload>;

export const ProbeCatalogCommandPayload = z
  .object({})
  .meta({ id: "ProbeCatalogCommandPayload" });
export type ProbeCatalogCommandPayload = z.infer<typeof ProbeCatalogCommandPayload>;

export const RunnerCommandPayload = z
  .union([
    DispatchCommandPayload,
    CancelCommandPayload,
    InputResolvedCommandPayload,
    ProbeModelCommandPayload,
    ProbeCatalogCommandPayload,
    ResolveReviewTargetCommandPayload,
    ResolveFixCommitCommandPayload,
  ])
  .meta({ id: "RunnerCommandPayload" });
export type RunnerCommandPayload = z.infer<typeof RunnerCommandPayload>;

const runnerCommandBase = {
  commandId: z.string().min(1),
  runnerId: RunnerId,
  seq: z.int().positive(),
  createdAt: Timestamp,
  expiresAt: Timestamp,
};

const dispatchCommandBase = {
  ...runnerCommandBase,
  dispatchId: DispatchId,
  dispatchAttemptId: DispatchAttemptId,
};

/** Probe commands are runner-level: they belong to no Dispatch attempt. */
const probeCommandBase = {
  ...runnerCommandBase,
  dispatchId: z.null(),
  dispatchAttemptId: z.null(),
};

export const DispatchRunnerCommand = z
  .object({ ...dispatchCommandBase, kind: z.literal("dispatch"), payload: DispatchCommandPayload })
  .meta({ id: "DispatchRunnerCommand" });
export const CancelRunnerCommand = z
  .object({ ...dispatchCommandBase, kind: z.literal("cancel"), payload: CancelCommandPayload })
  .meta({ id: "CancelRunnerCommand" });
export const InputResolvedRunnerCommand = z
  .object({
    ...dispatchCommandBase,
    kind: z.literal("input_resolved"),
    payload: InputResolvedCommandPayload,
  })
  .meta({ id: "InputResolvedRunnerCommand" });
export const ProbeModelRunnerCommand = z
  .object({
    ...probeCommandBase,
    kind: z.literal("probe_model"),
    payload: ProbeModelCommandPayload,
  })
  .meta({ id: "ProbeModelRunnerCommand" });
export const ProbeCatalogRunnerCommand = z
  .object({
    ...probeCommandBase,
    kind: z.literal("probe_catalog"),
    payload: ProbeCatalogCommandPayload,
  })
  .meta({ id: "ProbeCatalogRunnerCommand" });
export const ResolveReviewTargetRunnerCommand = z
  .object({
    ...probeCommandBase,
    kind: z.literal("resolve_review_target"),
    payload: ResolveReviewTargetCommandPayload,
  })
  .meta({ id: "ResolveReviewTargetRunnerCommand" });
export const ResolveFixCommitRunnerCommand = z
  .object({
    ...probeCommandBase,
    kind: z.literal("resolve_fix_commit"),
    payload: ResolveFixCommitCommandPayload,
  })
  .meta({ id: "ResolveFixCommitRunnerCommand" });

/** One durable, ordered command from a Runner's outbox. */
export const RunnerCommand = z
  .discriminatedUnion("kind", [
    DispatchRunnerCommand,
    CancelRunnerCommand,
    InputResolvedRunnerCommand,
    ProbeModelRunnerCommand,
    ProbeCatalogRunnerCommand,
    ResolveReviewTargetRunnerCommand,
    ResolveFixCommitRunnerCommand,
  ])
  .meta({ id: "RunnerCommand" });
export type RunnerCommand = z.infer<typeof RunnerCommand>;

export const RunnerCommandsResponse = z
  .object({ commands: z.array(RunnerCommand) })
  .meta({ id: "RunnerCommandsResponse" });
export type RunnerCommandsResponse = z.infer<typeof RunnerCommandsResponse>;

export const CommandsQuery = z
  .object({
    afterSeq: z.coerce.number().int().nonnegative().default(0),
    waitMs: z.coerce.number().int().min(0).max(25000).default(0),
  })
  .meta({ id: "CommandsQuery" });
export type CommandsQuery = z.infer<typeof CommandsQuery>;

export const AckCommandsRequest = z
  .object({ upToSeq: z.int().nonnegative() })
  .meta({ id: "AckCommandsRequest" });
export type AckCommandsRequest = z.infer<typeof AckCommandsRequest>;

export const AckCommandsResponse = z
  .object({ ackedSeq: z.int().nonnegative() })
  .meta({ id: "AckCommandsResponse" });
export type AckCommandsResponse = z.infer<typeof AckCommandsResponse>;

/**
 * Typed, versioned ACP/Runner diagnostics. Every variant carries `version` so a
 * future shape can be added without misreading an older streamed event.
 */
const diagnosticVersion = z.literal(1);

export const AcpNotInstalledDiagnostic = z
  .object({
    kind: z.literal("acp_not_installed"),
    version: diagnosticVersion,
    message: z.string().min(1).max(2000),
    harness: z.string().min(1).max(64).optional(),
  })
  .meta({ id: "AcpNotInstalledDiagnostic" });

/** The Dispatch named a Harness this Runner does not have locally. */
export const HarnessUnavailableDiagnostic = z
  .object({
    kind: z.literal("harness_unavailable"),
    version: diagnosticVersion,
    message: z.string().min(1).max(2000),
    harness: z.string().min(1).max(64).optional(),
  })
  .meta({ id: "HarnessUnavailableDiagnostic" });

/** The Harness rejected the requested model over ACP; the session was released. */
export const ModelRejectedDiagnostic = z
  .object({
    kind: z.literal("model_rejected"),
    version: diagnosticVersion,
    message: z.string().min(1).max(2000),
    harness: z.string().min(1).max(64).optional(),
    model: z.string().min(1).max(200).optional(),
  })
  .meta({ id: "ModelRejectedDiagnostic" });

export const AcpSpawnFailedDiagnostic = z
  .object({
    kind: z.literal("acp_spawn_failed"),
    version: diagnosticVersion,
    message: z.string().min(1).max(2000),
    exitCode: z.int().optional(),
  })
  .meta({ id: "AcpSpawnFailedDiagnostic" });

export const AcpCrashedDiagnostic = z
  .object({
    kind: z.literal("acp_crashed"),
    version: diagnosticVersion,
    message: z.string().min(1).max(2000),
    exitCode: z.int().optional(),
    signal: z.string().max(64).optional(),
  })
  .meta({ id: "AcpCrashedDiagnostic" });

export const AuthExpiredDiagnostic = z
  .object({
    kind: z.literal("auth_expired"),
    version: diagnosticVersion,
    message: z.string().min(1).max(2000),
    /** A concrete step the human can take, e.g. "Run `opencode auth login`". */
    remediation: z.string().min(1).max(2000),
  })
  .meta({ id: "AuthExpiredDiagnostic" });

export const UsageLimitDiagnostic = z
  .object({
    kind: z.literal("usage_limit"),
    version: diagnosticVersion,
    message: z.string().min(1).max(2000),
    resetsAt: Timestamp.optional(),
  })
  .meta({ id: "UsageLimitDiagnostic" });

export const ProviderOverloadDiagnostic = z
  .object({
    kind: z.literal("provider_overload"),
    version: diagnosticVersion,
    message: z.string().min(1).max(2000),
    attempt: z.int().positive(),
    nextRetryAt: Timestamp.optional(),
    countdownSeconds: z.int().nonnegative().optional(),
  })
  .meta({ id: "ProviderOverloadDiagnostic" });

export const PermissionDeniedDiagnostic = z
  .object({
    kind: z.literal("permission_denied"),
    version: diagnosticVersion,
    message: z.string().min(1).max(2000),
    tool: z.string().max(64).optional(),
    path: z.string().max(2000).optional(),
  })
  .meta({ id: "PermissionDeniedDiagnostic" });

export const RunnerDisconnectedDiagnostic = z
  .object({
    kind: z.literal("runner_disconnected"),
    version: diagnosticVersion,
    message: z.string().min(1).max(2000),
    lastSeq: z.int().nonnegative().optional(),
  })
  .meta({ id: "RunnerDisconnectedDiagnostic" });

export const SessionDiagnostic = z
  .discriminatedUnion("kind", [
    AcpNotInstalledDiagnostic,
    HarnessUnavailableDiagnostic,
    ModelRejectedDiagnostic,
    AcpSpawnFailedDiagnostic,
    AcpCrashedDiagnostic,
    AuthExpiredDiagnostic,
    UsageLimitDiagnostic,
    ProviderOverloadDiagnostic,
    PermissionDeniedDiagnostic,
    RunnerDisconnectedDiagnostic,
  ])
  .meta({ id: "SessionDiagnostic" });
export type SessionDiagnostic = z.infer<typeof SessionDiagnostic>;

/** `owner_only` raw stdout is only ever served to the Runner host owner. */
export const StreamChunkVisibility = z
  .enum(["project_readers", "owner_only"])
  .meta({ id: "StreamChunkVisibility" });
export type StreamChunkVisibility = z.infer<typeof StreamChunkVisibility>;

export const StreamChunkKind = z
  .enum(["event", "diagnostic", "raw_output"])
  .meta({ id: "StreamChunkKind" });
export type StreamChunkKind = z.infer<typeof StreamChunkKind>;

/** One spooled, ordered line of a session stream (tool call, diff, plan, etc.). */
export const StreamChunk = z
  .object({
    seq: z.int().positive(),
    kind: StreamChunkKind,
    visibility: StreamChunkVisibility.default("project_readers"),
    eventType: z.string().min(1).max(64).optional(),
    summary: z.string().max(2000).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    diagnostic: SessionDiagnostic.optional(),
  })
  .meta({ id: "StreamChunk" });
export type StreamChunk = z.infer<typeof StreamChunk>;

/** An idempotent `fromSeq..toSeq` window replayed by the local spool. */
export const StreamBatchRequest = z
  .object({
    dispatchAttemptId: DispatchAttemptId,
    fromSeq: z.int().positive(),
    toSeq: z.int().positive(),
    chunks: z.array(StreamChunk).max(1000),
  })
  .refine((value) => value.toSeq >= value.fromSeq, {
    message: "toSeq must not be smaller than fromSeq.",
  })
  .meta({ id: "StreamBatchRequest" });
export type StreamBatchRequest = z.infer<typeof StreamBatchRequest>;

export const StreamBatchResponse = z
  .object({ ackedSeq: z.int().nonnegative() })
  .meta({ id: "StreamBatchResponse" });
export type StreamBatchResponse = z.infer<typeof StreamBatchResponse>;

export const StreamQuery = z
  .object({ afterSeq: z.coerce.number().int().nonnegative().default(0) })
  .meta({ id: "StreamQuery" });
export type StreamQuery = z.infer<typeof StreamQuery>;

export const StreamResponse = z
  .object({
    chunks: z.array(StreamChunk),
    nextAfterSeq: z.int().nonnegative(),
    rolledUp: z.boolean(),
  })
  .meta({ id: "StreamResponse" });
export type StreamResponse = z.infer<typeof StreamResponse>;

/** A reconnect reports the attempts still running locally and their last seq. */
export const ReconnectAttempt = z
  .object({
    dispatchAttemptId: DispatchAttemptId,
    lastSeq: z.int().nonnegative(),
  })
  .meta({ id: "ReconnectAttempt" });
export type ReconnectAttempt = z.infer<typeof ReconnectAttempt>;

export const ReconnectRequest = z
  .object({ activeAttempts: z.array(ReconnectAttempt).max(64) })
  .meta({ id: "ReconnectRequest" });
export type ReconnectRequest = z.infer<typeof ReconnectRequest>;

export const ReconnectResolution = z
  .object({
    dispatchId: DispatchId,
    dispatchAttemptId: DispatchAttemptId,
    state: DispatchState,
    resumed: z.boolean(),
    lastSeq: z.int().nonnegative(),
  })
  .meta({ id: "ReconnectResolution" });
export type ReconnectResolution = z.infer<typeof ReconnectResolution>;

export const ReconnectResponse = z
  .object({ resolutions: z.array(ReconnectResolution) })
  .meta({ id: "ReconnectResponse" });
export type ReconnectResponse = z.infer<typeof ReconnectResponse>;

/** Explicit human settlement of an uncertain attempt before any re-dispatch. */
export const ResolveUncertainRequest = z
  .object({ outcome: z.enum(["released", "completed"]) })
  .meta({ id: "ResolveUncertainRequest" });
export type ResolveUncertainRequest = z.infer<typeof ResolveUncertainRequest>;
