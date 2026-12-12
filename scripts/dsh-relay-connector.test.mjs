import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { CONNECTOR_HELPER, patchDshConnector } from './prepare-dsh-relay-connector.mjs';
import { readAsarMain, rewriteAsarMain } from './lib/asar-main.mjs';

function helper() {
  const context = vm.createContext({ __fangcunFs: fs, __fangcunPath: path, __fangcunCrypto: crypto, Buffer });
  vm.runInContext(CONNECTOR_HELPER, context);
  return context;
}
test('host connector persists across new DSH instances without storing phone sessions', () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dsh-relay-'));
  try {
    const tokenPath = path.join(dir, 'desktop-service', 'token.txt');
    const a = helper().fangcunConnectorToken(tokenPath);
    const b = helper().fangcunConnectorToken(tokenPath);
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(a, b);
    assert.equal(fs.readFileSync(tokenPath, 'utf8').trim(), a);
    assert.equal(helper().fangcunConnectorToken(undefined), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('connector only authenticates the exact host token over loopback', () => {
  const h = helper(), token = 'a'.repeat(43);
  const request = (ip, value = token) => ({ socket: { remoteAddress: ip }, headers: { 'x-fangcun-token': value } });
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(h.fangcunConnectorAuthorized(request(ip), token), true);
  for (const ip of ['192.168.1.3', '1.2.3.4', '', '127.0.0.2']) assert.equal(h.fangcunConnectorAuthorized(request(ip), token), false);
  assert.equal(h.fangcunConnectorAuthorized(request('127.0.0.1', 'b'.repeat(43)), token), false);
  assert.equal(h.fangcunConnectorAuthorized(request('127.0.0.1', ['a'.repeat(43)]), token), false);
  assert.equal(h.fangcunConnectorAuthorized(request('127.0.0.1'), null), false);
});
test('corrupt connector credentials fail closed instead of silently rotating', () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dsh-relay-'));
  try { const p = path.join(dir, 'token'); fs.writeFileSync(p, 'bad'); assert.throws(() => helper().fangcunConnectorToken(p), /Invalid/); assert.equal(fs.readFileSync(p, 'utf8'), 'bad'); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('ASAR size changes preserve other files, offsets, integrity and unpacked entries', () => {
  const bytes = Buffer.from('original main'), tail = Buffer.from('other packed file');
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const header = { files: { out: { files: { main: { files: { 'index.js': { size: bytes.length, offset: '0', integrity: { algorithm: 'SHA256', hash, blockSize: 4194304, blocks: [hash] } } } } } }, 'tail.txt': { size: tail.length, offset: String(bytes.length) }, 'native.node': { size: 123, unpacked: true } } };
  const json = Buffer.from(JSON.stringify(header)), headerSize = 8 + Math.ceil(json.length / 4) * 4, prefix = Buffer.alloc(8 + headerSize);
  prefix.writeUInt32LE(4, 0); prefix.writeUInt32LE(headerSize, 4); prefix.writeUInt32LE(headerSize - 4, 8); prefix.writeUInt32LE(json.length, 12); json.copy(prefix, 16);
  const source = Buffer.concat([prefix, bytes, tail]);
  const result = rewriteAsarMain(source, (text) => text + ' expanded');
  const parsed = readAsarMain(result), file = parsed.header.files['tail.txt'];
  assert.equal(parsed.main.toString(), 'original main expanded');
  assert.deepEqual(result.subarray(parsed.dataStart + Number(file.offset), parsed.dataStart + Number(file.offset) + file.size), tail);
  assert.deepEqual(parsed.header.files['native.node'], header.files['native.node']);
  assert.equal(readAsarMain(source).main.toString(), 'original main');
});
test('connector patch rejects a different unreviewed upstream layout', () => {
  assert.throws(() => patchDshConnector('function changed() {}'), /source changed/);
});

// A compact v1 bridge fixture exercises the actual injected lifecycle and RPC
// fragments without requiring a particular installed DSH archive.
const v1Bridge = `
// Fangcun connector v1:
class LanMobileBridge {
  constructor() { this.sessions = new Map(); this.server = {}; }
  authorized(request, remoteAddress, connectionMode) {
    if (fangcunConnectorAuthorized(request, this.relayConnectorToken)) return true;
    return false;
  }
  async stop() {
    const server = this.server;
    this.server = undefined;
    this.syncConnected();
  }
  async forwardRpc(method, payload) {
    if (method === "workspace.list") {
      const snapshot = this.workspaceSnapshot;
      if (snapshot === void 0) return { ok: false, error: "Harness workspaces are not loaded yet." };
      return { ok: true, value: snapshot };
    }
  }
  syncConnected() {
    const connected = this.sessions.size > 0;
    if (connected) this.startMuxMonitor();
    else this.muxAbort?.abort();
  }
  startMuxMonitor() {
    if (this.muxTask) return;
    const abort = new AbortController();
    this.muxAbort = abort;
    this.muxTask = this.monitorMux(abort.signal).finally(() => {
      if (this.muxAbort === abort) {
        this.muxAbort = void 0;
        this.muxTask = void 0;
      }
    });
  }
  open(socket) {
        this.eventClientId = void 0;
        socket.send(JSON.stringify({}));
  }
}
`;

test('v1 migration starts the monitor only for an authenticated connector, awaits baseline, and stops', async () => {
  const source = patchDshConnector(v1Bridge);
  assert.equal(patchDshConnector(source), source);
  assert.match(source, /workspaceSnapshot = void 0/);
  const context = vm.createContext({
    AbortController, Date, Promise, setTimeout, clearTimeout,
    fangcunConnectorAuthorized: (request) => request.valid === true,
  });
  vm.runInContext(source + '\nglobalThis.Bridge = LanMobileBridge;', context);
  const bridge = new context.Bridge();
  let starts = 0;
  bridge.monitorMux = (signal) => {
    starts++;
    return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  };
  assert.equal(bridge.authorized({ valid: false }), false);
  assert.equal(starts, 0);
  assert.equal(bridge.authorized({ valid: true }), true);
  assert.equal(starts, 1);
  const pending = bridge.forwardRpc('workspace.list');
  setTimeout(() => { bridge.workspaceSnapshot = { items: [{ workspaceId: 'one' }] }; }, 10);
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.value.items[0].workspaceId, 'one');
  await bridge.stop();
  await bridge.muxTask;
  assert.equal(bridge.fangcunUntil, 0);
  assert.equal(bridge.fangcunTimer, undefined);
});

test('aborted mux restarts on renewed connector access and does not retain stale workspace data', async () => {
  const context = vm.createContext({
    AbortController, Date, Promise, setTimeout, clearTimeout,
    fangcunConnectorAuthorized: () => true,
  });
  vm.runInContext(patchDshConnector(v1Bridge) + '\nglobalThis.Bridge = LanMobileBridge;', context);
  const bridge = new context.Bridge();
  let starts = 0;
  bridge.monitorMux = (signal) => {
    starts++;
    return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  };
  bridge.authorized({});
  bridge.workspaceSnapshot = { items: ['stale'] };
  const oldTask = bridge.muxTask;
  bridge.muxAbort.abort();
  bridge.authorized({});
  await oldTask;
  await new Promise((resolve) => setTimeout(resolve, 550));
  assert.equal(starts, 2);
  assert.equal(bridge.workspaceSnapshot, undefined);
  await bridge.stop();
});

test('v0.14.0 safeMode mobileBridge initializer patches cleanly with relayTokenPath', () => {
  const upstream014 = `
if (!development) return { profile: "dsh-desktop", harnessPort: defaultHarnessPort, mobilePort: 43127 };
function desktopMobilePort(packaged, env = process.env) {
  if (packaged) return 43127;
}
class LanMobileBridge {
  constructor(options) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }
  authorized(request, remoteAddress, connectionMode) {
    const token = this.mobileToken(request);
  }
  async stop() {
    const server = this.server;
  }
  syncConnected() {
    if (connected) this.startMuxMonitor();
    else this.muxAbort?.abort();
  }
  startMuxMonitor() {
        this.muxAbort = void 0;
        this.muxTask = void 0;
      }
    });
  }
  listWorkspaces() {
      const snapshot = this.workspaceSnapshot;
      if (snapshot === void 0) return { ok: false, error: "Harness workspaces are not loaded yet." };
  }
  open(socket) {
        this.eventClientId = void 0;
        socket.send(JSON.stringify({}));
  }
}
const mobileBridge = safeMode ? void 0 : new LanMobileBridge({
    harnessUrl: () => origin,
});
`;
  const patched = patchDshConnector(upstream014);
  assert.match(patched, /mobilePort: 43130/);
  assert.match(patched, /if \(packaged\) return 43130;/);
  assert.equal(patched.includes('43127'), false);
  assert.match(patched, /const mobileBridge = safeMode \? void 0 : new LanMobileBridge\(\{\s*relayTokenPath: join\(app\.getPath\("userData"\), "desktop-service", "fangcun-token\.txt"\),\s*harnessUrl:/);
  assert.equal(patchDshConnector(patched), patched);

  assert.throws(
    () => patchDshConnector(upstream014 + '\nconst extraPort = 43127;\n'),
    /Unpatched DSH port 43127/,
  );
});

test('v0.15+ desktopMobilePort-only + product() + remoteMuxUntil layout patches cleanly', () => {
  const upstream015 = `
function desktopMobilePort(packaged, env = process.env) {
  if (packaged) return 43127;
}
class LanMobileBridge {
  constructor(options) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }
  authorized(request, remoteAddress, connectionMode) {
    const token = this.mobileToken(request);
  }
  async stop() {
    const detach = this.detachProduct;
  }
  syncConnected() {
    if (connected || this.now() < this.remoteMuxUntil) this.startMuxMonitor();
    else this.muxAbort?.abort();
  }
  startMuxMonitor() {
        this.muxAbort = void 0;
        this.muxTask = void 0;
      }
    });
  }
  listWorkspaces() {
      const snapshot = this.workspaceSnapshot;
      if (snapshot === void 0) return { ok: false, error: "Harness workspaces are not loaded yet." };
  }
  open(socket) {
        this.eventClientId = void 0;
        socket.send(JSON.stringify({}));
  }
}
const mobileBridge = safeMode ? void 0 : new LanMobileBridge({
    // Constructed before startDesktopProduct.
    product: () => readDesktopProductMobileExtension(),
    harnessUrl: () => loopbackHarnessOrigin(hostUrl()),
});
`;
  const patched = patchDshConnector(upstream015);
  assert.match(patched, /if \(packaged\) return 43130;/);
  assert.equal(patched.includes('43127'), false);
  assert.match(patched, /fangcunStop\(this\);/);
  assert.match(patched, /connected \|\| this\.now\(\) < this\.remoteMuxUntil \|\| fangcunActive\(this\)/);
  assert.match(patched, /relayTokenPath: join\(app\.getPath\("userData"\), "desktop-service", "fangcun-token\.txt"\)/);
  assert.equal(patchDshConnector(patched), patched);
});
