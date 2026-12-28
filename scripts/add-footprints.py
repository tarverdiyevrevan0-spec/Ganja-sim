"""Create an optional Microsoft footprint layer from the Azerbaijan 123000010 gzip."""
import gzip,json,sys,math,collections
from pathlib import Path
import shapely as sh
from shapely.geometry import Polygon,LineString
D=Path('public/data')
read=lambda p:json.loads(p.read_text())
def coords(r):return list(zip(r[::2],r[1::2]))
bd=read(D/'boundary.json')
boundary=sh.union_all([Polygon(coords(r)) for r in bd['outerRingsXZ']])
for r in bd['innerRingsXZ']:boundary=boundary.difference(Polygon(coords(r)))
sh.prepare(boundary)
block=[];seen=set(); chunks=collections.defaultdict(list)
for f in sorted((D/'chunks').glob('c*.json')):
 c=read(f)
 for b in c['buildings']:block.append(Polygon(coords(b['ring'])).buffer(2))
 for a in c['areas']:
  if a['kind'] in ('water','pitch','cemetery','parking','plaza','platform'): block.append(Polygon(coords(a['ring'])).buffer(0))
 for layer in ['roads','railways','waterways','aeroways']:
  for r in c[layer]:
   if (layer,r['id']) in seen:continue
   seen.add((layer,r['id']))
   line=coords(r['points'])
   block.append(Polygon(line).buffer(0) if r.get('isPolygon') else LineString(line).buffer(r['width']/2+.5))
tree=sh.STRtree(block); kept=[];count=collections.Counter();spatial=collections.defaultdict(list)
with gzip.open(sys.argv[1],'rt') as stream:
 for n,line in enumerate(stream):
  feature=json.loads(line); geom=feature['geometry']
  if geom['type']!='Polygon' or len(geom['coordinates'])!=1:continue
  r=geom['coordinates'][0]
  if not (46.24<r[0][0]<46.52 and 40.59<r[0][1]<40.76):continue
  pts=[(round((lon-46.3606)*84537.242436,1),round((40.6828-lat)*111047.781759,1)) for lon,lat in r[:-1]]
  if len(set(pts))<3:continue
  p=Polygon(pts)
  if not boundary.contains(p):continue
  count['inside']+=1
  if not p.is_valid or not 20<=p.area<=2500 or p.length**2/p.area>65:count['shapeReject']+=1;continue
  if len(tree.query(p,predicate='intersects')):count['conflict']+=1;continue
  x,z=p.centroid.coords[0];cx,cz=math.floor(x/500),math.floor(z/500)
  if any(p.intersects(q) for i in range(cx-1,cx+2) for j in range(cz-1,cz+2) for q in spatial[i,j]):count['duplicate']+=1;continue
  spatial[cx,cz].append(p)
  chunks[f'{cx}_{cz}'].append(dict(id=f'ms-123000010-{n}',ring=[v for pt in pts for v in pt],height=4.5,minHeight=0,heightSource='estimated',buildingType='yes'))
  count['accepted']+=1
(D/'ms-buildings.json').write_text(json.dumps(chunks,separators=(',',':')))
report=dict(counts=count,chunks=len(chunks),densest=max(chunks,key=lambda k:len(chunks[k])),source='Microsoft Global ML Building Footprints, Azerbaijan 123000010, 2026-11-12',note='Machine-inferred footprints, estimated 4.5 m heights. No field verification.')
Path('audit/ms-buildings.json').write_text(json.dumps(report,indent=2))
print(report)
