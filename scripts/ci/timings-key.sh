#!/usr/bin/env bash
# Prints the cache key of the newest test times main saved before this workflow run was created,
# or nothing when there are none.
#
# Every test shard has to split the files the same way, so they all have to read the same times.
# The shards start at different moments, and a re-run starts much later, while main keeps saving
# new times. Times saved before the run was created are the same set whenever a shard looks, so
# every shard and every attempt picks the same entry. This also gives merge queue entries, whose
# base commit has no times of its own, the times main recorded last.
set -euo pipefail

repo="${GITHUB_REPOSITORY:?}"
run="${GITHUB_RUN_ID:?}"
# Whole seconds, so an entry saved in the same second as the run was created never counts.
created=$(gh api "repos/$repo/actions/runs/$run" --jq '.created_at | sub("\\.[0-9]+"; "") | fromdate')
# Every page, so a re-run long after the run was created still finds the entry its other shards used,
# however many newer entries main has saved since.
keys=$(gh api --paginate \
  "repos/$repo/actions/caches?key=test-timings-&ref=refs/heads/main&sort=created_at&direction=desc&per_page=100" \
  --jq ".actions_caches[] | select((.created_at | sub(\"\\\\.[0-9]+\"; \"\") | fromdate) < $created) | .key")
printf '%s\n' "$keys" | sed -n '1p'
