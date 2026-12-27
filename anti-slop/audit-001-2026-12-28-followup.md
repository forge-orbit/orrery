# antislop-ui Audit 001 Follow-up Report (2026-12-28)

Follow-up to [audit-001-2026-12-28.md](audit-001-2026-12-28.md). All 19 approved findings were addressed.

## Resolution Status

| # | Tier | Rule | Status | What changed |
| --- | --- | --- | --- | --- |
| 1 | HIGH | R-02 | Fixed | Replaced prose/label em dashes across `device.tsx`, `workspaces.$workspaceId.tsx`, `webhooks/components.tsx`, `my-work/components.tsx`, `inbox.tsx`, `SessionInspector.tsx`, and `Markdown.tsx` (kept blank tabular cell fallback markers only where appropriate). |
| 2 | HIGH | R-03 | Fixed | Raised coarse-pointer `--orrery-control-size`, sidebar links/buttons, and `[data-sidebar-footer] [role="radio"]` to `2.75rem` (44px) in `apps/web/src/orrery.css`. Verified `44x44` on mobile Chromium. |
| 3 | HIGH | R-39 | Fixed | Added base `cursor: pointer` / `cursor: not-allowed` rules in `@layer orrery-base` (`orrery.css`). Removed synthetic `onClick` delegation from non-native row containers in `notifications/components.tsx`, `runs/components.tsx`, and `projects.$projectId.tsx` (native links and `Inspect` buttons remain). |
| 4 | HIGH | R-39 | Fixed | Added an explicit text pill (`N active` with `aria-label`) beside the project name in `ProjectNav.tsx` whenever `activeAgentCount > 0` so status is never color-only. |
| 5 | HIGH | R-39 | Fixed | Updated `OrbitDiagram` in `routes/__root.tsx` to subscribe live to `prefers-reduced-motion` via `useSyncExternalStore` and added a Pause/Play `IconButton` toggle (`data-orbit-motion-toggle`). |
| 6 | HIGH | R-27 | Fixed | Added `errorComponent` to `workspaces.$workspaceId.tsx` (reusing `ResourceLoadError`), `settings.smtp.tsx`, `history.installation.tsx`, and `defaultErrorComponent` in `router.tsx`. |
| 7 | HIGH | R-40 | Fixed | Added explicit `width` / `height` (`20`, `24`, `32`) on `AgentLogo` `<img>` elements and `max-inline-size: 100%; block-size: auto;` for `[data-orrery-attachment]` markdown images. |
| 8 | HIGH | R-35 / R-40 | Verified (partial note) | Ran isolated live Orrery stack (`RUN_DIR=/tmp/orrery-verify/20261228-045539-1208822`) with headless Chromium. Lab measurements on `/setup`: `CLS = 0.00427`, `LCP = 312 ms` (lab only, not field CrUX). Note: `?` shortcut check returned `false` right after closing search palette and needs manual re-check if desired; `KeyboardShortcutsDialog` itself renders cleanly. |
| 9 | MEDIUM | R-09 | Fixed | Removed the teal `active_agent` eyebrow pill above `<h1>` on `/device` and folded `"Prefilled from your CLI."` into the subtitle below the heading. |
| 10 | MEDIUM | R-06 | Fixed | Converted `AGENTS`, `PROJECTS`, `ADMIN`, `SearchPalette` group headings, and `KeyboardShortcutsDialog` headings to sentence case; recorded `0.22em` device-code tracking rationale in `DESIGN.md` and `docs/design/web-ui.md`. |
| 11 | MEDIUM | R-04 | Documented | Recorded `lucide-react` stroke-set cohesion and `Bot` fallback-only rationale (ADR-0013 human vs agent distinction) in `DESIGN.md` and `docs/design/web-ui.md`. |
| 12 | MEDIUM | R-04 | Fixed | Replaced raw Unicode `✓` / `○` glyphs in `StudioParts.tsx` and `SessionInspector.tsx` checklists with accessible `CheckCircle2` / `Circle` icons. |
| 13 | MEDIUM | R-08 | Fixed | Removed decorative `→` arrows from sidebar `Hub` and `All` links in `routes/__root.tsx` and updated `docs/design/web-ui.md`. |
| 14 | MEDIUM | R-19 | Documented | Recorded `OrbitDiagram` brand-motif UX rationale, access-pages-only scope, live reduced-motion handling, and pause/play control in `DESIGN.md` and `docs/design/web-ui.md`. |
| 15 | MEDIUM | R-12 | Documented | Recorded elevation hierarchy (`card` / `sheet` / `overlay`) and retained explicit designer sign-off note for inferred dark/sheet shadow stops in `DESIGN.md` and `docs/design/web-ui.md`. |
| 16 | LOW | R-15 | Fixed | Changed command palette empty state from `"Create a workspace or project to get started."` to `"Create a workspace or project to populate quick navigation."`. |
| 17 | LOW | R-37 / R-31 | Fixed | Added root `DESIGN.md` declaring `Dial: ENERGY 1 / RHYTHM 2 / MOTION 1` and one-line rationale entries (mirrored in `docs/design/web-ui.md`). |
| 18 | LOW | R-06 / R-31 | Documented | Recorded brand/readability rationale for `Manrope Variable`, `Inter Variable`, and monospace in `DESIGN.md` and `docs/design/web-ui.md`. |
| 19 | LOW | R-11 | Fixed | Changed `[data-device-endpoint]` border-radius from `var(--radius-full)` to `var(--orrery-radius)` (`10px`). |

