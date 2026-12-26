#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
verify=.agents/skills/verify-orrery/scripts/orrery-verify.sh
export ORRERY_VERIFY_BASE="$(mktemp -d)"
cleanup() {
  for dir in "$ORRERY_VERIFY_BASE"/*; do
    if [[ -f "$dir/env" ]]; then "$verify" down "$dir"; fi
  done
}
trap cleanup EXIT
export BOOTSTRAP_SECRET="$(openssl rand -hex 24)" ORRERY_ENCRYPTION_KEY="$(openssl rand -base64 32)"
"$verify" up
source "$ORRERY_VERIFY_BASE"/*/env
export ORRERY_URL="$URL" ORRERY_PERF_RUN=1
export ORRERY_PERF_REPORT="$(realpath -m "${ORRERY_PERF_REPORT:-$RUN_DIR/evidence/performance.json}")"
if [[ -n "${ORRERY_PERF_BASELINE:-}" ]]; then
  ORRERY_PERF_BASELINE="$(realpath "$ORRERY_PERF_BASELINE")"
  if [[ "$ORRERY_PERF_REPORT" == "$ORRERY_PERF_BASELINE" ]]; then
    echo 'Choose a separate report file to preserve the baseline.' >&2
    exit 1
  fi
fi
echo "Performance report: $ORRERY_PERF_REPORT"
pnpm --filter @orrery/e2e exec playwright test performance.spec.ts --output="$RUN_DIR/playwright"
