#!/usr/bin/env python3
"""Compare each yearly road snapshot with the previous year and write tippecanoe input.

For every drivable way in year Y:
  * same way ID existed in Y-1                -> same road (first_year inherited)
  * new ID, but >=80% of its nodes were on
    Y-1 roads (a split/merge/re-tag)          -> same road
  * new ID, but >=80% of its length lies
    within MATCH_M of a Y-1 road (redrawn)    -> same road
  * otherwise                                 -> new road, first_year = Y
A "same road" whose class went up (e.g. trunk -> motorway) is marked upgraded, and the year
of its latest upgrade is carried forward like first_year.

Writes /data/geojson/roads-YYYY.geojsonseq and /data/state/YYYY.tsv.gz (way_id, first_year, upgraded_year),
which is all the next year needs besides its own snapshot, so runs can resume at any year.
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
import osmium
import shapely
from shapely import STRtree

SNAP, OUT, STATE = Path("/data/snapshots"), Path("/data/geojson"), Path("/data/state")
MATCH_M = 10.0          # geometry match distance in metres
MATCH_SHARE = 0.8       # share of nodes / length that must match an older road

# class name, rank (lower = more important), default minzoom
CLASSES = {
    "motorway": (0, 6), "trunk": (1, 6), "primary": (2, 7), "secondary": (3, 8),
    "tertiary": (4, 9), "residential": (5, 11), "other": (6, 13),
}
CLASS_NAMES = list(CLASSES)
HIGHWAY_CLASS = {
    "motorway": "motorway", "motorway_link": "motorway", "trunk": "trunk", "trunk_link": "trunk",
    "primary": "primary", "primary_link": "primary", "secondary": "secondary", "secondary_link": "secondary",
    "tertiary": "tertiary", "tertiary_link": "tertiary", "residential": "residential",
    "living_street": "residential", "unclassified": "residential", "service": "other", "road": "other",
}
KEEP_TAGS = ("highway", "name", "ref", "maxspeed", "oneway", "bridge", "tunnel")

# Local equirectangular projection to metres; the region spans 53.3-55.9N, so the scale
# error is a few percent at most, which is irrelevant for a 10 m match distance.
KX, KY = 111320.0 * math.cos(math.radians(54.5)), 110574.0
FORCE = os.environ.get("FORCE") == "1"


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), " ", msg, flush=True)


def read_ways(year):
    """Yield (way_id, class_idx, tags, node_ids, lonlat) for each drivable way in a snapshot."""
    fp = osmium.FileProcessor(str(SNAP / f"roads-{year}.osm.pbf")).with_locations()
    for o in fp:
        if not o.is_way():
            continue
        cls = HIGHWAY_CLASS.get(o.tags.get("highway"))
        if cls is None:
            continue
        nodes, coords = [], []
        for n in o.nodes:
            if n.location.valid():
                nodes.append(n.ref)
                coords.append((n.lon, n.lat))
        if len(coords) < 2:
            continue
        tags = {k: o.tags[k] for k in KEEP_TAGS if k in o.tags}
        yield o.id, CLASS_NAMES.index(cls), tags, nodes, coords


class Year:
    """What the following year needs to know about this year's roads."""

    def __init__(self):
        self.ways = {}       # way_id -> (first_year, class_idx, upgraded_year)
        self.nodes = {}      # node_id -> same tuple, for a way using it
        self.lines = []      # projected LineStrings
        self.info = []       # same tuple, parallel to lines
        self.tree = None

    def add(self, way_id, info, nodes, line):
        self.ways[way_id] = info
        for n in nodes:
            self.nodes.setdefault(n, info)
        self.lines.append(line)
        self.info.append(info)

    def finish(self):
        self.lines = np.array(self.lines, dtype=object)
        self.tree = STRtree(self.lines)
        return self


def project(coords):
    a = np.asarray(coords)
    return shapely.linestrings(a[:, 0] * KX, a[:, 1] * KY)


def load_year(year):
    """Rebuild a finished year's state from its snapshot and saved first_year table."""
    first = {}
    with gzip.open(STATE / f"{year}.tsv.gz", "rt") as f:
        for line in f:
            w, fy, uy = (line.rstrip("\n").split("\t") + ["0"])[:3]
            first[int(w)] = (int(fy), int(uy))
    y = Year()
    for way_id, cls, _tags, nodes, coords in read_ways(year):
        fy, uy = first.get(way_id, (year, 0))
        y.add(way_id, (fy, cls, uy), nodes, project(coords))
    return y.finish()


