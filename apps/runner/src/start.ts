import type { HarnessCatalog, ReadyWorkFilter } from "@orrery/contract";
import { adapterForHarness, type AdapterResolver } from "./adapter.ts";
import { validateCheckout } from "./checkout.ts";
import { OrreryClient, RunnerRequestError } from "./client.ts";
import {
  CatalogPublisher,
  catalogWithProbedModel,
  harnessConfigKey,
  probeHarness,
  probeModel,
  readCachedCatalog,
  runStartupCatalogProbe,
  verifiedDefaultModel,
} from "./catalog.ts";
import { readCredential } from "./credential.ts";
import { defaultStartDisplayName, validateDisplayName } from "./display-name.ts";
import { loadSupervisionConfig, type SupervisionConfig } from "./config.ts";
import { delay } from "./delay.ts";
import {
  detectHarnesses,
  harnessesJsonPath,
  HarnessLocks,
  loadUserHarnesses,
  resolveDefaultHarness,
  validateExplicitHarness,
  type HarnessDefinition,
} from "./harnesses.ts";
import { acquireCheckoutLock } from "./lock.ts";
import { resolveCredentialedOrigin } from "./origin.ts";
import { findBinding, readReposFile, saveBinding } from "./repos.ts";
import { loadReviewChecksConfig, reclaimAbandonedReviewChecks } from "./review-checks.ts";
import { ReviewAcceptanceError, verifyReviewDispatchBeforeClaim } from "./review-acceptance.ts";
import { resolveFixCommitPreflight } from "./fix-commit-preflight.ts";
import { detectPinnedCommitSupport, withPinnedCommitSupport } from "./pinned-commit-support.ts";
import { resolveReviewPreflight } from "./review-preflight.ts";
import {
  detectReviewSupport,
  withReviewSupport,
  type ReviewSupportDetection,
} from "./review-support.ts";
import { mapRegistrationError, resolveTargets, type ChooseFn } from "./resolution.ts";
import { SlotPool, type SlotController } from "./slots.ts";
import { sweepOrphanedSpools } from "./spool.ts";
import { superviseDispatch } from "./supervise.ts";

export interface StartOptions {
  server?: string | undefined;
  /** Human-readable `--workspace` (ID, name or slug) or UUID. Omit when a saved binding applies. */
  workspaceId?: string | undefined;
  /** Human-readable `--project` (ID, key or name) or UUID. Omit when a saved binding applies. */
  projectId?: string | undefined;
  /** Agent UUID (server-validated) or human-readable name resolved via targets. */
  agentId?: string | undefined;
  /** Re-resolve targets (picker/flags) and persist the binding after registration succeeds. */
  reconfigure?: boolean | undefined;
  /** Test seam: inject the interactive picker's choice function. */
  choose?: ChooseFn | undefined;
  /** Test seam: override TTY detection for the interactive picker. */
  isTTY?: boolean | undefined;
  displayName?: string | undefined;
  capabilities?: string[] | undefined;
  maxConcurrency?: number | undefined;
  heartbeatMs?: number | undefined;
  commandWaitMs?: number | undefined;
  repoPath?: string | undefined;
  signal?: AbortSignal | undefined;
  write?: ((line: string) => void) | undefined;
  supervision?: SupervisionConfig | undefined;
  /** Test/observability seam: called as soon as a dispatch controller exists. */
  onController?: ((controller: SlotController) => void) | undefined;
  /** Opt-in autonomous pickup from the bound project's ready queue. */
  autoClaim?: boolean | undefined;
  autoClaimFilter?: ReadyWorkFilter | undefined;
  /** Project labels every auto-claimed issue must carry; omitted means no label gate. */
  autoClaimLabels?: string[] | undefined;
  autoClaimPollMs?: number | undefined;
  /** Overrides the adapter's `probeTimeoutMs` for discovery sessions. */
  catalogProbeTimeoutMs?: number | undefined;
  /** Test seam: inject a pure HarnessAdapter resolver (defaults to the registry). */
  adapterFor?: AdapterResolver | undefined;
  /** Test seams: inject the harness list and observe each published catalog. */
  harnessDefinitions?: HarnessDefinition[] | undefined;
  onCatalog?: ((catalog: HarnessCatalog) => void) | undefined;
}

