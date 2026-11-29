import { createHash } from 'node:crypto';

const digest = (value) => createHash('sha256').update(value).digest('hex');
export function readAsarMain(source) {
  if (source.length < 16 || source.readUInt32LE(0) !== 4) throw new Error('Invalid ASAR prefix');
  const headerSize = source.readUInt32LE(4), jsonSize = source.readUInt32LE(12);
  if (jsonSize > headerSize - 8 || headerSize + 8 > source.length) throw new Error('Invalid ASAR header');
  const header = JSON.parse(source.subarray(16, 16 + jsonSize).toString('utf8'));
  const entry = header.files?.out?.files?.main?.files?.['index.js'];
  if (!entry || entry.unpacked || entry.integrity?.algorithm !== 'SHA256') throw new Error('Unsupported DSH main entry');
  const dataStart = 8 + headerSize, offset = Number(entry.offset), end = offset + entry.size;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || offset < 0 || dataStart + end > source.length) throw new Error('Invalid DSH entry bounds');
  const main = source.subarray(dataStart + offset, dataStart + end);
  if (digest(main) !== entry.integrity.hash) throw new Error('DSH main integrity mismatch');
  const blockSize = entry.integrity.blockSize;
  if (!Number.isSafeInteger(blockSize) || blockSize < 1) throw new Error('Invalid ASAR block size');
  const blocks = [];
  for (let i = 0; i < main.length; i += blockSize) blocks.push(digest(main.subarray(i, i + blockSize)));
  if (JSON.stringify(blocks) !== JSON.stringify(entry.integrity.blocks)) throw new Error('ASAR block integrity mismatch');
  return { header, entry, dataStart, offset, end, main };
}

// Rebuild only the header and one packed entry. Other packed bytes and unpacked
// metadata remain unchanged; changed entry length shifts only later offsets.
export function rewriteAsarMain(source, transform) {
  const parsed = readAsarMain(source);
  const nextMain = Buffer.from(transform(parsed.main.toString('utf8')));
  const delta = nextMain.length - parsed.main.length;
  const visit = (node) => {
    for (const entry of Object.values(node.files ?? {})) {
      if (entry.files) visit(entry);
      else if (entry !== parsed.entry && entry.offset !== undefined) {
        const offset = Number(entry.offset);
        if (offset >= parsed.end) entry.offset = String(offset + delta);
        else if (offset >= parsed.offset) throw new Error('Overlapping packed ASAR entry');
      }
    }
  };
  visit(parsed.header);
  parsed.entry.size = nextMain.length;
  parsed.entry.integrity.hash = digest(nextMain);
  parsed.entry.integrity.blocks = [];
  for (let i = 0; i < nextMain.length; i += parsed.entry.integrity.blockSize) parsed.entry.integrity.blocks.push(digest(nextMain.subarray(i, i + parsed.entry.integrity.blockSize)));
  const json = Buffer.from(JSON.stringify(parsed.header));
  const headerSize = 8 + Math.ceil(json.length / 4) * 4;
  const prefix = Buffer.alloc(8 + headerSize);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(headerSize - 4, 8);
  prefix.writeUInt32LE(json.length, 12);
  json.copy(prefix, 16);
  const archive = Buffer.concat([prefix, source.subarray(parsed.dataStart, parsed.dataStart + parsed.offset), nextMain, source.subarray(parsed.dataStart + parsed.end)]);
  readAsarMain(archive);
  return archive;
}
