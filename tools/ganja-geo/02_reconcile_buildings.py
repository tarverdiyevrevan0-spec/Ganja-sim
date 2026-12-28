"""Building reconciliation report.

  python 02_reconcile_buildings.py                      audit the sources only
  python 02_reconcile_buildings.py --game export.ndjson audit the game against OSM as well

export.ndjson: one line per building PER CHUNK FILE it appears in:
  {"id":"w448837283","chunk":"3_-2","area":412.7}
  id = "w"+way id or "r"+relation id; area = footprint m2 as built, holes subtracted.
Exit code 1 if any blocking check fails, so it can gate CI.
"""
import argparse, collections, datetime, gzip, json, re, sys
import duckdb, numpy as np, rasterio, shapely
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.warp import Resampling, reproject
from shapely.geometry import Polygon, mapping, shape
from common import CHUNK, DATA, LOCAL, OUT, assemble, boundary, chunk_of, coords, load, save, to_local, to_lonlat

BUILT, MIN_BUILT, GAP_COUNT = 50, 0.20, 5   # WorldCover class; built share that makes a cell urban; "empty" below this


def read_osm(bd):
    """Every OSM building whose representative point is inside the boundary."""
    out, broken, members = {}, [], collections.defaultdict(list)
    for e in load("buildings.json"):
        key = e["type"][0] + str(e["id"])
        if e["type"] == "relation":
            geom, problems = assemble(e)
            for m in e["members"]:
                members[f"w{m['ref']}"].append(key)
        else:
            pts = coords(e["geometry"])
            geom = Polygon(pts) if len(pts) >= 4 and pts[0] == pts[-1] else None
            problems = [] if geom is not None else ["way is not a closed ring"]
        if geom is not None and not geom.is_valid:
            problems.append(shapely.is_valid_reason(geom))
            geom = shapely.make_valid(geom)
        if geom is None:
            broken.append({"id": key, "problems": problems})
            continue
        geom = to_local(geom)
        if bd.contains(geom.representative_point()):
            out[key] = {"geom": geom, "tags": e["tags"], "ts": e.get("timestamp", "")}
            if problems:
                broken.append({"id": key, "problems": problems})
    return out, broken, members


def overlaps(ids, geoms, threshold):
    tree, found = shapely.STRtree(geoms), []
    for a, b in zip(*tree.query(geoms, predicate="intersects")):
        if a < b:
            share = geoms[a].intersection(geoms[b]).area / min(geoms[a].area, geoms[b].area)
            if share > threshold:
                found.append({"a": ids[a], "b": ids[b], "overlap": round(share, 3)})
    return found


def inside(bd, geoms):
    return [g for g in map(to_local, geoms) if bd.contains(g.representative_point())]


def read_external(bd):
    src = {}
    ov = duckdb.connect().execute(
        f"SELECT geometry, sources[1].dataset, sources[1].record_id FROM read_parquet('{DATA}/overture.parquet')").fetchall()
    keep = [(to_local(shapely.from_wkb(bytes(g))), d, r) for g, d, r in ov]
    keep = [k for k in keep if bd.contains(k[0].representative_point())]
    src["overture"] = [k[0] for k in keep]
    ov_ids = {k[2].split("@")[0] for k in keep if k[1] == "OpenStreetMap"}
    ms = []
    for f in DATA.glob("ms_*.csv.gz"):
        ms += [shape(json.loads(line)["geometry"]) for line in gzip.open(f, "rt")]
    src["microsoft"] = inside(bd, ms)
    if (DATA / "gba.geojson").exists():
        src["gba"] = read_gba(bd)
    return src, ov_ids


