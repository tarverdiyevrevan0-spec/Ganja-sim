/**
 * Fetches real free elevation data (DEM) for Ganja, Azerbaijan from
 * OpenTopoData SRTM 30m/90m or Open-Meteo Copernicus DEM and updates
 * public/data/elevation.json and public/data/manifest.json.
 *
 * Run with: bun run scripts/fetch-elevation.ts
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createProjection } from '../src/geo/projection.ts';
import type { CityManifest, ElevationGridData } from '../src/geo/types.ts';

const OUT_DIR = join(process.cwd(), 'public', 'data');
const ELEVATION_HALF_SPAN = 2800;
const GRID_SIZE = 21; // 21 x 21 = 441 real DEM samples (~280m spacing, 5 requests of 100)

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchBatchOpenTopo(
  locations: Array<[number, number]>,
  dataset: 'srtm90m' | 'mapzen'
): Promise<number[]> {
  const locStr = locations.map(([lat, lon]) => `${lat},${lon}`).join('|');
  const url = `https://api.opentopodata.org/v1/${dataset}?locations=${locStr}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'GANJA-1-1-City-Simulator/0.1 (Open-Source)' },
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`OpenTopoData ${dataset} HTTP ${res.status}`);
  const data = (await res.json()) as {
    status: string;
    results?: Array<{ elevation: number | null }>;
  };
  if (data.status !== 'OK' || !Array.isArray(data.results) || data.results.length !== locations.length) {
    throw new Error(`OpenTopoData bad response: ${data.status}`);
  }
  return data.results.map((r) => round1(typeof r.elevation === 'number' && Number.isFinite(r.elevation) ? r.elevation : 0));
}

async function main() {
  const manifestPath = join(OUT_DIR, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as CityManifest;
  const proj = createProjection(manifest.originLat, manifest.originLon);

  const minX = -ELEVATION_HALF_SPAN;
  const maxX = ELEVATION_HALF_SPAN;
  const minZ = -ELEVATION_HALF_SPAN;
  const maxZ = ELEVATION_HALF_SPAN;

  const coords: Array<[number, number]> = [];
  for (let r = 0; r < GRID_SIZE; r++) {
    const z = minZ + (r / (GRID_SIZE - 1)) * (maxZ - minZ);
    for (let c = 0; c < GRID_SIZE; c++) {
      const x = minX + (c / (GRID_SIZE - 1)) * (maxX - minX);
      const [lat, lon] = proj.xzToLatLon(x, z);
      coords.push([Math.round(lat * 100000) / 100000, Math.round(lon * 100000) / 100000]);
    }
  }

  let elevationData: ElevationGridData | null = null;

  for (const dataset of ['srtm90m', 'mapzen'] as const) {
    try {
      console.log(`Trying OpenTopoData ${dataset} (${coords.length} points)...`);
      const heights: number[] = [];
      for (let i = 0; i < coords.length; i += 95) {
        const batch = coords.slice(i, i + 95);
        const res = await fetchBatchOpenTopo(batch, dataset);
        heights.push(...res);
        if (i + 95 < coords.length) await sleep(1250); // respect free API 1 req/s rate limit
      }
      const centerIdx = Math.floor(GRID_SIZE / 2) * GRID_SIZE + Math.floor(GRID_SIZE / 2);
      const baseElevation = heights[centerIdx] ?? 408;
      elevationData = {
        source:
          dataset === 'srtm90m'
            ? 'SRTM 90m DEM (via OpenTopoData)'
            : 'Mapzen/SRTM Terrain DEM (via OpenTopoData)',
        attribution:
          dataset === 'srtm90m'
            ? 'Elevation © NASA SRTM / OpenTopoData'
            : 'Elevation © Mapzen Terrain / OpenTopoData',
        isReal: true,
        minX,
        maxX,
        minZ,
        maxZ,
        cols: GRID_SIZE,
        rows: GRID_SIZE,
        baseElevation: round1(baseElevation),
        minElevation: round1(Math.min(...heights)),
        maxElevation: round1(Math.max(...heights)),
        heights,
      };
      break;
    } catch (err) {
      console.warn(`OpenTopoData ${dataset} failed:`, err instanceof Error ? err.message : err);
    }
  }

  if (!elevationData) {
    throw new Error('Could not fetch real elevation data from free DEM endpoints.');
  }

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

  console.log('\n=== Real Elevation Loaded ===');
  console.log(`Source:   ${elevationData.source}`);
  console.log(`Origin:   ${elevationData.baseElevation}m ASL`);
  console.log(`Range:    ${elevationData.minElevation}m .. ${elevationData.maxElevation}m ASL`);
  console.log(`Relief:   ${round1(elevationData.maxElevation - elevationData.minElevation)}m`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
