# Local agent runner

`orrery-runner` lets you delegate Orrery issues directly to a local ACP-compatible coding agent
(such as OpenCode) on your own machine — behind NAT, with no inbound ports and no long-lived
workspace API key stored on disk.

Each accepted dispatch runs in an isolated `git worktree` with a short-lived, single-issue
`Dispatch token` (`orr_dt_...`), streams structured ACP events to **Live Session Studio**, and
parks cleanly when the agent asks a **Needs input** question so you can answer inline and resume
the same local session.

> Prefer to drive your agent directly from your terminal (Claude Code, Codex CLI, or Cursor) without
> board-initiated delegation? See [Connect an agent](./connect-agent.md).

## Prerequisites

- **Node.js 26+** (matching `.node-version`).
- A local **git** checkout of the repository for the project you want to work on.
- An **ACP (Agent Client Protocol)** stdio harness installed on your machine. By default,
  `orrery-runner` spawns `opencode acp`; you can point it at any ACP-compatible harness with
  `--acp-command` / `--acp-arg` (or `ORRERY_ACP_COMMAND` / `ORRERY_ACP_ARGS`).
- At least one **Agent** owned by your Orrery account, and **Contribute** (or **Manage**) access to
  the target project.

## Install

Requires **Node.js 26+**.

```sh
npm install -g @forge-orbit/orrery-runner
```

Or run it without installing:

```sh
npx @forge-orbit/orrery-runner --help
```

Check the installed version at any time (no enrollment needed):

```sh
orrery-runner --version
```

Developing Orrery itself? Run the CLI from this repository instead:

```sh
pnpm --filter @forge-orbit/orrery-runner start -- <command> [options]
```

(When installed as a package binary, invoke `orrery-runner <command> [options]` directly.)

## 1. Enroll your machine (`login`)

Enroll your machine once as an installation-wide **Runner host** using browser device-code login:

```sh
orrery-runner login --server https://orrery.example.com
```

1. The CLI prints a verification URL (`/device?code=XXXX-XXXX`) and a one-time user code.
2. Open the URL in a signed-in Orrery browser session and approve the host.
3. The CLI exchanges the verifier-bound device code for a host credential (`orr_rh_...`) and saves
   it with `0600` permissions at `~/.local/share/orrery/runner-credential.json` (honoring
   `XDG_DATA_HOME`, override with `ORRERY_RUNNER_DATA_DIR`). Existing enrollments in
   `~/.config/orrery/runner-credential.json` are read transparently on upgrade and cleaned up on
   the next login.

Verify the stored enrollment at any time:

```sh
orrery-runner status
```

No long-lived workspace API key (`orr_ak_...`) is written to your machine. Every workspace and
project check runs live against Postgres on each request.

> **Single enrollment per Runner host.** `runner-credential.json` holds one active installation at
> a time. `login --server <other>` replaces the stored credential (warning with the previous
> host name and server); revoke the old Runner host in Orrery if it is no longer used. The
> enrolled installation URL is authoritative afterwards: `start`, `work`, and `init` fail fast
> if the effective server assertion (`--server`, or `ORRERY_URL` when `--server` is omitted)
> points anywhere else, so the host credential can never leak to the wrong origin.

## 2. Run modes

### Persistent project runner (`start`)

Bind a Runner process to one workspace, one project, and one local git checkout. From your
repository, the zero-flag flow is:

```sh
cd /path/to/repo
orrery-runner init    # interactive picker, saves the binding, then exits
orrery-runner start   # reuses the saved binding and heartbeats until stopped
```

On first run with no saved binding, `start` opens the same numbered picker
(workspace → project → default agent) and saves the binding after registration succeeds. Later runs reuse the
binding with no prompts and no extra network round-trip. Explicit `--workspace` / `--project`
/ `--agent` flags override the saved binding for that run only without modifying it; names,
slugs, and keys work anywhere an ID does (`--workspace Acme --project ONE --agent Ada`).

