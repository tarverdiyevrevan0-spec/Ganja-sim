"""OSM highways -> directed lane graph for traffic.

edge       one direction of one road between two junctions, with its lanes
lane       a drivable centre line; index 0 is the rightmost lane (right-hand traffic)
connector  one legal lane-to-lane movement through a junction
Every guessed value is marked: laneSrc / limitSrc are "osm" or "default".
Writes out/road_graph.json (for tools and debugging), out/road_graph.bin (for the game) and out/road_report.json.
"""
import collections, json, math, re
import numpy as np, rasterio, shapely
from scipy.ndimage import map_coordinates
from shapely.geometry import LineString
from common import ORIGIN, OUT, PROJ, boundary, chunk_of, coords, fwd, load, save, to_local

# class: (lanes per direction, lane width m, legal limit km/h, free-flow km/h, priority)
# Legal limits: Azerbaijani traffic law: 60 urban, 90 rural, 20 residential zones and courtyards.
# A bill cutting 60 to 50 was before parliament in December 2026: change URBAN if it passes.
URBAN = 60
CLASS = {"trunk": (2, 3.5, 90, 85, 6), "primary": (2, 3.5, URBAN, 55, 5), "secondary": (1, 3.5, URBAN, 50, 4),
         "tertiary": (1, 3.25, URBAN, 45, 3), "unclassified": (1, 3.0, URBAN, 40, 2), "residential": (1, 3.0, URBAN, 30, 1),
         "living_street": (1, 2.75, 20, 15, 0), "service": (1, 2.75, 20, 15, 0)}
MAX_GRADE = {6: .08, 5: .08, 4: .10, 3: .10}
CLOSED = {"no", "private"}

import os
if os.getenv('GANJA_GAME_GRID'):
    from pathlib import Path
    game=Path(os.environ['GANJA_GAME_GRID'])
    PROJ="Ganja linear WGS84 lon0=46.3606 lat0=40.6828 east,north metres"
    def fwd(lon,lat):return (np.asarray(lon)-46.3606)*84537.242436,(np.asarray(lat)-40.6828)*111047.781759
    def chunk_of(x,y):return math.floor(x/500),math.floor(-y/500)
    def to_local(g):return shapely.transform(g,lambda a:np.column_stack(fwd(a[:,0],a[:,1])))
    def polygon(r):return shapely.Polygon(list(zip(r[::2],[-v for v in r[1::2]])))
    b=json.loads((game/'boundary.json').read_text())
    bd=shapely.union_all([polygon(r) for r in b['outerRingsXZ']])
    for r in b['innerRingsXZ']:bd=bd.difference(polygon(r))
    grid=json.loads((game/'elevation.json').read_text())
    DTM=np.asarray(grid['heights'],float).reshape(grid['rows'],grid['cols'])
    def height(x,y):
        return map_coordinates(DTM,[(-np.asarray(y)-grid['minZ'])*(grid['rows']-1)/(grid['maxZ']-grid['minZ']),(np.asarray(x)-grid['minX'])*(grid['cols']-1)/(grid['maxX']-grid['minX'])],order=1,mode="nearest")
else:
    bd=boundary()
    with rasterio.open(OUT / "dtm.tif") as d:
        DTM, DT = d.read(1), ~d.transform
    def height(x,y):
        c,r=DT*(np.asarray(x),np.asarray(y))
        return map_coordinates(DTM,[r-.5,c-.5],order=1,mode="nearest")
shapely.prepare(bd)

def number(v):
    m = re.match(r"\s*(\d+(?:\.\d+)?)", v or "")
    return float(m[1]) if m else None


