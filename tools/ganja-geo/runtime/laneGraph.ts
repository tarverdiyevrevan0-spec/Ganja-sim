/** Read-only lane graph decoded from road_graph.bin. No Three.js import: runs in a worker or in Node. */
type Typed = Uint8Array | Uint16Array | Uint32Array | Int16Array | Int32Array;
const VIEW = { u1: Uint8Array, u2: Uint16Array, u4: Uint32Array, i2: Int16Array, i4: Int32Array };

export class LaneGraph {
  /** Links 0..laneCount-1 are lanes; laneCount + c is connector c. */
  readonly laneCount: number;
  readonly linkCount: number;
  readonly names: string[];
  readonly length: Float32Array;
  /** Metres: x east, y north, z up, distance along link. Four floats per point. */
  readonly points: Float32Array;
  readonly pointAt: Uint32Array;
  readonly speed: Float32Array;
  readonly a: Record<string, Typed> = {};
  /** Symmetric version of yieldTo: every connector that physically crosses this one. */
  readonly conflictAt: Uint32Array;
  readonly conflictIds: Uint32Array;
  private readonly grid = new Map<number, number[]>();

  constructor(buffer: ArrayBuffer) {
    const head = new DataView(buffer);
    if (head.getUint32(0) !== 0x47524431) throw new Error("not a GRD1 road graph");
    const size = head.getUint32(4, true);
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, size)));
    for (const [key, v] of Object.entries<{ type: keyof typeof VIEW; at: number; bytes: number }>(meta.arrays)) {
      const View = VIEW[v.type];
      this.a[key] = new View(buffer, 8 + size + v.at, v.bytes / View.BYTES_PER_ELEMENT);
    }
    this.laneCount = meta.lanes;
    this.linkCount = meta.lanes + meta.connectors;
    this.names = meta.names;
    const { linkStart, linkCount, delta, linkSpeed, yieldAt, yieldIds } = this.a;
    this.length = new Float32Array(this.linkCount);
    this.speed = Float32Array.from(linkSpeed, (v) => v / 3.6);
    this.pointAt = new Uint32Array(this.linkCount + 1);
    for (let i = 0; i < this.linkCount; i++) this.pointAt[i + 1] = this.pointAt[i] + linkCount[i];
    this.points = new Float32Array(this.pointAt[this.linkCount] * 4);
    for (let i = 0, d = 0, o = 0; i < this.linkCount; i++) {
      let x = linkStart[i * 3], y = linkStart[i * 3 + 1], z = linkStart[i * 3 + 2], s = 0;
      for (let k = 0; k < linkCount[i]; k++) {
        if (k) {
          x += delta[d]; y += delta[d + 1]; z += delta[d + 2];
          s += Math.hypot(delta[d], delta[d + 1]) / 100;
          d += 3;
        }
        this.points.set([x / 100, y / 100, z / 100, s], o);
        o += 4;
      }
      this.length[i] = s;
      if (i < this.laneCount) this.index(i);
    }
    const n = meta.connectors as number;
    const both: number[][] = Array.from({ length: n }, () => []);
    for (let c = 0; c < n; c++)
      for (let k = yieldAt[c]; k < yieldAt[c + 1]; k++) { both[c].push(yieldIds[k]); both[yieldIds[k]].push(c); }
    this.conflictAt = new Uint32Array(n + 1);
    both.forEach((r, c) => (this.conflictAt[c + 1] = this.conflictAt[c] + r.length));
    this.conflictIds = Uint32Array.from(both.flat());
  }

  private index(lane: number) {
    for (let p = this.pointAt[lane]; p < this.pointAt[lane + 1]; p++) {
      const key = this.cell(this.points[p * 4], this.points[p * 4 + 1]);
      const list = this.grid.get(key);
      if (!list) this.grid.set(key, [lane]);
      else if (list[list.length - 1] !== lane) list.push(lane);
    }
  }
  private cell(x: number, y: number) { return (Math.floor(x / 64) + 4096) * 8192 + Math.floor(y / 64) + 4096; }

  /** Routable lanes with a point inside the radius. Used to spawn traffic round the player. */
  lanesNear(x: number, y: number, radius: number): number[] {
    const found = new Set<number>(), n = Math.ceil(radius / 64);
    for (let i = -n; i <= n; i++)
      for (let j = -n; j <= n; j++)
        for (const l of this.grid.get(this.cell(x + i * 64, y + j * 64)) ?? []) if (this.speed[l] > 0) found.add(l);
    return [...found];
  }

  /** Position and heading at distance s. Writes x, y, z, heading (radians, counter-clockwise from east). */
  sample(link: number, s: number, out: Float32Array, at = 0) {
    const P = this.points, last = this.pointAt[link + 1] - 2;
    let p = this.pointAt[link];
    while (p < last && P[(p + 1) * 4 + 3] < s) p++;
    const i = p * 4, d = P[i + 7] - P[i + 3], t = d > 0 ? Math.min(1, Math.max(0, (s - P[i + 3]) / d)) : 0;
    for (let k = 0; k < 3; k++) out[at + k] = P[i + k] + (P[i + 4 + k] - P[i + k]) * t;
    out[at + 3] = Math.atan2(P[i + 5] - P[i + 1], P[i + 4] - P[i]);
  }

  /**
   * Fastest route (A*). Returns connector ids in driving order, or null. If a connector starts from a
   * neighbouring lane, the car must change lane on that edge first (3 s penalty).
   */
  route(from: number, to: number): number[] | null {
    const { exitAt, exitIds, connTo, linkEdge, edgeLane0, edgeLanes } = this.a, P = this.points;
    const gx = P[this.pointAt[to] * 4], gy = P[this.pointAt[to] * 4 + 1];
    const h = (l: number) => { const e = (this.pointAt[l + 1] - 1) * 4; return Math.hypot(P[e] - gx, P[e + 1] - gy) / 25; };
    const cost = new Map<number, number>([[from, 0]]), via = new Map<number, [number, number]>(), done = new Set<number>();
    const heap: [number, number][] = [[h(from), from]];
    const push = (v: [number, number]) => {
      let i = heap.push(v) - 1;
      for (let q; i && heap[(q = (i - 1) >> 1)][0] > v[0]; i = q) heap[i] = heap[q];
      heap[i] = v;
    };
    const pop = () => {
      const top = heap[0], v = heap.pop()!;
      if (heap.length) {
        let i = 0;
        for (let c; (c = 2 * i + 1) < heap.length; i = c) {
          if (c + 1 < heap.length && heap[c + 1][0] < heap[c][0]) c++;
          if (heap[c][0] >= v[0]) break;
          heap[i] = heap[c];
        }
        heap[i] = v;
      }
      return top;
    };
    while (heap.length) {
      const lane = pop()[1];
      if (linkEdge[lane] === linkEdge[to]) {
        const path: number[] = [];
        for (let l = lane; l !== from; ) { const [c, p] = via.get(l)!; path.push(c); l = p; }
        return path.reverse();
      }
      if (done.has(lane)) continue;
      done.add(lane);
      const e = linkEdge[lane], first = edgeLane0[e], last = first + edgeLanes[e];
      for (let from = first; from < last; from++) for (let k = exitAt[from]; k < exitAt[from + 1]; k++) {
        const c = exitIds[k], next = connTo[c], link = this.laneCount + c;
        if (!this.speed[next]) continue;
        const g = cost.get(lane)! + 3 * Math.abs(from - lane) + this.length[link] / this.speed[link] + this.length[next] / this.speed[next];
        if (g < (cost.get(next) ?? Infinity)) { cost.set(next, g); via.set(next, [c, lane]); push([g + h(next), next]); }
      }
    }
    return null;
  }
}
