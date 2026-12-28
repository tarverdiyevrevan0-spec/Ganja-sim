export const DEFAULT_ORIGIN_LAT = 40.6828;
export const DEFAULT_ORIGIN_LON = 46.3606;
export const CHUNK_SIZE = 500; // meters (1:1 scale)

const WGS84_A = 6378137.0;
const WGS84_E2 = 0.00669437999014;

export interface GeoProjection {
  originLat: number;
  originLon: number;
  metersPerDegLat: number;
  metersPerDegLon: number;
  latLonToXZ(lat: number, lon: number): [number, number];
  xzToLatLon(x: number, z: number): [number, number];
}

/**
 * Local tangent-plane WGS84 projection centered on Ganja, Azerbaijan.
 * +X = East, -Z = North, +Z = South, +Y = Up. 1 unit = 1 meter.
 */
export function createProjection(
  originLat = DEFAULT_ORIGIN_LAT,
  originLon = DEFAULT_ORIGIN_LON
): GeoProjection {
  const phi = (originLat * Math.PI) / 180;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const denom = Math.sqrt(1 - WGS84_E2 * sinPhi * sinPhi);

  // Meridional radius of curvature (M) and prime vertical radius (N)
  const M = (WGS84_A * (1 - WGS84_E2)) / (denom * denom * denom);
  const N = WGS84_A / denom;

  const metersPerDegLat = (M * Math.PI) / 180;
  const metersPerDegLon = (N * cosPhi * Math.PI) / 180;

  return {
    originLat,
    originLon,
    metersPerDegLat,
    metersPerDegLon,
    latLonToXZ(lat: number, lon: number): [number, number] {
      const x = (lon - originLon) * metersPerDegLon;
      const z = -(lat - originLat) * metersPerDegLat;
      return [x, z];
    },
    xzToLatLon(x: number, z: number): [number, number] {
      const lat = originLat - z / metersPerDegLat;
      const lon = originLon + x / metersPerDegLon;
      return [lat, lon];
    },
  };
}

export function worldToChunkKey(x: number, z: number, chunkSize = CHUNK_SIZE): [number, number] {
  return [Math.floor(x / chunkSize), Math.floor(z / chunkSize)];
}

export function chunkKeyString(cx: number, cz: number): string {
  return `${cx}_${cz}`;
}
