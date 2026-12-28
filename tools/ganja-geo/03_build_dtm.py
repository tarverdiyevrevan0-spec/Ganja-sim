"""Copernicus GLO-30 surface model -> ground model -> per-chunk heightmaps.

GLO-30 measures roofs and trees. This script masks cells under tall or dense buildings,
refills them from the surrounding ground, and removes 30 m noise from flat land.
Heights stay on EGM2008. Writes out/dtm.tif, out/terrain.bin, out/terrain.json, out/terrain_report.json.

terrain.bin: for each chunk in terrain.json order, (n+1)^2 uint16, row 0 = south, centimetres above base.
Neighbouring chunks repeat the shared edge samples, so there are no cracks.
"""
import json, sys
import numpy as np, rasterio, shapely
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.warp import Resampling, reproject
from scipy.ndimage import binary_dilation, gaussian_filter, map_coordinates, zoom
from shapely.geometry import LineString, Polygon
from common import CHUNK, DATA, LOCAL, OUT, PROJ, assemble, boundary, chunk_of, coords, load, save, to_local

CELL = 10.0          # working grid, metres
STEP = CHUNK / 32    # heightmap spacing: 33 x 33 samples per chunk
CANDIDATES = {"SRTM 90 (current)": "srtm90", "NASADEM": "nasadem", "AW3D30": "aw3d30", "GLO-30": "glo30"}

bd = boundary()
x0, y0, x1, y1 = bd.buffer(CHUNK).bounds
x0, y0 = (v * CHUNK for v in chunk_of(x0, y0))
W, H = (int(np.ceil((b - a) / CHUNK) * CHUNK / CELL) for a, b in ((x0, x1), (y0, y1)))
top = y0 + H * CELL
TR = from_origin(x0, top, CELL, CELL)


def read(name):
    z = np.full((H, W), np.nan, "float32")
    with rasterio.open(DATA / f"{name}.tif") as s:
        reproject(rasterio.band(s, 1), z, dst_transform=TR, dst_crs=LOCAL, dst_nodata=np.nan, resampling=Resampling.cubic)
    if np.isnan(z).any():
        sys.exit(f"{name}: voids inside the working area")
    return z


def sample(z, x, y):
    return map_coordinates(z, [(top - np.asarray(y)) / CELL - .5, (np.asarray(x) - x0) / CELL - .5], order=1, mode="nearest")


def buildings():
    for e in load("buildings.json"):
        geom = assemble(e)[0] if e["type"] == "relation" else Polygon(coords(e["geometry"]))
        lv = e["tags"].get("building:levels", "")
        yield to_local(geom), float(lv) if lv.replace(".", "", 1).isdigit() else 1, e["tags"]


def blur(z, weight, sigma):
    return gaussian_filter(z * weight, sigma) / np.maximum(gaussian_filter(weight, sigma), 1e-6)


def ground(dsm, blds):
    """Refill cells contaminated by buildings; then smooth, but only where the land is flat."""
    tall = rasterize([(g.buffer(15), 1) for g, lv, _ in blds if lv >= 3], (H, W), transform=TR, fill=0) == 1
    low = rasterize([(g, 1) for g, lv, _ in blds if lv < 3], (H, W), transform=TR, fill=0).astype("float32")
    dense = gaussian_filter(low, 3) > .35
    # Trees and unmapped roofs: anything standing well above its own neighbourhood.
    flat = np.hypot(*np.gradient(gaussian_filter(dsm, 12), CELL)) < .06
    bumps = binary_dilation((dsm - gaussian_filter(dsm, 12) > 2.0) & flat, iterations=1)
    keep = (~(tall | dense | bumps)).astype("float32")
    filled = dsm.copy()
    todo = keep == 0
    for sigma in (4, 8, 16, 32):                         # nearest clean ground first
        ok = todo & (gaussian_filter(keep, sigma) > .08)
        filled[ok] = blur(dsm, keep, sigma)[ok]
        todo &= ~ok
    slope = np.hypot(*np.gradient(gaussian_filter(filled, 6), CELL))
    w = np.clip((slope - .04) / .08, 0, 1)               # 0 on flat ground, 1 on hillsides
    return filled * w + gaussian_filter(filled, 5) * (1 - w), 1 - keep.mean()


def lines(kind, values, min_len):
    for e in load("roads.json" if kind == "highway" else "transport.json"):
        if e["tags"].get(kind) in values:
            ln = to_local(LineString(coords(e["geometry"])))
            if ln.length > min_len and bd.intersects(ln):
                yield ln


