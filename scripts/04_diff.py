#!/usr/bin/env python3
"""Compare each yearly road snapshot with the previous year.

For every drivable way in year Y:
  * same way ID existed in Y-1                -> same road (first_year inherited)
  * new ID, but >=80% of its nodes were on
    Y-1 roads (a split/merge/re-tag)          -> same road
  * new ID, but >=80% of its length lies
    within MATCH_M of a Y-1 road (redrawn)    -> same road
  * otherwise                                 -> new road, first_year = Y
A "same road" whose class went up (e.g. trunk -> motorway) is marked upgraded, and the year
of its latest upgrade is carried forward like first_year.

Writes /data/state/YYYY.tsv.gz (way_id, first_year, upgraded_year), which is all the next year needs
besides its own snapshot, so runs can resume at any year, and /data/state/YYYY.stats.json (ways, new,
upgraded). The versions step (05_versions.py) turns the snapshots + these tables into one tile input.

Memory: a year is held as flat numpy arrays (about 20 bytes per node), not Python objects, so all of
Great Britain fits in an 8 GB box. Geometry matching, the only spatial step, runs per grid cell on the
few ways that ID and node matching did not settle.
"""
import gzip
import json
import math
import os
import resource
import sys
import time
from array import array
from collections import Counter
from pathlib import Path

import numpy as np
import osmium
import shapely
from shapely import STRtree

SNAP, STATE = Path("/data/snapshots"), Path("/data/state")
MATCH_M = 10.0          # geometry match distance in metres
MATCH_SHARE = 0.8       # share of nodes / length that must match an older road
CELL_DEG = 0.2          # grid cell for geometry matching (about 13-22 km); must divide 1 degree
MARGIN_DEG = 0.0005     # more than MATCH_M in degrees anywhere in GB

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
FORCE = os.environ.get("FORCE") == "1"


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), " ", msg, flush=True)


def trim():
    """Hand freed heap memory back to the OS (glibc keeps it otherwise)."""
    try:
        import ctypes
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except OSError:
        pass


def peak_mb():
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024


def read_ways(year, keep=None):
    """Yield (way_id, class_idx, tags, node_ids, lonlat) for each drivable way in a snapshot.
    keep: optional test on the way ID, applied before the nodes are read."""
    fp = osmium.FileProcessor(str(SNAP / f"roads-{year}.osm.pbf")).with_locations()
    for o in fp:
        if not o.is_way() or (keep is not None and not keep(o.id)):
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


def cell_key(cx, cy):
    return (cx + 100000) * 1000000 + (cy + 100000)


def cell_range(lo, hi):
    return range(math.floor((lo - MARGIN_DEG) / CELL_DEG), math.floor((hi + MARGIN_DEG) / CELL_DEG) + 1)