```sh
orrery-runner start --workspace Acme --project ONE
orrery-runner start --reconfigure   # re-pick (or apply flags) and save after registration
```

What `start` does:

- Registers (or resumes) a project-bound `Runner` identified by an opaque SHA-256 `repoFingerprint`
  of your checkout — your raw local filesystem path never leaves your machine.
- Sends heartbeats (default every 5 s) so Orrery derives presence (`Online`, `Busy`, `Offline`) in
  database time.
- Long-polls the transactional command outbox (`/api/runners/:runnerId/commands`) for `dispatch`,
  `cancel`, and `input_resolved` commands.
- Runs up to `--concurrency N` (default `1`, max `64`) simultaneous dispatches, each in its own
  isolated `git worktree`.

### Opt-in autonomous pickup (`--auto-claim`)

By default, a persistent runner waits for manual delegation from the Orrery UI. Pass `--auto-claim`
to also pull ready `todo` issues automatically:

```sh
cd /path/to/repo
orrery-runner start --auto-claim --auto-claim-filter assignedToMe
```

An issue's **Assignee** is always a **Human** (or empty); **Agents** execute work through **Work
sessions** and **Dispatches** and are never the assignee. `assignedToMe` therefore means issues
assigned to this Runner host's owner **Human**, and the owner's other Agents may claim the same
issue too. Issues assigned to *another* Human are never eligible.

`--auto-claim-filter` controls which ready issues are eligible:

| Value | Picks up |
| --- | --- |
| `assignedToMe` *(default)* | Ready `todo` issues assigned to this Runner host's owner Human |
| `unassigned` | Unassigned ready `todo` issues |
| `all` | Either unassigned or assigned to this Runner host's owner Human |

Autonomous pickup is label-gated by default so a runner never silently grabs your personal `todo`
issues (ADR-0013):

```sh
# Default: only issues carrying the ready-for-agent label
orrery-runner start --auto-claim

# A specialised checkout: every named label must be attached (AND, case-insensitive)
orrery-runner start --auto-claim --auto-claim-label Frontend --auto-claim-label urgent

# Treat every one of your todo issues as runner-eligible (opt out of the gate)
orrery-runner start --auto-claim --auto-claim-any-label
```

- `--auto-claim-label NAME` is repeatable, matched against project label names case-insensitively,
  and an issue must carry **all** requested labels. It defaults to `ready-for-agent`.
- `--auto-claim-any-label` sends no label filter at all. Combining it with `--auto-claim-label`
  fails fast, and an empty `--auto-claim-label` value is rejected before contacting the server.
- Labels combine with `--auto-claim-filter`: for example `--auto-claim-filter unassigned` plus a
  `ready-for-agent` label picks up shared team backlog that was explicitly opted in.

Issues with an open blocker, a live Work session, an active/pending/uncertain Dispatch, or
`Needs input` are never claimed. Issues assigned to your Human sort ahead of unassigned ones.

### One-shot issue mode (`work`)

Run a single issue end-to-end from the command line without leaving a background runner process
open:

```sh
cd /path/to/repo
orrery-runner work PROJ-42
```

`work` accepts an issue UUID, a `KEY-N` identifier (such as `PROJ-42`), or a full Orrery issue URL.
If a `KEY-N` identifier matches projects in more than one workspace you belong to, Orrery refuses
to guess and lists the matching workspaces — pass `--workspace <ID|name|slug>` to disambiguate.

Like **Delegate to Runner**, `work` accepts an issue that is unassigned or assigned to you, and
rejects issues assigned to another Human (`409 issue_not_claimable`). The issue keeps its
human **Assignee**; your Agent only executes the work.

`work` registers an ephemeral single-use Runner, dispatches and supervises the issue (including
heartbeats, Live Session Studio streaming, Needs Input resume, and teammate Stop), marks the
ephemeral Runner offline on exit or `Ctrl-C`, and exits `0` only when the session completes
normally.

### Harness selection (`--harness`, `--model`, `--effort`)