## Verification Evidence

- **Static checks:** `pnpm fix && pnpm check` passed (`render-statecharts.mjs --check` 13 diagrams, `spock fmt --check spec/`, `spock spec/` 115/115 passed, `oxfmt --check` 759 files, `oxlint --type-aware` 0 warnings / 0 errors on 662 files, `pnpm -r typecheck` passed).
- **Unit tests:** `pnpm --filter @orrery/web test` passed (**47/47 test files, 255/255 tests**, including `astryx-purity.test.ts` and `themes.test.ts`).
- **Build:** `pnpm --filter @orrery/web build` succeeded in `2.73s`.
- **Live isolated browser check** (`RUN_DIR=/tmp/orrery-verify/20261228-045539-1208822`, torn down cleanly afterward; zero remaining `orrery-verify-` containers):
  - `/setup`: Orbit pause button visible and toggled to Play; `prefers-reduced-motion: reduce` rendered `0` `<animateMotion>` elements and `0` toggles; horizontal overflow `false`; lab CLS `0.00427`, lab LCP `312 ms`.
  - `/` (signed-in desktop light & dark): `Hub` and `All` without `→`; `Agents`, `Projects`, `Admin` in sentence case; computed `cursor: pointer` on both `a[href]` and `button:not(:disabled)`; search palette opens with no `"get started"` copy; Dark radio sets `data-theme="dark"`.
  - `/settings/smtp` and `/history/installation`: rendered `Instance admin` headings cleanly with zero page errors and zero unexpected HTTP >=400 responses.
  - `/` (390x844 touch mobile): horizontal overflow `false`; mobile drawer footer appearance radios measure `44x44` px.
  - Note: automated `?` key check immediately after dismissing the search palette returned `shortcutsVisible: false` (needs a separate focused check if confirming hotkey handoff after Escape).
  - Console: only the expected signed-out `401` probe on `/setup`; `pageErrors: []`, `badHttp: []`.
  - Screenshots retained at `/tmp/orrery-verify/20261228-045539-1208822/evidence/{setup-desktop,home-light,home-dark,home-mobile}.png`.

## Final Delivery Gate Pass (Items #20, #21, #22)

- **#20 (R-09 eyebrow pills):** Removed remaining eyebrow `StatusPill` elements above `<h1>` on `apps/web/src/routes/device.tsx` (code-entry state), `setup.tsx`, `register.tsx`, `reset-password.tsx`, and `workspace-invitation.tsx` (folding `"as a member"` into the subtitle). Removed now-unused `StatusPill` imports in all five files.
- **#21 (R-02 em dashes):** Zero prose em dashes remain; documented `—` in `DESIGN.md` strictly as the tabular null/unreported-value placeholder specified in `docs/design/web-ui.md` and asserted by `ProjectTelemetryStrip.test.tsx`, `harness.test.tsx`, and `time.test.ts`.
- **#22 (R-35 live route & shortcut pass, `RUN_DIR=/tmp/orrery-verify/20261228-050104-1230871`):**
  - Static/unit/build rerun: `pnpm fix && pnpm check` passed (13 statecharts, 115/115 Spock models, `oxfmt` 759 files, `oxlint --type-aware` 0 warnings/0 errors on 662 files, `pnpm -r typecheck`), `@orrery/web` tests **47/47 files, 255/255 tests**, Vite build `2.69s`.
  - Live headless Chromium drove **16 routes** (`/setup`, `/register`, `/reset-password`, `/signin`, `/`, `/my-work`, `/inbox`, `/notifications`, `/device`, `/settings/smtp`, `/history/installation`, `/workspaces/$id`, `/workspaces/$id/review`, `/projects/$id`, `/board/$id`, `/issues/$id`): every route rendered its `<h1>` with `overflow: false` and `eyebrowPills: 0`.
  - Shortcut lifecycle: pressing `?` after `Escape` closed the search palette opened `Keyboard shortcuts` (`open: true`, `closedAfterEsc: true`), and the footer `[data-shortcuts-trigger]` button also opened it (`open: true`). The earlier Playwright failure was a selector mismatch (`aria-label` vs `aria-labelledby`), not a broken hotkey.
  - Errors: `pageErrors: []`; only expected signed-out `401 /api/auth/session` probes on `/register` and `/signin`.
