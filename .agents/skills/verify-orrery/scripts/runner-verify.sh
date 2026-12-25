#!/usr/bin/env bash
# Enroll, run, inspect, dispatch through, and stop the real local Runner CLI
# against an isolated Orrery instance started by orrery-verify.sh.
#   runner-verify.sh up <rundir>                 enroll + start orrery-runner
#   runner-verify.sh doctor <rundir>             check runner pid and fleet presence
#   runner-verify.sh dispatch <rundir> [flags]   create an issue and dispatch it
#   runner-verify.sh down <rundir>               stop only the recorded runner pid
set -euo pipefail

ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
RUNNER_MAIN="$ROOT/apps/runner/src/main.ts"
STUB_ACP="$ROOT/apps/runner/src/stub-acp.ts"
# Resolve the real node binary (not a version-manager shim) before isolating XDG dirs.
if [ -z "${NODE_BIN:-}" ]; then
  NODE_BIN="$(node -p 'process.execPath' 2>/dev/null || command -v node || true)"
fi

die() { echo "runner-verify: $*" >&2; exit 1; }

usage() {
  cat >&2 <<'EOF'
usage:
  runner-verify.sh up <rundir>
  runner-verify.sh doctor <rundir>
  runner-verify.sh dispatch <rundir> [--title TEXT] [--prompt TEXT] [--harness ID]
  runner-verify.sh down <rundir>
EOF
  exit 2
}

load_run() {
  RUN_DIR="${1:-}"
  [ -n "$RUN_DIR" ] || usage
  [ -d "$RUN_DIR" ] || die "no run directory at $RUN_DIR"
  RUN_DIR="$(cd "$RUN_DIR" && pwd)"
  [ -f "$RUN_DIR/env" ] || die "no Orrery instance at $RUN_DIR (run orrery-verify.sh up first)"
  # shellcheck disable=SC1091
  . "$RUN_DIR/env"
  : "${URL:?missing URL in $RUN_DIR/env}"
  JAR="$RUN_DIR/admin.jar"
  TOPO="$RUN_DIR/runner/topology.json"
}

runner_is_ours() {
  local pid="${1:-}"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null &&
    tr '\0' ' ' </proc/"$pid"/cmdline 2>/dev/null | grep -q 'apps/runner/src/main.ts'
}

# Ensure a signed-in human browser session in $RUN_DIR/admin.jar. On a fresh
# instance this bootstraps the first administrator from BOOTSTRAP_SECRET.
admin_session() {
  if curl -fsS -b "$JAR" "$URL/api/auth/session" >/dev/null 2>&1; then return 0; fi
  rm -f "$JAR"
  local email="${RUNNER_VERIFY_EMAIL:-${ORRERY_ADMIN_EMAIL:-runner-verify@orrery.test}}"
  local password="${RUNNER_VERIFY_PASSWORD:-${ORRERY_ADMIN_PASSWORD:-runner-verify-password}}"
  local setup
  setup="$(curl -fsS "$URL/api/setup/status" | jq -r '.setupComplete')"
  if [ "$setup" != "true" ]; then
    local secret="${BOOTSTRAP_SECRET:-${ORRERY_BOOTSTRAP_SECRET:-}}"
    [ -n "$secret" ] || die "setup is open; set BOOTSTRAP_SECRET (or ORRERY_BOOTSTRAP_SECRET) to bootstrap, and use the same value as orrery-verify.sh up"
    local payload response code body
    payload="$(jq -nc --arg secret "$secret" --arg email "$email" --arg password "$password" \
      '{secret:$secret,email:$email,password:$password}')"
    response="$(curl -sS -X POST "$URL/api/setup/admin" -H 'content-type: application/json' \
      -d "$payload" -w $'\n%{http_code}')"
    code="${response##*$'\n'}"
    body="${response%$'\n'*}"
    [ "$code" = "201" ] || die "bootstrap failed ($code): $body"
  fi
  local payload response code body
  payload="$(jq -nc --arg email "$email" --arg password "$password" '{email:$email,password:$password}')"
  response="$(curl -sS -c "$JAR" -X POST "$URL/api/auth/login" \
    -H 'content-type: application/json' -d "$payload" -w $'\n%{http_code}')"
  code="${response##*$'\n'}"
  body="${response%$'\n'*}"
  [ "$code" = "200" ] || die "admin sign-in failed ($code); set RUNNER_VERIFY_EMAIL/RUNNER_VERIFY_PASSWORD or sign in at $RUN_DIR/admin.jar: $body"
}

