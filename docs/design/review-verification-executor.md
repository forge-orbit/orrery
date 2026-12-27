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

## #417 wiring

1. At dispatch preflight, read `reviewSupport.verification` with
   `reviewVerificationEligibility` (contract) and persist the selected check ids on the review
   attempt. Refuse an unsupported or unverified Runner; never fall back to inspection.
2. On the Runner, call `assertCheckVerification` before creating the reviewer session.
3. After the pinned target is resolved and before (or alongside) the reviewer prompt, call
   `runReviewChecks({ repoPath, head: target.head.commit, checkIds, signal })`.
4. Stream `onProgress` into the existing attempt stream; on human cancellation abort the same
   signal that ends the reviewer session.
5. Put `result.checks` and `result.limits`/`exported` into the report's runner-observed section.
   Put `result.logs` nowhere except local owner-only storage; report size bounds still apply.
6. A refused or failed proof is a failed attempt, not an inconclusive report. The reviewer can
   still submit an inspection-only report only if the human asked for inspection; never switch
   modes implicitly.
7. Keep `reclaimAbandonedReviewChecks()` on Runner startup (already wired) so a SIGKILLed check
   environment is removed before new work.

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
