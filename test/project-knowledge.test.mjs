import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildProjectKnowledge, KNOWLEDGE_BUDGET_BYTES } from '../lib/project-knowledge.mjs';
import { buildPrompt, prepareKnowledgeReference } from '../lib/workers.mjs';
import { createApp } from '../server.mjs';
import { assessment } from './decision-helpers.mjs';
const baseProject = { id: 'p', workspace: 'personal', name: 'Kit project', brief: 'A small kit' };
const source = {
  id: 'source',
  projectId: 'p',
  workspace: 'personal',
  title: 'Define bundle specification',
  status: 'done',
  revision: 1,
  questions: [{ id: 'q', question: 'Include food?', answer: 'No food or drinks.', createdAt: '2026-12-04' }],
  notes: [],
  phases: [{ id: 'phase', name: 'Definition', status: 'completed', evidence: 'Definition agreed' }],
  updatedAt: '2026-12-04'
};
const run = {
  id: 'r',
  ticketId: 'source',
  projectId: 'p',
  type: 'execute',
  phaseId: 'phase',
  revision: 1,
  status: 'succeeded',
  endedAt: '2026-12-04',
  result: {
    outcome: 'completed',
    summary: 'Definition agreed',
    deliverables: ['**Bundle specification.**\nOne radio, one torch, 8 AA batteries, one power bank, one checklist.']
  }
};
const target = {
  id: 'target',
  projectId: 'p',
  workspace: 'personal',
  title: 'Price the bundle',
  requirements: 'Use the first bundle specification and quantities.',
  acceptance: 'A cost model',
  questions: [],
  notes: [],
  dependencies: [],
  phases: []
};
test('answers and accepted outputs cross ticket boundaries without requiring dependencies; project and Space boundaries are strict', () => {
  const others = [
    {
      ...source,
      id: 'other-project',
      projectId: 'elsewhere',
      questions: [{ id: 'x', question: 'Secret?', answer: 'OTHER PROJECT' }]
    },
    { ...source, id: 'work', workspace: 'work', questions: [{ id: 'w', question: 'Secret?', answer: 'WORK SECRET' }] },
    { ...source, id: 'trashed', deletedAt: 'now', questions: [{ id: 'd', question: 'Secret?', answer: 'TRASHED' }] }
  ];
  const knowledge = buildProjectKnowledge({
    project: baseProject,
    ticket: target,
    tickets: [source, target, ...others],
    runs: [run]
  });
  const json = JSON.stringify(knowledge.context);
  assert.match(json, /8 AA batteries/);
  assert.match(json, /No food or drinks/);
  assert.doesNotMatch(json, /OTHER PROJECT|WORK SECRET|TRASHED/);
  assert.equal(knowledge.context.items.find(item => item.kind === 'accepted_output').complete, true);
  assert.ok(Buffer.byteLength(json) <= KNOWLEDGE_BUDGET_BYTES);
  const prompt = buildPrompt({
    type: 'execute',
    project: baseProject,
    ticket: target,
    phase: { name: 'Research' },
    history: [],
    projectKnowledge: knowledge.context
  });
  assert.match(prompt, /sharedProjectKnowledge/);
  assert.match(prompt, /8 AA batteries/);
});
test('knowledge derives current corrected answers and decisions, removes reopened outputs, and never promotes unaccepted results', () => {
  const peer = structuredClone(source);
  peer.notes = [
    { id: 'a', text: 'Old choice' },
    { id: 'b', text: 'New choice', supersedes: 'a' }
  ];
  peer.questions[0].answer = 'Corrected answer';
  let knowledge = buildProjectKnowledge({ project: baseProject, ticket: target, tickets: [peer, target], runs: [run] });
  let json = JSON.stringify(knowledge.context);
  assert.match(json, /Corrected answer|New choice/);
  assert.doesNotMatch(json, /Old choice/);
  const digest = knowledge.context.digest;
  peer.status = 'review';
  knowledge = buildProjectKnowledge({ project: baseProject, ticket: target, tickets: [peer, target], runs: [run] });
  assert.ok(!knowledge.context.items.some(item => item.kind === 'accepted_output'));
  assert.notEqual(knowledge.context.digest, digest);
  peer.deletedAt = 'now';
  assert.equal(
    buildProjectKnowledge({ project: baseProject, ticket: target, tickets: [peer, target], runs: [run] }).context.items
      .length,
    0
  );
});
test('bounded UTF-8 excerpts retain source references and full documents for selective reading', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-memory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const large = {
    ...run,
    result: {
      ...run.result,
      deliverables: ['**Bundle specification.**\n' + 'Radio batteries and torch specification €€€.\n'.repeat(600)]
    }
  };
  const knowledge = buildProjectKnowledge({
    project: baseProject,
    ticket: target,
    tickets: [source, target],
    runs: [large]
  });
  assert.ok(Buffer.byteLength(JSON.stringify(knowledge.context)) <= KNOWLEDGE_BUDGET_BYTES);
  assert.ok(knowledge.context.items.some(item => !item.complete));
  const prompt = await prepareKnowledgeReference(
    { type: 'execute', context: { projectKnowledge: knowledge } },
    'Main prompt',
    dir
  );
  assert.match(prompt, /Do not dump the full file/);
  const path = join(dir, 'project-knowledge.json');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), knowledge.documents);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(
    await prepareKnowledgeReference({ type: 'decision', context: { projectKnowledge: knowledge } }, 'Assessment', dir),
    'Assessment'
  );
});
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-project-handoff-'));
  let expectedTarget;
  const output =
    '**First bundle specification.**\n1 radio, 1 torch, 8 AA batteries, 1 power bank, 1 checklist. No food or drinks.';
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async ({ run, prompt, artifactDir }) => {
        if (run.type === 'decision') {
          const source = run.context.projectKnowledge.context.items.find(item => item.kind === 'accepted_output');
          assert.ok(source);
          return assessment({
            action: 'no_change',
            summary:
              'The accepted bundle specification answers the first question. Delivery and margin still require a new decision.',
            questionAnswers: [
              {
                questionId: run.context.ticket.questions[0].id,
                answer:
                  'Use the accepted bundle: 1 radio, 1 torch, 8 AA batteries, 1 power bank and 1 checklist, with no food or drinks.',
                sourceIds: [source.sourceId]
              }
            ]
          });
        }
        if (run.ticketId === expectedTarget) {
          assert.match(prompt, /8 AA batteries/);
          assert.match(prompt, /No food or drinks/);
          return {
            outcome: 'needs_input',
            summary: 'Two questions are pending.',
            deliverables: [],
            questions: [
              'Provide the first bundle specification.',
              'Does the price include delivery, and what margin should we use?'
            ]
          };
        }
        return {
          outcome: 'completed',
          summary: 'Bundle specification completed.',
          deliverables: [output],
          questions: []
        };
      }
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(url + '/api/state')).json()).csrf;
  const request = async (path, body, method = 'POST') => {
    const response = await fetch(url + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() };
  };
  const project = (
    await request('/api/projects', {
      name: 'Same-project handoff',
      workspace: 'personal',
      brief: 'Define and price a bundle.'
    })
  ).data;
  const ticket = async (title, requirements) =>
    (
      await request('/api/tickets', {
        projectId: project.id,
        title,
        requirements,
        acceptance: 'A reviewed deliverable.',
        phases: ['Produce']
      })
    ).data;
  const until = async predicate => {
    for (let i = 0; i < 400; i++) {
      if (predicate()) return;
      await new Promise(r => setTimeout(r, 5));
    }
    throw Error('Timed out');
  };
  const execute = async target => {
    const started = await request('/api/runs', { type: 'execute', ticketId: target.id });
    assert.equal(started.status, 200);
    await until(() => app.store.get('runs', started.data.id).status !== 'running');
    return app.store.get('runs', started.data.id);
  };
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    app,
    dir,
    request,
    project,
    ticket,
    until,
    execute,
    setTarget: ticket => {
      expectedTarget = ticket.id;
    }
  };
}
test('source-linked answers require approval, preserve provenance and leave genuinely new questions unanswered', async t => {
  const f = await fixture(t);
  const source = await f.ticket('Define the bundle', 'Define a bundle specification.');
  await f.execute(source);
  let current = f.app.store.get('tickets', source.id);
  assert.equal(
    (
      await f.request(`/api/tickets/${source.id}/review`, {
        decision: 'accept',
        revision: current.revision,
        expectedUpdatedAt: current.updatedAt
      })
    ).status,
    200
  );
  const target = await f.ticket('Price the bundle', 'Price the first bundle specification and quantities.');
  f.setTarget(target);
  const first = await f.execute(target);
  assert.equal(first.context.projectKnowledge.context.items[0].kind, 'accepted_output');
  assert.equal(target.dependencies.length, 0);
  assert.equal((await f.request(`/api/tickets/${target.id}/context-review`, {})).status, 200);
  await f.until(() => f.app.store.get('tickets', target.id).decisionReviews?.at(-1)?.status === 'ready');
  current = f.app.store.get('tickets', target.id);
  let review = current.decisionReviews.at(-1);
  assert.equal(current.questions[0].answer, '');
  const sourceId = review.proposal.questionAnswers[0].sourceIds[0];
  review.proposal.questionAnswers[0].sourceIds = ['k-000000000000'];
  f.app.store.put('tickets', current);
  assert.equal(
    (await f.request(`/api/tickets/${target.id}/decision-reviews/${review.id}/resolve`, { resolution: 'approve' }))
      .status,
    409
  );
  current = f.app.store.get('tickets', target.id);
  current.decisionReviews.at(-1).proposal.questionAnswers[0].sourceIds = [sourceId];
  f.app.store.put('tickets', current);
  assert.equal(
    (await f.request(`/api/tickets/${target.id}/decision-reviews/${review.id}/resolve`, { resolution: 'approve' }))
      .status,
    200
  );
  current = f.app.store.get('tickets', target.id);
  assert.match(current.questions[0].answer, /8 AA batteries/);
  assert.equal(current.questions[0].answerSources[0].ticketId, source.id);
  assert.equal(current.questions[1].answer, '');
  assert.equal(current.condition, 'needs_input');
  assert.equal((await f.request('/api/runs', { type: 'execute', ticketId: target.id })).status, 400);
  const saved = (await f.request('/api/backups', {})).data,
    backup = (await f.request(`/api/backups/${saved.id}/download`, undefined, 'GET')).data;
  const preview = (await f.request('/api/backups/preview', { backup })).data;
  assert.ok(preview.token);
  assert.equal((await f.request('/api/backups/restore', { token: preview.token, confirm: true })).status, 200);
  assert.equal(f.app.store.get('tickets', target.id).questions[0].answerSources[0].ticketId, source.id);
});