Built-in `--harness` presets invoke each vendor's real ACP stdio command under a stable ID:

| Preset | Command | Install hint |
| --- | --- | --- |
| `opencode` *(default)* | `opencode acp` | `npm install -g opencode-ai` |
| `codex` | `codex-acp` | `npm install -g @agentclientprotocol/codex-acp` |
| `claude` | `claude-agent-acp` | `npm install -g @agentclientprotocol/claude-agent-acp` |
| `omp` | `omp acp` | `npm install -g omp` |
| `grok` | `grok agent stdio` | `npm install -g @xai-official/grok` |
| `hermes` | `hermes acp` | `cargo install hermes-acp` |
| `cursor` | `cursor-agent acp` | See <https://cursor.com> |

```sh
orrery-runner start --harness codex --model <MODEL_ID> --effort high
```

Passing `--harness` together with `--acp-command` / `--acp-arg` (or `ORRERY_ACP_COMMAND` /
`ORRERY_ACP_ARGS`) fails fast — the two ways of choosing a harness are mutually exclusive.
Omitting both resolves the real `opencode` preset; if `opencode` is missing, UI-delegated
`start` warns and continues when another harness is installed, while `work` and
`--auto-claim` fail fast. A custom `harnesses.json` entry can never claim the reserved
`custom` ID, and startup fails fast on an unknown `--harness` ID or a missing binary.

### Remembered bindings (`repos.json`)

`init`, `start`, and `start --reconfigure` remember the resolved workspace/project/agent in
`~/.local/share/orrery/repos.json` (`0700` directory, `0600` file, written atomically; honors
`XDG_DATA_HOME`, override with `ORRERY_RUNNER_DATA_DIR`). Bindings are keyed by checkout, live
outside your repositories, and never store display names — `--name` stays per-run. Existing
bindings in `~/.config/orrery/repos.json` are read transparently on upgrade and migrated on the
next save.

- Bare `start` in a bound checkout reuses the binding with no prompts and no target lookup.
- Explicit flags override for one run without touching the file.
- A stale binding (trashed project, revoked access, deleted agent) is never auto-deleted:
  the error names the cause and points at `--reconfigure`, `init`, or `login` (on `401`).

## 3. Delegating, watching live, and steering

### Manual dispatch & Runner Fleet

- View connected machines and project-bound runners in the workspace's **Runners** fleet view.
  Presence (`Online` / `Busy` / `Offline`) is derived by Postgres from `last_seen_at` and active
  slots.
- An issue's **Assignee** is always a **Human** with project access (or unassigned); **Agents**
  never appear in the assignee picker. Execution stays visible through live **Work session**
  indicators on the board and issue page.
- On any ready `todo` issue assigned to you or unassigned, click **Delegate to Runner** (and
  optionally choose another of your own Agents). Delegating **your own** assigned issue keeps you
  accountable as the assignee while your Agent executes the work; any Agent you own may be chosen,
  not just a pre-assigned one.
- An issue assigned to **another Human** cannot be delegated by you: the button is disabled and the
  panel explains that the assignee must delegate it or reassign it first.
- **Owner-only dispatch:** Teammates with project access can see your Runner in the fleet, but only
  you can dispatch work to your machine. Any project contributor or manager can still click
  **Stop** on an active session to enqueue an emergency `cancel`.
- **Mid-flight reassignment:** reassigning an `in_progress` issue to another Human is allowed and
  does not stop the active session. The new assignee is enforced at the next `claim`, `reacquire`,
  or queued dispatch acceptance, so a reassignment can never let the old owner's automation keep working
  the issue.

### Live Session Studio

Open **Live Session Studio** from an active or completed delegated session to watch:

![Live Session Studio showing a local runner streaming an Agent Plan, assistant response, unified diff, passing test run, and host health](./live-session-studio.png)

