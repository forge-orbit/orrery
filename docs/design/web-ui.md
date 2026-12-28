# Orrery web UI

Orrery ships **Direction B** (`direction-b`) as its active Astryx theme, with the original
`orrery` theme retained solely as an internal rollback theme. The exported Direction B design
variables live in [`docs/design/direction-b/`](direction-b/tokens.css).

Direction B uses a monochrome Ink & Paper palette: white canvas (`#FFFFFF`) and warm stone
sidebar (`#F1F0EC`) in light mode, charcoal canvas (`#141416`) and near-black sidebar (`#09090A`)
in dark mode, with Ink (`#111113` / `#F2F2F4`) for primary actions, Teal (`#0A7469` / `#3FD0BC`)
for agent identity and activity, and Amber (`#8A4A06` / `#F7C26B` text on `#FEF6EA` / `#241B0D`
fill) for attention states. Headings use **Manrope Variable** (`--orrery-display`), body text
uses **Inter Variable** (`--orrery-sans`), and code uses the monospace stack (`--orrery-mono`).
Both families are declared in `directionBTheme.ts`'s `typography` and `tokens` so the `<1024px`
touch scale does not revert to the base theme's Figtree. Controls use `8px` radius
(`--radius-element`) and panels use `12px` (`--radius-container`). Elevation pairs light and dark
shadows per color stop via `light-dark(...)` for cards (`--orrery-shadow-card` → `--shadow-low`),
sheets (`--orrery-shadow-sheet` → `--shadow-med`), and overlays (`--orrery-shadow-overlay` →
`--shadow-high`). Dark and sheet shadow values are inferred and flagged for designer sign-off.
A state always has a text label, and links inside `@layer orrery-base` remain underlined so
monochrome links pass WCAG 1.4.1.

The [mark](../../assets/orrery-mark.svg) supplies the brand mark on account pages, in workspace
navigation, and as the favicon.

### Design dials and rationale

`Dial: ENERGY 1 / RHYTHM 2 / MOTION 1` (also linked from root [`DESIGN.md`](../../DESIGN.md)).

- **Typography:** Manrope Variable gives geometric clarity to balanced page headings; Inter Variable keeps 14px dense issue lists, tables, and comments legible across long sessions; monospace isolates keys, SHAs, and code. `[data-device-code-value]` adds `0.22em` tracking solely so 8-character `XXXX-XXXX` verification codes stay easy to compare with a terminal.
- **Icons:** Lucide icons match the pinned Astryx icon set's stroke weight for cohesive chrome across controls and navigation. The `Bot` glyph marks agent identity strictly as a fallback (or when no harness logo/monogram exists) so agents stay visually distinct from human avatars (`ADR-0013`). Checklists render accessible `CheckCircle2` / `Circle` icons rather than raw Unicode characters.
- **Elevation** uses a single border for stationary panels, `--orrery-shadow-card` for selected navigation and interactive cards, `--orrery-shadow-sheet` for menus and popovers, and `--orrery-shadow-overlay` for dialogs and drawers.
- **Ambient motion:** The access-cover `OrbitDiagram` reflects Orrery's mechanical-orrery brand mark solely on unauthenticated split access pages, subscribes live to `prefers-reduced-motion`, and exposes a pause/play button. Inside the authenticated app, transitions are limited to 120ms hover/focus feedback and board drag placement.

The appearance control offers **System**, **Light**, and **Dark**. System follows the device
setting and updates when it changes. The browser saves an explicit choice on that device.

## Responsive tables and navigation

Keep data tables in rows and columns, with headers visible. Let the built-in Astryx
scroll region handle horizontal overflow inside the panel. Avoid nested scroll wrappers.
Run metadata uses a two-column layout that wraps long identifiers.
Tables with three or more row actions (Registered agents, Workspace API keys, Webhooks, and
Workspace members) keep one primary button visible and collapse secondary and destructive actions
into an adaptive `MoreMenu` (popover on pointer, bottom sheet on touch) on every viewport so rows
never wrap onto two lines.

The active project uses the orange mark accent when idle. Teal indicates live agent activity.
Sidebar rows, header actions and single-line controls share a 32px minimum on fine pointers.
On coarse pointers, standalone controls render at 36px (`--orrery-control-size: 2.25rem`) with
Astryx's invisible neighbor-clamped 44px touch hit area; sidebar rows, tabs, editor tabs and
appearance buttons keep a 44px minimum. Navigation transitions respect reduced motion.

## Page layouts

