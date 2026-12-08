#!/usr/bin/env bash
# Build tiles/roads.pmtiles (layer "roads") from the versions file. Runs in the tippecanoe container.
#
# Two builds joined into one file:
#   z6-z10  slim: only what the year filter, colours and a short popup need (main roads only, by minzoom)
#   z11-z14 full: all kept tags
# Every feature carries its own minzoom by class, and nothing is dropped to fit tile limits: dropping is
# per feature, so roads would come and go as the year slider moves. MapLibre overzooms past z14.
set -euo pipefail
source /scripts/lib.sh

SRC=/data/geojson/roads.geojsonseq
OUT=/data/tiles
TMP=/data/work/tippecanoe-tmp
F="$OUT/roads.pmtiles"
mkdir -p "$OUT" "$TMP"
[[ -s "$SRC" ]] || die "missing $SRC (run the versions step first)"
if [[ "$FORCE" != "1" && -s "$F" && "$F" -nt "$SRC" ]]; then
  log "skip  roads.pmtiles (newer than the versions file; use --force to rebuild)"
  exit 0
fi

ATTR='<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a> (ODbL)'
TYPES=(-T osm_id:int -T first_year:int -T upgraded_year:int -T year_from:int -T year_to:int)
t0=$SECONDS
tippecanoe -q -f -P -t "$TMP" -o "$TMP/low.pmtiles" -l roads -Z6 -z10 \
  --no-feature-limit --no-tile-size-limit "${TYPES[@]}" \
  -y osm_id -y class -y ref -y first_year -y upgraded_year -y year_from -y year_to \
  "$SRC" || die "tippecanoe z6-10 failed"
log "done  z6-z10 $(human_size "$TMP/low.pmtiles") in $(( SECONDS - t0 ))s"
t1=$SECONDS
tippecanoe -q -f -P -t "$TMP" -o "$TMP/high.pmtiles" -l roads -Z11 -z14 \
  --no-feature-limit --no-tile-size-limit "${TYPES[@]}" \
  "$SRC" || die "tippecanoe z11-14 failed"
log "done  z11-z14 $(human_size "$TMP/high.pmtiles") in $(( SECONDS - t1 ))s"
tile-join -q -f --no-tile-size-limit -o "$OUT/roads.part.pmtiles" \
  -n "Roads Then & Now" -N "Drivable roads on 1 January each year (year_from..year_to)" -A "$ATTR" \
  "$TMP/low.pmtiles" "$TMP/high.pmtiles" || die "tile-join failed"
rm -f "$TMP/low.pmtiles" "$TMP/high.pmtiles"
commit "$OUT/roads.part.pmtiles" "$F"
log "done  roads.pmtiles $(human_size "$F") in $(( SECONDS - t0 ))s"
