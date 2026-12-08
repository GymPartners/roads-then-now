#!/usr/bin/env bash
# Build one PMTiles file per year (layer "roads", zoom 6-15) from the diff output.
# Runs in the tippecanoe container.
set -euo pipefail
source /scripts/lib.sh

IN=/data/geojson
OUT=/data/tiles
TMP=/data/work/tippecanoe-tmp
mkdir -p "$OUT" "$TMP"

for y in $YEARS; do
  src="$IN/roads-$y.geojsonseq"
  f="$OUT/roads-$y.pmtiles"
  [[ -s "$src" ]] || die "missing $src (run the diff step first)"
  # Rebuild when the diff output is newer than the tiles.
  if [[ "$FORCE" != "1" && -s "$f" && "$f" -nt "$src" ]]; then
    log "skip  roads-$y.pmtiles (exists; use --force to rebuild)"
    continue
  fi
  t0=$SECONDS
  # Each feature carries its own minzoom (by class), so nothing needs dropping to fit tiles.
  tippecanoe -q -f -P -t "$TMP" -o "$OUT/roads-$y.part.pmtiles" \
    -l roads -Z6 -z15 --no-feature-limit --no-tile-size-limit \
    -T osm_id:int -T first_year:int -T upgraded_year:int -T is_new:bool \
    -n "Roads $y" -N "Drivable roads at 1 January $y" \
    -A '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a> (ODbL)' \
    "$src" || die "tippecanoe $y failed"
  commit "$OUT/roads-$y.part.pmtiles" "$f"
  log "done  roads-$y.pmtiles $(human_size "$f") in $(( SECONDS - t0 ))s"
done