test('approved reused answers stop propagating when their original source is corrected or reopened', () => {
  const first = buildProjectKnowledge({ project: baseProject, ticket: target, tickets: [source, target], runs: [run] });
  const document = first.documents.find(doc => doc.kind === 'accepted_output');
  const relay = {
    ...structuredClone(source),
    id: 'relay',
    title: 'A later ticket',
    status: 'ready',
    phases: [],
    questions: [
      {
        id: 'reused',
        question: 'Which bundle?',
        answer: 'The accepted bundle includes 8 AA batteries.',
        answerOrigin: 'project_context',
        answerSources: [{ sourceId: document.sourceId, ticketId: source.id, ref: document.ref }]
      }
    ]
  };
  let knowledge = buildProjectKnowledge({
    project: baseProject,
    ticket: target,
    tickets: [source, relay, target],
    runs: [run]
  });
  assert.ok(knowledge.documents.some(doc => doc.sourceTicketId === 'relay'));
  knowledge = buildProjectKnowledge({
    project: baseProject,
    ticket: target,
    tickets: [{ ...source, status: 'ready' }, relay, target],
    runs: [run]
  });
  assert.ok(!knowledge.documents.some(doc => doc.sourceTicketId === 'relay'));
});
test('new sibling knowledge invalidates a prepared assessment before approval', async t => {
  const f = await fixture(t);
  const original = await f.ticket('Define the bundle', 'Define a bundle specification.');
  await f.execute(original);
  let current = f.app.store.get('tickets', original.id);
  await f.request(`/api/tickets/${original.id}/review`, {
    decision: 'accept',
    revision: current.revision,
    expectedUpdatedAt: current.updatedAt
  });
  const target = await f.ticket('Price the bundle', 'Price the first bundle specification and quantities.');
  f.setTarget(target);
  await f.execute(target);
  await f.request(`/api/tickets/${target.id}/context-review`, {});
  await f.until(() => f.app.store.get('tickets', target.id).decisionReviews?.at(-1)?.status === 'ready');
  const review = f.app.store.get('tickets', target.id).decisionReviews.at(-1);
  // Represent a newly saved source-ticket decision without starting a second fixture worker.
  current = f.app.store.get('tickets', original.id);
  current.notes.push({
    id: 'updated-source-note',
    text: 'The bundle requires a revised specification.',
    createdAt: '2026-12-04'
  });
  f.app.store.put('tickets', current);
  assert.equal(
    (await f.request(`/api/tickets/${target.id}/decision-reviews/${review.id}/resolve`, { resolution: 'approve' }))
      .status,
    409
  );
  assert.equal(f.app.store.get('tickets', target.id).questions[0].answer, '');
});