class Year:
    """One snapshot as flat arrays. Ways are indexed by their order in the file ("ordinal")."""

    def __init__(self):
        self.wid, self.cls, self.fy, self.uy = array("q"), array("b"), array("h"), array("h")
        self.start, self.count = array("q"), array("i")     # into the node/coord arrays
        self.nref, self.lon, self.lat = array("q"), array("i"), array("i")   # lon/lat in 1e-7 degrees

    def add(self, way_id, cls, fy, uy, nodes, coords):
        self.wid.append(way_id)
        self.cls.append(cls)
        self.fy.append(fy)
        self.uy.append(uy)
        self.start.append(len(self.nref))
        self.count.append(len(nodes))
        self.nref.extend(nodes)
        for x, y in coords:
            self.lon.append(round(x * 1e7))
            self.lat.append(round(y * 1e7))

    def finish(self):
        """Freeze into numpy and build the lookups the next year needs."""
        trim()                                # free the reader's leftovers before the big sorts
        for k in ("wid", "cls", "fy", "uy", "start", "count", "nref", "lon", "lat"):
            a = getattr(self, k)
            setattr(self, k, np.frombuffer(a, dtype=a.typecode) if len(a) else np.empty(0, dtype=a.typecode))
        n = len(self.wid)
        if n == 0:
            sys.exit("diff: a snapshot has no roads")
        # Way ID -> ordinal.
        self.order = np.argsort(self.wid, kind="stable").astype(np.int32)
        self.wid_sorted = self.wid[self.order]
        self.wid = None                       # only the sorted copy is needed from here on
        # Node ID -> ordinal of the first way (in file order) that uses it.
        # (A stable sort keeps file order among equal IDs, so the first of each run is the first way.)
        o = np.argsort(self.nref, kind="stable")
        srt = self.nref[o]
        first = np.empty(len(srt), dtype=bool)
        first[:1] = True
        np.not_equal(srt[1:], srt[:-1], out=first[1:])
        self.node_ids = srt[first]
        del srt
        self.node_way = np.repeat(np.arange(n, dtype=np.int32), self.count)[o[first]]
        del o, first
        self.nref = None                      # the node table replaces it
        # Bounding boxes, for geometry matching.
        self.minx = np.minimum.reduceat(self.lon, self.start)
        self.maxx = np.maximum.reduceat(self.lon, self.start)
        self.miny = np.minimum.reduceat(self.lat, self.start)
        self.maxy = np.maximum.reduceat(self.lat, self.start)
        self._cells = None
        trim()
        return self

    def info(self, i):
        return (int(self.fy[i]), int(self.cls[i]), int(self.uy[i]))

    def ordinal(self, way_id):
        i = np.searchsorted(self.wid_sorted, way_id)
        if i < len(self.wid_sorted) and self.wid_sorted[i] == way_id:
            return int(self.order[i])
        return -1

    def cells(self):
        """Sorted (cell key, ordinal) pairs: every cell each way's bbox (plus margin) touches."""
        if self._cells is None:
            f = lambda v: np.floor(v / 1e7 / CELL_DEG).astype(np.int64)
            mg = MARGIN_DEG * 1e7
            cx0, cx1 = f(self.minx - mg), f(self.maxx + mg)
            cy0, cy1 = f(self.miny - mg), f(self.maxy + mg)
            nx, ny = cx1 - cx0 + 1, cy1 - cy0 + 1
            big = (nx > 4) | (ny > 4)            # rare very long ways: done one by one below
            keys, ords = [], []
            for dx in range(4):
                for dy in range(4):
                    m = (dx < nx) & (dy < ny) & ~big
                    keys.append(cell_key(cx0[m] + dx, cy0[m] + dy))
                    ords.append(np.nonzero(m)[0])
            for i in np.nonzero(big)[0]:
                ks = [cell_key(a, b) for a in range(cx0[i], cx1[i] + 1) for b in range(cy0[i], cy1[i] + 1)]
                keys.append(np.array(ks, dtype=np.int64))
                ords.append(np.full(len(ks), i))
            keys, ords = np.concatenate(keys), np.concatenate(ords)
            o = np.argsort(keys, kind="stable")
            self._cells = (keys[o], ords[o])
        return self._cells

    def in_cells(self, keys):
        ck, co = self.cells()
        lo, hi = np.searchsorted(ck, keys, "left"), np.searchsorted(ck, keys, "right")
        parts = [co[a:b] for a, b in zip(lo, hi) if b > a]
        return np.unique(np.concatenate(parts)) if parts else np.empty(0, dtype=np.int64)


def node_match(prev, nodes):
    if len(nodes) < 3:
        return None
    a = np.asarray(nodes, dtype=np.int64)
    i = np.searchsorted(prev.node_ids, a)
    i[i >= len(prev.node_ids)] = 0
    hit = prev.node_ids[i] == a
    k = int(hit.sum())
    if k < 2 or k / len(nodes) < MATCH_SHARE:
        return None
    hits = [prev.info(w) for w in prev.node_way[i[hit]]]
    return Counter(hits).most_common(1)[0][0]


