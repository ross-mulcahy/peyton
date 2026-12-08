import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionAction, decisionReceipt } from '../public/ui-state.js';
test('approval language states the concrete effect and permission receipt reports actual queue state', () => {
  const ticket = { phases: [{ id: 'build', name: 'Build', status: 'pending' }] };
  assert.equal(decisionAction(ticket, { action: 'authorize' }).label, 'Approve access & start Build');
  assert.match(decisionAction(ticket, { action: 'no_change' }).next, /does not save a new permission or start work/);
  assert.match(decisionAction(ticket, { action: 'revise' }).next, /will not start automatically/);
  const review = { approvedPermissionId: 'permission', continuationQueueId: 'job' },
    data = {
      projects: [
        {
          permissions: [
            { id: 'permission', status: 'approved', resource: 'Gmail', actions: ['mark opened messages as read'] }
          ]
        }
      ],
      queue: [{ id: 'job', status: 'paused', reason: 'Global queue is paused.' }]
    };
  assert.match(decisionReceipt(review, data), /Permission saved: Gmail/);
  assert.match(decisionReceipt(review, data), /Work has not continued: Global queue is paused/);
  data.queue[0].status = 'running';
  assert.match(decisionReceipt(review, data), /Work is running/);
  data.projects[0].permissions[0].status = 'revoked';
  assert.match(decisionReceipt(review, data), /since been revoked/);
});
