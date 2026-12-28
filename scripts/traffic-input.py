"""From the Geofabrik Azerbaijan extract, keep only ways present in the game."""
import osmium,json,sys,pathlib
D=pathlib.Path('public/data')
dest=pathlib.Path(sys.argv[2]);dest.mkdir(exist_ok=True,parents=True)
roads={int(r['id'][1:]):r for f in (D/'chunks').glob('c*.json') for r in json.loads(f.read_text())['roads']}
ways=[];controls=[]
class Reader(osmium.SimpleHandler):
 def node(self,n):
  if n.tags.get('highway')=='traffic_signals' or n.tags.get('railway')=='level_crossing':
   if 46.24<n.location.lon<46.52 and 40.59<n.location.lat<40.76: controls.append(dict(type='node',id=n.id,tags=dict(n.tags)))
 def way(self,w):
  if w.id not in roads or not w.tags.get('highway'):return
  if not all(n.location.valid() for n in w.nodes):return
  r=roads[w.id]
  geom=[dict(lon=n.lon,lat=n.lat) for n in w.nodes]
  if len(geom)<2:return
  # Avoid running traffic over a changed road absent from this map.
  from shapely.geometry import LineString
  if LineString([((p['lon']-46.3606)*84537.242436,(40.6828-p['lat'])*111047.781759) for p in geom]).hausdorff_distance(LineString(list(zip(r['points'][::2],r['points'][1::2]))))>1.5:return
  ways.append(dict(id=w.id,tags=dict(w.tags),nodes=[n.ref for n in w.nodes],geometry=geom,width=r['width']))
 def relation(self,r):
  if r.tags.get('type')=='restriction' and any(m.type=='w' and m.ref in roads for m in r.members):
   controls.append(dict(type='relation',id=r.id,tags=dict(r.tags),members=[dict(type={'n':'node','w':'way','r':'relation'}[m.type],role=m.role,ref=m.ref) for m in r.members]))
Reader().apply_file(sys.argv[1],locations=True,idx='sparse_mem_array')
for name,items in [('roads',ways),('control',controls)]:
 (dest/(name+'.json')).write_text(json.dumps(dict(elements=items)))
print(len(ways),len(controls))
