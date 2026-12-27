import {
  unknownReviewChecksDetail,
  type HarnessReviewSupport,
  type ReviewCheckOutcome,
} from "@orrery/contract";
import type { AcpStdioClient } from "./acp.ts";
import { acpStreamUpdate } from "./acp-stream.ts";
import { adapterForHarness } from "./adapter.ts";
import { OrreryClient, RunnerRequestError } from "./client.ts";
import {
  loadReviewChecksConfig,
  ReviewCheckRefusalError,
  reviewChecksCatalogRevision,
  runReviewChecks,
  type ReviewCheckRunResult,
  type ReviewChecksConfig,
} from "./review-checks.ts";
import { buildReviewPrompt, parseReviewReportText } from "./review-prompt.ts";
import { publishReviewReport } from "./review-publish.ts";
import { startConfinedInspection, type ConfinedInspection } from "./review-inspection.ts";
import { assertCheckVerification, ReviewCapabilityError } from "./review-support.ts";
import { createStreamSpool, spoolDirectory, type StreamSpool } from "./spool.ts";
import type { SlotController } from "./slots.ts";
import type { SupervisionOptions } from "./supervise.ts";
import { resolveHarness, type HarnessDefinition } from "./harnesses.ts";

function sameCheckSelection(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    left.every((id) => right.includes(id))
  );
}

type PromptRaceResult =
  | { kind: "prompt"; value: unknown }
  | { kind: "error"; error: unknown }
  | { kind: "cancel"; reason: string }
  | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null };

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : undefined;

function agentTextFromUpdate(method: string, params: unknown): string {
  if (method !== "session/update") return "";
  const update = recordOf(recordOf(params)?.update);
  if (update?.sessionUpdate !== "agent_message_chunk") return "";
  const content = recordOf(update.content);
  return content?.type === "text" && typeof content.text === "string" ? content.text : "";
}

