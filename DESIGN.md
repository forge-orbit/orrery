# Orrery Design System

> **Status:** Living reference for Orrery's shipped **Direction B** (`direction-b`) theme on
> `@astryxdesign/core`. **Armillary** is still in progress; until it ships, this document is the
> source of truth for building and reviewing Orrery UI.
>
> Companion docs: [`docs/design/web-ui.md`](docs/design/web-ui.md) (per-route layouts),
> [`docs/design/direction-b/`](docs/design/direction-b/tokens.css) (exported tokens),
> [`apps/web/AGENTS.md`](apps/web/AGENTS.md) (engineering conventions), and
> [`apps/web/src/themes/direction-b/directionBTheme.ts`](apps/web/src/themes/direction-b/directionBTheme.ts)
> (live theme definition).

## Dials & decision rationale

`Dial: ENERGY 1 / RHYTHM 2 / MOTION 1`

- **ENERGY 1 (Calm):** Monochrome Ink & Paper canvas for long-duration issue triage, review queues, and agent supervision without visual fatigue.
- **RHYTHM 2 (Balanced):** Consistent dense row lists and hairline-divided tables paired with distinct split/rail workspaces on Board, Issue detail, Inbox, and Live session views.
- **MOTION 1 (Restrained):** Hover/focus transitions (120ms ease) and board drag feedback only, gated by `prefers-reduced-motion`. The single ambient element is the access-cover `OrbitDiagram` representing Orrery's name, which respects live reduced-motion changes and includes a pause/play control.

One-line rationale (R-31):

- **Color (`Ink & Paper` + `Teal` + `Amber`):** High-contrast neutral ink keeps human work calm while reserving teal strictly for live agent identity/activity and amber strictly for attention/Plan B states.
- **Typography (`Manrope Variable` / `Inter Variable` / mono):** Manrope gives geometric clarity to balanced page titles and headings, Inter keeps 14px dense tables and issue bodies legible at high information density, and the system monospace stack separates issue keys, SHAs, and code (`0.22em` tracking on `[data-device-code-value]` separates 8-character `XXXX-XXXX` verification codes for manual matching).
- **Icons (`lucide-react` + `Bot`):** Orrery adopts the pinned Astryx icon system's `lucide-react` stroke set so navigation, controls, and status pills share uniform 1.5px geometry; `Bot` is used strictly as the fallback glyph when an agent harness has no brand logo or monogram, separating AI agents visually from human initials/avatars (ADR-0013). Checklists render accessible `CheckCircle2` / `Circle` icons rather than raw Unicode characters.
- **Radius** steps from 8px on controls to 12px on panels and 16px on dialogs so nested controls fit comfortably inside their containers.
- **Elevation** follows interaction. A single border groups stationary content. A small shadow picks out selected navigation and interactive cards. Larger shadows separate menus and dialogs from the page underneath.
- **Ambient motion (`OrbitDiagram`):** Appears only on unauthenticated access split covers to illustrate Orrery's mechanical-orrery brand motif; never runs inside the workspace app and ships with live `prefers-reduced-motion` subscription plus a pause/play button.
- **Copy punctuation:** Prose, titles, and banners avoid em dashes; the `—` glyph is reserved strictly as the tabular null/unreported-value placeholder specified in `docs/design/web-ui.md` and enforced by `ProjectTelemetryStrip.test.tsx`, `harness.test.tsx`, and `time.test.ts`.

## 1. Visual language: Ink & Paper

Direction B is a calm, monochrome workspace palette with restrained semantic accents. Always pair
color with text so states never rely on color alone (WCAG 1.4.1).

| Role | Token | Light | Dark | Use |
| --- | --- | --- | --- | --- |
| Brand orange | `--orrery-orange` | `#f2561d` | `#f2561d` | Brand mark, idle active project accent |
| Canvas | `--orrery-canvas` | `#ffffff` | `#141416` | Page background, input fill |
| Surface | `--orrery-surface` | `#ffffff` | `#19191c` | Cards, popovers, sheets |
| Recessed | `--orrery-recessed` | `#f4f4f5` | `#212125` | Wells, disabled controls, muted chips |
| Sidebar | `--orrery-sidebar` | `#f1f0ec` | `#09090a` | App navigation rail |
| Text | `--orrery-text` | `#111113` | `#f2f2f4` | Primary text |
| Muted text | `--orrery-muted` | `#60606b` | `#aeafb9` | Supporting copy, metadata |
| Border | `--orrery-border` | `#e1e1dd` | `#343439` | Dividers, card edges |
| Control border | `--orrery-control-border` | `#8a8a95` | `#6b6b77` | Inputs, selectors, buttons |
| Primary action (Ink) | `--orrery-accent` | `#111113` | `#f2f2f4` | Primary buttons, focus ring |
| On accent | `--orrery-on-accent` | `#ffffff` | `#0b0b0d` | Text on Ink buttons |
| Agent activity (Teal) | `--orrery-agent` / `--orrery-agent-fill` | `#0a7469` / `#e6f4f1` | `#3fd0bc` / `#0f2a27` | Live agents, `Hub`, agent monograms |
| Attention (Amber) | `--orrery-attention-text` / `--orrery-attention-fill` / `--orrery-attention-line` | `#8a4a06` / `#fef6ea` / `#c2670a` | `#f7c26b` / `#241b0d` / `#f5a524` | Warnings, skipped checks, outdated state, Plan B |
| Error | `--orrery-error` / `--orrery-error-fill` | `#b42318` / `#fdecea` | `#f97066` / `#2b1513` | Errors, destructive confirmations |
| Success | `--orrery-success` / `--orrery-success-fill` | `#067647` / `#e7f6ee` | `#4ade9b` / `#0f2a1b` | Ready, Passed, Confirmed, Current |

