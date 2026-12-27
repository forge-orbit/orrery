# Delegate review to a runner

[ADR-0016](../adr/0016-delegated-review-sessions.md) · [Rollout and recovery](../guides/delegated-review-rollout.md)

A human can ask an agent for a second opinion while an issue stays in Review. For example, after an implementation agent hands off a change, the assignee chooses a confined local reviewer. The reviewer reports a missing authorization check. The assignee can send the issue back with selected findings or accept the work. Neither action requires an AI review.

## Start from the issue

Show **Delegate to runner** for Todo and **Delegate review** for Review. Link from the Review queue to the same issue action. Preserve access to session history in all statuses. Explain unavailable actions and offer the relevant next step, such as choosing revisions, starting a compatible runner or waiting for an existing review.

Require a human with Contribute or Manage access, their own runner and agent, and an issue assigned to them or unassigned. Check eligibility at preparation, dispatch and acceptance, including project, live access, Review status, no Needs input and no competing claim or pending, active or uncertain dispatch. An open dependency does not prevent inspection. Ready work, auto-claim and ordinary implementation commands remain Todo-only.

Show the implementation agent, harness and model when known. Suggest a different model when available. Honor explicit reviewer preferences and show the actual selection before confirmation. Never silently change provider. The same agent is allowed, always in a fresh run without the implementation conversation. Give the reviewer the issue requirements, handoff, relevant discussion and target. Keep earlier recommendations out of the initial prompt.

## Choose exactly what to review

- For a clean runner handoff, record the worktree's original base and final commit before teardown. Link the implementation dispatch. If the agent ends its session early or capture fails, allow handoff and offer manual selection. Never guess the missing revision.
- For dirty work, show **Awaiting commit**. Preserve the worktree. The implementer or human commits the intended changes and the human selects the revisions. Orrery never commits, pushes or uploads a working copy automatically. Manual selection also supports human work and older handoffs.
- An owner-only preflight asks the selected runner to resolve two explicit local revisions. Accept full commit IDs or exact branch names. Require a base ancestor of the head and a nonempty tree difference. Show the resolved pair, changed file count and diff summary before confirmation. Compare those exact trees, including documentation. No implicit merge base, fetch or fallback to local HEAD.
- Bind confirmation to the issue, current visit to Review, requirements revision, runner and resolved IDs. A different eligible runner in the project may review if it can supply both commits and the required contents locally. Recheck availability before claiming: the review command carries the pinned pair and the Runner verifies exact commit IDs, required tree/blob content, Harness/model, typed support and a fresh confinement proof before accepting; a local refusal settles the pending Dispatch as failed history over the authenticated host channel without creating a session or auto-retrying, and the supervisor rechecks after acceptance. If missing, explain which revision is unavailable and offer another runner. Never send local checkout paths or remote URLs.
- Every transition into Review starts a new visit, including manual moves. Older issues already in Review get an initial visit. Track title and body changes separately from general activity. Freeze the requirements and discussion boundary at dispatch. A new comment signals newer discussion without invalidating a report. A changed title or body makes the assessment outdated. Changes to priority or labels do neither.

## Inspect or verify

**Inspect** is the default. A trusted runner component supplies bounded reads of the pinned trees and diff. Disable repository hooks, external diff helpers and filters. Treat repository text as data. The reviewer cannot execute commands, follow links into the host, load project plugins or access host files, credentials or sockets. Require a confined harness or a tool-only integration that enforces these limits independently of model behavior. A prompt or ACP permission callback alone is insufficient.

**Verify with tests** requires explicit selection. A separate isolated executor runs approved checks against a fresh export of the pinned head with temporary writable space. No shared Git metadata, host mounts, secrets, Docker socket or network access. Bound time, output and resources. Destroy the environment after success, cancellation or failure and reclaim abandoned environments on restart. Model access stays outside the test process. Checks needing unavailable services are marked skipped with reasons. The Runner-side executor and its public interface are documented in [review-verification-executor.md](review-verification-executor.md).

Advertise supported modes per runner and harness. Check both at creation and locally before execution. Reject missing or lost capabilities without switching modes. Older runners remain eligible for implementation only.

Restrict review credentials on REST and MCP to scoped reads, session telemetry and report submission. The supervisor handles renewals and release. Deny issue edits, comments, links, attachments, knowledge writes, questions, generic completion, reacquisition and access to other sessions. Keep long-lived keys out of the environment. A general agent key cannot submit or control a review session. Missing context belongs in the report.