def geometry_match(prev, line):
    """Return (first_year, class_idx, upgraded_year) of the best-matching older road, or None."""
    idx = prev.tree.query(line, predicate="dwithin", distance=MATCH_M)
    if len(idx) == 0:
        return None
    total = line.length
    if total == 0:
        return None
    zones = shapely.buffer(prev.lines[idx], MATCH_M, quad_segs=2)
    if shapely.intersection(line, shapely.union_all(zones)).length / total < MATCH_SHARE:
        return None
    # Inherit from the candidate that overlaps the most.
    overlaps = shapely.length(shapely.intersection(line, zones))
    return prev.info[idx[int(np.argmax(overlaps))]]


def node_match(prev, nodes):
    hits = [prev.nodes[n] for n in nodes if n in prev.nodes]
    if len(nodes) < 3 or len(hits) < 2 or len(hits) / len(nodes) < MATCH_SHARE:
        return None
    return Counter(hits).most_common(1)[0][0]


def process(year, prev):
    t0 = time.time()
    cur = Year()
    stats = Counter()
    OUT.mkdir(parents=True, exist_ok=True)
    STATE.mkdir(parents=True, exist_ok=True)
    out_part = OUT / f"roads-{year}.part.geojsonseq"
    st_part = STATE / f"{year}.part.tsv.gz"
    with open(out_part, "w") as out, gzip.open(st_part, "wt") as st:
        for way_id, cls, tags, nodes, coords in read_ways(year):
            line = project(coords)
            change = ""
            if prev is None:
                match = (year, cls, 0)       # baseline year: everything "first seen" now
            elif way_id in prev.ways:
                match = prev.ways[way_id]
                stats["same id"] += 1
            else:
                match = node_match(prev, nodes)
                if match:
                    stats["node match"] += 1
                else:
                    match = geometry_match(prev, line)
                    stats["geometry match" if match else "new"] += 1
            if match is None:
                first_year, up_year, change = year, 0, "new"
            else:
                first_year, up_year = match[0], match[2]
                if prev is not None and cls < match[1]:
                    change, up_year = "upgraded", year
                    stats["upgraded"] += 1
            cur.add(way_id, (first_year, cls, up_year), nodes, line)
            st.write(f"{way_id}\t{first_year}\t{up_year}\n")

            minzoom = CLASSES[CLASS_NAMES[cls]][1]
            if change:
                minzoom = max(6, minzoom - 2)   # keep highlights visible further out
            props = {"osm_id": way_id, "class": CLASS_NAMES[cls], **tags,
                     "first_year": first_year, "is_new": change == "new", "change": change}
            if up_year:
                props["upgraded_year"] = up_year
            out.write(json.dumps({
                "type": "Feature", "tippecanoe": {"minzoom": minzoom}, "properties": props,
                "geometry": {"type": "LineString", "coordinates": [[round(x, 6), round(y, 6)] for x, y in coords]},
            }, separators=(",", ":"), ensure_ascii=False) + "\n")
            stats["ways"] += 1
    out_part.rename(OUT / f"roads-{year}.geojsonseq")
    st_part.rename(STATE / f"{year}.tsv.gz")
    log(f"done  diff {year}: " + ", ".join(f"{k} {v}" for k, v in stats.items()) + f" in {time.time() - t0:.0f}s")
    return cur.finish()


def main():
    base = int(os.environ.get("START_YEAR") or 2012)
    years = os.environ.get("YEARS") or " ".join(map(str, range(base, time.gmtime().tm_year + 1)))
    years = sorted(int(y) for y in years.split())
    prev, rebuilt = None, False
    for year in years:
        done = (OUT / f"roads-{year}.geojsonseq").exists() and (STATE / f"{year}.tsv.gz").exists()
        if done and not FORCE and not rebuilt:
            log(f"skip  diff {year} (exists; use --force to rebuild)")
            prev = None                      # loaded lazily if a later year needs it
            continue
        if year > base and prev is None:
            if not (STATE / f"{year - 1}.tsv.gz").exists():
                sys.exit(f"diff {year} needs {year - 1} first (run the diff step for {year - 1})")
            log(f"load  state {year - 1}")
            prev = load_year(year - 1)
        prev = process(year, prev if year > base else None)
        rebuilt = True                       # later years depend on this one, so redo them too


if __name__ == "__main__":
    main()