def describe(t):
    """Tags -> (class, oneway, lanes forward, lanes back, laneSrc, limit, limitSrc)."""
    cls = t["highway"].removesuffix("_link")
    link, (n, _, legal, _, _) = t["highway"].endswith("_link"), CLASS[cls]
    ow = {"yes": 1, "1": 1, "true": 1, "-1": -1, "reverse": -1}.get(t.get("oneway"), 0)
    if t.get("junction") in ("roundabout", "circular") and t.get("oneway") != "no":
        ow = ow or 1
    total, fw, bw = (number(t.get(k)) for k in ("lanes", "lanes:forward", "lanes:backward"))
    src = "osm" if total or fw or bw else "default"
    if ow:
        fw, bw = int(total or fw or (1 if link else n)), 0
    elif total or fw or bw:
        fw = int(fw or max(1, math.ceil(total / 2) if total else 1))
        bw = int(bw or max(1, (total or 2 * fw) - fw))
    else:
        fw = bw = 1 if cls != "trunk" else n     # two-way without tag: do not invent a second lane
    limit = number(t.get("maxspeed"))
    return cls, ow, fw, bw, src, int(limit or legal), "osm" if limit else "default"


def cut(p, a, b):
    """Part of polyline p between distances a and b."""
    s = np.r_[0, np.cumsum(np.hypot(*np.diff(p[:, :2], axis=0).T))]
    keep = (s > a + .01) & (s < b - .01)
    at = lambda d: [np.interp(d, s, p[:, i]) for i in range(p.shape[1])]
    return np.vstack([at(a), p[keep], at(b)])


def offset(p, d):
    """Shift right by d metres, mitred so lane width stays constant round bends."""
    v = np.diff(p[:, :2], axis=0)
    v /= np.maximum(np.hypot(*v.T)[:, None], 1e-9)
    nrm = np.c_[v[:, 1], -v[:, 0]]
    j = np.vstack([nrm[:1], nrm[:-1] + nrm[1:], nrm[-1:]])
    j /= np.maximum((j * np.vstack([nrm[:1], nrm])).sum(1), .5)[:, None]
    q = p.copy()
    q[:, :2] += j * d
    return q


def length(p):
    return float(np.hypot(*np.diff(np.asarray(p)[:, :2], axis=0).T).sum())


def bearing(a, b):
    return math.atan2(b[1] - a[1], b[0] - a[0])


# ---- 1. split ways wherever they share a node ------------------------------------------------
ways = [w for w in load("roads.json") if w["tags"]["highway"].removesuffix("_link") in CLASS
        and w["tags"].get("area") != "yes" and w["tags"].get("motor_vehicle", w["tags"].get("access")) not in CLOSED]
ways = [w for w in ways if bd.intersects(to_local(LineString(coords(w["geometry"]))))]
uses = collections.Counter(n for w in ways for n in set(w["nodes"]))
control = load("control.json")
signal_nodes = {c["id"] for c in control if c["type"] == "node" and c["tags"].get("highway") == "traffic_signals"}
level = {c["id"] for c in control if c["type"] == "node" and c["tags"].get("railway") == "level_crossing"}
pos, pieces = {}, []
for w in ways:
    xs, ys = fwd(*zip(*coords(w["geometry"])))
    pos.update(zip(w["nodes"], zip(xs, ys)))
    start = 0
    for i, n in enumerate(w["nodes"]):
        if i and (i == len(w["nodes"]) - 1 or uses[n] > 1 or n in w["nodes"][start:i]):
            if len(set(w["nodes"][start:i + 1])) > 1:
                pieces.append((w, w["nodes"][start:i + 1]))
            start = i

# ---- 2. drop fragments that no car could ever reach ------------------------------------------
root = {}


def find(n):
    while root.setdefault(n, n) != n:
        root[n] = root[root[n]]
        n = root[n]
    return n


for _, ns in pieces:
    root[find(ns[0])] = find(ns[-1])
size = collections.Counter(find(ns[0]) for _, ns in pieces)
main = size.most_common(1)[0][0]
islands = [p for p in pieces if find(p[1][0]) != main]
pieces = [p for p in pieces if find(p[1][0]) == main]
arms = collections.Counter(n for _, ns in pieces for n in (ns[0], ns[-1]))
widest = collections.defaultdict(float)
for w, ns in pieces:
    cls, ow, f, b, *_ = describe(w["tags"])
    for n in (ns[0], ns[-1]):
        widest[n] = max(widest[n], (f + b) * CLASS[cls][1])


