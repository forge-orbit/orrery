---
status: proposed
---

# Queue a fix from Send back

[Roadmap #369](https://github.com/forge-orbit/orrery/issues/369) and
[Spec #438](https://github.com/forge-orbit/orrery/issues/438) propose that a human can send
an issue back and delegate the fix in one action. A separate delegation after Send back exposes
the issue to other agents in Todo. A fresh worktree based on the runner's current checkout can
also omit the very changes the human reviewed.

Keep **Send back** available on its own. For **Send back & re-dispatch**, save the feedback,
close the visit to Review, cancel any confirmed review attempt, move the issue to Todo and queue
a fresh implementation dispatch in one transaction. The runner must start from the exact commit
the human confirmed. The human assignee stays unchanged.

## Confirm the fix

Offer the same opt-in action from Issue Detail, the Review queue and the command palette.
Only load runner choices and check local commits when a human opts in. Keep the feedback draft
on failure. A slow runner must never delay ordinary Send back.

- Apply the [delegation rules](0013-human-only-issue-assignees-and-owner-delegation.md).
  Require Contribute or Manage access, the acting human's eligible runner and agent, and an
  issue assigned to that human or unassigned. Explain why Needs input or another assignee
  prevents delegation. Never reassign the issue here. Warn about open blockers before explicit
  delegation or retry. Ready work and auto-claim still exclude blocked issues.
- Suggest the original implementation runner when eligible, then the human's saved project
  preference. Show the actual runner, agent, harness, model and effort before confirmation.
  Allow changes and recheck eligibility. Never silently substitute another runner or provider.
- Offer the reviewed commit or the captured handoff head for the current visit. Show which
  commit was selected, especially when reports disagree about the target. A human can choose
  a local commit without an AI review or a known comparison base. For uncommitted work, preserve
  the worktree and ask the human to commit the intended changes before selecting them.
- Have the chosen runner resolve and verify the commit locally before confirmation. Bind the
  result to the human, issue, visit, requirements revision, expected review attempt, runner
  and exact Git object ID. Recheck the selection and permissions under lock. Follow the
  [review interruption rules](0016-delegated-review-sessions.md) and refresh stale selections.
  An unrelated comment does not invalidate the selection. An uncertain dispatch requires human
  resolution before another dispatch.

## Queueing and claiming

A successful confirmation means the fix is queued. Write the pending dispatch, runner command,
activity, webhook and notification intent with the issue change. If enqueueing fails, roll back the
whole action, including any review cancellation. Advance the Review queue only after confirmed
success.

Give each confirmation an operation ID scoped to the human and issue. After a lost response,
reconcile the same operation with live access checks. An identical request returns the original
result without duplicating feedback, notifications or work. Reject changed input under the same
ID with a 409 [Problem](0003-problem-details-for-errors.md). A deliberate retry gets a new ID.

A pending dispatch reserves the choice of runner. Only acceptance starts a work session and moves
an implementation issue to In progress. Apply the same rule to ordinary delegation. Ready work,
auto-claim, direct claim and reacquisition must respect pending and uncertain dispatches. Only
the matching pending attempt can accept the reservation. Settle expired commands before admitting
competing claims. Keep the [single claim per issue](0005-issue-workflow-and-derived-needs-input.md).

## What the runner receives

Recheck the commit and capabilities before acceptance. Refuse missing objects or unsupported
options explicitly. Start a fresh implementation run in a new worktree at the confirmed commit.
Never fetch, reuse a preserved worktree or substitute the runner's current `HEAD` automatically.

Link the dispatch to the posted comment. Deliver its full text as feedback, separate from optional
[dispatch instructions](0011-runner-harness-catalog-and-dispatch-options.md). Feedback can contain
20,000 characters while instructions allow 16,000. Include only findings the human kept in that
comment. Omit previous prompts, conversations and unselected reports. Apply the issue's
[visibility and purge rules](0006-soft-delete-and-tombstone-scrubbing.md) to feedback and retry data.

Keep the fix's starting commit separate from the original comparison base. If a reviewer examined
A through B and a fix starts at B and ends at C, default the next review to A through C and
retain B through C for inspecting the fix. If the original base is missing or history changed,
require explicit selection for an unavailable comparison. Never guess a base.

## Recovery

- **Definite refusal or expiry before acceptance.** End the dispatch and move the issue from
  Todo to Backlog in the same transaction. Do this only for the same pending fix on an unclaimed,
  live issue. Preserve intervening decisions such as a reassignment, status change, replacement
  dispatch or move to Trash. A different runner picking up ordinary Todo work might lack the
  unpushed commit. Backlog makes the need for human intervention visible without a hidden hold.
  Keep the posted feedback, record the failure and notify the requester and current assignee once
  each, subject to live access.
- **Retry from Backlog.** Offer eligible humans a fresh confirmation with the original, unchanged
  comment and a new local commit check. If the
  comment is missing, changed or inaccessible, refuse retry. Move to Todo and queue the retry
  together. A failed retry request leaves the issue in Backlog. Choosing **Move to Todo**
  separately releases the issue to ordinary work without a guaranteed starting commit.
- **Uncertain outcome.** Reconcile lost acknowledgments. Never infer refusal from a disconnect
  or start a second run while the first is uncertain.
- **After acceptance.** Keep the [runner lifecycle](0010-local-agent-runner-and-live-streaming.md).
  Release or lease expiry can return the issue to Todo, where another eligible agent may start
  without the original commit or partial fixes. Show the failure and any preserved worktree
  information to the authorized human. Never automatically replay the failed attempt.

## Rollout and verification

Enable this action once every serving instance enforces the claim and recovery rules and older
serving instances have drained. Require
explicit runner support for starting at a pinned commit. Older runners remain eligible for
ordinary implementation. Preserve ordinary Send back for existing clients.

Before release, exercise competing claims, stale confirmations, review cancellation, lost replies,
expiry versus acceptance, reassignment and duplicate retries in Spock traces and real Postgres
tests. Check the complete feedback limit and both comparison ranges with a local runner. Cover
ordinary Send back, missing commits, queue advancement and recovery from Backlog in browser tests.
