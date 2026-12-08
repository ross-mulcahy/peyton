import { createHash, randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { mkdir, lstat, open, realpath, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { fail, text } from './store.mjs';
export const imageLimit = 2 * 1024 * 1024;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hash = b => createHash('sha256').update(b).digest('hex');
const crc = b => {
  let n = 0xffffffff;
  for (const byte of b) {
    n ^= byte;
    for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  }
  return (n ^ 0xffffffff) >>> 0;
};
// Accept bounded RGB/RGBA PNG only; validate pixel stream and strip ancillary metadata.
export function screenshotPNG(bytes) {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length < 57 ||
    bytes.length > imageLimit ||
    bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
  )
    throw fail('Choose a valid PNG screenshot up to 2 MiB. JPEG and WebP files are converted by Peyton before upload.');
  let offset = 8,
    width,
    height,
    channels,
    ended = false;
  const chunks = [],
    data = [];
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset),
      end = offset + 12 + size;
    if (end > bytes.length) throw fail('Screenshot PNG is incomplete.');
    const kind = bytes.subarray(offset + 4, offset + 8).toString('ascii'),
      body = bytes.subarray(offset + 8, end - 4);
    if (crc(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4))
      throw fail('Screenshot checksum is invalid.');
    if (offset === 8) {
      if (kind !== 'IHDR' || size !== 13) throw fail('Screenshot PNG header is invalid.');
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (
        !width ||
        !height ||
        width > 4096 ||
        height > 4096 ||
        width * height > 8000000 ||
        body[8] !== 8 ||
        ![2, 6].includes(body[9]) ||
        body[10] ||
        body[11] ||
        body[12]
      )
        throw fail('Screenshot must be a non-interlaced RGB/RGBA image within 4096 pixels and 8 megapixels.');
      channels = body[9] === 6 ? 4 : 3;
    } else if (kind === 'IHDR') throw fail('Duplicate screenshot header.');
    if (kind === 'IDAT') data.push(body);
    if (['IHDR', 'IDAT', 'IEND'].includes(kind)) chunks.push(bytes.subarray(offset, end));
    if (kind === 'IEND') {
      if (size || end !== bytes.length) throw fail('Screenshot PNG ending is invalid.');
      ended = true;
      break;
    }
    offset = end;
  }
  if (!ended || !data.length) throw fail('Screenshot PNG is incomplete.');
  try {
    const stride = width * channels + 1,
      raw = inflateSync(Buffer.concat(data), { maxOutputLength: stride * height });
    if (raw.length !== stride * height) throw Error();
    for (let i = 0; i < height; i++) if (raw[i * stride] > 4) throw Error();
  } catch {
    throw fail('Screenshot pixel data is invalid or too large.');
  }
  return { bytes: Buffer.concat([bytes.subarray(0, 8), ...chunks]), width, height };
}
export function activeScreenshots(ticket) {
  return (ticket?.screenshots ?? []).filter(s => !s.removedAt).slice(-6);
}
export function selectedScreenshots(ticket) {
  return activeScreenshots(ticket)
    .slice(-3)
    .map(({ id, filename, caption, bytes, width, height, sha256, createdAt }) => ({
      id,
      filename,
      caption,
      bytes,
      width,
      height,
      sha256,
      createdAt
    }));
}
async function folder(directory, ticketId, create = false) {
  if (!uuid.test(ticketId)) throw fail('Invalid ticket image path.');
  let path = await realpath(directory);
  for (const part of ['runs', ticketId, 'ticket-attachments']) {
    path = join(path, part);
    if (create)
      await mkdir(path, { mode: 0o700 }).catch(e => {
        if (e.code !== 'EEXIST') throw e;
      });
    const s = await lstat(path);
    if (!s.isDirectory() || s.isSymbolicLink()) throw fail('Screenshot storage must be a regular directory.');
  }
  return path;
}
export async function saveScreenshot(store, directory, ticketId, input) {
  if (
    typeof input.data !== 'string' ||
    input.data.length > Math.ceil(imageLimit / 3) * 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(input.data)
  )
    throw fail('Screenshot encoding is invalid or too large.');
  const raw = Buffer.from(input.data, 'base64');
  if (raw.toString('base64') !== input.data) throw fail('Screenshot encoding is invalid.');
  const image = screenshotPNG(raw),
    id = randomUUID();
  const meta = {
    id,
    filename:
      (text(input.filename ?? 'Screenshot.png', 'Screenshot name', 150, true)
        .replace(/[\\/\p{Cc}]/gu, '_')
        .replace(/\.[^.]*$/, '') || 'Screenshot') + '.png',
    caption: text(input.caption ?? '', 'Screenshot caption', 1000),
    mime: 'image/png',
    bytes: image.bytes.length,
    width: image.width,
    height: image.height,
    sha256: hash(image.bytes),
    createdAt: new Date().toISOString()
  };
  store.get('tickets', ticketId);
  const path = join(await folder(directory, ticketId, true), id + '.png');
  let file;
  try {
    file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await file.writeFile(image.bytes);
    await file.close();
    file = null;
    return store.atomic(() => {
      const ticket = store.get('tickets', ticketId),
        screenshots = ticket.screenshots ?? [];
      if (
        activeScreenshots(ticket).length >= 6 ||
        screenshots.length >= 24 ||
        screenshots.reduce((n, s) => n + s.bytes, 0) + meta.bytes > 8 * 1024 * 1024
      )
        throw fail('This ticket has reached its screenshot limit (6 active, 24 historical, 8 MiB total).');
      ticket.screenshots = [...screenshots, meta];
      ticket.updatedAt = new Date(
        Math.max(Date.now(), Date.parse(ticket.updatedAt || ticket.createdAt) + 1)
      ).toISOString();
      store.put('tickets', ticket);
      return { ticket, screenshot: meta };
    });
  } catch (error) {
    await file?.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw error;
  }
}
export async function readScreenshot(directory, ticketId, meta) {
  if (!meta || !uuid.test(meta.id)) throw fail('Screenshot not found.', 404);
  const path = join(await folder(directory, ticketId), meta.id + '.png'),
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== meta.bytes || info.size > imageLimit)
      throw fail('Screenshot is unavailable or changed.');
    const bytes = await file.readFile();
    if (hash(bytes) !== meta.sha256) throw fail('Screenshot checksum changed.');
    return { path, bytes };
  } finally {
    await file.close();
  }
}
