import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A one-turn key travels only inside pinned SSH stdin. Never put it in
// process arguments, files, prompts, event logs or the coordinator database.
// A stale guest can retain only ciphertext after the connection closes.
const lifetime = 120000;
const overhead = 8 + 12 + 16; // expiration, nonce, authentication tag
const invalid = () => Error('Private worker receipt unavailable.');
export const validReceipt = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);

async function location(key) {
  if (!validReceipt(key)) throw invalid();
  const uid = process.getuid();
  const dir = join(await realpath(tmpdir()), 'peyton-replies-' + uid);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) throw invalid();
  return { dir, path: join(dir, createHash('sha256').update(key).digest('hex')) };
}

// Bound total retained replies even when jobs arrive faster than expiry.
// Cleanup is opportunistic. The authenticated expiration is checked on read.
async function prune(dir) {
  const files = [];
  for (const name of await readdir(dir)) {
    if (!validReceipt(name)) continue;
    const path = join(dir, name);
    const stat = await lstat(path).catch(() => null);
    if (stat?.isFile()) files.push({ path, time: stat.mtimeMs });
  }
  files.sort((a, b) => b.time - a.time);
  for (const [i, file] of files.entries())
    if (i >= 15 || file.time <= Date.now() - lifetime) await unlink(file.path).catch(() => {});
}

export async function saveReceipt(key, release, text, limit) {
  if (Buffer.byteLength(text) > limit) throw invalid();
  const { dir, path } = await location(key);
  await prune(dir);
  const header = randomBytes(20);
  header.writeBigUInt64BE(BigInt(Date.now() + lifetime));
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), header.subarray(8));
  cipher.setAAD(Buffer.concat([header, Buffer.from(release)]));
  const bytes = Buffer.concat([header, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
}

export async function readReceipt(key, release, limit) {
  const { path } = await location(key);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size <= overhead ||
      stat.size > limit + overhead ||
      stat.uid !== process.getuid() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600
    )
      throw invalid();
    const bytes = await handle.readFile();
    if (bytes.length !== stat.size) throw invalid();
    const header = bytes.subarray(0, 20);
    const ttl = Number(header.readBigUInt64BE()) - Date.now();
    if (ttl <= 0 || ttl > lifetime) throw invalid();
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), header.subarray(8));
    decipher.setAAD(Buffer.concat([header, Buffer.from(release)]));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(20, -16)), decipher.final()]).toString('utf8');
  } finally {
    await handle.close();
  }
}
