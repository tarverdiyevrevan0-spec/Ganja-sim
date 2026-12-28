import {compileMap} from "../geo/compileMap";
import query from "../geo/ganja.ql?raw";
import * as THREE from 'three';
import { ElevationSampler, isValidElevationGrid } from '../geo/elevation';
import { createProjection, type GeoProjection } from '../geo/projection';
import type {
  BoundaryData,
  BuildingData,
  CityManifest,
  ElevationGridData,
  LandmarkData,
} from '../geo/types';
import { createBoundaryOverlay, type BoundaryOverlay } from './boundaryOverlay';
import { CameraController, type CameraMode } from './cameraController';
import { ChunkManager } from './chunkManager';
import { createSkySystem, type SkySystem } from './sky';
import { createTerrain, type TerrainSystem } from './terrain';
import { loadSatelliteGround, type SatelliteGround } from './imagery';

export type QualityPreset = 'low' | 'balanced' | 'high';

export interface EngineTelemetry {
  fps: number;
  drawCalls: number;
  triangles: number;
  loadedChunks: number;
  availableChunks: number;
  queuedChunks: number;
  loadedBuildings: number;
  loadedTrees: number;
  lat: number;
  lon: number;
  worldX: number;
  worldZ: number;
  elevationASL: number;
  cameraAltitude: number;
  headingDeg: number;
  mode: CameraMode;
  loadedChunkKeys: string[];
}

export interface CityEngineCallbacks {
  onTelemetry(t: EngineTelemetry): void;
  onBuildingSelect(building: BuildingData | null): void;
  onReady(manifest: CityManifest, boundary: BoundaryData | null): void;
  onError(message: string): void;
}

export class CityEngine {
  private readonly container: HTMLElement;
  private readonly callbacks: CityEngineCallbacks;

  private renderer!: THREE.WebGLRenderer;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private sky!: SkySystem;
  private terrain!: TerrainSystem;
  private chunks!: ChunkManager;
  private boundaryOverlay: BoundaryOverlay | null = null;
  private camCtrl!: CameraController;
  private projection!: GeoProjection;
  private elevation!: ElevationSampler;
  private manifest!: CityManifest;
  private boundary: BoundaryData | null = null;
  private satellite: SatelliteGround | null = null;
  private shadowEpoch = -1;
  private shadowChunks = -1;
  private envBuiltAt = 0;
  private dprScale = 1;
  private frameAvg = 16;
  private adaptAt = 0;

  private selectionHighlight: THREE.LineSegments | null = null;
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointerNDC = new THREE.Vector2();

  private timeOfDay = 15.8; // Crisp late-afternoon golden sun over Ganja
  private quality: QualityPreset = 'balanced';
  private rafId = 0;
  private lastFrameTime = performance.now();
  private fpsAccum = 0;
  private fpsFrames = 0;
  private currentFps = 60;
  private lastTelemetryTime = 0;
  private disposed = false;

  // Initial scenic focus overlooking historic central Ganja (Heydar Aliyev Sq, Karvansaray, Shah Abbas Mosque, Xan bagi)
  private initialFocus = { x: 2033, z: -658 };

  private readonly onResizeBound = () => this.handleResize();
  private readonly onClickBound = (e: PointerEvent) => this.handlePointerUp(e);
  private readonly onKeyBound = (e: KeyboardEvent) => this.handleShortcut(e);

  constructor(container: HTMLElement, callbacks: CityEngineCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
  }

