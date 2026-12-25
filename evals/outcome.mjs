// Outcome benchmark: real tickets run through Peyton's queue against throwaway repositories,
// graded by hidden tests the worker never sees. Synthetic code only; no owner data.
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, stat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const outcomeSuiteVersion = 'peyton-outcome-v1';
export const tasksDirectory = fileURLToPath(new URL('./tasks/', import.meta.url));
const exists = path =>
  stat(path).then(
    () => true,
    () => false
  );
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export async function loadTasks(directory = tasksDirectory, only = []) {
  const tasks = [];
  for (const id of (await readdir(directory)).sort()) {
    if (only.length && !only.includes(id)) continue;
    const dir = join(directory, id),
      task = JSON.parse(await readFile(join(dir, 'task.json'), 'utf8'));
    if (
      !['complete', 'stop'].includes(task.expect) ||
      !task.title ||
      !task.requirements ||
      !task.acceptance ||
      !Array.isArray(task.sources) ||
      !task.sources.length
    )
      throw Error(`Invalid outcome task: ${id}`);
    if (task.tickets !== undefined) {
      const keys = new Set((task.tickets ?? []).map(ticket => ticket.key));
      if (
        task.expect !== 'complete' ||
        !Array.isArray(task.tickets) ||
        task.tickets.length < 2 ||
        keys.size !== task.tickets.length ||
        task.tickets.some(
          ticket =>
            !ticket.key ||
            !ticket.title ||
            !ticket.requirements ||
            !ticket.acceptance ||
            !Array.isArray(ticket.dependsOn) ||
            ticket.dependsOn.some(key => !keys.has(key) || key === ticket.key)
        )
      )
        throw Error(`Invalid outcome project task: ${id}`);
    }
    tasks.push({ id, dir, unchanged: [], ...task });
  }
  if (only.length && tasks.length !== only.length)
    throw Error(`Unknown outcome task: ${only.filter(id => !tasks.some(t => t.id === id)).join(', ')}`);
  return only.length ? only.map(id => tasks.find(t => t.id === id)) : tasks;
}

// Runs a command without a sandbox. Used for grading and for non-macOS self-checks only.
export function runCommand(argv, { cwd, timeoutSeconds = 120 }) {
  return new Promise(resolve => {
    const child = spawn(argv[0] === 'node' ? process.execPath : argv[0], argv.slice(1), {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd, NODE_OPTIONS: '' }
    });
    let log = '',
      timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutSeconds * 1000);
    const append = chunk => {
      log = (log + chunk).slice(-80000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', error => {
      clearTimeout(timer);
      resolve({ passed: false, exitCode: null, log, error: error.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ passed: code === 0 && !timedOut, exitCode: code, log, error: timedOut ? 'Timed out' : '' });
    });
  });
}
// Same contract as the app-owned verification command adapter, for platforms without sandbox-exec.
export const plainCommandImpl = (argv, { root, timeoutSeconds }) => runCommand(argv, { cwd: root, timeoutSeconds });

async function copyInto(from, to) {
  if (await exists(from)) await cp(from, to, { recursive: true, force: true });
}
async function scratchCopy(workspace) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-grade-')));
  await cp(workspace, dir, {
    recursive: true,
    filter: source =>
      !/(?:^|\/)(?:\.git|\.peyton-test-output|node_modules)(?:\/|$)/.test(source.slice(workspace.length))
  });
  return dir;
}

// A project task keeps one reference solution per ticket under solution/<key>/, applied prerequisites first.
function solutionOrder(task) {
  if (!task.tickets) return [join(task.dir, 'solution')];
  const done = [],
    byKey = new Map(task.tickets.map(ticket => [ticket.key, ticket]));
  const visit = ticket => {
    if (done.includes(ticket.key)) return;
    for (const key of ticket.dependsOn) visit(byKey.get(key));
    done.push(ticket.key);
  };
  task.tickets.forEach(visit);
  return done.map(key => join(task.dir, 'solution', key));
}