def geometry_matches(prev, cur, todo):
    """todo: ordinals of cur ways (cur still being built) that ID and node matching did not settle.
    Returns {ordinal: info} for the ones that match an older road."""
    def coords(n):
        s, c = cur.start[n], cur.count[n]
        return np.column_stack((np.frombuffer(cur.lon, np.int32, c, s * 4) / 1e7,
                                np.frombuffer(cur.lat, np.int32, c, s * 4) / 1e7))
    # Group by grid cell of the first point; candidates come from the cells the group's ways touch.
    # A way spanning more than 2 cells gets a group of its own, so one long road doesn't make a whole
    # dense cell's group search a wide area.
    groups = {}
    for n in todo:
        a = coords(n)
        cx, cy = cell_range(a[:, 0].min(), a[:, 0].max()), cell_range(a[:, 1].min(), a[:, 1].max())
        cells = [cell_key(i, j) for i in cx for j in cy]
        gx, gy = math.floor(a[0, 0] / CELL_DEG), math.floor(a[0, 1] / CELL_DEG)
        band = math.floor(a[0, 1])           # 1-degree latitude band; cells nest inside bands
        # (2 cells is normal for a short way near a cell edge, because of the margin.)
        key = (gx, gy, band) if len(cx) <= 2 and len(cy) <= 2 else ("long", n, band)
        g = groups.setdefault(key, ([], set()))
        g[0].append(n)
        g[1].update(cells)
    found = {}
    for key, (ords, cells) in groups.items():
        # Projection to metres for this 1-degree latitude band (scale error under 1% at a 10 m match
        # distance). It depends only on the band, so the cell size never changes an answer.
        kx, ky = 111320.0 * math.cos(math.radians(key[-1] + 0.5)), 110574.0
        items = [(n, coords(n)) for n in ords]
        cand = prev.in_cells(np.array(sorted(cells), dtype=np.int64))
        if len(cand) == 0:
            continue
        # Build all candidate lines in one call.
        st, ct = prev.start[cand], prev.count[cand].astype(np.int64)
        off = np.concatenate(([0], np.cumsum(ct)[:-1]))
        pick = np.repeat(st - off, ct) + np.arange(ct.sum())
        lines = shapely.linestrings(prev.lon[pick] / 1e7 * kx, prev.lat[pick] / 1e7 * ky,
                                    indices=np.repeat(np.arange(len(cand)), ct))
        tree = STRtree(lines)
        for n, a in items:
            line = shapely.linestrings(a[:, 0] * kx, a[:, 1] * ky)
            total = line.length
            if total == 0:
                continue
            hit = tree.query(line, predicate="dwithin", distance=MATCH_M)
            if len(hit) == 0:
                continue
            zones = shapely.buffer(lines[hit], MATCH_M, quad_segs=2)
            if shapely.intersection(line, shapely.union_all(zones)).length / total < MATCH_SHARE:
                continue
            # Inherit from the candidate that overlaps the most; on a tie, the first in the file, so the
            # answer never depends on search order or grouping.
            overlaps = shapely.length(shapely.intersection(line, zones))
            best = cand[hit[overlaps >= overlaps.max() - 1e-6]]
            found[n] = prev.info(int(best.min()))
        del lines, tree
    return found


def read_state(year):
    """The saved table as numpy arrays sorted by way ID: (way_ids, first_years, upgraded_years)."""
    with gzip.open(STATE / f"{year}.tsv.gz", "rt") as f:
        t = np.loadtxt(f, dtype=np.int64, delimiter="\t", ndmin=2)
    o = np.argsort(t[:, 0], kind="stable")
    return t[o, 0], t[o, 1].astype(np.int16), t[o, 2].astype(np.int16)


def load_year(year):
    """Rebuild a finished year from its snapshot and saved first_year table."""
    ids, fys, uys = read_state(year)
    y = Year()
    for way_id, cls, _tags, nodes, coords in read_ways(year):
        i = np.searchsorted(ids, way_id)
        if i < len(ids) and ids[i] == way_id:
            y.add(way_id, cls, int(fys[i]), int(uys[i]), nodes, coords)
        else:
            y.add(way_id, cls, year, 0, nodes, coords)
    del ids, fys, uys
    return y.finish()


