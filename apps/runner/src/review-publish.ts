import type { ReviewReport, ReviewReportStatus } from "@orrery/contract";
import { RunnerRequestError } from "./client.ts";

export type ReviewPublicationOutcome =
  | { kind: "reported"; report: ReviewReport | null }
  | { kind: "ended"; status: ReviewReportStatus }
  | { kind: "rejected"; error: unknown }
  | { kind: "aborted" };

export interface PublishReviewOptions {
  submit: () => Promise<ReviewReport>;
  status: () => Promise<ReviewReportStatus>;
  signal: AbortSignal;
  write: (line: string) => void;
  /** Retries after an ambiguous submit error; default 4. */
  maxAttempts?: number;
  /** Backoff base in milliseconds; default 250, injected small in tests. */
  retryDelayMs?: number;
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function ended(state: ReviewReportStatus): boolean {
  return (
    state.state === "failed" ||
    state.state === "cancelled" ||
    state.state === "expired" ||
    state.state === "uncertain"
  );
}

/**
 * #411: publish the reviewer's report and reconcile an ambiguous response
 * through the authenticated host status route. A report that committed before
 * the reply was lost resolves as `reported`; never resubmit a report that the
 * status route already shows published, and never retry a rejected payload.
 */
export async function publishReviewReport(
  options: PublishReviewOptions,
): Promise<ReviewPublicationOutcome> {
  const maxAttempts = options.maxAttempts ?? 4;
  const baseDelay = options.retryDelayMs ?? 250;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.signal.aborted) return { kind: "aborted" };
    try {
      const report = await options.submit();
      return { kind: "reported", report };
    } catch (error) {
      lastError = error;
      if (error instanceof RunnerRequestError && (error.status === 400 || error.status === 403)) {
        return { kind: "rejected", error };
      }
      options.write(
        `Review report publication ambiguous (${error instanceof Error ? error.message : String(error)}); reconciling via status.`,
      );
      try {
        const status = await options.status();
        if (status.state === "reported") {
          return { kind: "reported", report: status.report };
        }
        if (ended(status)) {
          return { kind: "ended", status };
        }
        if (
          error instanceof RunnerRequestError &&
          error.status === 409 &&
          error.code === "review_report_exists"
        ) {
          // A duplicate without a reported status is not something a retry can
          // repair; leave it to reconciliation failure below.
          return { kind: "rejected", error };
        }
      } catch (statusError) {
        options.write(
          `Could not reconcile review status: ${statusError instanceof Error ? statusError.message : String(statusError)}`,
        );
      }
      if (attempt < maxAttempts) {
        const waited = await waitAbortable(baseDelay * attempt, options.signal);
        if (!waited) return { kind: "aborted" };
      }
    }
  }
  return { kind: "rejected", error: lastError };
}