def profile(ns, prio, bridge):
    """Centre line with heights: 10 m samples, smoothed; bridges run straight between abutments."""
    p = np.array([pos[n] for n in ns])
    ln = LineString(p)
    s = np.unique(np.r_[np.linspace(0, ln.length, max(2, int(ln.length // 10) + 1)),
                        [ln.project(shapely.Point(q)) for q in p]])
    xy = shapely.get_coordinates(shapely.line_interpolate_point(ln, s))
    z = height(xy[:, 0], xy[:, 1])
    if bridge:
        z = np.interp(s, [0, s[-1]], [z[0], z[-1]])
    else:
        for _ in range(4):                       # ends stay fixed, so junction heights agree
            z[1:-1] = (z[:-2] + 2 * z[1:-1] + z[2:]) / 4
    g = MAX_GRADE.get(prio, .15)
    probe = np.arange(0, s[-1], 30)              # grade over 30 m: shorter baselines only measure noise
    steep = len(probe) > 1 and float(np.max(abs(np.diff(np.interp(probe, s, z))))) / 30 > g
    out = np.c_[xy, z]
    ds = LineString(out[:, :2]).simplify(.15)    # drop samples that add nothing in plan
    keep = {tuple(np.round(c, 6)) for c in ds.coords}
    sel = [i for i, q in enumerate(out) if i % 3 == 0 or i == len(out) - 1 or tuple(np.round(q[:2], 6)) in keep]
    return out[sel], steep


# ---- 3. directed edges with lanes -------------------------------------------------------------
edges, into, outof, steep_ways = [], collections.defaultdict(list), collections.defaultdict(list), set()
for w, ns in pieces:
    t = w["tags"]
    cls, ow, f, b, lsrc, limit, ssrc = describe(t)
    _, width, _, free, prio = CLASS[cls]
    if "width" in w: width=min(width,w["width"]/max(1,f+b))
    prio -= .5 * t["highway"].endswith("_link")
    ring = t.get("junction") in ("roundabout", "circular")
    line, steep = profile(ns, prio, t.get("bridge", "no") != "no")
    if steep:
        steep_ways.add(w["id"])
    full = length(line)
    trim = lambda n: 0 if arms[n] < 2 else min(widest[n] / 2 + 1.5, full * .35) if arms[n] > 2 else min(.5, full * .1)
    body = cut(line, trim(ns[0]), full - trim(ns[-1]))
    for fwd_dir, n_lanes in ((True, f), (False, b)) if ow >= 0 else ((False, f),):
        if not n_lanes:
            continue
        path = body if fwd_dir else body[::-1]
        a, z = (ns[0], ns[-1]) if fwd_dir else (ns[-1], ns[0])
        # Two-way: lanes sit right of the centre line. One-way: lanes are centred on it.
        first = (n_lanes - .5) * width if not ow else (n_lanes - 1) / 2 * width
        lanes = [np.round(offset(path, first - i * width), 2).tolist() for i in range(n_lanes)]
        mid = path[len(path) // 2]
        e = {"id": len(edges), "way": w["id"], "from": a, "to": z, "cls": t["highway"], "prio": prio, "name": t.get("name", ""),
             "limit": limit, "limitSrc": ssrc, "free": min(free, limit), "width": width, "laneSrc": lsrc, "roundabout": ring,
             "len": round(length(path), 2), "chunk": "%d_%d" % chunk_of(*mid[:2]), "lanes": lanes,
             "levelCrossing": bool(level & set(ns)), "_in": bearing(path[0], path[1]), "_out": bearing(path[-2], path[-1])}
        edges.append(e)
        outof[a].append(e)
        into[z].append(e)

# ---- 4. turn restrictions ---------------------------------------------------------------------
banned, only, banned_paths, unusable = set(), {}, [], []
node_edges = lambda way, n, table: [e for e in table[n] if e["way"] == way]
for r in (c for c in control if c["type"] == "relation"):
    kind = r["tags"].get("restriction") or r["tags"].get("restriction:motorcar") or ""
    role = collections.defaultdict(list)
    for m in r["members"]:
        role[m["role"]].append(m)
    via = role["via"]
    if len(role["from"]) != 1 or len(role["to"]) != 1 or not via or not kind.startswith(("no_", "only_")):
        unusable.append(r["id"])
        continue
    fr, to = role["from"][0]["ref"], role["to"][0]["ref"]
    if via[0]["type"] == "node":
        ins, outs = node_edges(fr, via[0]["ref"], into), node_edges(to, via[0]["ref"], outof)
        if not ins or not outs:
            unusable.append(r["id"])
        for i in ins:
            if kind.startswith("only_"):
                only.setdefault(i["id"], set()).update(o["id"] for o in outs)
            else:
                banned.update((i["id"], o["id"]) for o in outs)
    else:                                        # via a way: a forbidden edge sequence
        mids = [e for m in via for e in edges if e["way"] == m["ref"]]
        found = [[i["id"], m["id"], o["id"]] for m in mids for i in into[m["from"]] if i["way"] == fr
                 for o in outof[m["to"]] if o["way"] == to]
        if found and kind.startswith("no_"):
            banned_paths += found
        else:
            unusable.append(r["id"])


# ---- 5. junctions, connectors, conflicts, signals ----------------------------------------------
def turn_of(a, b):
    d = math.degrees(math.remainder(b["_in"] - a["_out"], 2 * math.pi))
    return "u" if abs(d) > 150 else "l" if d > 35 else "r" if d < -35 else "s"


def lane_pairs(turn, n, m):
    """Right turns from the right lane, left and U from the left lane, straight keeps its lane."""
    if turn == "r":
        return [(0, 0)]
    if turn in "lu":
        return [(n - 1, m - 1)]
    return [(i, min(i, m - 1)) for i in range(n)]


def curve(p, d0, q, d1):
    """Cubic Bezier leaving along d0 and arriving along d1."""
    p, q = np.array(p), np.array(q)
    k = max(.5, math.dist(p[:2], q[:2]) * .4)
    a, b = p.copy(), q.copy()
    a[:2] += k * np.array([math.cos(d0), math.sin(d0)])
    b[:2] -= k * np.array([math.cos(d1), math.sin(d1)])
    t = np.linspace(0, 1, 9)[:, None]
    return np.round((1 - t) ** 3 * p + 3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t ** 2 * b + t ** 3 * q, 2).tolist()


signal_at = set()
sig_xy = {n: pos[n] for n in signal_nodes if n in pos}
real = [n for n in arms if arms[n] > 2]
for xy in sig_xy.values():                       # a signal node often sits on the approach, not the junction
    near = [n for n in real if math.dist(pos[n], xy) < 35]
    if near:
        signal_at.add(min(near, key=lambda n: math.dist(pos[n], xy)))

connectors, junctions = [], []
for n in arms:
    ins, outs, mine = into[n], outof[n], []
    for a in ins:
        legal = [b for b in outs if (a["id"], b["id"]) not in banned and (a["id"] not in only or b["id"] in only[a["id"]])]
        turns = [(b, turn_of(a, b)) for b in legal]
        back = [x for x in turns if x[0]["way"] == a["way"] and x[0]["to"] == a["from"] and x[1] == "u"]
        ahead = [x for x in turns if x not in back]
        for b, turn in ahead or back:            # turn round only where there is no other way out
            na, nb = len(a["lanes"]), len(b["lanes"])
            pairs = lane_pairs(turn, na, nb)
            if len(ahead) == 1:                  # sole exit: every lane must lead somewhere
                pairs = [(i, min(i, nb - 1)) for i in range(na)]
            for la, lb in pairs:
                g = curve(a["lanes"][la][-1], a["_out"], b["lanes"][lb][0], b["_in"])
                c = {"id": len(connectors), "node": n, "from": [a["id"], la], "to": [b["id"], lb], "turn": turn, "geom": g,
                     "len": round(length(g), 2), "yieldTo": [], "prio": a["prio"] + 10 * a["roundabout"]}
                connectors.append(c)
                mine.append(c)
        covered = {c["from"][1] for c in mine if c["from"][0] == a["id"]}
        for la in set(range(len(a["lanes"]))) - covered if covered else ():
            twin = min((c for c in mine if c["from"][0] == a["id"]), key=lambda c: abs(c["from"][1] - la))
            b = edges[twin["to"][0]]
            g = curve(a["lanes"][la][-1], a["_out"], b["lanes"][twin["to"][1]][0], b["_in"])
            c = {**twin, "id": len(connectors), "from": [a["id"], la], "geom": g, "len": round(length(g), 2), "yieldTo": []}
            connectors.append(c)
            mine.append(c)
    signal = n in signal_at
    if len(mine) > 1:                            # also where two lanes simply narrow to one
        ls = [LineString(np.array(c["geom"])[:, :2]) for c in mine]
        axis = {a["id"]: abs(math.cos(a["_out"] - ins[0]["_out"])) > .707 for a in ins}
        for i, c in enumerate(mine):
            for j in range(i + 1, len(mine)):
                o = mine[j]
                same = c["from"][0] == o["from"][0]
                if c["to"] != o["to"] and (same or ls[i].distance(ls[j]) >= 1.2):
                    continue                     # paths never meet, or only fan out from one approach
                right = math.remainder(edges[o["from"][0]]["_out"] - edges[c["from"][0]]["_out"], 2 * math.pi) > 0
                rank = lambda k: (k["prio"], k["turn"] in "sr", k["turn"] != "u")
                loser, winner = (c, o) if (rank(c), not right) < (rank(o), right) else (o, c)
                loser["yieldTo"].append(winner["id"])
        if signal:
            for c in mine:
                c["phase"] = int(axis[c["from"][0]])
    if arms[n] > 2:
        junctions.append({"id": n, "pos": [round(v, 2) for v in pos[n]], "arms": arms[n],
                          "control": "signal" if signal else "roundabout" if any(e["roundabout"] for e in ins) else "priority",
                          "connectors": [c["id"] for c in mine], **({"cycle": [28, 3, 2]} if signal else {})})

# ---- 6. strongly connected core: outside it, a car eventually has nowhere to go -----------------
nxt = collections.defaultdict(set)
for c in connectors:
    nxt[c["from"][0]].add(c["to"][0])


def reach(start, table):
    seen, stack = {start}, [start]
    while stack:
        for v in table[stack.pop()]:
            if v not in seen:
                seen.add(v)
                stack.append(v)
    return seen


prev = collections.defaultdict(set)
for a, bs in nxt.items():
    for b in bs:
        prev[b].add(a)
seed = max((e for e in edges if e["cls"] == "primary"), key=lambda e: len(reach(e["id"], nxt)) if e["id"] % 25 == 0 else 0)["id"]
core = reach(seed, nxt) & reach(seed, prev)
for e in edges:
    e["routable"] = e["id"] in core
    del e["_in"], e["_out"]
for c in connectors:
    del c["prio"]

km = lambda es: round(sum(e["len"] for e in es) / 1000, 1)
major = [e for e in edges if e["prio"] >= 3]
served = {tuple(c["from"]) for c in connectors}
report = {
    "schema": "ganja.road-report/1", "ways": len(ways), "edges": len(edges), "junctions": len(junctions), "connectors": len(connectors),
    "centreline_km_inside": round(sum(LineString([pos[n] for n in ns]).intersection(bd).length for _, ns in pieces) / 1000, 1),
    "lane_km": round(sum(e["len"] * len(e["lanes"]) for e in edges) / 1000, 1),
    "lanes_from_osm_pct": {"all": round(100 * km([e for e in edges if e["laneSrc"] == "osm"]) / km(edges), 1),
                           "major": round(100 * km([e for e in major if e["laneSrc"] == "osm"]) / km(major), 1)},
    "limits_from_osm_pct": round(100 * km([e for e in edges if e["limitSrc"] == "osm"]) / km(edges), 1),
    "control": dict(collections.Counter(j["control"] for j in junctions)),
    "signal_nodes": len(sig_xy), "level_crossing_edges": sum(e["levelCrossing"] for e in edges),
    "restrictions": {"total": sum(c["type"] == "relation" for c in control), "edge_pairs_banned": len(banned),
                     "only_rules": len(only), "banned_paths": len(banned_paths), "unusable": unusable},
    "islands_dropped": len(islands), "routable_pct": round(100 * len(core) / len(edges), 2),
    "lanes_without_exit_in_core": sum((e["id"], i) not in served for e in edges if e["routable"] for i in range(len(e["lanes"]))),
    "steep_ways_to_review": sorted(steep_ways)}
save("road_graph.json", {"schema": "ganja.road-graph/1", "crs": PROJ, "origin": ORIGIN, "driveOn": "right", "edges": edges,
                         "connectors": connectors, "junctions": junctions, "bannedPaths": banned_paths}, separators=(",", ":"))


def pack(path):
    """Binary for the browser. A "link" is a lane or a connector: vehicles drive on links and nothing else."""
    lane_id, links = {}, []
    for e in edges:
        for i, g in enumerate(e["lanes"]):
            lane_id[e["id"], i] = len(links)
            links.append((g, e["free"] if e["routable"] else 0, e["id"]))
    n_lanes = len(links)
    turn_speed = {"s": 40, "r": 18, "l": 22, "u": 10}
    for c in connectors:
        links.append((c["geom"], min(turn_speed[c["turn"]], edges[c["to"][0]]["free"]), c["to"][0]))
    deltas, count, first = [], [], []
    for g, _, _ in links:
        q = np.round(np.array(g) * 100).astype(np.int64)
        first.append(q[0])
        count.append(len(q))
        deltas.append(np.diff(q, axis=0))
    deltas = np.vstack(deltas)
    assert abs(deltas).max() < 32768, "segment longer than 327 m"
    jid = {j["id"]: i for i, j in enumerate(junctions)}
    csr = lambda rows: (np.cumsum([0] + [len(r) for r in rows]), [v for r in rows for v in r])
    exits = [[] for _ in range(n_lanes)]
    for c in connectors:
        exits[lane_id[tuple(c["from"])]].append(c["id"])
    exit_at, exit_ids = csr(exits)
    yield_at, yield_ids = csr([c["yieldTo"] for c in connectors])
    names = sorted({e["name"] for e in edges})
    where = {v: i for i, v in enumerate(names)}
    arrays = {
        "linkStart": (np.array(first), "<i4"), "linkCount": (count, "<u2"), "delta": (deltas, "<i2"),
        "linkSpeed": ([v for _, v, _ in links], "<u1"), "linkEdge": ([e for _, _, e in links], "<u4"),
        "exitAt": (exit_at, "<u4"), "exitIds": (exit_ids, "<u4"),
        "connTo": ([lane_id[tuple(c["to"])] for c in connectors], "<u4"),
        "connJunction": ([jid.get(c["node"], 0xFFFFFFFF) for c in connectors], "<u4"),
        "connTurn": (["srlu".index(c["turn"]) for c in connectors], "<u1"),
        "connPhase": ([c.get("phase", 255) for c in connectors], "<u1"),
        "yieldAt": (yield_at, "<u4"), "yieldIds": (yield_ids, "<u4"),
        "edgeLane0": ([lane_id[e["id"], 0] for e in edges], "<u4"), "edgeLanes": ([len(e["lanes"]) for e in edges], "<u1"),
        "edgeLimit": ([e["limit"] for e in edges], "<u1"), "edgeName": ([where[e["name"]] for e in edges], "<u2"),
        "edgeFlags": ([e["routable"] + 2 * e["levelCrossing"] + 4 * e["roundabout"] + 8 * (e["laneSrc"] == "osm") for e in edges], "<u1"),
    }
    head, blob = {}, b""
    for k, (v, dt) in arrays.items():
        raw = np.asarray(v).astype(dt).tobytes()
        head[k] = {"type": dt[1:], "at": len(blob), "bytes": len(raw)}
        blob += raw + b"\0" * (-len(raw) % 4)
    meta = json.dumps({"schema": "ganja.road-bin/1", "crs": PROJ, "lanes": n_lanes, "connectors": len(connectors), "names": names,
                       "bannedPaths": banned_paths, "arrays": head}, ensure_ascii=False).encode()
    meta += b" " * (-len(meta) % 4)
    path.write_bytes(b"GRD1" + len(meta).to_bytes(4, "little") + meta + blob)
    return path.stat().st_size


report["bin_bytes"] = pack(OUT / "road_graph.bin")
save("road_report.json", report, indent=1)
print(json.dumps({**report, "steep_ways_to_review": len(steep_ways)}, indent=1))
