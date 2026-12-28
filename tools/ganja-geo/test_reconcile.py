"""Mutation test: damage a perfect export in known ways and prove each defect is reported."""
import importlib, json, sys
from common import OUT, assemble, boundary, chunk_of

rec = importlib.import_module("02_reconcile_buildings")
osm, _, members = rec.read_osm(boundary())
tagged_twice = rec.drawn_twice(osm, members)


def row(k, dx=0, area=None):
    p = osm[k]["geom"].representative_point()
    cx, cy = chunk_of(p.x, p.y)
    return {"id": k, "chunk": f"{cx + dx}_{cy}", "area": area or round(osm[k]["geom"].area, 1)}


good = [k for k in osm if k not in tagged_twice]
ways, rels = [k for k in good if k[0] == "w"], [k for k in good if k[0] == "r"]
holed = next(k for k in rels if osm[k]["geom"].geom_type == "Polygon" and len(osm[k]["geom"].interiors))
filled = osm[holed]["geom"].area + sum(rec.Polygon(i).area for i in osm[holed]["geom"].interiors)

CASES = {
    "perfect export": ([row(k) for k in good], {f"G{i}": 0 for i in range(1, 7)}),
    "drop 7 ways": ([row(k) for k in good if k not in ways[:7]], {"G1": 7}),
    "ignore every relation": ([row(k) for k in ways], {"G2": len(rels)}),
    "40 buildings written to two chunks": ([row(k) for k in good] + [row(k, 1) for k in ways[:40]], {"G4": 40}),
    "courtyard hole filled in": ([row(k, 0, round(filled, 1) if k == holed else None) for k in good], {"G5": 1}),
    "outer way built as well as relation": ([row(k) for k in osm], {"G6": len(tagged_twice)}),
}
OUT.mkdir(parents=True, exist_ok=True)
failed = 0
for name, (rows, expect) in CASES.items():
    checks = {}
    path = OUT / "mutant.ndjson"
    path.write_text("\n".join(map(json.dumps, rows)))
    rec.audit_game(path, osm, members, lambda i, t, items, lim, b: checks.__setitem__(i, len(items)))
    ok = all(checks[k] == v for k, v in expect.items())
    failed += not ok
    print("ok  " if ok else "FAIL", name, {k: checks[k] for k in expect}, "expected", expect)
path.unlink()


def way(role, *pts):
    return {"type": "way", "ref": 1, "role": role, "geometry": [{"lon": x, "lat": y} for x, y in pts]}


a, b, c, d = (0, 0), (4, 0), (4, 4), (0, 4)
hole = way("inner", (1, 1), (2, 1), (2, 2), (1, 2), (1, 1))
RINGS = {  # members -> (expected area or None, should a problem be reported?)
    "outer ring split over two ways, one reversed": ([way("outer", a, b, c), way("outer", a, d, c), hole], 15, False),
    "two separate outer rings": ([way("outer", a, b, c, d, a), way("outer", (6, 0), (7, 0), (7, 1), (6, 0))], 16.5, False),
    "ring does not close": ([way("outer", a, b, c)], None, True),
    "member way missing from extract": ([{"type": "way", "ref": 9, "role": "outer"}, way("outer", a, b, c, d, a)], 16, True),
    "hole outside the building": ([way("outer", a, b, c, d, a), way("inner", (8, 8), (9, 8), (9, 9), (8, 8))], 16, True),
}
for name, (parts, area, bad) in RINGS.items():
    geom, problems = assemble({"members": parts})
    ok = (geom is None if area is None else abs(geom.area - area) < 1e-9) and bool(problems) == bad
    failed += not ok
    print("ok  " if ok else "FAIL", name, problems)
sys.exit(failed)
