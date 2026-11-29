import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const threadId = process.env.FANGCUN_TEST_THREAD_ID ?? process.env.CODEX_THREAD_ID;
if (!threadId) throw new Error('An existing test thread ID is required');
const origin = process.env.FANGCUN_UI_ORIGIN ?? 'http://127.0.0.1:43127';
const controlOrigin = 'http://127.0.0.1:43127';
const adb = join(root, '.tools', 'android-toolchain', 'sdk', 'platform-tools', 'adb.exe');
execFileSync(adb, ['reverse', 'tcp:43127', 'tcp:43127']);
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
async function touchChoice(selector, answer) {
  const expression = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e=>e.innerText.trim()===${JSON.stringify(answer)})`;
  await evaluate(`${expression}.scrollIntoView({block:'center',behavior:'instant'})`);
  await new Promise(r => setTimeout(r, 150));
  const point = await evaluate(`(() => { const r=${expression}.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{...point,radiusX:2,radiusY:2,force:1}] });
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await waitFor(`${expression}.querySelector('input').checked && document.querySelector('.thread-page') !== null`);
  await new Promise(r => setTimeout(r, 200));
  await assertConversationInViewport();
}
async function assertConversationInViewport() {
  const layout = await evaluate(`(() => { const main=document.querySelector('.main-stage'); const header=document.querySelector('.thread-header').getBoundingClientRect(); const page=document.querySelector('.thread-page').getBoundingClientRect(); return {scrollTop:main.scrollTop,headerTop:header.top,headerBottom:header.bottom,pageTop:page.top,pageBottom:page.bottom,height:innerHeight}; })()`);
  assert.ok(Math.abs(layout.scrollTop) < 1 && layout.headerTop >= -1 && layout.headerBottom > 0 && layout.pageBottom > layout.height / 2, `Selecting a radio moved the conversation outside the viewport: ${JSON.stringify(layout)}`);
  return layout;
}
function elapsedSeconds(label) {
  const elapsed = label.split('本轮用时 ')[1]?.split('·')[0] ?? '';
  return Number(/(\d+)小时/u.exec(elapsed)?.[1] ?? 0) * 3600
    + Number(/(\d+)分/u.exec(elapsed)?.[1] ?? 0) * 60
    + Number(/(\d+)秒/u.exec(elapsed)?.[1] ?? 0);
}
try {
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.navigate', { url: `${origin}/pair` });
  await waitFor(`location.origin === ${JSON.stringify(origin)} && location.pathname === '/pair' && document.readyState === 'complete'`);
  const authenticated = await evaluate(`fetch('/api/v1/health').then(r => r.ok)`);
  if (!authenticated) {
    // ADB reverse is loopback HTTP, so use the Gateway's existing loopback
    // bootstrap cookie rather than a Secure public-entry pairing cookie.
    const loopback = origin === controlOrigin;
    const response = await fetch(`${controlOrigin}/api/v1/admin/${loopback ? 'desktop/bootstrap' : 'pairing'}`, { method: 'POST', headers, body: '{}' });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    const paired = await evaluate(`(async () => {
      const r = await fetch(${JSON.stringify('/api/v1/' + (loopback ? 'desktop/bootstrap/complete' : 'pairing/complete'))},{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:${JSON.stringify(data.code)}${loopback ? '' : ",deviceName:'Relay Android regression'"}})});
      const result = await r.json();
      if(r.ok) localStorage.setItem('fangcun.csrf.v1',result.data.csrfToken);
      return r.status;
    })()`);
    assert.equal(paired, 200);
  }
  if (process.env.FANGCUN_TEST_THEME === 'dark') await evaluate(`localStorage.setItem('fangcun.theme.v1','dark')`);
  await send('Page.navigate', { url: `${origin}/threads/${encodeURIComponent(threadId)}` });
  await waitFor(`location.pathname.endsWith(${JSON.stringify(threadId)}) && !!document.querySelector('.activity-group-toggle')`);
  const pending = await fetch(`${controlOrigin}/api/v1/pending?threadId=${encodeURIComponent(threadId)}`, { headers }).then(r => r.json());
  if (pending.data?.length) await waitFor(`document.querySelectorAll('.live-approval').length > 0`);
  const first = await evaluate(`Array.from(document.querySelectorAll('.activity-group-toggle')).at(-1).innerText`);
  await new Promise(r => setTimeout(r, 2200));
  const second = await evaluate(`Array.from(document.querySelectorAll('.activity-group-toggle')).at(-1).innerText`);
  if (first.includes('进行中')) assert.ok(elapsedSeconds(second) > elapsedSeconds(first), `Live elapsed clock stalled: ${first} -> ${second}`);
  await evaluate(`Array.from(document.querySelectorAll('.activity-group-toggle')).at(-1).scrollIntoView({block:'center',behavior:'instant'})`);
  await new Promise(r => setTimeout(r, 500));
  const clockScreenshot = await screenshot('emulator-real-conversation-clock.png');
  const options = await evaluate(`Array.from(document.querySelectorAll('.live-approval .answer-options label')).filter(e => e.getBoundingClientRect().width > 0 && e.innerText.trim()).map(e => ({text:e.innerText,enabled:!e.querySelector('input')?.disabled}))`);
  if (pending.data?.some(p => p.safeSummary?.questions?.some(q => q.options?.length))) assert.ok(options.length > 0 && options.every(o => o.enabled));
  await evaluate(`document.querySelector('.live-approval')?.scrollIntoView({block:'center',behavior:'instant'})`);
  await new Promise(r => setTimeout(r, 500));
  const choicesScreenshot = await screenshot('emulator-real-conversation-choices.png');
  const result = { status: 'passed', source: 'installed production Gateway and real Codex history in Android WebView', threadId, first, second, pendingCount: pending.data?.length, options, screenshots: [clockScreenshot, choicesScreenshot] };
  if (process.env.FANGCUN_SUBMIT_TEST_B === '1') {
    assert.equal(threadId, process.env.FANGCUN_TEST_THREAD_ID, 'Submission requires an explicit dedicated test thread');
    assert.equal(pending.data?.length, 1);
    assert.equal(pending.data[0].safeSummary.message, 'Relay 回传验收：请选择一个测试值。');
    assert.deepEqual(options.map(o => o.text), ['A', 'B']);
    if (process.env.FANGCUN_STRESS_CHOICES === '1') {
      const groups = await evaluate(`Array.from(document.querySelectorAll('.live-approval .answer-options')).map(e=>e.querySelector('input').name)`);
      assert.equal(new Set(groups).size, groups.length, 'Each rendered card must have a separate native radio group');
      for (let i=0;i<12;i++) await touchChoice('.timeline .answer-options label', i%2 ? 'B' : 'A');
      await evaluate(`document.querySelector('.pending-trigger').click()`);
      await waitFor(`document.querySelector('.activity-rail.is-open') !== null`);
      for (let i=0;i<8;i++) await touchChoice('.activity-rail .answer-options label', i%2 ? 'B' : 'A');
      await evaluate(`document.querySelector('.activity-rail button[aria-label="关闭"]').click()`);
      await touchChoice('.timeline .answer-options label', 'B');
      result.selectionStress = { touches: 21, radioGroups: groups.length, pageRemainedVisible: true };
    }
    const point = await evaluate(`(() => { const label = Array.from(document.querySelectorAll('.live-approval .answer-options label')).find(e=>e.innerText.trim()==='B' && e.getBoundingClientRect().width > 0); label.scrollIntoView({block:'center',behavior:'instant'}); const r=label.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{...point,radiusX:2,radiusY:2,force:1}] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitFor(`!!document.querySelector('.live-approval input:checked') && !document.querySelector('.live-approval .approve-button').disabled`);
    await new Promise(r=>setTimeout(r,250));
    result.layoutAfterSelection = await assertConversationInViewport();
    result.screenshots.push(await screenshot('emulator-native-answer-selected.png'));
    if (process.env.FANGCUN_STOP_AFTER_SELECT === '1') {
      await new Promise(r=>setTimeout(r,1000));
      result.viewport = await evaluate(`({scroll:[scrollX,scrollY],viewport:{width:innerWidth,height:innerHeight,offsetTop:visualViewport.offsetTop,pageTop:visualViewport.pageTop,scale:visualViewport.scale},root:document.getElementById('root')?.getBoundingClientRect().toJSON(),app:document.querySelector('.app-shell')?.getBoundingClientRect().toJSON(),active:document.activeElement?.outerHTML.slice(0,600),radios:Array.from(document.querySelectorAll('input[type=radio]')).map(e=>({name:e.name,checked:e.checked,rect:e.getBoundingClientRect().toJSON()}))})`);
      result.screenshots.push(await screenshot('emulator-choice-viewport.png'));
      console.log(JSON.stringify(result,null,2));
      await writeFile(join(root,'dist','choice-viewport-diagnostic.json'),JSON.stringify(result,null,2));
      process.exitCode = 0;
      socket.close();
      process.exit(0);
    }
    await evaluate(`document.querySelector('.timeline .live-approval .approve-button').scrollIntoView({block:'center',behavior:'instant'})`);
    await new Promise(r=>setTimeout(r,250));
    const submitPoint = await evaluate(`(() => {const r=document.querySelector('.timeline .live-approval .approve-button').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
    await send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[{...submitPoint,radiusX:2,radiusY:2,force:1}]});
    await send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
    await waitFor(`document.querySelectorAll('.live-approval').length === 0`);
    result.submission = 'B submitted through Android WebView; actual Gateway confirms question resolved';
    result.pendingAfter = (await fetch(`${controlOrigin}/api/v1/pending?threadId=${encodeURIComponent(threadId)}`, { headers }).then(r=>r.json())).data.length;
    assert.equal(result.pendingAfter, 0);
    result.screenshots.push(await screenshot('emulator-native-answer-submitted.png'));
  }
  assert.deepEqual(browserErrors, [], 'Android WebView raised an exception');
  await writeFile(join(root, 'dist', 'conversation-live-verification.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
} finally { socket.close(); }
