/** node soak.mjs road_graph.bin [seed] : loads the graph, measures it, then drives up to 150 cars in four districts for 30 simulated minutes. */
import { readFileSync } from "node:fs";
import { LaneGraph } from "./laneGraph";
import { TrafficSim } from "./trafficSim";

const file = readFileSync(process.argv[2]);
const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
let seed = Number(process.argv[3] ?? 7);
const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const pct = (a: number[], p: number) => a.sort((x, y) => x - y)[Math.floor((a.length - 1) * p)];

const t0 = performance.now(), g = new LaneGraph(buffer), decode = performance.now() - t0;
const bytes = [g.points, g.length, g.speed, g.pointAt, g.conflictAt, g.conflictIds].reduce((n, a) => n + a.byteLength, buffer.byteLength);
console.log(`decode ${decode.toFixed(0)} ms, ${g.laneCount} lanes, ${g.linkCount - g.laneCount} connectors, ${(bytes / 1e6).toFixed(1)} MB in typed arrays`);

const open = [...Array(g.laneCount).keys()].filter((l) => g.speed[l] > 0), times: number[] = [];
let none = 0;
for (let i = 0; i < 300; i++) {
  const t = performance.now();
  if (!g.route(open[(random() * open.length) | 0], open[(random() * open.length) | 0])) none++;
  times.push(performance.now() - t);
}
console.log(`route: median ${pct(times, .5).toFixed(1)} ms, p95 ${pct(times, .95).toFixed(1)} ms, no route ${none}/300`);

let bad = none;
for (const [name, x, y] of [["centre", 0, 0], ["north-east", 1500, 1500], ["south", 0, -2500], ["west", -2500, 300]] as const) {
  const sim = new TrafficSim(g, 150, random, x, y), cost: number[] = [];
  let speed = 0, stuck = 0;
  for (let k = 0; k < 36000; k++) {
    const t = performance.now(); sim.step(); cost.push(performance.now() - t);
    if (k % 200 === 0) speed += sim.v.reduce((a, b, i) => a + (sim.link[i] < 0 ? 0 : b), 0) / sim.active;
  }
  for (const w of sim.wait) stuck += +(w > 120);
  bad += stuck + sim.stats.overlaps + sim.stats.crossings;
  console.log(`${name}: ${sim.active} cars, step median ${pct(cost, .5).toFixed(3)} ms p99 ${pct(cost, .99).toFixed(3)} ms, mean ${(speed / 180 * 3.6).toFixed(0)} km/h, ` +
    `longest wait ${sim.stats.maxWait.toFixed(0)} s, stuck ${stuck}, overlaps ${sim.stats.overlaps}, junction conflicts ${sim.stats.crossings}, left bubble ${sim.stats.respawns}`);
}
process.exit(bad ? 1 : 0);
