import * as T from 'three';
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {LaneGraph} from '../../tools/ganja-geo/runtime/laneGraph';
import {TrafficSim} from '../../tools/ganja-geo/runtime/trafficSim';
import type {ElevationSampler} from '../geo/elevation';

function vehicle(paint:number) {
  const parts:T.BufferGeometry[]=[];
  function box(x:number,y:number,z:number,w:number,h:number,d:number,color:number) {
    const g=new T.BoxGeometry(w,h,d).translate(x,y,z);
    const c=new T.Color(color),rgb=new Float32Array(g.attributes.position.count*3);
    for(let i=0;i<rgb.length;i+=3)c.toArray(rgb,i);
    g.setAttribute('color',new T.BufferAttribute(rgb,3));parts.push(g);
  }
  box(0,.65,0,4.35,.76,1.79,paint);
  box(-.15,1.18,0,2.45,.56,1.58,0x253949);
  box(-.15,1.48,0,2.06,.09,1.55,paint);
  for(const s of [-1,1]){
    box(2.18,.76,s*.62,.06,.22,.39,0xfff1be);
    box(-2.18,.79,s*.62,.06,.23,.4,0xc32720);
    box(-.25,1.22,s*.8,.1,.51,.04,paint);
    for(const x of [-1.37,1.37])box(x,.34,s*.82,.67,.64,.22,0x202328);
  }
  const g=mergeGeometries(parts);parts.forEach(p=>p.dispose());return g;
}

export class Traffic {
  readonly group=new T.Group();
  private readonly material=new T.MeshStandardMaterial({vertexColors:true,roughness:.55});
  private readonly cars=[0xd8d8cf,0x303b46,0xabb5bf,0xa3392d,0xe8e7e1,0x406286].map(paint=>{
    const m=new T.InstancedMesh(vehicle(paint),this.material,150);
    m.count=0;m.frustumCulled=false;m.castShadow=true;m.instanceMatrix.setUsage(T.DynamicDrawUsage);
    this.group.add(m);return m;
  });
  private sim:TrafficSim;
  private elapsed=0;
  private pose=new T.Object3D();
  private point=new Float32Array(4);
  constructor(private graph:LaneGraph, private terrain:ElevationSampler,x:number,z:number){
    this.sim=new TrafficSim(graph,150,Math.random,x,-z,600);
  }
  update(dt:number,x:number,z:number){
    if(Math.hypot(this.sim.x-x,this.sim.y+z)>350)this.sim=new TrafficSim(this.graph,150,Math.random,x,-z,600);
    const s=this.sim;
    s.x=x;s.y=-z;this.elapsed+=dt;
    while(this.elapsed>=.05){s.step();this.elapsed-=.05}
    this.cars.forEach(m=>m.count=0);
    for(let i=0;i<s.count;i++){
      const link=s.link[i];if(link<0)continue;
      this.graph.sample(link,s.s[i]+s.v[i]*this.elapsed,this.point);
      const [east,north,,yaw]=this.point;
      const y=this.terrain.sampleLocalY(east,-north);
      const ahead=this.terrain.sampleLocalY(east+Math.cos(yaw),-north-Math.sin(yaw));
      this.pose.position.set(east,y+.55,-north);
      this.pose.rotation.set(0,yaw,Math.atan(ahead-y),'YXZ');this.pose.updateMatrix();
      const mesh=this.cars[i%this.cars.length];mesh.setMatrixAt(mesh.count++,this.pose.matrix);
    }
    this.cars.forEach(m=>m.instanceMatrix.needsUpdate=true);
    return s.active;
  }
  dispose(){this.cars.forEach(m=>{m.geometry.dispose();m.dispose()});this.material.dispose()}
}