def grades(z, lns, step):
    out = []
    for ln in lns:
        p = shapely.line_interpolate_point(ln, np.arange(0, ln.length, step))
        out.append(100 * abs(np.diff(sample(z, shapely.get_x(p), shapely.get_y(p)))) / step)
    return np.concatenate(out)


def metrics(z, blds, tree):
    rail = grades(z, RAIL, 60)
    road = grades(z, ROAD, 30)
    bump = []
    for g, lv, t in blds:
        if t.get("building") == "apartments" and lv >= 5 and g.area > 400 and bd.contains(g):
            ring = g.centroid.buffer(np.sqrt(g.area / np.pi) + 60).exterior
            pts = [ring.interpolate(f * ring.length) for f in np.linspace(0, 1, 24, endpoint=False)]
            pts = [p for p in pts if not len(tree.query(p, predicate="dwithin", distance=20))]
            if len(pts) >= 6:
                bump.append(sample(z, [g.centroid.x], [g.centroid.y])[0] - np.median(sample(z, [p.x for p in pts], [p.y for p in pts])))
    return {"rail_over_2pct": round(100 * float((rail > 2).mean()), 1), "road_p95_grade": round(float(np.percentile(road, 95)), 1),
            "road_over_12pct": round(100 * float((road > 12).mean()), 2), "roof_bump_median_m": round(float(np.median(bump)), 2),
            "roof_bump_p90_m": round(float(np.percentile(bump, 90)), 2), "roof_samples": len(bump)}


blds = list(buildings())
tree = shapely.STRtree([b[0] for b in blds])
RAIL = list(lines("railway", {"rail"}, 200))
ROAD = list(lines("highway", {"trunk", "primary", "secondary", "tertiary", "unclassified", "residential"}, 60))
report = {"schema": "ganja.terrain-report/1", "datum": "EGM2008", "sources": {}}
for label, name in CANDIDATES.items():
    report["sources"][label] = metrics(read(name), blds, tree)
dsm = read("glo30")
dtm, masked = ground(dsm, blds)
report["sources"]["GLO-30 ground model"] = metrics(dtm, blds, tree)
steep = np.hypot(*np.gradient(gaussian_filter(dsm, 6), CELL)) > .12
report["masked_share"] = round(float(masked), 3)
report["hillside_change_rms_m"] = round(float(np.sqrt(np.mean((dtm - dsm)[steep] ** 2))), 2)

OUT.mkdir(parents=True, exist_ok=True)
with rasterio.open(OUT / "dtm.tif", "w", driver="GTiff", dtype="float32", count=1, crs=LOCAL, transform=TR,
                   width=W, height=H, compress="deflate", predictor=3) as d:
    d.write(dtm.astype("float32"), 1)

index, blob, base = [], [], float(np.floor(dtm.min()) - 1)
n = np.arange(33) * STEP
for cy in range(int(y0 // CHUNK), int(top // CHUNK)):
    for cx in range(int(x0 // CHUNK), int((x0 + W * CELL) // CHUNK)):
        if bd.intersects(shapely.box(cx * CHUNK, cy * CHUNK, (cx + 1) * CHUNK, (cy + 1) * CHUNK)):
            gx, gy = np.meshgrid(cx * CHUNK + n, cy * CHUNK + n)
            q = np.round((sample(dtm, gx, gy) - base) * 100).astype("<u2")
            index.append({"chunk": f"{cx}_{cy}", "offset": len(blob) * 33 * 33 * 2, "min": round(base + q.min() / 100, 2), "max": round(base + q.max() / 100, 2)})
            blob.append(q)
(OUT / "terrain.bin").write_bytes(b"".join(b.tobytes() for b in blob))
save("terrain.json", {"schema": "ganja.terrain/1", "crs": PROJ, "datum": "EGM2008", "chunk_m": CHUNK, "samples": 33,
                      "base_m": base, "unit_m": .01, "source": "Copernicus DEM GLO-30", "chunks": index})
pos = {c["chunk"]: i for i, c in enumerate(index)}
seams = [int(abs(blob[i][:, -1].astype(int) - blob[pos[k]][:, 0]).max()) for c, i in pos.items()
         if (k := f"{int(c.split('_')[0]) + 1}_{c.split('_')[1]}") in pos]
report.update(chunks=len(index), seam_error_cm=max(seams), bytes=len(blob) * 33 * 33 * 2)
save("terrain_report.json", report, indent=1)
print(json.dumps(report, indent=1))
