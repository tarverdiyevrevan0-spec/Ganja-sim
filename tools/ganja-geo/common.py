"""Shared configuration. Every script imports this, so all layers use one projection."""
import json, os
from pathlib import Path
import numpy as np, pyproj, shapely
from shapely.geometry import LineString, Polygon
from shapely.ops import polygonize, unary_union

DATA = Path(os.environ.get("GANJA_DATA", "data"))
OUT = Path(os.environ.get("GANJA_OUT", "out"))
RELATION = 3764556                       # OSM: Gence administrative boundary
BBOX = (46.248, 40.600, 46.512, 40.758)  # west, south, east, north
ORIGIN = (46.3606, 40.6828)              # lon, lat of world (0,0). MUST match the game.
CHUNK = float(os.environ.get("GANJA_CHUNK", 500))  # metres. MUST match the game.
OVERTURE = "2026-12-16.0"

# Local transverse Mercator centred on the world origin: true scale and true north there.
PROJ = f"+proj=tmerc +lat_0={ORIGIN[1]} +lon_0={ORIGIN[0]} +k=1 +x_0=0 +y_0=0 +ellps=WGS84 +units=m"
LOCAL = pyproj.CRS.from_proj4(PROJ)
_fwd = pyproj.Transformer.from_crs(4326, LOCAL, always_xy=True)
_inv = pyproj.Transformer.from_crs(LOCAL, 4326, always_xy=True)
fwd, inv = _fwd.transform, _inv.transform


def to_local(g):
    return shapely.transform(g, lambda a: np.column_stack(fwd(a[:, 0], a[:, 1])))


def to_lonlat(g):
    return shapely.transform(g, lambda a: np.column_stack(inv(a[:, 0], a[:, 1])))


def coords(geometry):
    return [(p["lon"], p["lat"]) for p in geometry]


def load(name):
    return json.loads((DATA / name).read_text())["elements"]


def save(name, obj, **kw):
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / name).write_text(json.dumps(obj, ensure_ascii=False, **kw))


def boundary():
    rel = load("boundary.json")[0]
    ways = [LineString(coords(m["geometry"])) for m in rel["members"]
            if m["type"] == "way" and m.get("geometry") and m["role"] in ("outer", "")]
    return to_local(unary_union(list(polygonize(unary_union(ways)))))


def chunk_of(x, y):
    """Half-open cells: a point on an edge belongs to exactly one chunk."""
    return int(np.floor(x / CHUNK)), int(np.floor(y / CHUNK))


def assemble(rel):
    """Multipolygon relation -> (geometry, problems). Stitches split rings properly."""
    problems, rings = [], {"outer": [], "inner": []}
    for m in rel["members"]:
        if m["type"] != "way":
            continue
        if not m.get("geometry"):
            problems.append(f"member way {m['ref']} not downloaded")
            continue
        if len(m["geometry"]) > 1:
            rings["inner" if m["role"] == "inner" else "outer"].append(LineString(coords(m["geometry"])))
    polys = {}
    for role, lines in rings.items():
        faces, cuts, dangles, bad = shapely.polygonize_full(lines) if lines else (None,) * 4
        polys[role] = list(faces.geoms) if lines else []
        if lines and (len(dangles.geoms) or len(cuts.geoms) or len(bad.geoms)):
            problems.append(f"{role} ring does not close")
    if not polys["outer"]:
        return None, problems + ["no outer ring"]
    outer, inner = unary_union(polys["outer"]), polys["inner"]
    if any(not outer.buffer(1e-9).contains(i) for i in inner):
        problems.append("inner ring outside outer")
    return (outer.difference(unary_union(inner)) if inner else outer), problems
