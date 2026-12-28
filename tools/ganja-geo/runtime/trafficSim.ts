import type { LaneGraph } from "./laneGraph";

const LEN = 4.5, GAP = 2, HEADWAY = 1.4, ACC = 1.6, DEC = 2.2, HARD = 8, LOOK = 70, ROOM = LEN + GAP;
const GREEN = 28, AMBER = 3, ALL_RED = 2, HALF = GREEN + AMBER + ALL_RED;
const STORE = 10;   // a lane shorter than this cannot hold a waiting car: cross it together with the junction

/**
 * Ambient traffic in a bubble. IDM car following; junctions by reservation: a car claims its whole path
 * through the junction, up to a lane where it can stand, or waits at the line. Fixed 20 Hz step.
 */
export class TrafficSim {
  readonly link: Int32Array; readonly s: Float32Array; readonly v: Float32Array; readonly wait: Float32Array;
  private readonly plan: number[][];                       // connectors ahead of each vehicle
  private readonly claimed: Uint8Array;                    // how many entries of plan are reserved
  private readonly on = new Map<number, number[]>();       // link -> vehicles, front first
  private readonly coming = new Map<number, number>();     // connector -> nearest vehicle heading for it
  private readonly claims = new Map<number, number>();     // connector -> cars holding it
  private readonly inbound = new Map<number, number>();    // lane -> cars that will enter it
  private readonly pos = new Float32Array(4);
  private lanes: number[] = [];
  private capacity = 0;
  private surveyed = -1;
  time = 0;
  readonly stats = { overlaps: 0, crossings: 0, respawns: 0, maxWait: 0 };

  constructor(readonly g: LaneGraph, readonly count: number, private readonly random: () => number,
              public x: number, public y: number, readonly radius = 500) {
    this.link = new Int32Array(count).fill(-1); this.s = new Float32Array(count); this.v = new Float32Array(count);
    this.wait = new Float32Array(count); this.claimed = new Uint8Array(count);
    this.plan = Array.from({ length: count }, () => []);
    for (let i = 0; i < count; i++) this.spawn(i, 0);
  }
  /** Refresh once a second: nearby lanes, and how many cars they can carry (one per 200 m of lane). */
  private survey() {
    this.lanes = this.g.lanesNear(this.x, this.y, this.radius);
    this.capacity = this.lanes.reduce((m, l) => m + this.g.length[l], 0) / 200;
    this.surveyed = this.time;
  }
  get active() { return this.link.reduce((n, l) => n + +(l >= 0), 0); }

  /** Place on a free stretch. Pass minDist > 0 while playing, so nothing appears in view. */
  private spawn(i: number, minDist: number) {
    if (this.time - this.surveyed >= 1) this.survey();
    const lanes = this.lanes, p = this.pos;
    if (this.active >= this.capacity) return;
    for (let t = 0; t < 40; t++) {
      const l = lanes[(this.random() * lanes.length) | 0], len = this.g.length[l];
      if (len < 25 || this.inbound.get(l)) continue;
      const s = 6 + this.random() * (len - 18);
      this.g.sample(l, s, p);
      const d = Math.hypot(p[0] - this.x, p[1] - this.y);
      if (d < minDist || d > this.radius) continue;
      // Never in front of a car that already holds a junction: it could not use or give up its claim.
      if ((this.on.get(l) ?? []).some((o) => Math.abs(this.s[o] - s) < LEN + 15 || (this.claimed[o] && this.s[o] < s))) continue;
      this.link[i] = l; this.s[i] = s; this.v[i] = Math.min(4, this.g.speed[l] * .5); this.wait[i] = 0;
      this.plan[i].length = 0; this.claimed[i] = 0;
      this.insert(l, i); this.extend(i);
      return;
    }
  }
  private insert(l: number, i: number) {
    const q = this.on.get(l);
    if (!q) { this.on.set(l, [i]); return; }
    let k = q.length;
    while (k && this.s[q[k - 1]] < this.s[i]) k--;
    q.splice(k, 0, i);
  }
  private remove(l: number, i: number) {
    const q = this.on.get(l)!; q.splice(q.indexOf(i), 1);
    if (!q.length) this.on.delete(l);
  }
  private add(m: Map<number, number>, k: number, n: number) {
    const v = (m.get(k) ?? 0) + n;
    if (v) m.set(k, v); else m.delete(k);
  }
  private despawn(i: number) {
    const { connTo } = this.g.a, L = this.g.laneCount;
    if (this.link[i] >= L) { const c = this.link[i] - L; this.release(c); this.add(this.inbound, connTo[c], -1); }
    for (let k = 0; k < this.claimed[i]; k++) { this.add(this.claims, this.plan[i][k], -1); this.add(this.inbound, connTo[this.plan[i][k]], -1); }
    this.remove(this.link[i], i); this.link[i] = -1; this.stats.respawns++;
  }
  private release(c: number) { this.add(this.claims, c, -1); }