def read_gba(bd):
    """208 MB file in EPSG:3857, one feature per line: filter on the first coordinate, parse only hits."""
    import pyproj
    first = re.compile(r'"coordinates": \[ (?:\[ )+(-?[\d.]+), (-?[\d.]+)')
    box = pyproj.Transformer.from_crs(LOCAL, 3857, always_xy=True).transform_bounds(*bd.buffer(200).bounds)
    back = pyproj.Transformer.from_crs(3857, 4326, always_xy=True)
    hits = []
    with open(DATA / "gba.geojson") as fh:
        for line in fh:
            m = first.search(line)
            if m and box[0] < float(m[1]) < box[2] and box[1] < float(m[2]) < box[3]:
                g = shape(json.loads(line.rstrip().rstrip(","))["geometry"])
                hits.append(shapely.transform(g, lambda a: np.column_stack(back.transform(a[:, 0], a[:, 1]))))
    return inside(bd, hits)


def built_up_cells(bd):
    """Share of each chunk that satellite land cover calls built-up."""
    x0, y0, x1, y1 = bd.bounds
    i0, j0 = chunk_of(x0, y0)
    i1, j1 = chunk_of(x1, y1)
    n, w, h = int(CHUNK // 10), i1 - i0 + 1, j1 - j0 + 1
    tr = from_origin(i0 * CHUNK, (j1 + 1) * CHUNK, 10, 10)
    land = np.zeros((h * n, w * n), "uint8")
    with rasterio.open(DATA / "worldcover.tif") as src:
        reproject(rasterio.band(src, 1), land, dst_transform=tr, dst_crs=LOCAL, resampling=Resampling.nearest)
    mask = rasterize([(bd, 1)], land.shape, transform=tr) == 1
    mean = lambda a: a.reshape(h, n, w, n).mean((1, 3))
    share, cover = mean((land == BUILT) & mask), mean(mask)
    return {(i0 + c, j1 - r): (float(share[r, c]), float(cover[r, c])) for r in range(h) for c in range(w) if cover[r, c] > 0}


def drawn_twice(osm, members):
    """Outer ways also tagged as building. Build the relation, skip these."""
    return {w for w, rs in members.items() if w in osm and any(r in osm for r in rs)}


def audit_game(path, osm, members, check):
    seen = collections.defaultdict(list)
    for line in open(path):
        if line.strip():
            r = json.loads(line)
            seen[r["id"]].append(r)
    missing = sorted(set(osm) - drawn_twice(osm, members) - set(seen))
    check("G1", "OSM buildings missing from the game", missing, 0, True)
    check("G2", "Multipolygon relations missing from the game", [m for m in missing if m[0] == "r"], 0, True)
    check("G3", "Game buildings not in OSM snapshot", sorted(set(seen) - set(osm)), 0, False)
    check("G4", "Same building in more than one chunk",
          [{"id": k, "chunks": [r["chunk"] for r in v]} for k, v in seen.items() if len(v) > 1], 0, True)
    wrong = []
    for k, v in seen.items():
        if k in osm and v[0].get("area") and abs(v[0]["area"] / osm[k]["geom"].area - 1) > .02:
            wrong.append({"id": k, "game": v[0]["area"], "osm": round(osm[k]["geom"].area, 1)})
    check("G5", "Footprint area differs > 2 % (lost holes or parts)", wrong, 0, True)
    check("G6", "Relation AND its outer way both built",
          [{"way": w, "relation": r} for w, rs in members.items() for r in rs if w in seen and r in seen], 0, True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--game")
    args = ap.parse_args()
    bd = boundary()
    osm, broken, members = read_osm(bd)
    ids, geoms = list(osm), [v["geom"] for v in osm.values()]
    checks = []

    def check(cid, title, items, limit, blocking):
        ok = len(items) <= limit
        checks.append({"id": cid, "title": title, "count": len(items), "limit": limit, "blocking": blocking,
                       "status": "pass" if ok else "fail" if blocking else "warn", "samples": items[:25]})

    check("S1", "OSM geometry that cannot be assembled", broken, 0, True)
    check("S2", "Outer way tagged as building as well as its relation",
          [{"way": w, "relation": r} for w, rs in members.items() for r in rs if w in osm and r in osm], 0, False)
    check("S3", "OSM footprints overlapping > 50 %", overlaps(ids, geoms, .5), 0, False)
    check("S4", "Footprints under 10 m2", [k for k, v in osm.items() if v["geom"].area < 10], 0, False)
    crossing = [k for k, v in osm.items() if chunk_of(*v["geom"].bounds[:2]) != chunk_of(*v["geom"].bounds[2:])]
    check("S5", "Footprints crossing a chunk edge (duplicate risk)", crossing, len(osm), False)

    external, ov_ids = read_external(bd)
    check("X1", "OSM buildings newer than the Overture release", sorted(set(osm) - ov_ids), len(osm), False)
    tree, sources, extra = shapely.STRtree(geoms), {}, {}
    for name, gs in external.items():
        hit = set(tree.query(gs, predicate="intersects")[0]) if gs else set()
        extra[name] = [g for i, g in enumerate(gs) if i not in hit]
        sources[name] = {"inside": len(gs), "touching_osm": len(hit), "not_in_osm": len(extra[name]),
                         "area_ha": round(sum(g.area for g in gs) / 1e4, 1)}

    count = lambda gs: collections.Counter(chunk_of(g.representative_point().x, g.representative_point().y) for g in gs)
    per_osm, per_extra = count(geoms), {k: count(v) for k, v in extra.items()}
    chunks, gaps = [], []
    for (cx, cy), (built, cover) in built_up_cells(bd).items():
        row = {"chunk": f"{cx}_{cy}", "built": round(built, 3), "osm": per_osm[cx, cy],
               **{f"{k}_extra": v[cx, cy] for k, v in per_extra.items()}}
        row["gap"] = built >= MIN_BUILT and row["osm"] < GAP_COUNT
        chunks.append(row)
        if row["gap"]:
            gaps.append(row)
    urban = sum(c["built"] >= MIN_BUILT for c in chunks)
    gaps.sort(key=lambda r: -r["built"])
    check("C1", "Urban chunks with almost no OSM buildings", gaps, round(.05 * urban), False)
    if args.game:
        audit_game(args.game, osm, members, check)

    tag = lambda k: sum(k in v["tags"] for v in osm.values())
    report = {
        "schema": "ganja.building-report/1", "generated": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "osm_newest_edit": max(v["ts"] for v in osm.values()), "chunk_m": CHUNK, "boundary_km2": round(bd.area / 1e6, 2),
        "osm": {"total": len(osm), "expected_in_game": len(osm) - len(drawn_twice(osm, members)), "ways": sum(k[0] == "w" for k in osm), "relations": sum(k[0] == "r" for k in osm),
                "area_ha": round(sum(g.area for g in geoms) / 1e4, 1),
                "tags": {k: tag(k) for k in ("building:levels", "height", "roof:shape", "building:material", "addr:street")}},
        "sources": sources, "urban_chunks": urban, "checks": checks, "chunks": chunks}
    save("building_report.json", report, indent=1)
    save("chunk_gaps.geojson", {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": g, "geometry": mapping(to_lonlat(shapely.box(
            *(int(v) * CHUNK for v in g["chunk"].split("_")), *((int(v) + 1) * CHUNK for v in g["chunk"].split("_")))))}
        for g in gaps]})
    lines = [f"# Building report: {len(osm)} OSM buildings in {report['boundary_km2']} km2, "
             f"{report['osm']['expected_in_game']} expected in the game", "",
             "| Check | Result | Count | Limit | Status |", "|---|---|---|---|---|"]
    lines += [f"| {c['id']} | {c['title']} | {c['count']} | {c['limit']} | {c['status'].upper()} |" for c in checks]
    lines += ["", "| Source | Inside | Not in OSM |", "|---|---|---|"]
    lines += [f"| {k} | {v['inside']} | {v['not_in_osm']} |" for k, v in sources.items()]
    (OUT / "building_report.md").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))
    sys.exit(any(c["status"] == "fail" for c in checks))


if __name__ == "__main__":
    main()