/**
 * Register a project-bound Runner, then supervise accepted dispatches in a
 * bounded slot pool while heartbeating. A 401 on any call is a hard revocation:
 * terminate every local process group and stop local operation immediately.
 */
export async function start(options: StartOptions): Promise<void> {
  const adapterFor = options.adapterFor ?? adapterForHarness;
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stored = await readCredential();
  // Origin pinning first: fail before any HTTP request on --server/ORRERY_URL
  // disagreement. Never fall back to http://localhost:8080 here.
  const server = resolveCredentialedOrigin({
    storedServer: stored.server,
    ...(options.server === undefined ? {} : { serverFlag: options.server }),
    ...(process.env.ORRERY_URL === undefined ? {} : { envUrl: process.env.ORRERY_URL }),
  });
  // Shared git/HEAD validator before any network call (reusable by `init`).
  const repoPath = options.repoPath ?? process.cwd();
  const checkout = validateCheckout(repoPath);
  const fingerprint = checkout.runnerFingerprint;
  const checkoutBindingFingerprint = checkout.bindingFingerprint;
  const displayName =
    options.displayName === undefined
      ? defaultStartDisplayName(stored.displayName, checkout)
      : validateDisplayName(options.displayName);
  const releaseLock = await acquireCheckoutLock({
    fingerprint,
    server,
    repoRoot: checkout.repoRoot,
  });
  const orphanSweep = sweepOrphanedSpools().catch(() => {});
  try {
    return await runWithLock();
  } finally {
    await orphanSweep;
    await releaseLock();
  }

  async function runWithLock(): Promise<void> {
    const pool = new SlotPool(options.maxConcurrency ?? 1);
    const controller = new AbortController();
    let revoked = false;
    const revoke = (message: string): void => {
      if (revoked) return;
      revoked = true;
      write(message);
      controller.abort();
      pool.cancelAll("revoked");
    };
    const onExternalAbort = () => {
      controller.abort();
      pool.cancelAll("shutdown");
    };
    if (options.signal?.aborted === true) controller.abort();
    else options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const client = new OrreryClient({
      server,
      credential: stored.credential,
      signal: controller.signal,
    });
    const supervision = options.supervision ?? loadSupervisionConfig();
    // One lock instance for this process: probes and dispatches coordinate per
    // Harness so a probe's temporary default-model switch never leaks (issue #241).
    const locks = new HarnessLocks();
    // Eager startup validation (#266): a malformed harnesses.json, an unknown
    // or missing explicit --harness, and a missing omitted-harness default all
    // fail fast before registration. The injected harnessDefinitions seam
    // bypasses PATH probing in tests (but never harnesses.json validation).
    loadUserHarnesses();
    const explicitHarness = supervision.defaults.harness;
    const detectionOptions = supervision.acpOverridden ? { acpOverride: supervision.acp } : {};
    const resolvedDefault =
      options.harnessDefinitions === undefined
        ? resolveDefaultHarness(detectionOptions)
        : undefined;
    if (options.harnessDefinitions === undefined) {
      if (explicitHarness !== undefined) {
        validateExplicitHarness(explicitHarness, detectionOptions);
      } else if (!supervision.acpOverridden && resolvedDefault === undefined) {
        if (options.autoClaim === true) {
          throw new Error(
            "Default Harness 'opencode' is not installed on PATH. Install it or pass --harness explicitly.",
          );
        }
        const installed = detectHarnesses(detectionOptions);
        if (installed.length === 0) {
          throw new Error(
            `No Harnesses are installed on PATH. Install one (for example OpenCode) or configure ${harnessesJsonPath()}.`,
          );
        }
        write(
          `Warning: default Harness 'opencode' is not installed; continuing with ${installed.length} other Harness(es). Dispatches without a harness will report harness_unavailable.`,
        );
      }
    } else if (explicitHarness !== undefined) {
      const known = options.harnessDefinitions.some((item) => item.id === explicitHarness);
      if (!known) {
        const available = options.harnessDefinitions.map((item) => item.id);
        throw new Error(
          available.length === 0
            ? `Unknown --harness '${explicitHarness}': no Harnesses are available.`
            : `Unknown --harness '${explicitHarness}'. Installed: ${available.join(", ")}.`,
        );
      }
    }
    const configKey = harnessConfigKey(
      supervision.acpOverridden
        ? { acpOverride: supervision.acp, defaultHarness: resolvedDefault }
        : { defaultHarness: resolvedDefault },
    );
    // Only a cache hit seeds registration: omitting the field lets the server
    // keep a previously stored catalog when this Runner re-registers before probing.
    const cached = readCachedCatalog(fingerprint, undefined, configKey);
    // Zero-flag start (#267): explicit flags > saved binding > interactive
    // picker (TTY) > non-TTY fail-fast. The saved binding is only read here,
    // after the lock, so lock contention still fails with zero HTTP.
    const bindings = await readReposFile();
    const binding = findBinding(bindings, server, checkoutBindingFingerprint);
    const resolved = await resolveTargets({
      client,
      flags: {
        ...(options.workspaceId === undefined ? {} : { workspace: options.workspaceId }),
        ...(options.projectId === undefined ? {} : { project: options.projectId }),
        ...(options.agentId === undefined ? {} : { agent: options.agentId }),
      },
      binding,
      bindingFingerprint: checkoutBindingFingerprint,
      storedHostId: stored.hostId,
      write,
      choose: options.choose,
      signal: controller.signal,
      isTTY: options.isTTY ?? (process.stdin.isTTY && process.stdout.isTTY),
      alwaysSave: options.reconfigure === true,
    });
    let runner: Awaited<ReturnType<OrreryClient["registerRunner"]>>;
    try {
      runner = await client.registerRunner({
        workspaceId: resolved.workspaceId,
        projectId: resolved.projectId,
        ...(resolved.agentId === undefined ? {} : { agentId: resolved.agentId }),
        displayName,
        repoFingerprint: fingerprint,
        capabilities: options.capabilities ?? [],
        maxConcurrency: options.maxConcurrency ?? 1,
        ephemeral: false,
        ...(cached === null ? {} : { harnessCatalog: cached }),
      });
    } catch (error) {
      // A stale binding never auto-deletes `repos.json`: report the exact
      // cause with its remediation and leave the file unchanged.
      const usedSavedBinding = binding !== undefined && options.reconfigure !== true;
      throw mapRegistrationError(error, {
        workspaceId: resolved.workspaceId,
        projectId: resolved.projectId,
        hasBinding: binding !== undefined,
        workspaceFromBinding: usedSavedBinding && options.workspaceId === undefined,
        projectFromBinding: usedSavedBinding && options.projectId === undefined,
        agentFromBinding: usedSavedBinding && options.agentId === undefined,
      });
    }
    // Persist the (possibly new) binding only after `registerRunner` succeeds,
    // so a failed `--reconfigure` or first-time save never destroys a working
    // binding.
    if (resolved.bindingToSave !== null) {
      const savedPath = await saveBinding(resolved.bindingToSave);
      write(`Saved checkout binding in ${savedPath}.`);
    }
    write(`Runner ${runner.id} registered (${runner.presence}).`);

    // A crashed check executor leaves an environment behind; reclaim it before
    // this Runner can be asked to run another (#416).
    try {
      const reclaimed = await reclaimAbandonedReviewChecks();
      if (reclaimed > 0) {
        write(`Reclaimed ${reclaimed} abandoned review check environment(s).`);
      }
    } catch (error) {
      write(`Could not reclaim abandoned review check environments: ${String(error)}`);
    }

    const publisher = new CatalogPublisher({
      client,
      runnerId: runner.id,
      repoFingerprint: fingerprint,
      initial: runner.harnessCatalog,
      configKey,
      onUnauthorized: () =>
        revoke("Catalog update rejected (401). Stopping local operation immediately."),
    });

    const localDefinitions = (): HarnessDefinition[] =>
      options.harnessDefinitions ??
      detectHarnesses(supervision.acpOverridden ? { acpOverride: supervision.acp } : {});

    /**
     * Typed review support (#406, #416). The denial proofs run here, once per
     * process, before the capability is advertised: a Runner must never claim
     * bounded inspection or isolated checks it has not demonstrated on this
     * host. A malformed `checks.json` fails startup instead of advertising an
     * incomplete allowlist.
     */
    const reviewSupport: ReviewSupportDetection = await detectReviewSupport({
      repoPath,
      harnesses: localDefinitions(),
      checks: loadReviewChecksConfig(),
      signal: controller.signal,
    });
    const pinnedCommitSupport = await detectPinnedCommitSupport(repoPath);

    /** Publish the catalog with the typed capabilities attached, in one place. */
    const publishCatalog = async (catalog: HarnessCatalog): Promise<void> => {
      await publisher.publish(
        withPinnedCommitSupport(withReviewSupport(catalog, reviewSupport), pinnedCommitSupport),
      );
    };

    // Advertise the capability immediately, even when no Harness probe has
    // completed yet (or every probe fails): a fresh runner must not look
    // incapable merely because discovery is still in flight.
    try {
      await publishCatalog(publisher.current);
    } catch (error) {
      if (!controller.signal.aborted) write(`Could not publish review support: ${String(error)}`);
    }

    /** One bounded discovery pass, shared by startup and manual `probe_catalog`. */
    const probeCatalogOnce = async (): Promise<void> => {
      try {
        await runStartupCatalogProbe({
          definitions: localDefinitions(),
          probe: (definition) =>
            probeHarness(
              definition,
              {
                cwd: options.repoPath ?? process.cwd(),
                ...(options.catalogProbeTimeoutMs === undefined
                  ? {}
                  : { timeoutMs: options.catalogProbeTimeoutMs }),
                signal: controller.signal,
              },
              adapterFor(definition),
            ),
          publish: async (catalog) => {
            await publishCatalog(catalog);
            options.onCatalog?.(publisher.current);
          },
          previous: publisher.current,
          isAborted: () => controller.signal.aborted,
          write,
          locks,
        });
      } catch (error) {
        if (!controller.signal.aborted) write(`Catalog publish failed: ${String(error)}`);
      }
    };

    // Startup/recovery reconciliation marks uncertain attempts and lets an
    // agent reconnecting after sleep stream into Live Session Studio seamlessly.
    const reconnected = await client.reconnect(runner.id, { activeAttempts: [] }).catch((error) => {
      if (error instanceof RunnerRequestError && error.status === 401) {
        revoke("Reconnect rejected (401). Stopping local operation immediately.");
        return undefined;
      }
      write(`Reconnect report failed; continuing: ${String(error)}`);
      return undefined;
    });
    if (reconnected !== undefined && reconnected.resolutions.length > 0) {
      write(`Reconnect reconciled ${reconnected.resolutions.length} dispatch attempt(s).`);
    }
    if (controller.signal.aborted) {
      options.signal?.removeEventListener("abort", onExternalAbort);
      return;
    }

    const pending = new Set<Promise<unknown>>();
    // A transient network/server failure means the server may have marked our
    // attempts uncertain. Reconcile with the live slot cursors once it recovers.
    let needsReconnect = false;
    const reportActiveReconnect = async (reason: string): Promise<void> => {
      if (!needsReconnect || controller.signal.aborted) return;
      needsReconnect = false;
      try {
        const result = await client.reconnect(runner.id, { activeAttempts: pool.activeAttempts() });
        if (result.resolutions.length > 0) {
          write(
            `Reconnect (${reason}) reconciled ${result.resolutions.length} dispatch attempt(s).`,
          );
        }
      } catch (error) {
        needsReconnect = true;
        if (error instanceof RunnerRequestError && error.status === 401) {
          revoke("Reconnect rejected (401). Stopping local operation immediately.");
          return;
        }
        write(`Reconnect (${reason}) failed; will retry: ${String(error)}`);
      }
    };

    let lastPresence = runner.presence;
    const heartbeatLoop = async (): Promise<void> => {
      while (!controller.signal.aborted) {
        try {
          await delay(options.heartbeatMs ?? 5000, controller.signal, "Runner stopped.");
          const state = await client.heartbeat(runner.id, { activeSlotCount: pool.used });
          await reportActiveReconnect("heartbeat recovered");
          if (state.presence !== lastPresence) {
            lastPresence = state.presence;
            write(`Runner presence: ${state.presence}.`);
          }
        } catch (error) {
          if (error instanceof RunnerRequestError && error.status === 401) {
            revoke(
              error.code === "runner_revoked"
                ? "Runner credential rejected (401). Stopping local operation immediately."
                : "Host credential rejected (401). Stopping local operation immediately.",
            );
            return;
          }
          if (error instanceof Error && error.message === "Runner stopped.") return;
          needsReconnect = true;
          write(
            `Heartbeat failed; retrying: ${error instanceof Error ? error.message : String(error)}`,
          );
          await delay(1000, controller.signal, "Runner stopped.").catch(() => {});
        }
      }
    };

    const commandLoop = async (): Promise<void> => {
      let afterSeq = 0;
      // Commands applied above the pinned cursor are replayed by the outbox but
      // must not be applied twice while a dispatch waits for a free slot.
      const replayed = new Set<number>();
      // A replayed probe command must never run a second ACP session while the
      // first one is still switching the Harness's CLI default (#242).
      const activeProbes = new Set<string>();
      // A preflight resolution is cheap but must report before it is acked.
      const activeReviewPreflights = new Set<string>();
      const activeFixCommitPreflights = new Set<string>();
      while (!controller.signal.aborted) {
        let batch: Awaited<ReturnType<OrreryClient["pollCommands"]>>;
        try {
          batch = await client.pollCommands(runner.id, {
            afterSeq,
            ...(options.commandWaitMs === undefined ? {} : { waitMs: options.commandWaitMs }),
          });
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof RunnerRequestError && error.status === 401) {
            revoke(
              "Control plane rejected the Runner (401). Stopping local operation immediately.",
            );
            return;
          }
          needsReconnect = true;
          write(`Command poll failed; retrying: ${String(error)}`);
          await delay(1000, controller.signal, "Runner stopped.").catch(() => {});
          continue;
        }
        await reportActiveReconnect("command poll recovered");

        let blockedSeq: number | undefined;
        for (const command of batch.commands) {
          if (controller.signal.aborted) return;
          if (command.seq <= afterSeq || replayed.has(command.seq)) continue;
          if (Date.parse(command.expiresAt) <= Date.now()) {
            replayed.add(command.seq);
            continue;
          }
          if (command.kind === "resolve_fix_commit") {
            const preflightId = command.payload.preflightId;
            // Pin the cursor before this command even on first poll so another
            // command in the same batch cannot ack past an unreported preflight.
            blockedSeq = Math.min(blockedSeq ?? command.seq, command.seq);
            if (activeFixCommitPreflights.has(preflightId)) {
              continue;
            }
            activeFixCommitPreflights.add(preflightId);
            const commandExpiresAt = Date.parse(command.expiresAt);
            const task = (async () => {
              const result = await resolveFixCommitPreflight(
                options.repoPath ?? process.cwd(),
                command.payload,
              );
              for (;;) {
                if (controller.signal.aborted) return;
                if (Date.now() >= commandExpiresAt) return;
                try {
                  await client.reportFixCommitPreflightResult(runner.id, preflightId, result);
                  write(
                    `Fix commit preflight ${preflightId}: ${result.state}${result.state === "failed" ? ` (${result.reason})` : ""}.`,
                  );
                  replayed.add(command.seq);
                  return;
                } catch (error) {
                  if (controller.signal.aborted) return;
                  if (error instanceof RunnerRequestError && error.status === 401) {
                    revoke(
                      "Fix commit preflight result rejected (401). Stopping local operation immediately.",
                    );
                    return;
                  }
                  write(`Fix commit preflight result report failed; retrying: ${String(error)}`);
                  await delay(1000, controller.signal, "Runner stopped.").catch(() => {});
                }
              }
            })();
            pending.add(task);
            void task.finally(() => {
              activeFixCommitPreflights.delete(preflightId);
              pending.delete(task);
            });
            continue;
          }
          if (command.kind === "resolve_review_target") {
            // Never needs a work slot and never acks before reporting: a
            // crash during resolution leaves the command in the outbox so a
            // restarted Runner can settle the preflight from durable state.
            const preflightId = command.payload.preflightId;
            if (activeReviewPreflights.has(preflightId)) {
              blockedSeq = Math.min(blockedSeq ?? command.seq, command.seq);
              continue;
            }
            activeReviewPreflights.add(preflightId);
            const commandExpiresAt = Date.parse(command.expiresAt);
            const task = (async () => {
              const result = await resolveReviewPreflight(
                options.repoPath ?? process.cwd(),
                command.payload,
              );
              for (;;) {
                if (controller.signal.aborted) return;
                if (Date.now() >= commandExpiresAt) return;
                try {
                  await client.reportReviewPreflightResult(runner.id, preflightId, result);
                  write(
                    `Review preflight ${preflightId}: ${result.state}${result.state === "failed" ? ` (${result.reason})` : ""}.`,
                  );
                  replayed.add(command.seq);
                  return;
                } catch (error) {
                  if (controller.signal.aborted) return;
                  if (error instanceof RunnerRequestError && error.status === 401) {
                    revoke(
                      "Review preflight result rejected (401). Stopping local operation immediately.",
                    );
                    return;
                  }
                  // Keep the command unacknowledged until a report is accepted:
                  // a permanent 4xx (for example a temporarily closed gate) or a
                  // transient failure must not consume the durable outbox entry.
                  write(`Review preflight result report failed; retrying: ${String(error)}`);
                  await delay(1000, controller.signal, "Runner stopped.").catch(() => {});
                }
              }
            })();
            pending.add(task);
            void task.finally(() => {
              activeReviewPreflights.delete(preflightId);
              pending.delete(task);
            });
            continue;
          }
          if (command.kind === "probe_model" || command.kind === "probe_catalog") {
            // Probes never acquire a work slot: a full pool or a queued dispatch
            // must not head-of-line block catalog discovery (#242).
            const key =
              command.kind === "probe_model"
                ? `model\u0000${command.payload.harness}\u0000${command.payload.model}`
                : "catalog";
            if (activeProbes.has(key)) {
              replayed.add(command.seq);
              continue;
            }
            activeProbes.add(key);
            replayed.add(command.seq);
            const task = (async () => {
              try {
                if (command.kind === "probe_catalog") {
                  await probeCatalogOnce();
                  return;
                }
                const { harness, model } = command.payload;
                const definition = localDefinitions().find((item) => item.id === harness);
                if (definition === undefined) {
                  write(`Probe rejected: Harness ${harness} is not in the local registry.`);
                  return;
                }
                const result = await probeModel(
                  definition,
                  model,
                  {
                    cwd: options.repoPath ?? process.cwd(),
                    ...(options.catalogProbeTimeoutMs === undefined
                      ? {}
                      : { timeoutMs: options.catalogProbeTimeoutMs }),
                    signal: controller.signal,
                    locks,
                    fallbackModel: verifiedDefaultModel(publisher.current, harness) ?? undefined,
                  },
                  adapterFor(definition),
                );
                write(
                  `Probe ${harness}/${model}: ${result.status}; restored=${String(result.restored)}${result.recovery ? " via recovery" : ""}.`,
                );
                if (result.model !== undefined && result.restored) {
                  await publisher.publish(
                    catalogWithProbedModel(publisher.current, definition, result.model),
                  );
                  options.onCatalog?.(publisher.current);
                }
              } catch (error) {
                if (!controller.signal.aborted) write(`Catalog probe failed: ${String(error)}`);
              } finally {
                activeProbes.delete(key);
              }
            })();
            pending.add(task);
            void task.finally(() => pending.delete(task));
            continue;
          }
          if (command.kind === "dispatch") {
            const slot = pool.acquire();
            if (slot === undefined) {
              // Pin the cursor before this dispatch, but keep scanning the batch
              // so a later `cancel` or `input_resolved` is not head-of-line blocked.
              blockedSeq = Math.min(blockedSeq ?? command.seq, command.seq);
              continue;
            }
            try {
              if (command.payload.purpose === "review") {
                await verifyReviewDispatchBeforeClaim({
                  repoPath: options.repoPath ?? process.cwd(),
                  command: command.payload,
                  config: supervision,
                  definitions: localDefinitions(),
                  reviewSupport: reviewSupport.harnesses,
                  catalog: publisher.current,
                  ...(reviewSupport.backend === undefined
                    ? {}
                    : { backend: reviewSupport.backend }),
                });
              }
              const acceptance = await client.acceptDispatch(runner.id, command.dispatchId);
              const running = superviseDispatch({
                server,
                repoPath,
                credential: stored.credential,
                config: supervision,
                acceptance,
                command: command.payload,
                slot,
                pool,
                signal: controller.signal,
                write,
                locks,
                adapterFor,
                // Read live from the publisher: a probe that finishes after
                // registration updates the cached default model used here.
                defaultModelFor: (harnessId) => verifiedDefaultModel(publisher.current, harnessId),
                reviewSupport: reviewSupport.harnesses,
                harnessDefinitions: localDefinitions(),
                ...(reviewSupport.backend === undefined
                  ? {}
                  : { checkBackend: reviewSupport.backend }),
                onController: options.onController,
              });
              pending.add(running);
              void running.finally(() => pending.delete(running));
              replayed.add(command.seq);
            } catch (error) {
              pool.release(slot);
              if (error instanceof ReviewAcceptanceError) {
                write(
                  `Refused review dispatch ${command.dispatchId} before claim (${error.reason}): ${error.message}`,
                );
                try {
                  await client.refuseDispatch(runner.id, command.dispatchId, {
                    dispatchAttemptId: command.dispatchAttemptId,
                    reason: error.reason,
                  });
                  replayed.add(command.seq);
                } catch (refusalError) {
                  if (refusalError instanceof RunnerRequestError && refusalError.status === 401) {
                    revoke(
                      "Dispatch refusal rejected (401). Stopping local operation immediately.",
                    );
                    return;
                  }
                  if (
                    refusalError instanceof RunnerRequestError &&
                    refusalError.status >= 400 &&
                    refusalError.status < 500
                  ) {
                    // The Dispatch is no longer pending (or was already
                    // settled); never retry the review work itself.
                    write(
                      `Refused review dispatch ${command.dispatchId} was already settled: ${String(refusalError)}`,
                    );
                    replayed.add(command.seq);
                  } else {
                    // Keep the outbox command unacknowledged until the durable
                    // failure settlement commits; never accept the review.
                    write(
                      `Could not settle refused review dispatch ${command.dispatchId}; retrying: ${String(refusalError)}`,
                    );
                    blockedSeq = Math.min(blockedSeq ?? command.seq, command.seq);
                  }
                }
                continue;
              }
              if (error instanceof RunnerRequestError && error.status === 401) {
                revoke("Dispatch acceptance rejected (401). Stopping local operation immediately.");
                return;
              }
              if (
                error instanceof RunnerRequestError &&
                error.status >= 400 &&
                error.status < 500
              ) {
                // A permanent refusal will not improve on retry.
                write(`Rejected dispatch ${command.dispatchId}: ${String(error)}`);
                replayed.add(command.seq);
              } else {
                // Transient 5xx / network failures must be retried.
                write(
                  `Could not accept dispatch ${command.dispatchId}; retrying: ${String(error)}`,
                );
                blockedSeq = Math.min(blockedSeq ?? command.seq, command.seq);
              }
            }
            continue;
          }
          if (command.kind === "cancel") {
            pool.controllerFor(command.dispatchAttemptId)?.requestCancel(command.payload.reason);
            replayed.add(command.seq);
            continue;
          }
          // Wake a parked slot even when every slot is taken by a queued
          // `dispatch`: this branch never acquires a slot and is never pinned by
          // `blockedSeq`, so an answer cannot be head-of-line blocked.
          const parked = pool.controllerFor(command.dispatchAttemptId);
          if (parked === undefined) {
            write(
              `Input resolved for ${command.dispatchId} (${command.payload.resolution}); no live slot to wake.`,
            );
          } else {
            write(
              `Input resolved for ${command.dispatchId} (${command.payload.resolution}); waking parked slot.`,
            );
            parked.requestResumeInput(command.payload);
          }
          replayed.add(command.seq);
        }

        // Advance only across a contiguous run of applied commands, stopping at
        // the first dispatch that is still waiting for a slot. Walk the returned
        // batch (ordered ascending by seq) rather than `afterSeq + 1..maxSeq`,
        // because prior acked or expired commands leave legitimate gaps after a
        // restart and would otherwise pin `afterSeq` at 0 forever.
        let ackTarget = afterSeq;
        for (const command of batch.commands) {
          if (command.seq <= afterSeq) continue;
          if (blockedSeq !== undefined && command.seq >= blockedSeq) break;
          if (!replayed.has(command.seq)) break;
          ackTarget = command.seq;
        }
        if (ackTarget > afterSeq) {
          try {
            await client.ackCommands(runner.id, { upToSeq: ackTarget });
            afterSeq = ackTarget;
            for (const seq of replayed) if (seq <= afterSeq) replayed.delete(seq);
          } catch (error) {
            if (controller.signal.aborted) return;
            if (error instanceof RunnerRequestError && error.status === 401) {
              revoke("Command ack rejected (401). Stopping local operation immediately.");
              return;
            }
            needsReconnect = true;
            write(`Command ack failed; retrying: ${String(error)}`);
          }
        }
        if (blockedSeq !== undefined)
          await delay(100, controller.signal, "Runner stopped.").catch(() => {});
      }
    };

    const autoClaimLoop = async (): Promise<void> => {
      if (options.autoClaim !== true) return;
      const interval = options.autoClaimPollMs ?? 1000;
      while (!controller.signal.aborted) {
        try {
          await delay(interval, controller.signal, "Runner stopped.");
        } catch {
          return;
        }
        if (controller.signal.aborted) return;
        // A slot is required before asking the server to create a Dispatch; the
        // server also fences by activeSlotCount + queued attempts, but this keeps
        // the local concurrency contract exact even with a stale heartbeat.
        if (pool.used >= (options.maxConcurrency ?? 1)) continue;
        try {
          const result = await client.autoClaim(runner.id, {
            filter: options.autoClaimFilter ?? "assignedToMe",
            ...(options.autoClaimLabels === undefined ? {} : { labels: options.autoClaimLabels }),
          });
          if (result.dispatch !== null) {
            write(
              `Auto-claimed ${result.dispatch.issueId} as Dispatch ${result.dispatch.id} (${result.dispatch.state}).`,
            );
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof RunnerRequestError && error.status === 401) {
            revoke("Auto-claim rejected (401). Stopping local operation immediately.");
            return;
          }
          if (error instanceof RunnerRequestError && error.status === 429) {
            // Server backpressure is retryable, not a permanent refusal.
            write(`Auto-claim backpressured; retrying: ${String(error)}`);
            await delay(interval, controller.signal, "Runner stopped.").catch(() => {});
            continue;
          }
          if (error instanceof RunnerRequestError && error.status >= 400 && error.status < 500) {
            write(`Auto-claim refused: ${String(error)}`);
            return;
          }
          write(`Auto-claim failed; retrying: ${String(error)}`);
        }
      }
    };

    try {
      await Promise.all([heartbeatLoop(), commandLoop(), autoClaimLoop(), probeCatalogOnce()]);
    } finally {
      options.signal?.removeEventListener("abort", onExternalAbort);
      pool.cancelAll("shutdown");
      await Promise.all(pending);
      await pool.drain();
      write("Runner stopped.");
    }
  }
}
