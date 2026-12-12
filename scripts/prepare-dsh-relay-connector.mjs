import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rewriteAsarMain } from './lib/asar-main.mjs';

export const CONNECTOR_HELPER = `
// Fangcun connector v1: persistent host-only credential. No mobile token,
// user message, or desktop bootstrap credential is exposed by this connector.
function fangcunConnectorToken(path) {
  if (!path) return null;
  const read = () => {
    const token = __fangcunFs.readFileSync(path, 'utf8').trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid Fangcun connector credential');
    return token;
  };
  try { return read(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  __fangcunFs.mkdirSync(__fangcunPath.dirname(path), { recursive: true });
  try { __fangcunFs.writeFileSync(path, __fangcunCrypto.randomBytes(32).toString('base64url') + '\\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return read();
}
function fangcunConnectorAuthorized(request, expected) {
  const address = request.socket.remoteAddress || '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) return false;
  const candidate = request.headers['x-fangcun-token'] ?? request.headers['x-codex-relay-token'];
  if (typeof candidate !== 'string' || !expected) return false;
  const a = Buffer.from(candidate), b = Buffer.from(expected);
  return a.length === b.length && __fangcunCrypto.timingSafeEqual(a, b);
}
`;

// Fangcun connector v2: only authenticated requests renew the lease. The
// native connection indicator still reflects actual native mobile sessions.
export const CONNECTOR_LIFECYCLE = `
// Fangcun connector v2:
function fangcunActive(bridge) {
  return bridge.fangcunUntil > Date.now();
}
function fangcunTouch(bridge) {
  bridge.fangcunUntil = Date.now() + 15000;
  clearTimeout(bridge.fangcunTimer);
  bridge.fangcunTimer = setTimeout(() => {
    bridge.fangcunTimer = undefined;
    bridge.syncConnected();
  }, 15000);
  bridge.fangcunTimer.unref?.();
  bridge.syncConnected();
}
function fangcunRestart(bridge) {
  clearTimeout(bridge.fangcunRestartTimer);
  bridge.fangcunRestartTimer = setTimeout(() => {
    bridge.fangcunRestartTimer = undefined;
    if (bridge.server && (bridge.sessions.size > 0 || fangcunActive(bridge))) bridge.syncConnected();
  }, 500);
  bridge.fangcunRestartTimer.unref?.();
}
function fangcunStop(bridge) {
  clearTimeout(bridge.fangcunRestartTimer);
  bridge.fangcunRestartTimer = undefined;
  clearTimeout(bridge.fangcunTimer);
  bridge.fangcunTimer = undefined;
  bridge.fangcunUntil = 0;
}
`;

function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2) throw new Error('Unreviewed DSH source: ' + before.slice(0, 70));
  return source.replace(before, after);
}

function replaceFirstMatching(source, pairs, label) {
  const matched = pairs.filter(([before]) => source.includes(before));
  if (matched.length !== 1) throw new Error('Unreviewed DSH source: ' + label);
  return replaceOnce(source, matched[0][0], matched[0][1]);
}

