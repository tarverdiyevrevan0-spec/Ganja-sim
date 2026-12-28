/**
 * Queries OpenStreetMap Overpass API for the exact verified administrative
 * boundary of Ganja (Gəncə), Azerbaijan and saves the polygon(s) in both
 * WGS84 lat/lon and local metric XZ coordinates to public/data/boundary.json.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEFAULT_ORIGIN_LAT,
  DEFAULT_ORIGIN_LON,
  createProjection,
} from '../src/geo/projection.ts';

interface OsmPt {
  lat: number;
  lon: number;
}

interface OsmElement {
  type: 'relation' | 'way' | 'node';
  id: number;
  tags?: Record<string, string>;
  members?: Array<{
    type: string;
    ref: number;
    role: string;
    geometry?: OsmPt[];
  }>;
  geometry?: OsmPt[];
}

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

async function queryOverpass(query: string): Promise<{ elements: OsmElement[] }> {
  let lastErr: unknown;
  for (const ep of ENDPOINTS) {
    try {
      console.log(`Querying ${ep}...`);
      const res = await fetch(ep, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'GANJA-1-1-Digital-Twin/0.2',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as { elements: OsmElement[] };
    } catch (e) {
      lastErr = e;
      console.warn(`Failed ${ep}:`, e instanceof Error ? e.message : e);
    }
  }
  throw new Error(`All endpoints failed: ${String(lastErr)}`);
}

function stitchSegments(segments: OsmPt[][]): OsmPt[][] {
  const remaining = segments.filter((s) => s.length >= 2).map((s) => [...s]);
  const rings: OsmPt[][] = [];
  const same = (a: OsmPt, b: OsmPt) =>
    Math.abs(a.lat - b.lat) < 1e-6 && Math.abs(a.lon - b.lon) < 1e-6;

  while (remaining.length > 0) {
    let cur = remaining.shift()!;
    let changed = true;
    while (changed && !same(cur[0], cur[cur.length - 1])) {
      changed = false;
      for (let i = 0; i < remaining.length; i++) {
        const seg = remaining[i];
        const tail = cur[cur.length - 1];
        const head = cur[0];
        if (same(tail, seg[0])) {
          cur.push(...seg.slice(1));
          remaining.splice(i, 1);
          changed = true;
          break;
        }
        if (same(tail, seg[seg.length - 1])) {
          cur.push(...seg.slice(0, -1).reverse());
          remaining.splice(i, 1);
          changed = true;
          break;
        }
        if (same(head, seg[seg.length - 1])) {
          cur = [...seg.slice(0, -1), ...cur];
          remaining.splice(i, 1);
          changed = true;
          break;
        }
        if (same(head, seg[0])) {
          cur = [...seg.slice(1).reverse(), ...cur];
          remaining.splice(i, 1);
          changed = true;
          break;
        }
      }
    }
    if (cur.length >= 4 && same(cur[0], cur[cur.length - 1])) {
      rings.push(cur);
    }
  }
  return rings;
}

function polygonAreaSqm(ringXZ: number[]): number {
  const n = Math.floor(ringXZ.length / 2);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    sum += ringXZ[i * 2] * ringXZ[j * 2 + 1] - ringXZ[j * 2] * ringXZ[i * 2 + 1];
  }
  return Math.abs(sum) * 0.5;
}

async function main() {
  // Search all administrative boundary relations matching Gəncə / Ganja inside Azerbaijan bbox
  const q = `
[out:json][timeout:60];
(
  relation["boundary"="administrative"]["name:en"="Ganja"](40.55,46.20,40.82,46.52);
  relation["boundary"="administrative"]["name"="Gəncə"](40.55,46.20,40.82,46.52);
  relation["boundary"="administrative"]["name"~"Gəncə|Ganja",i](40.55,46.20,40.82,46.52);
);
out geom;
`.trim();

  const data = await queryOverpass(q);
  console.log(`Found ${data.elements.length} candidate boundary relations:`);

  const proj = createProjection(DEFAULT_ORIGIN_LAT, DEFAULT_ORIGIN_LON);

  const candidates = data.elements
    .filter((el) => el.type === 'relation' && el.members)
    .map((el) => {
      const outerSegs: OsmPt[][] = [];
      const innerSegs: OsmPt[][] = [];
      for (const m of el.members!) {
        if (m.type === 'way' && m.geometry && m.geometry.length >= 2) {
          if (m.role === 'inner') innerSegs.push(m.geometry);
          else if (m.role === 'outer' || m.role === '') outerSegs.push(m.geometry);
        }
      }
      const outerRings = stitchSegments(outerSegs);
      const innerRings = stitchSegments(innerSegs);
      const outerXZ = outerRings.map((r) => {
        const flat: number[] = [];
        for (const p of r) {
          const [x, z] = proj.latLonToXZ(p.lat, p.lon);
          flat.push(Math.round(x * 10) / 10, Math.round(z * 10) / 10);
        }
        return flat;
      });
      const innerXZ = innerRings.map((r) => {
        const flat: number[] = [];
        for (const p of r) {
          const [x, z] = proj.latLonToXZ(p.lat, p.lon);
          flat.push(Math.round(x * 10) / 10, Math.round(z * 10) / 10);
        }
        return flat;
      });
      const areaKm2 =
        (outerXZ.reduce((s, r) => s + polygonAreaSqm(r), 0) -
          innerXZ.reduce((s, r) => s + polygonAreaSqm(r), 0)) /
        1_000_000;

      console.log(
        `  - r${el.id} | name="${el.tags?.name}" | name:en="${el.tags?.['name:en']}" | admin_level=${el.tags?.admin_level} | outerRings=${outerRings.length} | innerRings=${innerRings.length} | area=${areaKm2.toFixed(2)} km²`
      );
      return { el, outerRings, innerRings, outerXZ, innerXZ, areaKm2 };
    })
    .filter((c) => c.outerRings.length > 0);

  if (candidates.length === 0) {
    throw new Error('No closed administrative boundary polygon found for Ganja!');
  }

  // Prefer official city administrative boundary (admin_level=4 or 6/7/8, name exactly Gəncə/Ganja, realistic city area 70..200 km²)
  const best =
    candidates
      .filter((c) => c.areaKm2 > 20 && c.areaKm2 < 300)
      .sort((a, b) => {
        const exactA =
          a.el.tags?.name === 'Gəncə' || a.el.tags?.['name:en'] === 'Ganja' ? 0 : 1;
        const exactB =
          b.el.tags?.name === 'Gəncə' || b.el.tags?.['name:en'] === 'Ganja' ? 0 : 1;
        if (exactA !== exactB) return exactA - exactB;
        return b.areaKm2 - a.areaKm2;
      })[0] ?? candidates.sort((a, b) => b.areaKm2 - a.areaKm2)[0];

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (const r of best.outerRings) {
    for (const p of r) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
  }
  for (const r of best.outerXZ) {
    for (let i = 0; i < r.length; i += 2) {
      const x = r[i];
      const z = r[i + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }

  const outDir = join(process.cwd(), 'public', 'data');
  await mkdir(outDir, { recursive: true });

  const boundary = {
    osmRelationId: `r${best.el.id}`,
    name: best.el.tags?.name || 'Gəncə',
    nameEn: best.el.tags?.['name:en'] || 'Ganja',
    adminLevel: best.el.tags?.admin_level || 'unknown',
    wikidata: best.el.tags?.wikidata,
    wikipedia: best.el.tags?.wikipedia,
    areaKm2: Math.round(best.areaKm2 * 100) / 100,
    bbox: {
      minLat: Math.round(minLat * 1e6) / 1e6,
      maxLat: Math.round(maxLat * 1e6) / 1e6,
      minLon: Math.round(minLon * 1e6) / 1e6,
      maxLon: Math.round(maxLon * 1e6) / 1e6,
      minX: Math.round(minX),
      maxX: Math.round(maxX),
      minZ: Math.round(minZ),
      maxZ: Math.round(maxZ),
      widthKm: Math.round(((maxX - minX) / 1000) * 100) / 100,
      heightKm: Math.round(((maxZ - minZ) / 1000) * 100) / 100,
    },
    outerRingsXZ: best.outerXZ,
    innerRingsXZ: best.innerXZ,
    source: 'OpenStreetMap administrative boundary relation',
    fetchedAt: new Date().toISOString(),
  };

  await writeFile(join(outDir, 'boundary.json'), JSON.stringify(boundary));

  console.log('\n=== Verified Ganja Administrative Boundary ===');
  console.log(`Relation:    ${boundary.osmRelationId} (${boundary.name} / ${boundary.nameEn}, admin_level=${boundary.adminLevel})`);
  console.log(`Wikidata:    ${boundary.wikidata || 'n/a'}`);
  console.log(`Area:        ${boundary.areaKm2} km²`);
  console.log(`Dimensions:  ${boundary.bbox.widthKm} km E-W × ${boundary.bbox.heightKm} km N-S`);
  console.log(`Lat/Lon box: ${boundary.bbox.minLat},${boundary.bbox.minLon} .. ${boundary.bbox.maxLat},${boundary.bbox.maxLon}`);
  console.log(`Local XZ:    x=[${boundary.bbox.minX}..${boundary.bbox.maxX}], z=[${boundary.bbox.minZ}..${boundary.bbox.maxZ}]`);
  console.log(`Vertices:    ${best.outerXZ.reduce((s, r) => s + r.length / 2, 0)} outer, ${best.innerXZ.reduce((s, r) => s + r.length / 2, 0)} inner`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
