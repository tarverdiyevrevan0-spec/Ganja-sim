import type { ElevationGridData } from './types';

export function isValidElevationGrid(data: ElevationGridData | null): data is ElevationGridData {
  return !!data && data.isReal && Number.isInteger(data.cols) && Number.isInteger(data.rows)
    && data.cols >= 2 && data.rows >= 2
    && [data.minX, data.maxX, data.minZ, data.maxZ, data.baseElevation, data.minElevation, data.maxElevation].every(Number.isFinite)
    && data.minX < data.maxX && data.minZ < data.maxZ
    && Array.isArray(data.heights) && data.heights.length === data.cols * data.rows
    && data.heights.every(Number.isFinite) && typeof data.source === 'string' && typeof data.attribution === 'string';
}

export class ElevationSampler {
  private readonly data: ElevationGridData | null;

  constructor(data: ElevationGridData | null) {
    this.data = isValidElevationGrid(data) ? data : null;
  }

  get previewGrid(): ElevationGridData | null { return this.data?.preview ? this.data : null; }

  get isReal(): boolean {
    return this.data !== null;
  }

  get source(): string {
    return this.data ? this.data.source : 'flat-fallback';
  }

  get attribution(): string {
    return this.data ? this.data.attribution : 'Flat ground (DEM unavailable)';
  }

  get baseElevation(): number {
    return this.data ? this.data.baseElevation : 0;
  }

  /**
   * Returns local terrain height Y in meters relative to central Ganja origin elevation.
   * Falls back smoothly to 0m when real DEM data is unavailable.
   */
  sampleLocalY(x: number, z: number): number {
    const d = this.data;
    if (!d) return 0;

    const u = (x - d.minX) / (d.maxX - d.minX);
    const v = (z - d.minZ) / (d.maxZ - d.minZ);

    const cu = Math.max(0, Math.min(1, u));
    const cv = Math.max(0, Math.min(1, v));

    const fx = cu * (d.cols - 1);
    const fz = cv * (d.rows - 1);

    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const x1 = Math.min(d.cols - 1, x0 + 1);
    const z1 = Math.min(d.rows - 1, z0 + 1);

    const tx = fx - x0;
    const tz = fz - z0;

    const h00 = d.heights[z0 * d.cols + x0];
    const h10 = d.heights[z0 * d.cols + x1];
    const h01 = d.heights[z1 * d.cols + x0];
    const h11 = d.heights[z1 * d.cols + x1];

    // Preview cells use the same triangles as the mesh, not bilinear interpolation.
    if (d.preview) {
      const h = tx + tz <= 1
        ? h00 + tx * (h10 - h00) + tz * (h01 - h00)
        : h11 + (1 - tx) * (h01 - h11) + (1 - tz) * (h10 - h11);
      return h - d.baseElevation;
    }
    const h0 = h00 + (h10 - h00) * tx;
    const h1 = h01 + (h11 - h01) * tx;
    const absElev = h0 + (h1 - h0) * tz;

    // Gentle fade to edge value outside DEM bounds
    return absElev - d.baseElevation;
  }

  /** Returns absolute elevation above sea level in meters */
  sampleASL(x: number, z: number): number {
    return this.baseElevation + this.sampleLocalY(x, z);
  }
}
