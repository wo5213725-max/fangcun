import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createGateway} from '../server.js';
const origin='http://127.0.0.1:43128',token='t'.repeat(48),thread='resource-test';
const config=(root:string)=>({host:'127.0.0.1' as const,port:43128,dataDir:root,workspaceRoot:root,webRoot:root,codexPath:'codex',allowedOrigins:new Set([origin]),lanOrigins:new Set<string>(),clientOrigins:{lan:[],public:[]},controlToken:token,controlTokenPath:null,requestTimeoutMs:500});
const headers={authorization:`Bearer ${token}`,host:'127.0.0.1:43128'};
const pathOf=(value:string)=>{const u=new URL(value,origin);return u.pathname+u.search};

test('references survive restart, missing/recreated/changed sources stay current without snapshots',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relay-current-'));let g=await createGateway(config(root));
 try{
  const path=join(root,'outside','file.txt');const [r]=await g.threadMedia.register(thread,[{turnId:'t',path,displayName:'file.txt',hintedKind:'file',allowedRoot:join(root,'unrelated')}]);assert(r);
  assert.equal((await g.app.inject({url:r.media.url.split('?')[0]+'/status',headers})).json().data.status,'missing');
  assert.equal((await g.threadMedia.status(thread,r.media.id)).status,'missing');
  await mkdir(join(root,'outside'));await writeFile(path,'before');
  const old=await g.threadMedia.status(thread,r.media.id);assert.equal(old.status,'ready');
  await g.close();g=await createGateway(config(root));
  assert.equal((await g.app.inject({url:r.media.url,headers})).body,'before');
  await writeFile(path,'after changed');assert.notEqual((await g.threadMedia.status(thread,r.media.id)).version,old.version);
  assert.equal((await g.app.inject({url:r.media.url,headers})).body,'after changed');
  await rm(path);const missing=await g.app.inject({url:r.media.url,headers});assert.equal(missing.statusCode,404);assert.match(missing.body,/SOURCE_FILE_MISSING/);
  assert.equal((await g.app.inject({url:r.media.url})).statusCode,401);
  assert.equal((await g.app.inject({url:r.media.url.replace(thread,'other'),headers})).statusCode,404);
 }finally{await g.close();await rm(root,{recursive:true,force:true})}
});

test('online HTML keeps separate dependencies, nested styles/scripts/data, signed exact resources and byte ranges',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relay-view-'));const g=await createGateway(config(root));
 try{
  await mkdir(join(root,'page'));await mkdir(join(root,'shared'));await mkdir(join(root,'page','css'));await mkdir(join(root,'page','js'));
  await writeFile(join(root,'shared','pic.png'),Buffer.from([137,80,78,71,13,10,26,10]));
  await writeFile(join(root,'page','css','main.css'),'.x{background:url(../../shared/pic.png)}');
  await writeFile(join(root,'page','js','main.js'),"import './other.js'; fetch('../data.json');");await writeFile(join(root,'page','js','other.js'),'export const x=1;');await writeFile(join(root,'page','data.json'),'{"ok":true}');
  await writeFile(join(root,'page','view.html'),'<link rel="stylesheet" href="css/main.css"><img src="../shared/pic.png"><img src="missing.png"><script type="module" src="js/main.js"></script><a href="../shared/pic.png">原图</a>');
  const [r]=await g.threadMedia.register(thread,[{turnId:'t',path:join(root,'page','view.html'),displayName:'view.html',hintedKind:'file'}]);assert(r);
  const preview=await g.app.inject({url:r.media.previewUrl!,headers});assert.equal(preview.statusCode,200);assert(!preview.body.includes('data:image/png;base64'));assert.match(preview.body,/源文件不存在/);
  const csp=String(preview.headers['content-security-policy']);assert.match(csp,/sandbox allow-scripts/);assert(!csp.includes('allow-same-origin'));assert.match(csp,/connect-src http:\/\/127\.0\.0\.1:43128\/api\/v1\/view-resources\//);
  const refs=[...preview.body.matchAll(/(?:src|href)="([^"]*view-resources[^"]+)"/g)].map(m=>m[1]!.replaceAll('&amp;','&'));
  const image=refs.find(x=>x.includes('filename=pic.png'))!;assert(image);
  assert.equal((await g.app.inject({url:pathOf(image),headers:{host:'127.0.0.1:43128',range:'bytes=0-3'}})).statusCode,206);
  const partial=await g.app.inject({url:pathOf(image),headers:{host:'127.0.0.1:43128',range:'bytes=0-3'}});assert.equal(partial.rawPayload.length,4);assert.equal(partial.headers['content-range'],'bytes 0-3/8');
  assert.equal((await g.app.inject({url:pathOf(image.replace('kind=image','kind=data')),headers})).statusCode,404);
  const css=await g.app.inject({url:pathOf(refs.find(x=>x.includes('kind=style'))!),headers});assert.equal(css.statusCode,200);assert.match(css.body,/view-resources/);
  const js=await g.app.inject({url:pathOf(refs.find(x=>x.includes('kind=script'))!),headers});assert.equal(js.statusCode,200);assert.match(js.body,/view-resources/);assert.equal(js.headers['access-control-allow-origin'],'*');
  assert.equal((await g.app.inject({url:pathOf(image).replace(thread,'other'),headers})).statusCode,404);
  const download=await g.app.inject({url:r.media.url+'&disposition=attachment',headers});assert.match(download.body,/src="\.\.\/shared\/pic.png"/);
 }finally{await g.close();await rm(root,{recursive:true,force:true})}
});

