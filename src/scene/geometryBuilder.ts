import * as THREE from 'three';
import { ElevationSampler } from '../geo/elevation';
import { worldToChunkKey } from '../geo/projection';
import type {
  AerowayData,
  AreaData,
  BuildingData,
  ChunkData,
  RailwayData,
  RoadData,
  WaterwayData,
} from '../geo/types';

export interface BuildingPickRange {
  startTri: number;
  endTri: number;
  building: BuildingData;
  centerX: number;
  centerZ: number;
  baseY: number;
  topY: number;
}

export interface SharedChunkMaterials {
  wallMat: THREE.MeshStandardMaterial;
  roofMat: THREE.MeshStandardMaterial;
  roadMat: THREE.MeshStandardMaterial;
  areaMat: THREE.MeshStandardMaterial;
  waterMat: THREE.MeshStandardMaterial;
  trunkMat: THREE.MeshStandardMaterial;
  foliageMat: THREE.MeshStandardMaterial;
  dispose(): void;
}

export interface BuiltChunk {
  cx: number;
  cz: number;
  key: string;
  group: THREE.Group;
  wallMesh: THREE.Mesh | null;
  roofMesh: THREE.Mesh | null;
  wallPickRanges: BuildingPickRange[];
  roofPickRanges: BuildingPickRange[];
  treeCount: number;
  buildingCount: number;
  triangleCount: number;
  dispose(): void;
}

class GeometryBatch {
  positions: number[] = [];
  normals: number[] = [];
  uvs: number[] = [];
  colors: number[] = [];
  indices: number[] = [];

  get vertexCount(): number {
    return this.positions.length / 3;
  }

  get triangleCount(): number {
    return this.indices.length / 3;
  }

  pushVertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    r: number,
    g: number,
    b: number
  ): number {
    const idx = this.positions.length / 3;
    this.positions.push(x, y, z);
    this.normals.push(nx, ny, nz);
    this.uvs.push(u, v);
    this.colors.push(r, g, b);
    return idx;
  }

  pushTri(a: number, b: number, c: number): void {
    this.indices.push(a, b, c);
  }

  pushQuad(a: number, b: number, c: number, d: number): void {
    // Expects CCW order: (a, b, c) and (a, c, d)
    this.indices.push(a, b, c, a, c, d);
  }

  toBufferGeometry(): THREE.BufferGeometry | null {
    if (this.indices.length === 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.uvs, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    geo.setIndex(this.indices);
    geo.computeBoundingSphere();
    return geo;
  }
}

function signedAreaXZ(ring: number[]): number {
  const n = Math.floor(ring.length / 2);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    sum += ring[i * 2] * ring[j * 2 + 1] - ring[j * 2] * ring[i * 2 + 1];
  }
  return sum * 0.5;
}

function reverseRingXZ(ring: number[]): number[] {
  const out: number[] = [];
  for (let i = ring.length - 2; i >= 0; i -= 2) {
    out.push(ring[i], ring[i + 1]);
  }
  return out;
}

function ensureOuterWinding(ring: number[]): number[] {
  return signedAreaXZ(ring) < 0 ? reverseRingXZ(ring) : ring;
}

function ensureHoleWinding(ring: number[]): number[] {
  return signedAreaXZ(ring) > 0 ? reverseRingXZ(ring) : ring;
}

function ringCentroid(ring: number[]): [number, number] {
  const n = Math.floor(ring.length / 2);
  if (n === 0) return [0, 0];
  let sx = 0;
  let sz = 0;
  for (let i = 0; i < n; i++) {
    sx += ring[i * 2];
    sz += ring[i * 2 + 1];
  }
  return [sx / n, sz / n];
}

const tempColor=new THREE.Color()
function parseOsmColor(raw: string | undefined): THREE.Color | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  try {
    tempColor.set(s);
    return tempColor.clone();
  } catch {
    return null;
  }
}

