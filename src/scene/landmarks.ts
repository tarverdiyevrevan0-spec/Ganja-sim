import * as THREE from 'three';
import { ElevationSampler } from '../geo/elevation';
import type { LandmarkData } from '../geo/types';

export interface LandmarkSystem {
  group: THREE.Group;
  dispose(): void;
}

/**
 * Generates individually detailed architectural 3D models for iconic real
 * Ganja landmarks strictly at their verified OpenStreetMap coordinates.
 *
 * NOTE: These decorative silhouettes sit on top of or replace generic boxes
 * strictly where OSM verifies the exact landmark location.
 */
export function buildLandmarkModels(
  landmarks: LandmarkData[],
  elevation: ElevationSampler
): LandmarkSystem {
  const group = new THREE.Group();
  group.name = 'custom_landmarks';

  const geos: THREE.BufferGeometry[] = [];
  const mats: THREE.Material[] = [];

  const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => {
    geos.push(g);
    return g;
  };
  const trackMat = <T extends THREE.Material>(m: T): T => {
    mats.push(m);
    return m;
  };

  const redBrick = trackMat(new THREE.MeshStandardMaterial({ color: '#b46b50', roughness: 0.85 }));
  const warmStone = trackMat(new THREE.MeshStandardMaterial({ color: '#dfd2bc', roughness: 0.82 }));
  const darkBrick = trackMat(new THREE.MeshStandardMaterial({ color: '#864835', roughness: 0.88 }));
  const tealDome = trackMat(new THREE.MeshStandardMaterial({ color: '#397b77', roughness: 0.34, metalness: 0.3, envMapIntensity: 1.25 }));
  const goldAccent = trackMat(new THREE.MeshStandardMaterial({ color: '#d7a94e', roughness: 0.24, metalness: 0.8, envMapIntensity: 1.5 }));
  const copperRoof = trackMat(new THREE.MeshStandardMaterial({ color: '#5b7268', roughness: 0.44, metalness: 0.4, envMapIntensity: 1.15 }));
  const nizamiGranite = trackMat(new THREE.MeshStandardMaterial({ color: '#9c453c', roughness: 0.62, metalness: 0.08 }));
  const darkGlass = trackMat(new THREE.MeshStandardMaterial({ color: '#3b4e5c', roughness: 0.16, metalness: 0.55, envMapIntensity: 1.5 }));

  const addMesh = (
    parent: THREE.Group,
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    x: number,
    y: number,
    z: number,
    cast = true
  ) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.castShadow = cast;
    m.receiveShadow = true;
    parent.add(m);
    return m;
  };

  const builtTypes = new Set<string>();

  for (const lm of landmarks) {
    if (!lm.hasCustomModel || !lm.modelType) continue;
    if (builtTypes.has(lm.modelType)) continue;
    builtTypes.add(lm.modelType);

    const g = new THREE.Group();
    const gy = elevation.sampleLocalY(lm.x, lm.z);
    g.position.set(lm.x, gy, lm.z);
    g.name = `landmark_${lm.modelType}`;

    if (lm.modelType === 'shah_abbas') {
      // Şah Abbas (Juma) Mosque — iconic Safavid red-brick mosque, ribbed turquoise dome & twin minarets
      addMesh(g, trackGeo(new THREE.BoxGeometry(24, 9.5, 22)), redBrick, 0, 4.75, 0);
      // Entrance portal (pishtaq)
      addMesh(g, trackGeo(new THREE.BoxGeometry(9.5, 13.5, 4.2)), darkBrick, 0, 6.75, 11.2);
      addMesh(g, trackGeo(new THREE.BoxGeometry(4.8, 8.2, 1.2)), darkGlass, 0, 4.1, 13.0, false);
      // Octagonal drum
      addMesh(g, trackGeo(new THREE.CylinderGeometry(7.2, 7.8, 4.8, 8)), warmStone, 0, 11.6, 0);
      // Main turquoise dome
      const dome = addMesh(
        g,
        trackGeo(new THREE.SphereGeometry(7.1, 20, 14, 0, Math.PI * 2, 0, Math.PI * 0.56)),
        tealDome,
        0,
        13.6,
        0
      );
      dome.scale.set(1, 1.18, 1);
      // Finial spire
      addMesh(g, trackGeo(new THREE.CylinderGeometry(0.18, 0.25, 3.6, 8)), goldAccent, 0, 23.0, 0);
      addMesh(g, trackGeo(new THREE.SphereGeometry(0.55, 10, 8)), goldAccent, 0, 22.8, 0);
      // Twin flanking brick minarets with balconies (şərəfə) & turquoise conical caps
      for (const side of [-1, 1]) {
        const mx = side * 13.2;
        const mz = 9.5;
        addMesh(g, trackGeo(new THREE.BoxGeometry(3.4, 4.5, 3.4)), darkBrick, mx, 2.25, mz);
        addMesh(g, trackGeo(new THREE.CylinderGeometry(1.15, 1.65, 21, 12)), redBrick, mx, 14.5, mz);
        addMesh(g, trackGeo(new THREE.CylinderGeometry(1.75, 1.4, 1.6, 12)), warmStone, mx, 24.4, mz);
        addMesh(g, trackGeo(new THREE.CylinderGeometry(0.95, 1.12, 3.2, 12)), redBrick, mx, 26.6, mz);
        addMesh(g, trackGeo(new THREE.ConeGeometry(1.12, 4.4, 12)), tealDome, mx, 30.2, mz);
        addMesh(g, trackGeo(new THREE.CylinderGeometry(0.08, 0.12, 1.8, 6)), goldAccent, mx, 33.1, mz);
      }
      group.add(g);
    } else if (lm.modelType === 'alexander_nevski') {
      // Alexander Nevski Church — warm limestone/brick cross plan with central golden onion dome & corner turrets
      addMesh(g, trackGeo(new THREE.BoxGeometry(18, 10.5, 11)), redBrick, 0, 5.25, 0);
      addMesh(g, trackGeo(new THREE.BoxGeometry(11, 10.5, 18)), redBrick, 0, 5.25, 0);
      // White stone cornice bands
      addMesh(g, trackGeo(new THREE.BoxGeometry(18.6, 1.1, 11.6)), warmStone, 0, 10.6, 0);
      addMesh(g, trackGeo(new THREE.BoxGeometry(11.6, 1.1, 18.6)), warmStone, 0, 10.6, 0);
      // Central drum + gilded dome
      addMesh(g, trackGeo(new THREE.CylinderGeometry(3.8, 4.2, 6.2, 12)), warmStone, 0, 13.8, 0);
      const mainDome = addMesh(g, trackGeo(new THREE.SphereGeometry(4.0, 16, 12)), goldAccent, 0, 17.8, 0);
      mainDome.scale.set(0.96, 1.18, 0.96);
      addMesh(g, trackGeo(new THREE.ConeGeometry(1.4, 3.6, 10)), goldAccent, 0, 22.8, 0);
      // 4 corner cupolas
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          addMesh(g, trackGeo(new THREE.CylinderGeometry(1.3, 1.45, 3.8, 8)), warmStone, sx * 5.8, 12.6, sz * 5.8);
          addMesh(g, trackGeo(new THREE.SphereGeometry(1.45, 10, 8)), copperRoof, sx * 5.8, 15.0, sz * 5.8);
          addMesh(g, trackGeo(new THREE.ConeGeometry(0.5, 1.6, 8)), goldAccent, sx * 5.8, 16.9, sz * 5.8);
        }
      }
      group.add(g);
    } else if (lm.modelType === 'huseyniyye') {
      // Hüseyniyyə Mosque — red brick hall, arched portal, fluted dome & slender twin turrets
      addMesh(g, trackGeo(new THREE.BoxGeometry(19, 8.2, 16)), redBrick, 0, 4.1, 0);
      addMesh(g, trackGeo(new THREE.BoxGeometry(7.2, 11.2, 3.4)), darkBrick, 0, 5.6, 8.4);
      addMesh(g, trackGeo(new THREE.CylinderGeometry(4.6, 5.1, 3.4, 12)), warmStone, 0, 9.6, 0);
      addMesh(
        g,
        trackGeo(new THREE.SphereGeometry(4.5, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.55)),
        copperRoof,
        0,
        11.2,
        0
      );
      addMesh(g, trackGeo(new THREE.CylinderGeometry(0.12, 0.16, 2.2, 6)), goldAccent, 0, 16.4, 0);
      for (const side of [-1, 1]) {
        addMesh(g, trackGeo(new THREE.CylinderGeometry(0.85, 1.15, 15.5, 10)), redBrick, side * 9.8, 8.2, 6.2);
        addMesh(g, trackGeo(new THREE.ConeGeometry(0.92, 3.2, 10)), copperRoof, side * 9.8, 17.4, 6.2);
      }
      group.add(g);
    } else if (lm.modelType === 'nizami_mausoleum') {
      // Iconic Nizami Ganjavi Mausoleum — soaring faceted deep-red granite monument tower (~22m)
      addMesh(g, trackGeo(new THREE.BoxGeometry(30, 1.6, 30)), warmStone, 0, 0.8, 0);
      addMesh(g, trackGeo(new THREE.BoxGeometry(22, 1.4, 22)), warmStone, 0, 2.2, 0);
      addMesh(g, trackGeo(new THREE.CylinderGeometry(7.6, 8.2, 2.2, 8)), darkBrick, 0, 3.9, 0);
      addMesh(g, trackGeo(new THREE.CylinderGeometry(4.4, 5.6, 19.5, 16)), nizamiGranite, 0, 14.5, 0);
      addMesh(g, trackGeo(new THREE.CylinderGeometry(5.0, 4.6, 2.1, 16)), warmStone, 0, 24.4, 0);
      addMesh(g, trackGeo(new THREE.ConeGeometry(4.2, 3.6, 16)), goldAccent, 0, 27.1, 0);
      group.add(g);
    } else if (lm.modelType === 'karvansaray') {
      // Historic Shah Abbas Caravanserai — fortified brick courtyard wings
      const h = 7.4;
      addMesh(g, trackGeo(new THREE.BoxGeometry(44, h, 8)), redBrick, 0, h / 2, 18);
      addMesh(g, trackGeo(new THREE.BoxGeometry(44, h, 8)), redBrick, 0, h / 2, -18);
      addMesh(g, trackGeo(new THREE.BoxGeometry(8, h, 44)), redBrick, 18, h / 2, 0);
      addMesh(g, trackGeo(new THREE.BoxGeometry(8, h, 44)), redBrick, -18, h / 2, 0);
      // Corner turret accents
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          addMesh(g, trackGeo(new THREE.CylinderGeometry(2.6, 2.9, h + 1.4, 10)), darkBrick, sx * 21.5, (h + 1.4) / 2, sz * 21.5);
        }
      }
      group.add(g);
    }
    // Note: Ganja Railway Station keeps its real textured OSM building footprint (way)
    // rather than placing a separate generic cupola block on top of the rail tracks.
  }

  return {
    group,
    dispose() {
      for (const g of geos) g.dispose();
      for (const m of mats) m.dispose();
    },
  };
}