- Structured ACP events (tool calls, plans, file diffs, child workers, and typed diagnostics such
  as `acp_not_installed`, `acp_crashed`, `auth_expired`, `usage_limit`, `provider_overload`,
  `permission_denied`, and `runner_disconnected`).
- **Owner-only raw output:** Raw stderr/stdout chunks are tagged `owner_only` on ingest and
  filtered server-side for every viewer other than the Runner host owner (including system
  administrators).
- **Offline replay:** While active, chunks live in Postgres (`work_session_stream_chunks`); when
  the session ends, non-empty streams roll up into a single JSONL blob in
  [Object storage](./object-storage.md) (`stored_objects`) so you can replay the session later.

### Inline Needs Input round-trip

When the local ACP agent calls `ask_for_input` and finishes its turn with an open question:

1. `orrery-runner` **parks** the live ACP process and its worktree while continuing to renew the
   five-minute Work session lease.
2. Answer the question inline in **Live Session Studio** (or from `/inbox`).
3. Orrery commits the answer and enqueues an `input_resolved` outbox command in the same
   transaction; `orrery-runner` wakes the parked ACP session on the same worktree with your answer.
4. If the one-hour deadline expires:
   - Under `fallback_used`, Orrery authorizes the proposed fallback and enqueues `input_resolved`
     to resume automatically.
   - Under `require_human`, Orrery releases the claim and enqueues `cancel`; `orrery-runner` stops
     the ACP process and **preserves the worktree** so you can re-dispatch explicitly after
     answering.

### Disconnected & uncertain attempts

If a Runner misses heartbeats during an active dispatch (for example, your laptop sleeps), Orrery
marks the attempt `uncertain` instead of auto-rerunning it:

- If the Runner reconnects while the Work session lease is still live, it replays any spooled
  chunks from `~/.local/state/orrery/runs/<dispatchAttemptId>/stream.jsonl` and resumes seamlessly.
- If the lease expired or the attempt is no longer running locally, the dispatch stays `uncertain`
  until a human explicitly resolves it in the UI before re-dispatching.

## 4. Worktrees, permissions, and security

### Isolated git worktrees

- Each dispatch creates a fresh branch `orrery/<issue-key>-<hash>` and worktree under
  `<parent-of-repo>/.orrery-worktrees` (override with `--worktree-root` or `ORRERY_WORKTREE_ROOT`).
- **No silent data loss:** Only clean, fully pushed worktrees are pruned automatically on exit.
  Dirty worktrees, unpushed commits, and `require_human` deadline pauses are always preserved on
  disk and reported in the session activity trail.
- The local stream spool is stored outside every target repository under the XDG state directory
  (`~/.local/state/orrery/runs/<dispatchAttemptId>/stream.jsonl`, `0700`/`0600`, honoring
  `XDG_STATE_HOME` / `ORRERY_RUNNER_STATE_DIR`) so target checkouts stay clean and preserved
  worktrees never hide live Studio chunks. Clean, fully acknowledged sessions prune their spool
  directory immediately at teardown; unacknowledged spools are preserved on disk and orphaned
  spools older than 7 days are swept on Runner startup.

### Scoped Dispatch tokens & environment hardening

- Accepting a dispatch mints a short-lived `Dispatch token` (`orr_dt_...`) fenced to that single
  `(host, runner, dispatchAttempt, agent, workspace, project, issue, run, workSession)`.
- `claim_issue`, `renew_claim`, and any cross-issue or cross-project calls are refused by `/mcp`
  and REST for Dispatch tokens.
- Before spawning the ACP child process, `orrery-runner` strips host-level `ORRERY_*` environment
  variables so the agent only sees the ephemeral `/mcp` configuration and its scoped Dispatch token.

### Local ACP permission policy

`orrery-runner` evaluates ACP `session/request_permission` and `fs/*` requests locally:

- Confines file paths and shell redirects to the slot's real worktree path (resolving symlinks and
  rejecting `..` escapes).
- Allows only non-destructive commands on the local allowlist and rejects shell metacharacters,
  `sudo`, `rm -rf`, `git push --force`, `git reset --hard`, and similar destructive forms.