  private pick(lane: number): number {
    const { exitAt, exitIds, connTo, connTurn } = this.g.a;
    let total = 0, pick = -1;
    for (let k = exitAt[lane]; k < exitAt[lane + 1]; k++) {
      const c = exitIds[k];
      if (!this.g.speed[connTo[c]]) continue;
      const w = [6, 2, 2, .2][connTurn[c]] * this.g.speed[connTo[c]];
      if (this.random() * (total += w) < w) pick = c;
    }
    return pick;
  }
  /** Keep the plan long enough to reach a lane with standing room. */
  private extend(i: number) {
    for (let t = 0; t < 6; t++) {
      this.plan[i].length = 0;
      if (this.tryPlan(i) !== this.link[i]) return;      // a loop back to our own lane would wait for itself
    }
  }
  private tryPlan(i: number): number {
    const { connTo } = this.g.a, plan = this.plan[i];
    let lane = plan.length ? connTo[plan[plan.length - 1]] : this.link[i] < this.g.laneCount ? this.link[i] : connTo[this.link[i] - this.g.laneCount];
    while (plan.length < 8 && (!plan.length || this.g.length[lane] < STORE)) {
      const c = this.pick(lane);
      if (c < 0) break;
      plan.push(c); lane = connTo[c];
    }
    return plan.length ? lane : -1;
  }

  /** Try to reserve the path through the junction. left = metres to the stop line. */
  private claim(i: number, left: number): boolean {
    const g = this.g, { connPhase, connTo, connJunction, yieldAt, yieldIds } = g.a, plan = this.plan[i], v = this.v[i];
    const first = plan[0];
    if (connPhase[first] !== 255) {
      const t = (this.time + connJunction[first] * 7) % (2 * HALF), into = t % HALF;
      if ((t < HALF ? 0 : 1) !== connPhase[first] || into > GREEN + AMBER) return false;
      if (into > GREEN && left > (v * v) / (2 * DEC)) return false;
    }
    const target = connTo[plan[plan.length - 1]], q = this.on.get(target), last = q?.[q.length - 1];
    const free = last === undefined ? g.length[target] + GAP : this.s[last] - LEN + this.v[last] * 1.5;
    if (free - (this.inbound.get(target) ?? 0) * ROOM < ROOM) return false;                      // never block the junction
    const critical = this.wait[i] > 20 ? 2 : 3.5;                                              // drivers get bolder
    for (const c of plan) {
      for (let k = g.conflictAt[c]; k < g.conflictAt[c + 1]; k++) if (this.claims.has(g.conflictIds[k])) return false;
      for (let k = yieldAt[c]; k < yieldAt[c + 1]; k++) {
        const o = this.coming.get(yieldIds[k]);
        if (o === undefined || o === i || this.v[o] < 1) continue;
        if (connPhase[c] !== 255 && connPhase[yieldIds[k]] !== connPhase[c]) continue;
        if ((g.length[this.link[o]] - this.s[o]) / this.v[o] < critical) return false;
      }
      const mid = connTo[c];
      if (mid !== target && (this.on.has(mid) || this.inbound.has(mid))) return false;           // short middle lanes must be empty
    }
    for (const c of plan) { this.add(this.claims, c, 1); this.add(this.inbound, connTo[c], 1); }
    this.claimed[i] = plan.length;
    return true;
  }

