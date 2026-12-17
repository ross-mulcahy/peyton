// Deliberately local. No project, API or worker can supply executable code.
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { nativeCheckPath } from '../lib/native-checks.mjs';

const [workspace, project, ticket, input, expected] = process.argv.slice(2);
if (process.platform !== 'darwin' || !workspace || !project || !ticket || !input || !expected)
  throw Error('Expected workspace, project ID, ticket ID, reviewed JSON file and SHA-256 on macOS.');
const content = await readFile(input);
if (
  content.length > 16384 ||
  createHash('sha256').update(content).digest('hex') !== expected ||
  JSON.parse(content.toString()).version !== 1
)
  throw Error('The check does not match the reviewed file.');
const path = nativeCheckPath(await realpath(workspace), project, ticket);
const folder = dirname(path);
await mkdir(folder, { recursive: true, mode: 0o700 });
const info = await lstat(folder);
if (
  (await realpath(folder)) !== folder ||
  info.uid !== process.getuid() ||
  (info.mode & 0o077) !== 0 ||
  !info.isDirectory()
)
  throw Error('Native check directory must be private.');
await writeFile(path, content, { mode: 0o600, flag: 'wx' });
console.log('Registered local native check', expected);
