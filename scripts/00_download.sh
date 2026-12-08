#!/usr/bin/env bash
# Download full-history extracts from Geofabrik's internal server (needs an OSM login in .env)
# and the matching public .poly boundary files. Files already in /data/raw are kept.
set -euo pipefail
source /scripts/lib.sh

RAW=/data/raw
INTERNAL=https://osm-internal.download.geofabrik.de/europe/united-kingdom/england
PUBLIC=https://download.geofabrik.de/europe/united-kingdom/england
mkdir -p "$RAW"

for r in "${REGIONS[@]}"; do
  if need_build "$RAW/$r.poly"; then
    curl -fsSL -o "$RAW/$r.poly.part" "$PUBLIC/$r.poly" && mv "$RAW/$r.poly.part" "$RAW/$r.poly"
    log "got   $r.poly"
  fi
done

missing=()
for r in "${REGIONS[@]}"; do
  [[ "$FORCE" == "1" || ! -s "$RAW/$r-internal.osh.pbf" ]] && missing+=("$r")
done
if (( ${#missing[@]} == 0 )); then
  log "all history files present in data/raw"
  exit 0
fi

[[ -n "${OSM_USERNAME:-}" && -n "${OSM_PASSWORD:-}" ]] || die "missing history files (${missing[*]}). Put OSM_USERNAME/OSM_PASSWORD in .env or drop the *-internal.osh.pbf files into data/raw/"

# Log in once; the cookie is valid for ~48h. Credentials go via a private temp file, not argv.
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
python3 -c 'import json,os,sys; json.dump({"user":os.environ["OSM_USERNAME"],"password":os.environ["OSM_PASSWORD"],
  "osm_host":"https://www.openstreetmap.org","consumer_url":"https://osm-internal.download.geofabrik.de/get_cookie"}, open(sys.argv[1],"w"))' "$tmp/settings.json"
log "logging in to Geofabrik internal server as $OSM_USERNAME"
oauth_cookie_client.py -s "$tmp/settings.json" -o "$tmp/cookie.txt" -f netscape -l WARNING || die "Geofabrik/OSM login failed"
rm -f "$tmp/settings.json"

for r in "${missing[@]}"; do
  f="$r-internal.osh.pbf"
  log "fetch $f"
  t0=$SECONDS
  # No redirects: an expired/invalid cookie redirects to the login page instead of serving the file.
  code=$(curl -sS -b "$tmp/cookie.txt" -o "$RAW/$f.part" -w '%{http_code}' "$INTERNAL/$f")
  [[ "$code" == "200" ]] || { rm -f "$RAW/$f.part"; die "$f: HTTP $code"; }
  mv "$RAW/$f.part" "$RAW/$f"
  log "done  $f $(human_size "$RAW/$f") in $(( SECONDS - t0 ))s"
done