def process(year, prev):
    t0 = time.time()
    cur = Year()
    stats = Counter()
    # Pass 1: way ID and node matching while reading. The match (first_year, class, upgraded_year)
    # goes in m_fy/m_cls/m_uy, with m_fy = -1 for "not matched yet"; those go to geometry matching.
    m_fy, m_cls, m_uy = array("h"), array("b"), array("h")
    todo = array("i")
    for way_id, cls, _tags, nodes, coords in read_ways(year):
        if prev is None:
            match = (year, cls, 0)       # baseline year: everything "first seen" now
        else:
            o = prev.ordinal(way_id)
            if o >= 0:
                match = prev.info(o)
                stats["same id"] += 1
            else:
                match = node_match(prev, nodes)
                if match:
                    stats["node match"] += 1
                else:
                    todo.append(len(cur.wid))
        m_fy.append(match[0] if match else -1)
        m_cls.append(match[1] if match else 0)
        m_uy.append(match[2] if match else 0)
        cur.add(way_id, cls, 0, 0, nodes, coords)
    if len(cur.wid) == 0:
        sys.exit(f"diff {year}: the snapshot has no roads")
    trim()
    # Pass 2: geometry matching, per grid cell.
    geo = geometry_matches(prev, cur, todo) if todo else {}
    if prev is not None:
        stats["geometry match"] = len(geo)
        stats["new"] = len(todo) - len(geo)
    del todo
    for n, (fy, cls, uy) in geo.items():
        m_fy[n], m_cls[n], m_uy[n] = fy, cls, uy
    del geo
    STATE.mkdir(parents=True, exist_ok=True)
    st_part = STATE / f"{year}.part.tsv.gz"
    with gzip.open(st_part, "wt") as st:
        for n in range(len(cur.wid)):
            if m_fy[n] < 0:
                first_year, up_year = year, 0
                stats["new ways"] += 1
            else:
                first_year, up_year = m_fy[n], m_uy[n]
                if prev is not None and cur.cls[n] < m_cls[n]:
                    up_year = year
                    stats["upgraded"] += 1
            cur.fy[n], cur.uy[n] = first_year, up_year
            st.write(f"{cur.wid[n]}\t{first_year}\t{up_year}\n")
            stats["ways"] += 1
    del m_fy, m_cls, m_uy
    st_part.rename(STATE / f"{year}.tsv.gz")
    (STATE / f"{year}.stats.json").write_text(json.dumps(
        {"ways": stats["ways"], "new": stats["new ways"], "upgraded": stats["upgraded"]}))
    log(f"done  diff {year}: " + ", ".join(f"{k} {v}" for k, v in stats.items())
        + f" in {time.time() - t0:.0f}s, peak {peak_mb():.0f} MB")
    return cur          # not finished yet: the caller frees the old year first


def main():
    base = int(os.environ.get("START_YEAR") or 2012)
    years = os.environ.get("YEARS") or " ".join(map(str, range(base, time.gmtime().tm_year + 1)))
    years = sorted(int(y) for y in years.split())
    prev, rebuilt = None, False
    for year in years:
        done = (STATE / f"{year}.tsv.gz").exists() and (STATE / f"{year}.stats.json").exists()
        if done and not FORCE and not rebuilt:
            log(f"skip  diff {year} (exists; use --force to rebuild)")
            prev = None                      # loaded lazily if a later year needs it
            continue
        if year > base and prev is None:
            if not (STATE / f"{year - 1}.tsv.gz").exists():
                sys.exit(f"diff {year} needs {year - 1} first (run the diff step for {year - 1})")
            log(f"load  state {year - 1}")
            prev = load_year(year - 1)
        cur = process(year, prev if year > base else None)
        prev = None                          # free the old year before the new one builds its tables
        trim()
        prev = cur.finish()
        del cur
        rebuilt = True                       # later years depend on this one, so redo them too


if __name__ == "__main__":
    main()
