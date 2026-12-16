#!/usr/bin/env bash
# Waits until the GreenMail that .github/actions/greenmail started accepts a login for every user.
set -euo pipefail

pid="${GREENMAIL_PID:?Start GreenMail with .github/actions/greenmail first.}"
log="${GREENMAIL_LOG:?Start GreenMail with .github/actions/greenmail first.}"
read -r -a users <<< "${GREENMAIL_ACCOUNTS:?Start GreenMail with .github/actions/greenmail first.}"

ready() {
  (echo > /dev/tcp/127.0.0.1/3025) 2>/dev/null || return 1
  (echo > /dev/tcp/127.0.0.1/3465) 2>/dev/null || return 1
  for user in "${users[@]}"; do
    curl --insecure --silent --max-time 5 --user "$user" --request NOOP \
      imaps://127.0.0.1:3993/ > /dev/null || return 1
  done
}

for ((attempt = 0; attempt < 60; attempt++)); do
  if ! kill -0 "$pid" 2>/dev/null; then
    cat "$log"
    exit 1
  fi
  if ready; then
    exit 0
  fi
  sleep 1
done
cat "$log"
echo 'GreenMail did not start within 60 seconds.' >&2
kill "$pid"
exit 1
