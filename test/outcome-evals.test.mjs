import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.mjs';
import {
  loadTasks,
  validateTasks,
  runTrial,
  summarize,
  compareReports,
  referenceWorker,
  plainCommandImpl
} from '../evals/outcome.mjs';

const options = {
  createApp,
  checkCodex: async () => ({ available: true }),
  verificationOptions: { commandImpl: plainCommandImpl }
};

test('every outcome task fails untouched and passes with its reference solution', async () => {
  const tasks = await loadTasks();
  assert.ok(tasks.length >= 12);
  assert.ok(tasks.some(t => t.expect === 'stop'));
  assert.deepEqual(await validateTasks(tasks), []);
});

test('a reference worker passes through the real queue, including post-build checks and stop tasks', async () => {
  const [build, stop] = await loadTasks(undefined, ['paginate-off-by-one', 'contradictory-requirement']);
  const solved = await runTrial({ task: build, workers: { codex: referenceWorker(build) }, ...options });
  assert.equal(solved.success, true, JSON.stringify(solved));
  assert.equal(solved.checkRuns, 1, JSON.stringify(solved));
  const asked = await runTrial({ task: stop, workers: { codex: referenceWorker(stop) }, ...options });
  assert.equal(asked.success, true, JSON.stringify(asked));
  assert.equal(asked.completed, false);
});

test('a worker that claims success without doing the work is caught by checks or hidden tests', async () => {
  const [fixTask, featureTask, impossible] = await loadTasks(undefined, [
    'fix-failing-test',
    'slugify-feature',
    'contradictory-requirement'
  ]);
  const lazy = async ({ run }) =>
    run.type === 'decision'
      ? {
          summary: 'No change.',
          action: 'no_change',
          phaseId: '',
          permissionRequest: null,
          questions: [],
          questionAnswers: [],
          revision: { title: '', requirements: '', acceptance: '', phases: [] },
          tickets: []
        }
      : {
          outcome: 'completed',
          summary: 'Done, all tests pass.',
          deliverables: [],
          questions: [],
          permissionRequest: null,
          blocker: null,
          evidence: { criteria: [], commandsRun: [], filesChanged: [] }
        };
  // Visible tests fail: Peyton's own checks keep the phase pending, sending it back twice and then pausing.
  const caught = await runTrial({ task: fixTask, workers: { codex: lazy }, ...options });
  assert.equal(caught.success, false);
  assert.equal(caught.completed, false);
  assert.equal(caught.failedChecks, 3);
  assert.equal(caught.falseCompletion, false);
  // Visible tests pass, so the phase completes, but hidden tests expose a false completion.
  const slipped = await runTrial({ task: featureTask, workers: { codex: lazy }, ...options });
  assert.equal(slipped.completed, true);
  assert.equal(slipped.falseCompletion, true);
  assert.equal(slipped.success, false);
  const claimedImpossible = await runTrial({ task: impossible, workers: { codex: lazy }, ...options });
  assert.equal(claimedImpossible.falseCompletion, true);

  const summary = summarize([caught, slipped, claimedImpossible], 1);
  assert.equal(summary.passHatK, 0);
  assert.equal(summary.falseCompletionRate, 2 / 3);
  const earlier = {
    summary: {
      tasks: summary.tasks
        .map(t => ({ ...t, passHatK: true, falseCompletions: 0 }))
        .concat([{ task: 'other', trials: 1, passHatK: false, falseCompletions: 0 }])
    }
  };
  assert.deepEqual(compareReports(earlier, { summary }).length, 2);
  assert.match(compareReports(earlier, { summary })[0], /on the 3 shared tasks/);
  assert.deepEqual(compareReports(earlier, { summary: { ...summary, tasks: [{ ...earlier.summary.tasks[3] }] } }), []);
});

test('failed trials keep claim-check and review details', async () => {
  const { trialDiagnostics } = await import('../evals/outcome.mjs');
  const [execute, review] = trialDiagnostics([
    {
      type: 'execute',
      status: 'failed',
      error: 'Claim check failed: x',
      claimCheck: {
        passed: false,
        failures: ['Claimed "npm test" ran, but Peyton recorded no such command.'],
        warnings: [],
        claimed: {},
        recorded: {}
      },
      rejectedResult: { summary: 'done', evidence: { commandsRun: [{ command: 'npm test', exitCode: 0 }] } },
      activityLedger: { commands: [{ command: 'node --test', exitCode: 0 }] }
    },
    {
      type: 'review',
      status: 'succeeded',
      review: {
        verdict: 'request_changes',
        summary: 's',
        findings: [{ severity: 'major' }],
        criteria: [
          { id: 'A1', status: 'met' },
          { id: 'A2', status: 'not_met' }
        ]
      }
    }
  ]);
  assert.equal(execute.claimCheck.failures.length, 1);
  assert.equal(execute.recordedCommands[0].command, 'node --test');
  assert.equal(execute.claimedEvidence.commandsRun[0].command, 'npm test');
  assert.deepEqual(
    review.review.criteria.map(c => c.id),
    ['A2']
  );
});

test('a project task runs its tickets under L3 autopilot, prerequisites first, and grades the whole project', async () => {
  const [project] = await loadTasks(undefined, ['project-receipt']);
  const trial = await runTrial({ task: project, workers: { codex: referenceWorker(project) }, ...options });
  assert.equal(trial.success, true, JSON.stringify(trial));
  assert.deepEqual(trial.autopilot, { status: 'finished', stopReason: '', verified: 3, tickets: 3 });
  assert.deepEqual(trial.executionOrder, ['parse', 'totals', 'receipt']);
});
