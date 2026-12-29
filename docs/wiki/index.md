# Orrery wiki

A durable record of decisions, lessons and pointers for people and agents working on Orrery. Pages
are history: every claim carries a date, and claims about code cite the commit they were true at.
Sources such as issues and pull requests are linked, never copied in.

The pages live in `docs/wiki/` and are published with the rest of the documentation. See
[Writing the docs](../writing-docs.md) for the repository's Markdown conventions.

## Review and delegation

- [Delegated review sessions](./delegated-review.md) — On 2026-12-27, the decisions and rollout
  lessons from #401 and its sixteen implementation slices for advisory review runs that leave an
  issue in Review.
- [Send back and re-dispatch](./send-back-and-re-dispatch.md) — On 2026-12-29, the planning
  milestone, proposed decisions and dependency digest for #438 and slices #439–#452 to queue a fix
  from the reviewed commit.

## Parallel integration

- [Integrating parallel branches](./parallel-integration.md) — On 2026-12-27, the pinning,
  single-merger and migration-regeneration lessons from integrating #403 and #404.

## Related decisions and guides

- [Delegated review rollout and recovery](../guides/delegated-review-rollout.md)
- [ADR-0016: Delegate review as a separate work session purpose](../adr/0016-delegated-review-sessions.md)
- [ADR-0017 (proposed): Queue a fix from Send back](../adr/0017-send-back-and-re-dispatch.md)
- [Design: Delegate review to a runner](../design/delegated-review.md)
- [Glossary: review session, review target, review report, send back and re-dispatch](../../GLOSSARY.md)
