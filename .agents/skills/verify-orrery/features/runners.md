# Local Runners, device enrollment, and Live Session Studio

Outbound-only local Runner hosts (`orrery-runner`) enroll via an 8-character device code at `/device`, appear in the workspace `Runners` fleet tab (`/workspaces/$workspaceId`), accept owner-only issue dispatches from `Delegate to Runner` on `/issues/$issueId`, and stream structured ACP activity into **Live Session Studio** (`/live/$runnerId/$dispatchId`).

## Sub-features

- `device-enrollment` `POST /api/runners/device-codes` (`hostDisplayName`, `platform`, `verifierHash`) → signed-in human approves at `/device?code=XXXX-XXXX` (`POST /api/runners/device-codes/{userCode}/approve`) → runner exchanges credential (`POST /api/runners/device-codes/token`).
- `runner-fleet` `POST /api/runners/register`, `PUT /api/runners/{runnerId}/catalog`, `GET /api/workspaces/{workspaceId}/runners`, and one-click host revocation (`POST /api/runner-hosts/{hostId}/revoke`) in the workspace `Runners` tab.
- `dispatch-and-stream` `POST /api/issues/{issueId}/dispatches` (owner-only, with optional `harness`, `model`, `effort`, `prompt`), `POST /api/runners/{runnerId}/dispatches/{dispatchId}/accept`, `POST /api/runners/{runnerId}/dispatches/{dispatchId}/stream`, and `GET /api/runners/{runnerId}/dispatches/{dispatchId}/stream`.
- `live-studio` `/live/$runnerId/$dispatchId?issueId=&workspaceId=` renders a steady connection badge (`Live` / `Connected` / `Connecting` / `Reconnecting` / `Replay` — never toggling on 1s background polls), `[data-studio-options]` (harness, agent, model, effort), `[data-studio-branch]`, `[data-studio-lease]`, stream category filters, owner-only `Raw output` toggle, context rail (`Dispatch prompt`, `Agent Plan`, `Worktree Changed Files`, `Child Workers`, `Host Health`), inline `Needs input` / `Stop Agent`, and uncertain-dispatch resolution.

## Driver (`runner-verify.sh`)

Use the driver instead of hand-building runner HTTP calls. Preconditions: `orrery-verify.sh up` booted the instance and `orrery-verify.sh doctor $RUN_DIR` exits 0. On a fresh instance pass the same `BOOTSTRAP_SECRET` to `orrery-verify.sh up` and `runner-verify.sh up`; if `$RUN_DIR/admin.jar` is absent after setup, the script signs in with `RUNNER_VERIFY_EMAIL` / `RUNNER_VERIFY_PASSWORD` (defaults `runner-verify@orrery.test` / `runner-verify-password`).

```bash
SK=.agents/skills/verify-orrery/scripts
BOOTSTRAP_SECRET=$(openssl rand -hex 24) $SK/orrery-verify.sh up
$SK/runner-verify.sh up "$RUN_DIR" | tee "$RUN_DIR/evidence/runner-up.txt"
$SK/runner-verify.sh doctor "$RUN_DIR" | tee "$RUN_DIR/evidence/runner-doctor.txt"
```

`up` creates a dedicated workspace/project/agent, runs the real `apps/runner/src/main.ts login --server "$URL"`, reads the printed user code from `$RUN_DIR/runner-login.log` and approves it through the REST API, then starts the real `orrery-runner start` with `--harness custom --acp-command node --acp-arg apps/runner/src/stub-acp.ts`. It isolates all XDG tiers under `$RUN_DIR/runner/xdg/{config,data,state,cache}`, the git checkout under `$RUN_DIR/runner/repo`, worktrees under `$RUN_DIR/runner/worktrees`, ACP events in `$RUN_DIR/runner/acp-marker.jsonl`, and gives the runner a PATH with only symlinked `node` and `git` under `$RUN_DIR/runner/bin/` so host-installed presets never pollute the catalog. It waits for the runner and the `custom` harness catalog to appear `online` in `GET /api/workspaces/$WS/runners`, prints topology fields, and writes `$RUN_DIR/runner/topology.json` plus `$RUN_DIR/runner/fleet-online.json`. Runtime output is `$RUN_DIR/runner.log`; the host credential stays only in the isolated data dir (0600).