function getBuildingColors(b: BuildingData){return {wall:parseOsmColor(b.wallColor)??new THREE.Color(0xe1dace),roof:parseOsmColor(b.roofColor)??new THREE.Color(b.heightSource==="estimated"?0x88bace:0xb4bec4)}}

function triangulateFlatPolygon(outer: number[], holes: number[][]): {
  pts2D: THREE.Vector2[];
  faces: number[][];
} | null {
  const outerV = [];
  for (let i = 0; i < outer.length; i += 2) {
    outerV.push(new THREE.Vector2(outer[i], outer[i + 1]));
  }
  const holeVs = holes.map((h) => {
    const arr = [];
    for (let i = 0; i < h.length; i += 2) {
      arr.push(new THREE.Vector2(h[i], h[i + 1]));
    }
    return arr;
  });

  if (outerV.length < 3) return null;
  let faces: number[][];
  try {
    faces = THREE.ShapeUtils.triangulateShape(outerV, holeVs);
  } catch {
    return null;
  }
  if (!faces || faces.length === 0) return null;

  const pts2D = [...outerV];
  for (const h of holeVs) pts2D.push(...h);
  return { pts2D, faces };
}

function emitBuildingWallsForRing(
  batch: GeometryBatch,
  ring: number[],
  yBottom: number,
  yTop: number,
  baseR: number,
  baseG: number,
  baseB: number
): void {
  const n = Math.floor(ring.length / 2);
  // Subtle contact AO near bottom, crisp sunlit brightness at top
  const aoBottom = 0.78;
  const aoTop = 1.04;
  const vTile = Math.max(1, Math.round((yTop-yBottom)/3.2))/5;

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const x0 = ring[i * 2];
    const z0 = ring[i * 2 + 1];
    const x1 = ring[j * 2];
    const z1 = ring[j * 2 + 1];
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.05) continue;

    // Outward normal for outer CCW/CW normalized ring (signedAreaXZ > 0)
    const nx = dz / len;
    const nz = -dx / len;
    const uTile = Math.max(1,Math.round(len/3.25))/4;

    // Subtle directional facade variation (north/south slightly warmer/cooler)
    const shade = 0.94 + Math.abs(nx) * 0.06;

    const rBot = baseR * aoBottom * shade;
    const gBot = baseG * aoBottom * shade;
    const bBot = baseB * aoBottom * shade;
    const rTop = Math.min(1, baseR * aoTop * shade);
    const gTop = Math.min(1, baseG * aoTop * shade);
    const bTop = Math.min(1, baseB * aoTop * shade);

    // Checked winding: (v3 - v0) x (v1 - v0) points along outward normal (dz, 0, -dx)
    const v0 = batch.pushVertex(x0, yBottom, z0, nx, 0, nz, 0, 0, rBot, gBot, bBot);
    const v1 = batch.pushVertex(x1, yBottom, z1, nx, 0, nz, uTile, 0, rBot, gBot, bBot);
    const v2 = batch.pushVertex(x1, yTop, z1, nx, 0, nz, uTile, vTile, rTop, gTop, bTop);
    const v3 = batch.pushVertex(x0, yTop, z0, nx, 0, nz, 0, vTile, rTop, gTop, bTop);

    batch.pushTri(v0, v3, v2);
    batch.pushTri(v0, v2, v1);
  }
}

function getRoadColor(highway: string): [number, number, number] {
  switch (highway) {
    case 'motorway':
    case 'trunk':
      return [0.24, 0.25, 0.27];
    case 'primary':
    case 'primary_link':
      return [0.27, 0.28, 0.3];
    case 'secondary':
    case 'secondary_link':
      return [0.31, 0.32, 0.34];
    case 'tertiary':
    case 'tertiary_link':
      return [0.35, 0.36, 0.38];
    case 'unclassified':
    case 'residential':
    case 'living_street':
      return [0.42, 0.42, 0.43];
    case 'service':
      return [0.49, 0.49, 0.48];
    case 'pedestrian':
      return [0.71, 0.67, 0.59]; // warm stone paving
    case 'footway':
    case 'cycleway':
    case 'path':
    case 'steps':
      return [0.68, 0.65, 0.58];
    case 'track':
      return [0.58, 0.53, 0.44];
    default:
      return [0.44, 0.44, 0.45];
  }
}

