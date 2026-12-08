#!/usr/bin/env bash
# Boundary from region .poly files, merge the history extracts, clip to the boundary.
# User names/IDs and changesets are stripped here; only version, timestamp and visibility are kept.
set -euo pipefail
source /scripts/lib.sh

W=/data/work
mkdir -p "$W"

if need_build "$W/boundary.geojson"; then
  timed "boundary" python3 /scripts/01_boundary.py "${REGIONS[*]}"
fi

inputs=()
for r in "${REGIONS[@]}"; do
  f="/data/raw/$r-internal.osh.pbf"
  [[ -s "$f" ]] || die "missing $f (run the download step or drop the file into data/raw/)"
  inputs+=("$f")
done

if need_build "$W/merged.osh.pbf"; then
  # Merge two files at a time: osmium holds ~600 MB of read-ahead per open input, so merging
  # all of them at once can exhaust 8 GB of RAM.
  t0=$SECONDS
  cp "${inputs[0]}" "$W/merged.part.osh.pbf"
  for f in "${inputs[@]:1}"; do
    osmium merge --with-history --no-progress -O -o "$W/merged.next.osh.pbf" \
      -f osh.pbf,add_metadata=version+timestamp "$W/merged.part.osh.pbf" "$f" || die "merge $f failed"
    mv -f "$W/merged.next.osh.pbf" "$W/merged.part.osh.pbf"
    log "      + $(basename "$f")"
  done
  commit "$W/merged.part.osh.pbf" "$W/merged.osh.pbf"
  log "done  merge ${#inputs[@]} history files in $(( SECONDS - t0 ))s ($(human_size "$W/merged.osh.pbf"))"
fi

if need_build "$W/region.osh.pbf"; then
  timed "clip to boundary" \
    osmium extract --with-history -s complete_ways --no-progress -p "$W/boundary.geojson" \
        -O -o "$W/region.part.osh.pbf" -f osh.pbf,add_metadata=version+timestamp "$W/merged.osh.pbf"
  commit "$W/region.part.osh.pbf" "$W/region.osh.pbf"
  log "      region.osh.pbf $(human_size "$W/region.osh.pbf")"
fi