- Selects only one-shot `allow_once` options — never standing `allow_always` grants.

> **Not an OS sandbox.** This permission policy is an application-layer gate, not an OS or process
> sandbox. Any allowed command (such as `pnpm`, `git`, or `make`) runs with your OS user's
> privileges. If you need hard OS confinement, run `orrery-runner` inside a container, VM, or OS
> sandbox wrapper (`bwrap`, `sandbox-exec`).

### Tool-only review inspection

Review inspection is a separate execution path from implementation dispatches. A declared
tool-only Harness runs inside bubblewrap with no shell, no `env`, no Git, no package manager,
no host config, no credentials, no sockets and no network; `PATH` points at a nonexistent
directory, and only the Harness runtime's individually resolved shared-library files are
mounted (never `/usr/lib`, which can contain command entry points). It reads the pinned base and head trees and the bounded patch only through a
Runner-written stdio MCP server (`review_read_manifest`, `review_list_files`,
`review_read_diff`, `review_read_file`), whose reads are confined to the export root by real
paths and byte limits.

- The typed capability is published with the live Harness catalog: `reviewSupport.inspection`
  (mode `tool_only`, backend `bubblewrap`, network `isolated`, `denialVerified`) per Harness
  and `reviewSupport.targetResolution` for the Runner. Unsupported or unverified
  advertisements are refused; a Runner is never downgraded to an unconfined run.
- Target resolution accepts a full commit id or an exact local branch name per side, requires
  base-ancestor-of-head and a nonempty tree difference, and never uses an implicit merge base,
  a network fetch or the current `HEAD`.
- Before advertising, the Runner proves on this host that a confined process cannot execute a
  shell, `env` or Git, reach a TCP or unix socket, read a host file or credential, or write
  outside its private workspace — while still reading the pin and running its own runtime.
  The proof runs again for every process: a cached or server-stored catalog never supplies a
  previous `reviewSupport` advertisement, and a failed fresh proof withdraws the capability.
- Only an explicitly declared Harness is eligible: set
  `"review": { "integration": "tool-only", "readOnlyPaths": [...] }` in `harnesses.json`.
  `readOnlyPaths` are the only extra host paths exposed (for example local model weights);
  broad roots and home directories are refused. Because inspection has no network and no
  secrets, the usable model path is a Harness that reaches its model without them (for
  example an in-process local model). Provider-backed Harnesses are ineligible in this slice.
- What remains trusted: the Harness executable and declared read-only paths (operator-approved),
  the Runner-written context server, and bubblewrap/kernel isolation. Tests are not run.
- The review `dispatch` command carries the confirmed base/head pair. Before calling `acceptDispatch`
  the Runner independently verifies the exact commit ids, the complete pinned tree/blob content,
  the confirmed Harness/model, typed support and a fresh confinement proof. If any of those is lost
  after preflight, the Runner refuses the pending Dispatch through the host-authenticated
  `/api/runners/{runnerId}/dispatches/{dispatchId}/refuse` route: the attempt is durably settled as
  failed history/activity with no Run or Work session and the command is acknowledged so it is never
  auto-retried. Implementation commands carry no `review` block and keep their existing behavior.
  The supervisor rechecks mode, pair, Harness, support, proof and target again after acceptance.
- Delegated inspection is also behind the server rollout guard. Set
  `ORRERY_REVIEW_INSPECTION=true` (default `false`) on **every** serving Orrery instance before owners
  can confirm a comparison and start a review Dispatch; otherwise state stays `409 review_unavailable`.
  Every instance advertises `reviewRelease` on `/healthz`; follow the
  [delegated review rollout and recovery runbook](./delegated-review-rollout.md) and run
  `node scripts/check-review-release.mjs --protocol-only --instance <url>...` before enabling the
  gate, then `node scripts/check-review-release.mjs --instance <url>...` across all instances after.
  A mixed fleet with an older server is refused until every instance is upgraded.
  The human confirms a preflight pair and the review Harness/model in the issue UI. The Runner sends
  the frozen requirements, discussion, handoff and pinned comparison in one confined ACP prompt, and
  expects the Harness to answer with one JSON review report in a fenced JSON block (the shape
  and invariants are in the prompt). The Runner reports progress, publishes the report with its
  reviewer credential, reconciles a lost acknowledgment through the Runner review-status route, and
  releases a failed or cancelled attempt without moving the issue out of Review.