function getRoadLayerOffset(road: RoadData): number {
  if (road.bridge) return 1.35;
  switch (road.highway) {
    case 'motorway':
    case 'trunk':
    case 'primary':
      return 0.64;
    case 'secondary':
    case 'tertiary':
    case 'motorway_link':
    case 'trunk_link':
    case 'primary_link':
    case 'secondary_link':
    case 'tertiary_link':
      return 0.56;
    case 'residential':
    case 'unclassified':
    case 'living_street':
    case 'service':
      return 0.48;
    default:
      return 0.41;
  }
}

function getAreaStyle(kind: AreaData['kind']): {
  color: [number, number, number];
  offset: number;
} {
  switch (kind) {
    case 'park':
      return { color: [0.36, 0.54, 0.31], offset: 0.28 };
    case 'forest':
      return { color: [0.27, 0.44, 0.24], offset: 0.25 };
    case 'grass':
      return { color: [0.47, 0.59, 0.36], offset: 0.22 };
    case 'pitch':
      return { color: [0.33, 0.58, 0.32], offset: 0.27 };
    case 'plaza':
      return { color: [0.78, 0.74, 0.66], offset: 0.32 };
    case 'cemetery':
      return { color: [0.49, 0.52, 0.42], offset: 0.21 };
    case 'parking':
      return { color: [0.48, 0.49, 0.5], offset: 0.31 };
    case 'platform':
      return { color: [0.68, 0.66, 0.62], offset: 0.46 };
    case 'water':
      return { color: [0.22, 0.45, 0.62], offset: 0.14 };
  }
}

function emitRailwayRibbon(
  batch: GeometryBatch,
  rw: RailwayData,
  chunkCx: number,
  chunkCz: number,
  chunkSize: number,
  elevation: ElevationSampler
): void {
  if (rw.tunnel) return;
  const pts = rw.points;
  const n = Math.floor(pts.length / 2);
  if (n < 2) return;

  const yOff = rw.bridge ? 1.45 : 0.44;
  const ballastHalfW = rw.width * 0.52;
  const railOffset = 0.78; // 1520mm broad gauge (Azerbaijan Railways!)
  const railHalfW = 0.11;

  for (let i = 0; i < n - 1; i++) {
    const x0 = pts[i * 2];
    const z0 = pts[i * 2 + 1];
    const x1 = pts[(i + 1) * 2];
    const z1 = pts[(i + 1) * 2 + 1];
    const mx = (x0 + x1) * 0.5;
    const mz = (z0 + z1) * 0.5;
    const [mcx, mcz] = worldToChunkKey(mx, mz, chunkSize);
    if (mcx !== chunkCx || mcz !== chunkCz) continue;

    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.2) continue;

    const nx = -dz / len;
    const nz = dx / len;
    const y0 = elevation.sampleLocalY(x0, z0) + yOff;
    const y1 = elevation.sampleLocalY(x1, z1) + yOff;

    // Crushed stone ballast bed
    const bx = nx * ballastHalfW;
    const bz = nz * ballastHalfW;
    const a = batch.pushVertex(x0 - bx, y0, z0 - bz, 0, 1, 0, 0, 0, 0.46, 0.42, 0.37);
    const b = batch.pushVertex(x0 + bx, y0, z0 + bz, 0, 1, 0, 1, 0, 0.46, 0.42, 0.37);
    const c = batch.pushVertex(x1 + bx, y1, z1 + bz, 0, 1, 0, 1, len / 6, 0.46, 0.42, 0.37);
    const d = batch.pushVertex(x1 - bx, y1, z1 - bz, 0, 1, 0, 0, len / 6, 0.46, 0.42, 0.37);
    const ny = (z0 + bz - (z0 - bz)) * (x1 + bx - (x0 - bx)) - (x0 + bx - (x0 - bx)) * (z1 + bz - (z0 - bz));
    if (ny >= 0) batch.pushQuad(a, b, c, d);
    else batch.pushQuad(a, d, c, b);

    // Dual steel rails
    for (const side of [-1, 1]) {
      const rxOff = nx * (side * railOffset);
      const rzOff = nz * (side * railOffset);
      const rwx = nx * railHalfW;
      const rwz = nz * railHalfW;
      const ra = batch.pushVertex(x0 + rxOff - rwx, y0 + 0.08, z0 + rzOff - rwz, 0, 1, 0, 0, 0, 0.72, 0.74, 0.77);
      const rb = batch.pushVertex(x0 + rxOff + rwx, y0 + 0.08, z0 + rzOff + rwz, 0, 1, 0, 1, 0, 0.72, 0.74, 0.77);
      const rc = batch.pushVertex(x1 + rxOff + rwx, y1 + 0.08, z1 + rzOff + rwz, 0, 1, 0, 1, 1, 0.72, 0.74, 0.77);
      const rd = batch.pushVertex(x1 + rxOff - rwx, y1 + 0.08, z1 + rzOff - rwz, 0, 1, 0, 0, 1, 0.72, 0.74, 0.77);
      if (ny >= 0) batch.pushQuad(ra, rb, rc, rd);
      else batch.pushQuad(ra, rd, rc, rb);
    }
  }
}