`dispatch` creates an issue and delegates it to the recorded runner (no harness flag needed: the stub is the runner default), writes `$RUN_DIR/runner/last-dispatch.json`, and prints `ISSUE_ID`, `DISPATCH_ID`, `RUNNER_ID`, `LIVE_URL`, `LIVE_PATH`:

```bash
printf 'chunk-hang\n' > "$RUN_DIR/runner/acp-mode.txt"   # keep the session active for Live Studio; default is normal
$SK/runner-verify.sh dispatch "$RUN_DIR" --title "Live studio check" \
  --prompt "Verify the real runner stream" | tee "$RUN_DIR/evidence/dispatch.txt"
cp "$RUN_DIR/runner/last-dispatch.json" "$RUN_DIR/evidence/dispatch-created.json"
```

`doctor` is read-only: it confirms the recorded pid is alive and is our `apps/runner/src/main.ts` process, and that the runner host and runner are online in the workspace fleet. `down` sends SIGTERM only to the recorded runner pid (with a cmdline guard) and keeps `$RUN_DIR/evidence`, `$RUN_DIR/runner.log`, `$RUN_DIR/runner-login.log`, and `$RUN_DIR/runner/` state; always follow with `$SK/orrery-verify.sh down "$RUN_DIR"`.

## Live Session Studio proof

After dispatch, wait until the issue has an active work session and stream chunks, then drive `/live/$RID/$DID?issueId=$IID&workspaceId=$WS` with `browse.mjs`. The unauthenticated route redirects to `/signin?next=…`, so fill the admin credentials and sign in; `--expect-steady` samples a selector for `--steady-ms` and fails if the text changes across polls:

```bash
node "$SK/browse.mjs" "$RUN_DIR" "$LIVE_PATH" --allow-http 401 \
  --fill "Email=runner-verify@orrery.test" --fill "Password=runner-verify-password" \
  --click-button "Sign in" --slug live-studio \
  --expect-role "heading:Live Session Studio" \
  --expect-steady "[data-studio-connection]=Live" --steady-ms 3000 \
  >"$RUN_DIR/evidence/live-studio.json"
```

Inspect side effects:

```bash
# Active/ended dispatch + work session + stream chunks
curl -fsS -b "$RUN_DIR/admin.jar" "$URL/api/issues/$ISSUE_ID/dispatches" | tee "$RUN_DIR/evidence/dispatch-created.json"
curl -fsS -b "$RUN_DIR/admin.jar" "$URL/api/runners/$RID/dispatches/$DID/stream?afterSeq=0" \
  | tee "$RUN_DIR/evidence/live-studio-stream.json"
docker exec "$CONTAINER" psql -U orrery -d orrery -c \
  "SELECT id, host_id, display_name FROM runner_hosts; SELECT id, host_id, project_id, display_name FROM runners; SELECT id, runner_id, issue_id, state, harness FROM runner_dispatches; SELECT id, status FROM work_sessions;" \
  | tee "$RUN_DIR/evidence/db-state.txt"
find "$RUN_DIR/runner/xdg/state" -maxdepth 4 -printf '%M %p\n' | sort | tee "$RUN_DIR/evidence/runner-spool.txt"
# after the session ends, $RUN_DIR/runner/xdg/state/orrery/runs/ must have no attempt files
jq -c 'select(.level == "error" or .level == "warn")' "$RUN_DIR/server.log" \
  >"$RUN_DIR/evidence/log-checks.txt"
```

A completed normal turn flushes and prunes its local spool attempt directory under `$RUN_DIR/runner/xdg/state/orrery/runs/`; a hanging `chunk-hang` session keeps its spool until cancelled/ended. Tree the state dir (`find "$RUN_DIR/runner/xdg"`) to confirm config/data/state/cache stayed inside `$RUN_DIR/runner/`.

## Gotchas

- `POST /api/runners/device-codes` requires `hostDisplayName` (not `displayName`) and a 64-hex lowercase `verifierHash` (`sha256(verifier)`).
- Raw stream chunks (`visibility: "owner_only"`) are filtered server-side for every non-owner, including system administrators.
- `chunk-hang` leaves the session active until cancelled; stop the work session or tear down with `runner-verify.sh down` then `orrery-verify.sh down`.
- `runner-verify.sh down` never kills by name; it only stops the recorded pid and preserves runner logs/state for evidence.
