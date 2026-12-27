---
name: integrate-orrery
description: "Integrate parallel Orrery branches safely."
disable-model-invocation: true
---

# Integrate Orrery branches

Merge parallel reviewed branches into one Orrery integration branch. These rules come from
integrating the #403 and #404 review slices, and they apply to every integration branch.

1. **Pin every reviewed tip.** Record each input branch's reviewed commit SHA and its merge-base
   with the integration branch. Merge those exact SHAs; a moved ref is new work, not the reviewed
   change. Done when every input is named by exact SHA.
2. **Use one merger.** One agent or thread owns merges into the integration branch in an agreed
   order. Feature branches leave the integration branch alone and do not merge each other. Done
   when only the merger writes integration merge commits.
3. **Avoid chasing.** Resolve conflicts once at the pinned tips. Re-pulling moving branches
   restarts the conflict and review cycle; schedule later commits as a separate pass. Done when
   the pinned tips are merged and later updates are explicitly out of scope.
4. **Regenerate only colliding unpublished migrations.** On the current integration base, compare
   `db/migrations/` and `meta/_journal.json`. Keep every applied migration byte-identical. When
   an unpublished branch migration collides on journal position, tag or snapshot, discard that
   branch's generated collision and regenerate it on the integration base with `pnpm db:generate`.
   For custom backfills Drizzle can't express, run `pnpm db:generate --custom --name <what>` and
   fill the generated file. Never hand-edit journal metadata or renumber an existing migration.
   Done when `node scripts/check-migrations.mjs` passes and applied migrations are unchanged.
5. **Reproduce contracts and CI.** Run `pnpm gen` and inspect `git diff contract/`; commit
   regenerated contract output. Run `pnpm check` (statechart freshness, Spock checks, format,
   type-aware lint, typecheck), the second formal check
   `python3 .agents/skills/formal-verify-orrery/scripts/verify.py`, and real Postgres tests with
   `pnpm test`. Done when every command exits 0 on the merged tree.
6. **Check the final revision after fixes.** After any conflict fix or recheck, inspect
   `git rev-parse HEAD`, `git status --short`, and the diff against the integration merge-base.
   Name that final SHA in tests and review; an earlier branch tip or pre-fix result does not
   cover it. Done when the final tree is clean and verified at one SHA.
