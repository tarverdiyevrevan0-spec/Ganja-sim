import * as THREE from 'three';
import { ElevationSampler } from '../geo/elevation';
import type { BoundaryData } from '../geo/types';

export interface BoundaryOverlay {
  group: THREE.Group;
  setVisible(visible: boolean): void;
  dispose(): void;
}

/**
 * Renders the verified OpenStreetMap administrative boundary polygon of
 * Ganja City (r3764556) draped over the real SRTM terrain.
 */
export function createBoundaryOverlay(
  boundary: BoundaryData,
  elevation: ElevationSampler
): BoundaryOverlay {
  const group = new THREE.Group();
  group.name = 'city_boundary';

  const geos: THREE.BufferGeometry[] = [];
  const mat = new THREE.LineBasicMaterial({
    color: '#e8a852',
    transparent: true,
    opacity: 0.72,
  });

  const rings = [...boundary.outerRingsXZ, ...boundary.innerRingsXZ];
  for (const ring of rings) {
    const pts: THREE.Vector3[] = [];
    const n = Math.floor(ring.length / 2);
    for (let i = 0; i < n; i++) {
      const x0 = ring[i * 2];
      const z0 = ring[i * 2 + 1];
      const x1 = ring[((i + 1) % n) * 2];
      const z1 = ring[((i + 1) % n) * 2 + 1];
      const segLen = Math.hypot(x1 - x0, z1 - z0);
      const steps = Math.max(1, Math.min(20, Math.ceil(segLen / 200)));
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        const x = x0 + (x1 - x0) * t;
        const z = z0 + (z1 - z0) * t;
        pts.push(new THREE.Vector3(x, elevation.sampleLocalY(x, z) + 3.5, z));
      }
    }
    if (pts.length >= 2) {
      pts.push(pts[0].clone());
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      geos.push(geo);
      group.add(new THREE.Line(geo, mat));
    }
  }

  return {
    group,
    setVisible(visible: boolean) {
      group.visible = visible;
    },
    dispose() {
      for (const g of geos) g.dispose();
      mat.dispose();
    },
  };
}
