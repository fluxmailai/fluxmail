#!/usr/bin/env bash
# Fails the job when it ran longer than its budget in seconds.
#
# The workflow records JOB_STARTED as the job's first step and SETUP_DONE once setup is over.
# Setup over its 15s budget gets a warning, and so does a job over its budget when the dependency
# cache missed (DEPENDENCY_CACHE=cold): a pull request that changes the lockfile installs
# dependencies once, and failing it would keep it out of the merge queue for good.
set -euo pipefail

budget="${1:?Pass the budget in seconds as the first argument.}"
now=$(date +%s)
started="${JOB_STARTED:?The job did not record its start time.}"
if [[ -n "${SETUP_DONE:-}" ]]; then
  setup=$(( SETUP_DONE - started ))
  echo "Setup took ${setup}s of its 15s budget."
  if (( setup > 15 )); then
    echo "::warning::Setup took ${setup}s, over its 15s budget."
  fi
fi
total=$(( now - started ))
echo "The job took ${total}s of its ${budget}s budget."
if (( total > budget )); then
  if [[ "${DEPENDENCY_CACHE:-}" == cold ]]; then
    echo "::warning::The job took ${total}s, over its ${budget}s budget, because it installed dependencies the cache didn't have."
  elif (( ${UNTIMED_TEST_FILES:-0} > 0 )); then
    echo "::warning::The job took ${total}s, over its ${budget}s budget, with ${UNTIMED_TEST_FILES} test files main hasn't timed yet. main records their times once they land."
  else
    echo "::error::The job took ${total}s, over its ${budget}s budget."
    exit 1
  fi
fi
