#!/usr/bin/env bash
# Download full-history extracts from Geofabrik's internal server (needs an OSM login in .env)
# and the matching public .poly boundary files. Files already in /data/raw are kept.
set -euo pipefail
source /scripts/lib.sh

RAW=/data/raw
mkdir -p "$RAW"

# Look the download links up in Geofabrik's index, so moved files don't break the pipeline.
INDEX=$(mktemp); trap 'rm -f "$INDEX"' EXIT
curl -fsSL -o "$INDEX" https://download.geofabrik.de/index-v1-nogeom.json || die "could not read the Geofabrik index"
url() {   # url ID KEY  (KEY: poly or history)
  python3 -c 'import json,sys
d={f["properties"]["id"]: f["properties"].get("urls", {}) for f in json.load(open(sys.argv[1]))["features"]}
u=d.get(sys.argv[2], {}).get(sys.argv[3])
sys.exit("unknown Geofabrik ID or no %s file: %s" % (sys.argv[3], sys.argv[2])) if not u else print(u)' "$INDEX" "$1" "$2"
}

for r in "${REGIONS[@]}"; do
  if need_build "$RAW/$r.poly"; then
    u=$(url "$r" poly) || die "$r: not in the Geofabrik index"
    curl -fsSL -o "$RAW/$r.poly.part" "$u" && mv "$RAW/$r.poly.part" "$RAW/$r.poly"
    log "got   $r.poly"
  fi
done

missing=()
for r in "${REGIONS[@]}"; do
  # (--force rebuilds outputs but never downloads again: delete data/raw/ files to refetch.)
  [[ -s "$RAW/$r-internal.osh.pbf" ]] || missing+=("$r")
done
if (( ${#missing[@]} == 0 )); then
  log "all history files present in data/raw"
  exit 0
fi

[[ -n "${OSM_USERNAME:-}" && -n "${OSM_PASSWORD:-}" ]] || die "missing history files (${missing[*]}). Put OSM_USERNAME/OSM_PASSWORD in .env or drop the *-internal.osh.pbf files into data/raw/"

# Log in once; the cookie is valid for ~48h. Credentials go via a private temp file, not argv.
tmp=$(mktemp -d); trap 'rm -rf "$tmp" "$INDEX"' EXIT
python3 -c 'import json,os,sys; json.dump({"user":os.environ["OSM_USERNAME"],"password":os.environ["OSM_PASSWORD"],
  "osm_host":"https://www.openstreetmap.org","consumer_url":"https://osm-internal.download.geofabrik.de/get_cookie"}, open(sys.argv[1],"w"))' "$tmp/settings.json"
log "logging in to Geofabrik internal server as $OSM_USERNAME"
oauth_cookie_client.py -s "$tmp/settings.json" -o "$tmp/cookie.txt" -f netscape -l WARNING || die "Geofabrik/OSM login failed"
rm -f "$tmp/settings.json"

for r in "${missing[@]}"; do
  f="$r-internal.osh.pbf"
  u=$(url "$r" history) || die "$r: no history file in the Geofabrik index"
  log "fetch $f"
  t0=$SECONDS
  # What the server has now: size and version. A .part from an older version of the file is thrown
  # away, never resumed onto (Geofabrik rebuilds these files often).
  head=$(curl -sS -I -b "$tmp/cookie.txt" "$u" | tr -d '\r' || true)
  status=$(awk 'NR==1 {print $2}' <<<"$head")
  [[ "$status" == "200" ]] || die "$f: HTTP $status on HEAD (login expired or file moved?)"
  size=$(awk -F': ' 'tolower($1)=="content-length" {print $2}' <<<"$head" | tail -1)
  version=$(awk -F': ' 'tolower($1)=="etag" || tolower($1)=="last-modified" {print $2}' <<<"$head" | sort | tr '\n' ' ')
  [[ "$size" =~ ^[0-9]+$ ]] || die "$f: server gave no size"
  if [[ -f "$RAW/$f.part" ]] && [[ "$(cat "$RAW/$f.part.version" 2>/dev/null)" != "$version" ]]; then
    log "      $f changed on the server since the last try: starting again"
    rm -f "$RAW/$f.part"
  fi
  printf '%s' "$version" > "$RAW/$f.part.version"
  log "fetch $f ($(numfmt --to=iec "$size")B)"
  t0=$SECONDS
  # No redirects: an expired/invalid cookie redirects to the login page instead of serving the file.
  # Resumes a partial download (-C -); big files take hours from Geofabrik.
  had=$(stat -c %s "$RAW/$f.part" 2>/dev/null || echo 0)
  rc=0
  if (( had < size )); then
    code=$(curl -sS -C - -b "$tmp/cookie.txt" -o "$RAW/$f.part" -w '%{http_code}' "$u") || rc=$?
  else
    code=done
  fi
  got=$(stat -c %s "$RAW/$f.part" 2>/dev/null || echo 0)
  if [[ "$code" != "200" && "$code" != "206" && "$code" != "done" ]] || (( rc != 0 )) || (( got != size )); then
    # Cut off any error page curl appended, so the next run can resume cleanly.
    if [[ "$code" != "200" && "$code" != "206" && -f "$RAW/$f.part" ]]; then truncate -s "$had" "$RAW/$f.part"; fi
    (( got > size )) && rm -f "$RAW/$f.part"
    die "$f: incomplete (HTTP $code, curl exit $rc, $got of $size bytes). Run again to resume."
  fi
  mv "$RAW/$f.part" "$RAW/$f"
  rm -f "$RAW/$f.part.version"
  log "done  $f $(human_size "$RAW/$f") in $(( SECONDS - t0 ))s"
done