Change colors at their source in `directionBTheme.ts`; never hardcode hex values in feature TSX.

## 2. Typography

Defined in **both** `typography` and `tokens` inside `directionBTheme.ts` so the `<1024px` touch
type scale never reverts to the base theme's Figtree.

| Role | Token | Family |
| --- | --- | --- |
| Display / headings | `--orrery-display` | `Manrope Variable`, Manrope, system-ui, sans-serif |
| Body / UI | `--orrery-sans` | `Inter Variable`, Inter, system-ui, sans-serif |
| Code / SHAs / IDs | `--orrery-mono` | `ui-monospace`, `"SFMono-Regular"`, Consolas, monospace |

- Full commit SHAs (`40` chars), catalog revisions (`64` chars), and UUIDs use `type="code"` and
  must wrap cleanly inside narrow containers (`overflow-wrap: anywhere`).
- Links inside `@layer orrery-base` remain underlined for contrast/affordance on monochrome UI.
- Section and group labels use sentence case (no wide-tracked uppercase labels or eyebrow pills
  above `<h1>`).

## 3. Radii & elevation

| Surface | Token | Value |
| --- | --- | --- |
| Inner row / option | `--radius-inner` | `6px` |
| Controls (buttons, inputs, selectors, endpoint chips) | `--orrery-radius` (`--radius-element`) | `8px` |
| Panels (cards, popovers, drawers) | `--orrery-panel-radius` (`--radius-container`) | `12px` |
| Dialogs | `--radius-page` | `16px` |

Elevation pairs light/dark shadow stops via `light-dark(...)`:

- Interactive cards and selection: `--orrery-shadow-card` → `--shadow-low`
- Sheets / popovers: `--orrery-shadow-sheet` → `--shadow-med`
- Overlays / dialogs: `--orrery-shadow-overlay` → `--shadow-high`

## 4. Sizing & alignment

- **Standalone controls** (buttons, selectors, search, single-line inputs) follow
  `--orrery-control-size`:
  - Fine pointer (desktop): `2rem` (`32px`)
  - Coarse pointer (touch): `2.25rem` (`36px`) visual height, with Astryx's built-in
    neighbor-clamped invisible `44px` touch hit area (`useTouchHitArea`)
- **Sidebar rows** stay at `32px` on fine pointers and `44px` on touch to keep expanded projects
  and drawer actions comfortable to tap. Project names and destinations use 14px body text.
  Supporting metadata and issue keys use 12px. At heights up to 32rem the whole rail scrolls, so
  pinned controls leave room for navigation.
- **Tabs** have a 36px minimum for space around the underline and a 44px touch minimum.
  Appearance buttons use `--orrery-segment-size` (28px square, 44px on touch) in every location.
- **Vertical centering inside `Item` rows:** When a rule gives a sidebar `<a>` column a
  `min-block-size` taller than a single line of text, set `justify-content: center` on that flex
  column (see `[data-sidebar-agent-row] > a` in `apps/web/src/orrery.css`) so the label aligns with
  leading avatars and trailing pills.
- **Embedded controls & badges** (markdown toolbar buttons, compact tokens, status pills) keep
  their own compact scale; do not force them to `--orrery-control-size`.

## 5. Layout frames & breakpoints

Use one `PageFrame` per route and inherit it for tabs:

| Frame | Max width | Used by |
| --- | --- | --- |
| `reading` | `47.5rem` | My work, Notifications, narrow Review queue |
| `detail` | `60rem` | Home, Workspace/Project tabs, New issue, New knowledge |
| `wide` | `100%` | Board, Issue detail, Inbox, Review queue (split), Live Studio |

Responsive breakpoints account for the `16rem` (`256px`) desktop sidebar:

- **Review queue:** split frame + sticky inspector at `min-width: 68rem`; single-column reading
  frame + drawer below.
- **Inbox:** container query at `46rem` of content width.
- **Project issue rows:** keep the two-row layout so multi-label issues wrap below the title rather
  than compressing it.
