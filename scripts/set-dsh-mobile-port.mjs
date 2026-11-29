import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Build a separate, reviewable archive. Never overwrite an installed application.
// Reject changed layouts or hashes rather than applying a blind binary patch.
export function patchDshMobilePort(source, port = 43130) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || [43127, 43128, 43129].includes(port)) {
    throw new Error('Choose a separate integer port from 1024 to 65535.');
  }
  const headerSize = source.readUInt32LE(4);
  const jsonSize = source.readUInt32LE(12);
  if (jsonSize > headerSize - 8 || 8 + headerSize > source.length) throw new Error('Invalid ASAR header.');
  const header = JSON.parse(source.subarray(16, 16 + jsonSize).toString('utf8'));
  const entry = header.files?.out?.files?.main?.files?.['index.js'];
  if (!entry || entry.unpacked || entry.integrity?.algorithm !== 'SHA256') throw new Error('Unsupported DSH main entry.');
  const start = 8 + headerSize + Number(entry.offset);
  const end = start + entry.size;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 8 + headerSize || end > source.length) {
    throw new Error('Invalid DSH entry bounds.');
  }
  const main = source.subarray(start, end);
  if (sha256(main) !== entry.integrity.hash) throw new Error('DSH main integrity mismatch.');
  const blockSize = entry.integrity.blockSize;
  if (!Number.isSafeInteger(blockSize) || blockSize < 1) throw new Error('Invalid integrity block size.');
  const blockHashes = [];
  for (let offset = 0; offset < main.length; offset += blockSize) blockHashes.push(sha256(main.subarray(offset, offset + blockSize)));
  if (JSON.stringify(blockHashes) !== JSON.stringify(entry.integrity.blocks)) throw new Error('DSH integrity block mismatch.');
  const original = main.toString('utf8');
  const expected = 'if (!development) return { profile: "dsh-desktop", harnessPort: defaultHarnessPort, mobilePort: 43127 };';
  const replacement = expected.replace('43127', String(port));
  if (original.includes(replacement) && !original.includes(expected)) {
    return { archive: Buffer.from(source), changed: false, port, mainHash: entry.integrity.hash };
  }
  if (original.split(expected).length !== 2) throw new Error('DSH production-port source changed; review the new version first.');
  const nextMain = Buffer.from(original.replace(expected, replacement));
  if (nextMain.length !== main.length) throw new Error('Patch must preserve entry size.');
  entry.integrity.hash = sha256(nextMain);
  entry.integrity.blocks = [];
  for (let offset = 0; offset < nextMain.length; offset += blockSize) entry.integrity.blocks.push(sha256(nextMain.subarray(offset, offset + blockSize)));
  const nextHeader = Buffer.from(JSON.stringify(header));
  if (nextHeader.length !== jsonSize) throw new Error('Patch must preserve header size.');
  const archive = Buffer.from(source);
  nextHeader.copy(archive, 16);
  nextMain.copy(archive, start);
  return { archive, changed: true, port, mainHash: entry.integrity.hash };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [sourcePath, outputPath, rawPort = '43130'] = process.argv.slice(2);
  if (!sourcePath || !outputPath || resolve(sourcePath).toLowerCase() === resolve(outputPath).toLowerCase()) {
    throw new Error('Usage: node scripts/set-dsh-mobile-port.mjs ORIGINAL_ASAR NEW_ASAR [43130]. Output must be a new file.');
  }
  const source = await readFile(sourcePath);
  const result = patchDshMobilePort(source, Number(rawPort));
  await writeFile(outputPath, result.archive, { flag: 'wx' });
  console.log(JSON.stringify({ changed: result.changed, port: result.port, sourceSha256: sha256(source), outputSha256: sha256(result.archive), mainSha256: result.mainHash }));
}
