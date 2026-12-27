import {
  reviewVerificationEligibility,
  type HarnessReviewSupport,
  type CreateDispatchRequest,
  type ReviewMode,
} from "@orrery/contract";

export interface ReviewVerificationCheckOption {
  id: string;
  label: string;
}

export interface ReviewHarnessVerification {
  available: boolean;
  checks: ReviewVerificationCheckOption[];
  backend: string | null;
  catalogRevision: string | null;
  detail: string | null;
}

/**
 * #417: describe whether one Harness advertises proven isolated verification
 * and the exact owner-approved checks it may execute. An unavailable Harness
 * never offers a checks-only or inspection downgrade silently.
 */
export function reviewHarnessVerification(
  support: HarnessReviewSupport | undefined | null,
): ReviewHarnessVerification {
  const eligibility = reviewVerificationEligibility(support, "isolated_checks");
  if (!eligibility.supported) {
    return {
      available: false,
      checks: [],
      backend: null,
      catalogRevision: null,
      detail: eligibility.detail,
    };
  }
  const checks = (support?.verification?.checks ?? []).map((check) => ({
    id: check.id,
    label: check.label,
  }));
  return {
    available: true,
    checks,
    backend: eligibility.backend,
    catalogRevision: eligibility.catalogRevision,
    detail: null,
  };
}

/** Canonical declared-order check selection; no duplicates and no unknown ids. */
export function reviewVerificationSelection(
  checks: readonly ReviewVerificationCheckOption[],
  selectedIds: readonly string[],
): string[] {
  const wanted = new Set(selectedIds);
  return checks.filter((check) => wanted.has(check.id)).map((check) => check.id);
}

export function reviewVerificationSelectedLabels(
  checks: readonly ReviewVerificationCheckOption[],
  selectedIds: readonly string[],
): string[] {
  const wanted = new Set(selectedIds);
  return checks.filter((check) => wanted.has(check.id)).map((check) => check.label);
}

/** Human-readable mode line used on the form and in the confirmation dialog. */
export function reviewDelegationModeSummary(
  mode: ReviewMode,
  checks: readonly ReviewVerificationCheckOption[],
  selectedIds: readonly string[],
): string {
  if (mode === "inspect") return "Mode Inspect (Tests not run)";
  const labels = reviewVerificationSelectedLabels(checks, selectedIds);
  return labels.length === 0
    ? "Mode Verify with tests (choose approved checks)"
    : `Mode Verify with tests: ${labels.join(", ")}`;
}

export function reviewVerificationModeAvailable(
  verificationEnabled: boolean,
  harness: ReviewHarnessVerification,
): boolean {
  return (
    verificationEnabled &&
    harness.available &&
    harness.checks.length > 0 &&
    harness.catalogRevision !== null
  );
}

/** Compare the exact dispatch fields, including ordered checks and catalog revision. */
export function sameReviewSelection(
  first: CreateDispatchRequest,
  next: CreateDispatchRequest | null,
) {
  return (
    next !== null &&
    first.reviewConfirmationId === next.reviewConfirmationId &&
    first.runnerId === next.runnerId &&
    first.harness === next.harness &&
    first.model === next.model &&
    first.effort === next.effort &&
    first.mode === next.mode &&
    first.catalogRevision === next.catalogRevision &&
    JSON.stringify(first.checkIds) === JSON.stringify(next.checkIds)
  );
}
