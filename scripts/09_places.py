#!/usr/bin/env python3
"""Build tiles/places.json, the place list for the search box, from the newest OSM data.

Cities, towns, suburbs, villages and hamlets inside the boundary, so places with the same name can
be told apart:
  * every place gets its area: the English county, or Scotland / Wales (Geofabrik's region shapes);
  * villages, hamlets and suburbs also get the nearest town or city ("Newport, village near Hull").
Big places sort first within each kind. OSM rarely has populations, so size is the number of road
nodes within about 1.5 km in the newest road snapshot. Postcodes are not in here: the browser asks
postcodes.io for those.

Output: {"v": 2, "kinds": [...], "p": [[name, lon, lat, kind_index, near, area, size], ...]}
"""
import json
import os
import subprocess
import time
from pathlib import Path

import numpy as np
import osmium
import shapely

WORK, TILES, SNAP = Path("/data/work"), Path("/data/tiles"), Path("/data/snapshots")
GRID = 0.01                                    # degrees, for the road-density size measure
KINDS = ["city", "town", "suburb", "village", "hamlet"]
FORCE = os.environ.get("FORCE") == "1"
AREA_NAMES = {"East Yorkshire with Hull": "East Yorkshire"}


def areas():
    """[(name, geometry)] for English counties plus Scotland and Wales, or [] if unavailable."""
    try:
        raw = subprocess.run(["curl", "-fsSL", "https://download.geofabrik.de/index-v1.json"],
                             check=True, capture_output=True, timeout=120).stdout
        feats = json.loads(raw)["features"]
    except Exception as e:                      # the search still works, just without areas
        log(f"      no area names ({e})")
        return []
    out = []
    for f in feats:
        p = f["properties"]
        if (p.get("parent") == "england" or p["id"] in ("scotland", "wales")) and f.get("geometry"):
            out.append((AREA_NAMES.get(p["name"], p["name"]), shapely.from_geojson(json.dumps(f["geometry"]))))
    return out


def area_of(regions, xs, ys):
    """Area name per point. Geofabrik shapes overlap a little at borders: the deepest one wins."""
    best = np.full(len(xs), "", dtype=object)
    depth = np.full(len(xs), -1.0)
    for name, geom in regions:
        inside = shapely.contains_xy(geom, xs, ys)
        idx = np.nonzero(inside)[0]
        if len(idx) == 0:
            continue
        d = shapely.distance(geom.boundary, shapely.points(xs[idx], ys[idx]))
        better = d > depth[idx]
        best[idx[better]], depth[idx[better]] = name, d[better]
    return best


def road_density(xs, ys):
    """Road nodes in the 3x3 grid cells (about 2 km) around each point, from the newest snapshot."""
    snaps = sorted(SNAP.glob("roads-[0-9][0-9][0-9][0-9].osm.pbf"))
    if not snaps:
        return np.zeros(len(xs), dtype=np.int64)
    counts = {}
    for o in osmium.FileProcessor(str(snaps[-1]), osmium.osm.NODE):
        if o.location.valid():
            k = (int(o.location.lon // GRID), int(o.location.lat // GRID))
            counts[k] = counts.get(k, 0) + 1
    out = np.zeros(len(xs), dtype=np.int64)
    for i, (x, y) in enumerate(zip(xs, ys)):
        cx, cy = int(x // GRID), int(y // GRID)
        out[i] = sum(counts.get((cx + a, cy + b), 0) for a in (-1, 0, 1) for b in (-1, 0, 1))
    return out


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), " ", msg, flush=True)


def main():
    src, out = WORK / "region.osh.pbf", TILES / "places.json"
    if not src.exists():
        raise SystemExit(f"missing {src} (run the merge step first)")
    if out.exists() and not FORCE and out.stat().st_mtime > src.stat().st_mtime:
        log("skip  places.json (newer than the history file; use --force to rebuild)")
        return
    t0 = time.time()
    tmp = WORK / "places.part.osm.pbf"
    try:
        names, xs, ys, kinds = read_places(src, tmp)
    finally:
        tmp.unlink(missing_ok=True)
    build(names, xs, ys, kinds, out, t0)


def read_places(src, tmp):
    # The state now, then only place nodes. A pipe, so the full current extract never hits the disk.
    subprocess.run(["bash", "-o", "pipefail", "-c",
                    'osmium time-filter --no-progress -f pbf,add_metadata=false -o - "$1" | '
                    'osmium tags-filter --no-progress -R -F pbf -O -o "$2" -f pbf,add_metadata=false - '
                    'n/place=' + ",".join(KINDS), "_", str(src), str(tmp)], check=True)

    names, xs, ys, kinds = [], [], [], []
    for o in osmium.FileProcessor(str(tmp), osmium.osm.NODE):
        name = o.tags.get("name")
        kind = o.tags.get("place")
        if not name or kind not in KINDS or not o.location.valid():
            continue
        names.append(name)
        xs.append(o.location.lon)
        ys.append(o.location.lat)
        kinds.append(KINDS.index(kind))
    return names, np.array(xs), np.array(ys), np.array(kinds, dtype=np.int8)


def build(names, xs, ys, kinds, out, t0):
    boundary = shapely.from_geojson((WORK / "boundary.geojson").read_text())
    inside = shapely.contains_xy(boundary, xs, ys)
    keep = np.nonzero(inside)[0]

    # Villages, hamlets and suburbs: the nearest town or city with a different name. Suburbs prefer a
    # city within 12 km ("Headingley, suburb near Leeds", not the next small town).
    name_id = {n: i for i, n in enumerate(sorted(set(names)))}
    nid = np.array([name_id[n] for n in names], dtype=np.int64)
    ref = keep[kinds[keep] <= 1]
    near = {}
    kx = np.cos(np.radians(ys[keep].mean())) if len(keep) else 1.0
    small = keep[kinds[keep] >= 2]
    if len(ref):
        for chunk in np.array_split(small, max(1, len(small) // 4000)):
            if len(chunk) == 0:
                continue
            d = ((xs[chunk, None] - xs[None, ref]) * kx) ** 2 + (ys[chunk, None] - ys[None, ref]) ** 2
            d[nid[chunk][:, None] == nid[ref][None, :]] = np.inf
            pick = np.argmin(d, axis=1)
            dc = np.where(kinds[ref][None, :] == 0, d, np.inf)
            cpick = np.argmin(dc, axis=1)
            city_ok = (kinds[chunk] == 2) & (dc[np.arange(len(chunk)), cpick] < (12 / 111) ** 2)
            pick = np.where(city_ok, cpick, pick)
            for i, j, dist in zip(chunk, ref[pick], d[np.arange(len(chunk)), pick]):
                if np.isfinite(dist):
                    near[int(i)] = names[j]
    area = area_of(areas(), xs[keep], ys[keep])
    size = road_density(xs[keep], ys[keep])

    rows = sorted(([names[i], round(float(xs[i]), 5), round(float(ys[i]), 5), int(kinds[i]),
                    near.get(int(i), ""), area[n], int(size[n])] for n, i in enumerate(keep)),
                  key=lambda r: (r[3], -r[6], r[0]))
    part = TILES / "places.part.json"
    part.write_text(json.dumps({"v": 2, "kinds": KINDS, "p": rows}, separators=(",", ":"), ensure_ascii=False))
    part.rename(out)
    counts = ", ".join(f"{sum(1 for r in rows if r[3] == k)} {name}" for k, name in enumerate(KINDS))
    log(f"done  places.json: {len(rows)} places ({counts}), {sum(1 for r in rows if r[5])} with an area, "
        f"{out.stat().st_size / 1e6:.1f} MB in {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
