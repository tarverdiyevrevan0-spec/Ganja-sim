import json,sys,collections,pathlib
root=pathlib.Path("public/data")
raw=json.load(open(sys.argv[1]))
osm={o["type"][0]+str(o["id"]):o for o in raw["elements"]}
m=json.load(open(root/"manifest.json"))
assert m["stats"]["fetchedAt"]==raw["osm3s"]["timestamp_osm_base"]
counts=collections.defaultdict(set)
for ch in m["chunks"]:
 data=json.load(open(root/"chunks"/("c_"+ch["key"]+".json")))
 for key in ("buildings","roads","areas","railways","aeroways","waterways"):
  for f in data[key]:
   ref=f["id"].split("_")[0]
   assert ref in osm,ref
   counts[key].add(f["id"])
   if key=="buildings":
    assert osm[ref]["tags"]["building"]!="no"
    assert f["heightSource"]!="estimated" or f["height"]==0
for p in m["points"]:
 assert p["kind"] in osm["n"+str(p["id"])]["tags"].values()
for lm in m["landmarks"]:
 assert lm["id"].split('_')[0] in osm and not lm.get("hasCustomModel")
print(json.dumps(dict(stamp=m["stats"]["fetchedAt"],features={k:len(v) for k,v in counts.items()},nodes=collections.Counter(p['kind'] for p in m['points'])),indent=2))
