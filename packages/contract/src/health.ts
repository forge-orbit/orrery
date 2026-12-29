import { z } from "zod";

/**
 * Review release protocol advertised on `/healthz` and `/readyz` (#415).
 * Every serving instance must report this exact version before an operator
 * enables `ORRERY_REVIEW_INSPECTION`; the release check script refuses a
 * fleet with an older, newer or missing value.
 */
export const REVIEW_RELEASE_PROTOCOL_VERSION = 1;

/**
 * Send-back & re-dispatch release protocol advertised inside `reviewRelease`
 * on `/healthz` and `/readyz` (#438/#442). Every serving instance must report
 * this exact version before an operator enables `ORRERY_SEND_BACK_REDISPATCH`.
 * Older servers omit `sendBackRedispatch`, distinguishing incompatible
 * instances from disabled (`enabled: false`) and ready (`enabled: true`) ones.
 */
export const SEND_BACK_REDISPATCH_RELEASE_PROTOCOL_VERSION = 1;

export const SendBackRedispatchReleaseInfo = z
  .object({
    protocolVersion: z.number().int().nonnegative(),
    enabled: z.boolean(),
  })
  .meta({ id: "SendBackRedispatchReleaseInfo" });

export const ReviewReleaseInfo = z
  .object({
    protocolVersion: z.number().int().nonnegative(),
    inspectionEnabled: z.boolean(),
    /** Separate default-off rollout gate for isolated verification (#417). */
    verificationEnabled: z.boolean().default(false),
    /**
     * Optional additive release metadata for send-back & re-dispatch (#438/#442).
     * Intentionally has no default so pre-#442 protocol-1 servers stay visibly
     * distinct (incompatible) from servers with the gate off (`enabled: false`).
     */
    sendBackRedispatch: SendBackRedispatchReleaseInfo.optional(),
  })
  .meta({ id: "ReviewReleaseInfo" });

export const Health = z
  .object({
    status: z.enum(["ok", "degraded"]),
    version: z.string(),
    /**
     * Additive release field. An older server omits it and parses as
     * protocol 0 with the gate off, so clients stay compatible while release
     * checks still detect a mixed-version fleet.
     */
    reviewRelease: ReviewReleaseInfo.default({
      protocolVersion: 0,
      inspectionEnabled: false,
      verificationEnabled: false,
    }),
  })
  .meta({ id: "Health" });

export type SendBackRedispatchReleaseInfo = z.infer<typeof SendBackRedispatchReleaseInfo>;
export type ReviewReleaseInfo = z.infer<typeof ReviewReleaseInfo>;
export type Health = z.infer<typeof Health>;
