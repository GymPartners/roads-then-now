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
  const MAX_LOADED_YEARS = 4;

  const store = {
    get(k, d) { try { const v = localStorage.getItem("rtn:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("rtn:" + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  };

  const protocol = new pmtiles.Protocol();
  maplibregl.addProtocol("pmtiles", protocol.tile);

  let manifest, years, baseYear, overlays, boundary;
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

  function buildStyle() {
    const style = {
      version: 8,
      glyphs: abs("vendor/basemaps-assets/fonts/") + "{fontstack}/{range}.pbf",   // keep the braces unescaped
      sprite: abs("vendor/basemaps-assets/sprites/v4/light"),
      sources: {},
      layers: [],
    };
    const base = [], labels = [];
    if (manifest.basemap) {
      style.sources.basemap = {
        type: "vector",
        url: "pmtiles://" + TILES + manifest.basemap,
        attribution: '<a href="https://protomaps.com" target="_blank" rel="noopener">Protomaps</a>',
      };
      // Drop the basemap's current-day roads (the yearly layers replace them); keep rail, piers, runways.
      const keep = /^roads_(rail|pier|runway|taxiway)/;
      for (const l of basemaps.layers("basemap", basemaps.namedFlavor("light"), { lang: "en" })) {
        if (l.id.startsWith("roads_") && !keep.test(l.id)) continue;
        (l.type === "symbol" ? labels : base).push(l);
      }
    } else {
      base.push({ id: "background", type: "background", paint: { "background-color": "#f2f1ed" } });
    }
    style.sources.boundary = { type: "geojson", data: maskGeoJSON() };
    style.layers = [
      ...base,
      anchor("anchor-overlay"),
      { id: "mask", type: "fill", source: "boundary", filter: ["==", ["get", "kind"], "mask"],
        paint: { "fill-color": "#eceae4", "fill-opacity": 0.6 } },
      { id: "edge", type: "line", source: "boundary", filter: ["==", ["get", "kind"], "edge"],
        paint: { "line-color": "#1d2733", "line-opacity": 0.4, "line-width": 1.2, "line-dasharray": [3, 2] } },
      anchor("anchor-roads"),
      ...labels,
      anchor("anchor-labels"),
    ];
    return style;
  }

  // ---------- per-year road layers ----------

  function addYear(map, y) {
    const src = "roads-" + y;
    if (map.getSource(src)) return;
    const entry = yearEntry(y);
    map.addSource(src, { type: "vector", url: "pmtiles://" + TILES + entry.file });
    const common = { source: src, "source-layer": "roads", layout: { "line-cap": "round", "line-join": "round", "line-sort-key": sortExpr } };
    const majors = ["in", ["get", "class"], ["literal", ["motorway", "trunk", "primary", "secondary"]]];
    map.addLayer({ ...common, id: `${y}:casing`, type: "line", minzoom: 9, filter: majors,
      paint: { "line-color": "#ffffff", "line-width": widthExpr(2), "line-opacity": 0.9 } }, "anchor-roads");
    map.addLayer({ ...common, id: `${y}:line`, type: "line",
      paint: { "line-color": colorExpr, "line-width": widthExpr() } }, "anchor-roads");
    map.addLayer({ ...common, id: `${y}:up`, type: "line", filter: ["==", ["get", "change"], "upgraded"],
      paint: { "line-color": UP, "line-width": widthExpr(2, 1.1) } }, "anchor-roads");
    map.addLayer({ ...common, id: `${y}:new-glow`, type: "line", filter: ["==", ["get", "change"], "new"],
      paint: { "line-color": NEW, "line-width": widthExpr(7, 1.2), "line-blur": 4, "line-opacity": 0.35 } }, "anchor-roads");
    map.addLayer({ ...common, id: `${y}:new`, type: "line", filter: ["==", ["get", "change"], "new"],
      paint: { "line-color": NEW, "line-width": widthExpr(1.6, 1.1) } }, "anchor-roads");
    map.addLayer({
      id: `${y}:label`, type: "symbol", source: src, "source-layer": "roads", minzoom: 13,
      filter: ["any", ["has", "name"], ["has", "ref"]],
      layout: {
        "symbol-placement": "line", "symbol-sort-key": sortExpr,
        "text-field": ["case", ["all", ["has", "ref"], ["!", ["has", "name"]]], ["get", "ref"],
          ["all", ["has", "ref"], ["has", "name"]], ["concat", ["get", "name"], " (", ["get", "ref"], ")"], ["get", "name"]],
        "text-font": ["Noto Sans Regular"], "text-size": ["interpolate", ["linear"], ["zoom"], 13, 10.5, 17, 13.5],
        "text-max-angle": 30, "text-padding": 4,
      },
      paint: { "text-color": "#2b3440", "text-halo-color": "#ffffff", "text-halo-width": 1.6 },
    }, "anchor-labels");
    map._years.push(y);
  }

  const YEAR_LAYERS = ["casing", "line", "up", "new-glow", "new", "label"];

  function removeYear(map, y) {
    for (const l of YEAR_LAYERS) if (map.getLayer(`${y}:${l}`)) map.removeLayer(`${y}:${l}`);
    if (map.getSource("roads-" + y)) map.removeSource("roads-" + y);
    map._years = map._years.filter((v) => v !== y);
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
    if (side.roads) addYear(map, y);
    for (const v of map._years) {
      const on = side.roads && v === y;
      setVis(map, `${v}:casing`, on);
      setVis(map, `${v}:line`, on);
      setVis(map, `${v}:label`, on);
      setVis(map, `${v}:up`, on && opts.showUp && v !== baseYear);
      setVis(map, `${v}:new-glow`, on && opts.showNew && v !== baseYear);
      setVis(map, `${v}:new`, on && opts.showNew && v !== baseYear);
    }
    if (map.getLayer(`${y}:line`)) {
      // Fade the ordinary roads a little so highlights stand out; tunnels are drawn fainter.
      const dim = (opts.showNew || opts.showUp) && y !== baseYear ? 0.75 : 1;
      map.setPaintProperty(`${y}:line`, "line-opacity", ["case", ["==", ["get", "tunnel"], "yes"], 0.45 * dim, dim]);
    }
    while (map._years.length > MAX_LOADED_YEARS) {
      const old = map._years.find((v) => v !== y);
      if (old === undefined) break;
      removeYear(map, old);
    }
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
    const badge = p.change === "new"
      ? `<span class="badge" style="background:${NEW}">New in ${side.year} snapshot</span>`
      : p.change === "upgraded" ? `<span class="badge" style="background:${UP}">Upgraded in ${side.year} snapshot</span>` : "";
    const up = Number(p.upgraded_year);
    const rows = [
      ["Class", `${esc(CLASS_LABEL[cls] || cls)} <span style="color:#566170">(${esc(p.highway)})</span>`],
      ["First seen", esc(first)],
      up > 0 && ["Upgraded", esc(`To its current class by 1 Jan ${up}, so during ${up - 1}`)],
      p.maxspeed && ["Speed limit", esc(p.maxspeed)],
      p.oneway && p.oneway !== "no" && ["One-way", esc(p.oneway)],
      p.bridge && p.bridge !== "no" && ["Bridge", esc(p.bridge)],
      p.tunnel && p.tunnel !== "no" && ["Tunnel", esc(p.tunnel)],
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
    const layers = [`${side.year}:new`, `${side.year}:up`, `${side.year}:line`]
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
      style: buildStyle(),
      ...(camera || { bounds: b, fitBoundsOptions: { padding: 20 } }),
      maxBounds: [[b[0] - 3, b[1] - 2], [b[2] + 3, b[3] + 2]],
      minZoom: 5,
      maxZoom: 18,
      hash: id === "A" ? "map" : false,
      attributionControl: { compact: true, customAttribution: OSM_CREDIT },
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
    });
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: false } }), "top-right");
    map.addControl(new maplibregl.ScaleControl({ unit: "imperial" }), "bottom-right");
    map._years = [];
    map.on("load", () => { map._ready = true; apply(id); });
    map.on("click", (e) => onClick(id, e));
    map.on("mousemove", (e) => {
      const y = sides[id].year;
      const l = [`${y}:line`, `${y}:new`].filter((x) => map.getLayer(x));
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
      ? `1 Jan ${s.year} · first snapshot, ${fmt(e && e.ways)} ways`
      : `1 Jan ${s.year} · ${fmt(e && e.new)} new · ${fmt(e && e.upgraded)} upgraded`;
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

  function stopPlay() {
    clearInterval(playTimer);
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
      if (y !== last && last - y < step) continue;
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
      playTimer = setInterval(() => {
        const y = sides[editing].year;
        setYear(y >= last ? first : y + 1);
      }, 1500);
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
    overlays = [...(CFG.overlays || []), ...(CFG.extraOverlays || [])];

    const latest = years[years.length - 1].year;
    const saved = store.get("sides", null);
    const valid = (s) => s && yearEntry(s.year);
    sides = {
      A: valid(saved && saved.A) ? saved.A : { year: latest, overlay: null, opacity: 0.75, roads: true },
      B: valid(saved && saved.B) ? saved.B : null,
    };

    initControls();
    initDivider();
    makeMap("A");
    updateUI();
    window.roadsThenNow = { maps, sides, opts };   // for debugging from the console
  }

  start();
})();
