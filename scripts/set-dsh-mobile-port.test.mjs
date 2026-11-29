import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import vm from 'node:vm';
import { patchDshMobilePort } from './set-dsh-mobile-port.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const originalFunction = `function developmentEnvironment(development, defaultHarnessPort, env = {}) {
  if (!development) return { profile: "dsh-desktop", harnessPort: defaultHarnessPort, mobilePort: 43127 };
  return { profile: env.DSH_DEV_PROFILE || "dsh-desktop-dev", harnessPort: defaultHarnessPort + 1, mobilePort: 43128 };
}`;
function fixture(source = originalFunction) {
  const main = Buffer.from(source);
  const header = Buffer.from(JSON.stringify({ files: { out: { files: { main: { files: { 'index.js': {
    size: main.length, offset: '0', integrity: { algorithm: 'SHA256', hash: hash(main), blockSize: 4194304, blocks: [hash(main)] },
  } } } } } } }));
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(header.length + 8, 4);
  prefix.writeUInt32LE(header.length + 4, 8);
  prefix.writeUInt32LE(header.length, 12);
  return Buffer.concat([prefix, header, main, Buffer.from('unrelated asset remains unchanged')]);
}
function parts(archive) {
  const header = JSON.parse(archive.subarray(16, 16 + archive.readUInt32LE(12)).toString());
  const entry = header.files.out.files.main.files['index.js'];
  const start = 8 + archive.readUInt32LE(4) + Number(entry.offset);
  return { entry, main: archive.subarray(start, start + entry.size), tail: archive.subarray(start + entry.size) };
}

test('changes the production bridge while preserving production identity, Harness and development ports', () => {
  const source = fixture();
  const before = Buffer.from(source);
  const result = patchDshMobilePort(source);
  assert.equal(result.changed, true);
  assert.deepEqual(source, before);
  assert.equal(result.archive.length, source.length);
  const patched = parts(result.archive);
  const run = (development) => vm.runInNewContext(`${patched.main.toString()}\nJSON.stringify(developmentEnvironment(${development}, 43129));`);
  assert.deepEqual(JSON.parse(run(false)), { profile: 'dsh-desktop', harnessPort: 43129, mobilePort: 43130 });
  assert.deepEqual(JSON.parse(run(true)), { profile: 'dsh-desktop-dev', harnessPort: 43130, mobilePort: 43128 });
  assert.equal(hash(patched.main), patched.entry.integrity.hash);
  assert.deepEqual(patched.entry.integrity.blocks, [hash(patched.main)]);
  assert.deepEqual(patched.tail, parts(source).tail);
});
test('reapplying the same reviewed change is idempotent', () => {
  const first = patchDshMobilePort(fixture());
  const second = patchDshMobilePort(first.archive);
  assert.equal(second.changed, false);
  assert.deepEqual(second.archive, first.archive);
});
test('rejects unreviewed source changes', () => {
  assert.throws(() => patchDshMobilePort(fixture(originalFunction.replace('mobilePort: 43127', 'mobilePort: 43200'))), /source changed/);
});
test('rejects archive corruption before changing any bytes', () => {
  const source = fixture();
  source[8 + source.readUInt32LE(4) + 3] ^= 1;
  assert.throws(() => patchDshMobilePort(source), /integrity mismatch/);
});
test('rejects reserved, invalid, and size-changing target ports', () => {
  for (const port of [43127, 43128, 43129, 80, 65536, 1.5]) assert.throws(() => patchDshMobilePort(fixture(), port), /separate integer port/);
  assert.throws(() => patchDshMobilePort(fixture(), 8080), /preserve entry size/);
});
