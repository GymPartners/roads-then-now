#!/usr/bin/env python3
"""Report file sizes, disk use, and how the A1(M) Leeming-Barton upgrade (opened March 2018) shows up."""
import json
import math
import subprocess
from collections import defaultdict
from pathlib import Path

DATA = Path("/data")
TILES, GEO = DATA / "tiles", DATA / "geojson"


def mb(n):
    return f"{n / 1e6:7.1f} MB"


print("Tiles")
for f in sorted(TILES.glob("*.pmtiles")):
    print(f"  {f.name:24} {mb(f.stat().st_size)}")
ver = json.loads((DATA / "state" / "versions.json").read_text())
print(f"  {ver['versions']} road versions ({ver.get('closed changed', 0)} changed, {ver.get('closed gone', 0)} removed)")

print("\nDisk use")
for d in ["raw", "work", "snapshots", "geojson", "state", "tiles", "."]:
    out = subprocess.run(["du", "-sh", str(DATA / d)], capture_output=True, text=True).stdout.split()[0]
    print(f"  data/{d if d != '.' else '':10} {out}")

# A1(M) between Leeming Bar (~54.30N) and Barton (~54.47N); the old A1 ran on the same corridor.
BOX = (-1.72, 54.28, -1.55, 54.48)
KX, KY = 111320 * math.cos(math.radians(54.4)), 110574


def length_km(coords):
    return sum(math.hypot((x2 - x1) * KX, (y2 - y1) * KY) for (x1, y1), (x2, y2) in zip(coords, coords[1:])) / 1000


print("\nA1(M) Leeming-Barton (motorway carriageways in the corridor, both directions summed)")
print(f"  {'year':5} {'A1(M) km':>9} {'new km':>8} {'upgraded km':>12} {'trunk A1 km':>12}   A1(M) km by first_year | by upgraded_year")
feats = []
with open(GEO / "roads.geojsonseq") as fh:
    for line in fh:
        if '"A1' not in line:
            continue
        d = json.loads(line)
        p, c = d["properties"], d["geometry"]["coordinates"]
        if any(BOX[0] <= x <= BOX[2] and BOX[1] <= y <= BOX[3] for x, y in c):
            feats.append((p, length_km(c)))
for year in sorted(int(y) for y in ver["years"]):
    m = n = u = trunk = 0.0
    first, upgraded = defaultdict(float), defaultdict(float)
    for p, km in feats:
        if not p["year_from"] <= year <= p["year_to"]:
            continue
        refs = [r.strip() for r in p.get("ref", "").split(";")]
        if p.get("highway") == "motorway" and "A1(M)" in refs:
            m += km
            first[p["first_year"]] += km
            if p.get("upgraded_year"):
                upgraded[p["upgraded_year"]] += km
            n += km if p["first_year"] == year and year != min(int(y) for y in ver["years"]) else 0
            u += km if p.get("upgraded_year") == year else 0
        elif p.get("highway") == "trunk" and "A1" in refs:
            trunk += km
    fy = ", ".join(f"{k}: {v:.1f}" for k, v in sorted(first.items()))
    uy = ", ".join(f"{k}: {v:.1f}" for k, v in sorted(upgraded.items())) or "-"
    print(f"  {year:5} {m:9.1f} {n:8.1f} {u:12.1f} {trunk:12.1f}   {fy} | {uy}")
