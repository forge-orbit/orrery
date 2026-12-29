import {
  REVIEW_RELEASE_PROTOCOL_VERSION,
  SEND_BACK_REDISPATCH_RELEASE_PROTOCOL_VERSION,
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
  /** `ORRERY_SEND_BACK_REDISPATCH`: the separate default-off send-back & re-dispatch gate (#438/#442). */
  sendBackRedispatchEnabled?: boolean | undefined;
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
  sendBackRedispatchEnabled = false,
}: SystemDeps): SystemService {
  const reviewRelease: ReviewReleaseInfo = {
    protocolVersion: REVIEW_RELEASE_PROTOCOL_VERSION,
    inspectionEnabled: reviewInspectionEnabled,
    // Verification is only reachable when the inspection gate is also open;
    // health must never advertise a gate that dispatch would refuse.
    verificationEnabled: reviewVerificationEnabled && reviewInspectionEnabled,
    // Send-back & re-dispatch is independent of AI review inspection so manual
    // handoffs can use it without enabling delegated review (#438/#442).
    sendBackRedispatch: {
      protocolVersion: SEND_BACK_REDISPATCH_RELEASE_PROTOCOL_VERSION,
      enabled: sendBackRedispatchEnabled,
    },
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
