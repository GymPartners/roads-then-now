#!/usr/bin/env python3
"""Write tiles/years.json (what the frontend loads) and copy the boundary next to the tiles."""
import json
import os
import re
import shutil
import time
from pathlib import Path

TILES, GEO, WORK = Path("/data/tiles"), Path("/data/geojson"), Path("/data/work")
base = int(os.environ.get("START_YEAR", "2012"))

years = []
for f in sorted(TILES.glob("roads-[0-9][0-9][0-9][0-9].pmtiles")):
    y = int(f.stem.split("-")[1])
    entry = {"year": y, "file": f.name, "bytes": f.stat().st_size}
    src = GEO / f"roads-{y}.geojsonseq"
    if src.exists():
        text = src.read_text()
        entry["ways"] = text.count("\n")
        entry["new"] = text.count('"change":"new"')
        entry["upgraded"] = text.count('"change":"upgraded"')
    years.append(entry)

shutil.copy(WORK / "boundary.geojson", TILES / "boundary.geojson")
manifest = {
    "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "base_year": base,
    "snapshot": "1 January, 00:00 UTC",
    "bounds": json.loads((WORK / "bounds.json").read_text())["bounds"],
    "basemap": "basemap.pmtiles" if (TILES / "basemap.pmtiles").exists() else None,
    "years": years,
}
part = TILES / "years.part.json"
part.write_text(json.dumps(manifest, indent=1))
part.rename(TILES / "years.json")
print(f"years.json: {len(years)} years ({years[0]['year']}-{years[-1]['year']}), basemap {'yes' if manifest['basemap'] else 'no'}")