fleet_json() {
  curl -fsS -b "$JAR" "$URL/api/workspaces/$WORKSPACE_ID/runners"
}

cmd_up() {
  load_run "${1:-}"
  [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || die "node is not on PATH"
  [ -f "$RUNNER_MAIN" ] || die "missing runner entrypoint $RUNNER_MAIN"
  [ -f "$STUB_ACP" ] || die "missing stub ACP harness $STUB_ACP"

  if [ -f "$RUN_DIR/runner.pid" ]; then
    local old_pid
    old_pid="$(cat "$RUN_DIR/runner.pid")"
    if runner_is_ours "$old_pid"; then
      echo "runner already running (pid $old_pid)"
      if [ -f "$TOPO" ]; then
        jq -r '"RUNNER_ID=\(.runnerId)\nHOST_ID=\(.hostId)\nWORKSPACE_ID=\(.workspaceId)\nPROJECT_ID=\(.projectId)\nAGENT_ID=\(.agentId)\nRUNNER_REPO=\(.repo)\nTOPOLOGY=\(.topology)"' "$TOPO"
      fi
      return 0
    fi
    rm -f "$RUN_DIR/runner.pid"
  fi

  mkdir -p "$RUN_DIR/runner"/{xdg/config,xdg/data,xdg/state,xdg/cache,repo,worktrees}
  RUNNER_REPO="$RUN_DIR/runner/repo"
  if [ ! -d "$RUNNER_REPO/.git" ]; then
    git init -q "$RUNNER_REPO"
    git -C "$RUNNER_REPO" config user.email runner-verify@orrery.test
    git -C "$RUNNER_REPO" config user.name "Runner Verify"
    printf 'runner verification checkout\n' >"$RUNNER_REPO/README.md"
    git -C "$RUNNER_REPO" add README.md
    git -C "$RUNNER_REPO" commit -qm "initial"
  fi
  local mode_file="$RUN_DIR/runner/acp-mode.txt"
  [ -f "$mode_file" ] || printf 'normal\n' >"$mode_file"
  : >"$RUN_DIR/runner/acp-marker.jsonl"

  admin_session

  local workspace_id="" project_id="" agent_id=""
  if [ -f "$TOPO" ]; then
    workspace_id="$(jq -r '.workspaceId // empty' "$TOPO")"
    project_id="$(jq -r '.projectId // empty' "$TOPO")"
    agent_id="$(jq -r '.agentId // empty' "$TOPO")"
    if [ -n "$workspace_id" ] && ! curl -fsS -b "$JAR" "$URL/api/workspaces/$workspace_id" >/dev/null 2>&1; then
      workspace_id=""; project_id=""; agent_id=""
    fi
  fi
  local suffix
  suffix="$(basename "$RUN_DIR")-$$"
  local project_key
  project_key="RV$("$NODE_BIN" -e 'console.log(require("crypto").randomBytes(3).toString("hex").toUpperCase())')"
  if [ -z "$workspace_id" ]; then
    local ws_body
    ws_body="$(curl -fsS -b "$JAR" -X POST "$URL/api/workspaces" \
      -H 'content-type: application/json' \
      -d "$(jq -nc --arg name "Runner Verify $suffix" '{name:$name}')")"
    workspace_id="$(printf '%s' "$ws_body" | jq -r '.id')"
  fi
  if [ -z "$project_id" ]; then
    local project_body
    project_body="$(curl -fsS -b "$JAR" -X POST "$URL/api/workspaces/$workspace_id/projects" \
      -H 'content-type: application/json' \
      -d "$(jq -nc --arg name "Runner Verify" --arg key "$project_key" '{name:$name,key:$key}')")"
    project_id="$(printf '%s' "$project_body" | jq -r '.id')"
  fi
  if [ -z "$agent_id" ]; then
    local agent_body
    agent_body="$(curl -fsS -b "$JAR" -X POST "$URL/api/agents" \
      -H 'content-type: application/json' \
      -d "$(jq -nc --arg name "runner-verify-$suffix" '{name:$name}')")"
    agent_id="$(printf '%s' "$agent_body" | jq -r '.id')"
  fi

  export XDG_CONFIG_HOME="$RUN_DIR/runner/xdg/config"
  export XDG_DATA_HOME="$RUN_DIR/runner/xdg/data"
  export XDG_STATE_HOME="$RUN_DIR/runner/xdg/state"
  export XDG_CACHE_HOME="$RUN_DIR/runner/xdg/cache"
  export STUB_ACP_MODE_FILE="$mode_file"
  export STUB_ACP_MARKER="$RUN_DIR/runner/acp-marker.jsonl"
  unset ORRERY_URL ORRERY_RUNNER_CONFIG_DIR ORRERY_RUNNER_DATA_DIR ORRERY_RUNNER_STATE_DIR \
    ORRERY_RUNNER_CACHE_DIR ORRERY_ACP_COMMAND ORRERY_ACP_ARGS

  local host_name="${RUNNER_VERIFY_HOST_NAME:-runner-verify-$(basename "$RUN_DIR")}"
  local platform
  platform="$("$NODE_BIN" -p '`${process.platform}-${process.arch}`')"
  local login_log="$RUN_DIR/runner-login.log"
  "$NODE_BIN" "$RUNNER_MAIN" login --server "$URL" --host-name "$host_name" \
    --platform "$platform" --poll-ms 100 >"$login_log" 2>&1 &
  local login_pid=$!
  local user_code=""
  for _ in $(seq 1 150); do
    if [ -f "$login_log" ]; then
      user_code="$(sed -n 's/^User code: //p' "$login_log" | head -n 1)"
      [ -n "$user_code" ] && break
    fi
    kill -0 "$login_pid" 2>/dev/null || break
    sleep 0.1
  done
  if [ -z "$user_code" ]; then
    kill "$login_pid" 2>/dev/null || true
    wait "$login_pid" 2>/dev/null || true
    [ -f "$login_log" ] && tail -20 "$login_log" >&2
    die "orrery-runner login did not print a user code"
  fi
  if ! curl -fsS -b "$JAR" -X POST "$URL/api/runners/device-codes/$user_code/approve" \
    -H 'content-type: application/json' -d '{}' >/dev/null; then
    kill "$login_pid" 2>/dev/null || true
    wait "$login_pid" 2>/dev/null || true
    die "device-code approval failed for $user_code"
  fi
  for _ in $(seq 1 150); do
    kill -0 "$login_pid" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 "$login_pid" 2>/dev/null; then
    kill "$login_pid" 2>/dev/null || true
    wait "$login_pid" 2>/dev/null || true
    tail -20 "$login_log" >&2 || true
    die "orrery-runner login timed out waiting for token exchange"
  fi
  if ! wait "$login_pid"; then
    tail -20 "$login_log" >&2 || true
    die "orrery-runner login failed"
  fi

  local credential_file="$XDG_DATA_HOME/orrery/runner-credential.json"
  [ -f "$credential_file" ] || die "runner credential was not saved to $credential_file"
  local host_id
  host_id="$(jq -r '.hostId // empty' "$credential_file")"
  [ -n "$host_id" ] || die "runner credential has no hostId"

  local runner_name="${RUNNER_VERIFY_RUNNER_NAME:-runner-verify-$(basename "$RUN_DIR")}"
  local runner_bin="$RUN_DIR/runner/bin"
  mkdir -p "$runner_bin"
  ln -sf "$NODE_BIN" "$runner_bin/node"
  ln -sf "$(command -v git)" "$runner_bin/git"
  (
    # Keep host-installed presets (opencode, grok, cursor, ...) out of discovery:
    # the only advertised Harness should be the deterministic stub override.
    export PATH="$runner_bin"
    exec "$NODE_BIN" "$RUNNER_MAIN" start \
      --server "$URL" \
      --workspace "$workspace_id" \
      --project "$project_id" \
      --agent "$agent_id" \
      --name "$runner_name" \
      --repo "$RUNNER_REPO" \
      --concurrency 1 \
      --heartbeat-ms 1000 \
      --lease-renew-ms 5000 \
      --cancel-grace-ms 500 \
      --harness custom \
      --acp-command "$NODE_BIN" \
      --acp-arg "$STUB_ACP" \
      --worktree-root "$RUN_DIR/runner/worktrees"
  ) >"$RUN_DIR/runner.log" 2>&1 </dev/null &
  local runner_pid=$!
  echo "$runner_pid" >"$RUN_DIR/runner.pid"

  WORKSPACE_ID="$workspace_id"
  local runner_id="" presence="" online=0 fleet latest_fleet="$RUN_DIR/runner/fleet-online.json"
  for _ in $(seq 1 240); do
    if ! kill -0 "$runner_pid" 2>/dev/null; then
      tail -30 "$RUN_DIR/runner.log" >&2 || true
      die "orrery-runner exited during startup"
    fi
    fleet="$(fleet_json 2>/dev/null || true)"
    if [ -n "$fleet" ]; then
      runner_id="$(printf '%s' "$fleet" | jq -r --arg host "$host_id" --arg project "$project_id" \
        '.hosts[]? | select(.host.id == $host) | .runners[]? | select(.projectId == $project) | .id' | head -n 1)"
      presence="$(printf '%s' "$fleet" | jq -r --arg id "$runner_id" \
        '[.hosts[]?.runners[]? | select(.id == $id) | .presence] | first // empty')"
      local custom_catalog
      custom_catalog="$(printf '%s' "$fleet" | jq -r --arg id "$runner_id" \
        '[.hosts[]?.runners[]? | select(.id == $id) | .harnessCatalog.harnesses[]? | select(.id == "custom") | .id] | first // empty')"
      if [ -n "$runner_id" ] && [ "$presence" = "online" ] && [ "$custom_catalog" = "custom" ]; then
        printf '%s\n' "$fleet" >"$latest_fleet"
        online=1
        break
      fi
    fi
    sleep 0.25
  done
  if [ "$online" != "1" ]; then
    echo "last runner_id='$runner_id' presence='$presence'" >&2
    tail -30 "$RUN_DIR/runner.log" >&2 || true
    die "runner did not become online with the stub catalog; see $RUN_DIR/runner.log"
  fi

  jq -n \
    --arg runDir "$RUN_DIR" --arg url "$URL" \
    --arg workspaceId "$workspace_id" --arg projectId "$project_id" --arg agentId "$agent_id" \
    --arg hostId "$host_id" --arg runnerId "$runner_id" \
    --arg hostName "$host_name" --arg runnerName "$runner_name" \
    --arg repo "$RUNNER_REPO" --arg xdgConfigHome "$XDG_CONFIG_HOME" \
    --arg xdgDataHome "$XDG_DATA_HOME" --arg xdgStateHome "$XDG_STATE_HOME" \
    --arg xdgCacheHome "$XDG_CACHE_HOME" --arg acpModeFile "$mode_file" \
    --arg acpMarker "$STUB_ACP_MARKER" --arg runnerLog "$RUN_DIR/runner.log" \
    --arg loginLog "$login_log" --arg topology "$TOPO" \
    --argjson pid "$runner_pid" \
    '{runDir:$runDir,url:$url,workspaceId:$workspaceId,projectId:$projectId,agentId:$agentId,
      hostId:$hostId,runnerId:$runnerId,hostName:$hostName,runnerName:$runnerName,repo:$repo,
      xdgConfigHome:$xdgConfigHome,xdgDataHome:$xdgDataHome,xdgStateHome:$xdgStateHome,
      xdgCacheHome:$xdgCacheHome,acpModeFile:$acpModeFile,acpMarker:$acpMarker,
      runnerLog:$runnerLog,loginLog:$loginLog,topology:$topology,pid:$pid}' >"$TOPO"
  cat >"$RUN_DIR/runner/runner.env" <<EOF
RUNNER_ID=$runner_id
RUNNER_HOST_ID=$host_id
RUNNER_WORKSPACE_ID=$workspace_id
RUNNER_PROJECT_ID=$project_id
RUNNER_AGENT_ID=$agent_id
RUNNER_REPO=$RUNNER_REPO
EOF
  echo "RUN_DIR=$RUN_DIR"
  echo "URL=$URL"
  echo "RUNNER_ID=$runner_id"
  echo "HOST_ID=$host_id"
  echo "WORKSPACE_ID=$workspace_id"
  echo "PROJECT_ID=$project_id"
  echo "AGENT_ID=$agent_id"
  echo "RUNNER_PID=$runner_pid"
  echo "RUNNER_REPO=$RUNNER_REPO"
  echo "RUNNER_LOG=$RUN_DIR/runner.log"
  echo "TOPOLOGY=$TOPO"
}

