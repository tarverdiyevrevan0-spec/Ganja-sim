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
