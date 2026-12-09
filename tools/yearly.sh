#!/usr/bin/env bash
# The yearly update, run by the timer (tools/install-timer.sh) early each January:
# fresh history download, build the new year (everything else is reused), then publish a release.
# Logs go to data/logs/. Exit status is non-zero if any step fails.
set -euo pipefail
cd "$(dirname "$0")/.."
log="data/logs/yearly-$(date +%Y%m%d-%H%M%S).log"
mkdir -p data/logs
{
  echo "yearly update started $(date -Is)"
  ./pipeline.sh --refresh
  if [[ "${RELEASE:-1}" == "1" ]]; then tools/release.sh; fi
  echo "yearly update finished $(date -Is)"
} >>"$log" 2>&1