- **Workspace, project and agent grids** fit two 20rem columns plus the gap when space permits.
  Paired fields stack when each field would have less than 17rem.
- **Mobile navigation:** mount dialogs opened from the mobile drawer (such as `SearchPalette`) in
  `RootLayout` and call `closeMobileNav()` before opening.
- **In-page `<aside>` inspectors:** opt out of the `[data-app-layout] aside` sidebar width rule.
- **Required viewports for visual checks:** `320px`, `390px`, `820px`, and `1440px` CSS pixels,
  plus light and dark modes and coarse pointers.

## 6. Shared primitives & overlays

Always inspect Astryx components before writing JSX:
`pnpm astryx search <query>` / `pnpm astryx component <Name> --dense`.

| Concern | Use |
| --- | --- |
| Page header & breadcrumbs | `PageHeader` (let long titles wrap; top-align actions) |
| Tabs | `TabList` with one full-width divider inside `data-tab-bar-scroll` |
| Dialogs & drawers | `OverlayDialog` / `OverlayDrawer` (`apps/web/src/lib/Overlay.tsx`) |
| Dialog footer actions | `OverlayDialogActions` (`apps/web/src/lib/DialogActions.tsx`; stacks on narrow screens) |
| Feedback & warnings | `FeedbackBanner` (inline, dismissible/persistent as appropriate) |
| Loading / empty states | `LoadingRows`, `EmptyState` |
| Status & priority | `StatusPill`, `PriorityBadge`, `Token` (muted pills keep `--orrery-border` and lift to `--orrery-canvas` on hovered/selected `DenseRow`s) |
| Dense rows | `DenseRowList`, `DenseRow` (`align="start"` default with descriptions; `align="center"` for two-line rows with pills and action buttons) |
| Agent identity | `AgentLogo`, `AgentBadge` |
| Deep-link targets | `HashAnchorTarget` (`tabIndex={-1}`, moves focus with `preventScroll: true`) |
| Character counters | Render below `TextArea` with `supporting` text so it never overlaps typed content |

## 7. Decision & safety UI patterns (delegated review & destructive actions)

Any surface that advises a human or cancels/destroys work must answer three questions at the point
of action:

1. **What am I authorizing?** Group confirmations into labeled sections (**Issue and comparison**,
   **Reviewer**, **Execution**, **Restrictions**), preserve full IDs/SHAs, and freeze the exact
   selection when the dialog opens.
2. **What evidence can I trust?** Lead reports with **Coverage gaps** and **Reviewer findings**
   before **Runner-observed checks**; tuck immutable snapshots into a `Collapsible`. Carry
   freshness labels (`Current`, `Outdated`, `Historical` + reason) into every report, finding anchor,
   picker, and queue inspector. Distinguish **Previously confirmed** from active confirmations.
3. **What happens if I act now?** Use explicit button verbs when an action cancels active work
   (e.g. `Move and cancel review`, `Accept and cancel review`, `Send back and cancel review`), list
   affected issues, and keep active-session warnings free of unrelated stale-selection noise.

## 8. Accessibility, motion & performance

- No `useEffect` for data fetching (use TanStack Query); lint enforces this.
- Keep base `cursor: pointer` / `cursor: not-allowed` in `@layer orrery-base` (`orrery.css`) and
  use native links/buttons rather than clickable row containers.
- Keep keyboard navigation (`J`/`K`, `Enter`, `Cmd+K`/`Ctrl+K`, `?`, `Escape`) working while
  ignoring IME composition and editable controls.
- Give repeated row/card links issue- or reviewer-specific `aria-label`s.
- Use `role="status"` / `role="alert"` sparingly for meaningful async transitions, never every poll.
- Respect `prefers-reduced-motion` for transitions and provide a pause/play toggle for the
  access-cover `OrbitDiagram`.
- Provide explicit `width` / `height` on fixed-size `<img>` elements (`AgentLogo`) and
  `max-inline-size: 100%; block-size: auto;` on markdown attachment images.
- Use neutral, non-blaming wording in activity logs (e.g. `"had a failed review attempt"`,
  `"had an expired review attempt"`).

## 9. Verification checklist before shipping UI changes

1. `pnpm check` (statecharts, Spock, `oxfmt`, `oxlint --type-aware`, `typecheck`).
2. Targeted `pnpm --filter @orrery/web test` and relevant Playwright specs.
3. Live visual captures at `320px`, `390px`, `820px`, and `1440px` (light + dark mode) via
   `.agents/skills/verify-orrery/SKILL.md` and `.agents/skills/orrery-ui/scripts/capture.mjs`.
4. Confirm zero horizontal overflow, clean wrapping of long SHAs/IDs, aligned icon/label/pill rows,
   and `pnpm astryx doctor --built "$RUN_DIR/web-dist"`.