export function patchDshConnector(source) {
  if (source.includes('// Fangcun connector v2:')) return source;
  let result = source;
  if (!source.includes('// Fangcun connector v1:')) {
    const oldPort = 'if (!development) return { profile: "dsh-desktop", harnessPort: defaultHarnessPort, mobilePort: 43127 };';
    const newPort = oldPort.replace('43127', '43130');
    const oldPackagedPort = 'function desktopMobilePort(packaged, env = process.env) {\n  if (packaged) return 43127;';
    const newPackagedPort = oldPackagedPort.replace('43127', '43130');

    let patchedAnyPort = false;
    if (result.includes(oldPort)) {
      result = replaceOnce(result, oldPort, newPort);
      patchedAnyPort = true;
    } else if (result.includes(newPort)) {
      patchedAnyPort = true;
    }
    if (result.includes(oldPackagedPort)) {
      result = replaceOnce(result, oldPackagedPort, newPackagedPort);
      patchedAnyPort = true;
    } else if (result.includes(newPackagedPort)) {
      patchedAnyPort = true;
    }
    if (!patchedAnyPort) throw new Error('DSH mobile port source changed');

    result = replaceOnce(result,
      'class LanMobileBridge {\n  constructor(options) {\n    this.options = options;\n    this.now = options.now ?? Date.now;',
      'class LanMobileBridge {\n  constructor(options) {\n    this.options = options;\n    this.now = options.now ?? Date.now;\n    this.relayConnectorToken = fangcunConnectorToken(options.relayTokenPath);');
    result = replaceOnce(result,
      '  authorized(request, remoteAddress, connectionMode) {\n    const token = this.mobileToken(request);',
      '  authorized(request, remoteAddress, connectionMode) {\n    if (fangcunConnectorAuthorized(request, this.relayConnectorToken)) return true;\n    const token = this.mobileToken(request);');

    // Match both legacy (harnessUrl first) and newer v0.15+ (comment + product() before harnessUrl) initializers.
    const bridgeRegex = /((?:const\s+)?mobileBridge\s*=\s*(?:safeMode\s*\?\s*void 0\s*:\s*)?new LanMobileBridge\(\{[\s\S]{0,400}?)(harnessUrl:)/g;
    const bridgeMatches = [...result.matchAll(bridgeRegex)];
    if (bridgeMatches.length !== 1) {
      throw new Error('Unreviewed DSH source: mobileBridge init count=' + bridgeMatches.length);
    }
    const bridgeMatch = bridgeMatches[0];
    const fullInit = bridgeMatch[0];
    const replacementInit = `${bridgeMatch[1]}relayTokenPath: join(app.getPath("userData"), "desktop-service", "fangcun-token.txt"),\n    ${bridgeMatch[2]}`;
    result = replaceOnce(result, fullInit, replacementInit);

    result = 'import * as __fangcunFs from "node:fs";\nimport * as __fangcunPath from "node:path";\nimport * as __fangcunCrypto from "node:crypto";\n' + result + CONNECTOR_HELPER;
  }

  result = replaceOnce(result,
    'if (fangcunConnectorAuthorized(request, this.relayConnectorToken)) return true;',
    'if (fangcunConnectorAuthorized(request, this.relayConnectorToken)) { fangcunTouch(this); return true; }');

  result = replaceFirstMatching(result, [
    ['  async stop() {\n    const server = this.server;', '  async stop() {\n    fangcunStop(this);\n    const server = this.server;'],
    ['  async stop() {\n    const detach = this.detachProduct;', '  async stop() {\n    fangcunStop(this);\n    const detach = this.detachProduct;'],
  ], 'async stop()');

  result = replaceFirstMatching(result, [
    ['    if (connected) this.startMuxMonitor();\n    else this.muxAbort?.abort();', '    if (connected || fangcunActive(this)) this.startMuxMonitor();\n    else this.muxAbort?.abort();'],
    ['    if (connected || this.now() < this.remoteMuxUntil) this.startMuxMonitor();\n    else this.muxAbort?.abort();', '    if (connected || this.now() < this.remoteMuxUntil || fangcunActive(this)) this.startMuxMonitor();\n    else this.muxAbort?.abort();'],
  ], 'syncConnected()');

  result = replaceOnce(result,
    '        this.muxAbort = void 0;\n        this.muxTask = void 0;\n      }\n    });',
    '        this.muxAbort = void 0;\n        this.muxTask = void 0;\n        this.workspaceSnapshot = void 0;\n        if (this.server && (this.sessions.size > 0 || fangcunActive(this))) fangcunRestart(this);\n      }\n    });');
  result = replaceOnce(result,
    '      const snapshot = this.workspaceSnapshot;\n      if (snapshot === void 0) return { ok: false, error: "Harness workspaces are not loaded yet." };',
    '      if (fangcunActive(this)) {\n        for (let attempt = 0; this.workspaceSnapshot === void 0 && attempt < 50 && fangcunActive(this); attempt++) {\n          await new Promise((resolve) => setTimeout(resolve, 100));\n        }\n      }\n      const snapshot = this.workspaceSnapshot;\n      if (snapshot === void 0) return { ok: false, error: "Harness workspaces are not loaded yet." };');
  result = replaceOnce(result,
    '        this.eventClientId = void 0;\n        socket.send(JSON.stringify({',
    '        this.eventClientId = void 0;\n        this.workspaceSnapshot = void 0;\n        socket.send(JSON.stringify({');

  if (result.includes('43127')) throw new Error('Unpatched DSH port 43127 remains in main bundle');
  return result + CONNECTOR_LIFECYCLE;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output || resolve(input).toLowerCase() === resolve(output).toLowerCase()) throw new Error('Supply original ASAR and a new candidate output file');
  const source = await readFile(input);
  const candidate = rewriteAsarMain(source, patchDshConnector);
  await writeFile(output, candidate, { flag: 'wx' });
  console.log(JSON.stringify({ sourceSha256: createHash('sha256').update(source).digest('hex'), candidateSha256: createHash('sha256').update(candidate).digest('hex'), bytes: candidate.length }));
}
