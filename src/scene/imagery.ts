import * as THREE from 'three';
import type { GeoProjection } from '../geo/projection';

/** Metadata written by scripts/fetch-satellite.py. Coordinates are WGS84; the image is Web Mercator. */
export interface SatelliteMeta {
  schema: string;
  file: string;
  zoom: number;
  west: number;
  east: number;
  north: number;
  south: number;
  /** Normalised Web Mercator [x0, y0, x1, y1], y growing south. */
  mercator: [number, number, number, number];
  width: number;
  height: number;
  acquired: string;
  source: string;
  credit: string;
  licence: string;
  licenceUrl: string;
  note: string;
}

export interface SatelliteGround {
  texture: THREE.Texture;
  meta: SatelliteMeta;
  dispose(): void;
}

/**
 * Loads the prepared satellite mosaic if present. Missing files are not an error:
 * the terrain then keeps its procedural ground texture.
 */
export async function loadSatelliteGround(base = './data/imagery/'): Promise<SatelliteGround | null> {
  try {
    const res = await fetch(`${base}satellite.json`);
    if (!res.ok) return null;
    const meta = (await res.json()) as SatelliteMeta;
    if (meta.schema !== 'ganja.satellite/1' || !meta.file) return null;
    // Load through fetch so the offline single-file build (which replaces window.fetch) can serve it,
    // and so the image never becomes a file:// texture, which WebGL refuses to upload.
    const imageRes = await fetch(`${base}${meta.file}`);
    if (!imageRes.ok) return null;
    const bitmap = await createImageBitmap(await imageRes.blob());
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
    bitmap.close();
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.anisotropy = 8;
    return { texture, meta, dispose: () => texture.dispose() };
  } catch (err) {
    console.warn('Satellite ground unavailable, using procedural ground texture.', err);
    return null;
  }
}

const mercY = (lat: number) => {
  const r = (lat * Math.PI) / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
};

/**
 * Fills the UV attribute from world XZ so the mercator mosaic sits under the metres of the terrain.
 * Works for any geometry whose vertices carry signed world offsets in `origin` (default 0,0).
 */
export function applySatelliteUV(
  geometry: THREE.BufferGeometry,
  satellite: SatelliteGround,
  projection: GeoProjection,
  originX = 0,
  originZ = 0
): void {
  const { meta } = satellite;
  const pos = geometry.attributes.position as THREE.BufferAttribute;
  const uv = new Float32Array(pos.count * 2);
  const [mx0, my0, mx1, my1] = meta.mercator;
  const spanX = mx1 - mx0;
  const spanY = my1 - my0;
  for (let i = 0; i < pos.count; i++) {
    const [lat, lon] = projection.xzToLatLon(pos.getX(i) + originX, pos.getZ(i) + originZ);
    const u = (lon + 180) / 360;
    const v = 1 - (mercY(lat) - my0) / spanY;
    uv[i * 2] = (u - mx0) / spanX;
    uv[i * 2 + 1] = v;
  }
  geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}

/** True when at least part of the polygon of world XZ bounds is covered by the mosaic. */
export function satelliteCovers(meta: SatelliteMeta, projection: GeoProjection, minX: number, maxX: number, minZ: number, maxZ: number): boolean {
  const [latA, lonA] = projection.xzToLatLon(minX, minZ);
  const [latB, lonB] = projection.xzToLatLon(maxX, maxZ);
  return Math.max(lonA, lonB) > meta.west && Math.min(lonA, lonB) < meta.east && Math.max(latA, latB) > meta.south && Math.min(latA, latB) < meta.north;
}
