"""Turn a fresh dist/ build into a double-clickable offline copy."""
import base64,json,re,gzip,sys
from pathlib import Path
root=Path('dist')
pack={ './'+p.relative_to(root).as_posix():base64.b64encode(gzip.compress(p.read_bytes(),compresslevel=6,mtime=0)).decode() for p in (root/'data').rglob('*') if p.is_file() }
html=(root/'index.html').read_text()
js=next((root/'assets').glob('*.js')).read_text().replace('</script','<\\/script')
css=next((root/'assets').glob('*.css')).read_text()
html=re.sub(r'<script type="module".*?</script>','',html)
html=re.sub(r'<link rel="stylesheet".*?>',lambda _: '<style>'+css+'</style>',html)
bootstrap="""const localData=PACK;
const nativeFetch=window.fetch.bind(window);
window.fetch=async function(input,options){
 const encoded=localData[input];
 if(!encoded)return nativeFetch(input,options);
 const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
 return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')));
};
""".replace('PACK',json.dumps(pack))
Path(sys.argv[1]).write_text(html.replace('</body>','<script>'+bootstrap+'</script><script type="module">'+js+'</script></body>'))
