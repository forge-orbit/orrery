# Delegated review sessions

On 2026-12-27 this was a proposal, not shipped behaviour. All seventeen issues were open and
ADR-0016 carried `status: proposed`. The drafts were added in
[`forge-orbit/orrery@4bb4cfa`](https://github.com/forge-orbit/orrery/commit/4bb4cfa7df6b123b74d65c436102762fdd1594e1)
against the code at
[`forge-orbit/orrery@5aa2cdaa`](https://github.com/forge-orbit/orrery/commit/5aa2cdaa4594db7d0a2dd0aa3b08177007440b27).

Sources: [#401](https://github.com/forge-orbit/orrery/issues/401) and its sixteen slices,
[#402](https://github.com/forge-orbit/orrery/issues/402) through
[#417](https://github.com/forge-orbit/orrery/issues/417). The original proposals are
[ADR-0016](../adr/0016-delegated-review-sessions.md),
[the design page](../design/delegated-review.md), and the new
[glossary entries](../../GLOSSARY.md). This page records what was decided and learned; it does not
restate the designs.

Back to the [wiki index](./index.md).

## Integration on 2026-12-28

At `e4ebe9a`, the local integration branch included all sixteen slices. Both modes default
to off. The [operator guide](../guides/delegated-review-rollout.md) describes the fleet
checks and how to enable each mode. This entry records local integration, not deployment.

Three regression cases shaped the implementation.

- At `9b1a465`, a visit retained its original requirements while a new review could use a
  later revision. After an edit, preview again in the same visit.
- At `db0e16d`, a runner checked the pinned objects and confinement before accepting work.
  Losing a commit after confirmation failed the attempt without opening a session.
- At `c6823bd`, a verification request identified the check catalog revision. Keeping a
  check name unchanged while editing its arguments still requires fresh confirmation.

## Problem

On 2026-12-27, a human receiving a handoff had two poor options for a second opinion before deciding:
send the issue back, which advertised it for implementation again, or start a run from a checkout's
HEAD, which could review different code from the handoff. No record said what was examined,
what was tested, or what remained uncertain (#401).

## Decisions

- **Review is a purpose, not a status.** On 2026-12-27, #401 kept the six accepted statuses from
  [ADR-0005](../adr/0005-issue-workflow-and-derived-needs-input.md). A dispatch and its work session
  share one immutable purpose, implementation or review. A review session starts and ends in Review,
  holds the issue's single claim, and produces advice. A human still accepts or sends back, with or
  without a report.
- **Reuse runner dispatch.** Review supervision, leases, cancellation and history go through the
  existing runner from [ADR-0010](../adr/0010-local-agent-runner-and-live-streaming.md). A parallel
  review service would create a second way to reserve an issue; a prompt-only restriction would
  leave the reviewer with implementation powers. The purpose is enforced on the server and the
  runner.
- **Pin objects, not references.** A human confirms a base and head resolved locally by the selected
  runner: full commit IDs or exact branch names, base an ancestor of head, a nonempty tree
  difference. No implicit merge base, fetch, or fallback to local HEAD. A later branch move cannot
  change a pinned comparison. Dirty work stays valid and displays **Awaiting commit**; Orrery never
  commits, pushes or uploads a working copy.
- **Visits and requirement revisions make advice datable.** Every entry into Review starts a visit.
  Title and body are frozen at dispatch; a changed title or body makes a report outdated, later
  comments only signal newer discussion, and label or priority edits do neither.
- **Confinement is a capability, not a prompt.** **Inspect** is the default and grants bounded reads
  of the pinned trees and diff through a trusted runner component, with hooks, external diff
  helpers, filters and project plugins disabled. The design treats an ACP permission callback as
  insufficient because a harness may run its own tools. **Verify with tests** is a separate opt-in
  executor on a disposable export with no shared Git state, host mounts, secrets, Docker socket or
  network. Typed capabilities are advertised per runner and harness, rechecked before execution, and
  never downgraded silently.
- **One report, published atomically.** A submission validates the live attempt, stores the report,
  ends the session, invalidates the credential and records notification intent in one transaction.
  One report per review session; repeated submissions cannot overwrite it or duplicate
  notifications. A process exit without a valid report is a failed attempt, never an approval.
- **Humans outrank automation.** Accept, send back, reassign, generic status edits and bulk acceptance
  may interrupt a review. The issue change fences access, ends the session and enqueues cancellation
  in the same transaction, with process termination left asynchronous. Stale writes are rejected; an
  uncertain dispatch needs human resolution and a fresh request.
- **Keep evidence apart from advice.** Runner-observed checks are shown separately from agent
  statements; an inspection says **Tests not run**. Report and requirement snapshots follow issue
  visibility, Trash, purge and workspace deletion, while raw owner-only output stays private.
- **Roll out implementation first.** Review remains unavailable during a mixed-server rollout, and
  older runners remain eligible for implementation only. Inspection is released after every serving
  instance enforces the rules; verification is enabled later still, once real isolation tests
  demonstrate denial and cleanup.

## Lessons

- A second way to reserve an issue is a correctness risk, not just duplication. Reusing claims,
  leases and cancellation kept one answer to "who is acting on this issue?".
- On 2026-12-27, "handoff" was narrowed to name only an implementation completing into Review. Calling a review an "approval"
  or a "handoff" hides that the human, not the reviewer, decides. The glossary reflects this on
  2026-12-27.
- Any comparison not captured before teardown is a guess. Capturing the original base and final
  commit, and preserving dirty worktrees, removes the commonest silent drift.
- Eligibility can disappear because the assignee changed, access was revoked, or the issue left
  Review. Cancellation therefore belongs inside the issue transaction; killing the process can lag
  without weakening the guarantee.
- Independent reports are evidence, not votes. Opposite recommendations stay visible together, and
  the latest opinion cannot silently decide; majority voting was rejected.
- Capability rollout needs refusal, not degradation. A runner that cannot enforce the requested mode
  must refuse the review, and an unknown capability must be treated as unsupported.

## Rollout slices

Each slice links its issue and names the durable point it adds.

- [No. 1 (#402)](https://github.com/forge-orbit/orrery/issues/402) — Exercises existing Todo work on real infrastructure first: two enrolled
  checkouts, real auth, restarts, and a pinned older protocol client, so later slices start from a
  proven baseline.
- [No. 2 (#403)](https://github.com/forge-orbit/orrery/issues/403) — Adds purpose as an additive migration defaulting to implementation, proves
  legacy and auto-claim behaviour, and keeps review off during mixed rollout.
- [No. 3 (#404)](https://github.com/forge-orbit/orrery/issues/404) — Backfills a visit for issues already in Review and tracks title and body
  revisions separately from comments, labels and priority.
- [No. 4 (#405)](https://github.com/forge-orbit/orrery/issues/405) — Captures the handoff comparison before teardown, preserves dirty work, and
  explains manual selection when capture or early exit prevents it.
- [No. 5 (#406)](https://github.com/forge-orbit/orrery/issues/406) — Advertises inspection and target resolution as typed capabilities, and proves
  confinement with denial tests against host access, symlinks, plugins, commands, credentials and
  sockets.
- [No. 6 (#407)](https://github.com/forge-orbit/orrery/issues/407) — Previews and confirms a comparison through the existing outbound command
  channel, binding the pair to issue, visit, requirements revision and runner before any claim.
- [No. 7 (#408)](https://github.com/forge-orbit/orrery/issues/408) — Scopes a review claim to Review, separates supervisor renewal from reviewer
  reads and report submission, and denies general keys even for the same agent.
- [No. 8 (#409)](https://github.com/forge-orbit/orrery/issues/409) — Interrupts reviews across stop, accept, send back, reassign and bulk accept,
  validating the selection and attempt under lock and fencing late writes.
- [No. 9 (#410)](https://github.com/forge-orbit/orrery/issues/410) — Publishes one durable report per session, with deduplicated notifications,
  retention through Trash and purge, and explicit attempt outcomes.
- [No. 10 (#411)](https://github.com/forge-orbit/orrery/issues/411) — Completes the first live inspection end to end, from confirmation and fresh
  run through progress to a readable report, behind the rollout guard.
- [No. 11 (#412)](https://github.com/forge-orbit/orrery/issues/412) — Lets a human quote selected findings into editable Send back feedback, with no
  automatic tickets or separate resolution workflow.
- [No. 12 (#413)](https://github.com/forge-orbit/orrery/issues/413) — Explains freshness and keeps disagreement, historical visits and the latest
  attempt separate, even when a commit is no longer available locally.
- [No. 13 (#414)](https://github.com/forge-orbit/orrery/issues/414) — Shows the latest attempt and current recommendations in the Review queue,
  preserving human controls, access filtering and the bulk interruption warning.
- [No. 14 (#415)](https://github.com/forge-orbit/orrery/issues/415) — Verifies and releases inspection only after every instance enforces the rules,
  rerunning models, traces, generated-contract checks and the full browser and denial journeys.
- [No. 15 (#416)](https://github.com/forge-orbit/orrery/issues/416) — Runs a fixed set of owner-approved checks in isolation, with no free-form
  shell, network, secrets or shared Git state, and honest skipped results.
- [No. 16 (#417)](https://github.com/forge-orbit/orrery/issues/417) — Offers verification with tests as an explicit opt-in, confirms checks before
  dispatch, refuses downgrade, and documents its backend prerequisites separately from inspection.

## Still open on 2026-12-27

- The drafts remain proposed. ADR-0016 names amendments to ADR-0005, ADR-0010 and ADR-0013 for
  review claims, restricted execution and cancellation on loss of review eligibility, but those
  amendments were not made on 2026-12-27.
- None of the sixteen slices had shipped as of
  [`forge-orbit/orrery@5aa2cdaa4594db7d0a2dd0aa3b08177007440b27`](https://github.com/forge-orbit/orrery/commit/5aa2cdaa4594db7d0a2dd0aa3b08177007440b27).
