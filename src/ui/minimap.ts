import type { BoundaryData, CityManifest } from '../geo/types';

export interface MinimapState {
  x: number;
  z: number;
  headingDeg: number;
  loadedChunkKeys: string[];
}

/**
 * Interactive 2D radar/minimap rendering the REAL Ganja City administrative
 * boundary (r3764556), all loaded 500m chunks, landmark dots, and live camera.
 * Clicking anywhere flies the camera directly to that real-world coordinate!
 */
export class CityMinimap {
  readonly element: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly boundary: BoundaryData;
  private readonly manifest: CityManifest;
  private readonly onNavigate: (x: number, z: number) => void;

  private readonly width = 154;
  private readonly height = 122;
  private readonly pad = 10;

  constructor(
    boundary: BoundaryData,
    manifest: CityManifest,
    onNavigate: (x: number, z: number) => void
  ) {
    this.boundary = boundary;
    this.manifest = manifest;
    this.onNavigate = onNavigate;

    this.element = document.createElement('div');
    this.element.className = 'glass minimap';
    this.element.title = 'Click anywhere inside Ganja to teleport';

    this.canvas = document.createElement('canvas');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = this.width * dpr;
    this.canvas.height = this.height * dpr;
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    this.ctx = this.canvas.getContext('2d')!;
    this.ctx.scale(dpr, dpr);

    this.element.appendChild(this.canvas);

    this.canvas.addEventListener('click', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const [wx, wz] = this.screenToWorld(px, py);
      this.onNavigate(wx, wz);
    });
  }

  private getScale(): { scale: number; ox: number; oy: number } {
    const { minX, maxX, minZ, maxZ } = this.boundary.bbox;
    const spanX = maxX - minX;
    const spanZ = maxZ - minZ;
    const sx = (this.width - this.pad * 2) / spanX;
    const sy = (this.height - this.pad * 2) / spanZ;
    const scale = Math.min(sx, sy);
    const ox = (this.width - spanX * scale) * 0.5 - minX * scale;
    const oy = (this.height - spanZ * scale) * 0.5 - minZ * scale;
    return { scale, ox, oy };
  }

  private worldToScreen(wx: number, wz: number): [number, number] {
    const { scale, ox, oy } = this.getScale();
    return [wx * scale + ox, wz * scale + oy];
  }

  private screenToWorld(px: number, py: number): [number, number] {
    const { scale, ox, oy } = this.getScale();
    return [(px - ox) / scale, (py - oy) / scale];
  }

  update(state: MinimapState): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);

    const { scale } = this.getScale();
    const cs = this.manifest.chunkSize;
    const loadedSet = new Set(state.loadedChunkKeys);

    // Subtle mapped chunk coverage background
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    for (const ch of this.manifest.chunks) {
      const [sx, sy] = this.worldToScreen(ch.cx * cs, ch.cz * cs);
      const sz = Math.max(1.5, cs * scale);
      if (loadedSet.has(ch.key)) {
        ctx.fillStyle = 'rgba(232, 168, 82, 0.42)';
      } else if (ch.buildings > 0) {
        ctx.fillStyle = 'rgba(145, 195, 235, 0.24)';
      } else {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
      }
      ctx.fillRect(sx, sy, sz, sz);
    }

    // Verified Ganja administrative boundary polygon
    ctx.strokeStyle = 'rgba(232, 168, 82, 0.88)';
    ctx.lineWidth = 1.4;
    for (const ring of this.boundary.outerRingsXZ) {
      ctx.beginPath();
      for (let i = 0; i < ring.length; i += 2) {
        const [sx, sy] = this.worldToScreen(ring[i], ring[i + 1]);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      ctx.stroke();
    }

    // Custom landmark pins
    for (const lm of this.manifest.landmarks) {
      if (!lm.hasCustomModel) continue;
      const [sx, sy] = this.worldToScreen(lm.x, lm.z);
      ctx.fillStyle = '#47c98a';
      ctx.beginPath();
      ctx.arc(sx, sy, 2.2, 0, Math.PI * 2);
      ctx.fill();
    }

    // Live camera arrow
    const [cx, cy] = this.worldToScreen(state.x, state.z);
    const rad = (state.headingDeg * Math.PI) / 180;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rad);
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#11161d';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, -5.5);
    ctx.lineTo(4, 4);
    ctx.lineTo(0, 2);
    ctx.lineTo(-4, 4);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // Label
    ctx.fillStyle = 'rgba(255,255,255,0.58)';
    ctx.font = '600 9px -apple-system, sans-serif';
    ctx.fillText('r3764556 · 182 km²', 7, this.height - 6);
  }
}
