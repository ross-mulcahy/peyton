import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

export async function withScratch(callback) {
  const dir = await mkdtemp(join(process.cwd(), 'scratch-'));
  try {
    return await callback(dir);
  } finally {
    await rm(dir, {recursive:true,force:true});
  }
}
