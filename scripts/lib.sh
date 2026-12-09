# Shared helpers for pipeline scripts (sourced, not executed).
# FORCE=1 rebuilds outputs that already exist.

FORCE="${FORCE:-0}"

# Smaller libosmium read-ahead queues to keep memory down on an 8 GB host.
export OSMIUM_MAX_INPUT_QUEUE_SIZE="${OSMIUM_MAX_INPUT_QUEUE_SIZE:-2}"
export OSMIUM_MAX_OSMDATA_QUEUE_SIZE="${OSMIUM_MAX_OSMDATA_QUEUE_SIZE:-2}"

log() { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
die() { log "ERROR: $*"; exit 1; }

# need_build OUTPUT: true when OUTPUT is missing/empty or FORCE=1.
need_build() {
  [[ "$FORCE" == "1" || ! -s "$1" ]] && return 0
  log "skip  $(basename "$1") (exists; use --force to rebuild)"
  return 1
}

# timed LABEL CMD...: run CMD and log how long it took.
timed() {
  local label="$1"; shift
  local t0=$SECONDS
  "$@" || die "$label failed"
  log "done  $label in $(( SECONDS - t0 ))s"
}

# commit PART FINAL: move a finished partial output into place (outputs are never half-written).
commit() { mv -f "$1" "$2"; }

human_size() { numfmt --to=iec --suffix=B "$(stat -c %s "$1")"; }

# Geofabrik extracts to cover, by Geofabrik ID (GEOFABRIK_REGIONS in .env; IDs as in
# https://download.geofabrik.de/index-v1-nogeom.json). One extract is used as it is; several are merged
# and clipped to their joint boundary. Example (Yorkshire + North East):
#   "north-yorkshire west-yorkshire south-yorkshire east-yorkshire-with-hull durham northumberland tyne-and-wear"
read -r -a REGIONS <<< "${GEOFABRIK_REGIONS:-great-britain}"

# Drivable highway values kept in the snapshots (footways, paths, cycleways, bridleways, steps,
# tracks, busways and construction/proposed are left out).
DRIVABLE="motorway,motorway_link,trunk,trunk_link,primary,primary_link,secondary,secondary_link,tertiary,tertiary_link,unclassified,residential,living_street,service,road"

# YEARS: space-separated list; defaults to START_YEAR..current year.
YEARS="${YEARS:-$(seq "${START_YEAR:-2012}" "$(date +%Y)" | tr '\n' ' ')}"
