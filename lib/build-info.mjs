import { readFileSync } from 'node:fs';
import { join } from 'node:path';
export function readBuildInfo(root) {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  try {
    const info = JSON.parse(readFileSync(join(root, 'build-info.json'), 'utf8'));
    if (
      !Number.isSafeInteger(info.build) ||
      info.build < 1 ||
      info.version !== version ||
      !/^[a-f0-9]{64}$/.test(info.sourceSha256)
    )
      throw Error('Invalid build manifest');
    return info;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { version, build: 0, builtAt: null, sourceSha256: null };
  }
}
