---
name: orrery-ui
description: Build, slice, extend or review Orrery web features in apps/web. Use for new pages, route tabs, sidebar destinations, forms, overlays, tables, component states and responsive design changes. Reuse Direction B and verify the rendered result against existing Orrery screens.
---

# Orrery UI

Make the new work feel native to the surrounding screen. Start from the nearest shipped
example and preserve its navigation, density and interaction patterns. Apply the parts
below that match the requested change. For a review-only request, report findings without editing.

## Start with the consumer

From the repository root, read [web instructions](../../../apps/web/AGENTS.md) and
[web UI design](../../../docs/design/web-ui.md). Check the actual sibling route, its loading
and error views, the shared primitive and the current theme. These take precedence over
older screenshots, generic Armillary examples and the baseline values below. Flag a conflict
instead of silently introducing another convention.

Identify the user task, primary action, permission boundaries and longest plausible content.
Capture the existing state before a change or the closest sibling for a new screen. For a
screenshot slice, map the visible regions to these components before writing JSX.

| Surface | Start here in apps/web/src | Preserve |
| --- | --- | --- |
| Account and authentication | routes/signin.tsx and routes/forgot-password.tsx | Shared cover, orange orbit, single-column form and inline errors |
| Personal work | routes/my-work.tsx and routes/inbox.tsx | Reading frame for My work; wide split frame for Inbox (46rem container breakpoint), summary and dense rows |
| Review queue | routes/workspaces.$workspaceId_.review.tsx and features/review-queue/ | Wide split frame with sticky inspector from 68rem (reading frame and drawer below), continuous J/K inspection |
| Workspace or project tab | routes/workspaces.$workspaceId.tsx and routes/projects.$projectId.tsx | One detail frame, shared header, URL tab and aligned panel |
| New issue or knowledge entry | routes/projects.$projectId_.issues.new.tsx and routes/projects.$projectId_.knowledge.new.tsx | Detail frame, usable editor height and a single Cancel action |
| Board, issue or live session | routes/board.$projectId.tsx and routes/issues.$issueId.tsx | Wide frame, usable main column, inspector stacks when space runs out |
| Dialog or drawer | lib/Overlay.tsx and lib/DialogActions.tsx | Shared dismissal, action order, focus return and inline discard confirmation |

Inspect the pinned Astryx catalog with `pnpm astryx search <query>` and
`pnpm astryx component <Name> --dense`. Follow the web instructions for Intent skills
when changing routing. Keep data and permission decisions in features. Put reusable
feature-neutral composition in lib. Avoid duplicating an existing primitive for a single route.

## Compose one consistent screen

- Use the existing shell and one PageFrame for the entire page. Inherit the frame for a tab.
  Reading caps inner content at 47.5rem, detail at 60rem, wide fills the sheet. Reuse the
  horizontal gutter and vertical gap in loading, empty, error and populated views.
- Use PageHeader for breadcrumbs, title, status, subtitle and actions. Let long titles wrap
  and align actions at the top. Give a tabbed page one full-width divider from TabList.
  Keep the tab strip inside `data-tab-bar-scroll` and align its edges with the panel.
- Use the active theme in `apps/web/src/themes/direction-b/directionBTheme.ts` and the
  layout rules in `apps/web/src/orrery.css`. Change tokens at their source and regenerate
  theme outputs using the web instructions. Check other consumers of shared changes.
- Use ink for primary actions, orange for brand identity, teal for live agents and amber
  for attention. Pair states with text. Keep pressed controls legible on hover in both modes.
  Use the existing display, body and code type roles, panel radii and elevation.
- Compare standalone buttons, action links, selectors, search and single-line inputs by
  their rendered height. Follow `--orrery-control-size` (2rem fine pointer, 2.25rem coarse).
  Sidebar navigation rows keep a relaxed 2.25rem (`36px`) minimum height with natural section
  gaps across both desktop and touch viewports, paired with a bordered footer and 1.75rem square
  `AppearancePicker` controls; tabs keep a 2.75rem coarse minimum. Keep icon-only buttons square.
  Treat embedded tools and badges separately. Allow content to grow at high zoom.
