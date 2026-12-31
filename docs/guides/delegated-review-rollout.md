# Delegated review rollout and recovery

Delegated review lets a human ask a Runner to inspect a pinned comparison of a Review issue
without giving the reviewer implementation powers. This guide is the operator runbook for
releasing **inspection** safely, refusing a mixed-version fleet, preparing a real local
tool-only Harness, and rolling back or recovering. Isolated verification checks (`Verify with
tests`) have their own separate default-off gate, `ORRERY_REVIEW_VERIFICATION`, and their own
owner-approved `checks.json` rollout below. Do not enable verification as part of the initial
inspection rollout; inspection must be live and healthy on every serving instance first.

## 1. Preconditions and the all-instance gate

The server rollout guard is `ORRERY_REVIEW_INSPECTION` and defaults to `false`. New server
code always enforces the review lifecycle, authorization and storage rules even while the
guard is off; older servers do not. Review delegation must therefore stay unavailable while
**any** serving instance still runs an older server:

- While the guard is off, preview, confirmation, review dispatch and acceptance answer
  `review_unavailable`. Existing report and history reads stay available. Implementation
  delegation, Todo auto-claim and completion keep their existing behaviour.
- Older Runners do not advertise review capability and stay implementation-only. The server
  refuses review preflight/dispatch for them and never sends a review or preflight command to
  them.
- `/healthz` and `/readyz` advertise the additive release protocol:
  `reviewRelease: { "protocolVersion": 1, "inspectionEnabled": <gate>, "verificationEnabled":
  <verification gate> }`. An older server omits the field, which new clients treat as protocol
  `0` with both gates off, so a mixed-version fleet is detectable.

### Upgrade steps

1. **Back up first.** Follow the
   [upgrade and rollback checklist](./backup-and-restore.md#upgrade-and-rollback-checklist) and
   keep `ORRERY_ENCRYPTION_KEY` with the backup.
2. **Upgrade every serving instance** to this release, leaving
   `ORRERY_REVIEW_INSPECTION` unset or `false`. Startup applies the additive migrations. Stop
   any old instance that will not be upgraded instead of leaving it behind a load balancer.
3. **Verify the fleet protocol before opening the gate.** Pass every serving instance URL
   (including each replica behind a different address):

   ```sh
   node scripts/check-review-release.mjs --protocol-only \
     --instance https://orrery-a.example.com \
     --instance https://orrery-b.example.com
   ```

   The command exits non-zero with a `mixed-version refusal` error if any instance is
   unreachable, omits `reviewRelease`, or reports a different protocol version. Do not enable
   the gate while this check fails.
4. **Enable the gate on every serving instance at once.** Set
   `ORRERY_REVIEW_INSPECTION=true` in each instance's deployment (`.env` for compose, or the
   equivalent secret/config for each replica) and restart/recreate all of them. For the
   supplied compose stack:

   ```sh
   # after editing .env to contain ORRERY_REVIEW_INSPECTION=true
   docker compose up -d --force-recreate orrery
   ```

   Partial enablement is not a supported state: an instance with the gate off still refuses
   review requests with `review_unavailable`, and the all-instance check below will refuse the
   fleet.
5. **Verify the all-instance gate.** Run the same check without `--protocol-only`. It requires
   every instance to report protocol `1` **and** `inspectionEnabled: true`:

   ```sh
   node scripts/check-review-release.mjs \
     --instance https://orrery-a.example.com \
     --instance https://orrery-b.example.com
   ```

   Only a zero exit means the fleet is ready for humans to confirm comparisons and delegate
   inspection. A disabled instance reports an `all-instance gate` failure naming that URL.

6. **Upgrade Runner hosts separately.** Existing installed `orrery-runner` versions keep
   working for implementation. Upgrade the Runner on each review host before using it for
   review; the server will not send review commands to an older Runner.

### CI check on the test deployment

The `e2e` CI job builds the real Docker image with `ORRERY_REVIEW_INSPECTION=true` and
`ORRERY_REVIEW_VERIFICATION=true`, installs bubblewrap and `prlimit` for the host-side Runner,
and runs both release checks before the browser suite:

```sh
node scripts/check-review-release.mjs --instance http://localhost:8080
node scripts/check-review-release.mjs --verification --instance http://localhost:8080
```

