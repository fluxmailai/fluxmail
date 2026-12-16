#!/usr/bin/env bash
# Fails the job when it ran longer than its budget in seconds, or when its setup took over 15s.
# The workflow records JOB_STARTED as the job's first step and SETUP_DONE once setup is over.
set -euo pipefail

budget="${1:?Pass the job's budget in seconds.}"
now=$(date +%s)
started="${JOB_STARTED:?The job did not record its start time.}"
failed=0
if [[ -n "${SETUP_DONE:-}" ]]; then
  setup=$(( SETUP_DONE - started ))
  echo "Setup took ${setup}s of its 15s budget."
  if (( setup > 15 )); then
    echo "::error::Setup took ${setup}s, over its 15s budget."
    failed=1
  fi
fi
total=$(( now - started ))
echo "The job took ${total}s of its ${budget}s budget."
if (( total > budget )); then
  echo "::error::The job took ${total}s, over its ${budget}s budget."
  failed=1
fi
exit "$failed"
