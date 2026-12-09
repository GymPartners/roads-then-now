// Roads Then & Now: MapLibre front end. Plain script, no build step.
(() => {
  "use strict";

  const CFG = window.ROADS_CONFIG || {};
  const abs = (p) => new URL(p, location.href).href;
  const TILES = abs(CFG.tilesBase || "tiles/");
  const $ = (id) => document.getElementById(id);

  const COLORS = {
    motorway: "#2b6fd6", trunk: "#178a4e", primary: "#d8412f", secondary: "#e08a1a",
    tertiary: "#c9a400", residential: "#7d848e", other: "#b3b8bf",
  };
  const NEW = "#ff1493", UP = "#00a8b5";
  const CLASS_LABEL = {
    motorway: "Motorway", trunk: "Trunk road", primary: "A road (primary)", secondary: "Secondary / B road",
    tertiary: "Tertiary", residential: "Residential / minor", other: "Service / other",
  };
  const CLASS_ORDER = ["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "other"];

  // Line widths at zoom 6 / 10 / 13 / 16 per class.
  const WIDTHS = {
    motorway: [1.4, 2.6, 4.5, 10], trunk: [1.2, 2.3, 4, 9], primary: [0.9, 1.8, 3.4, 8],
    secondary: [0.6, 1.3, 2.8, 7], tertiary: [0.4, 1, 2.3, 6], residential: [0.3, 0.6, 1.6, 4.5],
    other: [0.25, 0.4, 0.9, 2.6],
  };
  // Background map layers that show today's roads; the year layers replace them.
  // Railways and piers stay.
  const DROP_SOURCE_LAYERS = CFG.basemapDropLayers || ["transportation", "transportation_name"];
  const KEEP_LAYERS = /^(railway|road_area_pier|road_pier)/;

  const store = {
    get(k, d) { try { const v = localStorage.getItem("rtn:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("rtn:" + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  };

  const protocol = new pmtiles.Protocol();
  maplibregl.addProtocol("pmtiles", protocol.tile);

  let manifest, years, baseYear, overlays, boundary, basemap;
  const maps = {};
  let sides, editing = "A", comparing = false, playTimer = null, syncing = false;
  const opts = Object.assign({ showNew: true, showUp: true }, store.get("opts", {}));

  // ---------- helpers ----------

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => (n ?? 0).toLocaleString("en-GB");
  const yearEntry = (y) => years.find((e) => e.year === y);
  const overlayById = (id) => overlays.find((o) => o.id === id);
  const overlayUsable = (o) => !!(o && (o.tiles || CFG.maptilerKey));

  function widthExpr(add = 0, mul = 1) {
    const stop = (i) => ["match", ["get", "class"], ...CLASS_ORDER.flatMap((c) => [c, WIDTHS[c][i] * mul + add]), WIDTHS.other[i] * mul + add];
    return ["interpolate", ["exponential", 1.5], ["zoom"], 6, stop(0), 10, stop(1), 13, stop(2), 16, stop(3)];
  }
  const colorExpr = ["match", ["get", "class"], ...CLASS_ORDER.flatMap((c) => [c, COLORS[c]]), COLORS.other];
  const sortExpr = ["match", ["get", "class"], ...CLASS_ORDER.flatMap((c, i) => [c, CLASS_ORDER.length - i]), 0];

  // ---------- style ----------

  function maskGeoJSON() {
    const world = [[-30, 35], [30, 35], [30, 72], [-30, 72], [-30, 35]];
    const geom = boundary.geometry || boundary;
    const polys = geom.type === "MultiPolygon" ? geom.coordinates : [geom.coordinates];
    return {
      type: "FeatureCollection",
      features: [
        { type: "Feature", properties: { kind: "mask" }, geometry: { type: "Polygon", coordinates: [world, ...polys.map((p) => p[0])] } },
        { type: "Feature", properties: { kind: "edge" }, geometry: { type: "MultiLineString", coordinates: polys.map((p) => p[0]) } },
      ],
    };
  }

  const anchor = (id) => ({ id, type: "background", layout: { visibility: "none" }, paint: {} });

  // The background style (OpenFreeMap by default). null = plain background.
  async function loadBasemap() {
    const url = CFG.basemapStyle === undefined ? "https://tiles.openfreemap.org/styles/positron" : CFG.basemapStyle;
    if (!url) return null;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(6000) });   // never hang the page on it
      if (!r.ok) throw new Error("HTTP " + r.status);
      const style = await r.json();
      // Make relative URLs in a self-hosted style absolute to the style, not this page.
      const absUrl = (x) => (typeof x !== "string" || /^[a-z][a-z0-9+.-]*:/i.test(x) ? x
        : new URL(x, new URL(url, location.href)).href.replace(/%7B/g, "{").replace(/%7D/g, "}"));
      style.glyphs = absUrl(style.glyphs);
      if (typeof style.sprite === "string") style.sprite = absUrl(style.sprite);
      for (const src of Object.values(style.sources || {})) {
        if (src.url) src.url = absUrl(src.url);
        if (src.tiles) src.tiles = src.tiles.map(absUrl);
      }
      return style;
    } catch (e) {
      console.warn("Background map unavailable:", e.message || e);
      return null;
    }
  }

  // year: the year to draw first, so the map never flashes another year while it loads.
  function buildStyle(year) {
    const style = {
      version: 8,
      glyphs: (basemap && basemap.glyphs) || CFG.glyphs || "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
      sources: {},
      layers: [],
      state: { year: { default: year } },
    };
    const base = [], labels = [];
    if (basemap) {
      if (basemap.sprite) style.sprite = basemap.sprite;
      Object.assign(style.sources, JSON.parse(JSON.stringify(basemap.sources)));
      for (const l of JSON.parse(JSON.stringify(basemap.layers))) {
        if (DROP_SOURCE_LAYERS.includes(l["source-layer"]) && !KEEP_LAYERS.test(l.id)) continue;
        (l.type === "symbol" ? labels : base).push(l);
      }
    } else {
      base.push({ id: "background", type: "background", paint: { "background-color": "#f2f1ed" } });
    }
    style.sources.boundary = { type: "geojson", data: maskGeoJSON() };
    // ?v= changes when the file is rebuilt (each January), so no stale cached byte ranges get mixed in.
    style.sources.roads = { type: "vector", url: "pmtiles://" + TILES + manifest.roads + "?v=" + encodeURIComponent(manifest.generated || "") };
    style.layers = [
      ...base,
      anchor("anchor-overlay"),
      { id: "mask", type: "fill", source: "boundary", filter: ["==", ["get", "kind"], "mask"],
        paint: { "fill-color": "#eceae4", "fill-opacity": 0.6 } },
      { id: "edge", type: "line", source: "boundary", filter: ["==", ["get", "kind"], "edge"],
        paint: { "line-color": "#1d2733", "line-opacity": 0.4, "line-width": 1.2, "line-dasharray": [3, 2] } },
      ...roadLayers(),
      ...labels,
      roadLabels(),
    ];
    return style;
  }

  // ---------- road layers (one source, filtered by year) ----------

  // Each feature is one version of a road, there from year_from to year_to (9999 = still there).
  const YEAR = ["global-state", "year"];
  const inYear = ["all", ["<=", ["get", "year_from"], YEAR], [">=", ["get", "year_to"], YEAR]];
  const isNew = ["==", ["get", "first_year"], YEAR];
  const isUp = ["==", ["get", "upgraded_year"], YEAR];
  const ROAD_LAYERS = ["roads:casing", "roads:line", "roads:up", "roads:new-glow", "roads:new", "roads:label"];

  function roadLayers() {
    const common = { source: "roads", "source-layer": "roads", layout: { "line-cap": "round", "line-join": "round", "line-sort-key": sortExpr } };
    const majors = ["in", ["get", "class"], ["literal", ["motorway", "trunk", "primary", "secondary"]]];
    return [
      { ...common, id: "roads:casing", type: "line", minzoom: 9, filter: ["all", inYear, majors],
        paint: { "line-color": "#ffffff", "line-width": widthExpr(2), "line-opacity": 0.9 } },
      { ...common, id: "roads:line", type: "line", filter: inYear,
        paint: { "line-color": colorExpr, "line-width": widthExpr() } },
      { ...common, id: "roads:up", type: "line", filter: ["all", inYear, isUp],
        paint: { "line-color": UP, "line-width": widthExpr(2, 1.1) } },
      { ...common, id: "roads:new-glow", type: "line", filter: ["all", inYear, isNew],
        paint: { "line-color": NEW, "line-width": widthExpr(7, 1.2), "line-blur": 4, "line-opacity": 0.35 } },
      { ...common, id: "roads:new", type: "line", filter: ["all", inYear, isNew],
        paint: { "line-color": NEW, "line-width": widthExpr(1.6, 1.1) } },
    ];
  }

  function roadLabels() {
    return {
      id: "roads:label", type: "symbol", source: "roads", "source-layer": "roads", minzoom: 13,
      filter: ["all", inYear, ["any", ["has", "name"], ["has", "ref"]]],
      layout: {
        "symbol-placement": "line", "symbol-sort-key": sortExpr,
        "text-field": ["case", ["all", ["has", "ref"], ["!", ["has", "name"]]], ["get", "ref"],
          ["all", ["has", "ref"], ["has", "name"]], ["concat", ["get", "name"], " (", ["get", "ref"], ")"], ["get", "name"]],
        "text-font": ["Noto Sans Regular"], "text-size": ["interpolate", ["linear"], ["zoom"], 13, 10.5, 17, 13.5],
        "text-max-angle": 30, "text-padding": 4,
      },
      paint: { "text-color": "#2b3440", "text-halo-color": "#ffffff", "text-halo-width": 1.6 },
    };
  }

  function setVis(map, id, on) {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
  }

  // ---------- historic overlay ----------

  function setOverlay(map, side) {
    const o = overlayById(side.overlay);
    const want = overlayUsable(o) ? "ov-" + o.id : null;
    const cur = map.getLayer("overlay") ? map.getLayer("overlay").source : null;
    if (cur && cur !== want) {
      map.removeLayer("overlay");
      map.removeSource(cur);
    }
    if (want && !map.getSource(want)) {
      map.addSource(want, o.tiles
        ? { type: "raster", tiles: o.tiles, tileSize: o.tileSize || 256, maxzoom: o.maxzoom || 18, attribution: o.attribution || "" }
        : { type: "raster", url: `https://api.maptiler.com/tiles/${o.id}/tiles.json?key=${encodeURIComponent(CFG.maptilerKey)}`,
            tileSize: o.tileSize || 256, attribution: CFG.nlsAttribution });
    }
    if (want && !map.getLayer("overlay")) {
      map.addLayer({ id: "overlay", type: "raster", source: want, paint: { "raster-fade-duration": 0 } }, "anchor-overlay");
    }
    if (want) map.setPaintProperty("overlay", "raster-opacity", side.opacity);
  }

  // ---------- apply a side's settings to its map ----------

  function apply(id) {
    const map = maps[id], side = sides[id];
    if (!map || !map._ready) return;
    const y = side.year;
    if (map.getGlobalState().year !== y) map.setGlobalStateProperty("year", y);
    const later = y !== baseYear;   // nothing is "new" or "upgraded" in the first snapshot
    setVis(map, "roads:casing", side.roads);
    setVis(map, "roads:line", side.roads);
    setVis(map, "roads:label", side.roads);
    setVis(map, "roads:up", side.roads && opts.showUp && later);
    setVis(map, "roads:new-glow", side.roads && opts.showNew && later);
    setVis(map, "roads:new", side.roads && opts.showNew && later);
    // Fade the ordinary roads a little so highlights stand out; tunnels are drawn fainter.
    const dim = (opts.showNew || opts.showUp) && later ? 0.75 : 1;
    map.setPaintProperty("roads:line", "line-opacity", ["case", ["==", ["get", "tunnel"], "yes"], 0.45 * dim, dim]);
    setOverlay(map, side);
  }

  function applyAll() {
    apply("A");
    if (comparing) apply("B");
    updateUI();
    store.set("sides", sides);
    store.set("opts", opts);
  }

  // ---------- popup ----------

  function popupHtml(p, side) {
    const cls = p.class || "other";
    const refBg = { motorway: COLORS.motorway, trunk: COLORS.trunk, primary: COLORS.primary }[cls] || "#566170";
    const fy = Number(p.first_year);
    const first = fy <= baseYear
      ? `In the first snapshot (1 Jan ${baseYear}), so mapped in ${baseYear - 1} or earlier`
      : `First in the 1 Jan ${fy} snapshot, so added to OSM during ${fy - 1}`;
    const up = Number(p.upgraded_year);
    const later = side.year !== baseYear;
    const badge = later && fy === side.year
      ? `<span class="badge" style="background:${NEW}">New in ${side.year} snapshot</span>`
      : later && up === side.year ? `<span class="badge" style="background:${UP}">Upgraded in ${side.year} snapshot</span>` : "";
    const rows = [
      ["Class", esc(CLASS_LABEL[cls] || cls) + (p.highway ? ` <span style="color:#566170">(${esc(p.highway)})</span>` : "")],
      ["First seen", esc(first)],
      up > 0 && ["Upgraded", esc(`To its current class by 1 Jan ${up}, so during ${up - 1}`)],
      p.maxspeed && ["Speed limit", esc(p.maxspeed)],
      p.oneway && p.oneway !== "no" && ["One-way", esc(p.oneway)],
      p.bridge && p.bridge !== "no" && ["Bridge", esc(p.bridge)],
      p.tunnel && p.tunnel !== "no" && ["Tunnel", esc(p.tunnel)],
      !p.highway && ["", "Zoom in for the name and details"],
    ].filter(Boolean);
    return `<div class="pop">
      <h4>${p.ref ? `<span class="ref" style="background:${refBg}">${esc(p.ref)}</span>` : ""}${esc(p.name || (p.ref ? "" : "Unnamed road"))}</h4>
      ${badge}
      <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
      <a href="https://www.openstreetmap.org/way/${encodeURIComponent(p.osm_id)}/history" target="_blank" rel="noopener">OSM way ${esc(p.osm_id)} history ↗</a>
    </div>`;
  }

  function onClick(id, e) {
    const map = maps[id], side = sides[id];
    if (!side.roads) return;
    const r = matchMedia("(pointer: coarse)").matches ? 14 : 6;
    const box = [[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]];
    const layers = ["roads:new", "roads:up", "roads:line"]
      .filter((l) => map.getLayer(l) && map.getLayoutProperty(l, "visibility") !== "none");
    const feats = map.queryRenderedFeatures(box, { layers });
    if (!feats.length) return;
    // Prefer the most important road under the finger.
    feats.sort((a, b) => CLASS_ORDER.indexOf(a.properties.class) - CLASS_ORDER.indexOf(b.properties.class));
    new maplibregl.Popup({ maxWidth: "300px", focusAfterOpen: false })
      .setLngLat(e.lngLat).setHTML(popupHtml(feats[0].properties, side)).addTo(map);
  }

  // ---------- maps ----------

  const OSM_CREDIT = '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a> (ODbL)';

  // camera: optional {center, zoom} to start from (the compare map starts where map A is).
  function makeMap(id, camera) {
    const b = manifest.bounds;
    const map = new maplibregl.Map({
      container: "map" + id,
      style: buildStyle(sides[id].year),
      ...(camera || { bounds: b, fitBoundsOptions: { padding: 20 } }),
      maxBounds: [[b[0] - 3, b[1] - 2], [b[2] + 3, b[3] + 2]],
      minZoom: 6,                                  // the road tiles start at zoom 6
      maxZoom: 18,
      hash: id === "A" ? "map" : false,
      attributionControl: { compact: true, customAttribution: OSM_CREDIT },
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
    });
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    // Phones only allow location on https, so skip the button on a plain-http LAN address.
    if (window.isSecureContext) map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: false } }), "top-right");
    map.addControl(new maplibregl.ScaleControl({ unit: "imperial" }), "bottom-right");
    map.on("load", () => { map._ready = true; apply(id); });
    // Touching the map puts the search away so it doesn't cover the map.
    map.on("dragstart", () => closeSearch());
    map.on("click", () => closeSearch());
    map.on("click", (e) => onClick(id, e));
    map.on("mousemove", (e) => {
      const l = ["roads:line", "roads:new"].filter((x) => map.getLayer(x));
      const hit = sides[id].roads && l.length && map.queryRenderedFeatures([[e.point.x - 3, e.point.y - 3], [e.point.x + 3, e.point.y + 3]], { layers: l }).length;
      map.getCanvas().style.cursor = hit ? "pointer" : "";
    });
    map.on("error", (e) => { if (e && e.error) console.warn(e.error.message || e.error); });
    map.on("move", () => {
      if (!comparing || syncing) return;
      const other = maps[id === "A" ? "B" : "A"];
      if (!other) return;
      syncing = true;
      other.jumpTo({ center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() });
      syncing = false;
    });
    maps[id] = map;
    return map;
  }

  // ---------- compare / swipe ----------

  let split = 0.5;
  function setSplit(frac) {
    split = Math.min(0.95, Math.max(0.05, frac));
    $("maps").style.setProperty("--split", split * 100 + "%");
  }

  function setCompare(on) {
    comparing = on;
    $("mapB").hidden = $("divider").hidden = $("sideTags").hidden = $("sideSwitch").hidden = !on;
    $("compareBtn").classList.toggle("on", on);
    $("compareBtn").textContent = on ? "Exit compare" : "Compare side by side";
    if (on) {
      const latest = years[years.length - 1].year;
      if (!sides.B) sides.B = { year: latest, overlay: null, opacity: 1, roads: true };
      // Same thing on both sides would be pointless: default to first vs latest.
      if (sides.A.year === sides.B.year && sides.A.overlay === sides.B.overlay) sides.A.year = baseYear;
      const camera = { center: maps.A.getCenter(), zoom: maps.A.getZoom() };
      syncing = true;   // don't let B's setup moves drag A around
      if (!maps.B) makeMap("B", camera);
      maps.B.resize();
      maps.B.jumpTo(camera);
      syncing = false;
    } else {
      setEditing("A");
    }
    applyAll();
  }

  function setEditing(s) {
    editing = s;
    for (const b of $("sideSwitch").querySelectorAll("button")) b.classList.toggle("on", b.dataset.side === s);
    updateUI();
  }

  function initDivider() {
    const handle = $("handle");
    let dragging = false;
    handle.addEventListener("pointerdown", (e) => { dragging = true; handle.setPointerCapture(e.pointerId); e.preventDefault(); });
    handle.addEventListener("pointermove", (e) => { if (dragging) setSplit(e.clientX / window.innerWidth); });
    const end = () => { dragging = false; };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
    handle.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") setSplit(split - 0.05);
      if (e.key === "ArrowRight") setSplit(split + 0.05);
    });
    setSplit(0.5);
  }

  // ---------- controls ----------

  function sideSummary(s) {
    const o = overlayById(s.overlay);
    const parts = [];
    if (s.roads) parts.push(`${s.year} roads`);
    if (overlayUsable(o)) parts.push(o.name.replace(/^OS /, "OS "));
    return parts.join(" + ") || "Basemap";
  }

  function updateUI() {
    const s = sides[editing];
    const e = yearEntry(s.year);
    $("year").value = s.year;
    $("yearLabel").textContent = s.year;
    $("yearSub").textContent = s.year === baseYear
      ? `1 Jan · first snapshot, ${fmt(e && e.ways)} roads`
      : `1 Jan · ${fmt(e && e.new)} new · ${fmt(e && e.upgraded)} upgraded`;
    $("showRoads").checked = s.roads;
    $("showNew").checked = opts.showNew;
    $("showUp").checked = opts.showUp;
    $("overlay").value = s.overlay && overlayUsable(overlayById(s.overlay)) ? s.overlay : "";
    $("opacity").value = Math.round(s.opacity * 100);
    $("opacityOut").textContent = Math.round(s.opacity * 100) + "%";
    $("opacityRow").classList.toggle("disabled", !$("overlay").value);
    $("tagA").textContent = sideSummary(sides.A);
    if (sides.B) $("tagB").textContent = sideSummary(sides.B);
    const nlsOn = [sides.A, comparing && sides.B].some((x) => x && overlayUsable(overlayById(x.overlay)) && !overlayById(x.overlay).tiles);
    $("creditNls").hidden = !nlsOn;
  }

  function setYear(y) {
    const s = sides[editing];
    s.year = Math.min(years[years.length - 1].year, Math.max(years[0].year, y));
    applyAll();
  }

  // Play steps one year at a time, and only once every map has drawn the year it shows. A fixed timer
  // ran ahead of slow phones: the map fell years behind and kept going after Stop while it caught up.
  const PLAY_STEP_MS = 1500;
  let playRun = 0;

  function mapsDrawn() {
    const ms = [maps.A, comparing && maps.B].filter(Boolean);
    // "idle" fires after the next frame that leaves nothing to load; the repaint makes sure there is one.
    return Promise.all(ms.map((m) => new Promise((done) => {
      const t = setTimeout(done, 15000);           // never hang play on a map that won't settle
      m.once("idle", () => { clearTimeout(t); done(); });
      m.triggerRepaint();
    })));
  }

  function startPlay(first, last) {
    const run = ++playRun;
    playTimer = true;
    const step = async () => {
      const t = performance.now();
      await mapsDrawn();
      if (run !== playRun) return;
      await new Promise((r) => setTimeout(r, Math.max(0, PLAY_STEP_MS - (performance.now() - t))));
      if (run !== playRun) return;
      const y = sides[editing].year;
      setYear(y >= last ? first : y + 1);
      step();
    };
    step();
  }

  function stopPlay() {
    playRun++;                                     // any step still waiting sees this and stops
    playTimer = null;
    $("play").classList.remove("on");
    $("play").textContent = "▶";
  }

  function initControls() {
    const first = years[0].year, last = years[years.length - 1].year;
    const slider = $("year");
    slider.min = first;
    slider.max = last;

    const ticks = $("yearTicks");
    const step = window.innerWidth < 420 ? 3 : 2;
    ticks.style.position = "relative";
    ticks.style.height = "14px";
    for (let y = first; y <= last; y++) {
      if ((y - first) % step && y !== last) continue;
      if (y !== last && last - y < 2) continue;    // keep labels apart near the end
      const t = document.createElement("span");
      t.textContent = y;
      t.style.cssText = `position:absolute;left:${((y - first) / (last - first || 1)) * 100}%;transform:translateX(-50%)`;
      ticks.appendChild(t);
    }

    slider.addEventListener("input", () => { stopPlay(); setYear(Number(slider.value)); });
    $("prevYear").addEventListener("click", () => { stopPlay(); setYear(sides[editing].year - 1); });
    $("nextYear").addEventListener("click", () => { stopPlay(); setYear(sides[editing].year + 1); });
    $("play").addEventListener("click", () => {
      if (playTimer) return stopPlay();
      $("play").classList.add("on");
      $("play").textContent = "❚❚";
      if (sides[editing].year >= last) setYear(first);
      startPlay(first, last);
    });
    document.addEventListener("keydown", (e) => {
      if (e.target.closest("input, select, textarea, dialog")) return;
      if (e.key === "ArrowLeft") { stopPlay(); setYear(sides[editing].year - 1); }
      if (e.key === "ArrowRight") { stopPlay(); setYear(sides[editing].year + 1); }
    });

    $("showRoads").addEventListener("change", (e) => { sides[editing].roads = e.target.checked; applyAll(); });
    $("showNew").addEventListener("change", (e) => { opts.showNew = e.target.checked; applyAll(); });
    $("showUp").addEventListener("change", (e) => { opts.showUp = e.target.checked; applyAll(); });

    const sel = $("overlay");
    sel.add(new Option("None", ""));
    for (const o of overlays) {
      const opt = new Option(o.name + (overlayUsable(o) ? "" : " (needs key)"), o.id);
      opt.disabled = !overlayUsable(o);
      sel.add(opt);
    }
    $("keyNote").hidden = overlays.every(overlayUsable);
    sel.addEventListener("change", () => {
      const s = sides[editing];
      const had = !!s.overlay;
      s.overlay = sel.value || null;
      if (s.overlay && !had && s.opacity < 0.2) s.opacity = 0.75;
      applyAll();
    });
    $("opacity").addEventListener("input", (e) => {
      sides[editing].opacity = Number(e.target.value) / 100;
      $("opacityOut").textContent = e.target.value + "%";
      const m = maps[editing];
      if (m && m.getLayer("overlay")) m.setPaintProperty("overlay", "raster-opacity", sides[editing].opacity);
      store.set("sides", sides);
    });

    $("compareBtn").addEventListener("click", () => setCompare(!comparing));
    for (const b of $("sideSwitch").querySelectorAll("button")) b.addEventListener("click", () => setEditing(b.dataset.side));

    const panel = $("panel");
    // Phones start with just the year controls showing so the map stays visible.
    if (store.get("collapsed", window.innerWidth <= 640)) panel.classList.add("collapsed");
    const sheetState = () => {
      const c = panel.classList.contains("collapsed");
      $("sheetToggle").setAttribute("aria-expanded", String(!c));
      $("sheetLabel").textContent = c ? "▲ Old maps, compare & options" : "▼ Hide options";
      return c;
    };
    sheetState();
    $("sheetToggle").addEventListener("click", () => {
      panel.classList.toggle("collapsed");
      const c = sheetState();
      store.set("collapsed", c);
    });

    $("aboutNls").innerHTML = CFG.nlsAttribution || "";
    $("infoBtn").addEventListener("click", () => $("about").showModal());
    if (!store.get("caveatSeen", false)) $("caveatBanner").hidden = false;
    $("caveatMore").addEventListener("click", () => $("about").showModal());
    $("caveatClose").addEventListener("click", () => { $("caveatBanner").hidden = true; store.set("caveatSeen", true); });
  }

  // ---------- place search ----------

  // Towns and villages come from places.json (built from OSM, loaded on first use). Postcodes go to
  // postcodes.io, only when the text looks like a postcode and the user picks it or presses Enter.
  const KIND_LABEL = ["City", "Town", "Suburb", "Village", "Hamlet"];
  const KIND_ZOOM = [11, 13, 14, 14, 15];
  const PC_FULL = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;
  const PC_OUT = /^[A-Z]{1,2}\d[A-Z\d]?$/i;
  let places = null, placesLoad = null, marker = null, results = [], active = -1;
  let searchSeq = 0, searchHistory = false, caveatWasShown = false;

  // "King's Lynn" -> "kings lynn", "Ynys Môn" -> "ynys mon".
  const norm = (t) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/['\u2019]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

  function loadPlaces() {
    if (!placesLoad) {
      placesLoad = fetch(TILES + (manifest.places || "places.json") + "?v=" + encodeURIComponent(manifest.generated || ""))
        .then((r) => (r.ok ? r.json() : { p: [] }))
        .then((d) => { places = d.p.map(([name, lon, lat, k, near, area, size]) => ({ name, lon, lat, k, near, area, size: size || 0, n: norm(name) })); })
        .catch(() => { places = []; });
    }
    return placesLoad;
  }

  function findPlaces(q) {
    const n = norm(q);
    if (!n || !places) return [];
    const starts = [], words = [];
    for (const p of places) {
      if (p.n.startsWith(n)) starts.push(p);
      else if (p.n.includes(" " + n)) words.push(p);
    }
    // Exact name first, then cities, towns, suburbs, villages, hamlets; bigger places first in each.
    const order = (a, b) => (a.n === n ? 0 : 1) - (b.n === n ? 0 : 1) || a.k - b.k || b.size - a.size || a.name.localeCompare(b.name);
    return [...starts.sort(order), ...words.sort(order)].slice(0, 8);
  }

  function showResults(items, msg) {
    results = items;
    active = items.length ? 0 : -1;
    const ul = $("searchResults");
    ul.innerHTML = items.map((r, i) => `<li role="option"${i === active ? ' class="active"' : ""}><button type="button" data-i="${i}">
        <b>${esc(r.label)}</b><small>${esc(r.sub)}</small></button></li>`).join("")
      + (msg ? `<li class="msg">${esc(msg)}</li>` : "");
  }

  function updateResults() {
    const q = $("searchInput").value.trim();
    if (!q) return showResults([]);
    searchSeq++;                                   // any postcode reply still on its way is now stale
    const items = findPlaces(q).map((p) => ({
      label: p.name, place: p,
      sub: KIND_LABEL[p.k] + (p.near ? ` near ${p.near}` : "") + (p.area ? `, ${p.area}` : ""),
    }));
    // A full postcode goes first. A district ("YO7", but also road numbers like "M6") goes after any places.
    const pc = q.toUpperCase().replace(/\s+/g, " ");
    if (PC_FULL.test(q)) items.unshift({ label: pc, sub: "Postcode", postcode: pc });
    else if (PC_OUT.test(q)) items.push({ label: pc, sub: "Postcode district", postcode: pc });
    showResults(items, places === null ? "Loading places…" : items.length ? "" : "No match in the area this map covers.");
  }

  function goTo(lon, lat, zoom) {
    const map = maps.A;
    if (marker) marker.remove();
    marker = new maplibregl.Marker({ color: "#1d2733" }).setLngLat([lon, lat]).addTo(map);
    map.flyTo({ center: [lon, lat], zoom, speed: 1.6 });
  }

  async function pick(r) {
    if (!r) return;
    if (r.place) {
      await closeSearch();
      return goTo(r.place.lon, r.place.lat, KIND_ZOOM[r.place.k]);
    }
    const full = PC_FULL.test(r.postcode);
    const seq = ++searchSeq;
    showResults([], "Finding postcode…");
    try {
      const res = await fetch(`https://api.postcodes.io/${full ? "postcodes" : "outcodes"}/${encodeURIComponent(r.postcode)}`,
        { signal: AbortSignal.timeout(8000) });
      const d = res.ok ? await res.json() : null;
      if (seq !== searchSeq) return;                // the user moved on: don't move the map now
      const lon = d && d.result && d.result.longitude, lat = d && d.result && d.result.latitude;
      if (lon == null || lat == null) return showResults([], `${r.postcode} not found.`);
      await closeSearch();
      goTo(lon, lat, full ? 16 : 13);
    } catch {
      if (seq === searchSeq) showResults([], "Postcode search is not available right now.");
    }
  }

  function openSearch() {
    if (!$("search").hidden) return;
    $("search").hidden = false;
    $("titlebar").hidden = true;
    caveatWasShown = !$("caveatBanner").hidden;
    $("caveatBanner").hidden = true;
    $("searchInput").focus();
    $("searchInput").select();                     // typing replaces the last search
    // The phone's Back button closes search instead of leaving the page.
    history.pushState({ search: true }, "");
    searchHistory = true;
    loadPlaces().then(updateResults);
  }

  // Resolves once the history entry from openSearch is gone. Moving the map before that would let the
  // Back step restore the old map position from the URL.
  function closeSearch(fromBack) {
    if ($("search").hidden) return Promise.resolve();
    searchSeq++;
    $("search").hidden = true;
    $("titlebar").hidden = false;
    $("caveatBanner").hidden = !caveatWasShown;
    $("searchInput").blur();
    if (searchHistory) {
      searchHistory = false;
      if (fromBack !== true) {                     // drop the entry openSearch added
        return new Promise((done) => {
          const t = setTimeout(done, 500);
          window.addEventListener("popstate", () => { clearTimeout(t); done(); }, { once: true });
          history.back();
        });
      }
    }
    return Promise.resolve();
  }

  function initSearch() {
    const input = $("searchInput");
    $("searchBtn").addEventListener("click", openSearch);
    $("searchClose").addEventListener("click", () => closeSearch());
    window.addEventListener("popstate", () => closeSearch(true));
    input.addEventListener("input", updateResults);
    $("searchForm").addEventListener("submit", (e) => { e.preventDefault(); pick(results[Math.max(active, 0)]); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") return closeSearch();
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && results.length) {
        e.preventDefault();
        active = (active + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
        [...$("searchResults").querySelectorAll("li[role=option]")].forEach((li, i) => li.classList.toggle("active", i === active));
      }
    });
    $("searchResults").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-i]");
      if (b) pick(results[Number(b.dataset.i)]);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "/" && !e.target.closest("input, select, textarea, dialog")) { e.preventDefault(); openSearch(); }
    });
  }

  // ---------- start ----------

  function fail(msg) {
    $("error").hidden = false;
    $("error").innerHTML = msg;
  }

  async function start() {
    try {
      const r = await fetch(TILES + "years.json", { cache: "no-cache" });
      if (!r.ok) throw new Error(r.status);
      manifest = await r.json();
      boundary = await (await fetch(TILES + "boundary.geojson")).json();
    } catch (e) {
      return fail("No road tiles found yet. Run <code>./pipeline.sh</code> to build them.");
    }
    years = manifest.years;
    if (!years.length) return fail("years.json lists no years. Run <code>./pipeline.sh</code>.");
    baseYear = manifest.base_year || years[0].year;
    if (!manifest.roads) return fail("years.json is from an older version. Run <code>./pipeline.sh</code> to rebuild the tiles.");
    overlays = [...(CFG.overlays || []), ...(CFG.extraOverlays || [])];
    basemap = await loadBasemap();

    const latest = years[years.length - 1].year;
    const saved = store.get("sides", null);
    const valid = (s) => s && yearEntry(s.year);
    sides = {
      A: valid(saved && saved.A) ? saved.A : { year: latest, overlay: null, opacity: 0.75, roads: true },
      B: valid(saved && saved.B) ? saved.B : null,
    };

    initControls();
    initSearch();
    initDivider();
    makeMap("A");
    updateUI();
    window.roadsThenNow = { maps, sides, opts };   // for debugging from the console
  }

  start();
})();
