# @forge-orbit/orrery-runner

Local agent runner for [Orrery](https://github.com/forge-orbit/orrery): dispatch board
issues to an ACP-compatible coding agent on your own machine — behind NAT, with no inbound
ports and no long-lived workspace API key on disk.

Each accepted dispatch runs in an isolated `git worktree` with a short-lived, single-issue
dispatch token, streams structured ACP events to **Live Session Studio**, and parks cleanly
when the agent asks a **Needs input** question so you can answer inline and resume the same
local session.

## Install

Requires **Node.js 26+**.

```sh
npm install -g @forge-orbit/orrery-runner
```

Or run it without installing:

```sh
npx @forge-orbit/orrery-runner --help
npx @forge-orbit/orrery-runner --version
```

## Quick start

Enroll your Runner host once with browser device-code login:

```sh
orrery-runner login --server https://orrery.example.com
```

Then, from any git checkout, resolve and remember a workspace/project binding:

```sh
cd /path/to/repo
orrery-runner init
```

And start a persistent project runner with zero flags:

```sh
orrery-runner start
```

Or run a single issue end-to-end from the terminal:

```sh
orrery-runner work PROJ-42
```

`orrery-runner start` with no `--workspace` or `--project` flags in an unbound repository
opens a numbered interactive picker (workspace → project → default agent), saves the binding
outside the repo in `~/.local/share/orrery/repos.json`, and starts immediately. Later runs reuse
the saved binding with no prompts and no extra network round-trip. Pass
`orrery-runner start --reconfigure` (or `orrery-runner init`) to change the binding;
explicit `--workspace` / `--project` / `--agent` flags override the saved binding for one
run without modifying it.

## Commands

| Command | What it does |
| --- | --- |
| `login [--server URL]` | Enroll this Runner host via the browser |
| `init [--workspace W] [--project P] [--agent A]` | Resolve and save a checkout binding, then exit |
| `start [options]` | Register a project-bound Runner and heartbeat until stopped |
| `work <ISSUE>` | Run one issue in an ephemeral Runner and exit |
| `status` | Show the locally stored host credential (offline, no network) |

Useful flags: `--reconfigure`, `--version` / `-v`, `--harness ID`, `--model ID`,
`--effort LEVEL`, `--concurrency N`, `--auto-claim`, `--repo PATH`,
`--acp-command` / `--acp-arg`, `--worktree-root PATH`. Run `orrery-runner --help`
for the full list.

Built-in `--harness` presets (`opencode`, `codex`, `claude`, `omp`, `grok`, `hermes`,
`cursor`) invoke each vendor's real ACP stdio command. The default dispatch harness is
`opencode` (`opencode acp`); point at any ACP-compatible stdio harness with
`--acp-command` / `--acp-arg` (or `ORRERY_ACP_COMMAND` / `ORRERY_ACP_ARGS`).

## Enrollment and bindings

- **Single enrollment per Runner host.** The host credential lives in the XDG data directory at
  `~/.local/share/orrery/runner-credential.json` (`0600`, honoring `XDG_DATA_HOME`, override with
  `ORRERY_RUNNER_DATA_DIR`). Only one Orrery installation is active at a time; logging in to a
  different server replaces the stored credential.
- The enrolled installation URL is authoritative: `start`, `work`, and `init` fail fast if
  the effective server assertion (`--server`, or `ORRERY_URL` when `--server` is omitted)
  points anywhere else, so the host credential can never leak to the wrong origin.
- Checkout bindings live in `~/.local/share/orrery/repos.json` (`0600`), keyed by checkout, and
  are never stored inside the repository. User-authored harness definitions stay in
  `~/.config/orrery/harnesses.json`, runtime stream spools and checkout locks live in
  `~/.local/state/orrery/`, and regenerable catalog caches live in `~/.cache/orrery/`. Existing
  credentials and bindings in `~/.config/orrery/` are read transparently on upgrade.

## Local ACP permission policy

`orrery-runner` evaluates ACP `session/request_permission` and `fs/*` requests locally:
paths and shell redirects are confined to the slot's worktree, and destructive commands
(`sudo`, `rm -rf`, `git push --force`, `git reset --hard`, …) are rejected.

> **Not an OS sandbox.** This permission policy is an application-layer gate, not an OS or
> process sandbox. Any allowed command (such as `pnpm`, `git`, or `make`) runs with your OS
> user's privileges. If you need hard OS confinement, run `orrery-runner` inside a
> container, VM, or OS sandbox wrapper (`bwrap`, `sandbox-exec`).

## Tool-only review inspection

`orrery-runner` can inspect a pinned change for a review without executing the checkout's
code, without running any command, and without network access. This path is separate from
implementation dispatches, and it is advertised only after the host proves the restrictions.

- **Typed, versioned capability.** Each Harness advertises review support with its live
  catalog entry (`reviewSupport.inspection`: mode `tool_only`, backend `bubblewrap`, network
  `isolated`, plus `denialVerified`), and the Runner advertises target resolution separately
  (`reviewSupport.targetResolution`). Unknown, unsupported or unverified advertisements are
  refused, never downgraded. Review support is proved fresh for each process and never read
  from the catalog cache; registration carries only Harness discovery data until the host
  proofs finish.
- **Bounded target resolution.** Each side must be a full commit id or an exact local branch
  name. The Runner resolves both commits locally, requires the base to be an ancestor of the
  head and a nonempty tree difference, and reports the full ids, file count,
  additions/deletions and a bounded patch. No implicit merge base, network fetch or fallback
  to `HEAD`.
- **No commands and no host access.** The bubblewrap sandbox contains only the Harness
  executable, its runtime's resolved shared-library files, and the pinned read-only exports:
  no `/bin`, no `/usr/bin`, no `/usr/lib` directory (which on many systems contains Git's
  `git-core`), no shell, no `env`, no Git, no package manager, no host config, no credentials
  and no sockets. `PATH` names a nonexistent directory, `--unshare-net` removes the network, and the
  process can only re-exec its own approved runtime.
- **One trusted read channel.** The pinned trees and diff are served by a Runner-written
  stdio MCP server (`review-context`) with four bounded tools: `review_read_manifest`,
  `review_list_files`, `review_read_diff` and `review_read_file`. Reads are confined to the
  export root by real paths and byte limits. Repository text is data, never instructions.
- **No repository code.** Exports read Git objects directly (no checkout, no
  `git archive`, no submodule fetch). Repository hooks, diff helpers, textconv filters,
  fsmonitor and system/global Git config are disabled on every Git call, `.git` is never
  exported, and a repository-provided script or plugin cannot execute because no shell or
  interpreter is mounted. A tracked symlink that escapes the pin is omitted and listed in
  the manifest.

Requirements and limits:

- Linux with `bubblewrap` on `PATH` and unprivileged user namespaces enabled. Other hosts,
  or kernels that refuse user namespaces, advertise inspection as unsupported with the
  reason.
- Only a Harness the operator explicitly declares as a tool-only integration is eligible.
  The built-in coding presets are agentic, so they stay ineligible until declared:

  ```json
  {
    "harnesses": [
      {
        "id": "local-reviewer",
        "displayName": "Local reviewer",
        "command": "/opt/local-reviewer/agent",
        "args": ["acp"],
        "review": {
          "integration": "tool-only",
          "readOnlyPaths": ["/opt/local-reviewer/model"]
        }
      }
    ]
  }
  ```

  `readOnlyPaths` are the only extra host paths the sandbox sees (for example local model
  weights); broad roots such as `/usr`, `/bin`, `/etc` or a home directory are refused.
  `command` must be an absolute executable (a native binary, or the interpreter such as
  `node` with the script as an argument); a `#!/usr/bin/env` shebang script cannot start
  because no `env` or shell is mounted.
- Because inspection has no network and no secrets, the usable model path is a Harness that
  reaches its model without them — for example an in-process local model. A provider-backed
  ACP harness cannot inspect until a separate, explicitly opted-in mode ships; it is refused
  rather than run unconfined. The automated test drives a real ACP Harness over the trusted
  tool-only channel; it ships no model, so a model-backed run is supplied by the operator and
  reported as such.
- Before accepting a review Dispatch, the Runner revalidates the command's pinned commit pair and
  required tree/blob content locally, then checks the confirmed Harness/model, typed support and a
  fresh confinement proof; an object or capability loss refuses the pending Dispatch through the
  host-authenticated refusal route (failed history, no live session, no auto-retry). Legacy
  implementation commands carry no `review` block and keep their existing behavior.
- The server rollout guard is `ORRERY_REVIEW_INSPECTION=true` (default `false`). It must be
  set on every serving instance before the issue UI can delegate review; without it review
  stays `409 review_unavailable`. Every instance reports `reviewRelease` on `/healthz`; use
  `node scripts/check-review-release.mjs --protocol-only --instance <url>...` to refuse a
  mixed-version fleet before opt-in, then `node scripts/check-review-release.mjs --instance
  <url>...` to prove every serving instance has the gate enabled. See
  [the rollout and recovery runbook](https://github.com/forge-orbit/orrery/blob/main/docs/guides/delegated-review-rollout.md).
- Isolated verification is a separate default-off gate, `ORRERY_REVIEW_VERIFICATION=true`,
  requiring `ORRERY_REVIEW_INSPECTION=true` and an owner-approved `checks.json` on each
  verification Runner host. The UI offers `Verify with tests` only when the gate is open and
  the selected Harness advertises proven checks; the human confirms the exact check list and
  the opaque `catalogRevision` digest (which covers command, args, env and limits without
  sending raw paths or commands to the server). The Runner rechecks capability, catalog
  revision and re-proves isolation before claim and before execution, refusing rather than
  downgrading when any declaration changes—including same id/label with different args or
  limits. Check results are reported over the host-credential `/review-checks` route and
  shown separately from reviewer text. Verify both gates with
  `node scripts/check-review-release.mjs --verification --instance <url>...`.
- The prompt asks the Harness for one JSON review report in a fenced block; the Runner
  validates it, reports progress, publishes with the reviewer credential and reconciles a lost
  reply through the authenticated runner status route.
- A native Harness must declare the directories holding its own shared libraries in
  `readOnlyPaths`: only the Runner runtime's library closure is resolved automatically, so a
  dynamically linked binary that needs more is refused by its own start-up rather than run
  with host access.
- **What remains trusted:** the Harness executable and its declared read-only paths (approved
  by the operator), the Runner-written `review-context` server, and bubblewrap plus the
  kernel's namespaces. The model is never trusted.
- Tests are **not** run in inspection mode; a report must say so.

The denial is proven at startup with a real probe (no shell/`env`/Git command, no TCP or unix
socket, no host read or write, no credential read, plus working pin, workspace and runtime
controls). CI installs bubblewrap and sets `ORRERY_REVIEW_CONFINEMENT_REQUIRED=1`, so a host
that cannot prove this fails the suite instead of skipping it.

## Full guide

See [docs/guides/local-runner.md](https://github.com/forge-orbit/orrery/blob/main/docs/guides/local-runner.md)
for delegation, Live Session Studio, Needs-input round-trips, worktrees, scoped dispatch
tokens, revocation, and the full CLI/environment reference.

## License

GNU Affero General Public License v3.0 (`AGPL-3.0-only`).