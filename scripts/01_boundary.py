#!/usr/bin/env python3
"""Union the Geofabrik region .poly files into one boundary (GeoJSON + .poly)."""
import json
import sys
from pathlib import Path

from shapely.geometry import Polygon, MultiPolygon, mapping
from shapely.ops import unary_union

REGIONS = sys.argv[1].split()
RAW, OUT = Path("/data/raw"), Path("/data/work")


def read_poly(path):
    """Parse the Osmosis .poly format: named rings, '!' marks a hole, END closes each ring."""
    lines = [l.strip() for l in path.read_text().splitlines()]
    shells, holes, i = [], [], 1
    while i < len(lines) and lines[i] != "END":
        name, ring, i = lines[i], [], i + 1
        while lines[i] != "END":
            x, y = map(float, lines[i].split()[:2])
            ring.append((x, y))
            i += 1
        (holes if name.startswith("!") else shells).append(ring)
        i += 1
    polys = [Polygon(s) for s in shells]
    geom = unary_union(polys)
    return geom.difference(unary_union([Polygon(h) for h in holes])) if holes else geom


merged = unary_union([read_poly(RAW / f"{r}.poly") for r in REGIONS])
# Close slivers where neighbouring region polygons don't quite meet, and drop interior holes.
merged = merged.buffer(0.002).buffer(-0.002)
parts = merged.geoms if isinstance(merged, MultiPolygon) else [merged]
merged = MultiPolygon([Polygon(p.exterior) for p in parts]).simplify(0.0005)

OUT.mkdir(parents=True, exist_ok=True)
(OUT / "boundary.geojson").write_text(json.dumps(
    {"type": "Feature", "properties": {"name": "yorkshire-north-east"}, "geometry": mapping(merged)}))

with open(OUT / "boundary.poly", "w") as f:
    f.write("yorkshire-north-east\n")
    for n, p in enumerate(merged.geoms if isinstance(merged, MultiPolygon) else [merged], 1):
        f.write(f"{n}\n")
        for x, y in p.exterior.coords:
            f.write(f"   {x:.6f}   {y:.6f}\n")
        f.write("END\n")
    f.write("END\n")

minx, miny, maxx, maxy = merged.bounds
(OUT / "bounds.json").write_text(json.dumps({"bounds": [round(v, 4) for v in (minx, miny, maxx, maxy)]}))
print(f"boundary: {len(parts)} part(s), bounds {minx:.3f},{miny:.3f},{maxx:.3f},{maxy:.3f}")