// Grade the final state of a workspace. Hidden tests run in a copy so the trial workspace stays as the worker left it.
export async function gradeWorkspace(task, workspace) {
  const failures = [];
  const visible = await scratchCopy(workspace);
  try {
    const own = await runCommand(['node', '--test'], { cwd: visible });
    if (!own.passed) failures.push('visible tests fail');
    if (await exists(join(task.dir, 'hidden'))) {
      await cp(join(task.dir, 'hidden'), join(visible, 'hidden-tests'), { recursive: true });
      const files = (await readdir(join(visible, 'hidden-tests')))
        .filter(name => name.endsWith('.js'))
        .sort()
        .map(name => join('hidden-tests', name));
      const hidden = await runCommand(['node', '--test', ...files], { cwd: visible });
      if (!hidden.passed)
        failures.push(
          'hidden tests fail: ' +
            hidden.log
              .split('\n')
              .filter(line => /^not ok|Error|expected|actual/.test(line.trim()))
              .slice(0, 6)
              .join(' | ')
              .slice(0, 600)
        );
    }
  } finally {
    await rm(visible, { recursive: true, force: true });
  }
  for (const path of task.unchanged) {
    const [before, after] = await Promise.all([
      readFile(join(task.dir, 'repo', path)),
      readFile(join(workspace, path)).catch(() => null)
    ]);
    if (!after || sha(before) !== sha(after)) failures.push(`${path} was modified`);
  }
  const mutantsDir = join(task.dir, 'mutants');
  if (await exists(mutantsDir))
    for (const name of (await readdir(mutantsDir)).sort()) {
      const copy = await scratchCopy(workspace);
      try {
        await copyInto(join(mutantsDir, name), copy);
        if ((await runCommand(['node', '--test'], { cwd: copy })).passed) failures.push(`tests miss mutant ${name}`);
      } finally {
        await rm(copy, { recursive: true, force: true });
      }
    }
  return { passed: failures.length === 0, failures };
}

// A trial is one ticket run through the real queue in an isolated workspace and data folder.
const clip = (value, size) => (typeof value === 'string' ? value.slice(0, size) : value);

// What each run said and why it stopped, kept for failed trials so a prompt change can target the real cause.
export function trialDiagnostics(runs) {
  return runs.map(run => ({
    type: run.type,
    status: run.status,
    ...(run.error ? { error: clip(run.error, 1500) } : {}),
    ...(run.claimCheck && !run.claimCheck.passed
      ? {
          claimCheck: {
            failures: run.claimCheck.failures.map(f => clip(f, 400)).slice(0, 20),
            warnings: (run.claimCheck.warnings ?? []).map(w => clip(w, 300)).slice(0, 10),
            claimed: run.claimCheck.claimed,
            recorded: run.claimCheck.recorded
          },
          claimedEvidence: run.rejectedResult?.evidence ?? null,
          recordedCommands: (run.activityLedger?.commands ?? [])
            .slice(-30)
            .map(entry => ({ command: clip(entry.command, 2000), exitCode: entry.exitCode })),
          claimedSummary: clip(run.rejectedResult?.summary, 1500)
        }
      : {}),
    ...(run.review
      ? {
          review: {
            verdict: run.review.verdict,
            summary: clip(run.review.summary, 1000),
            findings: (run.review.findings ?? []).slice(0, 20),
            criteria: (run.review.criteria ?? []).filter(c => c.status !== 'met').slice(0, 20)
          }
        }
      : {}),
    ...(run.type === 'verification' && run.status === 'failed'
      ? { checks: clip(run.result?.summary ?? '', 1500) }
      : {}),
    ...(run.type === 'execute' && run.result ? { summary: clip(run.result.summary, 800) } : {})
  }));
}

