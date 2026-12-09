# Roads Then & Now

The drivable road network of **Great Britain** (or any Geofabrik area) as it was in OpenStreetMap on
**1 January of every year from 2012 to now**, with a year slider, "new that year" highlighting, and historic
Ordnance Survey maps from the National Library of Scotland to compare against.

- Self-hosted: Caddy serves static files and PMTiles over HTTP range requests. There's no tile server or database.
- Everything runs in Docker: osmium, pyosmium/shapely, tippecanoe and go-pmtiles never touch the host.

> **Caveat:** a road showing up as "new" means it was *added to OpenStreetMap* during the previous year.
> In the early years especially, most of that is mappers filling in roads that already existed (2012–2014
> and 2020–2021 had big mapping drives), not new construction. Treat "new" as "new on the map".

## Quick start: run the map without building it

You need Docker. Every January a ready-built data set for Great Britain is published under
[Releases](../../releases).

```bash
git clone https://github.com/GymPartners/roads-then-now.git && cd roads-then-now
mkdir -p data/tiles && cd data/tiles
gh release download --pattern '*'        # or download the release files by hand into data/tiles/
cd ../.. && docker compose up -d web      # then open http://localhost:4026/
```

Set `ROADS_PORT=8080` (in the shell or `.env`) to use another port. The historic OS maps need a free
[MapTiler](https://cloud.maptiler.com/) key in `web/config.local.js`; everything else works without one.
Any static server that supports HTTP range requests works too (Python's `http.server` does not).

To build the data yourself, for Great Britain or any other Geofabrik area, read on.

## What's where

```
docker-compose.yml        web (Caddy, always on) + tools / tippecanoe / pmtiles (pipeline only)
pipeline.sh               single entry point (see below); Makefile has shortcuts
Caddyfile                 static hosting, range requests, cache headers
.env                      OSM login, area, START_YEAR (git-ignored; see .env.example)
docker/                   tools.Dockerfile (osmium-tool 1.18, pyosmium 4, shapely 2.1, Geofabrik
                          oauth client), tippecanoe.Dockerfile (felt/tippecanoe 2.79.0)
scripts/
  lib.sh                  logging, timing, skip-if-built/--force, drivable highway list, year list
  00_download.sh          Geofabrik internal-server download (+ public .poly files)
  01_boundary.py          union of the region .poly files -> boundary.geojson/.poly
  02_merge_clip.sh        one extract: used as it is; several: merged (pairwise) and clipped
  03_snapshots.sh         1 January snapshot per year -> drivable roads only, clipped
  04_diff.py              new / upgraded detection, first_year + upgraded_year tracking
  05_versions.py          one feature per road version (year_from..year_to) -> geojson/roads.geojsonseq
  06_tiles.sh             tippecanoe z6-10 (slim) + z11-14 (full), tile-join -> tiles/roads.pmtiles
  07_manifest.py          tiles/years.json for the frontend
  08_report.py            sizes, disk use, A1(M) check
  09_places.py            towns and villages for the search box -> tiles/places.json
tools/
  release.sh              publish data/tiles as a GitHub Release
  yearly.sh               refresh + release, for the yearly timer
  install-timer.sh        systemd timer: tools/yearly.sh at 03:00 on 3 January
web/                      index.html, app.js, style.css, config.js, config.local.js (your MapTiler key, git-ignored),
                          vendor/ (MapLibre 5.24.0, pmtiles 4.5.0)
data/                     git-ignored working data (see "Disk space")
  raw/ work/ snapshots/ geojson/ state/ logs/ tiles/
```

## 1. Getting the Geofabrik history files

Full-history extracts (`.osh.pbf`) contain mappers' user names, so Geofabrik only offers them on its internal
server to logged-in OpenStreetMap users. The area is set by Geofabrik ID in `.env` (IDs are in
[Geofabrik's index](https://download.geofabrik.de/index-v1-nogeom.json)):

```
GEOFABRIK_REGIONS=great-britain          # the default
# or several, merged and clipped together, e.g. Yorkshire and the North East:
# GEOFABRIK_REGIONS="north-yorkshire west-yorkshire south-yorkshire east-yorkshire-with-hull durham northumberland tyne-and-wear"
```

The download links are read from that index, so they keep working when Geofabrik moves files.

**Automatic:** put your OSM login in `.env`:

```
OSM_USERNAME=you@example.com      # email or OSM display name
OSM_PASSWORD=...
```

The download step runs Geofabrik's `oauth_cookie_client.py` (pinned commit, inside the tools container),
gets a cookie valid for about 48 hours and fetches the files. A broken download resumes on the next run. The password goes through a private temp file,
never the command line. If you signed up to OSM with Google or GitHub, set a password in your OSM settings first.

**Manual:** log in at <https://osm-internal.download.geofabrik.de/> and save each history file as
`data/raw/<id>-internal.osh.pbf` (for example `great-britain-internal.osh.pbf`). The pipeline
skips the download for any file already there. The `.poly` boundary files are public and fetched automatically.

User metadata (user names, IDs, changesets) never reaches the snapshots or tiles: every snapshot is written without it.

## 2. Running the pipeline

```bash
cp .env.example .env        # then fill in the OSM login (or drop files into data/raw/)
./pipeline.sh               # everything, end to end
```

| Option | Effect |
|---|---|
| `--force` | rebuild outputs that already exist (downloads in `data/raw/` are kept unless you delete them) |
| `--from STEP` | start at a step: `download merge snapshots diff versions tiles places manifest report` |
| `--only STEP` | run just one step |
| `--years 2018-2020` | limit the yearly steps; also `--years 2019,2021` |

Every step is idempotent: it skips outputs that already exist, writes to `*.part.*` and renames when finished,
so an interrupted run never leaves a half-written file that looks complete. Each run logs with timings to
`data/logs/pipeline-*.log`. Shortcuts: `make pipeline`, `make force`, `make report`, `make serve`.

### What each step does

1. **download**: the `*-internal.osh.pbf` history file(s) plus `.poly` boundary files.
2. **merge**: makes the boundary from the `.poly` file(s). With one extract (such as Great Britain) the history
   file is used as it is. With several, it runs `osmium merge --with-history` pairwise (merging seven at once
   needs about 7 GB of RAM), then `osmium extract --with-history -s complete_ways` clips to the boundary.
3. **snapshots**: for each year, `osmium time-filter region.osh.pbf YYYY-01-01T00:00:00Z`, then
   `osmium tags-filter w/highway=<drivable>`, then a second boundary clip. The second clip is needed because history
   extracts carry old versions of ways that were elsewhere at the time (one had a 2012 version in Oslo).
   Drivable means motorway, trunk, primary, secondary and tertiary (plus their `_link`s), unclassified,
   residential, living_street, service and road. Footways, paths, cycleways, bridleways, steps, tracks, busways
   and construction are left out.
4. **diff**: compares each year with the previous year. A way is the **same road** if one of these holds:
   - its way ID existed;
   - at least 80% of its nodes were on last year's roads (it was split, joined or re-tagged);
   - at least 80% of its length lies within 10 m of last year's roads (it was redrawn with a new ID).

   Anything else is **new**: its `first_year` is this year. A same road whose class went up (e.g. trunk →
   motorway) is **upgraded**: its `upgraded_year` is this year. `first_year` is inherited through splits and
   redraws. 2012 is the baseline: nothing in it is "new". Output: `state/YYYY.tsv.gz` and `state/YYYY.stats.json`.
5. **versions**: turns all the snapshots into **one** file. Each feature is one *version* of a road: one OSM way with
   the same class, tags, `first_year` and `upgraded_year`, there from `year_from` to `year_to` (9999 = still there).
   A way gets a new version when those change or its shape moves more than 4 m (Hausdorff distance after a 2 m
   simplify), so added junction nodes don't count. The browser shows year Y with `year_from <= Y <= year_to`, so
   there is one tile file for every year instead of one per year. `VERSION_PASSES=N` (default: one pass per 80 MB of snapshot) splits the work by way ID
   to cap memory on big areas.
6. **tiles**: two tippecanoe builds joined with `tile-join` into `tiles/roads.pmtiles`, one layer `roads`.
   Zoom 6–10 is slim (`class ref osm_id first_year upgraded_year year_from year_to`, main roads only).
   Zoom 11–14 keeps `highway name ref maxspeed oneway bridge tunnel` too; MapLibre overzooms past 14.
   Each feature has its own minzoom by class (motorway/trunk z6 down to service roads z13). Nothing is
   dropped to fit tile limits, because dropping is per feature and roads would flicker as the year changes.
7. **places**: `tiles/places.json` for the search box: cities, towns, suburbs, villages and hamlets from the
   newest OSM data, each with its county (or Scotland / Wales, from Geofabrik's region shapes) and, for
   villages and suburbs, the nearest town. Bigger places (more roads nearby) sort first.
8. **manifest**: `tiles/years.json` (years and counts of ways, new and upgraded) and `tiles/boundary.geojson`.
9. **report**: sizes, disk use, and the A1(M) check below.

## 3. Disk space and run time

Measured on a 4-core mini PC with 8 GB RAM, October 2026, 15 years (2012–2026):

| | Size | Time |
|---|---|---|
| Download (7 history files) | 517 MB | ~13 min at ~0.7 MB/s from Geofabrik |
| Merge + clip (`work/`) | ~780 MB (merged + region history) | ~3 min, peak 1.4 GB RAM |
| Snapshots (`snapshots/`) | 10–29 MB per year, ~300 MB total | ~15–25 s per year |
| Diff (`geojson/`, `state/`) | 75–200 MB per year, ~2 GB total (intermediate) | ~1–2 min per year, peak ~0.8 GB RAM |
| Versions + tiles (`geojson/roads.geojsonseq`, `tiles/roads.pmtiles`) | ~2.3 GB + 91 MB | ~12 min + ~3 min |

The `geojson/` folder is only an intermediate for tippecanoe. You can delete it once the tiles are built, but the
`state/` files must stay, because the next year's diff needs them.

## 4. Serving the site

```bash
docker compose up -d web        # http://<host>:4026/
```

Caddy serves `web/` with `data/tiles/` mounted at `/tiles`. `file_server` supports HTTP range requests natively,
and pmtiles.js reads only the byte ranges it needs. App files are served `no-cache`, so edits show up
immediately.

**Historic maps:** NLS serves its georeferenced OS maps through MapTiler Cloud. Create a free key at
<https://cloud.maptiler.com/account/keys/> (free tier: non-commercial, 100k tile requests a month), restrict it to the site's
address under *Allowed HTTP origins*, and put it in `web/config.local.js` (git-ignored) as
`window.ROADS_CONFIG.maptilerKey = "your-key";`. The layers (all of
Great Britain, licence CC BY 3.0, attribution to NLS required) are:

| Layer | MapTiler id |
|---|---|
| OS one-inch 'Hills' edition, 1885–1903 | `uk-osgb63k1885` |
| OS six-inch, 1888–1913 | `uk-osgb10k1888` |
| OS 1900s multi-scale | `uk-osgb1888` |
| OS 1920s–1940s multi-scale | `uk-osgb1919` |
| OS 1:25,000 Provisional, 1937–1961 | `uk-osgb25k1937` |
| OS one-inch 7th Series, 1955–1961 | `uk-osgb63k1955` |

The six-inch **first** edition (1840s–80s) for England is only in NLS's own viewer. NLS doesn't publish a tile
service for it, so it isn't included. Other XYZ layers can be added under `extraOverlays` in `config.js`.

**Background map:** [OpenFreeMap](https://openfreemap.org) Positron by default (free, no key). Its current-day
road layers are hidden so they don't show through older years. Set `basemapStyle` in `config.js` to another
MapLibre style URL (it needs a "Noto Sans Regular" font for road labels), or `""` for a plain background.
Roads and libraries are served locally; road name fonts come from OpenFreeMap unless you set `glyphs`.

## 5. Adding more years

Each January (any time after 1 January), run:

```bash
./pipeline.sh --refresh
```

This deletes the old history downloads and merged history, downloads fresh ones and re-merges them. It then builds only
what's missing: the new year's snapshot and diff (which needs only the previous year's `state/`). Then the
versions and tiles steps rebuild `roads.pmtiles` with the new year, and the slider extends automatically.

To go further back, set `START_YEAR` in `.env` (OSM in this region is thin before about 2010) and run
`./pipeline.sh --force --from snapshots`, since every year's `first_year` depends on the baseline.

## 6. Using the map

- Year slider, ‹ › buttons, keyboard arrows, or ▶ to play through the years.
- **New that year** (pink) and **Upgraded** (teal) highlights are togglable. The other roads fade slightly while
  highlights are on.
- **Historic map** with an opacity slider.
- **Compare side by side**: a second synced map with a draggable divider. Use Left/Right to choose which side
  the controls edit; each side can be any year, any historic map, or both (e.g. 1885 OS vs 2026 roads, or 2012
  vs 2026).
- **Search** (magnifier, or press `/`): towns and villages are built in; postcodes are looked up with
  [postcodes.io](https://postcodes.io), so a postcode you type is sent there. Back closes the search.
- Click or tap a road for its name, ref, class, first snapshot year, upgrade year, and a link to its OSM history.
- On phones the controls are a bottom sheet; tap the grab bar to expand it.

## 7. Verification: the A1(M) Leeming to Barton upgrade

Run `./pipeline.sh --only report` for the table. The upgraded stretch shows as **upgraded** (teal) in the 2018 and 2019 snapshots, not new.

## Attribution

- Road data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL, via
  [Geofabrik](https://www.geofabrik.de/).
- Background map: [OpenFreeMap](https://openfreemap.org), © [OpenMapTiles](https://www.openmaptiles.org/), © OpenStreetMap.
- Historic maps © [National Library of Scotland](https://maps.nls.uk/), CC BY 3.0, via MapTiler.

## Licence

Code: [GNU AGPLv3](LICENSE). Road data and the tiles built from it: © OpenStreetMap contributors,
[ODbL](https://opendatacommons.org/licenses/odbl/). Historic maps: © National Library of Scotland, CC BY 3.0, via MapTiler.
