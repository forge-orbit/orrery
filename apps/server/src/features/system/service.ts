import {
  REVIEW_RELEASE_PROTOCOL_VERSION,
  type Health,
  type ReviewReleaseInfo,
} from "@orrery/contract";
import type { HealthResult } from "../../platform/storage.ts";
import { version } from "../../platform/version.ts";

export interface SystemDeps {
  ping: () => Promise<void>;
  checkStorage: () => Promise<HealthResult>;
  /** `ORRERY_REVIEW_INSPECTION`: the default-off delegated-review rollout gate. */
  reviewInspectionEnabled?: boolean | undefined;
  /** `ORRERY_REVIEW_VERIFICATION`: the separate default-off verification gate (#417). */
  reviewVerificationEnabled?: boolean | undefined;
}

export interface SystemService {
  health(): Health;
  ready(): Promise<Health>;
}

export function createSystemService({
  ping,
  checkStorage,
  reviewInspectionEnabled = false,
  reviewVerificationEnabled = false,
}: SystemDeps): SystemService {
  const reviewRelease: ReviewReleaseInfo = {
    protocolVersion: REVIEW_RELEASE_PROTOCOL_VERSION,
    inspectionEnabled: reviewInspectionEnabled,
    // Verification is only reachable when the inspection gate is also open;
    // health must never advertise a gate that dispatch would refuse.
    verificationEnabled: reviewVerificationEnabled && reviewInspectionEnabled,
  };
  return {
    health: () => ({ status: "ok", version, reviewRelease }),
    async ready() {
      try {
        const [storage] = await Promise.all([checkStorage(), ping()]);
        return storage.ok
          ? { status: "ok", version, reviewRelease }
          : { status: "degraded", version, reviewRelease };
      } catch {
        return { status: "degraded", version, reviewRelease };
      }
    },
  };
}
