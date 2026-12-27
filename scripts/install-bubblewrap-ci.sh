#!/usr/bin/env bash
# Install and enable bubblewrap for the confinement tests and the real-Runner
# e2e browser specs. Ubuntu restricts unprivileged user namespaces through
# AppArmor; grant that one permission to /usr/bin/bwrap only, as Ubuntu
# documents for a single application, so every other process keeps the
# restriction. Images without the restriction need nothing here, and a failed
# load fails the job rather than being ignored.
set -euo pipefail

sudo apt-get update
sudo apt-get install -y bubblewrap apparmor util-linux
prlimit --version

knob=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
if [ ! -f "$knob" ] || [ "$(cat "$knob")" != "1" ]; then
  echo "Unprivileged user namespaces are not AppArmor-restricted here; nothing to grant."
  exit 0
fi

sudo tee /etc/apparmor.d/bwrap >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/bwrap