  async init(): Promise<void> {
    try {
      // Copernicus GLO-30 (30 m, cleaned) is the default ground; ?terrain=original keeps the older SRTM grid.
      const wantsOriginal = new URLSearchParams(window.location.search).get('terrain') === 'original';
      const [manifestRes, elevRes, boundaryRes, previewRes] = await Promise.all([
        fetch('./data/manifest.json'),
        fetch('./data/elevation.json').catch(() => null),
        fetch('./data/boundary.json').catch(() => null),
        wantsOriginal ? Promise.resolve(null) : fetch('./data/elevation-preview.json').catch(() => null),
      ]);

      if (!manifestRes.ok) {
        throw new Error(`Could not load city manifest (HTTP ${manifestRes.status}). Run "bun run fetch-data".`);
      }

      this.manifest = (await manifestRes.json()) as CityManifest;
      let elevData = elevRes && elevRes.ok ? ((await elevRes.json()) as ElevationGridData) : null;
      const previewData =
        previewRes && previewRes.ok ? ((await previewRes.json()) as ElevationGridData) : null;
      if (previewData && previewData.preview && isValidElevationGrid(previewData)) {
        elevData = previewData;
        this.manifest.elevation = {
          available: true, isReal: true, source: elevData.source, attribution: elevData.attribution,
          baseElevation: elevData.baseElevation, minElevation: elevData.minElevation, maxElevation: elevData.maxElevation,
        };
        this.manifest.originElevation = elevData.baseElevation;
      }
      this.boundary =
        boundaryRes && boundaryRes.ok ? ((await boundaryRes.json()) as BoundaryData) : null;

      this.projection = createProjection(this.manifest.originLat, this.manifest.originLon);
      this.elevation = new ElevationSampler(elevData);
      this.satellite = await loadSatelliteGround().catch(() => null);
      if (this.satellite) {
        const m = this.satellite.meta;
        this.manifest.satellite = { source: m.source, credit: m.credit, licence: m.licence, licenceUrl: m.licenceUrl, acquired: m.acquired, note: m.note };
      }

      const options=new URLSearchParams(location.search);
      if(options.get('district')==='east')this.initialFocus={x:7750,z:1750};
      this.setupRenderer();
      this.setupScene();
      this.applyQuality('balanced');

      this.camCtrl.setViewImmediate(this.initialFocus.x, this.initialFocus.z, ...(options.get("district")==="east" ? [540,32,34] : [350,36,47]));
      this.sky.update(this.timeOfDay, this.camCtrl.getFocusPoint());
      this.sky.buildEnvironment(this.renderer);
      this.renderer.shadowMap.needsUpdate = true;
      this.envBuiltAt = performance.now();

      // Pre-schedule initial ring around starting vista immediately
      this.chunks.update(this.initialFocus.x, this.initialFocus.z, 3);

      window.addEventListener('resize', this.onResizeBound);
      window.addEventListener('keydown', this.onKeyBound);
      this.renderer.domElement.addEventListener('pointerup', this.onClickBound);

      this.callbacks.onReady(this.manifest, this.boundary);
      this.lastFrameTime = performance.now();
      this.animate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onError(msg);
    }
  }

