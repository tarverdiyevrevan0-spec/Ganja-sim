import type { BoundaryData, BuildingData, CityManifest, LandmarkData } from '../geo/types';
import type { CameraMode } from '../scene/cameraController';
import type { EngineTelemetry, QualityPreset } from '../scene/cityEngine';
import { CityMinimap } from './minimap';

export interface HudActions {
  onRefresh():Promise<void>;
  onModeChange(mode: CameraMode): void;
  onTimeChange(hours: number): void;
  onQualityChange(q: QualityPreset): void;
  onResetView(): void;
  onSelectLandmark(lm: LandmarkData): void;
  onMinimapNavigate(x: number, z: number): void;
  onBoundaryToggle(visible: boolean): void;
  onCloseInspector(): void;
}

function formatTime(hours: number): string {
  const h = Math.floor(hours);
  const m = Math.round((hours - h) * 60);
  const hh = String(h).padStart(2, '0');
  const mm = String(m === 60 ? 0 : m).padStart(2, '0');
  return `${hh}:${mm}`;
}

function compassLabel(deg: number): string {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return dirs[Math.round(deg / 45) % 8];
}

export class HudUI {
  private stamp=""
  private status="Saxlanmış xəritə"
  private readonly loadingEl: HTMLDivElement;
  private readonly loadingSub: HTMLDivElement;
  private readonly statsEl: HTMLDivElement;
  private readonly hintEl: HTMLDivElement;
  private readonly attribEl: HTMLDivElement;
  private readonly orbitBtn: HTMLButtonElement;
  private readonly exploreBtn: HTMLButtonElement;
  private readonly panelEl: HTMLDivElement;
  private readonly landmarkSelect: HTMLSelectElement;
  private readonly dataNoteEl: HTMLDivElement;
  private readonly qualityBtns: Record<QualityPreset, HTMLButtonElement>;
  private readonly inspectorEl: HTMLDivElement;
  private readonly inspTitle: HTMLDivElement;
  private readonly inspGrid: HTMLDivElement;
  private readonly inspBadge: HTMLSpanElement;

  private readonly rootEl: HTMLElement;
  private readonly actions: HudActions;
  private minimap: CityMinimap | null = null;
  private landmarks: LandmarkData[] = [];