cmd_doctor() {
  load_run "${1:-}"
  local fail=0
  ok()  { echo "ok    $*"; }
  bad() { echo "FAIL  $*"; fail=1; }
  local pid
  pid="$(cat "$RUN_DIR/runner.pid" 2>/dev/null || true)"
  if runner_is_ours "$pid"; then
    ok "runner process $pid is up"
  else
    bad "runner process not running (see $RUN_DIR/runner.log)"
  fi
  [ -f "$RUN_DIR/runner.log" ] && ok "runner log $RUN_DIR/runner.log" || bad "no runner log"
  if [ ! -f "$TOPO" ]; then
    bad "no runner topology at $TOPO"
    exit "$fail"
  fi
  local runner_id host_id
  runner_id="$(jq -r '.runnerId // empty' "$TOPO")"
  host_id="$(jq -r '.hostId // empty' "$TOPO")"
  WORKSPACE_ID="$(jq -r '.workspaceId // empty' "$TOPO")"
  local fleet
  fleet="$(fleet_json 2>/dev/null || true)"
  if [ -z "$fleet" ]; then
    bad "could not read workspace runner fleet (server or admin session unavailable)"
  else
    local host_presence runner_presence
    host_presence="$(printf '%s' "$fleet" | jq -r --arg id "$host_id" \
      '[.hosts[]? | select(.host.id == $id) | .presence] | first // empty')"
    runner_presence="$(printf '%s' "$fleet" | jq -r --arg id "$runner_id" \
      '[.hosts[]?.runners[]? | select(.id == $id) | .presence] | first // empty')"
    case "$host_presence" in
      online|busy) ok "host $host_id is online (presence=$host_presence)";;
      "") bad "host $host_id not in workspace fleet";;
      *) bad "host $host_id is $host_presence";;
    esac
    case "$runner_presence" in
      online|busy) ok "runner $runner_id is online (presence=$runner_presence)";;
      "") bad "runner $runner_id not in workspace fleet";;
      *) bad "runner $runner_id is $runner_presence";;
    esac
  fi
  exit "$fail"
}

