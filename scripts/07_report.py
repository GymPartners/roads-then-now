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


print("PMTiles per year")
total = 0
for f in sorted(TILES.glob("roads-[0-9][0-9][0-9][0-9].pmtiles")):
    total += f.stat().st_size
    print(f"  {f.name:24} {mb(f.stat().st_size)}")
print(f"  {'all years':24} {mb(total)}")
if (TILES / "basemap.pmtiles").exists():
    print(f"  {'basemap.pmtiles':24} {mb((TILES / 'basemap.pmtiles').stat().st_size)}")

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
for f in sorted(GEO.glob("roads-[0-9][0-9][0-9][0-9].geojsonseq")):
    year = int(f.stem.split("-")[1])
    m = n = u = trunk = 0.0
    first, upgraded = defaultdict(float), defaultdict(float)
    with open(f) as fh:
        for line in fh:
            if '"A1' not in line:
                continue
            d = json.loads(line)
            p, c = d["properties"], d["geometry"]["coordinates"]
            if not any(BOX[0] <= x <= BOX[2] and BOX[1] <= y <= BOX[3] for x, y in c):
                continue
            refs = [r.strip() for r in p.get("ref", "").split(";")]
            km = length_km(c)
            if p.get("highway") == "motorway" and "A1(M)" in refs:
                m += km
                first[p["first_year"]] += km
                if p.get("upgraded_year"):
                    upgraded[p["upgraded_year"]] += km
                n += km if p["change"] == "new" else 0
                u += km if p["change"] == "upgraded" else 0
            elif p.get("highway") == "trunk" and "A1" in refs:
                trunk += km
    fy = ", ".join(f"{k}: {v:.1f}" for k, v in sorted(first.items()))
    uy = ", ".join(f"{k}: {v:.1f}" for k, v in sorted(upgraded.items())) or "-"
    print(f"  {year:5} {m:9.1f} {n:8.1f} {u:12.1f} {trunk:12.1f}   {fy} | {uy}")
