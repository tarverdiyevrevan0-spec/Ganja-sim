import * as THREE from 'three';
import type { ElevationGridData } from '../geo/types';
import { createGroundTexture } from './textures';
import type { TerrainSystem } from './terrain';
import type { GeoProjection } from '../geo/projection';
import { applySatelliteUV, type SatelliteGround } from './imagery';

/** Grid vertices and triangle orientation match ElevationSampler's preview mode.
 * Meshes share edge heights and normals; tile-level culling reduces visible work.
 */
export function createPreviewTerrain(data: ElevationGridData, projection: GeoProjection, satellite: SatelliteGround | null = null): TerrainSystem {
  const group = new THREE.Group();
  group.name = 'terrain-preview';
  const texture = satellite ? null : createGroundTexture();
  if (texture) texture.repeat.set(160, 130);
  const material = new THREE.MeshStandardMaterial({
    map: satellite ? satellite.texture : texture,
    vertexColors: !satellite,
    roughness: 0.97,
    envMapIntensity: 0.35,
  });
  const meshes: THREE.Mesh[] = [];
  const dx = (data.maxX - data.minX) / (data.cols - 1);
  const dz = (data.maxZ - data.minZ) / (data.rows - 1);
  const yAt = (c: number, r: number) => data.heights[r * data.cols + c] - data.baseElevation;
  const normal = new THREE.Vector3();
  const color = new THREE.Color();
  const tileSize = 64;
  for (let row = 0; row < data.rows - 1; row += tileSize) {
    for (let col = 0; col < data.cols - 1; col += tileSize) {
      const w = Math.min(tileSize, data.cols - 1 - col);
      const h = Math.min(tileSize, data.rows - 1 - row);
      const count = (w + 1) * (h + 1);
      const pos = new Float32Array(count * 3), normals = new Float32Array(count * 3);
      const colors = new Float32Array(count * 3), uv = new Float32Array(count * 2);
      const indices = new Uint16Array(w * h * 6);
      // Coordinates are tile-local to reduce GPU float errors at city edges.
      const ox = data.minX + col * dx, oz = data.minZ + row * dz;
      let i = 0;
      for (let r = 0; r <= h; r++) {
        for (let c = 0; c <= w; c++, i++) {
          const gc = col + c, gr = row + r;
          const x = data.minX + gc * dx, z = data.minZ + gr * dz, y = yAt(gc, gr);
          pos.set([c * dx, y, r * dz], i * 3);
          const l = Math.max(0, gc - 1), right = Math.min(data.cols - 1, gc + 1);
          const top = Math.max(0, gr - 1), bottom = Math.min(data.rows - 1, gr + 1);
          normal.set(-(yAt(right, gr) - yAt(l, gr)) / ((right-l)*dx), 1,
            -(yAt(gc, bottom) - yAt(gc, top)) / ((bottom-top)*dz)).normalize();
          normals.set([normal.x, normal.y, normal.z], i * 3);
          const urban = Math.max(0, Math.min(1, (Math.hypot(x,z-400)-3200)/5200));
          const tint = Math.max(-.05,Math.min(.08,y/1400));
          color.setRGB(.77+urban*.04+tint*.3,.74+urban*.04+tint*.25,.66-urban*.03+tint*.08);
          color.offsetHSL(0,0,Math.sin(x*.0018)*Math.cos(z*.0017)*.028+Math.sin((x+z)*.0065)*.012);
          colors.set([color.r,color.g,color.b],i*3);
          uv.set([gc/(data.cols-1),1-gr/(data.rows-1)],i*2);
        }
      }
      let j=0;
      for (let r=0;r<h;r++) for(let c=0;c<w;c++) {
        const a=r*(w+1)+c,b=a+1,d=a+w+1,e=d+1;
        indices.set([a,d,b,b,d,e],j);j+=6;
      }
      const geometry=new THREE.BufferGeometry();
      geometry.setAttribute('position',new THREE.BufferAttribute(pos,3));
      geometry.setAttribute('normal',new THREE.BufferAttribute(normals,3));
      geometry.setAttribute('color',new THREE.BufferAttribute(colors,3));
      geometry.setAttribute('uv',new THREE.BufferAttribute(uv,2));
      if (satellite) applySatelliteUV(geometry, satellite, projection, ox, oz);
      geometry.setIndex(new THREE.BufferAttribute(indices,1));
      geometry.computeBoundingSphere();
      const mesh=new THREE.Mesh(geometry,material);
      mesh.position.set(ox,0,oz);
      mesh.receiveShadow=true;
      group.add(mesh);
      meshes.push(mesh);
    }
  }
  return { group, groundMesh: meshes[0], dispose() { for(const mesh of meshes) mesh.geometry.dispose(); material.dispose();texture?.dispose(); } };
}
