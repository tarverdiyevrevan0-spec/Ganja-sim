"""Acceptance gates for terrain and roads. Exit code 1 if any fails."""
import collections, json, math, sys
import numpy as np, rasterio
from scipy.ndimage import map_coordinates
from common import OUT, load

graph = json.loads((OUT / "road_graph.json").read_text())
road, terr = (json.loads((OUT / f"{n}_report.json").read_text()) for n in ("road", "terrain"))
E, C = graph["edges"], graph["connectors"]
fails = 0


def gate(name, value, ok):
    global fails
    fails += not ok
    print("ok  " if ok else "FAIL", f"{name}: {value}")


now, new = terr["sources"]["SRTM 90 (current)"], terr["sources"]["GLO-30 ground model"]
gate("T1 terrain seam error, cm (0)", terr["seam_error_cm"], terr["seam_error_cm"] == 0)
gate("T2 median rooftop bulge, m (< 0.5)", new["roof_bump_median_m"], abs(new["roof_bump_median_m"]) < .5)
gate("T3 rail steeper than 2 %, share (< half of SRTM)", new["rail_over_2pct"], new["rail_over_2pct"] < now["rail_over_2pct"] / 2)
gate("T4 road segments over 12 % (<= SRTM)", new["road_over_12pct"], new["road_over_12pct"] <= now["road_over_12pct"])
gate("T5 hillside change, m rms (< 2.5)", terr["hillside_change_rms_m"], terr["hillside_change_rms_m"] < 2.5)

jump = max(max(math.dist(E[c["from"][0]]["lanes"][c["from"][1]][-1], c["geom"][0]),
               math.dist(E[c["to"][0]]["lanes"][c["to"][1]][0], c["geom"][-1])) for c in C)
gate("R1 largest gap where lane meets connector, m (< 0.02)", round(jump, 3), jump < .02)

moves = {(E[c["from"][0]]["way"], c["node"], E[c["to"][0]]["way"]) for c in C}
by_from = collections.defaultdict(set)
for f, n, t in moves:
    by_from[f, n].add(t)
broken, tested = [], 0
for r in load("control.json"):
    kind = r.get("tags", {}).get("restriction", "")
    if r["type"] != "relation" or r["id"] in road["restrictions"]["unusable"]:
        continue
    m = {x["role"]: x for x in r["members"]}
    f, v, t = m["from"]["ref"], m["via"], m["to"]["ref"]
    if v["type"] != "node" or f == t:
        continue
    tested += 1
    if (kind.startswith("no_") and (f, v["ref"], t) in moves) or (kind.startswith("only_") and by_from[f, v["ref"]] - {t}):
        broken.append(r["id"])
gate(f"R2 turn restrictions violated, of {tested} tested (0)", broken, not broken)

oneway = {w["id"] for w in load("roads.json") if w["tags"].get("oneway") == "yes"}
order = {w["id"]: {n: i for i, n in enumerate(w["nodes"])} for w in load("roads.json") if w["nodes"][0] != w["nodes"][-1]}
wrong = [e["id"] for e in E if e["way"] in oneway and e["way"] in order and order[e["way"]][e["from"]] > order[e["way"]][e["to"]]]
gate("R3 edges against a one-way street (0)", len(wrong), not wrong)
gate("R4 lanes in the core with no exit (0)", road["lanes_without_exit_in_core"], road["lanes_without_exit_in_core"] == 0)
gate("R5 network reachable from anywhere, % (> 99)", road["routable_pct"], road["routable_pct"] > 99)

with rasterio.open(OUT / "dtm.tif") as d:
    z, inv = d.read(1), ~d.transform
p = np.array([q for e in E for q in e["lanes"][0]])
c, r = inv * (p[:, 0], p[:, 1])
diff = abs(map_coordinates(z, [r - .5, c - .5], order=1, mode="nearest") - p[:, 2])
gate("R6 road height minus terrain, p99 m (< 0.5)", round(float(np.percentile(diff, 99)), 2), np.percentile(diff, 99) < .5)
gate("R7 binary graph, MB (< 8)", round(road["bin_bytes"] / 1e6, 1), road["bin_bytes"] < 8e6)
sys.exit(bool(fails))
