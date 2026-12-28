/**
 * Fetches real OpenStreetMap data (via Overpass API) and real elevation data
 * (via Open-Meteo Copernicus DEM API) for Ganja, Azerbaijan, then splits the
 * city into compact 500m x 500m chunk JSON files for progressive 3D streaming.
 *
 * Run with: bun run fetch-data
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CHUNK_SIZE,
  DEFAULT_ORIGIN_LAT,
  DEFAULT_ORIGIN_LON,
  chunkKeyString,
  createProjection,
  worldToChunkKey,
} from '../src/geo/projection.ts';
import type {
  AreaData,
  BuildingData,
  ChunkData,
  CityManifest,
  ElevationGridData,
  LandmarkData,
  RoadData,
  WaterwayData,
} from '../src/geo/types.ts';

const HALF_SPAN_METERS = 2000; // 4km x 4km core area (8x8 = 64 chunks of 500m)
const ELEVATION_HALF_SPAN = 2800; // slightly wider than OSM bounds for horizon terrain
const ELEVATION_GRID_SIZE = 29; // 29 x 29 = 841 real DEM samples (~200m spacing)

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const OUT_DIR = join(process.cwd(), 'public', 'data');
const CHUNKS_DIR = join(OUT_DIR, 'chunks');

const proj = createProjection(DEFAULT_ORIGIN_LAT, DEFAULT_ORIGIN_LON);
const [maxLat, minLon] = proj.xzToLatLon(-HALF_SPAN_METERS, -HALF_SPAN_METERS);
const [minLat, maxLon] = proj.xzToLatLon(HALF_SPAN_METERS, HALF_SPAN_METERS);

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

interface OsmGeomPt {
  lat: number;
  lon: number;
}

interface OsmElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  tags?: Record<string, string>;
  geometry?: OsmGeomPt[];
  members?: Array<{
    type: string;
    ref: number;
    role: string;
    geometry?: OsmGeomPt[];
  }>;
}

interface OverpassResponse {
  elements: OsmElement[];
}

async function fetchOverpass(query: string): Promise<OverpassResponse> {
  let lastError: unknown;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      console.log(`Querying Overpass API: ${endpoint}`);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'GANJA-1-1-City-Simulator/0.1 (Open-Source Educational)',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const data = (await res.json()) as OverpassResponse;
      if (!Array.isArray(data.elements)) {
        throw new Error('Malformed Overpass JSON response');
      }
      console.log(`Received ${data.elements.length} OSM elements from ${endpoint}`);
      return data;
    } catch (err) {
      lastError = err;
      console.warn(`Mirror failed (${endpoint}):`, err instanceof Error ? err.message : err);
    }
  }
  throw new Error(`All Overpass mirrors failed. Last error: ${String(lastError)}`);
}

function ptsToFlatXZ(pts: OsmGeomPt[]): number[] {
  const flat: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    const [x, z] = proj.latLonToXZ(pts[i].lat, pts[i].lon);
    flat.push(round1(x), round1(z));
  }
  return flat;
}

function stripClosingDuplicate(flat: number[]): number[] {
  if (flat.length >= 6) {
    const dx = flat[0] - flat[flat.length - 2];
    const dz = flat[1] - flat[flat.length - 1];
    if (dx * dx + dz * dz < 0.01) {
      return flat.slice(0, flat.length - 2);
    }
  }
  return flat;
}

function ringCentroid(flat: number[]): [number, number] {
  let sx = 0;
  let sz = 0;
  const n = Math.floor(flat.length / 2);
  if (n === 0) return [0, 0];
  for (let i = 0; i < n; i++) {
    sx += flat[i * 2];
    sz += flat[i * 2 + 1];
  }
  return [sx / n, sz / n];
}

function polygonAreaAbs(flat: number[]): number {
  const n = Math.floor(flat.length / 2);
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    sum += flat[i * 2] * flat[j * 2 + 1] - flat[j * 2] * flat[i * 2 + 1];
  }
  return Math.abs(sum) * 0.5;
}

function stitchSegments(segments: OsmGeomPt[][]): OsmGeomPt[][] {
  const remaining = segments
    .filter((s) => s.length >= 2)
    .map((s) => [...s]);
  const rings: OsmGeomPt[][] = [];
  const samePt = (a: OsmGeomPt, b: OsmGeomPt) =>
    Math.abs(a.lat - b.lat) < 1e-6 && Math.abs(a.lon - b.lon) < 1e-6;

  while (remaining.length > 0) {
    let current = remaining.shift()!;
    let changed = true;
    while (changed && !samePt(current[0], current[current.length - 1])) {
      changed = false;
      for (let i = 0; i < remaining.length; i++) {
        const seg = remaining[i];
        const tail = current[current.length - 1];
        if (samePt(tail, seg[0])) {
          current.push(...seg.slice(1));
          remaining.splice(i, 1);
          changed = true;
          break;
        }
        if (samePt(tail, seg[seg.length - 1])) {
          current.push(...seg.slice(0, -1).reverse());
          remaining.splice(i, 1);
          changed = true;
          break;
        }
        const head = current[0];
        if (samePt(head, seg[seg.length - 1])) {
          current = [...seg.slice(0, -1), ...current];
          remaining.splice(i, 1);
          changed = true;
          break;
        }
        if (samePt(head, seg[0])) {
          current = [...seg.slice(1).reverse(), ...current];
          remaining.splice(i, 1);
          changed = true;
          break;
        }
      }
    }
    if (current.length >= 4 && samePt(current[0], current[current.length - 1])) {
      rings.push(current);
    }
  }
  return rings;
}

function parseLengthMeters(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  const match = s.match(/^([0-9]+(?:\.[0-9]+)?)\s*(m|meter|meters|ft|feet|')?$/);
  if (!match) return undefined;
  const val = parseFloat(match[1]);
  if (!Number.isFinite(val) || val <= 0) return undefined;
  if (match[2] === 'ft' || match[2] === 'feet' || match[2] === "'") {
    return val * 0.3048;
  }
  return val;
}

function estimateBuildingHeight(
  tags: Record<string, string>,
  areaSqm: number
): {
  height: number;
  minHeight: number;
  heightSource: 'osm-height' | 'osm-levels' | 'estimated';
  levels?: number;
} {
  const minHeight = parseLengthMeters(tags['min_height']) ?? 0;
  const realHeight = parseLengthMeters(tags['height']);
  const levelsRaw = tags['building:levels'];
  const parsedLevels = levelsRaw ? parseFloat(levelsRaw) : NaN;
  const hasLevels = Number.isFinite(parsedLevels) && parsedLevels > 0 && parsedLevels < 120;

  if (realHeight && realHeight >= 2 && realHeight <= 260) {
    return {
      height: round1(realHeight),
      minHeight: round1(minHeight),
      heightSource: 'osm-height',
      levels: hasLevels ? Math.round(parsedLevels) : undefined,
    };
  }

  if (hasLevels) {
    const bType = (tags['building'] || 'yes').toLowerCase();
    const floorH =
      bType === 'industrial' || bType === 'warehouse' || bType === 'retail' || bType === 'commercial'
        ? 3.8
        : bType === 'mosque' || bType === 'church' || bType === 'public' || bType === 'civic'
          ? 4.4
          : 3.15;
    return {
      height: round1(Math.max(3.2, parsedLevels * floorH + 0.6)),
      minHeight: round1(minHeight),
      heightSource: 'osm-levels',
      levels: Math.round(parsedLevels),
    };
  }

  // Transparent typological fallback when OSM lacks height & levels tags
  const bType = (tags['building'] || 'yes').toLowerCase();
  let est = 7.2;
  switch (bType) {
    case 'house':
    case 'detached':
    case 'bungalow':
    case 'semidetached_house':
    case 'terrace':
      est = areaSqm > 180 ? 7.4 : 4.8;
      break;
    case 'garage':
    case 'garages':
    case 'shed':
    case 'hut':
    case 'kiosk':
      est = 3.0;
      break;
    case 'apartments':
      est = areaSqm > 500 ? 16.5 : 13.5;
      break;
    case 'commercial':
    case 'office':
    case 'hotel':
      est = areaSqm > 600 ? 15.0 : 10.5;
      break;
    case 'retail':
    case 'supermarket':
      est = 6.2;
      break;
    case 'school':
    case 'university':
    case 'college':
    case 'hospital':
    case 'public':
    case 'civic':
    case 'government':
      est = 12.0;
      break;
    case 'mosque':
    case 'church':
    case 'cathedral':
      est = 14.5;
      break;
    case 'industrial':
    case 'warehouse':
    case 'manufacture':
      est = 8.2;
      break;
    case 'stadium':
      est = 16.0;
      break;
    default:
      if (areaSqm < 45) est = 3.5;
      else if (areaSqm < 140) est = 5.4;
      else if (areaSqm < 380) est = 7.8;
      else if (areaSqm < 900) est = 11.2;
      else est = 14.0;
      break;
  }

  return {
    height: round1(est),
    minHeight: round1(minHeight),
    heightSource: 'estimated',
  };
}

function getRoadWidth(tags: Record<string, string>): number {
  const explicit = parseLengthMeters(tags['width']);
  if (explicit && explicit >= 1 && explicit <= 50) return round1(explicit);
  const lanes = tags['lanes'] ? parseFloat(tags['lanes']) : NaN;
  const hw = (tags['highway'] || 'residential').toLowerCase();

  if (Number.isFinite(lanes) && lanes >= 1 && lanes <= 12) {
    return round1(Math.max(3.5, lanes * 3.4));
  }

  switch (hw) {
    case 'motorway':
    case 'trunk':
      return 14.0;
    case 'primary':
      return 12.0;
    case 'secondary':
      return 9.5;
    case 'tertiary':
      return 7.5;
    case 'motorway_link':
    case 'trunk_link':
    case 'primary_link':
    case 'secondary_link':
    case 'tertiary_link':
      return 6.0;
    case 'unclassified':
    case 'residential':
      return 6.2;
    case 'living_street':
      return 4.8;
    case 'pedestrian':
      return 5.5;
    case 'service':
      return 3.8;
    case 'track':
      return 3.2;
    case 'footway':
    case 'cycleway':
    case 'path':
    case 'steps':
      return 2.0;
    default:
      return 5.0;
  }
}

function classifyArea(tags: Record<string, string>): AreaData['kind'] | null {
  const leisure = (tags['leisure'] || '').toLowerCase();
  const landuse = (tags['landuse'] || '').toLowerCase();
  const natural = (tags['natural'] || '').toLowerCase();
  const place = (tags['place'] || '').toLowerCase();

  if (natural === 'water' || landuse === 'reservoir' || landuse === 'basin' || tags['water']) {
    return 'water';
  }
  if (leisure === 'park' || leisure === 'garden' || leisure === 'nature_reserve' || natural === 'park') {
    return 'park';
  }
  if (landuse === 'forest' || natural === 'wood') {
    return 'forest';
  }
  if (leisure === 'pitch' || leisure === 'stadium' || leisure === 'track') {
    return 'pitch';
  }
  if (
    landuse === 'grass' ||
    landuse === 'meadow' ||
    landuse === 'recreation_ground' ||
    landuse === 'village_green' ||
    natural === 'grassland' ||
    natural === 'scrub' ||
    leisure === 'playground'
  ) {
    return 'grass';
  }
  if (landuse === 'cemetery') {
    return 'cemetery';
  }
  if (place === 'square' || landuse === 'plaza' || tags['highway'] === 'pedestrian' && tags['area'] === 'yes') {
    return 'plaza';
  }
  return null;
}

function formatAddress(tags: Record<string, string>): string | undefined {
  const street = tags['addr:street'];
  const num = tags['addr:housenumber'];
  if (street && num) return `${street} ${num}`;
  if (street) return street;
  return undefined;
}

function getPreferredName(tags: Record<string, string>): string | undefined {
  return tags['name:en'] || tags['int_name'] || tags['name'] || tags['name:az'];
}

function isPointInsideBounds(x: number, z: number): boolean {
  return (
    x >= -HALF_SPAN_METERS - 200 &&
    x <= HALF_SPAN_METERS + 200 &&
    z >= -HALF_SPAN_METERS - 200 &&
    z <= HALF_SPAN_METERS + 200
  );
}

/** Splits a polyline across chunk boundaries by assigning each subsegment to its midpoint chunk */
function getRoadChunkTouches(flat: number[]): Array<[number, number]> {
  const seen = new Set<string>();
  const result: Array<[number, number]> = [];
  const n = Math.floor(flat.length / 2);
  for (let i = 0; i < n; i++) {
    const [cx, cz] = worldToChunkKey(flat[i * 2], flat[i * 2 + 1], CHUNK_SIZE);
    const k = chunkKeyString(cx, cz);
    if (!seen.has(k)) {
      seen.add(k);
      result.push([cx, cz]);
    }
    if (i < n - 1) {
      const mx = (flat[i * 2] + flat[(i + 1) * 2]) * 0.5;
      const mz = (flat[i * 2 + 1] + flat[(i + 1) * 2 + 1]) * 0.5;
      const [mcx, mcz] = worldToChunkKey(mx, mz, CHUNK_SIZE);
      const mk = chunkKeyString(mcx, mcz);
      if (!seen.has(mk)) {
        seen.add(mk);
        result.push([mcx, mcz]);
      }
    }
  }
  return result;
}

