#!/usr/bin/env python3
"""Turn the yearly snapshots into one tile input where each feature is a *version* of a road.

A version is one OSM way with fixed attributes over a run of years: year_from..year_to (9999 = still
there in the latest snapshot). The browser shows year Y with year_from <= Y <= year_to, so one tile
file covers every year.

A way starts a new version when its class, kept tags, first_year or upgraded_year change, or when its
shape moves: Hausdorff distance over SHAPE_M after a SIMPLIFY_M simplify. Added or moved nodes that
leave the line where it was (junctions, crossings, tidying) don't make a new version; the version keeps
its first shape.

Versioning is per way ID, so ways can be split into PASSES groups (way_id % PASSES) to cap memory.

Reads  /data/snapshots/roads-YYYY.osm.pbf + /data/state/YYYY.tsv.gz (from 04_diff.py)
Writes /data/geojson/roads.geojsonseq, /data/state/versions.json (counts per year)
"""
import gzip
import json
import math
import os
import sys
import time
from collections import Counter
from pathlib import Path

import numpy as np
import shapely

import importlib.util

_spec = importlib.util.spec_from_file_location("diff", "/scripts/04_diff.py")
diff = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(diff)

SNAP, STATE, OUT = Path("/data/snapshots"), Path("/data/state"), Path("/data/geojson")
SHAPE_M = 4.0
SIMPLIFY_M = 2.0
OPEN_END = 9999
PASSES = 1   # set in main(): VERSION_PASSES, or about one pass per 80 MB of the latest snapshot
FORCE = os.environ.get("FORCE") == "1"
# Default minzoom per class index (see diff.CLASSES).
MINZOOM = [diff.CLASSES[c][1] for c in diff.CLASS_NAMES]

log = diff.log


def read_state(year, p):
    """first_year/upgraded_year for this pass's ways only (way_id % PASSES == p)."""
    first = {}
    with gzip.open(STATE / f"{year}.tsv.gz", "rt") as f:
        for line in f:
            w, fy, uy = (line.rstrip("\n").split("\t") + ["0"])[:3]
            w = int(w)
            if w % PASSES == p:
                first[w] = (int(fy), int(uy))
    return first


def pack(coords):
    """Coordinates as int32 1e-7 degrees (OSM's own precision) in a bytes object: compact and hashable."""
    return np.round(np.asarray(coords, dtype=np.float64) * 1e7).astype(np.int32).tobytes()


def unpack(b):
    return np.frombuffer(b, dtype=np.int32).reshape(-1, 2) / 1e7


def local_line(b):
    """Project to metres around the way's own latitude (good enough anywhere in GB)."""
    a = unpack(b)
    kx = 111320.0 * math.cos(math.radians(a[0, 1]))
    return shapely.linestrings(a[:, 0] * kx, a[:, 1] * 110574.0)


def same_shape(a, b):
    """a, b: packed coordinates."""
    if a == b:
        return True
    la, lb = local_line(a), local_line(b)
    la, lb = shapely.simplify(la, SIMPLIFY_M), shapely.simplify(lb, SIMPLIFY_M)
    return shapely.hausdorff_distance(la, lb) <= SHAPE_M


def write(out, way_id, v, year_to):
    attrs, coords, year_from = v
    cls, tags, first_year, up_year = attrs
    props = {"osm_id": way_id, "class": diff.CLASS_NAMES[cls], **dict(tags),
             "first_year": first_year, "year_from": year_from, "year_to": year_to}
    if up_year:
        props["upgraded_year"] = up_year
    out.write(json.dumps({
        "type": "Feature", "tippecanoe": {"minzoom": MINZOOM[cls]}, "properties": props,
        "geometry": {"type": "LineString", "coordinates": [[round(x, 6), round(y, 6)] for x, y in unpack(coords).tolist()]},
    }, separators=(",", ":"), ensure_ascii=False) + "\n")


def main():
    global PASSES
    base = int(os.environ.get("START_YEAR") or 2012)
    years = list(range(base, time.gmtime().tm_year + 1))
    years = [y for y in years if (SNAP / f"roads-{y}.osm.pbf").exists()]
    if not years:
        sys.exit("versions: no snapshots found (run the snapshots step first)")
    missing = [y for y in range(years[0], years[-1] + 1) if y not in years]
    if years[0] != base or missing:
        sys.exit(f"versions: snapshots must run without gaps from {base}; missing {missing or [base]}")
    PASSES = int(os.environ.get("VERSION_PASSES") or 0) or max(
        1, math.ceil((SNAP / f"roads-{years[-1]}.osm.pbf").stat().st_size / 80e6))
    final, counts = OUT / "roads.geojsonseq", STATE / "versions.json"
    inputs = [STATE / f"{y}.tsv.gz" for y in years] + [SNAP / f"roads-{y}.osm.pbf" for y in years]
    newest = max(f.stat().st_mtime for f in inputs + [Path(__file__)])
    if (final.exists() and counts.exists() and not FORCE
            and min(final.stat().st_mtime, counts.stat().st_mtime) > newest):
        log("skip  versions (output is newer than the snapshots and diff state; use --force to rebuild)")
        return
    OUT.mkdir(parents=True, exist_ok=True)
    part = OUT / "roads.part.geojsonseq"
    per_year = {y: Counter() for y in years}
    total = Counter()
    t0 = time.time()
    with open(part, "w") as out:
        for p in range(PASSES):
            open_v = {}                      # way_id -> (attrs, coords, year_from)
            for year in years:
                t1 = time.time()
                first = read_state(year, p)
                seen = set()
                mine = None if PASSES == 1 else (lambda w, p=p: w % PASSES == p)
                for way_id, cls, tags, _nodes, coords in diff.read_ways(year, mine):
                    fy, uy = first.get(way_id, (year, 0))
                    attrs = (cls, tuple(sorted(tags.items())), fy, uy)
                    seen.add(way_id)
                    c = per_year[year]
                    c["ways"] += 1
                    if year != base and fy == year:
                        c["new"] += 1
                    if year != base and uy == year:
                        c["upgraded"] += 1
                    v = open_v.get(way_id)
                    coords = pack(coords)
                    if v is not None:
                        if v[0] == attrs and same_shape(v[1], coords):
                            continue          # same version carries on
                        write(out, way_id, v, year - 1)
                        total["closed changed"] += 1
                    open_v[way_id] = (attrs, coords, year)
                    total["versions"] += 1
                for way_id in [w for w in open_v if w not in seen]:
                    write(out, way_id, open_v.pop(way_id), year - 1)
                    total["closed gone"] += 1
                log(f"      versions pass {p + 1}/{PASSES} {year}: {per_year[year]['ways']} ways, "
                    f"{len(open_v)} open, {time.time() - t1:.0f}s")
            for way_id, v in open_v.items():
                write(out, way_id, v, OPEN_END)
    # Counts first, then the tile input: the skip check needs both newer than the inputs.
    counts_part = STATE / "versions.part.json"
    counts_part.write_text(json.dumps({"years": {str(y): dict(c) for y, c in per_year.items()}, **total}, indent=1))
    counts_part.rename(counts)
    part.rename(final)
    log(f"done  versions: {total['versions']} versions for {years[0]}-{years[-1]} "
        f"({total['closed changed']} changed, {total['closed gone']} removed), {PASSES} pass(es), "
        f"in {time.time() - t0:.0f}s, peak {diff.peak_mb():.0f} MB")


if __name__ == "__main__":
    main()
