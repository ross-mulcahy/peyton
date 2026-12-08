import test from 'node:test';
import assert from 'node:assert/strict';
import { currentProject, scopedCaptures, pendingIdea } from '../public/capture-scope.js';
test('project Inbox includes only its captures and counts neither ticket nor project conversions as pending', () => {
  const state = {
    workspace: 'personal',
    projectId: 'a',
    data: {
      projects: [
        { id: 'a', workspace: 'personal' },
        { id: 'w', workspace: 'work' }
      ],
      captures: [
        { id: 1, workspace: 'personal', projectId: 'a' },
        { id: 2, workspace: 'personal', projectId: 'b' },
        { id: 3, workspace: 'personal', projectId: null, intent: 'project' },
        { id: 4, workspace: 'work', projectId: 'w' },
        { id: 5, workspace: 'personal', projectId: 'a', createdProjectId: 'a' },
        { id: 6, workspace: 'personal', projectId: 'a', ticketId: 't' }
      ]
    }
  };
  assert.equal(currentProject(state).id, 'a');
  assert.deepEqual(
    scopedCaptures(state)
      .filter(pendingIdea)
      .map(c => c.id),
    [1]
  );
  state.projectId = '';
  assert.equal(currentProject(state), null);
  assert.deepEqual(
    scopedCaptures(state)
      .filter(pendingIdea)
      .map(c => c.id),
    [1, 2, 3]
  );
  state.projectId = 'w';
  assert.equal(currentProject(state), null);
});