  private pins:Array<{link:HTMLAnchorElement,point:THREE.Vector3}>=[]
  private makePins(){
    this.pins.forEach(p=>p.link.remove())
    const labels:Record<string,string>={bus_stop:"Dayanacaq",tree:"Ağac",traffic_signals:"İşıqfor",crossing:"Keçid",drinking_water:"İçməli su",street_lamp:"Küçə lampası",bench:"Oturacaq",waste_basket:"Zibil qutusu"}
    this.pins=(this.manifest.points??[]).map(({x,z,id,kind})=>{
      const link=document.createElement('a')
      link.textContent=labels[kind]
      link.href='https://www.openstreetmap.org/node/'+id
      link.title='OSM · '+id
      link.target='_blank';link.rel='noopener'
      link.className='osm-pin';link.hidden=true
      this.container.append(link)
      return {link,point:new THREE.Vector3(x,this.elevation.sampleLocalY(x,z)+1,z)}
    })
  }
  private showPins(){
    const taken:THREE.Vector3[]=[]
    const w=this.container.clientWidth,h=this.container.clientHeight
    for(const {link,point} of this.pins){
      link.hidden=true
      if(point.distanceToSquared(this.camera.position)>900**2)continue
      const p=point.clone().project(this.camera)
      if(Math.abs(p.z)>1||Math.abs(p.y)>.82||Math.abs(p.x)>.9)continue
      p.x=(p.x+1)*w/2;p.y=(1-p.y)*h/2
      if(taken.some(q=>Math.abs(q.x-p.x)<90&&Math.abs(q.y-p.y)<35))continue
      taken.push(p)
      link.hidden=false;link.style.left=p.x+'px';link.style.top=p.y+'px'
    }
  }
  async refreshMap(){
    if(!this.boundary)throw Error('Boundary unavailable')
    for(const host of ['overpass-api.de','overpass.kumi.systems']){
      try{
        const response=await fetch('https://'+host+'/api/interpreter?data='+encodeURIComponent(query),{cache:'no-store',signal:AbortSignal.timeout(50000)})
        if(!response.ok)continue
        const data=await response.json()
        const {manifest,chunks}=compileMap(data,this.boundary,this.manifest.elevation)
        if(Date.parse(manifest.stats.fetchedAt)<Date.parse(this.manifest.stats.fetchedAt))continue
        const next=new ChunkManager(manifest,this.elevation,chunks)
        this.clearSelection()
        this.scene.remove(this.chunks.group);this.chunks.dispose()
        Object.assign(this.manifest,manifest)
        this.chunks=next;this.scene.add(next.group)
        this.applyQuality(this.quality);this.makePins()
        this.callbacks.onReady(this.manifest,this.boundary)
        return
      }catch(e){console.warn(host,e)}
    }
    throw Error('No current snapshot')
  }
  private setupRenderer(): void {
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      stencil: false,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // The sun, its shadow centre and the loaded chunks change far less often than the camera moves.
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    this.renderer.setSize(this.container.clientWidth, this.container.clientHeight);
    this.container.appendChild(this.renderer.domElement);
  }

