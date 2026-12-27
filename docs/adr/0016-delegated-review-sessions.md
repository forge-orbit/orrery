---
status: proposed
---

# Delegate review as a separate work session purpose

A human may want a second opinion on a handoff before deciding whether to accept it. Sending the issue back to Todo would advertise it for implementation again. Adding a board status for each kind of running agent would make the board depend on how the team executes work.

Keep the [six issue statuses](0005-issue-workflow-and-derived-needs-input.md). A dispatch and its work session share one immutable purpose, implementation or review. Implementation retains its existing transitions. A review session starts and ends in Review, holds the issue's single claim, and produces an advisory report. A human can still accept or send back without a report. A reviewer cannot make that decision.

A dispatch and its work session store the purpose in Postgres with a shared default of implementation, so existing rows and requests that omit it keep their current behavior. A composite foreign key rejects a session whose purpose differs from its dispatch, and a trigger rejects any later change. Until every serving instance enforces these rules, the server refuses review delegation with a stable `review_unavailable` Problem; enabling it is an operator step after a full fleet upgrade.

Reuse [runner dispatch](0010-local-agent-runner-and-live-streaming.md) for supervision, leases, cancellation and history. A parallel review service would duplicate these mechanisms and introduce a second way to reserve an issue. A prompt alone would leave the reviewer with implementation permissions. Enforce the purpose at both the server and the runner.

Typed inspection and target-resolution support extend the harness catalog and dispatch options in [ADR-0011](0011-runner-harness-catalog-and-dispatch-options.md). Resolving explicit local revisions and binding a checkout fingerprint extend the target discovery and local bindings in [ADR-0012](0012-runner-cli-origin-pinning-target-discovery-and-local-bindings.md). No new transport, operator command or long-lived credential is introduced: humans use the authenticated app over HTTP, while enrolled runners reuse their existing host channel and session-scoped dispatch credentials.

Keep the [ownership rules](0013-human-only-issue-assignees-and-owner-delegation.md). Review requires explicit human delegation and a fresh run. Sequential reviewers can use the same agent or different agents. Review never enters the ready-work queue.

## Evidence and authority

Pin the comparison before execution. Branches can move after handoff, and a checkout fingerprint identifies a local path under [ADR-0012](0012-runner-cli-origin-pinning-target-discovery-and-local-bindings.md). Use the project and exact Git object IDs for the comparison. Another authorized checkout can supply identical objects. A remote URL would expose repository metadata and would exclude local repositories.

A Review attempt splits its authority across two attempt-bound credentials (#408). The supervisor secret belongs to the supervising Runner process and is limited to renewal and release; it is never handed to the reviewer harness. The reviewer credential reads scoped context, reports own-session telemetry and submits the report. `dispatch_tokens.role` records the split (`worker`, `reviewer`, `supervisor`), and a general agent key of the same agent has no review authority, with or without a session id. Every write asks one purpose-sensitive gate, which denies a Review session by default. Attempts record their pinned target pair, Review visit, requirements revision and discussion cutoff in one immutable row at acceptance; a live Review requires Review, and only an implementation claim can enter In Progress. Until every serving instance enforces these rules, the only acceptance path for a Review attempt is a private, integration-only server entry point; public delegation keeps answering `review_unavailable`.

Publish one immutable report and end its session in the same transaction. Ordinary comments cannot distinguish a partial response from a completed review. Keep independent assessments available even when they disagree.

The existing ACP permission policy cannot confine a harness that runs its own tools. Offer inspection only through a restricted execution environment with bounded reads. Expose test execution as a separate, opt-in capability requiring a disposable sandbox. A runner that cannot enforce the requested mode must refuse the review.

## Adoption

The [proposed workflow and release checks](../design/delegated-review.md) describe the changes required before adoption. This proposal leaves the accepted implementation workflow in force. On acceptance, amend ADR-0005 for review claims, ADR-0010 for restricted execution, ADR-0011 for typed review capabilities, ADR-0012 for local revision resolution and ADR-0013 for cancellation on loss of review eligibility.
