import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const threadId = process.env.FANGCUN_TEST_THREAD_ID ?? process.env.CODEX_THREAD_ID;
if (!threadId) throw new Error('An existing test thread ID is required');
const origin = process.env.FANGCUN_UI_ORIGIN ?? 'http://127.0.0.1:43127';
const controlOrigin = 'http://127.0.0.1:43127';
const adb = join(root, '.tools', 'android-toolchain', 'sdk', 'platform-tools', 'adb.exe');
execFileSync(adb, ['reverse', 'tcp:43127', 'tcp:43127']);
const appPid=execFileSync(adb,['shell','pidof','com.mioda.fangcun'],{encoding:'utf8'}).trim();
assert.match(appPid,/^\d+$/u);
execFileSync(adb,['forward','tcp:9222',`localabstract:webview_devtools_remote_${appPid}`]);
const token = (await readFile(join(process.env.LOCALAPPDATA, 'Fangcun', 'control-token.txt'), 'utf8')).trim();
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const targets = await fetch('http://127.0.0.1:9222/json/list').then(r => r.json());
const target = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
if (!target) throw new Error('Android WebView is not available');
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((yes, no) => { socket.addEventListener('open', yes, { once: true }); socket.addEventListener('error', no, { once: true }); });
let sequence = 0;
const calls = new Map();
const browserErrors = [];
socket.addEventListener('message', event => {
  const message = JSON.parse(String(event.data));
  if (message.method === 'Runtime.exceptionThrown') browserErrors.push(message.params.exceptionDetails);
  if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') browserErrors.push(message.params.entry);
  const call = calls.get(message.id);
  if (!call) return;
  calls.delete(message.id);
  clearTimeout(call.timer);
  message.error ? call.reject(new Error(message.error.message)) : call.resolve(message.result);
});
function send(method, params = {}) {
  return new Promise((resolveCall, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { calls.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
    calls.set(id, { resolve: resolveCall, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}
async function waitFor(expression) {
  const deadline = Date.now() + 20000;
  do {
    try { const value = await evaluate(expression); if (value) return value; } catch {}
    await new Promise(r => setTimeout(r, 200));
  } while (Date.now() < deadline);
  throw new Error(`WebView did not reach expected state: ${expression}`);
}
async function screenshot(name) {
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const path = join(root, 'dist', name);
  await writeFile(path, Buffer.from(image.data, 'base64'));
  return path;
}
async function touch(selector) {
  let point;
  for(let attempt=0;attempt<6;attempt++) {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center',behavior:'instant'})`);
    await new Promise(r=>setTimeout(r,180));
    point=await evaluate(`(() => {const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
    if(await evaluate(`document.elementFromPoint(${point.x},${point.y})?.closest(${JSON.stringify(selector)})!=null`))break;
  }
  assert.ok(point.y>0 && point.y<1000);
  assert.equal(await evaluate(`document.elementFromPoint(${point.x},${point.y})?.closest(${JSON.stringify(selector)})!=null`),true,'Tap target is obscured');
  const size=/Physical size: (\d+)x(\d+)/.exec(execFileSync(adb,['shell','wm','size'],{encoding:'utf8'}));
  const scale=Number(size[1])/await evaluate('innerWidth');
  execFileSync(adb,['shell','input','tap',String(Math.round(point.x*scale)),String(Math.round(point.y*scale))]);
}
function downloads() {
  return execFileSync(adb,['shell','ls -l /sdcard/DCIM/Fangcun 2>/dev/null || true'],{encoding:'utf8'}).trim();
}
async function previewReady(expression) {
  await waitFor(expression);
  const layout=await evaluate(`(() => {const h=document.querySelector('.file-preview-header').getBoundingClientRect();const d=document.querySelector('.file-preview-header-download').getBoundingClientRect();return {headerTop:h.top,downloadRight:d.right,width:innerWidth,downloadTop:d.top};})()`);
  assert.ok(layout.headerTop>=-1 && layout.downloadTop>=0 && layout.downloadRight<=layout.width+1,JSON.stringify(layout));
}
const result={checks:[],screenshots:[],source:'Real installed Android WebView and production Gateway'};
try {
  await send('Page.enable');await send('Runtime.enable');await send('Log.clear');await send('Log.enable');
  await send('Page.navigate',{url:`${origin}/pair`});
  await waitFor(`location.origin===${JSON.stringify(origin)} && document.readyState==='complete'`);
  if(!await evaluate(`fetch('/api/v1/health').then(r=>r.ok)`)) {
    const loopback=origin===controlOrigin;
    const issued=await fetch(`${controlOrigin}/api/v1/admin/${loopback?'desktop/bootstrap':'pairing'}`,{method:'POST',headers,body:'{}'}).then(r=>r.json());
    const paired=await evaluate(`(async()=>{const r=await fetch(${JSON.stringify('/api/v1/'+(loopback?'desktop/bootstrap/complete':'pairing/complete'))},{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:${JSON.stringify(issued.data.code)},deviceName:'Relay file preview emulator'})});const v=await r.json();if(r.ok)localStorage.setItem('fangcun.csrf.v1',v.data.csrfToken);return r.status;})()`);
    assert.equal(paired,200);
    browserErrors.length=0;
  }
  await send('Page.navigate',{url:`${origin}/threads/${threadId}`});
  await waitFor(`document.querySelector('.thread-page') !== null`);
  const before=downloads();
  let screenshotDownload;
  if(process.env.PREVIEW_SKIP_IMAGE!=='1') {
  const shotSelector='a[href*="file-preview"][href*="emulator-native-answer-selected"]';
  await waitFor(`document.querySelector(${JSON.stringify(shotSelector)}) !== null`);
  await touch(shotSelector);
  await previewReady(`location.pathname==='/file-preview' && document.querySelector('.file-preview-image')?.naturalWidth>0`);
  screenshotDownload=await evaluate(`document.querySelector('.file-preview-header-download').href`);
  assert.equal(downloads(),before,'Opening actual conversation screenshot downloaded a file');
  result.checks.push('Actual conversation screenshot: preview first, no download');
  result.screenshots.push(await screenshot('emulator-file-image-preview.png'));
  await touch('button[aria-label="放大图片"]');
  await waitFor(`document.querySelector('.file-preview-zoom span').innerText==='125%'`);
  await touch('button[aria-label="返回会话"]');
  await waitFor(`location.pathname==='/threads/${threadId}' && document.querySelector('.thread-page') !== null`);
  result.checks.push('Image zoom and return to original conversation');
  }

  const fixtureRoot=join(root,'dist','file-preview-fixtures');
  const types={md:'text/markdown',txt:'text/plain',pdf:'application/pdf',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',html:'text/html',wav:'audio/wav'};
  const fixtures=(await readdir(fixtureRoot)).filter(name=>types[name.split('.').at(-1)] && (!process.env.PREVIEW_TEST_TYPES || process.env.PREVIEW_TEST_TYPES.split(',').includes(name.split('.').at(-1)))).map(name=>({name,path:join(fixtureRoot,name),mimeType:types[name.split('.').at(-1)]}));
  for(const fixture of fixtures) {
    console.log('PREVIEW',fixture.name);
    const bytes=await readFile(fixture.path);
    const form=new FormData();form.append('file',new Blob([bytes],{type:fixture.mimeType}),fixture.name);
    const upload=await fetch(`${origin}/api/v1/uploads`,{method:'POST',headers:{Authorization:headers.Authorization,'X-Command-Id':crypto.randomUUID()},body:form});
    assert.equal(upload.status,200,await upload.clone().text());
    const artifact=(await upload.json()).data;
    const source=`/api/v1/artifacts/${artifact.id}?${new URLSearchParams({filename:fixture.name})}`;
    const previewUrl=`${origin}/file-preview?${new URLSearchParams({source,name:fixture.name})}`;
    await send('Page.navigate',{url:previewUrl});
    const extension=fixture.name.split('.').at(-1);
    if(extension==='md') {
      await previewReady(`document.querySelector('.file-preview-document h1')?.innerText.includes('Relay') && !!document.querySelector('.file-preview-document table')`);
      result.screenshots.push(await screenshot('emulator-file-markdown-preview.png'));
      await touch('.file-preview-segmented button:nth-child(2)');
      await waitFor(`document.querySelector('.file-preview-source')?.innerText.startsWith('# ')`);
    } else if(['docx','xlsx','pptx'].includes(extension)) {
      if(process.env.EXPECT_NO_VIEWER==='1') {
        await previewReady(`document.querySelector('.native-document-preview')?.innerText.includes('没有已安装的应用')`);
        result.checks.push(`${extension}: correctly reports no installed native viewer`);
        result.screenshots.push(await screenshot('emulator-office-no-viewer.png'));
      } else {
        await waitNativeViewer();
        result.screenshots.push(await nativeScreenshot(`emulator-native-${extension}-preview.png`));
        const cacheFiles=execFileSync(adb,['shell','find','/data/user/0/com.mioda.fangcun/cache/document-previews','-type','f'],{encoding:'utf8'}).trim().split(/\r?\n/).filter(p=>p.endsWith('/'+fixture.name));
        assert.ok(cacheFiles.length>0,'Native viewer received no cached original');
        const cached=execFileSync(adb,['exec-out',`cat '${cacheFiles.at(-1).replaceAll("'","'\\''")}'`]);
        assert.ok(cached.equals(bytes),`${extension} native cache did not preserve the original bytes`);
        for(let i=0;i<3;i++) {
          execFileSync(adb,['shell','input','keyevent','4']);
          await new Promise(r=>setTimeout(r,500));
          if(foregroundActivity().includes('com.mioda.fangcun'))break;
        }
        await previewReady(`document.querySelector('.native-document-preview')?.innerText.includes('已交给')`);
        result.checks.push(`${extension}: original bytes opened in an actual native viewer and returned to Relay`);
      }
    } else if(extension==='pdf') {
      await previewReady(`document.querySelector('.pdf-preview-toolbar')?.innerText.includes('第 1 /') && document.querySelector('canvas')?.width>50`);
      const nonWhite=await evaluate(`(() => {const c=document.querySelector('canvas');const p=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;for(let i=0;i<p.length;i+=16)if(p[i]<220||p[i+1]<220||p[i+2]<220)n++;return n;})()`);
      assert.ok(nonWhite>50,`${extension} rendered a blank page`);
      const width=await evaluate(`({canvas:document.querySelector('canvas').getBoundingClientRect().width,viewport:innerWidth})`);
      assert.ok(width.canvas<=width.viewport,`${extension} does not fit phone`);
      result.screenshots.push(await screenshot(`emulator-file-${extension}-preview.png`));
      if(extension==='pdf') {
        await touch('button[aria-label="下一页"]');
        await waitFor(`document.querySelector('.pdf-preview-toolbar')?.innerText.includes('第 2 / 2 页')`);
      }
    } else if(extension==='html') {
      await previewReady(`document.querySelector('iframe')?.contentDocument?.querySelector('h1')?.innerText.includes('Relay')`);
    } else if(extension==='wav') {
      await previewReady(`document.querySelector('audio')?.readyState>=1`);
    } else {
      await previewReady(`document.querySelector('.file-preview-source')?.innerText.includes('Relay')`);
    }
    assert.equal(downloads(),before,`${extension} preview caused automatic download`);
    result.checks.push(`${extension}: actual file preview loaded with download button, no automatic download`);
    if(extension==='md') {
      result.markdownDownload=await evaluate(`document.querySelector('.file-preview-header-download').href`);
    }
  }
  if(process.env.PREVIEW_SKIP_DOWNLOAD==='1') {
    result.status='passed';
    await writeFile(join(root,'dist','file-preview-no-viewer-verification.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result,null,2));
    socket.close();
    process.exit(0);
  }
  assert.ok(screenshotDownload,'Download verification needs the real screenshot link');
  const downloadSource=new URL(screenshotDownload);
  console.log('DOWNLOAD setup',screenshotDownload);
  const downloadName=downloadSource.searchParams.get('filename').replace(/\.png$/u,`-download-check-${Date.now()}.png`);
  downloadSource.searchParams.set('filename',downloadName);
  await send('Page.navigate',{url:`${origin}/file-preview?${new URLSearchParams({source:downloadSource.pathname+downloadSource.search,name:downloadName})}`});
  await previewReady(`document.querySelector('.file-preview-image')?.naturalWidth>0`);
  console.log('DOWNLOAD touch');
  await touch('.file-preview-header-download');
  console.log('DOWNLOAD read original');
  const expected=await fetch(screenshotDownload,{headers:{Authorization:headers.Authorization},signal:AbortSignal.timeout(8000)}).then(r=>r.arrayBuffer());
  console.log('DOWNLOAD expected bytes',expected.byteLength);
  const deadline=Date.now()+15000;
  let downloaded=null;
  do {
    try {downloaded=execFileSync(adb,['exec-out','cat',`/sdcard/DCIM/Fangcun/${downloadName}`],{stdio:['ignore','pipe','ignore'],timeout:3000});if(downloaded.length===expected.byteLength)break;} catch {}
    await new Promise(r=>setTimeout(r,500));
  }while(Date.now()<deadline);
  assert.equal(downloaded?.length,expected.byteLength,'Download button did not save the complete original image');
  assert.ok(downloaded.equals(Buffer.from(expected)),'Download changed original image bytes');
  assert.equal(await evaluate(`location.pathname`),'/file-preview','Download left preview');
  result.checks.push('Explicit download saves exact original bytes through Android DownloadManager and stays in preview');
  const relevantErrors=browserErrors.filter(e=>!String(e.text??'').includes('WebSocket'));
  assert.deepEqual(relevantErrors,[],'Preview raised browser/CSP errors');
  result.status='passed';
  await writeFile(join(root,'dist','file-preview-verification.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify(result,null,2));
} catch(error) {
  console.log('BROWSER_ERRORS',JSON.stringify(browserErrors));
  console.log('PAGE',await evaluate(`({url:location.href,text:document.body.innerText.slice(0,2000)})`).catch(()=>null));
  await screenshot('emulator-file-preview-failure.png').catch(()=>{});
  throw error;
} finally { socket.close(); }

function foregroundActivity() {
  return execFileSync(adb,['shell','dumpsys','activity','activities'],{encoding:'utf8'}).split(/\r?\n/).filter(l=>l.includes('topResumedActivity')).join('\n');
}
async function waitNativeViewer() {
  const deadline=Date.now()+20000;
  do {
    if(foregroundActivity().includes('org.documentfoundation.libreoffice')) {
      await new Promise(r=>setTimeout(r,3500));
      return;
    }
    await new Promise(r=>setTimeout(r,300));
  } while(Date.now()<deadline);
  throw new Error('Native document viewer did not open');
}
async function nativeScreenshot(name) {
  execFileSync(adb,['shell','screencap','-p','/sdcard/relay-document-preview.png']);
  const path=join(root,'dist',name);
  execFileSync(adb,['pull','/sdcard/relay-document-preview.png',path],{stdio:'ignore'});
  return path;
}
