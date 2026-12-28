# Gəncə 1:1 • v0.5.0

The standalone HTML starts from OpenStreetMap data at 2026-12-28 15:51:34 UTC. © OpenStreetMap contributors, ODbL https://www.openstreetmap.org/copyright . The query is src/geo/ganja.ql and the supplied response is audit/osm.json.gz. The administrative boundary and elevation grids come from the prior build and are not updated by this query.

Use “OSM-i yenilə” to refresh supported layers in memory. While this tab is visible and automatic updates are on, it requests a city snapshot every ten minutes. Controls lets you switch this off. A new session starts from the bundled snapshot. No location tracking is needed. The two Overpass endpoints receive the fixed city query. On error or a stale response the last view stays in use. This is a community map, not live surveillance or complete ground truth.

The renderer uses mapped building outlines, highways, rail and airport ways, selected land and water polygons, and tagged nodes. A blue building footprint has no mapped height or level count. Level counts convert to approximate metric heights. Widths, line thicknesses, vertical offsets, materials and lighting are schematic. Markers are clickable OSM links. Nearby labels are culled to avoid overlap. No simulated traffic, procedural street fixtures or inferred building layer is active. Legacy scripts and models are not used by this build.

## Build

Run npm install, then npm run dev or npm run build. To reproduce the saved dataset and HTML from the project root use

```sh
gzip -dc audit/osm.json.gz > osm.json
node scripts/snapshot.cjs osm.json
python3 scripts/check-osm.py osm.json
npm run build
python3 scripts/offline.py GANJA-1-1-v0.5.0.html
```

## v0.6.0 — rendering and data changes

Everything from v0.5.0 is preserved: same world origin, same chunks and coordinates, OSM auto-sync, HUD, minimap, landmarks and the East district jump. No traffic, trees or buildings were invented.

**Rendering**
- Sky shader rewritten as Rayleigh + Mie single scattering with an air-mass curve; the sun, haze and horizon now change with the time-of-day slider.
- Image-based lighting: a 256 px prefiltered environment map is baked from the live sky (debounced) and applied to building, road and landmark materials.
- `createFacadeTexture()` and `createRoofTexture()` existed in `src/scene/textures.ts` but were never bound; walls and roofs were flat colour. They are now bound with anisotropic filtering, so buildings carry window and roof patterns. The old facade material had no glass at all.
- `renderer.shadowMap.autoUpdate` is off: the sun shadow map is re-rendered only when the snapped shadow centre moves, chunks change, time changes or the quality preset changes.
- Adaptive resolution (0.72–1.0 of the quality cap) keeps frame time under 60 fps on integrated GPUs; it is disabled under automation so screenshots stay comparable.
- Landmark materials use environment reflections (dome metalness, gilded finials, glass).

**Terrain**
- Copernicus GLO-30 (30 m, cleaned) is now the default ground. `?terrain=original` switches back to the SRTM 90 m grid. The older preview toggle was inverted accordingly.

**Satellite ground**
- `scripts/fetch-satellite.py` builds `public/data/imagery/ganja-s2cloudless-2017.jpg` from the EOX Sentinel-2 cloudless 2017 layer (CC BY 4.0, no account). 3,721 × 3,113 px covering 27 × 22.5 km, 208 WMTS tiles, about 20 s.
- The layer is historic (2017 composite), not live, and is labelled as such in the data panel and footer.
- It is loaded with `fetch` + `createImageBitmap` so the offline single-file build can serve it too. If the files are missing the terrain silently uses its procedural texture.
- Most open ground inside the city already has OSM area polygons drawn above the terrain, so the satellite is visible where nothing is mapped: outside the city, around the airport and along the Ganjachay corridor.

**Attribution and data honesty**
- The footer now carries OSM (ODbL), the DEM credit and the satellite credit with its licence link.
- The data panel says how many building heights are estimated and that unmapped areas are left empty.
- OSM auto-sync is unchanged (every 10 minutes while the tab is visible; manual "OSM-i yenilə").

**Build**
`npm run build` now runs `tsc --noEmit && vite build && python3 scripts/offline.py dist/index.html`, producing the standalone `dist/index.html` (about 6.7 MB) that also runs from `file://`.

**Not done in this release (honest gaps)**
- No facade reference imagery (Mapillary, Wikimedia, street photos) was obtained, so facades remain a generic mapped texture tinted by OSM colour tags and storey counts. No landmark was re-modelled from a photograph; the six existing landmark models are unchanged apart from material reflectivity.
- No improved buildings or roads were added: the active data is the bundled OSM snapshot plus live Overpass refresh. The extra-footprint and road-graph tools in `tools/ganja-geo` are not wired into the viewer.
- The tile textures are procedural (canvas), not authored PBR texture sets; "PBR" here means the Standard material with metalness/roughness, environment reflections and a real sun, not scanned materials.
- The included terrain is still the cleaned GLO-30 "preview" grid (EGM2008 heights aligned to the old SRTM vertical offset); a true EGM2008 datum conversion is not applied.
- Not measured on real Apple Silicon hardware: frame time was only checked in headless Chromium with software rendering.

Primary data published 2026-12-28 15:51 UTC (see HUD). To refresh satellite imagery: `python3 scripts/fetch-satellite.py` then rebuild.
