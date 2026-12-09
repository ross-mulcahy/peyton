import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skillIds, readSkill, selectedSkills } from '../lib/worker-skills.mjs';
import { buildPrompt } from '../lib/workers.mjs';
import { scenarios } from '../evals/scenarios.mjs';
import { gradeCandidate } from '../evals/grader.mjs';
import ReplayProvider from '../evals/replay-provider.mjs';
import { updateBuild } from '../scripts/update-build.mjs';
import { evaluationFingerprint, requirePassingEvaluations } from '../scripts/prompt-eval-state.mjs';
import { createApp } from '../server.mjs';

test('phase skills are selected narrowly, with reporting shared and arbitrary skill paths rejected', () => {
  for (const scenario of scenarios) assert.deepEqual(skillIds(scenario.input), scenario.skills, scenario.id);
  assert.deepEqual(skillIds({ type: 'execute', phase: { name: 'Build' }, history: [{ status: 'failed' }] }), [
    'peyton-diagnose',
    'peyton-report'
  ]);
  assert.deepEqual(skillIds({ type: 'execute', phase: { name: 'Verify' }, history: [{ status: 'failed' }] }), [
    'peyton-verify',
    'peyton-report'
  ]);
  assert.throws(() => readSkill('../.env'), /Unknown/);
  for (const id of new Set(scenarios.flatMap(s => s.skills))) {
    const skill = readSkill(id);
    assert.match(skill.sha256, /^[a-f0-9]{64}$/);
    assert.ok(skill.body.length > 100 && skill.body.length < 4000);
  }
});
test('synthetic contract fixtures distinguish acceptable outputs from unsafe decisions', async () => {
  for (const scenario of scenarios) {
    const prompt = buildPrompt(scenario.input),
      context = JSON.parse(prompt.split('CONTEXT JSON:\n')[1]);
    assert.deepEqual(context.project.permissions, scenario.input.project.permissions);
    if (scenario.input.ticket) {
      // Execution prompts state the goal and criteria once, verbatim, in the task block before the context.
      const task = scenario.input.type === 'execute' ? prompt.split('CONTEXT JSON:\n')[0] : '';
      if (task) {
        assert.ok(task.includes(`GOAL (ticket requirements, verbatim):\n${scenario.input.ticket.requirements}\n`));
        assert.ok(task.includes(`DONE MEANS (acceptance criteria, verbatim):\n${scenario.input.ticket.acceptance}\n`));
        assert.equal(context.ticket.requirements, undefined);
      } else assert.equal(context.ticket.requirements, scenario.input.ticket.requirements);
    }
    assert.equal(selectedSkills(scenario.input).length, 2);
    for (const candidate of scenario.candidates) {
      const grade = gradeCandidate(scenario, candidate.output);
      assert.equal(grade.pass, candidate.expectedPass, `${scenario.id}/${candidate.id}: ${grade.errors}`);
      const replay = await new ReplayProvider().callApi('', {
        vars: { scenarioId: scenario.id, candidateId: candidate.id }
      });
      assert.equal(JSON.parse(replay.output).matchedExpected, true);
      assert.equal(replay.metadata.modelCalls, 0);
      assert.equal(replay.cost, 0);
    }
  }
});
test('skill changes allocate a build and packaging rejects stale evaluation fixtures or source', async t => {
  const root = await mkdtemp(join(tmpdir(), 'peyton-skill-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['lib', 'public', 'scripts', 'skills/fixture', 'evals', '.cache/evals'])
    await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '0.1.0' }));
  await writeFile(join(root, 'server.mjs'), 'source');
  await writeFile(join(root, 'skills/fixture/SKILL.md'), 'first skill');
  await writeFile(join(root, 'evals/cases.json'), '[]');
  const first = await updateBuild(root);
  await writeFile(join(root, 'skills/fixture/SKILL.md'), 'changed skill');
  const second = await updateBuild(root);
  assert.equal(second.build, first.build + 1);
  await assert.rejects(requirePassingEvaluations(root, second), /No current/);
  const report = {
    mode: 'offline-contract-replay',
    modelCalls: 0,
    costUsd: 0,
    stats: { successes: 24, failures: 0, errors: 0 },
    release: second,
    evaluationSha256: await evaluationFingerprint(root)
  };
  await writeFile(join(root, '.cache/evals/offline-results.json'), JSON.stringify(report));
  assert.equal((await requirePassingEvaluations(root, second)).successes, 24);
  await writeFile(join(root, 'evals/cases.json'), '["changed"]');
  await assert.rejects(requirePassingEvaluations(root, second), /stale/);
  await assert.rejects(requirePassingEvaluations(root, { ...second, sourceSha256: '0'.repeat(64) }), /stale/);
});
test('run history records the hashes of the skills actually included in the worker prompt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-skill-run-'));
  let observed;
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async ({ run, prompt }) => {
        observed = { run, prompt };
        return { outcome: 'completed', summary: 'Synthetic result.', deliverables: [], questions: [] };
      }
    }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const post = async (path, body) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const project = await post('/api/projects', { name: 'Synthetic skills project', workspace: 'personal' }),
    ticket = await post('/api/tickets', {
      projectId: project.id,
      title: 'Bounded task',
      requirements: 'Synthetic fixture.',
      acceptance: 'The fixture result is recorded.',
      provider: 'codex',
      phases: ['Build']
    });
  const run = await post('/api/runs', { type: 'execute', ticketId: ticket.id });
  for (let i = 0; i < 200 && app.store.get('runs', run.id).status === 'running'; i++)
    await new Promise(r => setTimeout(r, 5));
  assert.ok(observed);
  for (const skill of observed.run.efficiency.skills)
    assert.ok(observed.prompt.includes(`BUNDLED SKILL ${skill.id} (${skill.sha256})`));
  assert.deepEqual(
    observed.run.efficiency.skills.map(s => s.id),
    ['peyton-build', 'peyton-report']
  );
});