- An operator-declared tool-only Harness must be able to run without network or credentials. The ACP
  `command` is an absolute executable (for example `node` with a local script) and any required
  script, runtime asset or local model weights must be listed in `readOnlyPaths`; the command still
  needs its normal shared-library closure, which the Runner resolves automatically. See
  `apps/runner/README.md` for a complete `harnesses.json` example.

### Fixed verification checks

A Runner owner may also opt into isolated verification. Checks are defined locally in
`checks.json` next to `harnesses.json`; a review request can only select ids from that file. The
model and the server never supply a command, argument or environment.

```json
{
  "runtimePaths": ["/usr/bin/node", "/usr/lib/node_modules/pnpm"],
  "limits": {
    "timeoutMs": 120000,
    "maxOutputBytes": 4194304,
    "maxWorkBytes": 536870912,
    "maxTmpBytes": 268435456,
    "maxProcesses": 64,
    "maxRunMs": 600000
  },
  "checks": [
    {
      "id": "unit",
      "label": "Unit tests",
      "command": "/usr/bin/node",
      "args": ["--test", "apps/runner/src"],
      "env": { "CI": "1" },
      "timeoutMs": 60000
    },
    {
      "id": "integration",
      "label": "Postgres integration",
      "command": "/usr/bin/node",
      "args": ["--test", "apps/server/src"],
      "requiredServices": ["postgres"]
    }
  ]
}
```

- `command` is an absolute path to an approved executable. `args` are fixed. `runtimePaths` are
  the only extra host files or directories bound read-only; the repository, Runner state,
  home directories, `/etc`, `/usr/bin` (as a directory), sockets and credentials are refused.
- Every run exports the pinned head commit on the host, binds that export read-only at
  `/export`, and copies it into a sized tmpfs workspace at `/work`. The only writable storage is
  `/work` (`maxWorkBytes`, default 512 MiB) and `/tmp` (`maxTmpBytes`, default 256 MiB, which
  also holds `HOME`). There is no writable host bind, so a check cannot fill the host
  filesystem; writes past the tmpfs size fail with `ENOSPC`. An export larger than
  `maxWorkBytes` is refused before any check starts. There is no shared Git metadata, no
  network namespace, no host socket and no inherited environment.
- Budgets: per-check wall timeout, total run deadline, stdout byte cap, and inherited
  `RLIMIT_CPU`, `RLIMIT_AS`, `RLIMIT_FSIZE` and `RLIMIT_NOFILE` hard limits via `prlimit`
  (bubblewrap 0.13 has no `--rlimit-*`). Because the kernel counts `RLIMIT_NPROC` per real
  user rather than per sandbox, a Runner-side monitor instead walks the sandbox's descendant
  processes in procfs every 10 ms and SIGKILLs the tree when it exceeds `maxProcesses`
  (default 64). A cancellation or non-zero exit kills the process group and removes the
  environment; the next `orrery-runner start` reclaims environments left by a hard crash.
  Residual limits: a sub-10 ms fork burst can transiently exceed `maxProcesses` before the
  monitor kills it, thread counts are not part of `maxProcesses` (they are bounded by
  `RLIMIT_AS`/`RLIMIT_CPU`), and a check that needs subprocesses is allowed them up to the
  process budget.