test('internet-marked HTML cannot acquire local dependencies merely by being opened', {skip:process.platform!=='win32'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'relay-zone-'));const g=await createGateway(config(root));
 try{const page=join(root,'download.html');await writeFile(page,'<img src="local.png">');await writeFile(page+':Zone.Identifier','[ZoneTransfer]\r\nZoneId=3\r\n');await writeFile(join(root,'local.png'),'private');const [r]=await g.threadMedia.register(thread,[{turnId:'t',path:page,displayName:'download.html',hintedKind:'file'}]);assert(r);const res=await g.app.inject({url:r.media.previewUrl!,headers});assert.equal(res.statusCode,200);assert.match(res.body,/互联网来源标记/);assert.match(res.body,/src="about:blank"/)}finally{await g.close();await rm(root,{recursive:true,force:true})}
});

test('pre-migration opaque link rehydrates from its original conversation without directory grants',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relay-legacy-'));const g=await createGateway(config(root));
 try{
  const id='01a1ce49-20ed-7a40-b477-f8067c356482',path=join(root,'old-output.txt');await writeFile(path,'legacy current file');
  const {ThreadMediaStore}=await import('./thread-media-store.js');const oldStore=new ThreadMediaStore();const [old]=await oldStore.register(id,[{turnId:'old',path,displayName:'old-output.txt',hintedKind:'file'}]);assert(old);
  let reads=0;Object.defineProperty(g.manager,'request',{value:async(method:string)=>{reads++;if(method==='thread/read')return {thread:{id,cwd:join(root,'other-workspace')}};if(method==='thread/turns/list')return {data:[{id:'old',items:[{id:'answer',type:'agentMessage',text:`[file](<${path}>)`}]}],nextCursor:null};throw Error('unexpected '+method)}});
  const response=await g.app.inject({url:old.media.url,headers});assert.equal(response.statusCode,200);assert.equal(response.body,'legacy current file');assert(reads>0);const count=reads;assert.equal((await g.app.inject({url:old.media.url,headers})).body,'legacy current file');assert.equal(reads,count);
 }finally{await g.close();await rm(root,{recursive:true,force:true})}
});

test('local HTML cannot escape its trustRoot to read sensitive files and locks down https exfiltration when local grants exist',async()=>{
 const base=await mkdtemp(join(tmpdir(),'relay-trustroot-'));
 const dataDir=join(base,'data'), workspace=join(base,'workspace'), secretDir=join(base,'outside-secret');
 try{
  await mkdir(dataDir,{recursive:true});await mkdir(workspace,{recursive:true});await mkdir(secretDir,{recursive:true});
  const secretToken=join(dataDir,'control-token.txt');await writeFile(secretToken,'super-secret-token-value');
  const outsideFile=join(secretDir,'secret.txt');await writeFile(outsideFile,'outside-secret-content');
  const localImg=join(workspace,'ok.png');await writeFile(localImg,Buffer.from([137,80,78,71,13,10,26,10]));
  const jsPath=join(workspace,'app.js');
  await writeFile(jsPath,`fetch("${secretToken.replaceAll('\\','/')}");fetch("${outsideFile.replaceAll('\\','/')}");`);
  const page=join(workspace,'review.html');
  await writeFile(page,'<img src="ok.png"><script src="app.js"></script>');
  const g=await createGateway({...config(dataDir),workspaceRoot:workspace});
  try{
   const [r]=await g.threadMedia.register(thread,[{turnId:'t',path:page,displayName:'review.html',hintedKind:'file'}]);assert(r);
   const preview=await g.app.inject({url:r.media.previewUrl!,headers:{authorization:`Bearer ${token}`,host:'127.0.0.1:43128'}});
   assert.equal(preview.statusCode,200);
   const csp=String(preview.headers['content-security-policy']);
   assert.doesNotMatch(csp,/https:/);
   const refs=[...preview.body.matchAll(/(?:src|href)="([^"]*view-resources[^"]+)"/g)].map(m=>m[1]!.replaceAll('&amp;','&'));
   const js=await g.app.inject({url:pathOf(refs.find(x=>x.includes('kind=script'))!),headers:{authorization:`Bearer ${token}`,host:'127.0.0.1:43128'}});
   assert.equal(js.statusCode,200);
   assert.doesNotMatch(js.body,/view-resources/);
  }finally{await g.close();}
 }finally{await rm(base,{recursive:true,force:true})}
});
