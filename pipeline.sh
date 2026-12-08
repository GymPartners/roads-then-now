#!/usr/bin/env bash
# Roads Then & Now: build everything end to end.
#
#   ./pipeline.sh                    run all steps, skipping outputs that already exist
#   ./pipeline.sh --force            rebuild everything (except downloads already in data/raw)
#   ./pipeline.sh --from diff        start at a step
#   ./pipeline.sh --only tiles       run a single step
#   ./pipeline.sh --years 2018-2020  limit the yearly steps (snapshots, diff, tiles) to some years
#   ./pipeline.sh --no-basemap       skip the Protomaps basemap download
#   ./pipeline.sh --refresh          fetch fresh history files (e.g. each January), then build only
#                                    what's missing, such as the new year
#
# Steps: download merge snapshots diff tiles basemap manifest report
set -euo pipefail
cd "$(dirname "$0")"

STEPS=(download merge snapshots diff tiles basemap manifest report)
FORCE=0 FROM="" ONLY="" YEARS_ARG="" BASEMAP=1 REFRESH=0

while (( $# )); do
  case "$1" in
    --force) FORCE=1 ;;
    --from) FROM="$2"; shift ;;
    --only) ONLY="$2"; shift ;;
    --years) YEARS_ARG="$2"; shift ;;
    --no-basemap) BASEMAP=0 ;;
    --refresh) REFRESH=1 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done

for s in "$FROM" "$ONLY"; do
  [[ -z "$s" || " ${STEPS[*]} " == *" $s "* ]] || { echo "unknown step: $s (steps: ${STEPS[*]})" >&2; exit 1; }
done

[[ -f .env ]] || { echo "No .env - copy .env.example to .env first" >&2; exit 1; }
set -a; source .env; set +a
START_YEAR="${START_YEAR:-2012}"

if [[ -n "$YEARS_ARG" ]]; then
  if [[ "$YEARS_ARG" =~ ^([0-9]{4})-([0-9]{4})$ ]]; then
    YEARS=$(seq "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" | tr '\n' ' ')
  else
    YEARS="${YEARS_ARG//,/ }"
  fi
else
  YEARS=$(seq "$START_YEAR" "$(date +%Y)" | tr '\n' ' ')
fi

export UID GID="$(id -g)" FORCE YEARS START_YEAR
mkdir -p data/{raw,work,snapshots,geojson,state,logs,tiles}
LOG="data/logs/pipeline-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$LOG") 2>&1

log() { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
run() { docker compose --profile pipeline run --rm -T "$@" 2> >(grep -v -E 'Container .*(Creat|Start)|Network .*Creat' >&2); }

step_download()  { run tools bash /scripts/00_download.sh; }
step_merge()     { run tools bash /scripts/02_merge_clip.sh; }
step_snapshots() { run tools bash /scripts/03_snapshots.sh; }
step_diff()      { run tools python3 /scripts/04_diff.py; }
step_tiles()     { run tippecanoe bash /scripts/05_tiles.sh; }
step_manifest()  { run tools python3 /scripts/06_manifest.py; }
step_report()    { run tools python3 /scripts/07_report.py; }

step_basemap() {
  local out=data/tiles/basemap.pmtiles
  if (( ! BASEMAP )); then log "skip  basemap (--no-basemap)"; return; fi
  if [[ "$FORCE" != "1" && -s "$out" ]]; then log "skip  basemap.pmtiles (exists; use --force to rebuild)"; return; fi
  # Latest daily Protomaps planet build; only the tiles inside our boundary are downloaded (~280 MB).
  local build
  # (curl, not Python urllib: the build list rejects urllib's user agent with a 403)
  build=$(run tools bash -c 'curl -fsSL https://build-metadata.protomaps.dev/builds.json | jq -r ".[-1].key"')
  [[ "$build" == *.pmtiles ]] || { log "ERROR: could not find the latest Protomaps build"; exit 1; }
  log "basemap: extracting from Protomaps build $build"
  run pmtiles extract "https://build.protomaps.com/$build" /data/tiles/basemap.part.pmtiles \
    --region=/data/work/boundary.geojson --maxzoom=15
  mv -f data/tiles/basemap.part.pmtiles "$out"
  log "done  basemap.pmtiles $(du -h "$out" | cut -f1)"
}

started=$SECONDS
if (( REFRESH )); then
  # Past years' snapshots don't change, so only the downloads and merged history are redone.
  log "refresh: removing history downloads and merged history"
  rm -f data/raw/*-internal.osh.pbf data/work/merged.osh.pbf data/work/region.osh.pbf
fi
log "Roads Then & Now pipeline; years: $YEARS; force=$FORCE; log: $LOG"
active=$([[ -z "$FROM" ]] && echo 1 || echo 0)
for s in "${STEPS[@]}"; do
  [[ "$s" == "$FROM" ]] && active=1
  if [[ -n "$ONLY" ]]; then [[ "$s" == "$ONLY" ]] || continue
  elif (( ! active )); then continue; fi
  log "=== $s"
  t0=$SECONDS
  "step_$s"
  log "=== $s finished in $(( SECONDS - t0 ))s"
done
log "pipeline finished in $(( (SECONDS - started) / 60 ))m $(( (SECONDS - started) % 60 ))s"
