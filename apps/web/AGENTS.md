# AGENTS

<!-- intent-skills:start -->
## Web router skill loading

The repository installs only `@tanstack/*` web router skills through Intent, so this step applies
to web routing work under `apps/web/`. If Intent is unavailable, report the missing dependency
instead of downloading a replacement.
Before editing web router files for a substantial task:
- Run `pnpm exec intent list` from the workspace root to see available local skills.
- If a listed skill matches the task, run `pnpm exec intent load <package>#<skill>` before changing files.
- Use the loaded `SKILL.md` guidance while making the change.
- Multiple matches: prefer the most specific local skill for the package or concern you are changing;
  load additional skills only when the task spans multiple concerns.
<!-- intent-skills:end -->

Read the [Orrery web UI design](../../docs/design/web-ui.md) before changing web layouts or
colors. Run Astryx commands from the repository root with `pnpm astryx <cmd>` (the root script
filters to `@orrery/web`; `pnpm exec astryx` fails from the repository root).

Use the component reference that ships with the pinned CLI. Preserve native form constraints
and route behavior when adopting Astryx controls. Edit
`src/themes/direction-b/directionBTheme.ts` to change active Direction B theme tokens and rebuild
with `pnpm astryx theme build src/themes/direction-b/directionBTheme.ts`. Keep `localTokens` key
parity with the internal rollback theme `src/themes/orrery/orreryTheme.ts` (enforced by
`src/themes/themes.test.ts`). Do not add a user-facing theme picker.

- Zero `className=`, `style={`, raw layout/text/list HTML tags, or literal `<svg>` JSX in
  `apps/web/src/{lib,routes,features}` (enforced by `src/astryx-purity.test.ts` and
  `pnpm astryx doctor --built`).
- Pass string values to `data-*` attributes on Astryx components (`data-foo=""` or
  `data-count={String(n)}`), never bare boolean `data-foo`.
- Pass rendered `<Icon icon="..." />` elements (not bare string `icon="..."`) to `Button` and
  `IconButton` `icon` props.
- Inside `toast({ endContent })`, use a `Button` calling `navigate(...)` for internal routes —
  never raw `Link` from `@astryxdesign/core/Link`, because `<ToastViewport>` mounts outside
  `<LinkProvider>` and would trigger a full-page reload.

<!-- ASTRYX:START -->
Astryx v0.7.16 · 174 components
CLI: run every command as `pnpm astryx <cmd>` (shown below as `astryx ...`).

SETUP (once, in app entry e.g. main.tsx) — without these, components render unstyled:
  import "@astryxdesign/core/reset.css";
  import "@astryxdesign/core/astryx.css";

WORKFLOW — start every page from a template, never from scratch:
1. `astryx build "<idea>"` — names the template to scaffold from and the parts it lacks.
2. `astryx template <name> <path>` — scaffold it; keep its frame, gap and padding; replace the content.
3. `astryx template <Block>` for parts it lacks; `astryx component <Name>` to read props before using one.
Changing an existing page? Keep it: skip step 2 and add blocks/components inside its sections.
Before you deliver a build, run `astryx doctor --built <dir>`; don't deliver it if it fails.

RULES:
- No <div> — components handle all layout and spacing.
- Read `astryx docs layout` before changing a template's frame.
- Dense data = rows (Table, List/Item), not Card-wrapped lists. Badge = counts only.
- Style with component props first, then tokens (var(--color-*|--spacing-*|--radius-*)). No raw hex/px. No StyleX/Tailwind compiler here — don't use xstyle/utility classes directly. Some templates use StyleX and need a compiler plugin; see `astryx docs styling-overview`.
- THEMES: palettes and custom colors go through the theme, never :root overrides. To make or change a theme (colors, fonts, corners, spacing, a look from a picture), prefer the experimental theme editor over hand-written theme files: `astryx experimental theme editor new <name> --like neutral`, then `editor set <name> <thing> <value>` or `editor how "<what you want>"`; wire it with `astryx theme add <name>`; after each change look at it with `astryx experimental theme editor show <name> --png` and open the PNGs it writes (changes nothing in the app); a theme change is not done until you have looked at the pictures. In code, extend an imported theme to customize it; `theme eject <slug>` only forks source. See `astryx docs theme`.
- SELF-CHECK: re-read the file; replace any raw <div>/<span>, imported .css/@apply, or hardcoded #hex/px with the component or a token.

`astryx help` lists every command. Key ones beyond the workflow:
  search "<query>"   find any component / hook / doc / template
  discover <words>   integrations you could add
  docs <topic>       getting-started, principles, tokens, theme … (`astryx docs` lists all)
  docs cli           commands and API reference
  docs authoring     build an integration package, and every field it holds
  upgrade --from <old version> --apply   run after a dependency bump
<!-- ASTRYX:END -->