function emitAeroway(
  batch: GeometryBatch,
  aw: AerowayData,
  chunkCx: number,
  chunkCz: number,
  chunkSize: number,
  elevation: ElevationSampler
): void {
  if (aw.isPolygon) {
    const outer = ensureOuterWinding(aw.points);
    const tri = triangulateFlatPolygon(outer, []);
    if (!tri) return;
    const baseV = batch.vertexCount;
    const [cr, cg, cb] = aw.kind === 'apron' ? [0.58, 0.59, 0.61] : [0.68, 0.68, 0.67];
    for (let i = 0; i < tri.pts2D.length; i++) {
      const p = tri.pts2D[i];
      batch.pushVertex(p.x, elevation.sampleLocalY(p.x, p.y) + 0.34, p.y, 0, 1, 0, p.x / 20, p.y / 20, cr, cg, cb);
    }
    for (const f of tri.faces) {
      const a = tri.pts2D[f[0]];
      const bPt = tri.pts2D[f[1]];
      const c = tri.pts2D[f[2]];
      const ny = (bPt.y - a.y) * (c.x - a.x) - (bPt.x - a.x) * (c.y - a.y);
      if (ny >= 0) batch.pushTri(baseV + f[0], baseV + f[1], baseV + f[2]);
      else batch.pushTri(baseV + f[0], baseV + f[2], baseV + f[1]);
    }
    return;
  }

  // Runway / Taxiway ribbon
  const pts = aw.points;
  const n = Math.floor(pts.length / 2);
  if (n < 2) return;
  const halfW = aw.width * 0.5;
  const isRunway = aw.kind === 'runway';
  const [cr, cg, cb] = isRunway ? [0.23, 0.24, 0.26] : [0.36, 0.37, 0.39];

  for (let i = 0; i < n - 1; i++) {
    const x0 = pts[i * 2];
    const z0 = pts[i * 2 + 1];
    const x1 = pts[(i + 1) * 2];
    const z1 = pts[(i + 1) * 2 + 1];
    const mx = (x0 + x1) * 0.5;
    const mz = (z0 + z1) * 0.5;
    const [mcx, mcz] = worldToChunkKey(mx, mz, chunkSize);
    if (mcx !== chunkCx || mcz !== chunkCz) continue;

    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.2) continue;

    const px = (-dz / len) * halfW;
    const pz = (dx / len) * halfW;
    const y0 = elevation.sampleLocalY(x0, z0) + (isRunway ? 0.42 : 0.38);
    const y1 = elevation.sampleLocalY(x1, z1) + (isRunway ? 0.42 : 0.38);

    const a = batch.pushVertex(x0 - px, y0, z0 - pz, 0, 1, 0, 0, 0, cr, cg, cb);
    const b = batch.pushVertex(x0 + px, y0, z0 + pz, 0, 1, 0, 1, 0, cr, cg, cb);
    const c = batch.pushVertex(x1 + px, y1, z1 + pz, 0, 1, 0, 1, len / 25, cr, cg, cb);
    const d = batch.pushVertex(x1 - px, y1, z1 - pz, 0, 1, 0, 0, len / 25, cr, cg, cb);
    const ny = (z0 + pz - (z0 - pz)) * (x1 + px - (x0 - px)) - (x0 + px - (x0 - px)) * (z1 + pz - (z0 - pz));
    if (ny >= 0) batch.pushQuad(a, b, c, d);
    else batch.pushQuad(a, d, c, b);

  }
}