  private setupScene(): void {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#c8d9e8');
    this.scene.fog = new THREE.FogExp2('#d8e2ec', 0.00028);

    const aspect = Math.max(1, this.container.clientWidth) / Math.max(1, this.container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(48, aspect, 1.0, 58000);

    this.sky = createSkySystem(this.scene);
    this.terrain = createTerrain(this.elevation, this.projection, this.satellite);
    this.scene.add(this.terrain.group);

    this.chunks = new ChunkManager(this.manifest, this.elevation);
    this.scene.add(this.chunks.group);
    this.makePins()


    if (this.boundary) {
      this.boundaryOverlay = createBoundaryOverlay(this.boundary, this.elevation);
      this.scene.add(this.boundaryOverlay.group);
    }

    this.camCtrl = new CameraController(this.camera, this.renderer.domElement, this.elevation);
  }

  private handleResize(): void {
    if (this.disposed) return;
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  private handleShortcut(e: KeyboardEvent): void {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (e.code === 'KeyR') {
      this.resetView();
    } else if (e.code === 'Tab') {
      e.preventDefault();
      this.setCameraMode(this.camCtrl.getMode() === 'orbit' ? 'explore' : 'orbit');
    } else if (e.code === 'Escape') {
      this.clearSelection();
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    if (e.button !== 0 || this.camCtrl.wasDrag()) return;
    if (this.camCtrl.getMode() === 'explore') return;

    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointerNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.pointerNDC, this.camera);
    const pickables = this.chunks.getPickableMeshes();
    const hits = this.raycaster.intersectObjects(pickables, false);

    if (hits.length === 0) {
      this.clearSelection();
      return;
    }

    const hit = hits[0];
    const { chunkKey, part } = hit.object.userData as {
      chunkKey?: string;
      part?: 'wall' | 'roof';
    };
    if (!chunkKey || !part || hit.faceIndex === undefined || hit.faceIndex === null) {
      this.clearSelection();
      return;
    }

    const info = this.chunks.lookupBuilding(chunkKey, part, hit.faceIndex);
    if (!info) {
      this.clearSelection();
      return;
    }

    this.highlightBuilding(info.building, info.baseY, info.topY);
    this.callbacks.onBuildingSelect(info.building);
  }

  private highlightBuilding(b: BuildingData, baseY: number, topY: number): void {
    this.clearSelection(false);
    const ring = b.ring;
    const n = Math.floor(ring.length / 2);
    if (n < 3) return;

    const verts: number[] = [];
    const y0 = baseY + 0.15;
    const y1 = topY + 0.25;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const x0 = ring[i * 2];
      const z0 = ring[i * 2 + 1];
      const x1 = ring[j * 2];
      const z1 = ring[j * 2 + 1];
      // Bottom perimeter
      verts.push(x0, y0, z0, x1, y0, z1);
      // Top perimeter
      verts.push(x0, y1, z0, x1, y1, z1);
      // Vertical corner edge
      verts.push(x0, y0, z0, x0, y1, z0);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    const mat = new THREE.LineBasicMaterial({
      color: '#ffbe4f',
      transparent: true,
      opacity: 0.95,
      depthTest: true,
    });
    this.selectionHighlight = new THREE.LineSegments(geo, mat);
    this.scene.add(this.selectionHighlight);
  }

  clearSelection(notify = true): void {
    if (this.selectionHighlight) {
      this.scene.remove(this.selectionHighlight);
      this.selectionHighlight.geometry.dispose();
      (this.selectionHighlight.material as THREE.Material).dispose();
      this.selectionHighlight = null;
    }
    if (notify) this.callbacks.onBuildingSelect(null);
  }

  setTimeOfDay(hours: number): void {
    this.timeOfDay = Math.max(5.5, Math.min(19.5, hours));
    this.renderer.shadowMap.needsUpdate = true;
  }

  setCameraMode(mode: CameraMode): void {
    this.camCtrl.setMode(mode);
  }

  resetView(): void {
    this.clearSelection();
    this.camCtrl.setViewImmediate(this.initialFocus.x, this.initialFocus.z, 350,36,47);
  }

  teleportToLandmark(lm: LandmarkData): void {
    this.clearSelection();
    this.camCtrl.flyTo(lm.x, lm.z, lm.recommendedDistance, 1.05);
  }

  flyToWorld(x: number, z: number, distance = 420): void {
    this.clearSelection();
    this.camCtrl.flyTo(x, z, distance, 1.15);
  }

  setBoundaryVisible(visible: boolean): void {
    this.boundaryOverlay?.setVisible(visible);
  }

  applyQuality(preset: QualityPreset): void {
    this.quality = preset;
    const dpr = window.devicePixelRatio || 1;
    if (preset === 'low') {
      this.renderer.setPixelRatio(1);
      this.renderer.shadowMap.enabled = false;
      this.sky.sunLight.castShadow = false;
      this.chunks.setQuality(2, false);
      if (this.scene.fog instanceof THREE.FogExp2) this.scene.fog.density = 0.00046;
    } else if (preset === 'balanced') {
      this.renderer.setPixelRatio(Math.min(dpr, 1.5));
      this.renderer.shadowMap.enabled = true;
      this.sky.sunLight.castShadow = true;
      this.sky.sunLight.shadow.mapSize.set(2048, 2048);
      this.sky.sunLight.shadow.map?.dispose();
      this.sky.sunLight.shadow.map = null;
      this.chunks.setQuality(3, true);
      if (this.scene.fog instanceof THREE.FogExp2) this.scene.fog.density = 0.00028;
    } else {
      this.renderer.setPixelRatio(Math.min(dpr, 2));
      this.renderer.shadowMap.enabled = true;
      this.sky.sunLight.castShadow = true;
      this.sky.sunLight.shadow.mapSize.set(3072, 3072);
      this.sky.sunLight.shadow.map?.dispose();
      this.sky.sunLight.shadow.map = null;
      this.chunks.setQuality(5, true);
      if (this.scene.fog instanceof THREE.FogExp2) this.scene.fog.density = 0.0002;
    }
    this.dprScale = 1;
    this.renderer.shadowMap.needsUpdate = true;
    this.handleResize();
  }

  /** Scales render resolution only; the pixel cap per quality preset is never exceeded. */
  private applyDprScale(): void {
    const cap = this.quality === 'low' ? 1 : this.quality === 'balanced' ? 1.5 : 2;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, cap) * this.dprScale);
    this.handleResize();
  }

