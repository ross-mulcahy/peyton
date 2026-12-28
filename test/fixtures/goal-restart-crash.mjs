// Crash a real coordinator after a synthetic remote edit, before its
// reply arrives. The only persisted payload is a normal encrypted receipt.
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { createApp } from '../../server.mjs';
import { createGoalWorkerPool, frameLimit, releaseHash } from '../../lib/goal-worker.mjs';
import { saveReceipt } from '../../lib/goal-worker-receipt.mjs';
import { packTree } from '../../lib/goal-worker-tree.mjs';
import { validateResult } from '../../lib/workers.mjs';

const root = process.argv[2];
const guest = join(root, 'guest');
await mkdir(guest);
const files = ['app.js', 'app.test.js'];
await writeFile(join(guest, files[0]), 'console.log(2);');
await writeFile(join(guest, files[1]), "require('node:test')('two',()=>require('node:assert').equal(1+1,2));");
const tree = await packTree(guest);
const frames = [
  { event: { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 }, text: 'synthetic usage' } },
  {
    event: {
      type: 'file_change',
      status: 'completed',
      changes: files.map(path => ({ path, kind: 'add' })),
      text: 'Wrote files'
    }
  }
];
const hash = releaseHash();
const pool = createGoalWorkerPool('synthetic', {
  inspect: async () => {},
  start() {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => {} });
    child.stdin = new Writable({
      write(bytes, _, done) {
        const { receipt, tree: base } = JSON.parse(bytes);
        const result = {
          outcome: 'completed',
          summary: 'Implemented.',
          deliverables: [],
          questions: [],
          blocker: null,
          permissionRequest: null,
          evidence: { criteria: [], filesChanged: files, commandsRun: [] }
        };
        const payload = [...frames, { result, base: base.hash, tree }].map(m => JSON.stringify(m)).join('\n');
        saveReceipt(receipt, hash, payload, frameLimit).then(() => {
          if (['usage', 'contradiction'].includes(process.argv[3]))
            child.stdout.write(JSON.stringify(frames[0]) + '\n');
          process.exit(0);
        });
        done();
      }
    });
    setImmediate(() => child.stdout.write(JSON.stringify({ ready: hash, receipts: true }) + '\n'));
    return child;
  }
});
const app = createApp({
  dataDir: join(root, 'data'),
  goalRoot: join(root, 'goals'),
  checkCodex: async () => ({ available: true }),
  getModels: async () => [],
  connectionOptions: { env: {} },
  workers: {
    codex: async req => {
      if (!req.durable || req.run.type !== 'execute') process.exit(2);
      await pool(req, validateResult);
      process.exit(3);
    }
  }
});
app.store.put('local_settings', { id: 'fixture' });
setTimeout(() => process.exit(4), 15000);