function emitRoadRibbon(
  batch: GeometryBatch,
  road: RoadData,
  chunkCx: number,
  chunkCz: number,
  chunkSize: number,
  elevation: ElevationSampler
): void {
  if (road.tunnel) return;
  const pts = road.points;
  const n = Math.floor(pts.length / 2);
  if (n < 2) return;

  const halfW = road.width * 0.5;
  const [cr, cg, cb] = getRoadColor(road.highway);
  const yOff = getRoadLayerOffset(road);
  const isMajor =
    road.highway === 'primary' ||
    road.highway === 'trunk' ||
    road.highway === 'motorway' ||
    road.highway === 'secondary';

  for (let i = 0; i < n - 1; i++) {
    const x0 = pts[i * 2];
    const z0 = pts[i * 2 + 1];
    const x1 = pts[(i + 1) * 2];
    const z1 = pts[(i + 1) * 2 + 1];

    // Assign each segment strictly to the chunk containing its midpoint (seamless, zero overlap)
    const mx = (x0 + x1) * 0.5;
    const mz = (z0 + z1) * 0.5;
    const [mcx, mcz] = worldToChunkKey(mx, mz, chunkSize);
    if (mcx !== chunkCx || mcz !== chunkCz) continue;

    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.15) continue;

    const px = (-dz / len) * halfW;
    const pz = (dx / len) * halfW;

    const lx0 = x0 - px;
    const lz0 = z0 - pz;
    const rx0 = x0 + px;
    const rz0 = z0 + pz;

    const lx1 = x1 - px;
    const lz1 = z1 - pz;
    const rx1 = x1 + px;
    const rz1 = z1 + pz;

    const y0 = elevation.sampleLocalY(x0, z0) + yOff;
    const y1 = elevation.sampleLocalY(x1, z1) + yOff;

    const vLen = len / 8.0;

    // Slight darkening on road edges gives subtle curb/gutter depth
    const edgeShade = isMajor ? 0.9 : 0.96;

    const a = batch.pushVertex(lx0, y0, lz0, 0, 1, 0, 0, 0, cr * edgeShade, cg * edgeShade, cb * edgeShade);
    const b = batch.pushVertex(rx0, y0, rz0, 0, 1, 0, 1, 0, cr * edgeShade, cg * edgeShade, cb * edgeShade);
    const c = batch.pushVertex(rx1, y1, rz1, 0, 1, 0, 1, vLen, cr * edgeShade, cg * edgeShade, cb * edgeShade);
    const d = batch.pushVertex(lx1, y1, lz1, 0, 1, 0, 0, vLen, cr * edgeShade, cg * edgeShade, cb * edgeShade);

    // Ensure upward normal
    const ux = rx0 - lx0;
    const uz = rz0 - lz0;
    const vx = rx1 - lx0;
    const vz = rz1 - lz0;
    const ny = uz * vx - ux * vz;
    if (ny >= 0) {
      batch.pushQuad(a, b, c, d);
    } else {
      batch.pushQuad(a, d, c, b);
    }

    // Smooth round joint cap at polyline vertex x1,z1 so tight curves & roundabouts have zero wedge seams
    if (i < n - 2) {
      const jc = batch.pushVertex(x1, y1, z1, 0, 1, 0, 0.5, 0.5, cr * edgeShade, cg * edgeShade, cb * edgeShade);
      const segs = 6;
      const startIdx = batch.vertexCount;
      for (let s = 0; s < segs; s++) {
        const ang = (s / segs) * Math.PI * 2;
        batch.pushVertex(
          x1 + Math.cos(ang) * halfW,
          y1,
          z1 + Math.sin(ang) * halfW,
          0,
          1,
          0,
          0.5,
          0.5,
          cr * edgeShade,
          cg * edgeShade,
          cb * edgeShade
        );
      }
      for (let s = 0; s < segs; s++) {
        const next = (s + 1) % segs;
        batch.pushTri(jc, startIdx + next, startIdx + s);
      }
    }

  }
}

