// Roads Then & Now: site configuration. No build step is needed.
// Put private settings (your MapTiler key) in web/config.local.js, which is git-ignored:
//   window.ROADS_CONFIG.maptilerKey = "your-key";
window.ROADS_CONFIG = {
  // MapTiler Cloud key for the National Library of Scotland historic maps.
  // Free account: https://cloud.maptiler.com/  →  keys: https://cloud.maptiler.com/account/keys/
  // Restrict the key to this site's address under "Allowed HTTP origins".
  maptilerKey: "",   // leave empty here; put your key in config.local.js (git-ignored)

  // Background map: a MapLibre style URL. Its current-day road layers are hidden so they don't show
  // through older years. Default: OpenFreeMap Positron (free, no key). "" = plain background.
  // Road name labels use the style's fonts; they need "Noto Sans Regular". With "" they come from
  // OpenFreeMap (set glyphs: "…/{fontstack}/{range}.pbf" to self-host them).
  // basemapStyle: "https://tiles.openfreemap.org/styles/positron",

  // Where years.json and the .pmtiles files are served from (relative to the page).
  tilesBase: "tiles/",

  // NLS georeferenced OS maps hosted on MapTiler Cloud (all cover the whole of Great Britain).
  // https://maps.nls.uk/projects/api/  Licence: CC BY 3.0, attribution to the NLS required.
  // tileSize: MapLibre's request size; 256 suits these scanned maps.
  overlays: [
    { id: "uk-osgb63k1885", name: "OS one-inch 'Hills' edition, 1885–1903", tileSize: 256 },
    { id: "uk-osgb10k1888", name: "OS six-inch, 1888–1913", tileSize: 256 },
    { id: "uk-osgb1888", name: "OS 1900s (multi-scale)", tileSize: 256 },
    { id: "uk-osgb1919", name: "OS 1920s–1940s (multi-scale)", tileSize: 256 },
    { id: "uk-osgb25k1937", name: "OS 1:25,000 Provisional, 1937–1961", tileSize: 256 },
    { id: "uk-osgb63k1955", name: "OS one-inch 7th Series, 1955–1961", tileSize: 256 },
  ],

  // Extra raster overlays that don't use MapTiler, e.g.
  // { id: "my-layer", name: "…", tiles: ["https://…/{z}/{x}/{y}.png"], maxzoom: 16, attribution: "…" }
  extraOverlays: [],

  nlsAttribution:
    '<a href="https://maps.nls.uk/" target="_blank" rel="noopener">Historic maps © National Library of Scotland</a> ' +
    '(<a href="https://creativecommons.org/licenses/by/3.0/" target="_blank" rel="noopener">CC BY</a>) via ' +
    '<a href="https://www.maptiler.com/copyright/" target="_blank" rel="noopener">MapTiler</a>',
};