cmd_dispatch() {
  load_run "${1:-}"
  shift || true
  local title="Runner verification dispatch" prompt="" harness=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --title) [ "$#" -ge 2 ] || usage; title="$2"; shift 2;;
      --prompt) [ "$#" -ge 2 ] || usage; prompt="$2"; shift 2;;
      --harness) [ "$#" -ge 2 ] || usage; harness="$2"; shift 2;;
      *) usage;;
    esac
  done
  [ -f "$TOPO" ] || die "no runner topology at $TOPO (run up first)"
  local runner_id workspace_id project_id
  runner_id="$(jq -r '.runnerId' "$TOPO")"
  workspace_id="$(jq -r '.workspaceId' "$TOPO")"
  project_id="$(jq -r '.projectId' "$TOPO")"
  local issue_body issue_id
  issue_body="$(curl -fsS -b "$JAR" -X POST "$URL/api/projects/$project_id/issues" \
    -H 'content-type: application/json' \
    -d "$(jq -nc --arg title "$title" '{title:$title}')")"
  issue_id="$(printf '%s' "$issue_body" | jq -r '.id')"
  local dispatch_body dispatch_response dispatch_id
  dispatch_body="$(jq -nc --arg runnerId "$runner_id" \
    --arg prompt "$prompt" --arg harness "$harness" \
    '{runnerId:$runnerId} + (if $prompt != "" then {prompt:$prompt} else {} end)
      + (if $harness != "" then {harness:$harness} else {} end)')"
  dispatch_response="$(curl -fsS -b "$JAR" -X POST "$URL/api/issues/$issue_id/dispatches" \
    -H 'content-type: application/json' -d "$dispatch_body")"
  dispatch_id="$(printf '%s' "$dispatch_response" | jq -r '.id')"
  jq -n --arg issueId "$issue_id" --arg dispatchId "$dispatch_id" \
    --arg runnerId "$runner_id" --arg workspaceId "$workspace_id" \
    --arg projectId "$project_id" \
    --argjson dispatch "$dispatch_response" \
    '{issueId:$issueId,dispatchId:$dispatchId,runnerId:$runnerId,workspaceId:$workspaceId,
      projectId:$projectId,dispatch:$dispatch}' >"$RUN_DIR/runner/last-dispatch.json"
  local live_query live_url
  live_query="issueId=$("$NODE_BIN" -p 'encodeURIComponent(process.argv[1])' "$issue_id")&workspaceId=$("$NODE_BIN" -p 'encodeURIComponent(process.argv[1])' "$workspace_id")"
  live_url="$URL/live/$runner_id/$dispatch_id?$live_query"
  echo "ISSUE_ID=$issue_id"
  echo "DISPATCH_ID=$dispatch_id"
  echo "RUNNER_ID=$runner_id"
  echo "LIVE_URL=$live_url"
  echo "LIVE_PATH=/live/$runner_id/$dispatch_id?$live_query"
}

