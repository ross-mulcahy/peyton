import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketView } from '../lib/ticket-folder.mjs';
import { activePermissions, permissionContext } from '../lib/project-permissions.mjs';

test('a ticket copy retains existing project grants without reviving stale or revoked access', () => {
  const grant = {
    id: 'approved',
    projectId: 'p',
    projectPath: '/project',
    capability: 'file-read',
    resource: '/Downloads/news.eml',
    actions: ['read'],
    limits: 'One file only.',
    status: 'approved',
    file: { sha256: 'saved', size: 10 }
  };
  const project = {
    id: 'p',
    path: '/project',
    permissions: [
      grant,
      { ...grant, id: 'revoked', status: 'revoked' },
      { ...grant, id: 'foreign', projectId: 'other' },
      { ...grant, id: 'old-folder', projectPath: '/old' }
    ]
  };
  const ticket = { workCopy: { status: 'active', folder: '/project', path: '/copies/ticket' } };
  const before = structuredClone(project);
  const view = ticketView(project, ticket);
  assert.deepEqual(activePermissions(view), [{ ...grant, projectPath: '/copies/ticket' }]);
  assert.equal(permissionContext(view).length, 1);
  assert.equal(permissionContext(view)[0].resource, grant.resource);
  assert.deepEqual(permissionContext(view)[0].actions, ['read']);
  assert.deepEqual(project, before, 'projection never rewrites the saved approval');
  assert.deepEqual(activePermissions(ticketView({ ...project, path: '/different' }, ticket)), []);
  assert.deepEqual(activePermissions(ticketView(project, { workCopy: { ...ticket.workCopy, folder: '/old' } })), []);
  assert.equal(ticketView(project, {}), project);
});