- Account for the 16rem sidebar when choosing responsive breakpoints on page content (prefer
  container queries like Inbox at 46rem, or raise viewport queries like IssueFilterBar at 60rem).
  Keep project issue rows in the two-row layout across all widths so multi-label issues wrap
  below the title instead of compressing it.
- Mount dialogs triggered from the mobile sidebar drawer (like `SearchPalette`) in `RootLayout`
  and call `closeMobileNav()` before opening so they never render behind the drawer dialog.
  Opt any in-page `<aside>` inspector out of the `[data-app-layout] aside` sidebar width rule.
- Use Astryx Table with visible headers and one built-in horizontal scroll region.
  Keep identity first and actions last. Test long email addresses and the last action by
  actually scrolling. Keep page scroll independent. Small metadata pairs can wrap.
- Use LoadingRows, EmptyState and FeedbackBanner where applicable. Explain missing access
  and failed saves. Preserve entered values on failure. Avoid duplicate actions inside overlays.

## Test the transitions

For a new tab, validate the URL search value and derive the active panel from it. Check
direct entry, sibling links, refresh, Back and Forward, invalid tabs and permission changes.
Check that sidebar selection follows the destination, including navigation from issue detail.
Workspace switching must dismiss mobile navigation and use the shell's workspace resolver.

For editing or live updates, bind drafts to stable resource IDs. Polling, reordering or a
status change must never redirect a draft or silently erase it. Exercise external edits,
resolution, retries and double submission. After a mutation check affected lists, detail,
counts, review queue and filtered ready-work results without refreshing the browser.

## Verify the rendered result

Use the [verification skill](../verify-orrery/SKILL.md) for an isolated build and fixtures.
For changes to busy lists, editors, motion, navigation or live updates, also use
[orrery-performance](../orrery-performance/SKILL.md) to compare interaction timing.
Check the changed view and adjacent tabs at 320, 390, 820 and 1440 CSS pixels. Include both
pointer types at tablet width. For shared changes sample each affected surface. For an
all-pages audit enumerate routes, conditional tabs, roles and dialogs before claiming coverage.

Use [capture.mjs](scripts/capture.mjs) with a verification run directory, app-relative URL,
a visible selector unique to the intended state and a short evidence name. Quote query strings.
Pass an optional fifth argument selecting equivalent standalone actions to measure.

```sh
node .agents/skills/orrery-ui/scripts/capture.mjs "$RUN_DIR" /signin '#signin-email' signin 'button[type="submit"]'
```

For a signed-in fixture created by runner-verify, set `ORRERY_UI_ADMIN=1` to use that run's
admin.jar (never overwrite `$RUN_DIR/env`, which `orrery-verify.sh` owns). Pass selectors that
match standalone actions only—raw `input` matches Astryx's 20px inner field, and broad
`main button` catches embedded 28px markdown toolbar buttons and hidden 0px file inputs.
Keep captures local. Inspect the PNGs and JSON in the run's evidence folder.
An absent target, page overflow or mismatched selected control fails the run. This tool samples
layouts. Separately exercise keyboard navigation, focus, touch scrolling, zoom, reduced
motion, system theme changes and relevant interactions. Check long names, missing data and
permission-restricted states. Compare screenshots at the same width, theme and data.

Add durable regressions in tests/e2e/*.spec.ts for observable failures. Follow
[projects.spec.ts](../../../tests/e2e/projects.spec.ts) for control heights and scroll checks.
Run `pnpm --filter @orrery/web test`, affected Playwright specs, `pnpm check` and
`pnpm astryx doctor --built "$RUN_DIR/web-dist"` against the fresh build. Clean up fixtures.
Report what changed, why, what was verified and any untested states. Release actions require
a separate request.
