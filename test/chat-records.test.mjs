import test from 'node:test';
import assert from 'node:assert/strict';
import { chatRecordsChanged } from '../public/ask-peyton.js';

test('chat history warns about changed records without treating an old answer as live status', () => {
  const turns = [
    { role: 'peyton', at: '2026-12-12T12:00:00Z' },
    { role: 'owner', at: '2026-12-12T12:03:00Z' }
  ];
  const tickets = [
    { id: 'one', projectId: 'p', updatedAt: '2026-12-12T12:02:00Z' },
    { id: 'two', projectId: 'other', updatedAt: '2026-12-12T12:05:00Z' }
  ];
  assert.equal(chatRecordsChanged(turns, tickets, 'p', 'one'), true);
  assert.equal(chatRecordsChanged(turns, tickets, 'p', 'different'), false);
  assert.equal(chatRecordsChanged(turns, tickets, 'missing'), false);
  assert.equal(chatRecordsChanged([], tickets, 'p'), false);
  assert.equal(chatRecordsChanged([{ role: 'peyton', at: 'invalid' }], tickets, 'p'), false);
  assert.equal(chatRecordsChanged([...turns, { role: 'peyton', at: '2026-12-12T12:04:00Z' }], tickets, 'p'), false);
});