- Checks that need network access or a service are reported `skipped` with a reason instead of
  being run unconfined. A check whose tool is not installed is `skipped` as `tool_unavailable`.
  A check not reached before cancellation or the overall deadline is `unrun` with
  `cancelled`/`budget_exhausted`; a check whose own (possibly deadline-clamped) timeout expires
  is `failed` with `timedOut: true`. Nothing that did not exit 0 is reported `passed`.
- The typed capability is published as `reviewSupport.verification` per Runner and Harness:
  mode `isolated_checks`, backend `bubblewrap`, network `isolated`, the complete check list,
  effective limits, an opaque `catalogRevision` (SHA-256 of the full declarations: command,
  args, env, required services, runtime paths and limits) and `denialVerified`. It is only
  `supported` after a real denial probe passes; an unconfigured or unverified Runner keeps
  inspection available and refuses verification instead of downgrading it. A `runtimePaths`
  entry inside the checkout or the Runner's config/data/state directories is refused by the
  startup and pre-claim proofs, not only after a verify attempt is claimed.
- The explicit `Verify with tests` UI mode is available only when the separate server gate
  `ORRERY_REVIEW_VERIFICATION=true` is open and the selected Harness advertises verified
  checks; the human must tick the exact approved checks and confirm the selection and its
  opaque catalog revision. If the catalog/capability or declaration (even same id/label with
  changed command, args or limits) changes before claim or execution, the attempt is refused
  (`review_catalog_changed`) rather than downgraded. Raw command strings and paths stay on the
  Runner. Trusted Runner check outcomes are shown separately from the reviewer's text and
  missing/skipped checks are disclosed.

> Verification runs repository code from the pinned head. Treat the approved checks and the
> toolchain paths as trusted configuration, and keep the host free of secrets reachable by them.

### Revocation and offboarding

- **Revoke a Runner host** in the Orrery UI to revoke the host credential and every Runner
  registered under it.
- **Workspace member removal** revokes only that member's Runners bound to the removed workspace.
- **Human deactivation** revokes all of that human's Runner hosts installation-wide.
- In all cases, Orrery revokes active Dispatch tokens and enqueues `cancel` commands; on `401` or
  `cancel`, `orrery-runner` terminates its local ACP process groups immediately.

## 5. CLI & environment reference

