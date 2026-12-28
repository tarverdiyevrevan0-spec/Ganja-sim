"""Download every input for Ganja. Free, no API key, no account.

  python 01_fetch.py            OSM, Overture, Microsoft, WorldCover, all DEM candidates
  python 01_fetch.py --gba      also GlobalBuildingAtlas (208 MB, CC BY-NC 4.0: read the licence)
"""
import csv, io, sys, time, urllib.parse, urllib.request
import duckdb, rasterio
from common import BBOX, DATA, OVERTURE, RELATION

W, S, E, N = BBOX
OSM_BBOX = f"{S},{W},{N},{E}"
OVERPASS = ["https://overpass-api.de/api/interpreter",
            "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
            "https://overpass.kumi.systems/api/interpreter"]
QUERIES = {
    "boundary.json": f"relation({RELATION});out geom;",
    "buildings.json": f'(way["building"]({OSM_BBOX});relation["building"]({OSM_BBOX}););out meta geom;',
    "roads.json": f'way["highway"]({OSM_BBOX});out body geom;',
    "control.json": f'(relation["type"~"^restriction"]({OSM_BBOX});'
                    f'node["highway"~"traffic_signals|stop|give_way|crossing"]({OSM_BBOX});'
                    f'node["railway"="level_crossing"]({OSM_BBOX}););out body geom;',
    "transport.json": f'(way["aeroway"]({OSM_BBOX});way["railway"]({OSM_BBOX}););out body geom;',
}
OT = "https://opentopography.s3.sdsc.edu/raster"
RASTERS = {
    "glo30.tif": f"{OT}/COP30/COP30_hh/Copernicus_DSM_10_N40_00_E046_00_DEM.tif",
    "nasadem.tif": f"{OT}/NASADEM/NASADEM_be/NASADEM_HGT_n40e046.tif",
    "aw3d30.tif": f"{OT}/AW3D30/AW3D30_global/ALPSMLC30_N040E046_DSM.tif",
    "srtm90.tif": "/vsizip//vsicurl/https://srtm.csi.cgiar.org/wp-content/uploads/files/srtm_5x5/TIFF/srtm_46_04.zip/srtm_46_04.tif",
    "worldcover.tif": "https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N39E045_Map.tif",
}
MS_INDEX = "https://bfppub.blob.core.windows.net/%24web/2026-11-12/dataset-links.csv"
GBA = "https://huggingface.co/datasets/zhu-xlab/GBA.LoD1/resolve/main/Polygon/europe/e045_n45_e050_n40.geojson"


def overpass(name, query):
    body = urllib.parse.urlencode({"data": f"[out:json][timeout:170];{query}"}).encode()
    for attempt in range(9):
        try:
            req = urllib.request.Request(OVERPASS[attempt % 3], body, {"User-Agent": "ganja-1to1-pipeline/1.0"})
            raw = urllib.request.urlopen(req, timeout=180).read()
            if raw[:1] == b"{" and b'"remark"' not in raw[-400:]:   # "remark" = silently truncated result
                (DATA / name).write_bytes(raw)
                return
        except OSError as err:
            print("  retry:", err)
        time.sleep(5)
    sys.exit(f"Overpass failed for {name}")


def raster(name, url):
    """Read only the Ganja window, plus a margin for filters."""
    with rasterio.open(url if url.startswith("/vsi") else "/vsicurl/" + url) as src:
        win = src.window(W - .03, S - .03, E + .03, N + .03).round_offsets().round_lengths()
        prof = dict(driver="GTiff", dtype=src.dtypes[0], count=1, crs=src.crs, nodata=src.nodata,
                    width=win.width, height=win.height, transform=src.window_transform(win), compress="deflate")
        with rasterio.open(DATA / name, "w", **prof) as dst:
            dst.write(src.read(1, window=win), 1)


def overture():
    db = duckdb.connect()
    db.execute("INSTALL httpfs;LOAD httpfs;SET s3_region='us-west-2'")
    db.execute(f"""COPY (SELECT id, geometry, height, num_floors, sources
        FROM read_parquet('s3://overturemaps-us-west-2/release/{OVERTURE}/theme=buildings/type=building/*')
        WHERE bbox.xmin<={E} AND bbox.xmax>={W} AND bbox.ymin<={N} AND bbox.ymax>={S})
        TO '{DATA}/overture.parquet' (FORMAT parquet)""")


def microsoft():
    rows = csv.DictReader(io.StringIO(urllib.request.urlopen(MS_INDEX).read().decode()))
    for r in rows:
        if r["QuadKey"] in ("123000001", "123000010"):
            urllib.request.urlretrieve(r["Url"], DATA / f"ms_{r['QuadKey']}.csv.gz")


if __name__ == "__main__":
    DATA.mkdir(parents=True, exist_ok=True)
    jobs = [(n, lambda n=n, q=q: overpass(n, q)) for n, q in QUERIES.items()]
    jobs += [(n, lambda n=n, u=u: raster(n, u)) for n, u in RASTERS.items()]
    jobs += [("overture.parquet", overture), ("microsoft", microsoft)]
    if "--gba" in sys.argv:
        jobs.append(("gba.geojson", lambda: urllib.request.urlretrieve(GBA, DATA / "gba.geojson")))
    for name, job in jobs:
        t = time.time()
        job()
        print(f"{name:20}{time.time() - t:6.1f} s", flush=True)
