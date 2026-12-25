# Orrery web UI

Orrery ships **Direction B** (`direction-b`) as its active Astryx theme, with the original
`orrery` theme retained solely as an internal rollback theme. The exported Direction B design
variables live in [`docs/design/direction-b/`](direction-b/tokens.css).

Direction B uses a monochrome Ink & Paper palette: white canvas (`#FFFFFF`) and warm stone
sidebar (`#F1F0EC`) in light mode, charcoal canvas (`#141416`) and near-black sidebar (`#09090A`)
in dark mode, with Ink (`#111113` / `#F2F2F4`) for primary actions, Teal (`#0B7A6F` / `#3FD0BC`)
for agent identity and activity, and Amber (`#8A4A06` / `#F7C26B` text on `#FEF6EA` / `#241B0D`
fill) for attention states. Headings use **Manrope Variable** (`--orrery-display`), body text
uses **Inter Variable** (`--orrery-sans`), and code uses the monospace stack (`--orrery-mono`).
Both families are declared in `directionBTheme.ts`'s `typography` and `tokens` so the `<1024px`
touch scale does not revert to the base theme's Figtree. Controls use `10px` radius
(`--radius-element`) and panels use `16px` (`--radius-container`). Elevation pairs light and dark
shadows per color stop via `light-dark(...)` for cards (`--orrery-shadow-card` → `--shadow-low`),
sheets (`--orrery-shadow-sheet` → `--shadow-med`), and overlays (`--orrery-shadow-overlay` →
`--shadow-high`). Dark and sheet shadow values are inferred and flagged for designer sign-off.
A state always has a text label, and links inside `@layer orrery-base` remain underlined so
monochrome links pass WCAG 1.4.1.

The [mark](../../assets/orrery-mark.svg) supplies the brand mark on account pages, in workspace
navigation, and as the favicon.

The appearance control offers **System**, **Light**, and **Dark**. System follows the device
setting and updates when it changes. The browser saves an explicit choice on that device.

## Page layouts

- **Setup, sign-in, invitations, and password recovery** share the account layout. Use a single
  column for each form and show the error beside the action. Setup asks for the server's setup
  secret and the first administrator's credentials. Email configuration happens after sign-in.
- **Home and workspaces** show the workspaces and projects the current human can access. Group
  member management, invitations, agents, API keys, and runs under their own headings. Keep the
  distinction between installation authority and workspace permissions visible. Creation and
  invitation forms on Home open in centered dialogs (`OverlayDialog`).
- **Projects** show issues and knowledge beneath the project heading. Keep the Board and history
  links at the same level. Show settings and access controls according to the user's project level.
- **Board** uses a simple page heading with workspace and project links in the breadcrumb. Keep
  the six issue statuses in fixed order when filtering for issues that need input or are ready
  to claim. "New issue" opens the dedicated `/projects/$projectId/issues/new` page while the
  session inspector stays in its board drawer. An open question links directly to the Inbox.
  On narrow screens the board scrolls horizontally within the page.
- **Issue detail** places the description and discussion in the main column and the session
  inspector alongside them. On narrow screens the inspector stacks below the issue content so
  the description is immediately visible and destructive actions stay at the bottom of the page.
  Keep session progress, run metadata, and activity distinct from issue comments.
- **Inbox** groups questions into **Needs an answer** and **Resolved**. The question shows its
  issue, the agent when known, the deadline, the proposed fallback, and the recorded resolution.
  The same question in an issue's session inspector leads back to the filtered Inbox.
- **Review queue** (`/workspaces/$workspaceId/review`, with `/review` redirecting to the active
  workspace) groups non-trashed issues in `review` into two cards: **Waiting on you · N** (teal
  `--orrery-agent` heading) and **Everyone else · N · oldest first** (muted heading). Selection is
  manual multi-select for the header **Accept selected (k)** all-or-nothing bulk accept action (no
  `"Accept all passing"` or `"CI passed"` badges). Each row includes a selection checkbox, issue
  key, priority badge, title link, labels, hand-off actor and assignee metadata with relative time,
  **Send back**, and single-row **Accept**. **Send back** opens a centered `OverlayDialog` with a
  dirty-form discard guard and required feedback comment that atomically comments and moves the
  issue back to **Todo** (`ADR-0005`), never "In Progress".
- **Overlays and dialogs** use centered `OverlayDialog` surfaces (`--radius-page` / `24px`,
  `--orrery-shadow-overlay`) for focused creation and action forms, and edge-anchored
  `OverlayDrawer` panels (`--radius-container` / `16px`, `--orrery-shadow-overlay`) for
  inspectors such as the Board session preview. Popovers and menus share the `16px` surface with
  `--orrery-shadow-sheet`. Both overlay wrappers keep headers and footers pinned around a
  scrollable content region, rely on Astryx's top-most-layer `Escape` stack and trigger focus
  restoration, dismiss clean or read-only overlays immediately on `Escape`, and guard dirty forms
  with an inline discard confirmation bar rather than stacking a second modal.
- **Knowledge, history, and SMTP settings** use the same reading width, heading hierarchy, and
  form controls as project pages. Keep each history page's scope in the heading and retain its
  back link. Group SMTP configuration, test delivery, and verification by purpose.

## Build and update the theme

The Orrery theme extends Astryx Neutral. The installed Astryx CLI supplies the component and
theme references for the version used by the web app. Read the relevant reference before
adopting a control. For example, from the repository root run
`pnpm astryx component TextInput`. Use Astryx for controls and shared
surfaces. Keep native form submission and validation, and use the shared link for client-side
navigation.

Change Direction B palette, type, radius, or shadow tokens in
[`directionBTheme.ts`](../../apps/web/src/themes/direction-b/directionBTheme.ts), then run
`pnpm astryx theme build src/themes/direction-b/directionBTheme.ts`. Keep `localTokens` key parity
with the rollback theme [`orreryTheme.ts`](../../apps/web/src/themes/orrery/orreryTheme.ts)
(rebuilt with `pnpm astryx theme build src/themes/orrery/orreryTheme.ts`), enforced by
`apps/web/src/themes/themes.test.ts`.
The generated app module [`astryx-themes.ts`](../../apps/web/src/astryx-themes.ts) registers both
themes and selects `direction-b` as the default (matching `data-astryx-theme="direction-b"` in
`apps/web/index.html`). Its CSS, the Astryx reset and component styles, and the packaged font
files ship with the web app.
Use [Astryx's theme guide](https://astryx.atmeta.com/docs/theme) to change how the app loads themes.