async function fetchElevationGrid(): Promise<ElevationGridData> {
  const minX = -ELEVATION_HALF_SPAN;
  const maxX = ELEVATION_HALF_SPAN;
  const minZ = -ELEVATION_HALF_SPAN;
  const maxZ = ELEVATION_HALF_SPAN;
  const cols = ELEVATION_GRID_SIZE;
  const rows = ELEVATION_GRID_SIZE;

  const lats: number[] = [];
  const lons: number[] = [];

  for (let r = 0; r < rows; r++) {
    const z = minZ + (r / (rows - 1)) * (maxZ - minZ);
    for (let c = 0; c < cols; c++) {
      const x = minX + (c / (cols - 1)) * (maxX - minX);
      const [lat, lon] = proj.xzToLatLon(x, z);
      lats.push(Math.round(lat * 100000) / 100000);
      lons.push(Math.round(lon * 100000) / 100000);
    }
  }

  try {
    console.log(`Fetching ${lats.length} real elevation samples from Open-Meteo Copernicus DEM...`);
    const heights: number[] = [];
    const batchSize = 100;
    for (let i = 0; i < lats.length; i += batchSize) {
      const latBatch = lats.slice(i, i + batchSize).join(',');
      const lonBatch = lons.slice(i, i + batchSize).join(',');
      const url = `https://api.open-meteo.com/v1/elevation?latitude=${latBatch}&longitude=${lonBatch}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'GANJA-1-1-City-Simulator/0.1' },
        signal: AbortSignal.timeout(25_000),
      });
      if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
      const json = (await res.json()) as { elevation?: number[] };
      if (!Array.isArray(json.elevation) || json.elevation.length !== lats.slice(i, i + batchSize).length) {
        throw new Error('Malformed Open-Meteo elevation payload');
      }
      for (const h of json.elevation) {
        heights.push(round1(Number.isFinite(h) ? h : 0));
      }
    }

    // Center sample is the origin elevation
    const centerIdx = Math.floor(rows / 2) * cols + Math.floor(cols / 2);
    const baseElevation = heights[centerIdx] ?? 408;
    const minElevation = Math.min(...heights);
    const maxElevation = Math.max(...heights);

    console.log(
      `Elevation loaded! Origin=${baseElevation}m, range=${minElevation}m..${maxElevation}m`
    );

    return {
      source: 'Open-Meteo Elevation API (Copernicus GLO-90 DEM)',
      attribution: 'Elevation © Copernicus / Open-Meteo',
      isReal: true,
      minX,
      maxX,
      minZ,
      maxZ,
      cols,
      rows,
      baseElevation: round1(baseElevation),
      minElevation: round1(minElevation),
      maxElevation: round1(maxElevation),
      heights,
    };
  } catch (err) {
    console.warn(
      'Elevation fetch failed; falling back to flat ground (clearly marked as non-DEM):',
      err instanceof Error ? err.message : err
    );
    return {
      source: 'flat-fallback',
      attribution: 'Flat ground (DEM unavailable)',
      isReal: false,
      minX,
      maxX,
      minZ,
      maxZ,
      cols: 2,
      rows: 2,
      baseElevation: 0,
      minElevation: 0,
      maxElevation: 0,
      heights: [0, 0, 0, 0],
    };
  }
}

async function main() {
  await mkdir(CHUNKS_DIR, { recursive: true });

  const bbox = `${minLat.toFixed(6)},${minLon.toFixed(6)},${maxLat.toFixed(6)},${maxLon.toFixed(6)}`;
  console.log(`Fetching real OSM data for Ganja bbox: ${bbox} (~4km x 4km)`);

  const overpassQuery = `
[out:json][timeout:85];
(
  way["building"](${bbox});
  relation["building"](${bbox});
  way["highway"](${bbox});
  way["leisure"~"^(park|garden|pitch|stadium|playground|nature_reserve|track)$"](${bbox});
  relation["leisure"~"^(park|garden|pitch|stadium|nature_reserve)$"](${bbox});
  way["landuse"~"^(forest|grass|meadow|recreation_ground|village_green|cemetery|reservoir|basin|plaza)$"](${bbox});
  relation["landuse"~"^(forest|grass|meadow|recreation_ground|village_green|cemetery|reservoir|basin)$"](${bbox});
  way["natural"~"^(water|wood|grassland|scrub|park)$"](${bbox});
  relation["natural"~"^(water|wood|grassland|scrub)$"](${bbox});
  way["waterway"~"^(river|canal|stream)$"](${bbox});
  way["place"="square"](${bbox});
  relation["place"="square"](${bbox});
  node["name"]["historic"](${bbox});
  node["name"]["tourism"~"^(attraction|museum|monument|viewpoint)$"](${bbox});
  node["name"]["amenity"~"^(place_of_worship|university|townhall|theatre|library)$"](${bbox});
  node["name"]["railway"="station"](${bbox});
);
out geom;
`.trim();

  const [osm, elevation] = await Promise.all([
    fetchOverpass(overpassQuery),
    fetchElevationGrid(),
  ]);

  const chunks = new Map<string, ChunkData>();
  function getChunk(cx: number, cz: number): ChunkData {
    const key = chunkKeyString(cx, cz);
    let ch = chunks.get(key);
    if (!ch) {
      ch = {
        cx,
        cz,
        chunkSize: CHUNK_SIZE,
        buildings: [],
        roads: [],
        areas: [],
        waterways: [],
      };
      chunks.set(key, ch);
    }
    return ch;
  }

  let totalBuildings = 0;
  let buildingsWithOsmHeight = 0;
  let buildingsWithOsmLevels = 0;
  let buildingsEstimatedHeight = 0;
  let totalRoads = 0;
  let totalAreas = 0;
  let totalWaterways = 0;

  const landmarkMap = new Map<string, LandmarkData>();
  function maybeAddLandmark(
    id: string,
    tags: Record<string, string>,
    lat: number,
    lon: number,
    recommendedDistance: number
  ) {
    const name = getPreferredName(tags);
    if (!name) return;
    const category =
      tags['amenity'] === 'place_of_worship'
        ? 'Mosque / Worship'
        : tags['historic']
          ? 'Historic'
          : tags['leisure'] === 'park' || tags['leisure'] === 'garden'
            ? 'Park'
            : tags['place'] === 'square'
              ? 'Square'
              : tags['amenity'] === 'university'
                ? 'University'
                : tags['railway'] === 'station'
                  ? 'Station'
                  : tags['tourism']
                    ? 'Attraction'
                    : tags['amenity'] === 'theatre' || tags['amenity'] === 'townhall'
                      ? 'Civic'
                      : '';
    if (!category) return;

    const norm = name.toLowerCase().trim();
    if (landmarkMap.has(norm)) return;
    const [x, z] = proj.latLonToXZ(lat, lon);
    if (!isPointInsideBounds(x, z)) return;

    landmarkMap.set(norm, {
      id,
      name,
      category,
      x: round1(x),
      z: round1(z),
      lat: Math.round(lat * 100000) / 100000,
      lon: Math.round(lon * 100000) / 100000,
      recommendedDistance,
    });
  }

  function addBuilding(
    id: string,
    tags: Record<string, string>,
    outerPts: OsmGeomPt[],
    innerRingsPts: OsmGeomPt[][]
  ) {
    if (outerPts.length < 4) return;
    const ring = stripClosingDuplicate(ptsToFlatXZ(outerPts));
    if (ring.length < 6) return;
    const areaSqm = polygonAreaAbs(ring);
    if (areaSqm < 4) return;

    const [cxW, czW] = ringCentroid(ring);
    if (!isPointInsideBounds(cxW, czW)) return;

    const holes = innerRingsPts
      .map((pts) => stripClosingDuplicate(ptsToFlatXZ(pts)))
      .filter((r) => r.length >= 6 && polygonAreaAbs(r) >= 2);

    const hInfo = estimateBuildingHeight(tags, areaSqm);
    if (hInfo.heightSource === 'osm-height') buildingsWithOsmHeight++;
    else if (hInfo.heightSource === 'osm-levels') buildingsWithOsmLevels++;
    else buildingsEstimatedHeight++;
    totalBuildings++;

    const [cx, cz] = worldToChunkKey(cxW, czW, CHUNK_SIZE);
    const b: BuildingData = {
      id,
      ring,
      holes: holes.length > 0 ? holes : undefined,
      height: hInfo.height,
      minHeight: hInfo.minHeight,
      heightSource: hInfo.heightSource,
      levels: hInfo.levels,
      buildingType: (tags['building'] || 'yes').toLowerCase(),
      name: getPreferredName(tags),
      address: formatAddress(tags),
      roofColor: tags['roof:colour'] || tags['roof:color'],
      wallColor: tags['building:colour'] || tags['building:color'],
      roofShape: tags['roof:shape'],
    };
    getChunk(cx, cz).buildings.push(b);

    if (b.name && (tags['historic'] || tags['amenity'] === 'place_of_worship' || tags['tourism'] || tags['amenity'] === 'theatre' || tags['amenity'] === 'townhall')) {
      const [lat, lon] = proj.xzToLatLon(cxW, czW);
      maybeAddLandmark(id, tags, lat, lon, Math.max(95, Math.min(260, hInfo.height * 7 + 70)));
    }
  }

  function addArea(
    id: string,
    tags: Record<string, string>,
    outerPts: OsmGeomPt[],
    innerRingsPts: OsmGeomPt[][]
  ) {
    const kind = classifyArea(tags);
    if (!kind) return;
    if (outerPts.length < 4) return;
    const ring = stripClosingDuplicate(ptsToFlatXZ(outerPts));
    if (ring.length < 6) return;
    const areaSqm = polygonAreaAbs(ring);
    if (areaSqm < 25) return;

    const [cxW, czW] = ringCentroid(ring);
    if (!isPointInsideBounds(cxW, czW)) return;

    const holes = innerRingsPts
      .map((pts) => stripClosingDuplicate(ptsToFlatXZ(pts)))
      .filter((r) => r.length >= 6 && polygonAreaAbs(r) >= 10);

    totalAreas++;
    const [cx, cz] = worldToChunkKey(cxW, czW, CHUNK_SIZE);
    const area: AreaData = {
      id,
      ring,
      holes: holes.length > 0 ? holes : undefined,
      kind,
      name: getPreferredName(tags),
    };
    getChunk(cx, cz).areas.push(area);

    if (area.name && (kind === 'park' || kind === 'plaza') && areaSqm > 4000) {
      const [lat, lon] = proj.xzToLatLon(cxW, czW);
      maybeAddLandmark(id, tags, lat, lon, Math.min(480, Math.max(180, Math.sqrt(areaSqm) * 1.4)));
    }
  }

  for (const el of osm.elements) {
    const tags = el.tags;
    if (!tags) continue;

    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      maybeAddLandmark(`n${el.id}`, tags, el.lat, el.lon, 150);
      continue;
    }

    if (el.type === 'way' && el.geometry && el.geometry.length >= 2) {
      const id = `w${el.id}`;
      if (tags['building'] && tags['building'] !== 'no') {
        addBuilding(id, tags, el.geometry, []);
        continue;
      }

      const isClosed =
        el.geometry.length >= 4 &&
        Math.abs(el.geometry[0].lat - el.geometry[el.geometry.length - 1].lat) < 1e-6 &&
        Math.abs(el.geometry[0].lon - el.geometry[el.geometry.length - 1].lon) < 1e-6;

      if (isClosed && classifyArea(tags)) {
        addArea(id, tags, el.geometry, []);
      }

      if (tags['waterway']) {
        const ww = tags['waterway'].toLowerCase();
        if (ww === 'river' || ww === 'canal' || ww === 'stream') {
          const pts = ptsToFlatXZ(el.geometry);
          const width =
            parseLengthMeters(tags['width']) ??
            (ww === 'river' ? 22 : ww === 'canal' ? 8 : 4);
          const touched = getRoadChunkTouches(pts);
          if (touched.length > 0) {
            totalWaterways++;
            const waterway: WaterwayData = {
              id,
              points: pts,
              kind: ww,
              width: round1(width),
              name: getPreferredName(tags),
            };
            // Put waterway in the first chunk whose bounds it crosses? Better: assign to each touched chunk once
            // so rivers remain seamless when panning! Deduplicated at runtime by ID.
            for (const [cx, cz] of touched) {
              if (Math.abs(cx) <= 5 && Math.abs(cz) <= 5) {
                getChunk(cx, cz).waterways.push(waterway);
              }
            }
          }
        }
        continue;
      }

      if (tags['highway'] && !(isClosed && tags['area'] === 'yes')) {
        const hw = tags['highway'].toLowerCase();
        const allowed = new Set([
          'motorway',
          'motorway_link',
          'trunk',
          'trunk_link',
          'primary',
          'primary_link',
          'secondary',
          'secondary_link',
          'tertiary',
          'tertiary_link',
          'unclassified',
          'residential',
          'living_street',
          'pedestrian',
          'service',
          'footway',
          'cycleway',
          'path',
          'track',
          'steps',
        ]);
        if (!allowed.has(hw)) continue;

        const pts = ptsToFlatXZ(el.geometry);
        if (pts.length < 4) continue;
        const touched = getRoadChunkTouches(pts);
        if (touched.length === 0) continue;

        totalRoads++;
        const road: RoadData = {
          id,
          points: pts,
          highway: hw,
          width: getRoadWidth(tags),
          name: getPreferredName(tags),
          lanes: tags['lanes'] ? parseInt(tags['lanes'], 10) || undefined : undefined,
          surface: tags['surface'],
          bridge: tags['bridge'] === 'yes' || tags['bridge'] === 'viaduct',
          tunnel: tags['tunnel'] === 'yes' || tags['tunnel'] === 'building_passage',
          oneway: tags['oneway'] === 'yes',
        };
        for (const [cx, cz] of touched) {
          if (Math.abs(cx) <= 5 && Math.abs(cz) <= 5) {
            getChunk(cx, cz).roads.push(road);
          }
        }
      }
      continue;
    }

    if (el.type === 'relation' && el.members) {
      const id = `r${el.id}`;
      const outerSegs: OsmGeomPt[][] = [];
      const innerSegs: OsmGeomPt[][] = [];
      for (const m of el.members) {
        if (m.type === 'way' && m.geometry && m.geometry.length >= 2) {
          if (m.role === 'inner') innerSegs.push(m.geometry);
          else outerSegs.push(m.geometry);
        }
      }
      if (outerSegs.length === 0) continue;
      const outerRings = stitchSegments(outerSegs);
      const innerRings = stitchSegments(innerSegs);

      if (tags['building'] && tags['building'] !== 'no') {
        for (let i = 0; i < outerRings.length; i++) {
          addBuilding(`${id}_${i}`, tags, outerRings[i], i === 0 ? innerRings : []);
        }
      } else if (classifyArea(tags)) {
        for (let i = 0; i < outerRings.length; i++) {
          addArea(`${id}_${i}`, tags, outerRings[i], i === 0 ? innerRings : []);
        }
      }
    }
  }

  // Sort & pick top real landmarks (prioritize famous/central categories)
  const priority: Record<string, number> = {
    'Mosque / Worship': 1,
    Square: 2,
    Park: 3,
    Historic: 4,
    Attraction: 5,
    Civic: 6,
    University: 7,
    Station: 8,
  };
  const landmarks = Array.from(landmarkMap.values())
    .sort((a, b) => {
      const pa = priority[a.category] ?? 9;
      const pb = priority[b.category] ?? 9;
      if (pa !== pb) return pa - pb;
      const da = a.x * a.x + a.z * a.z;
      const db = b.x * b.x + b.z * b.z;
      return da - db;
    })
    .slice(0, 18);

  // Add Central Ganja reference point at real origin
  landmarks.unshift({
    id: 'origin',
    name: 'Central Ganja',
    category: 'Center',
    x: 0,
    z: 0,
    lat: DEFAULT_ORIGIN_LAT,
    lon: DEFAULT_ORIGIN_LON,
    recommendedDistance: 360,
  });

  // Save chunks
  const chunkIndex: CityManifest['chunks'] = [];
  for (const [key, chunk] of chunks) {
    // Only persist chunks inside reasonable bounds
    if (Math.abs(chunk.cx) > 5 || Math.abs(chunk.cz) > 5) continue;
    await writeFile(join(CHUNKS_DIR, `c_${key}.json`), JSON.stringify(chunk));
    chunkIndex.push({
      cx: chunk.cx,
      cz: chunk.cz,
      key,
      buildings: chunk.buildings.length,
      roads: chunk.roads.length,
      areas: chunk.areas.length,
      waterways: chunk.waterways.length,
    });
  }

  chunkIndex.sort((a, b) => a.cx * a.cx + a.cz * a.cz - (b.cx * b.cx + b.cz * b.cz));

  await writeFile(join(OUT_DIR, 'elevation.json'), JSON.stringify(elevation));

  const manifest: CityManifest = {
    city: 'Ganja',
    country: 'Azerbaijan',
    originLat: DEFAULT_ORIGIN_LAT,
    originLon: DEFAULT_ORIGIN_LON,
    originElevation: elevation.baseElevation,
    chunkSize: CHUNK_SIZE,
    bounds: {
      minLat,
      maxLat,
      minLon,
      maxLon,
      minX: -HALF_SPAN_METERS,
      maxX: HALF_SPAN_METERS,
      minZ: -HALF_SPAN_METERS,
      maxZ: HALF_SPAN_METERS,
    },
    chunks: chunkIndex,
    stats: {
      totalBuildings,
      buildingsWithOsmHeight,
      buildingsWithOsmLevels,
      buildingsEstimatedHeight,
      totalRoads,
      totalAreas,
      totalWaterways,
      osmSource: 'Overpass API (OpenStreetMap contributors)',
      fetchedAt: new Date().toISOString(),
    },
    landmarks,
    elevation: {
      available: elevation.isReal,
      source: elevation.source,
      attribution: elevation.attribution,
      isReal: elevation.isReal,
      baseElevation: elevation.baseElevation,
      minElevation: elevation.minElevation,
      maxElevation: elevation.maxElevation,
    },
  };

  await writeFile(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));

  console.log('\n=== GANJA 1:1 Data Build Complete ===');
  console.log(`Chunks written:      ${chunkIndex.length}`);
  console.log(`Buildings (total):   ${totalBuildings}`);
  console.log(`  - real osm height: ${buildingsWithOsmHeight}`);
  console.log(`  - real osm levels: ${buildingsWithOsmLevels}`);
  console.log(`  - estimated:       ${buildingsEstimatedHeight}`);
  console.log(`Roads/paths:         ${totalRoads}`);
  console.log(`Parks/areas/water:   ${totalAreas}`);
  console.log(`Waterways:           ${totalWaterways}`);
  console.log(`Real landmarks:      ${landmarks.length}`);
  console.log(`Elevation source:    ${elevation.source}`);
}

main().catch((err) => {
  console.error('Data fetch failed:', err);
  process.exit(1);
});
