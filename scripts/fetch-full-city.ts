/**
 * Scalable, resumable, boundary-verified OpenStreetMap downloader & chunker
 * for the COMPLETE administrative area of Ganja City, Azerbaijan (relation r3764556).
 *
 * Strategy:
 *   1. Reads verified public/data/boundary.json (run scripts/fetch-boundary.ts first).
 *   2. Tiles the city bounding box into ~4km x 4km Overpass sub-queries, keeping ONLY
 *      tiles that intersect the official administrative boundary polygon.
 *   3. Caches each raw tile JSON in .cache/osm-tiles/ so downloads are resumable.
 *   4. Deduplicates all OSM elements across tile overlaps.
 *   5. Clips/filters features against the verified administrative boundary polygon.
 *   6. Splits into compact 500m x 500m spatial chunks in public/data/chunks/.
 *   7. Computes exact boundary coverage & missing-area diagnostics in manifest.json.
 *
 * Run with: bun run scripts/fetch-full-city.ts
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalRing } from './building-rings.ts';
import {
  CHUNK_SIZE,
  DEFAULT_ORIGIN_LAT,
  DEFAULT_ORIGIN_LON,
  chunkKeyString,
  createProjection,
  worldToChunkKey,
} from '../src/geo/projection.ts';
import type {
  AerowayData,
  AreaData,
  BoundaryData,
  BuildingData,
  ChunkData,
  ChunkIndexEntry,
  CityManifest,
  LandmarkData,
  RailwayData,
  RoadData,
  WaterwayData,
} from '../src/geo/types.ts';

const TILE_SIZE_M = 4500; // ~4.5 km x 4.5 km Overpass query tiles (~16-20 intersecting tiles)
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const OUT_DIR = join(process.cwd(), 'public', 'data');
const CHUNKS_DIR = join(OUT_DIR, 'chunks');
const CACHE_DIR = join(process.cwd(), '.cache', 'osm-tiles');

const proj = createProjection(DEFAULT_ORIGIN_LAT, DEFAULT_ORIGIN_LON);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

interface OsmPt {
  lat: number;
  lon: number;
}

interface OsmElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  tags?: Record<string, string>;
  geometry?: OsmPt[];
  members?: Array<{
    type: string;
    ref: number;
    role: string;
    geometry?: OsmPt[];
  }>;
}

function pointInRingXZ(px: number, pz: number, ring: number[]): boolean {
  let inside = false;
  const n = Math.floor(ring.length / 2);
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i * 2];
    const zi = ring[i * 2 + 1];
    const xj = ring[j * 2];
    const zj = ring[j * 2 + 1];
    const intersect =
      zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInBoundary(x: number, z: number, boundary: BoundaryData): boolean {
  let inside = false;
  for (const r of boundary.outerRingsXZ) {
    if (pointInRingXZ(x, z, r)) {
      inside = true;
      break;
    }
  }
  if (!inside) return false;
  for (const h of boundary.innerRingsXZ) {
    if (pointInRingXZ(x, z, h)) return false;
  }
  return true;
}

function rectIntersectsBoundary(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  boundary: BoundaryData
): boolean {
  // Check corners, center, and midpoints (5x5 sample grid inside tile)
  for (let ix = 0; ix <= 4; ix++) {
    const x = minX + (ix / 4) * (maxX - minX);
    for (let iz = 0; iz <= 4; iz++) {
      const z = minZ + (iz / 4) * (maxZ - minZ);
      if (pointInBoundary(x, z, boundary)) return true;
    }
  }
  // Also check if any boundary vertex lies inside this rect
  for (const r of boundary.outerRingsXZ) {
    for (let i = 0; i < r.length; i += 2) {
      const x = r[i];
      const z = r[i + 1];
      if (x >= minX && x <= maxX && z >= minZ && z <= maxZ) return true;
    }
  }
  return false;
}

async function fetchTile(
  tileIdx: number,
  totalTiles: number,
  key: string,
  minLat: number,
  minLon: number,
  maxLat: number,
  maxLon: number
): Promise<OsmElement[]> {
  const cachePath = join(CACHE_DIR, `tile_${key}.json`);
  if (existsSync(cachePath)) {
    const cached = JSON.parse(await readFile(cachePath, 'utf8')) as { elements: OsmElement[] };
    console.log(`[${tileIdx}/${totalTiles}] Cache hit ${key} (${cached.elements.length} elems)`);
    return cached.elements;
  }

  const bbox = `${minLat.toFixed(6)},${minLon.toFixed(6)},${maxLat.toFixed(6)},${maxLon.toFixed(6)}`;
  const query = `
[out:json][timeout:95];
(
  way["building"](${bbox});
  relation["building"](${bbox});
  way["highway"](${bbox});
  way["railway"~"^(rail|light_rail|narrow_gauge|station|platform|yard|service)$"](${bbox});
  node["railway"~"^(station|halt)$"](${bbox});
  way["aeroway"~"^(runway|taxiway|apron|terminal|aerodrome)$"](${bbox});
  relation["aeroway"~"^(apron|terminal|aerodrome)$"](${bbox});
  way["leisure"~"^(park|garden|pitch|stadium|playground|nature_reserve|track)$"](${bbox});
  relation["leisure"~"^(park|garden|pitch|stadium|nature_reserve)$"](${bbox});
  way["landuse"~"^(forest|grass|meadow|recreation_ground|village_green|cemetery|reservoir|basin|plaza)$"](${bbox});
  relation["landuse"~"^(forest|grass|meadow|recreation_ground|village_green|cemetery|reservoir|basin)$"](${bbox});
  way["natural"~"^(water|wood|grassland|scrub|park)$"](${bbox});
  relation["natural"~"^(water|wood|grassland|scrub)$"](${bbox});
  way["waterway"~"^(river|canal|stream)$"](${bbox});
  way["place"="square"](${bbox});
  relation["place"="square"](${bbox});
  way["amenity"="parking"](${bbox});
  node["name"]["historic"](${bbox});
  node["name"]["tourism"~"^(attraction|museum|monument|viewpoint|memorial)$"](${bbox});
  node["name"]["amenity"~"^(place_of_worship|university|college|school|hospital|townhall|theatre|library|marketplace)$"](${bbox});
  node["name"]["shop"~"^(mall|department_store)$"](${bbox});
  node["name"]["aeroway"="aerodrome"](${bbox});
  node["name"]["place"~"^(suburb|neighbourhood|quarter)$"](${bbox});
);
out geom;
`.trim();

  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    const ep = OVERPASS_ENDPOINTS[(tileIdx + attempt) % OVERPASS_ENDPOINTS.length];
    try {
      console.log(`[${tileIdx}/${totalTiles}] Fetching tile ${key} (${bbox}) via ${new URL(ep).hostname}...`);
      const res = await fetch(ep, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'GANJA-1-1-Digital-Twin/0.2 (Open-Source Educational)',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(110_000),
      });
      if (res.status === 429 || res.status === 504 || res.status === 502) {
        throw new Error(`HTTP ${res.status} (will retry mirror)`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const json = (await res.json()) as { elements?: OsmElement[] };
      if (!Array.isArray(json.elements)) throw new Error('Malformed Overpass response');
      await writeFile(cachePath, JSON.stringify({ elements: json.elements }));
      console.log(`  -> saved ${key}: ${json.elements.length} elements`);
      await sleep(1400); // be polite to free Overpass servers
      return json.elements;
    } catch (err) {
      lastErr = err;
      console.warn(`  -> attempt ${attempt + 1} failed (${ep}):`, err instanceof Error ? err.message : err);
      await sleep(2500 * (attempt + 1));
    }
  }
  throw new Error(`Failed tile ${key} after 4 attempts: ${String(lastErr)}`);
}

function ptsToFlatXZ(pts: OsmPt[]): number[] {
  const flat: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    const [x, z] = proj.latLonToXZ(pts[i].lat, pts[i].lon);
    flat.push(round1(x), round1(z));
  }
  return flat;
}

function polylineLengthKm(flat: number[]): number {
  let len = 0;
  for (let i = 0; i + 3 < flat.length; i += 2) {
    len += Math.hypot(flat[i + 2] - flat[i], flat[i + 3] - flat[i + 1]);
  }
  return len / 1000;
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
  const n = Math.floor(flat.length / 2);
  if (n === 0) return [0, 0];
  let sx = 0;
  let sz = 0;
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

function stitchSegments(segments: OsmPt[][]): OsmPt[][] {
  const remaining = segments.filter((s) => s.length >= 2).map((s) => [...s]);
  const rings: OsmPt[][] = [];
  const samePt = (a: OsmPt, b: OsmPt) =>
    Math.abs(a.lat - b.lat) < 1e-6 && Math.abs(a.lon - b.lon) < 1e-6;

  while (remaining.length > 0) {
    let cur = remaining.shift()!;
    let changed = true;
    while (changed && !samePt(cur[0], cur[cur.length - 1])) {
      changed = false;
      for (let i = 0; i < remaining.length; i++) {
        const seg = remaining[i];
        const tail = cur[cur.length - 1];
        const head = cur[0];
        if (samePt(tail, seg[0])) {
          cur.push(...seg.slice(1));
          remaining.splice(i, 1);
          changed = true;
          break;
        }
        if (samePt(tail, seg[seg.length - 1])) {
          cur.push(...seg.slice(0, -1).reverse());
          remaining.splice(i, 1);
          changed = true;
          break;
        }
        if (samePt(head, seg[seg.length - 1])) {
          cur = [...seg.slice(0, -1), ...cur];
          remaining.splice(i, 1);
          changed = true;
          break;
        }
        if (samePt(head, seg[0])) {
          cur = [...seg.slice(1).reverse(), ...cur];
          remaining.splice(i, 1);
          changed = true;
          break;
        }
      }
    }
    if (cur.length >= 4 && samePt(cur[0], cur[cur.length - 1])) {
      rings.push(cur);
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
  if (match[2] === 'ft' || match[2] === 'feet' || match[2] === "'") return val * 0.3048;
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

  const bType = (tags['building'] || 'yes').toLowerCase();
  let est = 7.0;
  switch (bType) {
    case 'house':
    case 'detached':
    case 'bungalow':
    case 'semidetached_house':
    case 'terrace':
      est = areaSqm > 180 ? 7.2 : 4.6;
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
    case 'train_station':
      est = 11.8;
      break;
    case 'mosque':
    case 'church':
    case 'cathedral':
      est = 14.5;
      break;
    case 'industrial':
    case 'warehouse':
    case 'manufacture':
      est = 8.4;
      break;
    case 'stadium':
      est = 16.0;
      break;
    default:
      if (areaSqm < 45) est = 3.4;
      else if (areaSqm < 140) est = 5.2;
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

function getBuildingCategory(tags: Record<string, string>): string | undefined {
  const b = (tags['building'] || '').toLowerCase();
  const a = (tags['amenity'] || '').toLowerCase();
  const s = (tags['shop'] || '').toLowerCase();
  if (a === 'school' || b === 'school') return 'school';
  if (a === 'university' || a === 'college' || b === 'university' || b === 'college') return 'university';
  if (a === 'hospital' || b === 'hospital' || a === 'clinic') return 'hospital';
  if (a === 'place_of_worship' || b === 'mosque' || b === 'church' || b === 'cathedral') return 'worship';
  if (s === 'mall' || s === 'supermarket' || s === 'department_store' || b === 'retail') return 'shopping';
  if (tags['railway'] === 'station' || b === 'train_station') return 'station';
  if (tags['historic']) return 'historic';
  if (a === 'townhall' || a === 'theatre' || a === 'library' || b === 'public' || b === 'civic' || b === 'government') return 'civic';
  if (tags['aeroway'] === 'terminal') return 'airport';
  return undefined;
}

function getRoadWidth(tags: Record<string, string>): number {
  const explicit = parseLengthMeters(tags['width']);
  if (explicit && explicit >= 1 && explicit <= 55) return round1(explicit);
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
  const amenity = (tags['amenity'] || '').toLowerCase();
  const railway = (tags['railway'] || '').toLowerCase();

  if (natural === 'water' || landuse === 'reservoir' || landuse === 'basin' || tags['water']) return 'water';
  if (railway === 'platform') return 'platform';
  if (amenity === 'parking') return 'parking';
  if (leisure === 'park' || leisure === 'garden' || leisure === 'nature_reserve' || natural === 'park') return 'park';
  if (landuse === 'forest' || natural === 'wood') return 'forest';
  if (leisure === 'pitch' || leisure === 'stadium' || leisure === 'track') return 'pitch';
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
  if (landuse === 'cemetery') return 'cemetery';
  if (place === 'square' || landuse === 'plaza' || (tags['highway'] === 'pedestrian' && tags['area'] === 'yes')) return 'plaza';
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

function detectCustomModel(
  name: string | undefined,
  tags: Record<string, string>
): LandmarkData['modelType'] | undefined {
  const hay = `${name || ''} ${tags['name:az'] || ''} ${tags['name:en'] || ''} ${tags['name'] || ''}`.toLowerCase();
  if (hay.includes('şah abbas') || hay.includes('shah abbas') || hay.includes('juma mosque')) {
    return 'shah_abbas';
  }
  if (hay.includes('alexander nevski') || hay.includes('aleksandr nevski') || hay.includes('nevsky')) {
    return 'alexander_nevski';
  }
  if (hay.includes('hüseyniyyə') || hay.includes('huseyniyye')) {
    return 'huseyniyye';
  }
  if (hay.includes('nizami') && (hay.includes('mausoleum') || hay.includes('məqbərə') || hay.includes('tomb'))) {
    return 'nizami_mausoleum';
  }
  if (hay.includes('karvansaray') || hay.includes('caravanserai')) {
    return 'karvansaray';
  }
  if (
    tags['railway'] === 'station' &&
    (hay.includes('gəncə') || hay.includes('ganja'))
  ) {
    return 'railway_station';
  }
  return undefined;
}

function getPolylineChunkTouches(flat: number[]): Array<[number, number]> {
  const seen = new Set<string>();
  const out: Array<[number, number]> = [];
  const n = Math.floor(flat.length / 2);
  for (let i = 0; i < n; i++) {
    const [cx, cz] = worldToChunkKey(flat[i * 2], flat[i * 2 + 1], CHUNK_SIZE);
    const k = chunkKeyString(cx, cz);
    if (!seen.has(k)) {
      seen.add(k);
      out.push([cx, cz]);
    }
    if (i < n - 1) {
      const mx = (flat[i * 2] + flat[(i + 1) * 2]) * 0.5;
      const mz = (flat[i * 2 + 1] + flat[(i + 1) * 2 + 1]) * 0.5;
      const [mcx, mcz] = worldToChunkKey(mx, mz, CHUNK_SIZE);
      const mk = chunkKeyString(mcx, mcz);
      if (!seen.has(mk)) {
        seen.add(mk);
        out.push([mcx, mcz]);
      }
    }
  }
  return out;
}

async function main() {
  const boundaryPath = join(OUT_DIR, 'boundary.json');
  if (!existsSync(boundaryPath)) {
    throw new Error('Missing public/data/boundary.json. Run scripts/fetch-boundary.ts first.');
  }
  const boundary = JSON.parse(await readFile(boundaryPath, 'utf8')) as BoundaryData;

  await mkdir(CACHE_DIR, { recursive: true });
  await mkdir(CHUNKS_DIR, { recursive: true });

  // Build tile grid covering the verified Ganja boundary
  const pad = 250;
  const bMinX = boundary.bbox.minX - pad;
  const bMaxX = boundary.bbox.maxX + pad;
  const bMinZ = boundary.bbox.minZ - pad;
  const bMaxZ = boundary.bbox.maxZ + pad;

  const tiles: Array<{ key: string; minLat: number; minLon: number; maxLat: number; maxLon: number }> = [];
  for (let tx = Math.floor(bMinX / TILE_SIZE_M); tx <= Math.floor(bMaxX / TILE_SIZE_M); tx++) {
    for (let tz = Math.floor(bMinZ / TILE_SIZE_M); tz <= Math.floor(bMaxZ / TILE_SIZE_M); tz++) {
      const x0 = tx * TILE_SIZE_M;
      const x1 = x0 + TILE_SIZE_M;
      const z0 = tz * TILE_SIZE_M;
      const z1 = z0 + TILE_SIZE_M;
      if (!rectIntersectsBoundary(x0, x1, z0, z1, boundary)) continue;
      const [maxLat, minLon] = proj.xzToLatLon(x0, z0);
      const [minLat, maxLon] = proj.xzToLatLon(x1, z1);
      tiles.push({ key: `${tx}_${tz}`, minLat, minLon, maxLat, maxLon });
    }
  }

  console.log(
    `Verified boundary ${boundary.osmRelationId} (${boundary.areaKm2} km²): fetching ${tiles.length} intersecting tiles (~4.5km each)...`
  );

  // Download & deduplicate all OSM elements across tiles
  const dedup = new Map<string, OsmElement>();
  let succeededTiles = 0;
  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    const elems = await fetchTile(i + 1, tiles.length, t.key, t.minLat, t.minLon, t.maxLat, t.maxLon);
    succeededTiles++;
    for (const el of elems) {
      dedup.set(`${el.type[0]}${el.id}`, el);
    }
  }

  console.log(`\nDeduplicated total unique OSM elements: ${dedup.size}`);

  // Clean old chunks directory before writing complete city chunks
  await rm(CHUNKS_DIR, { recursive: true, force: true });
  await mkdir(CHUNKS_DIR, { recursive: true });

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
        railways: [],
        aeroways: [],
      };
      chunks.set(key, ch);
    }
    return ch;
  }

  // Stats
  let totalBuildings = 0;
  let buildingsWithOsmHeight = 0;
  let buildingsWithOsmLevels = 0;
  let buildingsEstimatedHeight = 0;
  let buildingsWithAddress = 0;
  let buildingsWithName = 0;
  const publicBuildings = {
    schools: 0,
    universities: 0,
    hospitals: 0,
    worship: 0,
    shopping: 0,
    civic: 0,
    historic: 0,
    stations: 0,
  };
  let totalRoads = 0;
  let totalRoadKm = 0;
  const roadsByClass: Record<string, number> = {};
  let totalAreas = 0;
  let totalParks = 0;
  let totalWaterways = 0;
  let totalWaterwayKm = 0;
  let totalRailways = 0;
  let totalRailwayKm = 0;
  let totalAeroways = 0;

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
    const modelType = detectCustomModel(name, tags);

    let category = '';
    if (modelType === 'nizami_mausoleum') category = 'Historic Monument';
    else if (tags['amenity'] === 'place_of_worship') category = 'Mosque / Worship';
    else if (tags['railway'] === 'station') category = 'Railway Station';
    else if (tags['aeroway'] === 'aerodrome' || tags['aeroway'] === 'terminal') category = 'Airport';
    else if (tags['shop'] === 'mall' || tags['shop'] === 'department_store') category = 'Shopping Center';
    else if (tags['historic']) category = 'Historic';
    else if (tags['leisure'] === 'park' || tags['leisure'] === 'garden') category = 'Park';
    else if (tags['place'] === 'square') category = 'Square';
    else if (tags['amenity'] === 'university') category = 'University';
    else if (tags['amenity'] === 'hospital') category = 'Hospital';
    else if (tags['tourism']) category = 'Attraction';
    else if (tags['amenity'] === 'theatre' || tags['amenity'] === 'townhall') category = 'Civic';
    if (!category) return;

    const [x, z] = proj.latLonToXZ(lat, lon);
    if (!pointInBoundary(x, z, boundary)) return;

    const norm = name.toLowerCase().trim();
    const existing = landmarkMap.get(norm);
    if (existing) {
      if (modelType && !existing.modelType) {
        existing.modelType = modelType;
        existing.hasCustomModel = true;
      }
      return;
    }

    landmarkMap.set(norm, {
      id,
      name,
      category,
      x: round1(x),
      z: round1(z),
      lat: Math.round(lat * 100000) / 100000,
      lon: Math.round(lon * 100000) / 100000,
      recommendedDistance,
      hasCustomModel: modelType !== undefined,
      modelType,
    });
  }

  function addBuilding(
    id: string,
    tags: Record<string, string>,
    outerPts: OsmPt[],
    innerRingsPts: OsmPt[][]
  ) {
    if (outerPts.length < 4) return;
    const ring = stripClosingDuplicate(ptsToFlatXZ(outerPts));
    if (ring.length < 6) return;
    const areaSqm = polygonAreaAbs(ring);
    if (areaSqm < 4) return;

    const [cxW, czW] = ringCentroid(ring);
    if (!pointInBoundary(cxW, czW, boundary)) return;

    const holes = innerRingsPts
      .map((pts) => stripClosingDuplicate(ptsToFlatXZ(pts)))
      .filter((r) => r.length >= 6 && polygonAreaAbs(r) >= 2);

    const hInfo = estimateBuildingHeight(tags, areaSqm);
    if (hInfo.heightSource === 'osm-height') buildingsWithOsmHeight++;
    else if (hInfo.heightSource === 'osm-levels') buildingsWithOsmLevels++;
    else buildingsEstimatedHeight++;

    const category = getBuildingCategory(tags);
    const name = getPreferredName(tags);
    const address = formatAddress(tags);
    if (name) buildingsWithName++;
    if (address) buildingsWithAddress++;

    if (category === 'school') publicBuildings.schools++;
    else if (category === 'university') publicBuildings.universities++;
    else if (category === 'hospital') publicBuildings.hospitals++;
    else if (category === 'worship') publicBuildings.worship++;
    else if (category === 'shopping') publicBuildings.shopping++;
    else if (category === 'civic') publicBuildings.civic++;
    else if (category === 'historic') publicBuildings.historic++;
    else if (category === 'station') publicBuildings.stations++;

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
      category,
      name,
      address,
      roofColor: tags['roof:colour'] || tags['roof:color'],
      wallColor: tags['building:colour'] || tags['building:color'],
      roofShape: tags['roof:shape'],
    };
    getChunk(cx, cz).buildings.push(b);

    if (name && (category === 'worship' || category === 'historic' || category === 'station' || category === 'shopping' || category === 'civic' || category === 'airport' || tags['tourism'])) {
      const [lat, lon] = proj.xzToLatLon(cxW, czW);
      maybeAddLandmark(id, tags, lat, lon, Math.max(110, Math.min(280, hInfo.height * 7 + 80)));
    }
  }

  function addArea(
    id: string,
    tags: Record<string, string>,
    outerPts: OsmPt[],
    innerRingsPts: OsmPt[][]
  ) {
    const kind = classifyArea(tags);
    if (!kind) return;
    if (outerPts.length < 4) return;
    const ring = stripClosingDuplicate(ptsToFlatXZ(outerPts));
    if (ring.length < 6) return;
    const areaSqm = polygonAreaAbs(ring);
    if (areaSqm < 25) return;

    const [cxW, czW] = ringCentroid(ring);
    if (!pointInBoundary(cxW, czW, boundary)) return;

    const holes = innerRingsPts
      .map((pts) => stripClosingDuplicate(ptsToFlatXZ(pts)))
      .filter((r) => r.length >= 6 && polygonAreaAbs(r) >= 10);

    totalAreas++;
    if (kind === 'park' || kind === 'forest') totalParks++;

    const [cx, cz] = worldToChunkKey(cxW, czW, CHUNK_SIZE);
    const area: AreaData = {
      id,
      ring,
      holes: holes.length > 0 ? holes : undefined,
      kind,
      name: getPreferredName(tags),
    };
    getChunk(cx, cz).areas.push(area);

    if (area.name && (kind === 'park' || kind === 'plaza') && areaSqm > 5000) {
      const [lat, lon] = proj.xzToLatLon(cxW, czW);
      maybeAddLandmark(id, tags, lat, lon, Math.min(480, Math.max(180, Math.sqrt(areaSqm) * 1.3)));
    }
  }

  // A tagged outer way and its building relation can describe the same footprint.
  // Suppress only an exact, valid, in-boundary match; retain relation courtyards
  // and use member tags as fallback metadata (relation tags take precedence).
  const duplicateOuterWays = new Set<string>();
  const relationBuildingTags = new Map<string, Record<string, string>>();
  for (const el of dedup.values()) {
    if (el.type !== 'relation' || !el.tags?.building || el.tags.building === 'no' || !el.members) continue;
    const outer = el.members.filter(m => m.type === 'way' && m.role !== 'inner' && m.geometry);
    const rings = stitchSegments(outer.map(m => m.geometry!));
    const fallback: Record<string, string> = {};
    for (const pts of rings) {
      const ring = stripClosingDuplicate(ptsToFlatXZ(pts));
      const [x, z] = ringCentroid(ring);
      if (ring.length < 6 || polygonAreaAbs(ring) < 4 || !pointInBoundary(x, z, boundary)) continue;
      const fingerprint = canonicalRing(ring);
      for (const member of outer) {
        const key = `w${member.ref}`;
        const way = dedup.get(key);
        if (!way?.tags?.building || way.tags.building === 'no' || !way.geometry || way.geometry.length < 4) continue;
        const candidate = stripClosingDuplicate(ptsToFlatXZ(way.geometry));
        if (canonicalRing(candidate) !== fingerprint) continue;
        duplicateOuterWays.add(key);
        Object.assign(fallback, way.tags);
      }
    }
    relationBuildingTags.set(`r${el.id}`, { ...fallback, ...el.tags });
  }
  console.log(`Skipped ${duplicateOuterWays.size} duplicate tagged outer building ways`);

  for (const el of dedup.values()) {
    const tags = relationBuildingTags.get(`r${el.id}`) && el.type === 'relation'
      ? relationBuildingTags.get(`r${el.id}`) : el.tags;
    if (!tags) continue;

    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      maybeAddLandmark(`n${el.id}`, tags, el.lat, el.lon, 170);
      continue;
    }

    if (el.type === 'way' && el.geometry && el.geometry.length >= 2) {
      const id = `w${el.id}`;
      const isClosed =
        el.geometry.length >= 4 &&
        Math.abs(el.geometry[0].lat - el.geometry[el.geometry.length - 1].lat) < 1e-6 &&
        Math.abs(el.geometry[0].lon - el.geometry[el.geometry.length - 1].lon) < 1e-6;

      if (tags['building'] && tags['building'] !== 'no') {
        if (!duplicateOuterWays.has(id)) addBuilding(id, tags, el.geometry, []);
        continue;
      }

      // Aeroways (Ganja International Airport!)
      if (tags['aeroway']) {
        const aw = tags['aeroway'].toLowerCase();
        if (aw === 'runway' || aw === 'taxiway' || aw === 'apron' || aw === 'terminal') {
          const flat = isClosed && aw !== 'runway' && aw !== 'taxiway'
            ? stripClosingDuplicate(ptsToFlatXZ(el.geometry))
            : ptsToFlatXZ(el.geometry);
          const [cxW, czW] = ringCentroid(flat);
          if (pointInBoundary(cxW, czW, boundary)) {
            totalAeroways++;
            const aero: AerowayData = {
              id,
              kind: aw,
              points: flat,
              isPolygon: isClosed && (aw === 'apron' || aw === 'terminal'),
              width: parseLengthMeters(tags['width']) ?? (aw === 'runway' ? 45 : 18),
              name: getPreferredName(tags),
            };
            if (aero.isPolygon) {
              const [cx, cz] = worldToChunkKey(cxW, czW, CHUNK_SIZE);
              getChunk(cx, cz).aeroways.push(aero);
            } else {
              for (const [cx, cz] of getPolylineChunkTouches(flat)) {
                getChunk(cx, cz).aeroways.push(aero);
              }
            }
          }
          if (aw !== 'terminal') continue;
        }
      }

      if (isClosed && classifyArea(tags)) {
        addArea(id, tags, el.geometry, []);
      }

      // Railways
      if (tags['railway']) {
        const rw = tags['railway'].toLowerCase();
        if (rw === 'rail' || rw === 'light_rail' || rw === 'narrow_gauge' || rw === 'yard' || rw === 'service') {
          const pts = ptsToFlatXZ(el.geometry);
          if (pts.length >= 4) {
            const touches = getPolylineChunkTouches(pts).filter(([cx, cz]) =>
              pointInBoundary((cx + 0.5) * CHUNK_SIZE, (cz + 0.5) * CHUNK_SIZE, boundary)
            );
            if (touches.length > 0) {
              totalRailways++;
              totalRailwayKm += polylineLengthKm(pts);
              const railway: RailwayData = {
                id,
                points: pts,
                kind: rw,
                width: rw === 'rail' ? 4.4 : 3.2,
                bridge: tags['bridge'] === 'yes',
                tunnel: tags['tunnel'] === 'yes',
                name: getPreferredName(tags),
              };
              for (const [cx, cz] of touches) {
                getChunk(cx, cz).railways.push(railway);
              }
            }
          }
        }
        continue;
      }

      // Waterways (full Ganjachay River course!)
      if (tags['waterway']) {
        const ww = tags['waterway'].toLowerCase();
        if (ww === 'river' || ww === 'canal' || ww === 'stream') {
          const pts = ptsToFlatXZ(el.geometry);
          if (pts.length >= 4) {
            const touches = getPolylineChunkTouches(pts).filter(([cx, cz]) =>
              pointInBoundary((cx + 0.5) * CHUNK_SIZE, (cz + 0.5) * CHUNK_SIZE, boundary)
            );
            if (touches.length > 0) {
              totalWaterways++;
              totalWaterwayKm += polylineLengthKm(pts);
              const waterway: WaterwayData = {
                id,
                points: pts,
                kind: ww,
                width:
                  parseLengthMeters(tags['width']) ??
                  (ww === 'river' ? 24 : ww === 'canal' ? 8 : 4),
                name: getPreferredName(tags),
              };
              for (const [cx, cz] of touches) {
                getChunk(cx, cz).waterways.push(waterway);
              }
            }
          }
        }
        continue;
      }

      // Complete Road Network
      if (tags['highway'] && !(isClosed && tags['area'] === 'yes')) {
        const hw = tags['highway'].toLowerCase();
        const allowed = new Set([
          'motorway', 'motorway_link', 'trunk', 'trunk_link',
          'primary', 'primary_link', 'secondary', 'secondary_link',
          'tertiary', 'tertiary_link', 'unclassified', 'residential',
          'living_street', 'pedestrian', 'service', 'footway',
          'cycleway', 'path', 'track', 'steps',
        ]);
        if (!allowed.has(hw)) continue;

        const pts = ptsToFlatXZ(el.geometry);
        if (pts.length < 4) continue;
        const touches = getPolylineChunkTouches(pts).filter(([cx, cz]) =>
          pointInBoundary((cx + 0.5) * CHUNK_SIZE, (cz + 0.5) * CHUNK_SIZE, boundary)
        );
        if (touches.length === 0) continue;

        totalRoads++;
        totalRoadKm += polylineLengthKm(pts);
        roadsByClass[hw] = (roadsByClass[hw] ?? 0) + 1;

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
        for (const [cx, cz] of touches) {
          getChunk(cx, cz).roads.push(road);
        }
      }
      continue;
    }

    if (el.type === 'relation' && el.members) {
      const id = `r${el.id}`;
      const outerSegs: OsmPt[][] = [];
      const innerSegs: OsmPt[][] = [];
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
          const outerFlat = stripClosingDuplicate(ptsToFlatXZ(outerRings[i]));
          const holes = innerRings.filter(h => {
            const [x, z] = proj.latLonToXZ(h[0].lat, h[0].lon);
            return pointInRingXZ(x, z, outerFlat);
          });
          addBuilding(`${id}_${i}`, tags, outerRings[i], holes);
        }
      } else if (classifyArea(tags)) {
        for (let i = 0; i < outerRings.length; i++) {
          addArea(`${id}_${i}`, tags, outerRings[i], i === 0 ? innerRings : []);
        }
      }
    }
  }

  // Sort & prioritize real landmarks (custom 3D models first!)
  const catPriority: Record<string, number> = {
    'Historic Monument': 0,
    'Mosque / Worship': 1,
    'Railway Station': 2,
    Airport: 3,
    Square: 4,
    Park: 5,
    'Shopping Center': 6,
    Historic: 7,
    Attraction: 8,
    University: 9,
    Hospital: 10,
    Civic: 11,
  };
  const landmarks = Array.from(landmarkMap.values())
    .sort((a, b) => {
      if ((a.hasCustomModel ? 0 : 1) !== (b.hasCustomModel ? 0 : 1)) {
        return a.hasCustomModel ? -1 : 1;
      }
      const pa = catPriority[a.category] ?? 12;
      const pb = catPriority[b.category] ?? 12;
      if (pa !== pb) return pa - pb;
      return a.x * a.x + a.z * a.z - (b.x * b.x + b.z * b.z);
    })
    .slice(0, 40);

  landmarks.unshift({
    id: 'origin',
    name: 'Central Ganja',
    category: 'Center',
    x: -45,
    z: 390,
    lat: 40.6793,
    lon: 46.3601,
    recommendedDistance: 540,
  });

  // Coverage analysis over every 500m x 500m grid cell intersecting the verified boundary
  let totalBoundaryGridCells = 0;
  let cellsWithBuildings = 0;
  let cellsWithRoadsOnly = 0;
  let cellsWithAnyOsmData = 0;
  let emptyBoundaryCells = 0;

  const minCx = Math.floor(boundary.bbox.minX / CHUNK_SIZE);
  const maxCx = Math.floor(boundary.bbox.maxX / CHUNK_SIZE);
  const minCz = Math.floor(boundary.bbox.minZ / CHUNK_SIZE);
  const maxCz = Math.floor(boundary.bbox.maxZ / CHUNK_SIZE);

  for (let cx = minCx; cx <= maxCx; cx++) {
    for (let cz = minCz; cz <= maxCz; cz++) {
      const cellMinX = cx * CHUNK_SIZE;
      const cellMaxX = cellMinX + CHUNK_SIZE;
      const cellMinZ = cz * CHUNK_SIZE;
      const cellMaxZ = cellMinZ + CHUNK_SIZE;
      // Does this 500m cell intersect the verified city boundary?
      const hits =
        pointInBoundary((cellMinX + cellMaxX) * 0.5, (cellMinZ + cellMaxZ) * 0.5, boundary) ||
        pointInBoundary(cellMinX, cellMinZ, boundary) ||
        pointInBoundary(cellMaxX, cellMinZ, boundary) ||
        pointInBoundary(cellMinX, cellMaxZ, boundary) ||
        pointInBoundary(cellMaxX, cellMaxZ, boundary);
      if (!hits) continue;

      totalBoundaryGridCells++;
      const ch = chunks.get(chunkKeyString(cx, cz));
      if (!ch) {
        emptyBoundaryCells++;
      } else {
        const hasAny =
          ch.buildings.length > 0 ||
          ch.roads.length > 0 ||
          ch.areas.length > 0 ||
          ch.waterways.length > 0 ||
          ch.railways.length > 0 ||
          ch.aeroways.length > 0;
        if (hasAny) cellsWithAnyOsmData++;
        else emptyBoundaryCells++;
        if (ch.buildings.length > 0) cellsWithBuildings++;
        else if (ch.roads.length > 0) cellsWithRoadsOnly++;
      }
    }
  }

  // Write compact non-empty chunks
  const chunkIndex: ChunkIndexEntry[] = [];
  for (const [key, ch] of chunks) {
    const count =
      ch.buildings.length +
      ch.roads.length +
      ch.areas.length +
      ch.waterways.length +
      ch.railways.length +
      ch.aeroways.length;
    if (count === 0) continue;
    await writeFile(join(CHUNKS_DIR, `c_${key}.json`), JSON.stringify(ch));
    chunkIndex.push({
      cx: ch.cx,
      cz: ch.cz,
      key,
      buildings: ch.buildings.length,
      roads: ch.roads.length,
      areas: ch.areas.length,
      waterways: ch.waterways.length,
      railways: ch.railways.length,
      aeroways: ch.aeroways.length,
    });
  }
  chunkIndex.sort((a, b) => a.cx * a.cx + a.cz * a.cz - (b.cx * b.cx + b.cz * b.cz));

  // Preserve existing elevation metadata if present until full-area elevation script runs
  let prevElev: CityManifest['elevation'] = {
    available: false,
    source: 'pending',
    attribution: 'Elevation pending',
    isReal: false,
    baseElevation: 417,
    minElevation: 417,
    maxElevation: 417,
  };
  const manifestPath = join(OUT_DIR, 'manifest.json');
  if (existsSync(manifestPath)) {
    const oldM = JSON.parse(await readFile(manifestPath, 'utf8')) as Partial<CityManifest>;
    if (oldM.elevation) prevElev = oldM.elevation;
  }

  const coveragePct = Math.round((succeededTiles / Math.max(1, tiles.length)) * 1000) / 10;
  const buildingCoveragePct = Math.round((cellsWithBuildings / Math.max(1, totalBoundaryGridCells)) * 1000) / 10;

  const manifest: CityManifest = {
    city: 'Ganja',
    country: 'Azerbaijan',
    boundaryRelationId: boundary.osmRelationId,
    boundaryAreaKm2: boundary.areaKm2,
    originLat: DEFAULT_ORIGIN_LAT,
    originLon: DEFAULT_ORIGIN_LON,
    originElevation: prevElev.baseElevation,
    chunkSize: CHUNK_SIZE,
    bounds: {
      minLat: boundary.bbox.minLat,
      maxLat: boundary.bbox.maxLat,
      minLon: boundary.bbox.minLon,
      maxLon: boundary.bbox.maxLon,
      minX: boundary.bbox.minX,
      maxX: boundary.bbox.maxX,
      minZ: boundary.bbox.minZ,
      maxZ: boundary.bbox.maxZ,
    },
    chunks: chunkIndex,
    stats: {
      totalBuildings,
      buildingsWithOsmHeight,
      buildingsWithOsmLevels,
      buildingsEstimatedHeight,
      buildingsWithAddress,
      buildingsWithName,
      publicBuildings,
      totalRoads,
      totalRoadKm: Math.round(totalRoadKm * 10) / 10,
      roadsByClass,
      totalAreas,
      totalParks,
      totalWaterways,
      totalWaterwayKm: Math.round(totalWaterwayKm * 10) / 10,
      totalRailways,
      totalRailwayKm: Math.round(totalRailwayKm * 10) / 10,
      totalAeroways,
      totalLandmarks: landmarks.length,
      osmSource: `Overpass API (OpenStreetMap contributors, boundary ${boundary.osmRelationId})`,
      fetchedAt: new Date().toISOString(),
    },
    coverage: {
      totalBoundaryGridCells,
      processedGridCells: totalBoundaryGridCells,
      boundaryCoveragePct: coveragePct,
      cellsWithBuildings,
      cellsWithRoadsOnly,
      cellsWithAnyOsmData,
      emptyBoundaryCells,
      buildingCoveragePct,
      tileCountTotal: tiles.length,
      tileCountSucceeded: succeededTiles,
      missingNote: `${emptyBoundaryCells} of ${totalBoundaryGridCells} boundary 500m cells have zero mapped OSM features (mostly outer agricultural/open/unmapped land). ${cellsWithRoadsOnly} cells have roads but no building footprints mapped in OSM.`,
    },
    landmarks,
    elevation: prevElev,
  };

  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  console.log('\n=======================================================');
  console.log('  GANJA 1:1 — COMPLETE CITY OSM BUILD SUMMARY');
  console.log('=======================================================');
  console.log(`Boundary:            ${boundary.osmRelationId} (${boundary.name}) — ${boundary.areaKm2} km²`);
  console.log(`Bounds:              ${boundary.bbox.widthKm} km E-W × ${boundary.bbox.heightKm} km N-S`);
  console.log(`Tiles fetched:       ${succeededTiles}/${tiles.length} (${coveragePct}% boundary queried)`);
  console.log(`Non-empty chunks:    ${chunkIndex.length} (500m × 500m each)`);
  console.log(`Boundary 500m cells: ${totalBoundaryGridCells} (${cellsWithBuildings} w/ buildings, ${cellsWithRoadsOnly} roads only, ${emptyBoundaryCells} unmapped)`);
  console.log(`Buildings (total):   ${totalBuildings}`);
  console.log(`  - OSM height:      ${buildingsWithOsmHeight}`);
  console.log(`  - OSM levels:      ${buildingsWithOsmLevels}`);
  console.log(`  - Estimated:       ${buildingsEstimatedHeight}`);
  console.log(`  - With address:    ${buildingsWithAddress}`);
  console.log(`  - With name:       ${buildingsWithName}`);
  console.log(`Public buildings:    schools=${publicBuildings.schools}, universities=${publicBuildings.universities}, hospitals=${publicBuildings.hospitals}, worship=${publicBuildings.worship}, shopping=${publicBuildings.shopping}, civic=${publicBuildings.civic}, historic=${publicBuildings.historic}, stations=${publicBuildings.stations}`);
  console.log(`Roads/paths:         ${totalRoads} ways (${Math.round(totalRoadKm * 10) / 10} km total)`);
  console.log(`Parks/green/areas:   ${totalAreas} polygons (${totalParks} parks/forests)`);
  console.log(`Waterways:           ${totalWaterways} ways (${Math.round(totalWaterwayKm * 10) / 10} km)`);
  console.log(`Railways:            ${totalRailways} ways (${Math.round(totalRailwayKm * 10) / 10} km)`);
  console.log(`Aeroways:            ${totalAeroways} elements`);
  console.log(`Landmarks:           ${landmarks.length} (${landmarks.filter((l) => l.hasCustomModel).length} with custom 3D models)`);
}

main().catch((err) => {
  console.error('Full city build failed:', err);
  process.exit(1);
});
