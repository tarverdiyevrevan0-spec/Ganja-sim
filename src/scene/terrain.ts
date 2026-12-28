import * as THREE from 'three';
import { ElevationSampler } from '../geo/elevation';
import { createGroundTexture } from './textures';
import { createPreviewTerrain } from './previewTerrain';
import type { GeoProjection } from '../geo/projection';
import { applySatelliteUV, type SatelliteGround } from './imagery';

export interface TerrainSystem {
  group: THREE.Group;
  groundMesh: THREE.Mesh;
  dispose(): void;
}

/**
 * Builds the continuous ground terrain mesh sampled from real DEM
 * elevation data covering the ENTIRE 181.81 km² Ganja City administrative area
 * plus surrounding foothills margin and seamless horizon skirt.
 */
export function createTerrain(elevation: ElevationSampler, projection: GeoProjection, satellite: SatelliteGround | null = null): TerrainSystem {
  if (elevation.previewGrid) return createPreviewTerrain(elevation.previewGrid, projection, satellite);
  const group = new THREE.Group();
  group.name = 'terrain';

  const coreSpanX = 27000;
  const coreSpanZ = 22500;
  const offsetX = 1650; // centered around r3764556 [-9227..12537]
  const offsetZ = 425;  // centered around r3764556 [-8086..8939]
  const segX = 128;
  const segZ = 108;

  const geo = new THREE.PlaneGeometry(coreSpanX, coreSpanZ, segX, segZ);
  geo.rotateX(-Math.PI / 2);
  geo.translate(offsetX, 0, offsetZ);

  const pos = geo.attributes.position as THREE.BufferAttribute;
  const colors = new Float32Array(pos.count * 3);
  const c = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const y = elevation.sampleLocalY(x, z);
    pos.setY(i, y);

    // Subtle geographic coloring matching Ganja's urban plain & Lesser Caucasus foothills
    const dist = Math.hypot(x, z - 400);
    const urbanT = Math.max(0, Math.min(1, (dist - 3200) / 5200));
    const heightTint = Math.max(-0.05, Math.min(0.08, y / 1400));
    c.setRGB(
      0.38 + urbanT * 0.04 + heightTint * 0.3,
      0.44 + urbanT * 0.04 + heightTint * 0.25,
      0.24 - urbanT * 0.03 + heightTint * 0.08
    );

    const wave =
      Math.sin(x * 0.0018) * Math.cos(z * 0.0017) * 0.028 +
      Math.sin((x + z) * 0.0065) * 0.012;
    c.offsetHSL(0, 0, wave);

    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  // Real ground imagery when the prepared mosaic is available, otherwise the procedural texture.
  const groundTex = satellite ? null : createGroundTexture();
  if (groundTex) groundTex.repeat.set(160, 130);
  if (satellite) applySatelliteUV(geo, satellite, projection);
  const mat = new THREE.MeshStandardMaterial({
    map: satellite ? satellite.texture : groundTex,
    vertexColors: !satellite,
    roughness: 0.97,
    metalness: 0.0,
    envMapIntensity: 0.35,
  });

  const groundMesh = new THREE.Mesh(geo, mat);
  groundMesh.receiveShadow = true;
  groundMesh.castShadow = false;
  group.add(groundMesh);

  // Seamless distant horizon ring overlapping core edge
  const skirtGeo = new THREE.RingGeometry(11800, 34000, 72, 1);
  skirtGeo.rotateX(-Math.PI / 2);
  skirtGeo.translate(offsetX, 0, offsetZ);
  const skirtPos = skirtGeo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < skirtPos.count; i++) {
    const x = skirtPos.getX(i);
    const z = skirtPos.getZ(i);
    const r = Math.hypot(x - offsetX, z - offsetZ);
    const edgeY = elevation.sampleLocalY(
      Math.max(-11700, Math.min(15000, x)),
      Math.max(-10500, Math.min(11400, z))
    );
    const fade = Math.max(0, Math.min(1, (r - 12500) / 18000));
    const innerDrop = r < 12300 ? -4.0 : -0.4;
    skirtPos.setY(i, edgeY + innerDrop + fade * 25);
  }
  skirtGeo.computeVertexNormals();
  const skirtMat = new THREE.MeshStandardMaterial({
    color: satellite ? '#a79d86' : '#c2b9a4',
    roughness: 1.0,
    metalness: 0.0,
  });
  const skirt = new THREE.Mesh(skirtGeo, skirtMat);
  skirt.receiveShadow = false;
  group.add(skirt);

  return {
    group,
    groundMesh,
    dispose() {
      geo.dispose();
      mat.dispose();
      groundTex?.dispose();
      skirtGeo.dispose();
      skirtMat.dispose();
    },
  };
}