  constructor(root: HTMLElement, actions: HudActions) {
    this.rootEl = root;
    this.actions = actions;
    // Loading overlay
    this.loadingEl = document.createElement('div');
    this.loadingEl.className = 'loading-overlay';
    this.loadingEl.innerHTML = `
      <div class="loading-title">GANJA 1:1</div>
      <div class="loading-sub" id="loading-sub">Loading city geometry &amp; terrain…</div>
      <div class="loading-bar"></div>
    `;
    this.loadingSub = this.loadingEl.querySelector('#loading-sub')!;
    root.appendChild(this.loadingEl);

    // Top-left brand + live stats
    const tl = document.createElement('div');
    tl.className = 'hud-tl';
    tl.innerHTML = `
      <div class="glass brand-card">
        <div class="brand-dot"></div>
        <div>
          <div class="brand-name">GANJA 1:1</div>
          <div class="brand-sub">Azerbaijan · OpenStreetMap 3D</div>
        </div>
      </div>
      <div class="glass stats-chip" id="stats-chip">Initializing…</div>
    `;
    this.statsEl = tl.querySelector('#stats-chip')!;
    root.appendChild(tl);

    // Top-right toolbar + collapsible controls
    const tr = document.createElement('div');
    tr.className = 'hud-tr';

    const toolbar = document.createElement('div');
    toolbar.className = 'glass toolbar';

    this.orbitBtn = document.createElement('button');
    this.orbitBtn.className = 'btn active';
    this.orbitBtn.textContent = 'Orbit';
    this.orbitBtn.onclick = () => actions.onModeChange('orbit');

    this.exploreBtn = document.createElement('button');
    this.exploreBtn.className = 'btn';
    this.exploreBtn.textContent = 'Explore';
    this.exploreBtn.onclick = () => actions.onModeChange('explore');

    const resetBtn = document.createElement('button');
    resetBtn.className = 'btn';
    resetBtn.textContent = 'Reset';
    resetBtn.title = 'Reset camera to central Ganja (R)';
    resetBtn.onclick = () => actions.onResetView();

    const menuBtn = document.createElement('button');
    menuBtn.className = 'btn';
    menuBtn.textContent = 'Controls';
    menuBtn.onclick = () => {
      this.panelEl.classList.toggle('collapsed');
      menuBtn.classList.toggle('active');
    };

    const refresh=document.createElement('button')
    refresh.className='btn'
    refresh.textContent='OSM-i yenilə'
    refresh.onclick=async()=>{
      if(refresh.disabled)return
      refresh.disabled=true
      this.status='Sorğu gedir…'
      try{await actions.onRefresh();this.status='Serverdən yoxlanıldı'}
      catch{this.status='Bağlantı alınmadı · əvvəlki xəritə'}
      finally{refresh.disabled=false}
    }
    toolbar.append(refresh)
    toolbar.append(this.orbitBtn, this.exploreBtn, resetBtn, menuBtn);
    tr.appendChild(toolbar);

    this.panelEl = document.createElement('div');
    this.panelEl.className = 'glass controls-panel collapsed';
    this.panelEl.innerHTML = `
      <div class="ctrl-row">
        <div class="ctrl-label"><span>Time of Day</span><span id="time-val">15:48</span></div>
        <input type="range" class="slider" id="time-slider" min="6" max="19" step="0.1" value="15.8" />
      </div>
      <div class="ctrl-row">
        <div class="ctrl-label"><span>Landmarks (OSM)</span><span>Teleport</span></div>
        <select class="select" id="landmark-select">
          <option value="">Jump to location…</option>
        </select>
      </div>
      <div class="ctrl-row">
        <div class="ctrl-label"><span>Graphics Quality</span><span>MacBook Air</span></div>
        <div class="seg">
          <button class="btn" data-q="low">Low</button>
          <button class="btn active" data-q="balanced">Balanced</button>
          <button class="btn" data-q="high">High</button>
        </div>
      </div>
      <div class="ctrl-row">
        <div class="ctrl-label"><span>Terrain dataset</span><span>Reloads view</span></div>
        <div class="seg">
          <button class="btn" id="terrain-original">SRTM 90 m</button>
          <button class="btn" id="terrain-preview">GLO-30 30 m</button>
        </div>
      </div>
      <label class="toggle-row">
        <span>Show City Boundary (r3764556)</span>
        <input type="checkbox" id="boundary-toggle" checked />
      </label>
      <label class="toggle-row"><span>10 dəqiqədən bir yenilə</span><input id="sync" type="checkbox" checked></label>
      <small>Mavi sahə · hündürlük məlum deyil. Yol enləri sxematikdir.</small>
      <button class="btn" id="east">East Ganja</button>
      <div class="data-note" id="data-note"></div>
    `;

    const timeSlider = this.panelEl.querySelector('#time-slider') as HTMLInputElement;
    const timeVal = this.panelEl.querySelector('#time-val') as HTMLSpanElement;
    timeSlider.oninput = () => {
      const val = parseFloat(timeSlider.value);
      timeVal.textContent = formatTime(val);
      actions.onTimeChange(val);
    };

    this.landmarkSelect = this.panelEl.querySelector('#landmark-select') as HTMLSelectElement;
    this.landmarkSelect.onchange = () => {
      const idx = parseInt(this.landmarkSelect.value, 10);
      if (Number.isFinite(idx) && this.landmarks[idx]) {
        actions.onSelectLandmark(this.landmarks[idx]);
      }
      this.landmarkSelect.value = '';
    };

    this.qualityBtns = {
      low: this.panelEl.querySelector('[data-q="low"]') as HTMLButtonElement,
      balanced: this.panelEl.querySelector('[data-q="balanced"]') as HTMLButtonElement,
      high: this.panelEl.querySelector('[data-q="high"]') as HTMLButtonElement,
    };

    (['low', 'balanced', 'high'] as QualityPreset[]).forEach((q) => {
      this.qualityBtns[q].onclick = () => {
        Object.values(this.qualityBtns).forEach((b) => b.classList.remove('active'));
        this.qualityBtns[q].classList.add('active');
        actions.onQualityChange(q);
      };
    });

    window.setInterval(()=>{if(!document.hidden && this.panelEl.querySelector<HTMLInputElement>("#sync")?.checked)refresh.click()},600000)
    this.panelEl.querySelector<HTMLButtonElement>('#east')!.onclick=()=>actions.onMinimapNavigate(7750,1750);
    // GLO-30 terrain is the default; the SRTM grid stays available through ?terrain=original.
    const originalOn = new URLSearchParams(window.location.search).get('terrain') === 'original';
    const previewOn = !originalOn;
    const original = this.panelEl.querySelector<HTMLButtonElement>('#terrain-original')!;
    const preview = this.panelEl.querySelector<HTMLButtonElement>('#terrain-preview')!;
    original.classList.toggle('active', originalOn);
    preview.classList.toggle('active', previewOn);
    const switchTerrain = (usePreview: boolean) => {
      if (usePreview === previewOn) return;
      const url = new URL(window.location.href);
      if (usePreview) url.searchParams.delete('terrain');
      else url.searchParams.set('terrain', 'original');
      window.location.assign(url.toString());
    };
    original.onclick = () => switchTerrain(false);
    preview.onclick = () => switchTerrain(true);
    this.dataNoteEl = this.panelEl.querySelector('#data-note') as HTMLDivElement;
    const boundaryToggle = this.panelEl.querySelector('#boundary-toggle') as HTMLInputElement;
    boundaryToggle.onchange = () => actions.onBoundaryToggle(boundaryToggle.checked);
    tr.appendChild(this.panelEl);
    root.appendChild(tr);

    // Selected building inspector
    this.inspectorEl = document.createElement('div');
    this.inspectorEl.className = 'glass inspector hidden';
    this.inspectorEl.innerHTML = `
      <div class="insp-head">
        <div class="insp-title" id="insp-title">Building</div>
        <button class="insp-close" id="insp-close" title="Close (Esc)">×</button>
      </div>
      <div class="insp-grid" id="insp-grid"></div>
      <span class="src-badge" id="insp-badge"></span>
    `;
    this.inspTitle = this.inspectorEl.querySelector('#insp-title')!;
    this.inspGrid = this.inspectorEl.querySelector('#insp-grid')!;
    this.inspBadge = this.inspectorEl.querySelector('#insp-badge')!;
    this.inspectorEl.querySelector('#insp-close')!.addEventListener('click', () => {
      actions.onCloseInspector();
    });
    root.appendChild(this.inspectorEl);

    // Bottom flex row (hint + mandatory OSM attribution — never overlaps)
    const bottomBar = document.createElement('div');
    bottomBar.className = 'hud-bottom';

    this.hintEl = document.createElement('div');
    this.hintEl.className = 'glass hud-bl';
    this.hintEl.textContent = 'Drag orbit · Right pan · Scroll zoom · WASD · Click · Tab explore';

    this.attribEl = document.createElement('div');
    this.attribEl.className = 'glass hud-br';
    this.attribEl.innerHTML = `Map data © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>`;

    bottomBar.append(this.hintEl, this.attribEl);
    root.appendChild(bottomBar);
  }

