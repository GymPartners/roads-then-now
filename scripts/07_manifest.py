#!/usr/bin/env python3
"""Write tiles/years.json (what the frontend loads) and copy the boundary next to the tiles."""
import json
import os
import shutil
import time
from pathlib import Path

TILES, STATE, WORK = Path("/data/tiles"), Path("/data/state"), Path("/data/work")
base = int(os.environ.get("START_YEAR", "2012"))

counts = json.loads((STATE / "versions.json").read_text())["years"]
years = [{"year": int(y), **{k: c.get(k, 0) for k in ("ways", "new", "upgraded")}}
         for y, c in sorted(counts.items(), key=lambda kv: int(kv[0]))]

shutil.copy(WORK / "boundary.geojson", TILES / "boundary.geojson")
roads = TILES / "roads.pmtiles"
manifest = {
    "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "base_year": base,
    "snapshot": "1 January, 00:00 UTC",
    "bounds": json.loads((WORK / "bounds.json").read_text())["bounds"],
    "roads": roads.name,
    "bytes": roads.stat().st_size,
    "places": "places.json" if (TILES / "places.json").exists() else None,
    "years": years,
}
part = TILES / "years.part.json"
part.write_text(json.dumps(manifest, indent=1))
part.rename(TILES / "years.json")
print(f"years.json: {len(years)} years ({years[0]['year']}-{years[-1]['year']}), roads.pmtiles {roads.stat().st_size / 1e6:.0f} MB")