async function racePrompt(
  acp: AcpStdioClient,
  prompt: string,
  cancelled: Promise<string>,
  signal: AbortSignal,
  requestCancel: (reason: string) => void,
): Promise<PromptRaceResult> {
  const onAbort = () => requestCancel("shutdown");
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([
      acp.prompt(prompt).then(
        (value): PromptRaceResult => ({ kind: "prompt", value }),
        (error: unknown): PromptRaceResult => ({ kind: "error", error }),
      ),
      cancelled.then((reason): PromptRaceResult => ({ kind: "cancel", reason })),
      acp.exited.then((exit): PromptRaceResult => ({
        kind: "exit",
        code: exit.code,
        signal: exit.signal,
      })),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * #411, #417: supervise a live review-purpose Dispatch. In verify mode the
 * Runner first rechecks the selected checks and capability locally, executes
 * only those owner-approved checks in the isolated sandbox, reports trusted
 * outcomes separately, then spawns the tool-only inspection model with the
 * same pinned trees. It renews the lease with the attempt-bound supervisor
 * credential, publishes the report with the reviewer credential, reconciles a
 * lost reply through the host status route and releases a failed/aborted
 * attempt without changing the issue status.
 */
export async function superviseReviewDispatch(
  options: SupervisionOptions,
): Promise<SlotController> {
  const { acceptance, command, slot, pool, config, write } = options;
  const { dispatch, session } = acceptance;
  const issueId = command.issueId;
  const sessionId = session.id;
  const review = acceptance.review;
  if (dispatch.purpose !== "review" || review === undefined) {
    throw new Error(
      "A review supervisor requires a review-purpose acceptance with split credentials.",
    );
  }
  const dispatchAbort = new AbortController();
  const reviewerClient = new OrreryClient({
    server: options.server,
    credential: review.reviewerToken,
    signal: dispatchAbort.signal,
  });
  const supervisorClient = new OrreryClient({
    server: options.server,
    credential: review.supervisorToken,
  });
  const statusClient = new OrreryClient({
    server: options.server,
    credential: options.credential,
  });

  let resolveCancelled: ((reason: string) => void) | undefined;
  const cancelled = new Promise<string>((resolve) => {
    resolveCancelled = resolve;
  });
  let cancelledAlready = false;
  let revoked = false;
  let stopRenewal = false;
  const requestCancel = (reason: string): void => {
    if (cancelledAlready) return;
    cancelledAlready = true;
    if (reason === "revoked") revoked = true;
    stopRenewal = true;
    dispatchAbort.abort(reason);
    pool.markDraining(slot);
    resolveCancelled?.(reason);
  };

  let resolveFinished: (() => void) | undefined;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const controller: SlotController = {
    dispatchId: dispatch.id,
    dispatchAttemptId: command.dispatchAttemptId,
    issueId,
    requestCancel,
    cancelled,
    requestResumeInput: () => {},
    finished,
    outcome: "unknown",
    lastSeq: 0,
  };
  pool.attach(slot, controller);
  options.onController?.(controller);

  let watchdog: ReturnType<typeof setInterval> | undefined;
  let flushTimer: ReturnType<typeof setInterval> | undefined;
  let spool: StreamSpool | undefined;
  let activeFlush: Promise<number> | undefined;
  let streamClosed = false;
  let renewing = false;
  let inspection: ConfinedInspection | undefined;
  let disposed = false;
  let released = false;

  const stopStreamFlush = (): void => {
    streamClosed = true;
    if (flushTimer !== undefined) {
      clearInterval(flushTimer);
      flushTimer = undefined;
    }
  };
  const flushSpool = (): Promise<number> => {
    if (spool === undefined || streamClosed) return Promise.resolve(0);
    const current = spool;
    activeFlush = (activeFlush ?? Promise.resolve(0))
      .catch(() => {})
      .then(() => (streamClosed ? 0 : current.flush()))
      .catch((error: unknown) => {
        if (error instanceof RunnerRequestError && error.status === 401) {
          stopStreamFlush();
          revoked = true;
          write(
            `Stream flush rejected (${error.message}); terminating local review process group.`,
          );
          requestCancel("revoked");
          return 0;
        }
        if (
          error instanceof RunnerRequestError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429
        ) {
          stopStreamFlush();
          write(`Stream flush stopped (${error.message}).`);
          return 0;
        }
        write(`Stream flush failed; will retry: ${String(error)}`);
        return 0;
      });
    return activeFlush;
  };
  const spoolEvent = (method: string, params: unknown): void => {
    if (spool === undefined) return;
    void spool
      .append({ kind: "event", ...acpStreamUpdate(method, params) })
      .then((chunk) => {
        controller.lastSeq = Math.max(controller.lastSeq, chunk.seq);
      })
      .catch((error: unknown) => write(`Could not spool ACP update: ${String(error)}`));
  };

  const progress = async (summary: string): Promise<void> => {
    if (cancelledAlready) return;
    try {
      await reviewerClient.reportProgress(issueId, { sessionId, summary });
    } catch (error) {
      if (error instanceof RunnerRequestError && error.status === 401) {
        revoked = true;
        write("Reviewer credential revoked during progress report.");
        requestCancel("revoked");
      } else if (error instanceof RunnerRequestError && error.status === 409) {
        write("Review session is no longer live; stopping.");
        requestCancel("review_ended");
      } else {
        write(`Could not report review progress: ${String(error)}`);
      }
    }
  };

  const disposeInspection = async (): Promise<void> => {
    if (inspection === undefined || disposed) return;
    disposed = true;
    try {
      await inspection.dispose();
    } catch (error) {
      write(`Could not dispose review inspection: ${String(error)}`);
    }
  };

  const releaseSession = async (): Promise<void> => {
    if (released || revoked) return;
    released = true;
    try {
      await supervisorClient.stopWorkSession(issueId, { outcome: "released", sessionId });
      write("Released review work session.");
    } catch (error) {
      if (error instanceof RunnerRequestError && (error.status === 401 || error.status === 409)) {
        write("Review session was already ended by the server.");
      } else {
        write(`Could not release review work session: ${String(error)}`);
      }
    }
  };

  let turnText = "";
  const abortListener = () => requestCancel("shutdown");
  options.signal.addEventListener("abort", abortListener, { once: true });
  if (options.signal.aborted) requestCancel("shutdown");

  try {
    try {
      spool = await createStreamSpool({
        spoolDir: spoolDirectory(),
        dispatchAttemptId: command.dispatchAttemptId,
        apiBaseUrl: options.server,
        runnerId: dispatch.runnerId,
        dispatchId: dispatch.id,
        credential: options.credential,
      });
      flushTimer = setInterval(() => {
        void flushSpool();
      }, 1000);
      flushTimer.unref();
    } catch (error) {
      write(`Stream spool unavailable for this review dispatch: ${String(error)}`);
    }

    const pinned = command.review;
    if (
      pinned === undefined ||
      pinned.baseSha !== review.context.baseSha ||
      pinned.headSha !== review.context.headSha ||
      pinned.mode !== review.context.mode ||
      pinned.catalogRevision !== review.context.catalogRevision ||
      !sameCheckSelection(pinned.checkIds, review.context.checkIds)
    ) {
      throw new Error(
        "The accepted review comparison, check selection or catalog revision does not match the command's pinned values.",
      );
    }
    if (review.context.mode === "inspect" && review.context.checkIds.length > 0) {
      throw new Error("Inspection attempts must not select checks.");
    }
    if (review.context.mode === "inspect" && review.context.catalogRevision !== null) {
      throw new Error("Inspection attempts must not bind a check catalog revision.");
    }
    if (review.context.mode === "verify" && review.context.checkIds.length === 0) {
      throw new Error("Verification requires at least one explicitly selected approved check.");
    }
    const requestedHarness = command.harness ?? dispatch.harness ?? config.defaults.harness;
    if (requestedHarness === undefined) {
      throw new Error("A review Dispatch must name its Harness explicitly.");
    }
    const harness: HarnessDefinition | undefined =
      options.harnessDefinitions?.find((definition) => definition.id === requestedHarness) ??
      (await resolveHarness(
        requestedHarness,
        config.acpOverridden ? { command: config.acp.command, args: config.acp.args } : undefined,
      ));
    if (harness === undefined) {
      throw new Error(`Harness '${requestedHarness}' is not installed on this Runner.`);
    }
    const supportMap = options.reviewSupport;
    const support: HarnessReviewSupport | undefined = supportMap?.[harness.id];

    // Recheck capability, catalog and selection locally before executing any
    // check: the queue-time advertisement is not a promise about this moment,
    // and a changed capability/catalog refuses instead of silently downgrading.
    let checksConfig: ReviewChecksConfig | undefined;
    let verifiedCatalogRevision: string | null = null;
    if (review.context.mode === "verify") {
      const catalogRevision = review.context.catalogRevision;
      if (catalogRevision === null) {
        throw new Error(
          "Verification refused before execution: the dispatch has no confirmed catalog revision.",
        );
      }
      try {
        assertCheckVerification(
          support,
          harness.id,
          "isolated_checks",
          review.context.checkIds,
          catalogRevision,
        );
      } catch (error) {
        const detail =
          error instanceof ReviewCapabilityError
            ? error.detail
            : error instanceof Error
              ? error.message
              : String(error);
        throw new Error(`Verification refused before execution: ${detail}`, { cause: error });
      }
      try {
        checksConfig = options.reviewChecks ?? loadReviewChecksConfig();
      } catch (error) {
        throw new Error(
          `Verification refused before execution: the local checks.json is invalid: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      if (checksConfig === undefined || checksConfig.checks.length === 0) {
        throw new Error(
          "Verification refused before execution: no approved checks are configured locally (checks.json).",
        );
      }
      const declarations = new Map(checksConfig.checks.map((check) => [check.id, check.label]));
      const unknown = review.context.checkIds.filter((id) => !declarations.has(id));
      if (unknown.length > 0) {
        throw new Error(
          `Verification refused before execution: ${unknownReviewChecksDetail(unknown)}`,
        );
      }
      if (reviewChecksCatalogRevision(checksConfig) !== catalogRevision) {
        throw new Error(
          "Verification refused before execution: the locally approved check declarations or limits changed since confirmation.",
        );
      }
      verifiedCatalogRevision = catalogRevision;
    }

    watchdog = setInterval(() => {
      if (renewing || revoked || stopRenewal) return;
      renewing = true;
      void supervisorClient
        .renewWorkSession(issueId, sessionId)
        .catch((error: unknown) => {
          if (error instanceof RunnerRequestError && error.status === 401) {
            revoked = true;
            write("Review supervisor credential revoked; terminating local review.");
            requestCancel("revoked");
          } else if (
            error instanceof RunnerRequestError &&
            (error.status === 403 || error.status === 409)
          ) {
            write("Review session claim is no longer active; stopping local review.");
            requestCancel("review_ended");
          } else {
            write(`Review lease renewal failed: ${String(error)}`);
          }
        })
        .finally(() => {
          renewing = false;
        });
    }, config.leaseRenewMs);

    if (cancelledAlready) throw new Error("review cancelled before inspection start");
    await progress(
      review.context.mode === "verify"
        ? `Verifying pinned comparison ${review.context.baseSha.slice(0, 12)}..${review.context.headSha.slice(0, 12)} in verify mode (${review.context.checkIds.length} approved check(s)).`
        : `Reviewing pinned comparison ${review.context.baseSha.slice(0, 12)}..${review.context.headSha.slice(0, 12)} in inspect mode (tests not run).`,
    );
    if (cancelledAlready) throw new Error("review cancelled before inspection start");

    let checkResult: ReviewCheckRunResult | undefined;
    if (
      review.context.mode === "verify" &&
      checksConfig !== undefined &&
      verifiedCatalogRevision !== null
    ) {
      const labels = new Map(checksConfig.checks.map((check) => [check.id, check.label]));
      try {
        checkResult = await (options.checkExecutor ?? runReviewChecks)({
          repoPath: options.repoPath,
          head: review.context.headSha,
          checkIds: review.context.checkIds,
          config: checksConfig,
          expectedCatalogRevision: verifiedCatalogRevision,
          ...(options.checkBackend === undefined ? {} : { backend: options.checkBackend }),
          ...(options.prlimitPath === undefined ? {} : { prlimitPath: options.prlimitPath }),
          signal: dispatchAbort.signal,
          onProgress: (event) => {
            const label = labels.get(event.id) ?? event.id;
            if (event.kind === "started") {
              void progress(`Running approved check ${label} in isolation.`);
            } else {
              void progress(`Approved check ${label} finished: ${event.status ?? "unknown"}.`);
            }
          },
        });
      } catch (error) {
        if (error instanceof ReviewCheckRefusalError) {
          throw new Error(`Check execution refused (${error.reason}): ${error.message}`, {
            cause: error,
          });
        }
        throw error;
      }
      if (cancelledAlready || checkResult.cancelled) {
        throw new Error("review cancelled during verification checks");
      }
      if (checkResult.cleanup !== "removed") {
        write("Verification check cleanup did not remove every temporary directory.");
      }
      if (review.context.mode === "verify" && checkResult.head !== review.context.headSha) {
        throw new Error("Verification checks ran against a different head commit.");
      }
      if (checkResult.catalogRevision !== verifiedCatalogRevision) {
        throw new Error("Verification checks ran against a different approved catalog revision.");
      }
      await progress("Reporting trusted check observations.");
      const reportRequest = {
        checks: checkResult.checks.map((outcome) => ({ ...outcome })),
        run: {
          backend: checkResult.backend,
          network: checkResult.network,
          limits: checkResult.limits,
          exported: checkResult.exported,
          catalogRevision: checkResult.catalogRevision,
        },
      };
      try {
        await statusClient.reportReviewChecks(dispatch.runnerId, dispatch.id, reportRequest);
      } catch (error) {
        if (error instanceof RunnerRequestError && error.status === 401) {
          revoked = true;
          write("Runner host credential revoked while reporting check observations.");
          requestCancel("revoked");
        } else if (error instanceof RunnerRequestError && error.status === 409) {
          write("Review session is no longer live; check observations were refused.");
          requestCancel("review_ended");
        }
        throw error;
      }
      write(
        `Reported trusted check observations (${checkResult.checks.length}) from isolated sandbox backend=${checkResult.backend}.`,
      );
    }
    if (cancelledAlready) throw new Error("review cancelled before inspection start");

    inspection = await startConfinedInspection({
      repoPath: options.repoPath,
      base: review.context.baseSha,
      head: review.context.headSha,
      harness,
      support,
      signal: dispatchAbort.signal,
      write,
      onUpdate: (method, params) => {
        spoolEvent(method, params);
        const text = agentTextFromUpdate(method, params);
        if (text !== "") turnText += text;
      },
    });
    if (cancelledAlready) throw new Error("review cancelled during inspection start");
    write(
      `Confined review inspection ${harness.id} started for ${inspection.target.base.commit.slice(0, 12)}..${inspection.target.head.commit.slice(0, 12)}.`,
    );

    const adapter = (options.adapterFor ?? adapterForHarness)(harness);
    const requestedModel = command.model ?? dispatch.model ?? undefined;
    const requestedEffort = command.effort ?? dispatch.effort ?? undefined;
    const application = await adapter.applyDispatchOptions(inspection.acp, {
      ...(requestedModel === undefined ? {} : { model: requestedModel }),
      ...(requestedEffort === undefined ? {} : { effort: requestedEffort }),
    });
    if (requestedEffort !== undefined && !application.effortApplied) {
      write(
        `Harness '${harness.id}' does not support effort '${requestedEffort}' for this review.`,
      );
    }

    const checkOutcomes: readonly ReviewCheckOutcome[] = checkResult?.checks ?? [];
    const prompt = buildReviewPrompt(
      review.context,
      inspection.target,
      checkResult === undefined
        ? undefined
        : {
            backend: checkResult.backend,
            network: checkResult.network,
            outcomes: checkOutcomes,
          },
    );
    turnText = "";
    let outcome = await racePrompt(
      inspection.acp,
      prompt,
      cancelled,
      options.signal,
      requestCancel,
    );
    let submission = outcome.kind === "prompt" ? parseReviewReportText(turnText) : undefined;
    if (outcome.kind === "prompt" && submission === undefined && !cancelledAlready) {
      write("Reviewer reply did not contain a valid report; asking once for JSON only.");
      await progress("The reviewer reply was malformed; requesting the structured report again.");
      turnText = "";
      outcome = await racePrompt(
        inspection.acp,
        "Return ONLY the review report JSON object inside one ```json fenced block, matching the required shape. No other prose.",
        cancelled,
        options.signal,
        requestCancel,
      );
      submission = outcome.kind === "prompt" ? parseReviewReportText(turnText) : undefined;
    }
    if (outcome.kind === "prompt" && submission === undefined) {
      write(`Reviewer reply was not a valid report: ${turnText.slice(-500).replace(/\s+/g, " ")}`);
    }
    if (outcome.kind === "cancel") write(`Review cancelled (${outcome.reason}).`);
    if (outcome.kind === "error" || outcome.kind === "exit") {
      write(
        `Review ACP ended before a report (${outcome.kind === "error" ? String(outcome.error) : `exit ${outcome.code ?? "null"}`}).`,
      );
    }
    await disposeInspection();

    if (!cancelledAlready && submission !== undefined) {
      await progress("Publishing review report.");
      const published = await publishReviewReport({
        submit: () => reviewerClient.submitReviewReport(issueId, { ...submission, sessionId }),
        status: () => statusClient.getReviewStatus(dispatch.runnerId, dispatch.id),
        signal: dispatchAbort.signal,
        write,
      });
      if (published.kind === "reported") {
        write(
          `Published review report ${published.report?.id ?? "(reconciled)"}: ${submission.recommendation}.`,
        );
        controller.outcome = "completed";
        await flushSpool();
        return controller;
      }
      if (published.kind === "ended") {
        write(`Review attempt ended as ${published.status.state} before report publication.`);
        controller.outcome = published.status.state === "cancelled" ? "cancelled" : "failed";
        await flushSpool();
        return controller;
      }
      if (published.kind === "aborted") {
        write("Review report publication aborted because the attempt was cancelled.");
      } else {
        write(
          `Review report was rejected: ${published.error instanceof Error ? published.error.message : String(published.error)}`,
        );
      }
    }

    if (cancelledAlready) {
      controller.outcome = revoked ? "revoked" : "cancelled";
      await flushSpool();
      if (!revoked) await releaseSession();
      return controller;
    }
    controller.outcome = "failed";
    await flushSpool();
    await releaseSession();
    return controller;
  } catch (error) {
    write(`Review supervision failed: ${String(error)}`);
    controller.outcome = revoked ? "revoked" : cancelledAlready ? "cancelled" : "failed";
    await disposeInspection();
    await flushSpool();
    if (!revoked) await releaseSession();
    return controller;
  } finally {
    if (watchdog !== undefined) clearInterval(watchdog);
    if (flushTimer !== undefined) clearInterval(flushTimer);
    options.signal.removeEventListener("abort", abortListener);
    await disposeInspection();
    await flushSpool();
    if (spool !== undefined) {
      await spool.closeAndCleanup().catch((cleanupError: unknown) => {
        write(`Could not clean up stream spool: ${String(cleanupError)}`);
      });
    }
    pool.markDraining(slot);
    pool.release(slot);
    resolveFinished?.();
  }
}