## Publish the result

One submission validates the live attempt, stores the report, completes the session, invalidates its credential and records activity and notification intent in one transaction. Use a unique report per session. Reconcile lost acknowledgments through authenticated runner status. Repeated submissions cannot overwrite a report or duplicate notifications. A normal process exit without a valid report is a failed attempt.

A report contains a summary and one recommendation.

- **Recommend approval** when the reviewer found no blocking problem within the stated scope.
- **Request changes** with at least one actionable finding.
- **Inconclusive** when missing evidence prevents a recommendation. Explain what is missing.

Record the target, requirements revision, reviewer, actual harness and model, time and mode. Each finding includes severity, evidence, suggested action and optional revision-relative path and line. Provide stable links within the report. Avoid guessing that similar findings across reports are identical. Humans can quote selected findings in Send back and edit the feedback before posting. No automatic tickets or separate resolution workflow.

Distinguish runner-observed checks from agent statements. Show passed, failed, skipped and unrun checks with reasons and limitations. Inspection explicitly shows **Tests not run**. Bound report and finding sizes in the shared contract. Project readers can see reports. Keep raw owner-only output separate, exclude credentials and raw logs, and apply issue visibility, Trash, purge and workspace deletion rules to report content and requirement snapshots.

## Keep the human in control

Show the latest attempt separately from completed reports in issue detail and the Review queue. Distinguish queued, running, failed, cancelled, expired and uncertain attempts from an inconclusive report. Link to live progress and full history. Notify the requester and current assignee once per completed report or failed/expired attempt, deduplicated by recipient and event with live access checks. Use existing in-app notifications with links and metadata only.

Mark reports from previous visits as historical. Within a visit, show whether the selected comparison or requirements changed. A moved branch cannot alter the pinned target. Missing local objects affect reruns only. Independent reports for the same comparison and requirements remain visible together. Show **Reviewers disagree** when approval and change requests coexist. No majority vote or automatic decision.

Warn before a human action interrupts queued or running reviews, including bulk acceptance. Validate the expected visit, target and attempt under lock. If the selection changed, refresh before acting. For every exit from Review, including generic edits, end any review session, invalidate access, cancel pending work and enqueue cancellation for active runners in the same transaction as the issue change. Validate the entire bulk selection before applying any change. Actual process termination is asynchronous.

Serialize report publication with human decisions. A report committed first remains in history. If cancellation wins, reject late writes. Reassigning to another human who makes the reviewer ineligible cancels the review, leaving implementation behavior unchanged. Apply live access revocation immediately. Preserve existing Trash guards. Stopping, crashing or expiring a review alone leaves the issue in Review. Require human resolution of uncertain dispatches and a fresh manual request for retries.

## Compatibility and rollout

- Regenerate the shared OpenAPI and MCP contracts from the same schemas; transport shapes are never hand-edited.
- Keep RFC 9457 Problem Details and the existing stable error convention, including `review_unavailable` while the gate is closed.
- Human requests use the authenticated app over HTTP. Enrolled runners use their existing outbound host channel and session-scoped dispatch credentials. No new operator command or long-lived credential is required.
- Ship additive storage as a normal server-startup migration before any instance serves the review protocol.
- Refuse review delegation until every serving instance enforces the lifecycle and authorization rules. Older runners remain implementation-only and never receive review commands. Enable inspection only after the fleet-wide upgrade, and enable verification separately after its isolation checks pass.

## Release checks

1. **Lifecycle and storage.** Default existing records to implementation. Enforce matching immutable dispatch and session purposes, one active session per issue, and one report per completed review. Extend the issue, dispatch and work-session Spock models, instrumentation and traces. Prove live implementation implies In Progress and live review implies Review. Retain the Needs input invariant. Until every serving instance runs this storage and authorization boundary, refuse review requests with `review_unavailable`; implementation delegation, Todo auto-claim and completion keep their current behavior.
2. **Inspection.** Generate contracts and migrations. Test real Postgres races for concurrent starts, report versus acceptance or reassignment, bulk cancellation, expiry and retries. Exercise REST and MCP denial paths, old runners, missing objects, dirty handoffs, moved branches, changed requirements and duplicate notifications. Demonstrate confinement with a harness that attempts direct host access. Verify the full delegation, report and Send back flow in the browser.
3. **Verification.** Enable separately after real isolation tests demonstrate denial of host access, network, secrets, shared Git state and sockets, plus resource limits, cleanup and refusal to downgrade. Keep inspection available when verification is unsupported.
