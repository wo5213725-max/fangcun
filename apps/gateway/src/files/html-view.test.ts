import assert from 'node:assert/strict';
import test from 'node:test';
import { transformHtml, transformCss, transformJs, type ResourceKind } from './html-view.js';

const seen: Array<[string, ResourceKind]> = [];
const resolve = async (ref: string, kind: ResourceKind) => { seen.push([ref, kind]); return '/cap/' + encodeURIComponent(ref); };

test('HTML resources, Chinese paths, gallery and prose survive structured transformation', async () => {
  seen.length = 0;
  const result = await transformHtml(`<!doctype html><html><head><base href="https://evil.test/"><link rel="stylesheet" href="样式/主.css"><style>.a{background:url('图 片/天.jpg')}</style></head><body><p>不要改图 片/天.jpg 正文</p><picture><source srcset="小%20图.jpg 1x, 大图.jpg 2x"><img src="图 片/天.jpg" onclick="showImage('图 片/天.jpg')"></picture><a href="下一页.html">下一页</a><a href="图 片/天.jpg">图片</a><video poster="封面.png" src="片.mp4"></video><script>const text='图 片/天.jpg'; fetch('数据.json');</script></body></html>`, resolve);
  assert(!result.includes('<base'));
  assert(result.includes('不要改图 片/天.jpg 正文'));
  assert(result.includes("const text='图 片/天.jpg'"));
  assert(result.includes('/cap/%E6%A0%B7%E5%BC%8F%2F%E4%B8%BB.css'));
  assert(result.includes('/cap/%E5%B0%8F%2520%E5%9B%BE.jpg 1x, /cap/%E5%A4%A7%E5%9B%BE.jpg 2x'));
  assert(result.includes('showImage(&quot;/cap/'));
  assert(result.includes('relay-html-navigation'));
  assert(seen.some(([v,k]) => v === '下一页.html' && k === 'document'));
  assert(seen.some(([v,k]) => v === '数据.json' && k === 'data'));
});

test('nested styles are transformed with a resolver bound to their own parent', async () => {
  const calls: string[] = [];
  const css = await transformCss(`@import "../其他/次.css" screen; @font-face{src:url(../fonts/字.woff2)} .x{background: url("../图片/a b.png")}`, async (ref, kind) => { calls.push(`${kind}:${ref}`); return '/nested/' + encodeURIComponent(ref); });
  assert(css.includes('/nested/..%2F%E5%85%B6%E4%BB%96%2F%E6%AC%A1.css'));
  assert.deepEqual(calls.sort(), ['font:../fonts/字.woff2','image:../图片/a b.png','style:../其他/次.css'].sort());
});

test('JS changes literal resources and keeps ordinary strings intact', async () => {
  const js = await transformJs(`import x from './模块.js'; import('./lazy.js'); fetch('./数据.json'); new URL('./图.png', import.meta.url); img.src='./照片.jpg'; const prose='./照片.jpg';`, resolve);
  assert(js.includes('from "/cap/.%2F%E6%A8%A1%E5%9D%97.js"'));
  assert(js.includes('import("/cap/.%2Flazy.js")'));
  assert(js.includes("const prose='./照片.jpg'"));
});

test('unapproved references fail closed; forged markup gets no broad file access', async () => {
  const html = await transformHtml(`<meta http-equiv="refresh" content="0;url=https://evil.test"><img src="file:///C:/secret"><a href="../secret.html">secret</a><script>fetch('/private')</script>`, async () => null);
  assert(!html.includes('http-equiv="refresh"'));
  assert(!html.includes('file:///C:/secret'));
  assert(html.includes('about:blank'));
  assert(!html.includes('"../secret.html"'));
});