The browser suite then drives the real production Runner CLI through the operator
`harnesses.json` and `checks.json` paths, real device-code enrollment, real Postgres and a
disposable Git repository — no simulated Runner or intercepted API routes are used for the
review or verification journeys.

### Verification gate (`ORRERY_REVIEW_VERIFICATION`)

Verification is a **separate** default-off gate and requires inspection to be live and
`ORRERY_REVIEW_VERIFICATION=true` on every serving instance. Never open it partially. Before
opening it:

1. **Prepare each verification Runner host.** Install bubblewrap and `util-linux` (`prlimit`),
   enable unprivileged user namespaces, and write an owner-approved
   `$ORRERY_RUNNER_CONFIG_DIR/checks.json` using only absolute tool paths and fixed arguments
   (see [Local runner](./local-runner.md#fixed-verification-checks)). Startup proves the check
   sandbox denial probe before advertising `reviewSupport.verification`; an unconfigured,
   unverified or older Runner keeps inspection available and refuses verification with no
   downgrade.
2. **Upgrade serving instances and Runners.** The review protocol version stays `1`; the
   additive health field `verificationEnabled` distinguishes older servers (`false` default).
   The new UI offers `Verify with tests` only when the installation gate is open, the selected
   Harness advertises proven isolated checks and at least one check is explicitly selected.
   The server rechecks capability, catalog revision and selection on dispatch and acceptance;
   the Runner rechecks catalog revision, selection and isolation proof before claim and
   immediately before execution, and recomputes the local declaration revision so a same-id,
   same-label change to a check's command, args or limits is a different catalog. The UI
   displays and submits the opaque catalog revision shown at confirmation; the server and
   Runner never receive raw command strings or toolchain paths. Any change refuses the
   attempt (`review_catalog_changed`) instead of silently running inspection or a different
   check set.
3. **Enable the gate on every serving instance at once.** Set
   `ORRERY_REVIEW_VERIFICATION=true` alongside `ORRERY_REVIEW_INSPECTION=true`, recreate all
   instances, then verify both gates:

   ```sh
   node scripts/check-review-release.mjs --verification \
     --instance https://orrery-a.example.com \
     --instance https://orrery-b.example.com
   ```

   `--verification` requires protocol `1`, `inspectionEnabled: true` and
   `verificationEnabled: true` on every listed instance. A disabled instance reports an
   `all-instance gate` failure naming that URL. The command exits non-zero on any failure.
4. **Confirm the exact check selection as a human.** The delegate dialog lists the selected
   check ids, labels, isolation backend, network policy and opaque catalog revision; the
   confirmation sends that exact list plus the revision digest. The frozen selection and
   revision are stored on the attempt and immutable; check outcomes come from the Runner host
   credential and are shown separately from the reviewer's assessment. Any edit to
   `checks.json` (even keeping the same check id and label) changes the revision, so the
   in-flight attempt or a new dispatch is refused and the human must select the checks again.
   A check needing network or services is reported `skipped` with a reason, never silently
   passed or run unconfined.

## 2. Prepare a Runner host and a real local review Harness

Inspection requires Linux with `bubblewrap` on `PATH`, `util-linux` (for `prlimit`, used by
verification) and unprivileged user namespaces enabled. A host that cannot prove confinement
advertises inspection as unsupported and refuses review work; there is no unconfined fallback.
The Runner proves at startup that a confined process cannot execute a shell, `env` or Git,
reach TCP/unix sockets, read host files or credentials, or write outside its workspace, while
still reading the pinned comparison through the trusted `review-context` MCP server.

Only an explicitly declared **tool-only** Harness is eligible. Provider-backed Harnesses are
ineligible because inspection has no network and no credentials. A local Harness that reaches
a local model in-process is the intended configuration. Example
`~/.config/orrery/harnesses.json` (or `$ORRERY_RUNNER_CONFIG_DIR/harnesses.json`):

```json
{
  "harnesses": [
    {
      "id": "local-reviewer",
      "displayName": "Local reviewer",
      "command": "/usr/bin/node",
      "args": [
        "/opt/local-reviewer/acp-reviewer.mjs",
        "--model",
        "/opt/local-reviewer/model.gguf"
      ],
      "review": {
        "integration": "tool-only",
        "readOnlyPaths": [
          "/opt/local-reviewer/acp-reviewer.mjs",
          "/opt/local-reviewer/model.gguf"
        ]
      }
    }
  ]
}
```

- `command` must be an absolute executable (a native binary, or the interpreter such as
  `/usr/bin/node` with the script as an argument). A `#!/usr/bin/env` script cannot start
  because no shell or `env` is mounted.
- `readOnlyPaths` are the only extra host paths visible in the sandbox; list exact files or
  local asset/model directories the Harness needs. Broad roots (`/usr`, `/bin`, `/etc`), home
  directories, sockets and secrets are refused. A native binary must also list the directories
  holding its own shared libraries; only the Runner runtime's library closure is resolved
  automatically.
- The Harness receives the frozen requirements, discussion, handoff and pinned comparison in
  one ACP prompt and reads repository content only through the Runner's stdio MCP tools
  (`review_read_manifest`, `review_list_files`, `review_read_diff`, `review_read_file`).
  It answers with one JSON report in a fenced block; tests are not run and the report must say
  so.
- Restart the Runner with the explicit Harness selected, for example:

  ```sh
  orrery-runner start \
    --server https://orrery.example.com \
    --workspace <workspace-id> \
    --project <project-id> \
    --agent <agent-id> \
    --repo /path/to/checkout \
    --harness local-reviewer
  ```

- Check Runner Fleet in the workspace. The Runner should show target resolution supported, and
  the `local-reviewer` Harness should show inspection supported with
  `mode: tool_only`, `backend: bubblewrap`, `network: isolated`, and `denialVerified: true`.
  If it is unsupported, read the advertised reason, fix the host or config, and restart; do
  not bypass the proof.

## 3. Post-enable smoke journey (browser)

As a project contributor/owner:

1. Move a test issue with a disposable repository comparison into Review.
2. Preview the base..head comparison in the issue, confirm it for the Review visit, select the
   review Harness and model, and confirm delegation. The issue stays in Review.
3. Wait for the live progress then the durable report. The report shows **Tests not run**, the
   reviewer identity, the pinned snapshot and any findings; the issue remains in Review.
4. Open Notifications and follow the review-result link to `#review-history`; inspect the
   Review queue row and its links to the report and delegation anchor.
5. Use **Send back**, quote a finding into the editable feedback, edit it, and send it back.
   The feedback comment is posted, the issue moves to Todo, and the report remains readable as
   history.
6. Trash the issue (report hidden), restore it (report returns), then purge it or delete a
   shared test workspace (report, check and termination rows are removed). Repeat with a
   second delegate on the same visit to see opposing recommendations and the disagreement
   token; hold a review and interrupt it to see the cancellation warning and `cancelled`
   attempt.

## 4. Disable, roll back and recover

### Disable verification first

1. Set `ORRERY_REVIEW_VERIFICATION=false` (or remove it) on **every** serving instance and
   restart/recreate all of them, leaving inspection enabled if needed. Existing verification
   attempts are refused or cancelled; no silent downgrade to inspection occurs for a request
   that asked for verification.
2. Confirm `/healthz` reports `verificationEnabled: false`; the `--verification` gate check is
   expected to fail with an `all-instance gate` error naming the URL, while the inspection gate
   check still passes.
3. Interrupt active verification attempts through the UI (or revoke the Runner host) so the
   Runner aborts the same signal that kills the check sandbox and removes its temporary
   directories. Abandoned check directories are also reclaimed on Runner startup. Do not
   delete review rows by hand; failed attempts keep their termination reason and no report.

### Disable inspection immediately

1. Set `ORRERY_REVIEW_INSPECTION=false` (or remove it) on **every** serving instance and
   restart/recreate all of them. Keep the server version in place; do not mix in an older
   server while review data or in-flight reviews exist. Disable
   `ORRERY_REVIEW_VERIFICATION` too; the server requires the inspection gate for review.
2. Confirm each instance's `/healthz` reports the gate off. `--protocol-only` still passes
   (all instances remain protocol 1); the gate check is expected to fail with an
   `all-instance gate` error while disabled.
3. New previews, confirmations and review dispatches now answer `review_unavailable`.
   Implementation delegation and existing report/history reads are unaffected.
4. Existing review attempts: interrupt them through the normal UI (**Send back** or Accept/
   Cancel) so the server fences tokens and cancels the session; then stop the Runner if needed.
   If a Runner is offline, revoke its host in Runner Fleet so the attempt is cancelled and the
   issue stays in Review. Never delete review rows by hand. An `uncertain` dispatch needs human
   resolution; it never becomes an approval or a report.

### Roll back the server image

Only roll back to a pre-review server after the gate is off and no review attempt is active.
Take a backup first. The review schema migrations are additive and can remain in the database;
an older server simply cannot run the review protocol, and the release check will refuse the
fleet (`mixed-version refusal`) until every instance is upgraded again. Reports created before
the rollback remain in Postgres and reappear after re-upgrading and re-enabling.

### Recovery

- **Runner crash or restart:** the attempt lease expires and the sweep records an `expired`
  termination without a report; the issue stays in Review and the requester is notified. A
  fresh confirmed comparison can be delegated.
- **Lost Runner acknowledgment:** the Runner reconciles report publication through the
  authenticated Runner review-status route; the report is stored once and notification is
  deduplicated. Re-submitting never overwrites an immutable report.
- **Cancelled/failed attempt:** the issue remains in Review with no report; the attempt is
  visible in history with its termination reason, and a new attempt is allowed.
- **Report retention:** reports, check evidence and termination rows follow issue Trash,
  restore, purge, and workspace deletion (cascade). Backup/restore uses
  [Backup and restore](./backup-and-restore.md); the review tables are in Postgres, while
  Runner owner-only raw output stays outside reports and is never copied into them.

## 5. Release checklist

| Check | Command / evidence |
| --- | --- |
| Gateway, formatting, lint, types, contracts | `pnpm check`, `pnpm gen` + `git diff --exit-code contract/`, `node scripts/check-migrations.mjs`, `pnpm db:generate` |
| Formal models and traces | `pnpm spock`, `python3 .agents/skills/formal-verify-orrery/scripts/verify.py` |
| Release-check script unit tests | `node --test scripts/check-review-release.test.mjs` |
| Real Postgres, live Runner, denial and legacy baseline | `pnpm test` |
| Real browser + production Runner + retention | `pnpm test:e2e` with `ORRERY_REVIEW_INSPECTION=true`, `ORRERY_REVIEW_VERIFICATION=true`, bubblewrap and `prlimit` installed |
| Fleet protocol before gate | `node scripts/check-review-release.mjs --protocol-only --instance <url>...` |
| Fleet inspection gate after opt-in | `node scripts/check-review-release.mjs --instance <url>...` |
| Fleet verification gate after opt-in | `node scripts/check-review-release.mjs --verification --instance <url>...` |
| Send-back & re-dispatch protocol before gate | `node scripts/check-review-release.mjs --send-back-redispatch --protocol-only --instance <url>...` |
| Send-back & re-dispatch gate after opt-in | `node scripts/check-review-release.mjs --send-back-redispatch --instance <url>...` |

## 6. Send-back & re-dispatch rollout

Send-back & re-dispatch (#438/#442) reuses the `/healthz` and `/readyz` `reviewRelease`
payload and `scripts/check-review-release.mjs` with a separate default-off gate:

- **Environment flag:** `ORRERY_SEND_BACK_REDISPATCH` (defaults to `false`). No production
  bypass exists; test fixtures opt in through the same `loadConfig` variable.
- **Independent of AI review gates:** `ORRERY_SEND_BACK_REDISPATCH` does not require
  `ORRERY_REVIEW_INSPECTION` or `ORRERY_REVIEW_VERIFICATION`, because manual handoffs can
  re-dispatch from a confirmed local commit without an AI review. Existing `--instance`,
  `--protocol-only`, and `--verification` checks keep their exact behaviour.
- **Health contract:** `reviewRelease.protocolVersion` remains `1`. Newer servers add the
  optional field `reviewRelease.sendBackRedispatch: { "protocolVersion": 1, "enabled": <bool> }`
  on both `/healthz` and `/readyz`. `--send-back-redispatch` probes `/readyz` (not `/healthz`)
  so an instance whose Postgres or object storage is unavailable fails closed as `unavailable`.
  Because the field has no default, pre-#442 protocol-1 servers remain distinguishable from
  servers with the gate off:

| Instance state | `/readyz` observation | `sendBackRedispatch` check state |
| --- | --- | --- |
| Unreachable, non-200, or `status !== "ok"` | probe fails or degraded | `unavailable` (fails protocol and gate checks) |
| Missing `reviewRelease`, missing/invalid `sendBackRedispatch`, wrong `protocolVersion`, or non-boolean `enabled` | pre-#415, pre-#442, or incompatible build | `incompatible` (`mixed-version refusal`; fails protocol and gate checks) |
| `reviewRelease.protocolVersion === 1` and `sendBackRedispatch: { protocolVersion: 1, enabled: false }` | compatible build, gate off | `disabled` (passes `--protocol-only`, fails gate check) |
| `reviewRelease.protocolVersion === 1` and `sendBackRedispatch: { protocolVersion: 1, enabled: true }` | compatible build, gate on | `ready` (passes protocol and gate checks) |

### Queue-fix operation storage and retention (#445)

The authenticated human action `POST /api/issues/{issueId}/send-back-and-redispatch` is
available only on the same fleet-wide `ORRERY_SEND_BACK_REDISPATCH` gate. It queues one
pending implementation Dispatch only after a caller-owned confirmation on a current idle
Review visit with pinned-commit execution support advertised by the selected Runner.

- **Operation ID:** `operationId` is scoped to the signed-in human and issue in
  `fix_queue_operations` together with a SHA-256 hash of the normalized confirmation,
  feedback and optional instructions and the exact queued result. Identical resubmission
  returns that result after live Contribute access and non-Trash checks; changed input under
  the same ID answers `409 fix_queue_operation_conflict`. The stored result contains no
  Dispatch token; tokens are minted only on acceptance.
- **Links and feedback:** `fix_dispatch_links` links one Dispatch to its confirmation,
  exact feedback comment, fix starting commit and original comparison base when known. One
  confirmation queues one Dispatch; retry may link a fresh confirmation/Dispatch to the same
  original comment without reposting it. Full feedback is carried as separate command
  `feedback` (up to 20,000 characters) from optional `prompt` instructions (up to 16,000).
- **Trash and purge:** operation rows, links and comments stay with a trashed issue for
  restore but are hidden from human and Runner reads while trashed; only feedback-bearing
  Dispatch commands are hidden from the Runner poll, never cancel/input commands. Purge
  deletes the comments/links/operations, clears the fix Dispatch's optional instructions,
  and scrubs `feedback`, `fix` and `prompt` from queued Runner command payloads while
  acknowledging them so a purged fix command is never delivered again. Workspace hard deletion cascades the same rows. Ordinary Send back remains
  available without a confirmation or Runner.

### Staged upgrade and rollback

1. Upgrade every serving instance with `ORRERY_SEND_BACK_REDISPATCH` unset or `false`.
   Ordinary **Send back** and Todo delegation remain available for current clients and older
   Runners throughout rolling restarts.
2. Verify every instance reports the compatible protocol before enabling the gate:

   ```sh
   node scripts/check-review-release.mjs --send-back-redispatch --protocol-only \
     --instance https://orrery-a.example.com \
     --instance https://orrery-b.example.com
   ```

3. Enable `ORRERY_SEND_BACK_REDISPATCH=true` on **every** serving instance together and
   recreate/restart all of them, then verify the all-instance gate:

   ```sh
   node scripts/check-review-release.mjs --send-back-redispatch \
     --instance https://orrery-a.example.com \
     --instance https://orrery-b.example.com
   ```

   To verify both isolated review verification and send-back & re-dispatch together, pass
   `--verification --send-back-redispatch`.
4. To roll back, set `ORRERY_SEND_BACK_REDISPATCH=false` on every serving instance and
   restart/recreate all of them. The gate check immediately reports `disabled` and fails
   closed until re-enabled fleet-wide.

> **Not yet enabled for production:** the #442 baseline establishes the rollout control,
> health contract, release check, and multi-instance CI test fixture only. It does not
> authorize enabling `ORRERY_SEND_BACK_REDISPATCH=true` in production.