| Flag | Env var | Default | Used by | Description |
| --- | --- | --- | --- | --- |
| `--server URL` | `ORRERY_URL` | enrolled origin (`login`: `ORRERY_URL` else `http://localhost:8080`) | all (`start`/`work`/`init` must match enrollment) | Orrery base URL (`PUBLIC_URL`) |
| `--host-name NAME` | — | OS hostname | `login` | Display name for this Runner host |
| `--platform NAME` | — | `<platform>-<arch>` | `login` | Platform label shown in Runner Fleet |
| `--workspace ID` | — | saved binding or picker | `start`, `work`, `init` | Workspace ID, name, or slug (`work`: disambiguates an issue key) |
| `--project ID` | — | saved binding or picker | `start`, `init` | Project ID, key, or name |
| `--agent ID` | — | owner's first Agent | `start`, `work`, `init` | Agent ID or name |
| `--reconfigure` | — | `false` | `start` | Re-resolve targets and update the saved binding (saved only after registration) |
| `--name NAME` | — | `<enrolled-host-name> · <repo-dir>` (plus `(<worktree-dir>)` in linked worktrees) | `start` | Runner display name |
| `--capability NAME` | — | `[]` | `start` | Repeatable declared capability (first entry sets default Run harness label) |
| `--concurrency N` | — | `1` | `start` | Max concurrent local slots (`1`–`64`) |
| `--repo PATH` | — | current directory | `start`, `work`, `init` | Local git checkout path |
| `--heartbeat-ms N` | — | `5000` | `start` | Heartbeat interval in ms (min `10`) |
| `--auto-claim` | — | `false` | `start` | Opt in to autonomous ready-work pickup |
| `--auto-claim-filter` | — | `assignedToMe` | `start` | `assignedToMe` (owner Human's issues), `unassigned`, or `all` |
| `--auto-claim-label NAME` | — | `ready-for-agent` | `start` | Repeatable required project label (AND, case-insensitive) |
| `--auto-claim-any-label` | — | `false` | `start` | Disable the default label gate (conflicts with `--auto-claim-label`) |
| `--auto-claim-poll-ms N` | — | `1000` | `start` | Auto-claim polling interval in ms |
| `--prompt TEXT` | — | — | `work` | Optional instructions appended after the runner's preamble (max 16,000 chars) |
| `--harness ID` | — | `opencode` | `start`, `work` | Local Harness preset (`opencode`, `codex`, `claude`, `omp`, `grok`, `hermes`, `cursor`) |
| `--model ID` | — | — | `start`, `work` | Default model for dispatches without one |
| `--effort LEVEL` | — | — | `start`, `work` | Default reasoning effort (e.g. `high`) |
| `--acp-command NAME` | `ORRERY_ACP_COMMAND` | `opencode` | `start`, `work` | ACP harness command (mutually exclusive with `--harness`) |
| `--acp-arg ARG` | `ORRERY_ACP_ARGS` (JSON array) | `["acp"]` | `start`, `work` | Repeatable ACP harness argument |
| `--lease-renew-ms N` | `ORRERY_LEASE_RENEW_MS` | `60000` | `start`, `work` | Work-session lease renewal interval in ms |
| `--cancel-grace-ms N` | `ORRERY_CANCEL_GRACE_MS` | `2000` | `start`, `work` | `SIGTERM` → `SIGKILL` grace period in ms |
| `--worktree-root PATH` | `ORRERY_WORKTREE_ROOT` | `../.orrery-worktrees` | `start`, `work` | Parent directory for per-slot git worktrees |
| `-v, --version` | — | — | all | Print the runner version and exit (no enrollment needed) |
| — | `ORRERY_RUNNER_CONFIG_DIR` | `$XDG_CONFIG_HOME/orrery` (`~/.config/orrery`) | all | Portable user config (`harnesses.json`, `checks.json`); also isolates `data/`, `state/`, `cache/` subdirs when the specific overrides below are unset |
| — | `ORRERY_RUNNER_DATA_DIR` | `$XDG_DATA_HOME/orrery` (`~/.local/share/orrery`) | all | Machine-local identity & bindings (`runner-credential.json`, `repos.json`, `0600`); disables legacy `~/.config/orrery` fallback when explicitly set |
| — | `ORRERY_RUNNER_STATE_DIR` | `$XDG_STATE_HOME/orrery` (`~/.local/state/orrery`) | `start`, `work` | Runtime stream spools (`runs/<dispatchAttemptId>/stream.jsonl`) and per-checkout locks (`locks/runner-<fp>.lock`) |
| — | `ORRERY_RUNNER_CACHE_DIR` | `$XDG_CACHE_HOME/orrery` (`~/.cache/orrery`) | `start`, `work` | Regenerable Harness catalog caches (`harness-catalog-<fp>*.json`) |

For the full architectural specification, lock order, and rejected alternatives, see
[ADR-0010](../adr/0010-local-agent-runner-and-live-streaming.md) and
[ADR-0014](../adr/0014-runner-xdg-directory-layout.md).

## 6. Maintainer release process

Every pull request packs the standalone tarball and smoke-tests it in isolation
(`node scripts/smoke-runner-pack.mjs`, wired into CI). Every `v*` tag publishes
`@forge-orbit/orrery-runner` to npm idempotently with OIDC provenance
(`--provenance --access public`, `--tag next` for prereleases) and stamps the tag version
into the bundle before building, so `orrery-runner --version` reports the release.

One-time bootstrap prerequisite before the first tagged publish: claim/verify the
`@forge-orbit` npm org, perform the initial bootstrap publish, and configure GitHub Actions
OIDC Trusted Publishing for `forge-orbit/orrery` (`ci.yml`). Until then, tagged builds fail
at the npm publish step while PR checks and the Docker image publish keep working.