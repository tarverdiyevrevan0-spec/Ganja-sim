import * as THREE from 'three';
import { ElevationSampler } from '../geo/elevation';
import { chunkKeyString, worldToChunkKey } from '../geo/projection';
import type { ChunkData, CityManifest } from '../geo/types';
import {
  type BuildingPickRange,
  type BuiltChunk,
  type SharedChunkMaterials,
  buildChunkMesh,
} from './geometryBuilder';
import {createFacadeTexture, createRoofTexture, createRoadTexture} from "./textures";

export interface ChunkStats {
  loadedChunks: number;
  availableChunks: number;
  queuedChunks: number;
  loadedBuildings: number;
  loadedTrees: number;
  loadedTriangles: number;
}

export class ChunkManager {
  readonly group = new THREE.Group();
  readonly materials: SharedChunkMaterials;

  private readonly manifest: CityManifest;
  private readonly elevation: ElevationSampler;
  private readonly availableKeys = new Set<string>();
  private readonly dataCache = new Map<string, ChunkData>();
  private readonly loaded = new Map<string, BuiltChunk>();
  private readonly inFlight = new Set<string>();
  private readonly buildQueue: ChunkData[] = [];
  private readonly lastUsed = new Map<string, number>();

  private loadRadius = 3; // in chunks (3 => 7x7 = 3.5km diameter around focus)
  private unloadRadius = 5;
  private treesEnabled = true;
  private lastCenterKey = '';
  private tickCounter = 0;

