# Integrating parallel branches

On 2026-12-27, at
[`forge-orbit/orrery@424e03f`](https://github.com/forge-orbit/orrery/commit/424e03fd7b40b818a39a8acf41310adffac61417),
the delegated-review slices [#403](https://github.com/forge-orbit/orrery/issues/403) and
[#404](https://github.com/forge-orbit/orrery/issues/404) showed how parallel branches can reach
one integration branch without rewriting history. Back to the [wiki index](./index.md).

## What happened

- #403 and #404 were reviewed at exact tips. Integration recorded those SHAs and merged only
  those commits, so later branch movement could not change what was reviewed.
- One merge owner combined the slices in order. Feature branches stopped merging each other and
  stopped chasing integration, so conflicts were resolved once instead of restarting on every
  push.
- Both slices added Drizzle migrations at the same journal position. Only each branch's colliding
  unpublished migration was discarded and regenerated on the common integration base, including
  its custom backfill. Migrations already applied stayed byte-identical.
- After the conflict fixes, the merged tree reran contract generation, `pnpm check` (including
  Spock and statechart freshness), `python3 .agents/skills/formal-verify-orrery/scripts/verify.py`,
  and the real Postgres test suite. Tests and review recorded the final merged SHA, not either
  branch tip.

Sources: [#401](https://github.com/forge-orbit/orrery/issues/401),
[#403](https://github.com/forge-orbit/orrery/issues/403), and
[#404](https://github.com/forge-orbit/orrery/issues/404). The working procedure is
[`integrate-orrery`](../../.agents/skills/integrate-orrery/SKILL.md).
