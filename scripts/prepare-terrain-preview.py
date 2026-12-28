"""Build a separate high-resolution terrain preview from a local GLO-30 GeoTIFF.

Usage: python3 scripts/prepare-terrain-preview.py /path/to/glo30.tif
Dependencies: numpy, scipy, rasterio, shapely.
Never overwrites the production elevation.json. No network calls.
"""
import argparse, hashlib, json, math
from pathlib import Path
import numpy as np
from scipy.ndimage import gaussian_filter, binary_dilation, map_coordinates
import rasterio
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.warp import reproject, Resampling
from shapely.geometry import Polygon, LineString

ROOT=Path(__file__).resolve().parents[1]
DATA=ROOT/'public/data'
OUT=ROOT/'audit'
SOURCE_URL='https://opentopography.s3.sdsc.edu/raster/COP30/COP30_hh/Copernicus_DSM_10_N40_00_E046_00_DEM.tif'

def read(p): return json.loads(p.read_text())
def main():
    parser=argparse.ArgumentParser(__doc__)
    parser.add_argument('source',type=Path)
    args=parser.parse_args()
    baseline=read(DATA/'elevation.json')
    manifest=read(DATA/'manifest.json')
    lat0,lon0=manifest['originLat'],manifest['originLon']
    phi=math.radians(lat0); a=6378137.; e2=.00669437999014; d=math.sqrt(1-e2*math.sin(phi)**2)
    lat_m=a*(1-e2)/d**3*math.pi/180
    lon_m=a/d*math.cos(phi)*math.pi/180
    x0,x1,z0,z1=(baseline[k] for k in ('minX','maxX','minZ','maxZ'))
    cols,rows=math.ceil((x1-x0)/30)+1,math.ceil((z1-z0)/30)+1
    dx,dz=(x1-x0)/(cols-1),(z1-z0)/(rows-1)
    # Raster pixel centres equal the exact game grid vertices. Rows progress south.
    geographic=from_origin(lon0+(x0-dx/2)/lon_m,lat0-(z0-dz/2)/lat_m,dx/lon_m,dz/lat_m)
    local=from_origin(x0-dx/2,-z0+dz/2,dx,dz)
    raw=np.full((rows,cols),np.nan,np.float32)
    with rasterio.open(args.source) as src:
        if src.crs is None: raise ValueError('Source has no CRS')
        reproject(rasterio.band(src,1),raw,src_transform=src.transform,src_crs=src.crs,
                  src_nodata=src.nodata,dst_transform=geographic,dst_crs='EPSG:4326',
                  dst_nodata=np.nan,resampling=Resampling.bilinear)
    if not np.isfinite(raw).all() or raw.min()<-100 or raw.max()>5000:
        raise ValueError('Invalid or missing elevation samples; no file written.')
    # Build masks from the actual game's OSM footprints, including courtyard holes.
    # Keep them in X/east, north=-Z coordinates for rasterization.
    buildings=[]; rail={}
    for path in sorted((DATA/'chunks').glob('c_*.json')):
        chunk=read(path)
        for b in chunk['buildings']:
            ring=lambda r: list(zip(r[::2],[-v for v in r[1::2]]))
            poly=Polygon(ring(b['ring']),[ring(h) for h in b.get('holes',[])])
            if not poly.is_valid: poly=poly.buffer(0)
            if not poly.is_empty: buildings.append((poly,b))
        for r in chunk.get('railways',[]):
            if r['kind']=='rail' and not r.get('bridge') and not r.get('tunnel'):
                rail[r['id']]=r
    mask=lambda shapes: rasterize(shapes,raw.shape,transform=local,fill=0,dtype='uint8').astype(bool) if shapes else np.zeros(raw.shape,bool)
    tall=mask([(p.buffer(15),1) for p,b in buildings if b['height']>=9])
    low=mask([(p,1) for p,b in buildings if b['height']<9])
    dense=gaussian_filter(low.astype(np.float32),1.0)>.35
    smooth=gaussian_filter(raw,4)
    grade=np.hypot(*np.gradient(smooth,dz,dx))
    bumps=binary_dilation((raw-smooth>2)&(grade<.06),iterations=1)
    bad=tall|dense|bumps
    keep=(~bad).astype(np.float32)
    cleaned=raw.copy(); todo=bad.copy()
    for sigma in (1.33,2.67,5.33,10.67):
        weights=gaussian_filter(keep,sigma)
        valid=todo&(weights>.08)
        cleaned[valid]=(gaussian_filter(raw*keep,sigma)/np.maximum(weights,1e-6))[valid]
        todo &= ~valid
    # If remaining excluded samples have no trustworthy neighbours, stop, never invent.
    if todo.any(): raise ValueError(f'Could not refill {int(todo.sum())} masked samples')
    slope=np.hypot(*np.gradient(gaussian_filter(cleaned,2),dz,dx))
    blend=np.clip((slope-.04)/.08,0,1)
    cleaned=cleaned*blend+gaussian_filter(cleaned,1.67)*(1-blend)
    def sample(grid,x,z,gx0=x0,gz0=z0,gdx=dx,gdz=dz):
        return map_coordinates(grid,[(np.asarray(z)-gz0)/gdz,(np.asarray(x)-gx0)/gdx],order=1,mode='nearest')
    baseline_grid=np.asarray(baseline['heights'],np.float32).reshape(baseline['rows'],baseline['cols'])
    def old_sample(x,z):return sample(baseline_grid,x,z,baseline['minX'],baseline['minZ'],(baseline['maxX']-baseline['minX'])/(baseline['cols']-1),(baseline['maxZ']-baseline['minZ'])/(baseline['rows']-1))
    def metrics(fn):
        slopes=[]; building_ranges=[]
        for p,b in buildings:
            if b['buildingType']=='apartments' and b['height']>=15 and p.area>=400:
                r=p.exterior if p.geom_type=='Polygon' else max(p.geoms,key=lambda g:g.area).exterior
                pts=np.asarray(r.coords)
                v=fn(pts[:,0],-pts[:,1]); building_ranges.append(float(v.max()-v.min()))
        for r in rail.values():
            line=LineString(list(zip(r['points'][::2],r['points'][1::2])))
            if line.length<120: continue
            # Measure 60m segments. Exclude geometry outside the preview extent.
            pts=np.asarray([[line.interpolate(t).x,line.interpolate(t).y] for t in np.arange(0,line.length,60)])
            valid=(pts[:,0]>=x0)&(pts[:,0]<=x1)&(pts[:,1]>=z0)&(pts[:,1]<=z1)
            v=fn(pts[:,0],pts[:,1]); slopes.extend((abs(np.diff(v))/60*100)[valid[:-1]&valid[1:]].tolist())
        return {'apartment_footprint_height_range_median_m':float(np.median(building_ranges)),
                'apartment_samples':len(building_ranges),'rail_segments':len(slopes),
                'rail_grade_over_2_pct':float(np.mean(np.asarray(slopes)>2)*100)}
    # Keep the original game world datum at Y=0. GLO-30 is EGM2008, original SRTM EGM96;
    # anchor preview to the original centre height by a constant offset, not a full datum conversion.
    raw_origin=float(sample(raw,[0],[0])[0]); cleaned_origin=float(sample(cleaned,[0],[0])[0])
    offset=manifest['originElevation']-cleaned_origin
    adjusted=cleaned+offset
    if not np.isfinite(adjusted).all():raise ValueError('Non-finite cleaned terrain')
    heights=np.round(adjusted.astype(np.float64),2)
    out={
        'source':'Copernicus GLO-30 — cleaned terrain preview (origin-aligned)',
        'attribution':'Copernicus DEM GLO-30 (DLR/Airbus, EU/ESA), via OpenTopography; derived terrain preview',
        'isReal':True,'minX':x0,'maxX':x1,'minZ':z0,'maxZ':z1,'cols':cols,'rows':rows,
        'baseElevation':manifest['originElevation'],'minElevation':float(heights.min()),'maxElevation':float(heights.max()),
        'heights':heights.ravel().tolist(),
        'preview':True,'verticalDatum':'EGM2008 source; constant origin alignment to existing SRTM world, not a geoid conversion',
        'sourceUrl':SOURCE_URL,'sourceSha256':hashlib.sha256(args.source.read_bytes()).hexdigest()
    }
    report={
        'source':out['source'],'source_url':SOURCE_URL,'source_sha256':out['sourceSha256'],
        'samples':rows*cols,'rows':rows,'cols':cols,'spacing_x_m':dx,'spacing_z_m':dz,
        'source_origin_egm2008_m':raw_origin,'cleaned_origin_egm2008_m':cleaned_origin,
        'origin_alignment_offset_m':offset,'masked_fraction':float(bad.mean()),
        'min_preview_m':out['minElevation'],'max_preview_m':out['maxElevation'],
        'metrics':{'old':metrics(old_sample),'raw':metrics(lambda x,z: sample(raw,x,z)),
                   'cleaned':metrics(lambda x,z: sample(cleaned,x,z))},
        'note':'No survey validation. Cleaning is an estimated bare-earth approximation. Metrics differ from Arena methodology. Datum alignment is provisional. Production data untouched.'
    }
    OUT.mkdir(exist_ok=True)
    (DATA/'elevation-preview.json').write_text(json.dumps(out,separators=(',',':')))
    (OUT/'terrain-preview-report.json').write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps(report,indent=2))
if __name__=='__main__':main()
