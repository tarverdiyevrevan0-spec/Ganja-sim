import * as T from 'three'
const cube=new T.BoxGeometry()
const stone=new T.MeshStandardMaterial({roughness:.83})
export class Detail {
  transforms:T.Matrix4[]=[]
  colors:T.Color[]=[]
  box(x:number,y:number,z:number,w:number,h:number,d:number,angle:number,color:number){
    this.transforms.push(new T.Matrix4().makeRotationY(angle).scale(new T.Vector3(w,h,d)).setPosition(x,y,z))
    this.colors.push(new T.Color(color))
  }
  finish(group:T.Group){
    if(!this.colors.length)return
    const m=new T.InstancedMesh(cube,stone,this.colors.length)
    this.transforms.forEach((v,i)=>{m.setMatrixAt(i,v);m.setColorAt(i,this.colors[i])})
    m.castShadow=m.receiveShadow=true
    group.add(m)
    this.transforms=[];this.colors=[]
    return m
  }
  facade(r:number[],bottom:number,top:number,seed:number){
    const floors=Math.max(1,Math.round((top-bottom)/3.2)),step=(top-bottom)/floors
    for(let i=0;i<r.length;i+=2){
      const x=r[i],z=r[i+1],dx=r[(i+2)%r.length]-x,dz=r[(i+3)%r.length]-z,L=Math.hypot(dx,dz)
      if(L<3)continue
      const a=-Math.atan2(dz,dx),u=dx/L,v=dz/L
      const add=(t:number,y:number,n:number,w:number,h:number,d:number,c:number)=>this.box(x+t*u+n*v,y,z+t*v-n*u,w,h,d,a,c)
      add(L/2,top,.02,L+.36,.32,.5,0xebe0c9)
      add(L/2,bottom+.12,0,L,1.15,.32,0x837769)
      if(L<8)continue
      const bays=Math.round(L/3.25)
      const entry=(Math.floor(bays/2)+.5)*L/bays
      add(entry,bottom+1.27,.14,2,2.8,.18,0x273743)
      add(entry,bottom+2.77,.55,2.6,.18,1.35,seed%2?0x145455:0x994431)
      if(floors<2 || floors>14)continue
      for(let j=seed%3;j<bays;j+=4){
        const t=(j+.5)*L/bays
        for(let k=1;k<floors;k++){
          const y=bottom+step*k
          add(t,y,.51,2.85,.2,1.34,0xe6d9bf)
          add(t,y+.54,1.12,2.82,.9,.09,0x55646a)
          add(t,y+1,1.12,2.9,.08,.16,0x30383a)
          for(const side of [-1,1])add(t+side*1.37,y+.53,.55,.1,.93,1.14,0xbeb6a3)
        }
      }
    }
  }
}
