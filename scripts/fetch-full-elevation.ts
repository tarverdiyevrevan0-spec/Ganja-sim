/**
 * Fetches REAL NASA SRTM 90m DEM elevation covering the ENTIRE verified
 * administrative boundary of Ganja City (r3764556, 21.76km x 17.02km) plus
 * surrounding foothills margin (~26.5km x 22km).
 *
 * Run with: bun run scripts/fetch-full-elevation.ts
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createProjection } from '../src/geo/projection.ts';
import type { BoundaryData, CityManifest, ElevationGridData } from '../src/geo/types.ts';

const OUT_DIR = join(process.cwd(), 'public', 'data');
const COLS = 35; // ~760m spacing across ~26.5km E-W
const ROWS = 29; // ~760m spacing across ~22km N-S (1,015 real SRTM samples!)
const MARGIN_M = 2500;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchBatch(
  locations: Array<[number, number]>,
  dataset: 'srtm90m'
): Promise<number[]> {
  const locStr = locations.map(([lat, lon]) => `${lat},${lon}`).join('|');
  const url = `https://api.opentopodata.org/v1/${dataset}?locations=${locStr}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'GANJA-1-1-Digital-Twin/0.2' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as {
    status: string;
    results?: Array<{ elevation: number | null }>;
  };
  if (json.status !== 'OK' || !Array.isArray(json.results) || json.results.length !== locations.length) {
    throw new Error(`Bad OpenTopoData status: ${json.status}`);
  }
  return json.results.map((r) => {
    if (typeof r.elevation !== 'number' || !Number.isFinite(r.elevation)) {
      throw new Error('SRTM returned a missing elevation; no synthetic fallback will be saved.');
    }
    return round1(r.elevation);
  });
}

async function main() {
  const boundary = JSON.parse(await readFile(join(OUT_DIR, 'boundary.json'), 'utf8')) as BoundaryData;
  const manifestPath = join(OUT_DIR, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as CityManifest;
  const proj = createProjection(manifest.originLat, manifest.originLon);

  const minX = boundary.bbox.minX - MARGIN_M;
  const maxX = boundary.bbox.maxX + MARGIN_M;
  const minZ = boundary.bbox.minZ - MARGIN_M;
  const maxZ = boundary.bbox.maxZ + MARGIN_M;

  const coords: Array<[number, number]> = [];
  for (let r = 0; r < ROWS; r++) {
    const z = minZ + (r / (ROWS - 1)) * (maxZ - minZ);
    for (let c = 0; c < COLS; c++) {
      const x = minX + (c / (COLS - 1)) * (maxX - minX);
      const [lat, lon] = proj.xzToLatLon(x, z);
      coords.push([Math.round(lat * 100000) / 100000, Math.round(lon * 100000) / 100000]);
    }
  }

  console.log(
    `Fetching ${coords.length} real SRTM elevation samples (${COLS}x${ROWS}) covering x=[${minX}..${maxX}], z=[${minZ}..${maxZ}]...`
  );

  // Sample exact origin point elevation at the end so baseElevation is exact
  const allCoords: Array<[number, number]> = [...coords, [manifest.originLat, manifest.originLon]];
  const allHeights: number[] = [];

  for (let i = 0; i < allCoords.length; i += 95) {
    const batch = allCoords.slice(i, i + 95);
    const batchNum = Math.floor(i / 95) + 1;
    const totalBatches = Math.ceil(allCoords.length / 95);
    let loaded = false;
    for (let attempt = 0; attempt < 3 && !loaded; attempt++) {
      try {
        console.log(`  batch ${batchNum}/${totalBatches} (${batch.length} pts)...`);
        const vals = await fetchBatch(batch, 'srtm90m');
        allHeights.push(...vals);
        loaded = true;
      } catch (err) {
        console.warn(`  retry ${attempt + 1}:`, err instanceof Error ? err.message : err);
        await sleep(2000 * (attempt + 1));
      }
    }
    if (!loaded) throw new Error(`Elevation batch ${batchNum} failed`);
    if (i + 95 < allCoords.length) await sleep(1250);
  }

  const originElev = allHeights.pop()!;
  const minElevation = Math.min(...allHeights);
  const maxElevation = Math.max(...allHeights);

  const elevationData: ElevationGridData = {
    source: 'NASA SRTM 90m DEM (via OpenTopoData, full Ganja boundary)',
    attribution: 'Elevation © NASA SRTM / OpenTopoData',
    isReal: true,
    minX,
    maxX,
    minZ,
    maxZ,
    cols: COLS,
    rows: ROWS,
    baseElevation: round1(originElev),
    minElevation: round1(minElevation),
    maxElevation: round1(maxElevation),
    heights: allHeights,
  };

  await writeFile(join(OUT_DIR, 'elevation.json'), JSON.stringify(elevationData));

  manifest.originElevation = elevationData.baseElevation;
  manifest.elevation = {
    available: true,
    source: elevationData.source,
    attribution: elevationData.attribution,
    isReal: true,
    baseElevation: elevationData.baseElevation,
    minElevation: elevationData.minElevation,
    maxElevation: elevationData.maxElevation,
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  console.log('\n=== Full-City SRTM Elevation Complete ===');
  console.log(`Coverage:  ${Math.round((maxX - minX) / 100) / 10} km × ${Math.round((maxZ - minZ) / 100) / 10} km`);
  console.log(`Grid:      ${COLS} × ${ROWS} (${allHeights.length} real DEM samples)`);
  console.log(`Origin:    ${elevationData.baseElevation}m ASL`);
  console.log(`Range:     ${elevationData.minElevation}m .. ${elevationData.maxElevation}m ASL (relief: ${round1(maxElevation - minElevation)}m)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
