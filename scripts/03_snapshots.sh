#!/usr/bin/env bash
# For each year, cut the region history at 1 January 00:00 UTC and keep drivable highway ways
# (plus their nodes), clipped to the boundary. Writes /data/snapshots/roads-YYYY.osm.pbf.
set -euo pipefail
source /scripts/lib.sh

IN=/data/work/region.osh.pbf
OUT=/data/snapshots
[[ -s "$IN" ]] || die "missing $IN (run the merge step first)"
mkdir -p "$OUT"

for y in $YEARS; do
  f="$OUT/roads-$y.osm.pbf"
  need_build "$f" || continue
  t0=$SECONDS
  # The full snapshot is temporary: tags-filter reads it twice (ways, then their nodes).
  snap="$OUT/full-$y.part.osm.pbf"
  osmium time-filter --no-progress -O -o "$snap" -f pbf,add_metadata=false "$IN" "$y-01-01T00:00:00Z" || die "time-filter $y failed"
  osmium tags-filter --no-progress -O -o "$snap.roads.osm.pbf" -f pbf,add_metadata=false "$snap" "w/highway=$DRIVABLE" || die "tags-filter $y failed"
  # Clip again at this date: history extracts also carry old versions of ways that were
  # elsewhere at the time (bad edits, boundary effects). Roads crossing the edge are kept whole.
  osmium extract --no-progress -s complete_ways -p /data/work/boundary.geojson -O -o "$OUT/roads-$y.part.osm.pbf" \
    -f pbf,add_metadata=false "$snap.roads.osm.pbf" || die "clip $y failed"
  rm -f "$snap" "$snap.roads.osm.pbf"
  commit "$OUT/roads-$y.part.osm.pbf" "$f"
  ways=$(osmium fileinfo -e -g data.count.ways "$f")
  log "done  snapshot $y: $ways ways, $(human_size "$f") in $(( SECONDS - t0 ))s"
done
