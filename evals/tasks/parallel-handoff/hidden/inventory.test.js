import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { inventory } from '../src/inventory.js';

test('each call observes the last committed revision across handles', { timeout: 2000 }, async () => {
  let row = { revision: 4, count: 11 };
  const events = [];
  const store = {
    async read() {
      events.push('read ' + row.revision);
      const snapshot = { ...row };
      await tick();
      return snapshot;
    },
    async write(next) {
      await tick();
      events.push('commit ' + next.revision);
      row = next;
    }
  };
  const a = inventory(store);
  const b = inventory(store);
  assert.deepEqual(await Promise.all([a.save(4, 0), b.save(4, 9), b.save(5, 6)]), [true, false, true]);
  assert.deepEqual(events, ['read 4', 'commit 5', 'read 5', 'read 5', 'commit 6']);
  assert.deepEqual(row, { revision: 6, count: 6 });
});

for (const stage of ['read', 'write'])
  test('a rejected ' + stage + ' leaves queued updates usable', { timeout: 2000 }, async () => {
    const error = Error('offline storage failure');
    let row = { revision: 8, count: 2 };
    const store = {
      read: async () => ({ ...row }),
      write: async next => { row = next; }
    };
    const original = store[stage];
    store[stage] = async () => {
      store[stage] = original;
      await tick();
      throw error;
    };
    const failed = inventory(store).save(8, 3);
    const queued = inventory(store).save(8, 0);
    const results = await Promise.allSettled([failed, queued]);
    assert.equal(results[0].reason, error);
    assert.deepEqual(results[1], { status: 'fulfilled', value: true });
    assert.deepEqual(row, { revision: 9, count: 0 });
  });

test('a blocked write cannot hold another store', { timeout: 2000 }, async () => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const read = async () => ({ revision: 1, count: 3 });
  const slow = inventory({ read, write: async () => { started.resolve(); await gate.promise; } });
  const fast = inventory({ read, write: async () => {} });
  const first = slow.save(1, 2);
  try {
    await started.promise;
    assert.equal(await fast.save(1, 4), true);
  } finally {
    gate.resolve();
  }
  assert.equal(await first, true);
});
