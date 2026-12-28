import {readFileSync} from 'node:fs';
import {LaneGraph} from '../tools/ganja-geo/runtime/laneGraph';
import {TrafficSim} from '../tools/ganja-geo/runtime/trafficSim';
const file=readFileSync('public/data/road_graph.bin');
const graph=new LaneGraph(file.buffer.slice(file.byteOffset,file.byteOffset+file.byteLength));
for(const size of [150,300,500]){
 let seed=11;
 const sim=new TrafficSim(graph,size,()=> (seed=seed*48271%2147483647)/2147483647,-45,-390,Math.max(550,Math.sqrt(size/150)*600));
 let peak=0,stopped=0; const start=performance.now();
 for(let i=0;i<12000;i++){sim.step();if(i%20===0){peak=Math.max(peak,sim.active);if(sim.wait.some(w=>w>120))stopped++}}
 console.log(JSON.stringify({lanes:graph.laneCount,size,radius:sim.radius,seconds:600,peak,secondsWithWaitOver120:stopped,msPerStep:(performance.now()-start)/12000,rssMB:process.memoryUsage().rss/1e6,...sim.stats}));
}