cmd_down() {
  load_run "${1:-}"
  local pid
  pid="$(cat "$RUN_DIR/runner.pid" 2>/dev/null || true)"
  local stopped=0
  if [ -n "$pid" ] && runner_is_ours "$pid"; then
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 100); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null && runner_is_ours "$pid"; then
      kill -KILL "$pid" 2>/dev/null || true
      for _ in $(seq 1 20); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.05
      done
    fi
    if kill -0 "$pid" 2>/dev/null; then
      echo "runner-verify: runner pid $pid did not stop" >&2
      exit 1
    fi
    stopped=1
    echo "stopped runner pid $pid"
  elif [ -n "$pid" ]; then
    echo "recorded runner pid $pid is not running or no longer ours"
  else
    echo "no runner pid recorded in $RUN_DIR"
  fi
  rm -f "$RUN_DIR/runner.pid"
  echo "runner stopped; evidence kept in $RUN_DIR/evidence; logs kept in $RUN_DIR/runner.log and $RUN_DIR/runner-login.log"
}

CMD="${1:-}"
case "$CMD" in
  up) shift; cmd_up "${1:-}";;
  doctor) shift; cmd_doctor "${1:-}";;
  dispatch)
    shift
    run_arg="${1:-}"; shift || true
    cmd_dispatch "$run_arg" "$@"
    ;;
  down) shift; cmd_down "${1:-}";;
  *) usage;;
esac