test('gallery objects and named arrays resolve literals without changing labels and unrelated prose', async () => {
  const js = await transformJs(`const gallery = [{src:'照片/山.png', caption:'山.png'}, {url:'other.jpg', description:'other.jpg'}]; const photos=['甲.jpg','乙.png']; const sentences=['甲.jpg']; image.src = gallery[0].src;`, resolve);
  assert(js.includes('src:"/cap/%E7%85%A7%E7%89%87%2F%E5%B1%B1.png"'));
  assert(js.includes('url:"/cap/other.jpg"'));
  assert(js.includes('caption:\'山.png\''));
  assert(js.includes("description:'other.jpg'"));
  assert(js.includes('photos=["/cap/%E7%94%B2.jpg","/cap/%E4%B9%99.png"]'));
  assert(js.includes("sentences=['甲.jpg']"));
  assert(js.includes('image.src = gallery[0].src'));
});

test('srcset preserves data URL commas and processes following candidates', async () => {
  const html = await transformHtml(`<img srcset="data:image/png;base64,AAAA 1x, large.png 2x"><img srcset="data:image/png;base64,BBBB, next.png 2x">`, resolve);
  assert(html.includes('data:image/png;base64,AAAA 1x, /cap/large.png 2x'));
  assert(html.includes('data:image/png;base64,BBBB, /cap/next.png 2x'));
});

test('each CSS declaration waits for its own asynchronous URL resolutions', async () => {
  const css = await transformCss('.x{background:url(slow.png),url(fast.png);mask:url(last.png)}', async (ref) => {
    await new Promise((done) => setTimeout(done, ref === 'slow.png' ? 15 : 1));
    return '/resolved/' + ref;
  });
  assert(css.includes('url("/resolved/slow.png")'));
  assert(css.includes('url("/resolved/fast.png")'));
  assert(css.includes('url("/resolved/last.png")'));
});


test('all local file anchors enter parent navigation while fragment and external links stay outside its allowlist', async () => {
  const refs: Array<[string, ResourceKind]> = [];
  const html = await transformHtml(`<a href="图.png">image</a><a href="doc.pdf">pdf</a><a href="video.mp4">video</a><a href="#part">part</a><a href="https://example.com/external.html">external</a><meta http-equiv="refresh" content="0;url=https://example.com">`, async (ref, kind) => { refs.push([ref, kind]); return ref.startsWith('https:') ? ref : '/cap/' + encodeURIComponent(ref); });
  assert.deepEqual(refs, [['图.png','document'],['doc.pdf','document'],['video.mp4','document'],['https://example.com/external.html','document']]);
  assert.match(html, /new Set\(\["\/cap\/%E5%9B%BE.png","\/cap\/doc.pdf","\/cap\/video.mp4"\]\)/);
  assert(!html.includes('http-equiv="refresh"'));
});


test('new URL and fetch choose resource kind by literal suffix; bare modules remain unsupported', async () => {
  const refs: Array<[string, ResourceKind]> = [];
  const js = await transformJs(`import React from 'react'; import x from './local.js'; fetch('./photo.png'); fetch('./data.json'); fetch('./notes.txt'); new URL('./font.woff2', import.meta.url);`, async (ref, kind) => { refs.push([ref,kind]); return '/cap/' + encodeURIComponent(ref); });
  assert.deepEqual(refs, [['./local.js','script'],['./photo.png','image'],['./data.json','data'],['./notes.txt','data'],['./font.woff2','font']]);
  assert(js.includes("from 'react'"));
});


test('file URLs and Windows absolute anchor paths navigate through parent viewer', async () => {
  const references: Array<[string, ResourceKind]> = [];
  const html = await transformHtml(`<a href="file:///C:/中文 图.png">image</a><a href="C:/foo.pdf">pdf</a><a href="https://example.com/a.pdf">external</a>`, async (ref, kind) => { references.push([ref, kind]); return ref.startsWith('https:') ? ref : '/cap/' + encodeURIComponent(ref); });
  assert.deepEqual(references, [['file:///C:/中文 图.png','document'], ['C:/foo.pdf','document'], ['https://example.com/a.pdf','document']]);
  assert.match(html, /new Set\(\["\/cap\/file%3A%2F%2F%2FC%3A%2F%E4%B8%AD%E6%96%87%20%E5%9B%BE.png","\/cap\/C%3A%2Ffoo.pdf"\]\)/);
});
