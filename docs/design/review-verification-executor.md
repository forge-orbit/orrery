# Review verification executor

**Implemented** · [#416](https://github.com/forge-orbit/orrery/issues/416) · extends
[delegated review](delegated-review.md) and [ADR-0016](../adr/0016-delegated-review-sessions.md)

This is the public interface for the isolated check executor that #417 wires into the review
work session. It is the "Verify with tests" half of delegated review: the reviewer model reads
the pinned comparison, and a separate disposable process runs owner-approved checks against a
fresh export of the pinned head. The model never supplies a command.

## Boundary

- The executor lives in the Runner (`apps/runner/src/review-checks.ts`). It has no ACP,
  prompt or report code and cannot reach the reviewer session. The caller passes a checkout,
  one exact commit id, and check ids.
- The fixed allowlist comes from the Runner owner's `checks.json` (`configDir`). The model,
  the server and the request cannot add a check, change an argument, set an environment
  variable, or name a host path.
- The sandbox is built by `buildCheckConfinementPlan` and inherits hard limits through
  `prlimit`. It has no network, sockets, credentials, shared Git metadata or host mounts
  beyond owner-declared toolchain paths. See the operator guide for the file format.

## Public interface

```ts
// Configuration (owner-controlled)
loadReviewChecksConfig(configDir?: string): ReviewChecksConfig | undefined
parseReviewChecksConfig(value: unknown, source: string): ReviewChecksConfig
checksJsonPath(configDir?: string): string

// Capability
resolvePrlimit(pathEnv?: string): string | undefined
proveCheckIsolation(options: ReviewCheckIsolationOptions): Promise<ReviewCheckIsolationProof>
verificationSupportFor(
  config: ReviewChecksConfig | undefined,
  options: { backend; prlimitPath; proof; reason? },
): ReviewVerificationSupport   // typed contract object, unsupported included

// Execution
runReviewChecks(options: ReviewCheckRunOptions): Promise<ReviewCheckRunResult>

// Restart recovery
reclaimAbandonedReviewChecks(options?: ReclaimReviewChecksOptions): Promise<number>
reviewCheckRoot(): string
```

`ReviewCheckRunOptions` (all optional except `repoPath` and `head`):

| Field | Meaning |
| --- | --- |
| `repoPath` | The checkout that holds the pinned objects. |
| `head` | Full 40/64-character commit id. Branch names and abbreviations are refused so the pin cannot move. |
| `checkIds` | Subset of the local allowlist. Empty/omitted means every approved check, in declared order. Unknown ids refuse before any environment exists. |
| `config` | Defaults to `loadReviewChecksConfig()`. |
| `backend` | Defaults to local bubblewrap detection. |
| `prlimitPath` | Defaults to `resolvePrlimit()`. |
| `checkRoot` | Parent for run environments; defaults to `<stateDir>/review-checks`. |
| `limits` | Per-run overrides, bounded by the contract. |
| `signal` | Cancels the running check, kills the sandbox tree and removes the environment. |
| `onProgress` | `started`/`finished` events for live streaming. |
| `prove` | Test seam only; production always runs the real denial probe. |

`ReviewCheckRunResult`:

```ts
{
  head, startedAt, finishedAt, cancelled,
  backend: "bubblewrap", network: "isolated",
  limits: ReviewCheckLimits,
  checks: ReviewCheckOutcome[],       // contract shape, report-safe
  logs: { id, stdoutTail, stderrTail }[], // owner-only evidence; never in a report
  exported: { files, bytes },
  cleanup: "removed" | "failed",
}
```

`ReviewCheckOutcome` is the contract type (`packages/contract/src/runners.ts`):
`id`, `label`, `status` (`passed`/`failed`/`skipped`/`unrun`), `durationMs`, `exitCode`,
`timedOut`, `outputExceeded`, `processLimitExceeded`, optional `skipReason`
(`network_unavailable`/`service_unavailable`/`tool_unavailable`/`cancelled`/`budget_exhausted`)
and a bounded `detail`. The report should carry `checks` only; `logs` are local evidence.

`ReviewCheckLimits` publishes the enforced budgets: `timeoutMs`, `maxOutputBytes`,
`maxCpuSeconds`, `maxAddressSpaceBytes`, `maxFileSizeBytes`, `maxOpenFiles`, `maxWorkBytes`
(sized tmpfs `/work`), `maxTmpBytes` (sized tmpfs `/tmp` and `HOME`), `maxProcesses` and
`maxRunMs`. The pinned export is bound read-only at `/export` and copied into `/work` by a
Runner-owned wrapper; no writable host bind exists. An export larger than `maxWorkBytes` is
refused before a check starts.

## Capability path

`detectReviewSupport({ checks, prlimitPath, proveChecks })` adds:

- `ReviewSupport.verification` (Runner level): configured checks, effective limits, backend,
  network and `denialVerified`.
- `HarnessReviewSupport.verification` (per Harness): the same advertisement when inspection is
  eligible; otherwise an explicit refusal. Verification is never offered on a Harness that cannot
  inspect, so a verify request cannot be downgraded to checks without the model reading the pin.
  When the Runner has no Harnesses, no tool-only Harness, or no confinement backend,
  `ReviewSupport.verification` is absent on that early refusal path; per-Harness entries (when
  present) carry the explicit refusal, and #417 must treat an absent advertisement as
  unsupported.

`assertCheckVerification(support, harnessId, mode, checkIds)` in `review-support.ts` is the
local recheck to call before starting a verify session. It returns the resolved
`checkIds`/backend/network or throws `ReviewCapabilityError` with one of:
`review_verification_unsupported`, `review_verification_unverified`,
`review_verification_mode_unsupported`, `review_check_not_allowed`, or the inspection refusals.

`proveCheckIsolation` takes the checkout `repoPath` and denies any `runtimePaths` entry
inside the repository or the Runner's config/data/state directories (and the existing
sensitive host roots), so startup advertisement and pre-claim revalidation reject a
configuration that execution would refuse after claim. Both `resolveReadOnlyPath` and
`resolveCheckRuntimePath` also recursively scan declared directories and fail closed on
sockets, FIFOs, device nodes, sensitive subdirectories/credential files, and symlinks
pointing to forbidden or sensitive targets; the startup/pre-claim proofs explicitly verify
nested socket and credential rejection. The check admission is fresh per
process: the disk cache and a server-stored catalog never seed `reviewSupport`, `start`
registers with Harness discovery data only, and the fresh inspection/verification
advertisement is published only after the current host's denial proofs complete.