function emitWaterwayRibbon(
  batch: GeometryBatch,
  ww: WaterwayData,
  chunkCx: number,
  chunkCz: number,
  chunkSize: number,
  elevation: ElevationSampler
): void {
  const pts = ww.points;
  const n = Math.floor(pts.length / 2);
  if (n < 2) return;

  const halfW = ww.width * 0.5;
  const yOff = 0.16;

  for (let i = 0; i < n - 1; i++) {
    const x0 = pts[i * 2];
    const z0 = pts[i * 2 + 1];
    const x1 = pts[(i + 1) * 2];
    const z1 = pts[(i + 1) * 2 + 1];

    const mx = (x0 + x1) * 0.5;
    const mz = (z0 + z1) * 0.5;
    const [mcx, mcz] = worldToChunkKey(mx, mz, chunkSize);
    if (mcx !== chunkCx || mcz !== chunkCz) continue;

    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.2) continue;

    const px = (-dz / len) * halfW;
    const pz = (dx / len) * halfW;

    const lx0 = x0 - px;
    const lz0 = z0 - pz;
    const rx0 = x0 + px;
    const rz0 = z0 + pz;
    const lx1 = x1 - px;
    const lz1 = z1 - pz;
    const rx1 = x1 + px;
    const rz1 = z1 + pz;

    const y0 = elevation.sampleLocalY(x0, z0) + yOff;
    const y1 = elevation.sampleLocalY(x1, z1) + yOff;

    const a = batch.pushVertex(lx0, y0, lz0, 0, 1, 0, 0, 0, 0.2, 0.45, 0.62);
    const b = batch.pushVertex(rx0, y0, rz0, 0, 1, 0, 1, 0, 0.2, 0.45, 0.62);
    const c = batch.pushVertex(rx1, y1, rz1, 0, 1, 0, 1, len / 12, 0.2, 0.45, 0.62);
    const d = batch.pushVertex(lx1, y1, lz1, 0, 1, 0, 0, len / 12, 0.2, 0.45, 0.62);

    const ny = (rz0 - lz0) * (rx1 - lx0) - (rx0 - lx0) * (rz1 - lz0);
    if (ny >= 0) {
      batch.pushQuad(a, b, c, d);
    } else {
      batch.pushQuad(a, d, c, b);
    }
  }
}

