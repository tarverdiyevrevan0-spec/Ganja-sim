/** Offline, read-only audit of the actual shipped chunk files, no network required. */
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createProjection, worldToChunkKey } from '../src/geo/projection.ts';
import type { CityManifest, ChunkData, ElevationGridData } from '../src/geo/types.ts';
import { canonicalRing, osmSourceId, ringArea } from './building-rings.ts';

const root = resolve(process.argv[2] ?? 'public/data');
const out = resolve(process.argv[3] ?? 'audit');
const read = <T,>(p: string): T => JSON.parse(readFileSync(p, 'utf8')) as T;
const manifest = read<CityManifest>(join(root, 'manifest.json'));
const terrain = read<ElevationGridData>(join(root, 'elevation.json'));
const actualFiles = readdirSync(join(root, 'chunks')).filter(n => /^c_-?\d+_-?\d+\.json$/.test(n)).sort();
const files = new Set(actualFiles);
const expected = new Set(manifest.chunks.map(c => `c_${c.key}.json`));
const problems: string[] = [];
for (const name of expected) if (!files.has(name)) problems.push(`Missing chunk: ${name}`);
for (const name of files) if (!expected.has(name)) problems.push(`Unlisted chunk: ${name}`);
const byId = new Map<string, string[]>();
const byRing = new Map<string, string[]>();
const sourceParts = new Map<string, string[]>();
const rows: Array<{ id: string; chunk: string; area: number; gameId: string }> = [];
const projection = createProjection(manifest.originLat, manifest.originLon);
const layerIds = new Map<string, Set<string>>();
const sums = { buildings: 0, roads: 0, areas: 0, waterways: 0, railways: 0, aeroways: 0 };
const record = (map: Map<string, string[]>, key: string, value: string) => map.set(key, [...(map.get(key) ?? []), value]);
const validRing = (r: number[]) => r.length >= 6 && r.length % 2 === 0 && r.every(Number.isFinite);
for (const file of actualFiles) {
  const c = read<ChunkData>(join(root, 'chunks', file));
  const key = `${c.cx}_${c.cz}`;
  if (file !== `c_${key}.json` || c.chunkSize !== manifest.chunkSize) problems.push(`Chunk header mismatch: ${file}`);
  const entry = manifest.chunks.find(e => e.key === key);
  for (const layer of Object.keys(sums) as Array<keyof typeof sums>) {
    sums[layer] += c[layer].length;
    const ids = layerIds.get(layer) ?? new Set<string>();
    for (const feature of c[layer]) ids.add(feature.id);
    layerIds.set(layer, ids);
    if (entry && entry[layer] !== c[layer].length) problems.push(`Manifest count mismatch: ${key} ${layer}`);
  }
  for (const b of c.buildings) {
    if (!validRing(b.ring) || (b.holes ?? []).some(h => !validRing(h))) {
      problems.push(`Invalid ring: ${b.id}`); continue;
    }
    const n = b.ring.length / 2;
    const x = b.ring.filter((_, i) => i % 2 === 0).reduce((a, v) => a + v, 0) / n;
    const z = b.ring.filter((_, i) => i % 2 === 1).reduce((a, v) => a + v, 0) / n;
    const [cx, cz] = worldToChunkKey(x, z, manifest.chunkSize);
    if (cx !== c.cx || cz !== c.cz) problems.push(`Chunk assignment mismatch: ${b.id}`);
    const area = ringArea(b.ring) - (b.holes ?? []).reduce((a, r) => a + ringArea(r), 0);
    if (!(area > 0)) problems.push(`Nonpositive footprint area: ${b.id}`);
    record(byId, b.id, key);
    record(byRing, canonicalRing(b.ring), b.id);
    const id = osmSourceId(b.id);
    record(sourceParts, id, b.id);
    rows.push({ id, chunk: key, area: Math.round(area * 100) / 100, gameId: b.id });
  }
}
if (sums.buildings !== manifest.stats.totalBuildings) problems.push('Total building count mismatch');
const duplicateIds = [...byId.entries()].filter(([, v]) => v.length > 1);
const identicalOuterRings = [...byRing.values()].filter(v => v.length > 1);
const multiPartSourceIds = [...sourceParts.entries()].filter(([, v]) => v.length > 1);
const landmarks = manifest.landmarks.map(l => {
  const [x, z] = projection.latLonToXZ(l.lat, l.lon);
  return { id: l.id, name: l.name, x, z, storedX: l.x, storedZ: l.z, errorM: Math.hypot(x - l.x, z - l.z) };
});
const anchors = landmarks.filter(l => l.id !== 'origin');
const maxLandmarkErrorM = Math.max(...anchors.map(l => l.errorM));
const uniqueLayerIds = Object.fromEntries([...layerIds].map(([layer, ids]) => [layer, ids.size]));
const report = {
  schema: 'ganja.local-audit/1', sourceSnapshot: manifest.stats.fetchedAt,
  projection: {
    type: 'linear WGS84 local plane (not transverse Mercator)',
    originLat: projection.originLat, originLon: projection.originLon,
    eastMPerDegree: projection.metersPerDegLon, northMPerDegree: projection.metersPerDegLat,
    axes: '+X east, +Y up, +Z south', chunkSizeM: manifest.chunkSize, chunkConvention: 'floor(X/500), floor(Z/500)',
    originElevationM: manifest.originElevation, maxLandmarkErrorM, landmarks,
    note: 'Internal consistency only: landmark reference coordinates are from the same manifest, not an independent survey. Arena graph/terrain use north-positive TM coordinates; convert before integration.'
  },
  chunks: { expected: expected.size, actual: files.size },
  counts: sums, uniqueLayerIds, uniqueGameIds: byId.size, uniqueOsmSourceIds: sourceParts.size,
  duplicateIds, identicalOuterRings, multiPartSourceIds, problems,
  terrain: { source: terrain.source, cols: terrain.cols, rows: terrain.rows,
    spacingXM: (terrain.maxX - terrain.minX) / (terrain.cols - 1),
    spacingZM: (terrain.maxZ - terrain.minZ) / (terrain.rows - 1) },
  limitations: ['Counts are chunk records; roads, waterways, railways and aeroways may span multiple chunks. Unique layer IDs are reported separately.', 'No live OSM source snapshot in upload; external G1/G2/G3/G5/G6 reconciliation cannot be certified.',
    'Export uses actual south-positive game chunk keys; multi-part relations require aggregation before comparing with whole OSM relations.'],
};
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'game-export.ndjson'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
writeFileSync(join(out, 'game-audit.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ counts: sums, uniqueLayerIds, chunks: report.chunks, uniqueGameIds: byId.size,
  uniqueOsmSourceIds: sourceParts.size, duplicateIds, identicalOuterRings, multiPartSourceIds,
  maxLandmarkErrorM, terrain: report.terrain, problems }, null, 2));
if (problems.length || duplicateIds.length || identicalOuterRings.length || maxLandmarkErrorM > 1) process.exitCode = 1;