  onReady(manifest: CityManifest, boundary: BoundaryData | null): void {
    this.landmarks = manifest.landmarks;
    this.stamp=new Date(manifest.stats.fetchedAt).toLocaleString("az-AZ",{timeZone:"Asia/Baku"})
    this.landmarkSelect.innerHTML = `<option value="">Jump to location…</option>`;
    manifest.landmarks.forEach((lm, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      const star = lm.hasCustomModel ? '★ ' : '';
      opt.textContent = `${star}${lm.name} (${lm.category})`;
      this.landmarkSelect.appendChild(opt);
    });

    if (boundary && !this.minimap) {
      this.minimap = new CityMinimap(boundary, manifest, (x, z) =>
        this.actions.onMinimapNavigate(x, z)
      );
      this.rootEl.appendChild(this.minimap.element);
    }

    const pctReal = manifest.stats.totalBuildings
      ? Math.round(
          ((manifest.stats.buildingsWithOsmHeight + manifest.stats.buildingsWithOsmLevels) /
            manifest.stats.totalBuildings) *
            100
        )
      : 0;

    this.dataNoteEl.innerHTML = `
      <strong>${manifest.boundaryAreaKm2.toFixed(1)} km²</strong> (${manifest.boundaryRelationId}) · <strong>100%</strong> queried<br/>
      <strong>${manifest.stats.totalBuildings.toLocaleString()}</strong> OSM bldgs ·
      <strong>${manifest.stats.totalRoads.toLocaleString()}</strong> roads ·
      <strong>${manifest.stats.totalRailways}</strong> rail<br/>
      <strong>${manifest.stats.totalParks}</strong> parks ·
      <strong>${manifest.stats.totalAeroways}</strong> aeroway ·
      <strong>${manifest.stats.totalLandmarks}</strong> landmarks<br/>
      Heights: <strong>${pctReal}%</strong> from OSM tags, ${100 - pctReal}% <em>estimated</em><br/>
      Terrain: ${
        manifest.elevation.isReal
          ? `<strong>${manifest.elevation.source.includes('preview') ? 'GLO-30 preview' : 'SRTM DEM'}</strong> (${Math.round(manifest.elevation.minElevation)}–${Math.round(manifest.elevation.maxElevation)}m)`
          : 'Flat fallback'
      }${
        manifest.satellite
          ? `<br/>Ground imagery: <strong>Sentinel-2 cloudless ${manifest.satellite.acquired}</strong> (EOX, CC BY 4.0) · historic composite, not live`
          : ''
      }<br/><span style="opacity:.72">Buildings &amp; roads: OSM snapshot ${this.stamp}. Unmapped areas are left empty — nothing is generated.</span>
    `;

    if (manifest.elevation.isReal) {
      const sat = manifest.satellite;
      this.attribEl.innerHTML = `Map data © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a> (ODbL) · ${manifest.elevation.attribution}${
        sat
          ? ` · Imagery: ${sat.credit}, ${sat.source} (<a href="${sat.licenceUrl}" target="_blank" rel="noopener noreferrer">${sat.licence.replace(' International', '')}</a>)`
          : ''
      }`;
    }

    setTimeout(() => {
      this.loadingEl.classList.add('hidden');
    }, 350);
  }