export function buildChunkMesh(
  chunk: ChunkData,
  materials: SharedChunkMaterials,
  elevation: ElevationSampler,
): BuiltChunk {
  const key = `${chunk.cx}_${chunk.cz}`;
  const group = new THREE.Group();
  group.name = `chunk_${key}`;

  const wallBatch = new GeometryBatch();
  const roofBatch = new GeometryBatch();
  const roadBatch = new GeometryBatch();
  const areaBatch = new GeometryBatch();
  const waterBatch = new GeometryBatch();

  const wallPickRanges: BuildingPickRange[] = [];
  const roofPickRanges: BuildingPickRange[] = [];

  // 1. Real OSM Buildings
  for (const b of chunk.buildings) {
    const outer = ensureOuterWinding(b.ring);
    const holes = (b.holes ?? []).map(ensureHoleWinding);
    const tri = triangulateFlatPolygon(outer, holes);
    if (!tri) continue;

    const [cxW,czW]=ringCentroid(outer);
    const groundY = elevation.sampleLocalY(cxW, czW);

    // Sink 4.5m below sampled terrain so sloped buildings never hover
    const yBottom = groundY + b.minHeight - (b.minHeight > 0 ? 0 : 4.5);
    const yTop = groundY + (b.heightSource==="estimated"?0.35:b.height);

    const { wall, roof } = getBuildingColors(b);

    const wallStartTri = wallBatch.triangleCount;
    if(b.minHeight===0)emitBuildingWallsForRing(roofBatch,outer,yBottom,groundY,wall.r*.6,wall.g*.6,wall.b*.6);
    emitBuildingWallsForRing(wallBatch, outer, groundY+b.minHeight, yTop, wall.r, wall.g, wall.b);
    for (const hRing of holes) {
      emitBuildingWallsForRing(wallBatch, hRing, yBottom, yTop, wall.r, wall.g, wall.b);
    }
    const wallEndTri = wallBatch.triangleCount;
    if (wallEndTri > wallStartTri) {
      wallPickRanges.push({
        startTri: wallStartTri,
        endTri: wallEndTri,
        building: b,
        centerX: cxW,
        centerZ: czW,
        baseY: groundY + b.minHeight,
        topY: yTop,
      });
    }

    const roofStartTri = roofBatch.triangleCount;
    const baseVertex = roofBatch.vertexCount;
    for (let i = 0; i < tri.pts2D.length; i++) {
      const p = tri.pts2D[i];
      roofBatch.pushVertex(p.x, yTop, p.y, 0, 1, 0, p.x / 18, p.y / 18, roof.r, roof.g, roof.b);
    }
    for (let i = 0; i < tri.faces.length; i++) {
      const f = tri.faces[i];
      const a = tri.pts2D[f[0]];
      const bPt = tri.pts2D[f[1]];
      const c = tri.pts2D[f[2]];
      const ny = (bPt.y - a.y) * (c.x - a.x) - (bPt.x - a.x) * (c.y - a.y);
      if (ny >= 0) {
        roofBatch.pushTri(baseVertex + f[0], baseVertex + f[1], baseVertex + f[2]);
      } else {
        roofBatch.pushTri(baseVertex + f[0], baseVertex + f[2], baseVertex + f[1]);
      }
    }
    const roofEndTri = roofBatch.triangleCount;
    if (roofEndTri > roofStartTri) {
      roofPickRanges.push({
        startTri: roofStartTri,
        endTri: roofEndTri,
        building: b,
        centerX: cxW,
        centerZ: czW,
        baseY: groundY + b.minHeight,
        topY: yTop,
      });
    }

  }

  // 2. Real OSM Parks, Forests, Grass, Plazas, Pitches, Water Polygons
  for (const area of chunk.areas) {
    const outer = ensureOuterWinding(area.ring);
    const holes = (area.holes ?? []).map(ensureHoleWinding);
    const tri = triangulateFlatPolygon(outer, holes);
    if (!tri) continue;

    const style = getAreaStyle(area.kind);
    const targetBatch = area.kind === 'water' ? waterBatch : areaBatch;
    const baseVertex = targetBatch.vertexCount;
    const [cr, cg, cb] = style.color;

    for (let i = 0; i < tri.pts2D.length; i++) {
      const p = tri.pts2D[i];
      const y = elevation.sampleLocalY(p.x, p.y) + style.offset;
      targetBatch.pushVertex(p.x, y, p.y, 0, 1, 0, p.x / 16, p.y / 16, cr, cg, cb);
    }
    for (let i = 0; i < tri.faces.length; i++) {
      const f = tri.faces[i];
      const a = tri.pts2D[f[0]];
      const bPt = tri.pts2D[f[1]];
      const c = tri.pts2D[f[2]];
      const ny = (bPt.y - a.y) * (c.x - a.x) - (bPt.x - a.x) * (c.y - a.y);
      if (ny >= 0) {
        targetBatch.pushTri(baseVertex + f[0], baseVertex + f[1], baseVertex + f[2]);
      } else {
        targetBatch.pushTri(baseVertex + f[0], baseVertex + f[2], baseVertex + f[1]);
      }
    }

  }

  // 3. Real OSM Waterways (Ganjachay River)
  for (const ww of chunk.waterways) {
    emitWaterwayRibbon(waterBatch, ww, chunk.cx, chunk.cz, chunk.chunkSize, elevation);
  }

  // 4. Real OSM Roads & Paths (segment-midpoint ownership = seamless seams!)
  for (const road of chunk.roads) {
    emitRoadRibbon(roadBatch, road, chunk.cx, chunk.cz, chunk.chunkSize, elevation);
  }

  // 4b. Real OSM Railways (Azerbaijan broad-gauge tracks + ballast)
  if (chunk.railways) {
    for (const rw of chunk.railways) {
      emitRailwayRibbon(roadBatch, rw, chunk.cx, chunk.cz, chunk.chunkSize, elevation);
    }
  }

  // 4c. Real OSM Aeroways (Ganja International Airport runways/taxiways/aprons)
  if (chunk.aeroways) {
    for (const aw of chunk.aeroways) {
      emitAeroway(roadBatch, aw, chunk.cx, chunk.cz, chunk.chunkSize, elevation);
    }
  }

  const disposables: THREE.BufferGeometry[] = [];
  let triangleCount = 0;

  let wallMesh: THREE.Mesh | null = null;
  const wallGeo = wallBatch.toBufferGeometry();
  if (wallGeo) {
    disposables.push(wallGeo);
    wallMesh = new THREE.Mesh(wallGeo, materials.wallMat);
    wallMesh.castShadow = true;
    wallMesh.receiveShadow = true;
    wallMesh.userData = { chunkKey: key, part: 'wall' };
    group.add(wallMesh);
    triangleCount += wallBatch.triangleCount;
  }

  let roofMesh: THREE.Mesh | null = null;
  const roofGeo = roofBatch.toBufferGeometry();
  if (roofGeo) {
    disposables.push(roofGeo);
    roofMesh = new THREE.Mesh(roofGeo, materials.roofMat);
    roofMesh.castShadow = true;
    roofMesh.receiveShadow = true;
    roofMesh.userData = { chunkKey: key, part: 'roof' };
    group.add(roofMesh);
    triangleCount += roofBatch.triangleCount;
  }

  const roadGeo = roadBatch.toBufferGeometry();
  if (roadGeo) {
    disposables.push(roadGeo);
    const mesh = new THREE.Mesh(roadGeo, materials.roadMat);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    group.add(mesh);
    triangleCount += roadBatch.triangleCount;
  }

  const areaGeo = areaBatch.toBufferGeometry();
  if (areaGeo) {
    disposables.push(areaGeo);
    const mesh = new THREE.Mesh(areaGeo, materials.areaMat);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    group.add(mesh);
    triangleCount += areaBatch.triangleCount;
  }

  const waterGeo = waterBatch.toBufferGeometry();
  if (waterGeo) {
    disposables.push(waterGeo);
    const mesh = new THREE.Mesh(waterGeo, materials.waterMat);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    group.add(mesh);
    triangleCount += waterBatch.triangleCount;
  }


  return {
    cx: chunk.cx,
    cz: chunk.cz,
    key,
    group,
    wallMesh,
    roofMesh,
    wallPickRanges,
    roofPickRanges,
    treeCount: 0,
    buildingCount: chunk.buildings.length,
    triangleCount,
    dispose() {
      for (const g of disposables) g.dispose();
    },
  };
}