- **Setup, sign-in, invitations, password recovery, and device enrollment** share the split
  Direction B account layout: a sticky dark ink cover panel with the brand-orange orbit diagram
  and a warm stone / near-black right surface framing the centered card. Forms use a single column
  and show errors beside the action. Setup requires the server's `BOOTSTRAP_SECRET` and the first
  administrator's credentials; email configuration happens after sign-in. Registration (`/register`)
  is strictly **invite-only** and requires an invitation token (never open self-signup). Password
  recovery uses a single-use reset link valid for 1 hour. Workspace invitations
  (`/workspace-invitation`) render `#318` preview summary counts (`projectCount`, `memberCount`,
  `activeAgentCount`) inside a recessed workspace card alongside explicit project grants and expiry.
  Device enrollment (`/device`) accepts and displays the backend's **8-character** `XXXX-XXXX`
  `UserCode` (never 12-character `ORRY-XXXX-XXXX`).
- **App shell and sidebar** use a `256px` (`16rem`) warm stone / near-black rail grouped into
  three visually distinct scopes:
  1. **Header & search:** `WorkspaceSwitcher` at the top (showing workspace kind and `#318`
     counts `projectCount`, `memberCount`, and `activeAgentCount`) and the `Search or jump to`
     trigger (`Cmd+K` / `Ctrl+K`) wired to `GET /api/workspaces/{workspaceId}/search` (`#315`).
  2. **Human-global:** `My work`, `Inbox`, `Review queue`, and `Notifications` with live count
     pills when non-zero (never silently filtered when switching workspaces).
  3. **Active workspace:** `Agents` (`Hub` shortcut + live sessions from `/api/my-work` with
     `AgentLogo` and `working` / `stopping` / `stuck` pills), `Projects` expandable tree (`Board`,
     `Issues`, `Knowledge`, and `Settings` for managers/owners, with an explicit active-agent
     count pill when agents are running), and `Workspace settings` / `Workspace overview`.
  4. **Installation admin:** `SMTP settings` and `Installation history` under a separated
     `Admin` heading (`System administrator` only).
  Active workspace resolution derives from the current route's owning workspace
  (workspace/project/board/issue/knowledge/trash/history routes), falling back to the
  last-selected workspace in `localStorage` and then the personal/first accessible workspace.
  The footer keeps the appearance picker, account profile link, and sign-out action reachable on
  desktop and in the mobile drawer. At heights up to 32rem the footer scrolls with the rail.
  Content regions use responsive `--gutter` inline padding and
  drop the outer padding when a route wraps itself in `PageFrame`.
- **Home and workspaces** (`/`) render inside `PageFrame width="detail"` as a responsive
  2-column card grid that stacks when each card would have less than 20rem. The active workspace card carries the ink border
  and teal `Active` pill; inactive cards show a `Switch` action. Each card displays `#318`
  summary counts (`projectCount`, `memberCount`, `activeAgentCount`), workspace kind
  (`Shared` / `Personal`), and role token (`Owner` / `Member` for shared workspaces), omitting
  workspace description text because the backend schema does not store one. Installation
  administration remains separated below for system administrators. Creation and invitation
  forms on Home and in workspaces open in centered dialogs (`OverlayDialog`).
- **Command palette (`Cmd+K` / `Ctrl+K`)** opens inside `OverlayDialog` with debounced
  access-filtered workspace search (`GET /api/workspaces/{workspaceId}/search`, zero client
  fan-out), instant quick actions and workspace/project jump targets when the query is empty,
  grouped results for projects, issues, knowledge entries, and workspace agents, arrow-key +
  `Enter` navigation (ignoring IME composition), and inline loading/empty/retryable-error states.
  Issue and project commands follow the current route and access level. Search matches local
  commands immediately. Touch users can step back from status and priority choices in the footer.
  Outside editors and overlays, `C` opens New issue in the active writable project or the first
  writable project in the workspace.
- **Projects** show issues and knowledge beneath the project heading. On desktop (`> 62rem`),
  keep the Board and history links (plus Trash for managers) at the same level beside `New issue`.
  On tablet and phone (`<= 62rem`), primary `+` creation buttons (`New issue`, `New project`,
  `New workspace`, `New entry`, `Register agent`, `Add webhook`) render as `28px` (`1.75rem`)
  visual `IconButton`s with expanded non-overlapping touch hit areas (`data-compact-trigger`), paired
  with ghost `MoreMenu` triggers (`popover` on pointer, `bottom-sheet` on touch). Pages with
  breadcrumbs place those compact actions on the single-line breadcrumb row (`hasCompactActions`),
  truncating earlier ancestors first with ellipsis so the immediate parent stays readable and the
  title and its badges keep the full viewport width below; pages without breadcrumbs and section
  headers pin them top-right beside the heading (`data-section-header-title`). On tablet
  (`> 40rem && <= 62rem`), Projects also keep `Board` visible beside `+`.
  The Issues tab refreshes every four seconds. Titles sit below metadata and actions at every
  width. Up to 76rem, a status selector and short labels (`All (N)`, `Priority`) keep the filter
  bar compact in one horizontally scrollable row (`data-filter-scroll`) beside the sidebar.
  Knowledge tag buttons and Trash scope buttons (placed below the Trash header) share the same
  single-row horizontal scroll strip.
  A compact Telemetry summary strip at the top of the **Activity** tab shows input/output tokens and reported cost
  sums (`—` when unreported), session coverage, send-backs, and retries with a `7d` / `30d` / `All`
  window selector.
  Project Settings place the **Agent intake** choice (`Stage in Backlog for triage` vs
  `Ready in Todo`) beside the Agent question fallback policy; issue filters also offer a
  **From agents** quick chip alongside the status scope chips for Backlog triage.
