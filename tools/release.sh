#!/usr/bin/env bash
# Publish the built map data as a GitHub Release, so others can run the map without building it.
#
#   tools/release.sh            tag "data-YYYY-MM-DD" (the build date); updates it if it exists
#   tools/release.sh TAG        a tag of your choice
#
# Needs the GitHub CLI (gh) logged in with rights to the repo. Files over 2 GiB are refused (GitHub's limit).
set -euo pipefail
cd "$(dirname "$0")/.."
T=data/tiles
FILES=(roads.pmtiles years.json boundary.geojson places.json)
for f in "${FILES[@]}"; do [[ -s "$T/$f" ]] || { echo "missing $T/$f: build first (./pipeline.sh)" >&2; exit 1; }; done
for f in "${FILES[@]}"; do
  (( $(stat -c %s "$T/$f") < 2147483648 )) || { echo "$f is over GitHub's 2 GiB limit" >&2; exit 1; }
done

read -r gen first last area < <(python3 - "$T/years.json" "$T/boundary.geojson" <<'PY'
import json, sys
m = json.load(open(sys.argv[1])); b = json.load(open(sys.argv[2]))
print(m["generated"][:10], m["years"][0]["year"], m["years"][-1]["year"], b.get("properties", {}).get("name", "area"))
PY
)
tag="${1:-data-$gen}"

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/DATA-LICENSE.txt" <<TXT
Map data in this release (roads.pmtiles, places.json, boundary.geojson, years.json)

Contains information from OpenStreetMap, © OpenStreetMap contributors, made available under the
Open Database License (ODbL) 1.0: https://opendatacommons.org/licenses/odbl/1-0/
See https://www.openstreetmap.org/copyright

These files are a Derivative Database of OpenStreetMap and are released under the ODbL.
The software that built them is licensed separately (GNU AGPLv3, see LICENSE in the repository).
TXT

notes="Road network for **${area}** on 1 January of every year from ${first} to ${last}, built ${gen}.

**Run it:** put these files in \`data/tiles/\` of a clone of this repo, then \`docker compose up -d web\` and open http://localhost:4026/ (see the README's quick start).

| File | Size |
|---|---|
$(for f in "${FILES[@]}"; do echo "| $f | $(numfmt --to=iec --suffix=B "$(stat -c %s "$T/$f")") |"; done)

Data © OpenStreetMap contributors, ODbL (see DATA-LICENSE.txt)."

assets=("${FILES[@]/#/$T/}" "$tmp/DATA-LICENSE.txt")
if gh release view "$tag" >/dev/null 2>&1; then
  gh release upload "$tag" "${assets[@]}" --clobber
  gh release edit "$tag" --notes "$notes"
  echo "updated release $tag"
else
  gh release create "$tag" "${assets[@]}" --title "Map data ${first}-${last} (${gen})" --notes "$notes" --latest
  echo "created release $tag"
fi
