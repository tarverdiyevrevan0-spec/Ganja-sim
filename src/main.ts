import './ui/styles.css';
import { CityEngine } from './scene/cityEngine';
import { HudUI } from './ui/hud';

const app = document.getElementById('app')!;
const viewport = document.createElement('div');
viewport.className = 'viewport';
app.appendChild(viewport);

let engine: CityEngine;

const hud = new HudUI(app, {
  onRefresh:()=>engine.refreshMap(),
  onModeChange: (mode) => engine.setCameraMode(mode),
  onTimeChange: (hours) => engine.setTimeOfDay(hours),
  onQualityChange: (q) => engine.applyQuality(q),
  onResetView: () => engine.resetView(),
  onSelectLandmark: (lm) => engine.teleportToLandmark(lm),
  onMinimapNavigate: (x, z) => engine.flyToWorld(x, z),
  onBoundaryToggle: (visible) => engine.setBoundaryVisible(visible),
  onCloseInspector: () => engine.clearSelection(),
});

engine = new CityEngine(viewport, {
  onReady: (manifest, boundary) => hud.onReady(manifest, boundary),
  onTelemetry: (t) => hud.updateTelemetry(t),
  onBuildingSelect: (b) => hud.showBuilding(b),
  onError: (msg) => hud.onError(msg),
});

void engine.init();

// Read-only handle for automated visual tests and the browser console.
(window as unknown as { __ganja?: CityEngine }).__ganja = engine;

window.addEventListener('beforeunload', () => {
  engine.dispose();
});