  getQuality(): QualityPreset {
    return this.quality;
  }

  private animate = (): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.animate);

    const now = performance.now();
    const elapsed = Math.max(.001,(now-this.lastFrameTime)/1000);
    const dt = Math.min(.05,elapsed);
    this.lastFrameTime = now;

    this.camCtrl.update(dt);
    const focus = this.camCtrl.getFocusPoint();

    // Progressive chunk loading (1-2 builds/frame)
    const maxBuilds = this.quality === 'high' ? 3 : 2;
    this.chunks.update(focus.x, focus.z, maxBuilds);

    this.sky.update(this.timeOfDay, focus);
    if (this.sky.environmentStale() && this.quality !== 'low' && now - this.envBuiltAt > 350) {
      this.sky.buildEnvironment(this.renderer);
      this.envBuiltAt = now;
    }
    const chunkStats = this.chunks.getStats();
    const epoch = this.sky.shadowEpoch();
    if (epoch !== this.shadowEpoch || chunkStats.loadedChunks !== this.shadowChunks) {
      this.shadowEpoch = epoch;
      this.shadowChunks = chunkStats.loadedChunks;
      this.renderer.shadowMap.needsUpdate = true;
    }
    this.renderer.render(this.scene, this.camera);

    // Adaptive resolution: give up pixels before giving up 60 fps. Skipped under automation
    // so screenshots and benchmarks stay comparable.
    this.frameAvg = this.frameAvg * 0.92 + elapsed * 8000 * 0.08;
    if (!navigator.webdriver && this.quality !== 'low' && now > this.adaptAt && now > 6000) {
      if (this.frameAvg > 20.8 && this.dprScale > 0.72) { this.dprScale = Math.max(0.72, this.dprScale - 0.12); this.applyDprScale(); this.adaptAt = now + 2500; }
      else if (this.frameAvg < 17.2 && this.dprScale < 1) { this.dprScale = Math.min(1, this.dprScale + 0.06); this.applyDprScale(); this.adaptAt = now + 4000; }
    }
    this.showPins()

    // FPS tracking
    this.fpsAccum += elapsed;
    this.fpsFrames++;
    if (this.fpsAccum >= 0.4) {
      this.currentFps = Math.round(this.fpsFrames / this.fpsAccum);
      this.fpsAccum = 0;
      this.fpsFrames = 0;
    }

    if (now - this.lastTelemetryTime > 160) {
      this.lastTelemetryTime = now;
      const cStats = chunkStats;
      const [lat, lon] = this.projection.xzToLatLon(focus.x, focus.z);
      const groundASL = this.elevation.sampleASL(focus.x, focus.z);
      const camGroundY = this.elevation.sampleLocalY(this.camera.position.x, this.camera.position.z);

      this.callbacks.onTelemetry({
        fps: this.currentFps,
        drawCalls: this.renderer.info.render.calls,
        triangles: this.renderer.info.render.triangles,
        loadedChunks: cStats.loadedChunks,
        availableChunks: cStats.availableChunks,
        queuedChunks: cStats.queuedChunks,
        loadedBuildings: cStats.loadedBuildings,
        loadedTrees: cStats.loadedTrees,
        lat,
        lon,
        worldX: focus.x,
        worldZ: focus.z,
        elevationASL: groundASL,
        cameraAltitude: Math.max(0, this.camera.position.y - camGroundY),
        headingDeg: this.camCtrl.getHeadingDegrees(),
        mode: this.camCtrl.getMode(),
        loadedChunkKeys: this.chunks.getLoadedChunkKeys(),
      });
    }
  };

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.onResizeBound);
    window.removeEventListener('keydown', this.onKeyBound);
    this.renderer.domElement.removeEventListener('pointerup', this.onClickBound);
    this.clearSelection(false);
    this.camCtrl.dispose();
    this.chunks.dispose();
    this.boundaryOverlay?.dispose();
    this.terrain.dispose();
    this.sky.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
