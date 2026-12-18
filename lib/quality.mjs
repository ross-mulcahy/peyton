import { savedRegressions } from './review-regressions.mjs';
import { inspectWeb } from './qa-web.mjs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fail, now } from './store.mjs';
import { screenshotPNG } from './ticket-images.mjs';
import { qualityPlan, qaHash } from './qa-plan.mjs';
import { inspectMail, nativeMailPreview } from './qa-mail.mjs';
import { confined, heldCommand } from './verification.mjs';

// Each driver observes its product. The expected values and withheld inputs live outside the product.
export function challenges(seed) {
  const quantity = 2 + (parseInt(qaHash(seed).slice(0, 2), 16) % 6);
  return {
    cart: [{ quantity, priceCents: 1275, discountCents: 51, taxCents: 23 }, { totalCents: quantity * 1275 - 28 }],
    payment: [{ clicks: 2, offline: true }, { attempts: 1 }],
    duplicate: [{ imports: ['contact-' + quantity, 'contact-' + quantity] }, { contacts: 1 }],
    pipeline: [{ stage: 'won', reload: true }, { stage: 'won' }],
    visibility: [{ owner: 1, viewer: 2 }, { visible: false }],
    rounding: [{ linesCents: [19, 31, quantity], taxCents: 9 }, { totalCents: 59 + quantity }],
    reconcile: [{ entries: [quantity, -quantity] }, { balance: 0 }],
    period: [{ closed: true, post: quantity }, { changed: false }],
    tenant: [{ owner: 1, tenant: 2 }, { visible: false }],
    onboard: [{ step: quantity, reload: true }, { step: quantity }],
    theme: [{ themes: 2 }, { readable: 2 }],
    plugin: [{ plugins: 2 }, { controls: 1 }],
    upgrade: [{ setting: quantity, rollback: true }, { setting: quantity }],
    recovery: [{ draft: quantity, invalid: true }, { draft: quantity }],
    conversation: [{ ids: ['m2', 'm1'], replyTo: { m2: 'm1' } }, { order: ['m1', 'm2'] }],
    search: [{ syncs: 2, offline: true, ids: ['a', 'b', 'a'] }, { matches: 2 }],
    privacy: [{ autoLoad: false, open: true }, { requests: 0 }]
  };
}
async function inspectDriver(plan, options) {
  const { root, project, signal, output, seed } = options;
  if (!project.testProfile.sources?.includes('qa_probe.py')) return;
  const tests = challenges(seed);
  const targets = plan.cases.filter(c => tests[c.id] && c.level !== 3);
  const stdin = JSON.stringify(targets.map(c => ({ id: c.id, input: tests[c.id][0] })));
  await confined(root, 'qa_probe.py');
  const result = await heldCommand(['/usr/bin/python3', '-I', '-B', 'qa_probe.py'], {
    root,
    output: join(output, 'driver'),
    readOnly: true,
    stdin,
    signal,
    timeoutSeconds: 20
  });
  if (!result.passed) return;
  const observations = JSON.parse(result.log.trim().split('\n').at(-1));
  for (const c of targets) {
    const actual = observations?.[c.id];
    if (!actual || typeof actual !== 'object') continue;
    const expected = tests[c.id][1];
    if (!Object.keys(expected).every(k => Object.hasOwn(actual, k))) continue;
    const passed = Object.entries(expected).every(([k, v]) => JSON.stringify(actual[k]) === JSON.stringify(v));
    Object.assign(c, {
      source: 'Generated fixture',
      level: 1,
      status: passed ? 'passed' : 'failed',
      detail: passed ? 'Observed the expected result.' : c.expect
    });
  }
}

