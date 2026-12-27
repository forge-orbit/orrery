# Integrating parallel branches

On 2026-12-27, at
[`forge-orbit/orrery@424e03f`](https://github.com/forge-orbit/orrery/commit/424e03fd7b40b818a39a8acf41310adffac61417),
integrating the delegated-review slices #403 and #404 established these lessons for merging
parallel branches. Back to the [wiki index](./index.md).

## Lessons

- **Pin the reviewed tips.** Both slices were reviewed at exact commits. Merging a moved branch
  would integrate code nobody examined, so integration named each reviewed SHA up front.
- **One merger, no chasing.** A single integration owner merged the pinned tips in order. Feature
  branches did not merge each other or keep chasing integration; later commits waited for a new
  pass.
- **Regenerate only colliding unpublished migrations.** Both slices added Drizzle migrations at
  the same journal position on 2026-12-27. Only unpublished colliding migrations were regenerated
  on the common integration base with `pnpm db:generate`, including custom backfills through
  `pnpm db:generate --custom --name <what>`. Applied migrations stayed byte-identical; no one
  hand-edited migration SQL or journal metadata.
- **Prove the final tree.** After conflict fixes, the merged revision reran contract generation
  (`pnpm gen`), both formal checks (`pnpm check` including Spock and statechart freshness, and
  `.agents/skills/formal-verify-orrery/scripts/verify.py`), and the real Postgres suites
  (`pnpm test`). Review and tests named the final head SHA, not a pre-merge branch tip.

Sources: [#401](https://github.com/forge-orbit/orrery/issues/401),
[#403](https://github.com/forge-orbit/orrery/issues/403), and
[#404](https://github.com/forge-orbit/orrery/issues/404). The working procedure is
[`integrate-orrery`](../../.agents/skills/integrate-orrery/SKILL.md).
