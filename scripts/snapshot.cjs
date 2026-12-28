const fs=require('node:fs')
const {compileMap}=require('esbuild').buildSync({entryPoints:['src/geo/compileMap.ts'],bundle:true,platform:'node',write:false}).outputFiles.map(f=>{let module={exports:{}};new Function('module',f.text)(module);return module.exports})[0]
const load=p=>JSON.parse(fs.readFileSync(p))
const base='public/data/'
const {manifest,chunks}=compileMap(load(process.argv[2]),load(base+'boundary.json'),load(base+'manifest.json').elevation)
console.log(manifest.stats,manifest.points.reduce((a,p)=>(a[p.kind]=(a[p.kind]||0)+1,a),{}))
for(const {key} of manifest.chunks)fs.writeFileSync(base+'chunks/c_'+key+'.json',JSON.stringify(chunks.get(key)))
fs.writeFileSync(base+'manifest.json',JSON.stringify(manifest,null,2))