export const qaKey = id => 'quality:' + id;
export function qaPolicy(store, project) {
  return store.all('local_settings').find(r => r.id === qaKey(project.id) && r.folder === project.path);
}
export function qualityRequired(store, project, tickets) {
  return (
    tickets.some(t => t.qaDefect) ||
    Boolean(qaPolicy(store, project)?.enabled) ||
    savedRegressions(store, project).length > 0
  );
}
export function correctionRequired(store, ticket) {
  return Boolean(
    ticket.qaDefect ||
    store
      .all('local_settings')
      .some(s => s.id === qaKey(ticket.projectId) && s.links?.some(l => l.ticketId === ticket.id))
  );
}
export function assertQualityGate(project, ticket, store = undefined) {
  if (
    (store ? correctionRequired(store, ticket) : ticket.qaDefect) &&
    (!project.integration ||
      project.isolation !== 'ticket' ||
      ticket.workCopy?.status !== 'active' ||
      !ticket.workCopy.path ||
      (store && !ticket.qaDefect && !qaPolicy(store, project)))
  )
    throw fail('A QA correction needs a separate copy and a current integration retest before acceptance.', 409);
}

const categories = {
  'mail-cid': ['image-label', 'Preserve accessible labels when email images are blocked'],
  'mail-accessibility': ['image-label', 'Preserve accessible labels when email images are blocked'],
  'mail-layout': ['layout-table', 'Keep email layout tables free of grid lines'],
  'mail-template': ['preheader', 'Keep hidden newsletter preheaders out of the message body'],
  'mail-action': ['action', 'Preserve visual emphasis on email actions']
};

export function fileFindings(store, project, rows, prior) {
  const existing = store.where('tickets', 'projectId', project.id).filter(t => !t.deletedAt);
  const links = [];
  const groups = new Map();
  for (const row of rows.filter(r => r.status === 'failed' && r.reproduced && r.source !== 'Approved file')) {
    const [key, title] = categories[row.id] ?? [row.id, row.title];
    if (!groups.has(key)) groups.set(key, { title, failed: [] });
    groups.get(key).failed.push(row);
  }
  for (const [key, { title, failed }] of groups) {
    let ticket =
      existing.find(
        t => t.status !== 'done' && t.recoveryGroup && failed.every(f => t.qaDefect?.caseIds?.includes(f.id))
      ) ??
      existing.find(
        t =>
          t.status !== 'done' &&
          (t.qaDefect?.key === key ||
            (key === 'layout-table' && /\bborders?\b/i.test(t.title) && /\btables?\b/i.test(t.title)))
      );
    if (!ticket && links.length < 6) {
      const previous = existing.findLast(t => t.qaDefect?.key === key);
      ticket = store.newTicket(project, {
        title: ('QA · ' + title).slice(0, 200),
        requirements:
          failed.map(f => f.title + ' — ' + f.detail).join('\n') +
          '\nReproduce this in the product and correct the cause. Preserve existing privacy and safety controls.',
        acceptance:
          'The independent regression checks must pass on the corrected candidate. Preserve all earlier passing checks. No external actions.',
        phases: ['Build', 'Automated verification']
      });
      ticket = store.put('tickets', {
        ...ticket,
        qaDefect: {
          key,
          caseIds: failed.map(r => r.id),
          level: Math.max(...failed.map(r => r.level)),
          previous: previous?.id ?? null,
          baseline: prior.fingerprint
        }
      });
    }
    if (ticket) for (const r of failed) links.push({ caseId: r.id, ticketId: ticket.id });
  }
  return links;
}