  constructor(manifest: CityManifest, elevation: ElevationSampler, private live?:Map<string,ChunkData>) {
    this.manifest = manifest;
    this.elevation = elevation;
    this.group.name = 'city_chunks';

    for (const ch of manifest.chunks) {
      this.availableKeys.add(ch.key);
    }

    const leafMat=new THREE.MeshStandardMaterial()
    const roadTex = createRoadTexture();
    roadTex.anisotropy = 8;
    // Facade and roof textures were authored for these UVs but never bound: walls were flat colour.
    const facadeTex = createFacadeTexture();
    facadeTex.anisotropy = 8;
    const roofTex = createRoofTexture();
    roofTex.anisotropy = 4;

    this.materials = {
      wallMat: new THREE.MeshStandardMaterial({
        map: facadeTex,
        vertexColors: true,
        roughness: 0.82,
        metalness: 0.0,
        envMapIntensity: 0.38,
      }),
      roofMat: new THREE.MeshStandardMaterial({
        map: roofTex,
        vertexColors: true,
        roughness: 0.88,
        metalness: 0.02,
        envMapIntensity: 0.5,
      }),
      roadMat: new THREE.MeshStandardMaterial({
        map: roadTex,
        vertexColors: true,
        roughness: 0.84,
        metalness: 0.0,
        envMapIntensity: 0.42,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
      areaMat: new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.94,
        metalness: 0.0,
        envMapIntensity: 0.25,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      }),
      waterMat: new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.12,
        metalness: 0.3,
        envMapIntensity: 1.35,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      }),
      trunkMat: new THREE.MeshStandardMaterial({
        color: '#6b5340',
        roughness: 0.95,
        metalness: 0.0,
      }),
      foliageMat:leafMat,
      dispose() {
        roadTex.dispose();
        facadeTex.dispose();
        roofTex.dispose();
        this.wallMat.dispose();
        this.roofMat.dispose();
        this.roadMat.dispose();
        this.areaMat.dispose();
        this.waterMat.dispose();
        this.trunkMat.dispose();
        this.foliageMat.dispose();
      },
    };
  }

  setQuality(loadRadius: number, treesEnabled: boolean): void {
    const treesChanged = this.treesEnabled !== treesEnabled;
    this.loadRadius = loadRadius;
    this.unloadRadius = loadRadius + 2;
    this.treesEnabled = treesEnabled;
    this.lastCenterKey = '';

    if (treesChanged) {
      // Rebuild currently loaded chunks smoothly with new tree setting
      for (const [key, built] of this.loaded) {
        this.group.remove(built.group);
        built.dispose();
        this.loaded.delete(key);
        const data = this.dataCache.get(key);
        if (data) this.buildQueue.push(data);
      }
    }
  }

  /**
   * Call once per frame with camera target position. Progressively loads nearby
   * chunks (at most 1-2 geometry builds per frame for smooth MacBook Air pacing)
   * and unloads distant chunks to free GPU memory.
   */
  update(focusX: number, focusZ: number, maxBuildsPerFrame = 2): void {
    this.tickCounter++;
    const size=this.manifest.chunkSize
    for(const chunk of this.loaded.values()){
      const near=Math.hypot((chunk.cx+.5)*size-focusX,(chunk.cz+.5)*size-focusZ)<725
      for(const child of chunk.group.children)if(child.name==="close")child.visible=near
    }
    const [centerCx, centerCz] = worldToChunkKey(focusX, focusZ, this.manifest.chunkSize);
    const centerKey = chunkKeyString(centerCx, centerCz);

    if (centerKey !== this.lastCenterKey) {
      this.lastCenterKey = centerKey;
      this.scheduleChunksAround(centerCx, centerCz);
    }

    // Build queued chunks progressively (nearest first)
    let builtNow = 0;
    while (this.buildQueue.length > 0 && builtNow < maxBuildsPerFrame) {
      // Re-pick closest queued chunk to current center
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < this.buildQueue.length; i++) {
        const d = this.buildQueue[i];
        const dist = (d.cx - centerCx) ** 2 + (d.cz - centerCz) ** 2;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      const chunkData = this.buildQueue.splice(bestIdx, 1)[0];
      const key = chunkKeyString(chunkData.cx, chunkData.cz);
      if (this.loaded.has(key)) continue;

      const d2 = (chunkData.cx - centerCx) ** 2 + (chunkData.cz - centerCz) ** 2;
      if (d2 > this.unloadRadius * this.unloadRadius) continue;

      const built = buildChunkMesh(
        chunkData,
        this.materials,
        this.elevation,
      );
      this.loaded.set(key, built);
      this.lastUsed.set(key, this.tickCounter);
      this.group.add(built.group);
      builtNow++;
    }

    // Subtle animated water shimmer via roughness modulation? No cost, smooth!
    this.materials.waterMat.roughness = 0.16 + Math.sin(performance.now() * 0.0012) * 0.03;
  }

  private scheduleChunksAround(centerCx: number, centerCz: number): void {
    // 1. Unload distant chunks to keep GPU & JS memory bounded
    const maxUnloadSq = this.unloadRadius * this.unloadRadius;
    for (const [key, built] of this.loaded) {
      const distSq = (built.cx - centerCx) ** 2 + (built.cz - centerCz) ** 2;
      if (distSq > maxUnloadSq) {
        this.group.remove(built.group);
        built.dispose();
        this.loaded.delete(key);
        this.lastUsed.delete(key);
      }
    }

    // Prune raw JSON cache beyond ~96 entries (LRU) so RAM stays light across 614 chunks
    if (this.dataCache.size > 110) {
      const entries = Array.from(this.dataCache.keys())
        .filter((k) => !this.loaded.has(k))
        .sort((a, b) => (this.lastUsed.get(a) ?? 0) - (this.lastUsed.get(b) ?? 0));
      const excess = this.dataCache.size - 84;
      for (let i = 0; i < Math.min(excess, entries.length); i++) {
        this.dataCache.delete(entries[i]);
      }
    }

    // 2. Collect missing chunks within loadRadius sorted radially
    const needed: Array<{ cx: number; cz: number; key: string; distSq: number }> = [];
    for (let dx = -this.loadRadius; dx <= this.loadRadius; dx++) {
      for (let dz = -this.loadRadius; dz <= this.loadRadius; dz++) {
        const distSq = dx * dx + dz * dz;
        if (distSq > this.loadRadius * this.loadRadius + 1) continue;
        const cx = centerCx + dx;
        const cz = centerCz + dz;
        const key = chunkKeyString(cx, cz);
        if (!this.availableKeys.has(key)) continue;
        if (this.loaded.has(key)) {
          this.lastUsed.set(key, this.tickCounter);
          continue;
        }
        if (this.inFlight.has(key)) continue;
        if (this.buildQueue.some((q) => q.cx === cx && q.cz === cz)) continue;
        needed.push({ cx, cz, key, distSq });
      }
    }

    needed.sort((a, b) => a.distSq - b.distSq);

    for (const item of needed) {
      const cached = this.dataCache.get(item.key);
      if (cached) {
        this.buildQueue.push(cached);
      } else {
        this.fetchChunk(item.key);
      }
    }
  }

  private async fetchChunk(key: string): Promise<void> {
    this.inFlight.add(key);
    try {
      let data:ChunkData;
      const [cx,cz]=key.split('_').map(Number);
      if(this.live?.has(key))data=this.live.get(key)!;else if(this.manifest.chunks.some(c=>c.key===key)){
        const res=await fetch(`./data/chunks/c_${key}.json`);
        if(!res.ok)throw new Error(String(res.status));
        data=await res.json();
      } else {
        data={cx,cz,chunkSize:this.manifest.chunkSize,buildings:[],roads:[],areas:[],railways:[],waterways:[],aeroways:[]};
      }
      this.dataCache.set(key, data);
      this.buildQueue.push(data);
    } catch (err) {
      console.warn(`Failed to load chunk ${key}:`, err);
    } finally {
      this.inFlight.delete(key);
    }
  }

  getPickableMeshes(): THREE.Object3D[] {
    const meshes: THREE.Object3D[] = [];
    for (const built of this.loaded.values()) {
      if (built.wallMesh) meshes.push(built.wallMesh);
      if (built.roofMesh) meshes.push(built.roofMesh);
    }
    return meshes;
  }

  lookupBuilding(chunkKey: string, part: 'wall' | 'roof', faceIndex: number): BuildingPickRange | null {
    const built = this.loaded.get(chunkKey);
    if (!built) return null;
    const ranges = part === 'wall' ? built.wallPickRanges : built.roofPickRanges;
    // Binary search since ranges are sorted ascending
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = ranges[mid];
      if (faceIndex < r.startTri) hi = mid - 1;
      else if (faceIndex >= r.endTri) lo = mid + 1;
      else return r;
    }
    return null;
  }

  getLoadedChunkKeys(): string[] {
    return Array.from(this.loaded.keys());
  }

  getStats(): ChunkStats {
    let loadedBuildings = 0;
    let loadedTrees = 0;
    let loadedTriangles = 0;
    for (const built of this.loaded.values()) {
      loadedBuildings += built.buildingCount;
      loadedTrees += built.treeCount;
      loadedTriangles += built.triangleCount;
    }
    return {
      loadedChunks: this.loaded.size,
      availableChunks: this.availableKeys.size,
      queuedChunks: this.buildQueue.length + this.inFlight.size,
      loadedBuildings,
      loadedTrees,
      loadedTriangles,
    };
  }

  dispose(): void {
    for (const built of this.loaded.values()) {
      this.group.remove(built.group);
      built.dispose();
    }
    this.loaded.clear();
    this.dataCache.clear();
    this.buildQueue.length = 0;
    this.materials.dispose();
  }
}
