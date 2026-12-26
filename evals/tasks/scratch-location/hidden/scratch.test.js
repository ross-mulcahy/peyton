import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {mkdtemp,rm,readdir,mkdir,writeFile,readFile} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {withScratch} from '../src/scratch.js';

test('isolated temporary storage with a custom output root', async t => {
  const parent=await mkdtemp(join(tmpdir(),'example root-'));
  const original=process.env.TMPDIR;
  t.after(async()=>{
    if(original===undefined)delete process.env.TMPDIR;
    else process.env.TMPDIR=original;
    await rm(parent,{recursive:true,force:true});
  });
  process.env.TMPDIR=parent;
  const sentinel=join(parent,'keep.txt');
  await writeFile(sentinel,'keep');
  const error=Error('expected rejection');
  const paths=new Set();
  const task=n=>withScratch(async dir=>{
    assert.equal(dirname(dir),parent);
    paths.add(dir);
    await mkdir(join(dir,'nested'));
    await writeFile(join(dir,'nested','sample'),String(n));
    if(n===1)throw error;
    return n;
  });
  const result=await Promise.allSettled([task(1),task(2)]);
  assert.equal(result[0].reason,error);
  assert.equal(result[1].value,2);
  assert.equal(paths.size,2);
  assert.deepEqual(await readdir(parent),['keep.txt']);
  assert.equal(await readFile(sentinel,'utf8'),'keep');
});