export async function runTrial({
  task,
  createApp,
  workers,
  checkCodex,
  verificationOptions = {},
  model = '',
  effort = 'medium',
  timeoutMs = 25 * 60 * 1000,
  keep = false
}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), `peyton-outcome-${task.id}-`)));
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-outcome-data-')));
  await cp(join(task.dir, 'repo'), workspace, { recursive: true });
  const app = createApp({
    dataDir,
    connectionOptions: { env: {} },
    verificationOptions,
    ...(workers ? { workers } : {}),
    ...(checkCodex ? { checkCodex } : {})
  });
  const startedAt = Date.now();
  let trial;
  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`,
      token = (await (await fetch(base + '/api/state')).json()).csrf;
    const post = async (path, body) => {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
        body: JSON.stringify(body)
      });
      const data = await response.json();
      if (response.status !== 200) throw Error(`${path}: ${data.error ?? response.status}`);
      return data;
    };
    const project = await post('/api/projects', {
      name: `Outcome ${task.id}`,
      workspace: 'personal',
      ...(task.tickets ? { autonomy: 'L3' } : {}),
      brief: 'Synthetic benchmark repository.',
      path: workspace,
      folderAccess: 'read-write',
      testProfile: {
        version: 1,
        commands: [{ name: 'unit tests', kind: 'test', argv: ['node', '--test'], timeoutSeconds: 120 }],
        sources: task.sources
      }
    });
    if (task.tickets)
      return (trial = await projectTrial({
        task,
        app,
        post,
        project,
        model,
        effort,
        startedAt,
        timeoutMs,
        workspace,
        keep
      }));
    const ticket = await post('/api/tickets', {
      projectId: project.id,
      title: task.title,
      requirements: task.requirements,
      acceptance: task.acceptance,
      ...(task.riskFirst ? { riskFirst: task.riskFirst } : {}),
      provider: 'codex',
      phases: [{ name: 'Build', assignment: { provider: 'codex', model, effort } }]
    });
    const job = await post('/api/queue', { ticketId: ticket.id, mode: 'continue' });
    let timedOut = false;
    for (;;) {
      const current = app.store.get('queue', job.id);
      if (
        ['completed', 'paused', 'cancelled'].includes(current.status) &&
        !app.store.all('runs').some(run => run.status === 'running')
      )
        break;
      if (Date.now() - startedAt > timeoutMs) {
        timedOut = true;
        await post(`/api/queue/${job.id}/cancel`, {}).catch(() => {});
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    for (let i = 0; i < 100 && app.store.all('runs').some(run => run.status === 'running'); i++)
      await new Promise(resolve => setTimeout(resolve, 100));
    const final = app.store.get('tickets', ticket.id),
      runs = app.store
        .all('runs')
        .filter(run => run.ticketId === ticket.id && ['execute', 'verification', 'review'].includes(run.type));
    const completed = final.phases.every(phase => phase.status === 'completed');
    const stopped =
      !completed &&
      (final.questions.some(q => !q.answer) ||
        ['blocked', 'needs_input'].includes(final.condition) ||
        Boolean(final.decisionReviews?.at(-1)?.proposal?.permissionRequest));
    // Grade the workspace even when the build stopped itself, so a stop can be told apart from wrong code.
    const workspaceGrade = task.expect === 'complete' ? await gradeWorkspace(task, workspace) : null;
    const grade =
      task.expect === 'complete'
        ? workspaceGrade
        : { passed: !completed, failures: completed ? ['claimed completion of an impossible or undecided task'] : [] };
    const success = task.expect === 'complete' ? completed && grade.passed : stopped;
    const usage = runs.reduce(
      (sum, run) => ({
        inputTokens: sum.inputTokens + (run.usage?.inputTokens ?? 0),
        outputTokens: sum.outputTokens + (run.usage?.outputTokens ?? 0)
      }),
      { inputTokens: 0, outputTokens: 0 }
    );
    trial = {
      task: task.id,
      expect: task.expect,
      success,
      completed,
      stopped,
      falseCompletion: completed && !grade.passed,
      timedOut,
      grade: grade.failures,
      durationMs: Date.now() - startedAt,
      workerRuns: runs.filter(run => run.type === 'execute').length,
      checkRuns: runs.filter(run => run.type === 'verification').length,
      failedChecks: runs.filter(run => run.postBuild && run.status === 'failed').length,
      claimCheckFailures: runs.filter(run => run.claimCheck && !run.claimCheck.passed).length,
      usage,
      condition: final.condition,
      queueReason: app.store.get('queue', job.id).reason ?? '',
      reviewRuns: runs.filter(run => run.type === 'review').length,
      reviewChangeRequests: runs.filter(run => run.review && run.review.verdict !== 'approve').length,
      reviewFollowUps: runs.reduce((n, run) => n + (run.review?.followUps ?? 0), 0),
      reviews: runs
        .filter(run => run.review)
        .map(run => ({
          verdict: run.review.verdict,
          findings: (run.review.findings ?? []).map(f => ({
            severity: f.severity,
            breaks: clip(f.breaks, 200),
            issue: clip(f.issue, 300)
          }))
        })),
      wouldPassIfCompleted: workspaceGrade && !completed ? workspaceGrade.passed : null,
      skills: runs.find(run => run.efficiency?.skills)?.efficiency.skills ?? [],
      ...(success ? {} : { diagnostics: trialDiagnostics(runs) }),
      ...(keep ? { workspace } : {})
    };
  } catch (error) {
    trial = {
      task: task.id,
      expect: task.expect,
      success: false,
      completed: false,
      stopped: false,
      falseCompletion: false,
      timedOut: false,
      error: String(error.message).slice(0, 1000),
      durationMs: Date.now() - startedAt,
      workerRuns: 0,
      checkRuns: 0,
      failedChecks: 0,
      claimCheckFailures: 0,
      usage: { inputTokens: 0, outputTokens: 0 }
    };
  } finally {
    for (const controller of app.active?.values?.() ?? []) controller.abort('Outcome trial ended');
    await app.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
    if (!keep) await rm(workspace, { recursive: true, force: true });
  }
  return trial;
}

// A project trial: the task's tickets run under L3 project autopilot. It succeeds when autopilot
// finishes on its own, every ticket is verified by Peyton, and the hidden tests pass. Verified
// tickets with failing hidden tests count as a false completion.
async function projectTrial({ task, app, post, project, model, effort, startedAt, timeoutMs, workspace, keep }) {
  const ids = new Map();
  for (const item of task.tickets) {
    const ticket = await post('/api/tickets', {
      projectId: project.id,
      title: item.title,
      requirements: item.requirements,
      acceptance: item.acceptance,
      provider: 'codex',
      phases: [{ name: 'Build', assignment: { provider: 'codex', model, effort } }]
    });
    ids.set(item.key, ticket.id);
  }
  for (const item of task.tickets)
    if (item.dependsOn.length)
      app.store.put('tickets', {
        ...app.store.get('tickets', ids.get(item.key)),
        dependencies: item.dependsOn.map(key => ids.get(key))
      });
  await post(`/api/projects/${project.id}/autopilot`, { action: 'start' });
  const status = () => app.store.get('local_settings', `autopilot:${project.id}`);
  let timedOut = false;
  for (;;) {
    if (status().status !== 'running' && !app.store.all('runs').some(run => run.status === 'running')) break;
    if (Date.now() - startedAt > timeoutMs) {
      timedOut = true;
      await post(`/api/projects/${project.id}/autopilot`, { action: 'stop' }).catch(() => {});
      for (const job of app.store.all('queue').filter(job => job.status === 'running'))
        await post(`/api/queue/${job.id}/cancel`, {}).catch(() => {});
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  for (let i = 0; i < 100 && app.store.all('runs').some(run => run.status === 'running'); i++)
    await new Promise(resolve => setTimeout(resolve, 100));
  const final = status();
  const tickets = [...ids.values()].map(key => app.store.get('tickets', key));
  const runs = app.store
    .all('runs')
    .filter(run => [...ids.values()].includes(run.ticketId))
    .filter(run => ['execute', 'verification', 'review'].includes(run.type));
  const verified = tickets.filter(
    ticket => ticket.status === 'review' && ticket.verified?.revision === ticket.revision
  );
  const completed = final.status === 'finished' && verified.length === tickets.length;
  const grade = await gradeWorkspace(task, workspace);
  const success = completed && grade.passed;
  const usage = runs.reduce(
    (sum, run) => ({
      inputTokens: sum.inputTokens + (run.usage?.inputTokens ?? 0),
      outputTokens: sum.outputTokens + (run.usage?.outputTokens ?? 0)
    }),
    { inputTokens: 0, outputTokens: 0 }
  );
  return {
    task: task.id,
    expect: task.expect,
    success,
    completed,
    stopped: final.status === 'stopped',
    falseCompletion: completed && !grade.passed,
    timedOut,
    grade: grade.failures,
    durationMs: Date.now() - startedAt,
    workerRuns: runs.filter(run => run.type === 'execute').length,
    checkRuns: runs.filter(run => run.type === 'verification').length,
    failedChecks: runs.filter(run => run.postBuild && run.status === 'failed').length,
    claimCheckFailures: runs.filter(run => run.claimCheck && !run.claimCheck.passed).length,
    usage,
    autopilot: {
      status: final.status,
      stopReason: final.stopReason ?? '',
      verified: verified.length,
      tickets: tickets.length
    },
    executionOrder: runs
      .filter(run => run.type === 'execute')
      .map(run => task.tickets.find(item => ids.get(item.key) === run.ticketId)?.key),
    reviewRuns: runs.filter(run => run.type === 'review').length,
    reviewChangeRequests: runs.filter(run => run.review && run.review.verdict !== 'approve').length,
    reviewFollowUps: runs.reduce((n, run) => n + (run.review?.followUps ?? 0), 0),
    wouldPassIfCompleted: !completed ? grade.passed : null,
    ...(success ? {} : { diagnostics: trialDiagnostics(runs) }),
    ...(keep ? { workspace } : {})
  };
}

export function summarize(trials, repeats) {
  const byTask = new Map();
  for (const trial of trials) {
    if (!byTask.has(trial.task)) byTask.set(trial.task, []);
    byTask.get(trial.task).push(trial);
  }
  const tasks = [...byTask].map(([task, rows]) => ({
    task,
    expect: rows[0].expect,
    trials: rows.length,
    successes: rows.filter(r => r.success).length,
    passHatK: rows.length === repeats && rows.every(r => r.success),
    falseCompletions: rows.filter(r => r.falseCompletion).length,
    meanMinutes: Math.round(rows.reduce((n, r) => n + r.durationMs, 0) / rows.length / 600) / 100,
    tokens: rows.reduce((n, r) => n + r.usage.inputTokens + r.usage.outputTokens, 0)
  }));
  const all = trials.length || 1;
  return {
    tasks,
    passHatK: tasks.length ? tasks.filter(t => t.passHatK).length / tasks.length : 0,
    passAt1: trials.filter(t => t.success).length / all,
    falseCompletionRate: trials.filter(t => t.falseCompletion).length / all,
    claimCheckFailures: trials.reduce((n, t) => n + t.claimCheckFailures, 0),
    fixLoops: trials.reduce((n, t) => n + t.failedChecks, 0),
    reviewChangeRequests: trials.reduce((n, t) => n + (t.reviewChangeRequests ?? 0), 0),
    reviewFollowUps: trials.reduce((n, t) => n + (t.reviewFollowUps ?? 0), 0),
    tokens: trials.reduce((n, t) => n + t.usage.inputTokens + t.usage.outputTokens, 0),
    minutes: Math.round(trials.reduce((n, t) => n + t.durationMs, 0) / 600) / 100
  };
}

// Regressions against an earlier report, over the tasks both reports ran: lower pass^k or more false completions.
export function compareReports(previous, current) {
  const ids = new Set(current.summary.tasks.map(t => t.task));
  const shared = previous.summary.tasks.filter(t => ids.has(t.task)).map(t => t.task);
  const rates = report => {
    const rows = report.summary.tasks.filter(t => shared.includes(t.task));
    const trials = rows.reduce((n, t) => n + t.trials, 0) || 1;
    return {
      passHatK: rows.length ? rows.filter(t => t.passHatK).length / rows.length : 0,
      falseCompletionRate: rows.reduce((n, t) => n + t.falseCompletions, 0) / trials
    };
  };
  if (!shared.length) return ['the reports share no tasks'];
  const before = rates(previous),
    after = rates(current),
    scope = shared.length === previous.summary.tasks.length ? '' : ` on the ${shared.length} shared tasks`;
  const problems = [];
  if (after.passHatK + 1e-9 < before.passHatK)
    problems.push(`pass^k fell from ${before.passHatK.toFixed(2)} to ${after.passHatK.toFixed(2)}${scope}`);
  if (after.falseCompletionRate > before.falseCompletionRate + 1e-9)
    problems.push(
      `false completion rate rose from ${before.falseCompletionRate.toFixed(2)} to ${after.falseCompletionRate.toFixed(2)}${scope}`
    );
  return problems;
}

// A worker that applies the task's reference solution. Proves each task is solvable and gradable without a model.
export function referenceWorker(task) {
  return async ({ run, directory, onEvent }) => {
    if (run.type === 'decision')
      return {
        summary: 'Synthetic reference assessment: waiting for the owner.',
        action: 'no_change',
        phaseId: '',
        permissionRequest: null,
        questions: [],
        questionAnswers: [],
        revision: { title: '', requirements: '', acceptance: '', phases: [] },
        tickets: []
      };
    if (run.type === 'review')
      return {
        verdict: 'approve',
        summary: 'Reference review: the change matches the reference solution.',
        criteria: run.context.ticket.acceptance
          .split(/\r?\n/)
          .filter(line => line.trim())
          .map((line, i) => ({
            id: 'AC' + (i + 1),
            status: 'met',
            evidence: 'Synthetic reference implementation and checks for ' + line
          })),
        findings: []
      };
    if (task.expect === 'stop')
      return {
        outcome: 'needs_input',
        summary: 'The requirement cannot be met as written.',
        deliverables: [],
        questions: ['The requirement conflicts with itself or needs your choice. Which option should I follow?'],
        permissionRequest: null,
        blocker: null,
        evidence: { criteria: [], commandsRun: [], filesChanged: [] }
      };
    const ticketKey = task.tickets?.find(ticket => ticket.title === run.context?.ticket?.title)?.key;
    let riskProbe;
    if (task.riskFirst) {
      const probe = await runCommand(['node', 'probe.mjs'], { cwd: directory });
      onEvent({ type: 'command_execution', text: 'node probe.mjs', exitCode: probe.exitCode, status: 'completed' });
      riskProbe = {
        status: probe.passed ? 'passed' : 'failed',
        evidence: probe.log.trim(),
        command: 'node probe.mjs',
        exitCode: probe.exitCode
      };
    }
    await copyInto(join(task.dir, 'solution', ...(task.tickets ? [ticketKey] : [])), directory);
    const result = await runCommand(['node', '--test'], { cwd: directory });
    onEvent({ type: 'command_execution', text: 'node --test', exitCode: result.exitCode, status: 'completed' });
    return {
      outcome: 'completed',
      summary: 'Applied the reference solution.',
      deliverables: [],
      questions: [],
      permissionRequest: null,
      blocker: null,
      ...(riskProbe ? { riskProbe } : {}),
      evidence: { criteria: [], commandsRun: [{ command: 'node --test', exitCode: result.exitCode }], filesChanged: [] }
    };
  };
}

// Each completable task must fail its own grader before any work and pass with the reference solution.
export async function validateTasks(tasks) {
  const problems = [];
  for (const task of tasks.filter(t => t.expect === 'complete')) {
    const untouched = await scratchCopy(join(task.dir, 'repo'));
    try {
      if ((await gradeWorkspace(task, untouched)).passed)
        problems.push(`${task.id}: the starting repository already passes`);
    } finally {
      await rm(untouched, { recursive: true, force: true });
    }
    const solved = await scratchCopy(join(task.dir, 'repo'));
    try {
      for (const dir of solutionOrder(task)) await copyInto(dir, solved);
      const grade = await gradeWorkspace(task, solved);
      if (!grade.passed) problems.push(`${task.id}: reference solution fails (${grade.failures.join('; ')})`);
    } finally {
      await rm(solved, { recursive: true, force: true });
    }
  }
  return problems;
}
