/** Run with bun, or bundle for Node: npx esbuild scripts/test-terrain-preview.ts --bundle --platform=node --format=esm --outfile=/tmp/test-terrain.mjs && node /tmp/test-terrain.mjs */
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { ElevationSampler, isValidElevationGrid } from '../src/geo/elevation';
import { createPreviewTerrain } from '../src/scene/previewTerrain';
import type { ElevationGridData } from '../src/geo/types';

// Texture construction requires canvas calls but geometry does not require WebGL.
const fakeContext = { fillStyle: '',fillRect(){},beginPath(){},arc(){},fill(){} };
Object.defineProperty(globalThis,'document',{value:{createElement:()=>({width:0,height:0,getContext:()=>fakeContext})}, configurable:true});
const data = JSON.parse(readFileSync('public/data/elevation-preview.json','utf8')) as ElevationGridData;
assert.ok(isValidElevationGrid(data));
assert.ok(!isValidElevationGrid({...data, heights: [1]}));
assert.ok(data.preview);
const sampler=new ElevationSampler(data);
const terrain=createPreviewTerrain(data);
terrain.group.updateMatrixWorld(true);
const dx=(data.maxX-data.minX)/(data.cols-1),dz=(data.maxZ-data.minZ)/(data.rows-1);
const ray = new THREE.Raycaster();
let maxError=0, triCount=0, tiles=0;
for (const mesh of terrain.group.children) {
  if (!(mesh instanceof THREE.Mesh)) continue;
  tiles++;triCount+=mesh.geometry.index.count/3;
}
assert.equal(triCount,(data.cols-1)*(data.rows-1)*2);
let rng=12345;
const rand=()=>((rng=(rng*16807)%2147483647)/2147483647);
const positions: Array<[number,number]>=[];
for(let i=0;i<80;i++)positions.push([data.minX+rand()*(data.maxX-data.minX),data.minZ+rand()*(data.maxZ-data.minZ)]);
for(let k=64;k<data.cols-1;k+=64)positions.push([data.minX+k*dx,data.minZ+200*dz]);
for(let k=64;k<data.rows-1;k+=64)positions.push([data.minX+200*dx,data.minZ+k*dz]);
for(const [x,z] of positions) {
  ray.set(new THREE.Vector3(x,2000,z),new THREE.Vector3(0,-1,0));
  const hits=ray.intersectObject(terrain.group,true);
  assert.ok(hits.length,`No intersection at ${x}, ${z}`);
  maxError=Math.max(maxError,Math.abs(sampler.sampleLocalY(x,z)-hits[0].point.y));
}
assert.ok(maxError<.01,`Mesh/sampler discrepancy: ${maxError}`);
assert.ok(Math.abs(sampler.sampleLocalY(0,0)) < .5);
terrain.dispose();
console.log(JSON.stringify({tiles,triCount,rayTests:positions.length,maxErrorM:maxError,source:data.source},null,2));
