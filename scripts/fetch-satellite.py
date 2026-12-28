"""Build a georeferenced ground texture for the terrain plane from free satellite data.

Source: EOX Sentinel-2 cloudless layer for 2017 (s2cloudless-2017_3857), released under
Creative Commons Attribution 4.0 (Contains modified Copernicus Sentinel data 2017).
No account, no key. Output: public/data/imagery/ganja-s2cloudless-2017.jpg + satellite.json
The image is in Web Mercator and cropped to the exact lat/lon bounds of the terrain plane,
so the viewer can map world metres -> Web Mercator -> UV without guessing.
"""
import io, json, math, os, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "public" / "data" / "imagery"
LAYER, ZOOM, YEAR = "s2cloudless-2017_3857", 14, "2017"
TILE = "https://tiles.maps.eox.at/wmts/1.0.0/{layer}/default/g/{z}/{row}/{col}.jpg"
# Terrain plane in terrain.ts: PlaneGeometry(27000, 22500) translated to (1650, 425)
PLANE = dict(cx=1650.0, cz=425.0, w=27000.0, h=22500.0)
# Same constants as src/geo/projection.ts
LAT0, LON0, A, E2 = 40.6828, 46.3606, 6378137.0, 0.00669437999014
phi = math.radians(LAT0); d = math.sqrt(1 - E2 * math.sin(phi) ** 2)
M_LAT = A * (1 - E2) / d ** 3 * math.pi / 180
M_LON = A / d * math.cos(phi) * math.pi / 180


def lonlat(x, z):
    return (LON0 + x / M_LON, LAT0 - z / M_LAT)


def mercator(lon, lat):
    n = 2 ** ZOOM
    return ((lon + 180) / 360 * n, (1 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2 * n)


def fetch(row, col):
    for attempt in range(4):
        try:
            req = urllib.request.Request(TILE.format(layer=LAYER, z=ZOOM, row=row, col=col), headers={"User-Agent": "ganja-1to1/0.6 (offline satellite ground)"})
            return row, col, urllib.request.urlopen(req, timeout=40).read()
        except OSError:
            time.sleep(1.5 * (attempt + 1))
    raise SystemExit(f"tile {row}/{col} failed")


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    west, north = lonlat(PLANE["cx"] - PLANE["w"] / 2, PLANE["cz"] - PLANE["h"] / 2)
    east, south = lonlat(PLANE["cx"] + PLANE["w"] / 2, PLANE["cz"] + PLANE["h"] / 2)
    x0, y0 = mercator(west, north); x1, y1 = mercator(east, south)
    c0, r0, c1, r1 = int(x0), int(y0), int(x1), int(y1)
    cols, rows = range(c0, c1 + 1), range(r0, r1 + 1)
    print(f"bounds lon {west:.5f}..{east:.5f}  lat {south:.5f}..{north:.5f}  tiles {len(cols)}x{len(rows)} = {len(cols) * len(rows)}")
    mosaic = Image.new("RGB", (len(cols) * 256, len(rows) * 256))
    with ThreadPoolExecutor(8) as pool:
        jobs = [(r, c) for r in rows for c in cols]
        for i, (row, col, raw) in enumerate(pool.map(lambda rc: fetch(*rc), jobs), 1):
            try:
                im = Image.open(io.BytesIO(raw)).convert("RGB")
            except Exception:
                continue
            mosaic.paste(im.resize((256, 256)), ((col - c0) * 256, (row - r0) * 256))
            if i % 40 == 0:
                print(f"  {i}/{len(jobs)} tiles", flush=True)
    px = lambda v: (v - c0) * 256
    crop = mosaic.crop((round(px(x0)), round((y0 - r0) * 256), round(px(x1)), round((y1 - r0) * 256)))
    # 4096 px wide keeps 7-8 m per pixel on this 27 km plane and about 30 MB of GPU memory with mips
    ratio = min(1.0, 4096 / crop.width)
    out = crop.resize((round(crop.width * ratio), round(crop.height * ratio)), Image.LANCZOS)
    out.save(OUT / "ganja-s2cloudless-2017.jpg", quality=80, optimize=True, progressive=True)
    meta = {"schema": "ganja.satellite/1", "file": "ganja-s2cloudless-2017.jpg", "zoom": ZOOM, "crs": "EPSG:3857",
            "west": west, "east": east, "north": north, "south": south, "mercator": [x0 / 2 ** ZOOM, y0 / 2 ** ZOOM, x1 / 2 ** ZOOM, y1 / 2 ** ZOOM],
            "width": out.width, "height": out.height, "acquired": YEAR,
            "source": "EOX Sentinel-2 cloudless (s2cloudless-2017_3857), EOX IT Services GmbH",
            "credit": "Contains modified Copernicus Sentinel data 2017",
            "licence": "Creative Commons Attribution 4.0 International (CC BY 4.0)", "licenceUrl": "https://creativecommons.org/licenses/by/4.0/",
            "note": "Historic cloudless composite, not a live image. Classified and colour-adjusted by EOX."}
    (OUT / "satellite.json").write_text(json.dumps(meta, indent=1))
    print("wrote", out.size, (OUT / "ganja-s2cloudless-2017.jpg").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