export function regressionGaps(baseline, rows, tickets) {
  const required = new Set(tickets.flatMap(t => t.qaDefect?.caseIds ?? []));
  for (const t of tickets) for (const id of t.recoveryGroup?.protectedCases ?? []) required.add(id);
  for (const id of baseline?.protectedCases ?? []) required.add(id);
  for (const r of baseline?.rows ?? []) {
    if (r.status === 'passed' && r.source !== 'Approved file' && r.source !== 'Native preview') required.add(r.id);
  }
  for (const link of baseline?.links ?? []) if (tickets.some(t => t.id === link.ticketId)) required.add(link.caseId);
  return [...required].filter(id => !rows.some(r => r.id === id && r.status === 'passed'));
}
export async function inspectQuality(
  app,
  project,
  root,
  output,
  fingerprint,
  report,
  signal,
  tickets = [],
  saveImages = false,
  useSamples = false,
  replay = false,
  replayRotation = undefined
) {
  const plan = qualityPlan(project, app.store.where('tickets', 'projectId', project.id));
  const images = {};
  /** @type {Array<{id:string,title:string,level:number,status:string,source:string,detail:string,reproduced?:boolean,expect?:string}>} */
  const rows = plan.cases.map(c => ({ ...c, source: 'Coverage gap', status: 'missing', detail: c.expect }));
  const smoke = report.checks.find(c => ['browser-ui', 'native-smoke'].includes(c.kind) && c.passed);
  if (smoke)
    Object.assign(rows[0], {
      source: 'Application checks',
      status: 'passed',
      detail: 'Configured application checks passed.'
    });
  const options = {
    project: tickets.length || !useSamples ? { ...project, permissions: [] } : project,
    root: await realpath(root),
    dataDir: app.dataDir,
    output: await realpath(output),
    signal,
    seed: randomBytes(16).toString('hex'),
    images: saveImages ? images : null
  };
  const run = async () => {
    const result = { cases: structuredClone(rows) };
    await inspectDriver(result, options).catch(() => {});
    await inspectWeb(result, options).catch(() => {});
    if (plan.mail) {
      try {
        result.cases.push(...(await inspectMail(options)).map(row => ({ ...row, suite: 'message-preview' })));
      } catch {
        result.cases.push({
          id: 'adapter',
          title: 'Mail preview unavailable',
          status: 'missing',
          source: 'Adapter',
          level: 1,
          detail: 'Check the configured preview module, browser and sandbox.'
        });
      }
    }
    return result.cases;
  };
  const baseline = qaPolicy(app.store, project);
  const promoted = savedRegressions(app.store, project).map(c => c.caseId);
  const paired = replay || tickets.some(t => t.recoveryGroup) || promoted.length > 0;
  const seed = qaHash('replay-v1:' + project.id);
  if (paired) options.seed = seed;
  const measured = await run();
  const observations = [];
  if (paired) {
    signal.throwIfAborted();
    const repeat = await run();
    options.seed = replayRotation ?? randomBytes(16).toString('hex');
    const variant = await run();
    signal.throwIfAborted();
    for (const row of measured) {
      const samples = [row, repeat.find(r => r.id === row.id), variant.find(r => r.id === row.id)];
      const states = samples.map(r => r?.status ?? 'missing');
      observations.push({ id: row.id, states });
      row.reproduced = row.status === 'failed' && samples[1]?.status === 'failed' && row.detail === samples[1].detail;
      if (row.status === 'passed' && states.some(s => s !== 'passed')) {
        row.status = 'missing';
        row.detail = 'The fixed repeat or rotating sample disagreed. Reproduce this before relying on it.';
      }
    }
  }
  if (!paired && saveImages && measured.some(r => r.status === 'failed')) {
    const repeat = await run();
    for (const r of measured.filter(r => r.status === 'failed'))
      r.reproduced = repeat.some(x => x.id === r.id && x.status === 'failed' && x.detail === r.detail);
  }
  if (saveImages && plan.mail && project.testProfile.native) {
    const passed = await nativeMailPreview({ ...options, images }).catch(() => undefined);
    measured.push({
      id: 'native-mail',
      title: 'Public template in the native demo',
      source: 'Native preview',
      level: 2,
      status: passed && images.native ? 'passed' : 'missing',
      detail:
        passed && images.native
          ? 'Native smoke passed with the public example added to the demo. Inspect the snapshot for fidelity.'
          : images.native
            ? 'Native snapshot captured. The modified demo did not pass all built-in assertions.'
            : 'Could not confirm the instrumented preview.'
    });
  }
  signal.throwIfAborted();
  const captures = {};
  for (const [name, bytes] of Object.entries(images)) {
    const clean = screenshotPNG(bytes).bytes;
    const dir = join(app.dataDir, 'quality');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if ((await realpath(dir)) !== join(await realpath(app.dataDir), 'quality')) throw fail('Invalid QA folder.', 409);
    const hash = qaHash(clean);
    await writeFile(join(dir, hash + '.png'), clean, { flag: 'wx', mode: 0o600 }).catch(e => {
      if (e.code !== 'EEXIST') throw e;
    });
    captures[name] = hash;
  }
  const previous = new Map((baseline?.rows ?? []).map(r => [r.id, r.status]));
  return {
    at: now(),
    projectId: project.id,
    folder: project.path,
    projectUpdatedAt: project.updatedAt,
    fingerprint,
    domains: plan.domains,
    references: plan.references,
    ...(paired ? { replay: { seed, rotation: options.seed, observations } } : {}),
    rows: measured.map(r => ({ ...r, previous: previous.get(r.id) })),
    captures,
    gaps: regressionGaps(
      { ...baseline, protectedCases: [...(baseline?.protectedCases ?? []), ...promoted] },
      measured,
      tickets.length ? tickets : (baseline?.links ?? []).map(l => ({ id: l.ticketId }))
    )
  };
}
export async function qualityImage(app, project, name) {
  const receipt = qaPolicy(app.store, project);
  const hash = name === 'previous' ? receipt?.history?.at(-1)?.captures?.native : receipt?.captures?.[name];
  if (!/^[a-f0-9]{64}$/.test(hash ?? '')) throw fail('QA image unavailable.', 404);
  const bytes = await readFile(await confined(await realpath(app.dataDir), 'quality/' + hash + '.png'));
  if (qaHash(bytes) !== hash) throw fail('QA image changed.', 409);
  return screenshotPNG(bytes).bytes;
}
export function saveQuality(app, project, receipt, tickets = []) {
  const { store } = app;
  if (
    app.closing ||
    app.queue.preferences().paused ||
    store.get('projects', project.id).updatedAt !== project.updatedAt
  )
    throw fail('Quality scope changed. Run again.', 409);
  const baseline = qaPolicy(store, project);
  if (tickets.length) {
    store.put('local_settings', {
      id: 'quality-check:' + project.id,
      projectId: project.id,
      at: receipt.at,
      fingerprint: receipt.fingerprint,
      tickets: tickets.map(t => [t.id, t.revision]),
      gaps: receipt.gaps
    });
    if (receipt.gaps.length)
      throw fail('Independent QA needs a passing retest for ' + receipt.gaps.join(', ') + '.', 409);
    return;
  }
  return store.atomic(() => {
    const links = fileFindings(store, project, receipt.rows, receipt);
    for (const old of baseline?.links ?? []) {
      if (
        !links.some(l => l.caseId === old.caseId) &&
        store
          .where('tickets', 'projectId', project.id)
          .some(t => t.id === old.ticketId && !t.deletedAt && t.status !== 'done')
      )
        links.push(old);
    }
    const protectedCases = regressionGaps({ protectedCases: baseline?.protectedCases, rows: receipt.rows }, [], []);
    const history = [
      ...(baseline?.history ?? []),
      ...(baseline
        ? [
            {
              at: baseline.at,
              fingerprint: baseline.fingerprint,
              captures: baseline.captures,
              failed: baseline.rows.filter(r => r.status === 'failed').map(r => r.id)
            }
          ]
        : [])
    ].slice(-10);
    return store.put('local_settings', {
      ...receipt,
      id: qaKey(project.id),
      enabled: true,
      history,
      links,
      protectedCases
    });
  });
}
