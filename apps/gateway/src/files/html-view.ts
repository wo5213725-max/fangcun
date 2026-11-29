import { parse, serialize, defaultTreeAdapter, type DefaultTreeAdapterMap } from 'parse5';
import postcss from 'postcss';
import valueParser from 'postcss-value-parser';
import { parse as parseJs } from 'acorn';
import * as walk from 'acorn-walk';

export type ResourceKind = 'image' | 'style' | 'script' | 'font' | 'media' | 'data' | 'document';
export type ResourceResolver = (reference: string, kind: ResourceKind) => Promise<string | null>;

// Fragments and embedded data remain self-contained. Everything else must be approved
// by the caller; a failure never falls back to a relative browser request.
async function resolved(reference: string, kind: ResourceKind, resolve: ResourceResolver): Promise<string> {
  const value = reference.trim();
  if (!value || value.startsWith('#') || /^(?:data|blob):/i.test(value)) return value;
  return (await resolve(value, kind)) ?? 'about:blank';
}

function cssKind(reference: string): ResourceKind {
  return /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i.test(reference) ? 'font' : 'image';
}

/** Transform a stylesheet using a resolver bound to this stylesheet's own location. */
export async function transformCss(source: string, resolve: ResourceResolver): Promise<string> {
  let root: postcss.Root;
  try { root = postcss.parse(source); } catch { return ''; }
  const jobs: Promise<void>[] = [];
  root.walkDecls((decl) => {
    const parsed = valueParser(decl.value);
    const declarationJobs: Promise<void>[] = [];
    parsed.walk((node) => {
      if (node.type !== 'function' || node.value.toLowerCase() !== 'url') return;
      const raw = valueParser.stringify(node.nodes).trim();
      const ref = raw.replace(/^(['"])([\s\S]*)\1$/, '$2');
      declarationJobs.push(resolved(ref, cssKind(ref), resolve).then((url) => {
        node.nodes = [{ type: 'string', quote: '"', value: url, sourceIndex: 0, sourceEndIndex: 0 }];
      }));
      return false;
    });
    jobs.push(Promise.all(declarationJobs).then(() => { decl.value = parsed.toString(); }));
  });
  root.walkAtRules('import', (rule) => {
    const parsed = valueParser(rule.params);
    const first = parsed.nodes.find((node) => node.type !== 'space' && node.type !== 'comment');
    if (!first) return;
    let ref: string | undefined;
    if (first.type === 'string') ref = first.value;
    else if (first.type === 'function' && first.value.toLowerCase() === 'url') ref = valueParser.stringify(first.nodes).trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
    if (ref === undefined) return;
    jobs.push(resolved(ref, 'style', resolve).then((url) => {
      if (first.type === 'string') first.value = url;
      else if (first.type === 'function') first.nodes = [{ type: 'string', quote: '"', value: url, sourceIndex: 0, sourceEndIndex: 0 }];
      rule.params = parsed.toString();
    }));
  });
  await Promise.all(jobs);
  return root.toString();
}

type JsNode = { type: string; start: number; end: number; value?: unknown; source?: JsNode; arguments?: JsNode[]; callee?: JsNode; object?: JsNode; property?: JsNode; name?: string; computed?: boolean; left?: JsNode; right?: JsNode; key?: JsNode; id?: JsNode; init?: JsNode; elements?: Array<JsNode | null> };
function memberName(node: JsNode | undefined): string | undefined {
  if (!node || node.type !== 'MemberExpression') return undefined;
  return node.computed ? (typeof node.property?.value === 'string' ? node.property.value : undefined) : node.property?.name;
}
function literal(node: JsNode | undefined): node is JsNode & { value: string } {
  return !!node && node.type === 'Literal' && typeof node.value === 'string';
}
function looksLikeResource(value: string): boolean {
  return /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|mp4|webm|mp3|wav|ogg|pdf)(?:[?#]|$)/i.test(value);
}
function kindForPath(value: string, fallback: ResourceKind = 'image'): ResourceKind {
  if (/\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i.test(value)) return 'font';
  if (/\.css(?:[?#]|$)/i.test(value)) return 'style';
  if (/\.(?:m?js)(?:[?#]|$)/i.test(value)) return 'script';
  if (/\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico)(?:[?#]|$)/i.test(value)) return 'image';
  if (/\.(?:mp4|webm|mp3|wav|ogg)(?:[?#]|$)/i.test(value)) return 'media';
  if (/\.(?:pdf|html?|md)(?:[?#]|$)/i.test(value)) return 'document';
  return fallback;
}

/** Rewrite statically identifiable resource literals only; computed paths remain unsupported. */
export async function transformJs(source: string, resolve: ResourceResolver): Promise<string> {
  let ast: ReturnType<typeof parseJs>;
  try { ast = parseJs(source, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }); }
  catch { try { ast = parseJs(source, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }); } catch { return source; } }
  const candidates = new Map<number, { node: JsNode & { value: string }; kind: ResourceKind }>();
  const add = (node: JsNode | undefined, kind: ResourceKind) => { if (literal(node)) candidates.set(node.start, { node, kind }); };
  const addImport = (node: JsNode | undefined) => { if (literal(node) && /^(?:\.|\/|[a-z][a-z0-9+.-]*:)/i.test(node.value)) add(node, 'script'); };
  walk.simple(ast, {
    ImportDeclaration(raw) { const node = raw as unknown as JsNode; addImport(node.source); },
    ExportNamedDeclaration(raw) { const node = raw as unknown as JsNode; addImport(node.source); },
    ExportAllDeclaration(raw) { const node = raw as unknown as JsNode; addImport(node.source); },
    ImportExpression(raw) { const node = raw as unknown as JsNode; addImport(node.source); },
    CallExpression(raw) {
      const node = raw as unknown as JsNode;
      if (node.callee?.type === 'Identifier' && node.callee.name === 'fetch') { const arg = node.arguments?.[0]; if (literal(arg)) add(arg, kindForPath(arg.value, 'data')); }
      else for (const arg of node.arguments ?? []) if (literal(arg) && looksLikeResource(arg.value)) add(arg, kindForPath(arg.value));
    },
    NewExpression(raw) { const node = raw as unknown as JsNode; if (node.callee?.name === 'URL') { const arg = node.arguments?.[0]; if (literal(arg)) add(arg, kindForPath(arg.value, 'data')); } },
    Property(raw) {
      const node = raw as unknown as JsNode;
      const key = node.computed ? undefined : node.key?.name ?? node.key?.value;
      if (typeof key === 'string' && ['src', 'href', 'url', 'path', 'poster'].includes(key.toLowerCase()) && literal(node.value as JsNode | undefined)) {
        const value = node.value as JsNode & { value: string };
        if (looksLikeResource(value.value)) add(value, kindForPath(value.value));
      }
    },
    VariableDeclarator(raw) {
      const node = raw as unknown as JsNode;
      if (!node.id?.name || !/(?:gallery|images|photos|pictures|slides|thumbnails)/i.test(node.id.name) || node.init?.type !== 'ArrayExpression') return;
      for (const item of node.init.elements ?? []) if (literal(item ?? undefined) && looksLikeResource(item!.value as string)) add(item!, kindForPath(item!.value as string));
    },
    AssignmentExpression(raw) {
      const node = raw as unknown as JsNode;
      if (['src', 'href', 'poster'].includes(memberName(node.left) ?? '') && literal(node.right)) add(node.right, kindForPath(node.right.value));
    },
  });
  const replacements = await Promise.all([...candidates.values()].map(async ({ node, kind }) => ({ start: node.start, end: node.end, text: JSON.stringify(await resolved(node.value, kind, resolve)).replace(/</g, '\\u003c') })));
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) source = source.slice(0, replacement.start) + replacement.text + source.slice(replacement.end);
  return source;
}

// The HTML srcset grammar treats commas inside data URLs as part of the URL.
async function transformSrcset(value: string, resolve: ResourceResolver): Promise<string> {
  const candidates: string[] = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i]!)) i++;
    if (i >= value.length) break;
    const start = i;
    const data = value.slice(i, i + 5).toLowerCase() === 'data:';
    while (i < value.length && !/\s/.test(value[i]!) && (data || value[i] !== ',')) i++;
    let ref = value.slice(start, i);
    // In the HTML algorithm a URL ending in comma(s) is a candidate with no descriptor.
    if (ref.endsWith(',')) {
      ref = ref.replace(/,+$/, '');
      if (ref) candidates.push(await resolved(ref, 'image', resolve));
      continue;
    }
    const descriptorStart = i;
    while (i < value.length && value[i] !== ',') i++;
    const descriptor = value.slice(descriptorStart, i).trim();
    candidates.push((await resolved(ref, 'image', resolve)) + (descriptor ? ' ' + descriptor : ''));
    if (value[i] === ',') i++;
  }
  return candidates.join(', ');
}

type Element = DefaultTreeAdapterMap['element'];
type Node = DefaultTreeAdapterMap['node'];
function attr(element: Element, name: string) { return element.attrs.find((entry) => entry.name === name); }
function htmlKind(el: Element, name: string): ResourceKind | undefined {
  if (name === 'poster') return 'image';
  if (name === 'href' && el.tagName === 'link' && /(?:^|\s)stylesheet(?:\s|$)/i.test(attr(el, 'rel')?.value ?? '')) return 'style';
  if (name === 'href' && (el.tagName === 'a' || el.tagName === 'area')) return 'document';
  if (name !== 'src') return undefined;
  if (el.tagName === 'script') return 'script';
  if (['video', 'audio', 'track'].includes(el.tagName)) return 'media';
  if (el.tagName === 'source') return el.parentNode && 'tagName' in el.parentNode && el.parentNode.tagName === 'picture' ? 'image' : 'media';
  if (['img', 'input'].includes(el.tagName)) return 'image';
  if (['iframe', 'embed'].includes(el.tagName)) return 'document';
  return undefined;
}

/** Parse and rewrite only resource-bearing fields; never search/replace page prose. */
export async function transformHtml(source: string, resolve: ResourceResolver): Promise<string> {
  const doc = parse(source);
  const jobs: Promise<void>[] = [];
  const navigationUrls = new Set<string>();
  const visit = (node: Node) => {
    if ('tagName' in node) {
      const el = node as Element;
      // Base and refresh can redirect or alter the meaning of every relative URL.
      if (el.tagName === 'base' || (el.tagName === 'meta' && /refresh/i.test(attr(el, 'http-equiv')?.value ?? ''))) {
        defaultTreeAdapter.detachNode(el); return;
      }
      for (const item of el.attrs) {
        const kind = htmlKind(el, item.name);
        if (kind) {
          const original = item.value.trim();
          const localDocument = kind === 'document' && (el.tagName === 'a' || el.tagName === 'area') && (/^file:/i.test(original) || /^[a-z]:[\\/]/i.test(original) || !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(original));
          jobs.push(resolved(item.value, kind, resolve).then((value) => { item.value = value; if (localDocument && value !== 'about:blank') navigationUrls.add(value); }));
        }
        else if (item.name === 'srcset') jobs.push(transformSrcset(item.value, resolve).then((value) => { item.value = value; }));
        else if (item.name === 'style') jobs.push(transformCss(`x{${item.value}}`, resolve).then((value) => { item.value = value.slice(2, -1); }));
        else if (item.name.startsWith('on')) jobs.push(transformJs(item.value, resolve).then((value) => { item.value = value; }));
      }
      if (el.tagName === 'style' || (el.tagName === 'script' && !attr(el, 'src'))) {
        for (const child of el.childNodes) if ('value' in child && child.nodeName === '#text') {
          const text = child as DefaultTreeAdapterMap['textNode'];
          jobs.push((el.tagName === 'style' ? transformCss(text.value, resolve) : transformJs(text.value, resolve)).then((value) => { text.value = value; }));
        }
      }
      if (el.tagName === 'template' && 'content' in el) for (const child of [...(el as DefaultTreeAdapterMap['template']).content.childNodes]) visit(child);
    }
    if ('childNodes' in node) for (const child of [...node.childNodes]) visit(child);
  };
  visit(doc);
  await Promise.all(jobs);
  // The parent validates both the iframe source and capability URL before navigation.
  const urls = JSON.stringify([...navigationUrls]).replace(/</g, '\\u003c');
  const bridge = `(()=>{const memStore=()=>{const m=new Map();return{get length(){return m.size},key:i=>[...m.keys()][i]??null,getItem:k=>m.has(String(k))?m.get(String(k)):null,setItem:(k,v)=>{m.set(String(k),String(v))},removeItem:k=>{m.delete(String(k))},clear:()=>{m.clear()}}};for(const k of ['localStorage','sessionStorage']){try{void window[k]}catch{try{Object.defineProperty(window,k,{value:memStore(),configurable:true})}catch{}}}const allowed=new Set(${urls});let desired=null,stopped=false,readyToReport=false,timer=0;const send=()=>readyToReport&&parent.postMessage({type:'relay-html-position',top:scrollY,left:scrollX},'*');const apply=()=>{if(desired&&!stopped)scrollTo(desired.left,desired.top)};addEventListener('scroll',()=>{clearTimeout(timer);timer=setTimeout(send,80)},{passive:true});addEventListener('pagehide',send);addEventListener('error',e=>{if(e.target instanceof Element)parent.postMessage({type:'relay-html-error',message:'页面部分资源加载失败，可刷新重试。'},'*')},true);addEventListener('message',e=>{if(e.source!==parent||!e.data||e.data.type!=='relay-html-restore'||!Number.isFinite(e.data.top)||!Number.isFinite(e.data.left))return;if(stopped)return;desired={top:e.data.top,left:e.data.left};readyToReport=true;apply();for(const t of [100,400,1000,2000])setTimeout(apply,t)});for(const event of ['wheel','touchstart','pointerdown','keydown'])addEventListener(event,()=>{stopped=true;readyToReport=true},{passive:true});addEventListener('resize',apply);addEventListener('load',apply);if(document.readyState==='loading')addEventListener('DOMContentLoaded',()=>parent.postMessage({type:'relay-html-ready'},'*'),{once:true});else parent.postMessage({type:'relay-html-ready'},'*');addEventListener('click',e=>{const a=e.target instanceof Element?e.target.closest('a,area'):null;if(!a)return;const h=a.getAttribute('href');if(h&&allowed.has(h)){e.preventDefault();parent.postMessage({type:'relay-html-navigation',href:h},'*')}},true)})();`;
  const fragment = parse(`<script>${bridge}</script>`);
  const find = (node: Node): Element | undefined => {
    if ('tagName' in node && node.tagName === 'script') return node as Element;
    if ('childNodes' in node) for (const child of node.childNodes) { const found = find(child); if (found) return found; }
    return undefined;
  };
  const script = find(fragment);
  const head = findHead(doc);
  if (script && head) { defaultTreeAdapter.detachNode(script); head.childNodes[0] ? defaultTreeAdapter.insertBefore(head, script, head.childNodes[0]) : defaultTreeAdapter.appendChild(head, script); }
  return serialize(doc);
}
function findHead(node: Node): Element | undefined {
  if ('tagName' in node && node.tagName === 'head') return node as Element;
  if ('childNodes' in node) for (const child of node.childNodes) { const head = findHead(child); if (head) return head; }
  return undefined;
}
