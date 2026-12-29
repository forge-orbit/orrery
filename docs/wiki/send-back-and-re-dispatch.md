# Send back and re-dispatch

On 2026-12-29 this was a design and planning milestone, not shipped behaviour. Parent spec
[#438](https://github.com/forge-orbit/orrery/issues/438) and all fourteen slices
([#439](https://github.com/forge-orbit/orrery/issues/439) through
[#452](https://github.com/forge-orbit/orrery/issues/452)) were open on 2026-12-29, and
[ADR-0017](../adr/0017-send-back-and-re-dispatch.md) carried `status: proposed`. No implementation
existed on `feat/438-redispatch` against
[`forge-orbit/orrery@daa8270`](https://github.com/forge-orbit/orrery/commit/daa8270018dd22237d80849cc9ee9ce1a8e9d04d).

Sources: roadmap [#369](https://github.com/forge-orbit/orrery/issues/369) (open on 2026-12-29),
earlier closed milestones [#310](https://github.com/forge-orbit/orrery/issues/310),
[#401](https://github.com/forge-orbit/orrery/issues/401) and
[#412](https://github.com/forge-orbit/orrery/issues/412), spec
[#438](https://github.com/forge-orbit/orrery/issues/438), slices
[#439](https://github.com/forge-orbit/orrery/issues/439) through
[#452](https://github.com/forge-orbit/orrery/issues/452), proposed
[ADR-0017](../adr/0017-send-back-and-re-dispatch.md), and the
[Send back and Re-dispatch glossary entries](../../GLOSSARY.md). Related history:
[Delegated review sessions](./delegated-review.md) and
[Integrating parallel branches](./parallel-integration.md). Back to the [wiki index](./index.md).

## Problem

On 2026-12-29, [#438](https://github.com/forge-orbit/orrery/issues/438) identified two gaps after a
reviewer quotes findings and sends an issue back to Todo. First, delegating the fix separately
forces the reviewer to leave the Review queue and exposes the issue to other agents in Todo.
Second, a fresh worktree created from a runner's checkout `HEAD` can omit unpushed changes that
only existed on the reviewed worktree branch.

## Decisions

- **Keep plain Send back intact.** On 2026-12-29, [#438](https://github.com/forge-orbit/orrery/issues/438)
  and proposed [ADR-0017](../adr/0017-send-back-and-re-dispatch.md) kept plain **Send back**
  available without runner selection or fleet queries, while adding opt-in
  **Send back & re-dispatch** across Issue Detail, the Review queue and the command palette.
- **Pin and verify the starting commit locally.** On 2026-12-29,
  [ADR-0017](../adr/0017-send-back-and-re-dispatch.md) proposed resolving the reviewed commit,
  captured handoff head or explicit local revision on the chosen runner before confirmation and
  binding it to the exact selection and Git object ID, without fetching, committing or rewriting
  dirty worktrees.
- **Save feedback and reserve the runner atomically.** On 2026-12-29,
  [#438](https://github.com/forge-orbit/orrery/issues/438) required posting the comment, closing
  the visit, cancelling any confirmed review attempt, moving Review to Todo, creating one pending
  implementation dispatch and enqueueing its command, activity, webhook and notification intent in
  one Postgres transaction, scoped by a human-and-issue operation ID for replay reconciliation.
- **Reserve pending work everywhere and recover to Backlog before acceptance.** On 2026-12-29,
  [#438](https://github.com/forge-orbit/orrery/issues/438) applied reservation rules to ordinary
  delegation too across ready work, auto-claim, direct claim and reacquisition. Definite refusal
  or expiry before acceptance transitions an unchanged, unclaimed, live Todo issue to Backlog in
  the same transaction; after acceptance, existing release and lease-expiry rules from
  [ADR-0005](../adr/0005-issue-workflow-and-derived-needs-input.md) and
  [ADR-0010](../adr/0010-local-agent-runner-and-live-streaming.md) remained in effect.
- **Keep full feedback separate from instructions and base separate from fix start.** On
  2026-12-29, [#438](https://github.com/forge-orbit/orrery/issues/438) kept full posted comment
  feedback distinct from optional dispatch instructions under
  [ADR-0011](../adr/0011-runner-harness-catalog-and-dispatch-options.md) and stored the fix
  starting commit separately from the original comparison base so the next review could inspect
  either the full change or the incremental fix (details in proposed
  [ADR-0017](../adr/0017-send-back-and-re-dispatch.md)).
- **Roll out behind fleet readiness.** On 2026-12-29,
  [#438](https://github.com/forge-orbit/orrery/issues/438) deferred enabling the combined action
  until every serving instance enforces reservation and recovery rules and older instances drain,
  with explicit runner capability advertisement for starting at a pinned commit.

## Lessons

- Splitting **Send back** and **Re-dispatch** into separate glossary entries on 2026-12-29
  preserves the rule that returning work from Review never requires choosing an implementer, and
  that re-dispatch always starts a fresh work session instead of resuming an old conversation.
- On 2026-12-29, post-acceptance recovery carried an accepted risk documented in
  [#438](https://github.com/forge-orbit/orrery/issues/438): once an accepted fix run released or
  expired, ordinary Todo work could be claimed on another checkout without the original commit or
  partial fixes; the Backlog safeguard covered pre-acceptance refusal and expiry only.
- On 2026-12-29, GitHub's native dependency graph broke the fourteen slices into four parallel
  roots (`#439`, `#440`, `#441`, `#442`) converging through `#443`–`#451` onto `#452`, letting
  baseline fixtures, ordinary Send back sharing, claim reservation and rollout checks proceed
  before the combined action.

## Dependency digest (#439–#452)

Snapshot on 2026-12-29: all fourteen child issues were open on GitHub, and the `blocked by` /
`blocks` edges below came directly from GitHub's issue dependency graph on 2026-12-29. Each item
summarizes problem → decision → lesson in this page's words.

- [Slice 01 (#439)](https://github.com/forge-orbit/orrery/issues/439) — **Blocked by:** none.
  **Blocks:** [#447](https://github.com/forge-orbit/orrery/issues/447). Single-runner tests could
  not prove unpushed-commit isolation or competing claims → extend the live browser fixture with
  two enrolled CLI runners, separate checkouts and a deterministic implementation harness →
  real-process multi-runner baselines catch isolation gaps before new protocol code lands.
- [Slice 02 (#440)](https://github.com/forge-orbit/orrery/issues/440) — **Blocked by:** none.
  **Blocks:** [#444](https://github.com/forge-orbit/orrery/issues/444). Divergent Send back flows
  across review entry points risked losing drafts or inconsistent warnings → share one ordinary Send
  back interaction across Issue Detail, command palette and Review queue without changing HTTP
  contracts → unify plain feedback UX before layering optional delegation on top.
- [Slice 03 (#441)](https://github.com/forge-orbit/orrery/issues/441) — **Blocked by:** none.
  **Blocks:** [#445](https://github.com/forge-orbit/orrery/issues/445). Pending or uncertain
  dispatches risked competing pickup before acceptance → enforce reservation across REST/MCP ready
  work, direct claim, reacquisition and auto-claim, settling expired commands first → reservation
  belongs on ordinary dispatches too, not as a special case for re-dispatch.
- [Slice 04 (#442)](https://github.com/forge-orbit/orrery/issues/442) — **Blocked by:** none.
  **Blocks:** [#443](https://github.com/forge-orbit/orrery/issues/443). Mixed server fleets during
  upgrade could expose incompatible actions prematurely → add a two-instance Postgres fixture and
  rollout readiness contract keeping ordinary Send back and delegation available → prove staged
  rollout gates before adding feature protocol endpoints.
- [Slice 05 (#443)](https://github.com/forge-orbit/orrery/issues/443) — **Blocked by:**
  [#442](https://github.com/forge-orbit/orrery/issues/442). **Blocks:**
  [#444](https://github.com/forge-orbit/orrery/issues/444),
  [#445](https://github.com/forge-orbit/orrery/issues/445). Unverified commit names could drift or
  lack local objects on the chosen runner → add capability advertisement and bound single-commit
  preflight over the existing authenticated host channel without fetching → binding to an exact
  local object ID prevents silent drift even when no AI review report or base exists.
- [Slice 06 (#444)](https://github.com/forge-orbit/orrery/issues/444) — **Blocked by:**
  [#440](https://github.com/forge-orbit/orrery/issues/440),
  [#443](https://github.com/forge-orbit/orrery/issues/443). **Blocks:**
  [#449](https://github.com/forge-orbit/orrery/issues/449),
  [#451](https://github.com/forge-orbit/orrery/issues/451). Reviewers could not see eligibility,
  blockers or exact target commits before posting feedback → add opt-in preview inside the shared
  Send back interaction with runner suggestions, execution options and stale-selection refresh →
  lazy-loading preview keeps plain Send back fast and never drops a draft.
- [Slice 07 (#445)](https://github.com/forge-orbit/orrery/issues/445) — **Blocked by:**
  [#441](https://github.com/forge-orbit/orrery/issues/441),
  [#443](https://github.com/forge-orbit/orrery/issues/443). **Blocks:**
  [#446](https://github.com/forge-orbit/orrery/issues/446),
  [#448](https://github.com/forge-orbit/orrery/issues/448). Separate feedback and delegation
  requests left an exposed Todo gap and risked duplicate work after lost replies → queue one fix
  from an idle review in a single transaction with operation-ID replay reconciliation and 409
  mismatch detection → atomic queueing and idempotent reconciliation turn unreliable submissions
  into safe retries.
- [Slice 08 (#446)](https://github.com/forge-orbit/orrery/issues/446) — **Blocked by:**
  [#445](https://github.com/forge-orbit/orrery/issues/445). **Blocks:**
  [#447](https://github.com/forge-orbit/orrery/issues/447). Refused or expired fix pickups could
  expose unpushed commits to the wrong runner or overwrite newer human choices → settle pending
  fixes to Backlog atomically only for unchanged, live, unclaimed Todo issues while preserving
  uncertainty rules → Backlog makes intervention explicit without hiding holds or reversing later
  edits.
- [Slice 09 (#447)](https://github.com/forge-orbit/orrery/issues/447) — **Blocked by:**
  [#439](https://github.com/forge-orbit/orrery/issues/439),
  [#446](https://github.com/forge-orbit/orrery/issues/446). **Blocks:**
  [#449](https://github.com/forge-orbit/orrery/issues/449),
  [#450](https://github.com/forge-orbit/orrery/issues/450),
  [#451](https://github.com/forge-orbit/orrery/issues/451). Accepted fixes needed the exact commit
  and full feedback without leaking prior conversations → recheck objects and capabilities at
  acceptance, start a fresh worktree at the pinned commit and deliver 20,000-character feedback
  apart from 16,000-character instructions → runner-side rechecks close the confirm-to-pickup gap
  and keep unaccepted failures on the Backlog path.
- [Slice 10 (#448)](https://github.com/forge-orbit/orrery/issues/448) — **Blocked by:**
  [#445](https://github.com/forge-orbit/orrery/issues/445). **Blocks:**
  [#449](https://github.com/forge-orbit/orrery/issues/449). Queueing a fix during an active or
  queued review risked cancelling the wrong attempt or losing a committed report → bind to the
  expected review attempt and fence, settle and enqueue cancellation inside the same transaction →
  keeping review interruption transactional preserves already-published reports and rejects stale
  writes.
- [Slice 11 (#449)](https://github.com/forge-orbit/orrery/issues/449) — **Blocked by:**
  [#444](https://github.com/forge-orbit/orrery/issues/444),
  [#447](https://github.com/forge-orbit/orrery/issues/447),
  [#448](https://github.com/forge-orbit/orrery/issues/448). **Blocks:**
  [#452](https://github.com/forge-orbit/orrery/issues/452). Reviewers needed end-to-end submission
  and tracking across every entry point → wire combined confirmation, interruption warnings,
  operation-ID recovery, single queue advance and queued-vs-running status into the shared dialog →
  reconciling lost responses client-side avoids duplicate comments while keeping drafts safe on
  conflicts.
- [Slice 12 (#450)](https://github.com/forge-orbit/orrery/issues/450) — **Blocked by:**
  [#447](https://github.com/forge-orbit/orrery/issues/447). **Blocks:**
  [#452](https://github.com/forge-orbit/orrery/issues/452). Starting a fix from commit B could
  hide original changes from A at the next handoff → track the original comparison base separately
  from the fix start so A-to-C is default while B-to-C stays inspectable → never guess a missing or
  rewritten base; require explicit selection instead.
- [Slice 13 (#451)](https://github.com/forge-orbit/orrery/issues/451) — **Blocked by:**
  [#444](https://github.com/forge-orbit/orrery/issues/444),
  [#447](https://github.com/forge-orbit/orrery/issues/447). **Blocks:**
  [#452](https://github.com/forge-orbit/orrery/issues/452). Failed pickups left in Backlog needed
  safe recovery without reposting comments → reuse the selector for fresh-confirmation retry with
  unchanged original feedback and a new operation ID, plus an explicit separate Move to Todo →
  refusing altered or inaccessible comments keeps retry history trustworthy and atomic.
- [Slice 14 (#452)](https://github.com/forge-orbit/orrery/issues/452) — **Blocked by:**
  [#449](https://github.com/forge-orbit/orrery/issues/449),
  [#450](https://github.com/forge-orbit/orrery/issues/450),
  [#451](https://github.com/forge-orbit/orrery/issues/451). **Blocks:** none. Individual slices
  could not substitute for mixed-fleet, retention and rollback proof → verify staged rollout,
  disablement, Trash/purge retention, live browser journeys and operator documentation across
  supported and older instances and runners → keep production activation closed until every gate,
  Spock trace and compatibility check passes together.

## Still open on 2026-12-29

- [ADR-0017](../adr/0017-send-back-and-re-dispatch.md) remained `status: proposed` on 2026-12-29.
- Parent [#438](https://github.com/forge-orbit/orrery/issues/438) and all fourteen slices
  ([#439](https://github.com/forge-orbit/orrery/issues/439)–[#452](https://github.com/forge-orbit/orrery/issues/452))
  remained open on 2026-12-29.
- No slice implementation had been merged onto `feat/438-redispatch` as of
  [`forge-orbit/orrery@daa8270`](https://github.com/forge-orbit/orrery/commit/daa8270018dd22237d80849cc9ee9ce1a8e9d04d).
  On 2026-12-29, [#452](https://github.com/forge-orbit/orrery/issues/452) owned aligning the
  proposed ADR and glossary with delivered behaviour and publishing the operator guide before
  release.
