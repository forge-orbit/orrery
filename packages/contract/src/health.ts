import { z } from "zod";

/**
 * Review release protocol advertised on `/healthz` and `/readyz` (#415).
 * Every serving instance must report this exact version before an operator
 * enables `ORRERY_REVIEW_INSPECTION`; the release check script refuses a
 * fleet with an older, newer or missing value.
 */
export const REVIEW_RELEASE_PROTOCOL_VERSION = 1;

export const ReviewReleaseInfo = z
  .object({
    protocolVersion: z.number().int().nonnegative(),
    inspectionEnabled: z.boolean(),
    /** Separate default-off rollout gate for isolated verification (#417). */
    verificationEnabled: z.boolean().default(false),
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

export type ReviewReleaseInfo = z.infer<typeof ReviewReleaseInfo>;
export type Health = z.infer<typeof Health>;
