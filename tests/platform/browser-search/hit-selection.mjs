import {createServer} from 'node:http';
import {readFile,writeFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {spawn} from 'node:child_process';
const root=process.cwd();
const release=process.env.SEARCH_BROWSER_DIST ?? root+'/target/search-browser';
const [engine,executable,output]=process.argv.slice(2);
const store=stripTypeScriptTypes(await readFile(root+'/browser/glue/src/search-store.ts','utf8')).replace('../../../target/search-browser/openpaper_search','./openpaper_search.js');
const contents=new Map();
for(const [uri,type,source] of [
 ['/store.js','text/javascript',store],
 ['/worker.js','text/javascript',await readFile(root+'/tests/platform/browser-search/scenario.js')],
 ['/openpaper_search.js','text/javascript',await readFile(release+'/openpaper_search.js')],
 ['/openpaper_search_bg.wasm','application/wasm',await readFile(release+'/openpaper_search_bg.wasm')]]) contents.set(uri,[type,source]);
const w=root;
const scripts=w+'/tests/platform/browser-search/';
for(const [uri,path] of [['/hit-selection.js',scripts+'hit-selection.js'],['/captured-reader.js',w+'/crates/ui/captured-reader.js'],['/reading-position.js',w+'/crates/ui/reading-position.js']]) contents.set(uri,['text/javascript',await readFile(path)]);
const original=contents.get('/worker.js')[1].toString().replace('(await navigator.storage.estimate()).usage','(await navigator.storage?.estimate?.())?.usage ?? null');
contents.set('/worker.js',['text/javascript',original+'\n'+await readFile(scripts+'hit-worker.js','utf8')]);
contents.set('/', ['text/html','<!doctype html><body><script type="module" src="/hit-selection.js"></script>']);
const server=createServer(async(req,res)=>{
 if(req.url==='/result'&&req.method==='POST'){let b='';for await(const c of req)b+=c;
 await writeFile(output,b);res.end('saved');finish(JSON.parse(b).error?1:0);return}
 const v=contents.get(req.url);if(!v){res.writeHead(404).end();return}
 res.setHeader('Content-Type',v[0]);res.end(v[1])
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const url='http://127.0.0.1:'+server.address().port;
const args=engine==='firefox'?['--headless','--no-remote','--profile',process.env.PROFILE,url]:engine==='chromium'?['--headless','--no-sandbox','--disable-dev-shm-usage','--user-data-dir='+process.env.PROFILE,url]:[url];
const proc=spawn(executable,args,{stdio:['ignore','inherit','inherit'],detached:true});
let done=false;
const stop=setTimeout(()=>{console.error('No workload result after 150 seconds');finish(2)},150000);
function finish(code){if(done)return;done=true;clearTimeout(stop);try{process.kill(-proc.pid,'SIGTERM')}catch{}server.close();setTimeout(()=>process.exit(code),400)}
proc.on('exit',(code,signal)=>{if(!done){console.error('early exit',code,signal);finish(3)}});
