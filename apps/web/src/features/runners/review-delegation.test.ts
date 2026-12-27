import type { HarnessReviewSupport } from "@orrery/contract";
import { describe, expect, it } from "vitest";
import {
  reviewDelegationModeSummary,
  reviewHarnessVerification,
  reviewVerificationModeAvailable,
  reviewVerificationSelection,
  sameReviewSelection,
} from "./review-delegation.ts";

const verified: HarnessReviewSupport = {
  version: 1,
  inspection: {
    version: 1,
    supported: true,
    mode: "tool_only",
    backend: "bubblewrap",
    network: "isolated",
    denialVerified: true,
  },
  verification: {
    version: 1,
    supported: true,
    mode: "isolated_checks",
    backend: "bubblewrap",
    network: "isolated",
    denialVerified: true,
    checks: [
      { id: "unit", label: "Unit tests" },
      { id: "integration", label: "Integration tests" },
    ],
    limits: {
      timeoutMs: 60_000,
      maxOutputBytes: 65_536,
      maxCpuSeconds: 60,
      maxAddressSpaceBytes: 1_073_741_824,
      maxFileSizeBytes: 16_777_216,
      maxOpenFiles: 256,
      maxWorkBytes: 67_108_864,
      maxTmpBytes: 16_777_216,
      maxProcesses: 64,
      maxRunMs: 120_000,
    },
    catalogRevision: "a".repeat(64),
  },
};

describe("review delegation verification helpers (#417)", () => {
  it("advertises only proven isolated checks and their labels", () => {
    const state = reviewHarnessVerification(verified);
    expect(state.available).toBe(true);
    expect(state.checks.map((check) => check.id)).toEqual(["unit", "integration"]);
    expect(state.catalogRevision).toBe("a".repeat(64));
    expect(reviewVerificationModeAvailable(true, state)).toBe(true);
    expect(reviewVerificationModeAvailable(false, state)).toBe(false);
    const withoutRevision = reviewHarnessVerification({
      ...verified,
      verification: { ...verified.verification!, catalogRevision: undefined },
    });
    expect(withoutRevision.available).toBe(false);
    expect(reviewVerificationModeAvailable(true, withoutRevision)).toBe(false);
  });

  it("refuses an unverified or absent verification capability without downgrade", () => {
    const unverified: HarnessReviewSupport = {
      ...verified,
      verification: verified.verification!,
    };
    unverified.verification = {
      ...verified.verification!,
      denialVerified: false,
      reason: "proof failed",
    };
    const state = reviewHarnessVerification(unverified);
    expect(state.available).toBe(false);
    expect(state.detail).toContain("proof failed");
    expect(reviewVerificationModeAvailable(true, state)).toBe(false);
    expect(reviewHarnessVerification(undefined).available).toBe(false);
  });

  it("canonicalizes explicit selection and summarizes it for confirmation", () => {
    const state = reviewHarnessVerification(verified);
    const selection = reviewVerificationSelection(state.checks, ["integration", "unknown"]);
    expect(selection).toEqual(["integration"]);
    expect(reviewDelegationModeSummary("verify", state.checks, selection)).toContain(
      "Integration tests",
    );
    expect(reviewDelegationModeSummary("inspect", state.checks, selection)).toBe(
      "Mode Inspect (Tests not run)",
    );
  });

  it("detects any material change to the frozen review selection", () => {
    const base = {
      runnerId: "runner-1",
      purpose: "review" as const,
      reviewConfirmationId: "conf-1",
      harness: "codex",
      model: "gpt-6",
      effort: "medium",
      mode: "verify" as const,
      checkIds: ["unit", "integration"],
      catalogRevision: "a".repeat(64),
    };
    expect(sameReviewSelection(base, { ...base, checkIds: ["unit", "integration"] })).toBe(true);
    expect(sameReviewSelection(base, null)).toBe(false);
    expect(sameReviewSelection(base, { ...base, reviewConfirmationId: "conf-2" })).toBe(false);
    expect(sameReviewSelection(base, { ...base, checkIds: ["integration", "unit"] })).toBe(false);
    expect(sameReviewSelection(base, { ...base, catalogRevision: "b".repeat(64) })).toBe(false);
    expect(sameReviewSelection(base, { ...base, mode: "inspect" })).toBe(false);
  });
});