- **My work** uses `PageFrame width="reading"` with a summary subtitle and a project-picking
  "New issue" dialog. Open questions lead with a Focus Card for the soonest deadline showing
  the agent callout, duration-neutral countdown pill, warm attention **Plan B** box
  (`proposedFallback`), and inline answer composer when `canAnswer` is true (plus "Answer in
  Inbox" links on every question). **Assigned to me** frames dense hairline-divided rows inside
  one container with `Cross-workspace` context, `StatusPill`, `PriorityBadge`, and "Check work"
  / "Open issue" actions. **My active agent sessions** renders a responsive 2-column card grid
  (one column when two 20rem cards and the gap no longer fit) with `AgentBadge`, `PlanStepsList`, optional runner/branch/effort/
  disconnected metadata (collapsing cleanly for direct MCP sessions with null dispatch fields),
  and a teal "Watch live" link for runner-backed sessions. Unbacked pause/resume controls and
  duration telemetry are omitted; reported token/cost totals appear in the Session inspector and
  Live Session metadata.
- **Board** uses `PageFrame width="wide"` with workspace and project breadcrumbs, a
  `<Project> · Board` heading, `#318` summary counts (`open · in review · active agents`), and
  underline filter tabs (`All issues`, `From agents`, conditional `Needs input`, `Ready to claim`) beside
  compact assignee, priority, label, and search controls. Keep the six issue statuses in fixed
  order inside rounded recessed column wells with count pills, crisp cards (`key`,
  `PriorityBadge`, title, labels, live session status/branch/effort/disconnected metadata, teal
  `AgentBadge` pill, and human avatar), and a `+ New issue` footer row per column. "New issue"
  opens `/projects/$projectId/issues/new` while the session inspector stays in its `OverlayDrawer`.
  An open question links directly to the Inbox. Horizontal scroll stays strictly contained inside
  `[data-board]` on narrow screens. Dragging a card near the left or right edge of `[data-board]`
  auto-scrolls horizontally so cards can move directly from Backlog to Done in one gesture, and
  recomputes the drop target as columns scroll into view. On tablet and phone (`<= 62rem`), board
  search moves full-width above a single horizontally scrollable filter selector row.
- **Issue detail** places the description and subtasks card, dependencies/links, and comments &
  timeline card in the main column (`PageFrame width="wide"`) and the Properties and Session
  inspector cards in the right rail on desktop. On tablet and narrow screens the inspector stacks
  below the issue content so the description is immediately visible, destructive actions stay at
  the bottom of the page, and header actions keep one primary state button (`Send back` in review,
  otherwise `Close issue` / `Reopen issue`) beside an adaptive `MoreMenu` for the rest. Assignee is human-only (`ADR-0013`) and rendered distinctly from the
  active agent claim (`AgentBadge`). Keep the active agent, current step, plan progress and Studio
  link together in Session. Ask for the optional stop reason in the confirmation dialog. Idle
  issues show delegation when permitted. Keep past runner dispatches under History and full
  work session records under Session details. The session inspector renders structured
  `planSteps` (`#312`) with `PlanStepsList`, shows reported input/output token and cost telemetry
  when present (unreported fields stay hidden), and omits unbacked controls (session pause/resume,
  duration telemetry, `filesChanged`). When an issue is in `review`, **Send back** opens
  a centered `OverlayDialog` with a dirty-form discard guard that calls
  `POST /api/issues/{issueId}/send-back` (`#310`) and moves the issue back to **Todo**
  (`ADR-0005`). Keep session progress, run metadata, and activity distinct from issue comments.
- **Inbox** uses a wide frame with a question index and one detail pane. Below 46rem of
  available content width, open the detail in place of the index. Issue-filtered links go directly
  to the detail. Keep selection in the URL and unsent replies by question ID during navigation
  and polling. Previous/Next and K/J move through loaded questions. Group
  questions into **Needs an answer** and **Resolved**. Open questions lead with the agent callout,
  duration-neutral deadline pill (`formatDeadlineStatus`, `#313`), issue link, question text, warm
  attention **Plan B** box (`proposedFallback`), and inline answer composer (plus **Go with
  Plan B**) when `canAnswer` is true (`#309`). Resolved questions display the recorded answer,
  fallback outcome, and timestamp.
- **Notifications** uses `PageFrame width="reading"` with `Unread` / `All` filters, **Mark all
  read**, and day-grouped rounded cards (**Today**, **Earlier**) containing hairline-divided rows
  with semantic status dots (`needs_input`, `handoff`, `session_expired`, `issue_mentioned`),
  relative timestamps, and **Mark read** actions. Delivery copy reflects in-app and SMTP email
  only (no push alerts), linking to Account notification preferences (`#314`).
- **Live session** (`/live/$runnerId/$dispatchId`) uses `PageFrame width="wide"` with a 2-column
  layout (stacking on tablet and mobile). The main column renders structured `planSteps` (`#312`)
  with `PlanStepsList` above the **Live Activity & Stream** card (with filters, owner-gated raw
  output toggle, diagnostics, and inline Needs Input composer); the right rail shows a **Session
  Metadata** card (Agent, Model, Effort, Runner, Worktree branch, Lease, and reported token/cost
  telemetry when present) and stream-derived context.
  Unbacked controls (pause/resume, duration telemetry, session `filesChanged`, and runner
  `version`/`spoolPath`) are omitted.
- **New issue** (`/projects/$projectId/issues/new`) uses `PageFrame width="detail"` with top-right
  `Cancel` and `Create issue` actions and a 2-column card grid (Title and Markdown/attachments
  Description on the left; human-only Assignee, Status, Priority, Labels, Parent issue, and `Create
  more` in **Properties** on the right, stacking when the form is narrower than 42rem). Unbacked
  delegate-on-create and batch subtask checklists are omitted.
- **Review queue** (`/workspaces/$workspaceId/review`, with `/review` redirecting to the active
  workspace) pairs the list with a sticky inspector from 68rem viewport width and uses a drawer
  below that breakpoint. J/K and touch controls move between issues independently of bulk
  selection. Accept and send-back advance the inspector. The queue refreshes every four seconds
  and groups non-trashed issues in `review` into two cards:
  **Waiting on you · N** (teal
  `--orrery-agent` heading) and **Everyone else · N · oldest first** (muted heading). Selection is
  manual multi-select for the header **Accept selected (k)** all-or-nothing bulk accept action (no
  `"Accept all passing"` or `"CI passed"` badges). Each row includes a selection checkbox, issue
  key, priority badge, title link, labels, hand-off actor and assignee metadata with relative time,
  **Send back**, and single-row **Accept**. **Send back** opens a centered `OverlayDialog` with a
  dirty-form discard guard and required feedback comment that atomically comments and moves the
  issue back to **Todo** (`ADR-0005`), never "In Progress".
- **Overlays, dialogs, and keyboard shortcuts** use centered `OverlayDialog` surfaces
  (`--radius-page` / `16px`, `--orrery-shadow-overlay`) for focused creation and action forms, and
  edge-anchored `OverlayDrawer` panels (`--radius-container` / `12px`, `--orrery-shadow-overlay`)
  for inspectors such as the Board session preview. Popovers and menus share the `12px` surface
  with `--orrery-shadow-sheet`. Both overlay wrappers keep headers and footers pinned around a
  scrollable content region, rely on Astryx's top-most-layer `Escape` stack and trigger focus
  restoration, dismiss clean or read-only overlays immediately on `Escape`, and guard dirty forms
  with an inline discard confirmation bar rather than stacking a second modal. Global shortcuts are
  registered through `useAppShortcuts` (`apps/web/src/lib/shortcuts.ts`, backed by Astryx
  `useHotkeys`), which ignores IME composition (`isComposing` / `keyCode === 229`), never intercepts
  browser/OS chords (`Cmd/Ctrl+T/W/R/L/C/V/X/Z` plus `Shift+R`/`Shift+Z`) or `Alt`-modified text
  input, and suppresses single-key shortcuts (`?`, `J`/`K`/`A`/`S`, etc.) inside editable controls
  and open dialogs, menus, or listboxes. Pressing `?` (or clicking the sidebar footer's keyboard
  icon button) opens the centered **Keyboard shortcuts** `OverlayDialog` documenting `Cmd/Ctrl+K`,
  `?`, `Escape`, and command palette navigation.
- **Knowledge, history, and SMTP settings** use the same detail width, heading hierarchy, and
  form controls as project pages. On tablet and phone (`<= 62rem`), Knowledge entry headers keep
  `Edit` visible and collapse `Move to Trash` into a ghost `28px` `MoreMenu` (`data-compact-trigger`).
  Keep each history page's scope in the heading and retain its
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
