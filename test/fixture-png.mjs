import { deflateSync } from 'node:zlib';
const crc = b => {
  let n = 0xffffffff;
  for (const byte of b) {
    n ^= byte;
    for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  }
  return (n ^ 0xffffffff) >>> 0;
};
function chunk(kind, data = Buffer.alloc(0)) {
  const length = Buffer.alloc(4),
    sum = Buffer.alloc(4),
    type = Buffer.from(kind);
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc(Buffer.concat([type, data])));
  return Buffer.concat([length, type, data, sum]);
}
export function png(metadata = false) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    ...(metadata ? [chunk('tEXt', Buffer.from('Private metadata'))] : []),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 255]))),
    chunk('IEND')
  ]);
}