  onError(message: string): void {
    this.loadingSub.textContent = `Error: ${message}`;
    this.loadingSub.style.color = '#ff9a8b';
  }

  updateTelemetry(t: EngineTelemetry): void {
    const isOrbit = t.mode === 'orbit';
    this.orbitBtn.classList.toggle('active', isOrbit);
    this.exploreBtn.classList.toggle('active', !isOrbit);

    this.hintEl.textContent = isOrbit
      ? 'Drag orbit · Right pan · Scroll zoom · WASD · Click · Tab explore'
      : 'Drag look · WASD fly · Space/C altitude · Shift sprint · Tab orbit';

    this.statsEl.innerHTML = `
      <div class="stats-row">OSM · ${this.stamp} Bakı</div><div class="stats-row">${this.status}</div>
      <div class="stats-row">
        <span><strong>${t.fps}</strong> FPS</span>
        <span class="sep">·</span>
        <span><strong>${t.loadedChunks}</strong>/${t.availableChunks} chunks</span>
      </div>
      <div class="stats-row">
        <span>${t.lat.toFixed(4)}°N ${t.lon.toFixed(4)}°E</span>
        <span class="sep">·</span>
        <span>${compassLabel(t.headingDeg)} · ${Math.round(t.elevationASL)}m</span>
      </div>
    `;

    this.minimap?.update({
      x: t.worldX,
      z: t.worldZ,
      headingDeg: t.headingDeg,
      loadedChunkKeys: t.loadedChunkKeys,
    });
  }

  showBuilding(b: BuildingData | null): void {
    if (!b) {
      this.inspectorEl.classList.add('hidden');
      return;
    }

    this.inspTitle.textContent = b.name || (b.buildingType !== 'yes' ? `Building (${b.buildingType})` : 'OSM Building');

    const rows: Array<[string, string]> = [
      ['Type', b.buildingType],
      ["Height",b.heightSource==="estimated"?"—":b.height.toFixed(1)+" m"],
    ];
    if (b.levels !== undefined) rows.push(['Levels', String(b.levels)]);
    if (b.address) rows.push(['Address', b.address]);
    rows.push(["OSM ID",b.id]);this.inspGrid.replaceChildren()
    for(const row of rows)row.forEach((v,i)=>{const el=document.createElement("div");el.className=i?"insp-v":"insp-k";el.textContent=v;this.inspGrid.append(el)})
    const a=document.createElement("a");a.href="https://www.openstreetmap.org/"+(b.id.startsWith("r")?"relation/":"way/")+b.id.slice(1).split("_")[0];a.target="_blank";a.rel="noopener";a.textContent="OSM-də bax";a.style.color="#9be6ff";this.inspGrid.append(a)

    this.inspBadge.className = 'src-badge';
    if (b.heightSource === 'osm-height') {
      this.inspBadge.classList.add('real');
      this.inspBadge.textContent = 'Real OSM height tag';
    } else if (b.heightSource === 'osm-levels') {
      this.inspBadge.classList.add('levels');
      this.inspBadge.textContent = 'Derived from OSM building:levels';
    } else {
      this.inspBadge.classList.add('est');
      this.inspBadge.textContent="Yalnız kontur · hündürlük məlum deyil";
    }

    this.inspectorEl.classList.remove('hidden');
  }
}