  step(dt = .05) {
    const g = this.g, L = g.laneCount, { connTo } = g.a;
    this.time += dt;
    this.coming.clear();
    for (const [l, q] of this.on) if (l < L) {
      const i = q[0], left = g.length[l] - this.s[i], c = this.plan[i][0];
      if (c === undefined || left > LOOK) continue;
      const o = this.coming.get(c);
      if (o === undefined || g.length[this.link[o]] - this.s[o] > left) this.coming.set(c, i);
    }
    const moved: number[] = [];
    for (const [l, q] of this.on) for (let k = 0; k < q.length; k++) {
      const i = q[k], v = this.v[i], left = g.length[l] - this.s[i];
      let gap = Infinity, dv = 0, want = g.speed[l];
      if (k) { gap = this.s[q[k - 1]] - this.s[i] - LEN; dv = v - this.v[q[k - 1]]; if (gap < 0) this.stats.overlaps++; }
      if (left < LOOK && this.plan[i].length + +(l >= L)) {
        if (l < L && !this.claimed[i]) {
          const w = this.wait[i];
          if (!k && w > 30 && Math.floor(w / 10) !== Math.floor((w - dt) / 10)) this.extend(i);   // try another way
          const go = !k && this.claim(i, left);
          if (!go && left + GAP - .3 < gap) { gap = left + GAP - .3; dv = v; }
        }
        if (l >= L || this.claimed[i]) {
          // Walk the reserved path: slow for tight turns, follow whoever is ahead.
          let at = left, link = l, n = 0;
          while (at < LOOK) {
            if (link >= L) link = connTo[link - L];
            else if (n < this.claimed[i]) link = L + this.plan[i][n++];
            else { if (at + GAP - .3 < gap) { gap = at + GAP - .3; dv = v; } break; }
            want = Math.min(want, Math.sqrt(g.speed[link] ** 2 + DEC * 1.2 * at));
            const ahead = this.on.get(link);
            if (ahead && !k) {
              const o = ahead[ahead.length - 1];
              if (at + this.s[o] - LEN < gap) { gap = at + this.s[o] - LEN; dv = v - this.v[o]; }
              break;
            }
            at += g.length[link];
          }
        }
      }
      const star = GAP + Math.max(0, v * HEADWAY + (v * dv) / (2 * Math.sqrt(ACC * DEC)));
      const a = ACC * (1 - (v / want) ** 4 - (star / Math.max(gap, .1)) ** 2);
      this.v[i] = Math.max(0, v + Math.max(-HARD, a) * dt);
      this.s[i] += this.v[i] * dt;
      this.wait[i] = this.v[i] < .2 ? this.wait[i] + dt : 0;
      if (this.wait[i] > this.stats.maxWait) this.stats.maxWait = this.wait[i];
      if (this.s[i] >= g.length[l]) moved.push(i);
    }
    for (const i of moved) {
      const l = this.link[i];
      this.s[i] -= g.length[l];
      if (l < L && !this.claimed[i]) { this.s[i] = g.length[l] - .01; this.v[i] = 0; continue; }  // unreserved: hold at the line
      this.remove(l, i);
      let to: number;
      if (l < L) { to = L + this.plan[i].shift()!; this.claimed[i]--; }
      else { to = connTo[l - L]; this.release(l - L); this.add(this.inbound, to, -1); }
      this.link[i] = to; this.insert(to, i);
      if (to < L) { if (!this.claimed[i]) this.extend(i); }
      else for (let k = g.conflictAt[to - L]; k < g.conflictAt[to - L + 1]; k++) if (this.on.has(L + g.conflictIds[k])) this.stats.crossings++;
    }
    for (let i = 0; i < this.count; i++) {
      if (this.link[i] >= 0) {
        g.sample(this.link[i], this.s[i], this.pos);
        if (Math.hypot(this.pos[0] - this.x, this.pos[1] - this.y) < this.radius * 1.15) continue;
        this.despawn(i);
      }
      this.spawn(i, this.radius * .7);
    }
  }
}