## #417 wiring (implemented)

1. At dispatch preflight, the server reads `reviewSupport.verification` with
   `reviewVerificationEligibility` (contract), requires an explicit nonempty selection of
   approved check ids **and the opaque `catalogRevision` shown in the confirmation dialog**
   (a SHA-256 digest of the full `checks.json` declaration: command, args, env, required
   services, runtime paths and limits; raw paths/commands never leave the Runner), and
   persists both in canonical declared order on the attempt context. A missing or mismatched
   revision refuses with `review_catalog_changed`; unsupported or unverified capability never
   falls back to inspection.
2. On the Runner, `verifyReviewDispatchBeforeClaim` calls `assertCheckVerification` with
   that revision, reloads the local `checks.json`, recomputes the declaration revision (so
   same-id/same-label command/args/limits drift is refused) and re-proves both confinement
   and check isolation before calling `acceptDispatch`.
3. After acceptance, the review supervisor rechecks capability, revision and selection
   against the pinned command/context, reloads and re-derives the local revision, then calls
   `runReviewChecks({ repoPath, head: context.headSha, checkIds, expectedCatalogRevision,
   signal })` before starting the confined reviewer model. `runReviewChecks` checks the
   revision again before proving or executing. The model never supplies a command and no
   shell, network, socket, credential or shared Git state is exposed to the check sandbox.
4. `onProgress` streams started/finished events into the attempt stream; human cancellation
   aborts the same signal, which kills the running check and removes its environment.
5. The trusted Runner component reports `result.checks` plus bounded run metadata
   (`backend`, `network`, effective `limits`, exported size, `catalogRevision`) over the
   host-credential `/review-checks` route. Raw `result.logs` stay owner-only and are never
   sent. The server requires the reported ids to equal the frozen selected set and the
   reported run revision to match the frozen context, stores the evidence once immutably, and
   copies it into the published report's runner-observed section separately from the
   reviewer's text. Reports include selected `checkIds` and disclose skipped/unrun checks.
6. A refused or failed proof is a failed attempt, not an inconclusive report, and never
   switches modes implicitly. Server publishing rejects a verify report until the trusted
   Runner check observations for that attempt exist (enforced in the service and the
   `require_review_report_live_attempt` trigger), so the model cannot publish or spoof the
   trusted evidence. The reviewer still inspects only the pinned comparison with the
   trusted observations in its prompt; the model cannot claim arbitrary tests as trusted.
7. `reclaimAbandonedReviewChecks()` remains on Runner startup, removing SIGKILLed check
   environments before new work.
8. The verification gate `ORRERY_REVIEW_VERIFICATION` defaults off; health exposes
   `verificationEnabled`, and `scripts/check-review-release.mjs --verification` requires both
   gates open on every serving instance. CI e2e enables it and the browser suite exercises
   success, interruption, changed same-id/same-label declaration refusal, inspection-only
   refusal and restart cleanup; the M63 safe and catalog-change refusal traces run against
   real server/Postgres in `apps/server/src/features/runners/review-verification.test.ts`.

## Known limits

- `RLIMIT_NPROC` is not enforced per sandbox (the kernel counts it per real user); instead a
  Runner-side procfs monitor polls every 10 ms and SIGKILLs the sandbox tree when descendant
  processes exceed `maxProcesses`. A sub-10 ms fork burst can transiently exceed the cap before
  it is killed, and thread counts are outside `maxProcesses` (bounded by `RLIMIT_AS` and
  `RLIMIT_CPU`). Subprocesses are allowed within the cap because test runners need them.
- Writable storage is exactly two sized tmpfs mounts (`/work` and `/tmp`), so total bytes are
  capped and failures surface as `ENOSPC`; there is no writable host bind. Tmpfs pages consume
  host RAM up to those caps, and an export larger than `maxWorkBytes` is refused.
- A check that needs a database, network or Docker is skipped with a reason. This slice does not
  provide service sidecars.
- macOS and Windows have no bubblewrap backend, so verification stays unsupported there while
  inspection remains unaffected.
- The check sandbox can run repository code with the owner-approved toolchain. The trust
  boundary is the owner's allowlist and declared runtime paths, not the repository.
