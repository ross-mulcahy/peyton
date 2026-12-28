import { commitRestore, prepareRestore, recoverRestore } from './restore-journal.mjs';
import { validConnectorPolicy } from './app-connector.mjs';
import { readScreenshot, screenshotPNG, imageLimit } from './ticket-images.mjs';
import { validExecutionBlocker } from './execution-result.mjs';
import { grantCapabilities, activePermissions } from './project-permissions.mjs';
import { testProfile } from './verification.mjs';
import { autonomyLevels, autonomyLevel } from './autonomy.mjs';
import { validateDecision } from './decision-review.mjs';
import { ticketBaseline } from './ticket-state.mjs';
import { mkdir, readdir, readFile, writeFile, rename, lstat, open, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fail, now, statuses } from './store.mjs';

import { validateTrash } from './trash.mjs';
import { upgradeCloudCapture } from './captures.mjs';
import { amount } from './billing.mjs';
import { assignment, projectContext, validateDependencies } from './planning.mjs';
import { workerProviders } from './providers.mjs';

export const MAX_BACKUP_BYTES = 256 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const limitMessage = 'Backup exceeds the 256 MiB limit.';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const hash = value => createHash('sha256').update(value).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value, limit = 40000) => typeof value === 'string' && value.length <= limit;
const arr = (value, limit = 30000) => Array.isArray(value) && value.length <= limit;
const validId = value => typeof value === 'string' && uuid.test(value);
const assert = (condition, message) => {
  if (!condition) throw fail(message);
};

// Preserve the v1 checksum convention. Serialize each file independently
// to avoid constructing several full-size, potentially UTF-16 JSON strings.
function* payloadChunks({ createdAt, data, files }) {
  yield '{"createdAt":' + JSON.stringify(createdAt) + ',"data":' + JSON.stringify(data) + ',"files":[';
  for (const [index, file] of files.entries()) yield (index ? ',' : '') + JSON.stringify(file);
  yield ']}';
}

const header = sha256 => '{"format":"peyton-backup","version":2,"sha256":"' + sha256 + '",';
function checksum(payload) {
  const digest = createHash('sha256');
  let bytes = header('0'.repeat(64)).length - 1;
  for (const chunk of payloadChunks(payload)) {
    bytes += Buffer.byteLength(chunk);
    assert(bytes <= MAX_BACKUP_BYTES, limitMessage);
    digest.update(chunk);
  }
  return { sha256: digest.digest('hex'), bytes };
}

// Version 2 stores repeated files once. Each reference points to an
// already validated digest, never to a filesystem path or another archive.
function* contents(files, version) {
  const prior = new Map();
  let total = 0;
  for (const file of files) {
    assert(object(file) && str(file.path, 160) && /^[a-f0-9]{64}$/.test(file.sha256), 'Invalid artifact file.');
    const content = version === 2 && file.content === undefined ? prior.get(file.sha256) : file.content;
    assert(str(content, 4 * Math.ceil(MAX_FILE_BYTES / 3)), 'Artifact content is missing or too large.');
    total += Math.floor((content.length * 3) / 4) - (content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0);
    assert(total <= MAX_EXPANDED_BYTES, 'Backup expands to more than 512 MiB.');
    prior.set(file.sha256, content);
    yield { ...file, content };
  }
}

export function validateBackup(input) {
  checkBackup(input);
  return structuredClone(input);
}
function checkBackup(input) {
  assert(
    object(input) && input.format === 'peyton-backup' && [1, 2].includes(input.version),
    'Choose a full Peyton backup. Legacy workspace exports cannot be restored here.'
  );
  assert(
    Object.keys(input).every(k => ['format', 'version', 'createdAt', 'data', 'files', 'sha256'].includes(k)),
    'Unexpected backup fields.'
  );
  const { createdAt, data, files } = input;
  assert(
    str(createdAt, 100) && Number.isFinite(Date.parse(createdAt)) && object(data) && arr(files, 50000),
    'Backup manifest is invalid.'
  );
  assert(
    input.sha256 === checksum({ createdAt, data, files }).sha256,
    'Backup checksum does not match. The file may be incomplete or altered.'
  );
  for (const table of ['projects', 'tickets', 'runs']) {
    assert(arr(data[table]) && data[table].every(row => object(row) && validId(row.id)), `Invalid ${table} records.`);
    assert(new Set(data[table].map(row => row.id)).size === data[table].length, `Duplicate ${table} IDs in backup.`);
  }
  const projects = new Map(data.projects.map(p => [p.id, p]));
  const tickets = new Map(data.tickets.map(t => [t.id, t]));
  const runs = new Map(data.runs.map(r => [r.id, r]));
  const captureRows = data.captures ?? [];
  assert(
    arr(captureRows) &&
      captureRows.every(row => object(row) && validId(row.id)) &&
      new Set(captureRows.map(row => row.id)).size === captureRows.length,
    'Inbox captures are invalid.'
  );
  const captures = new Map(captureRows.map(row => [row.id, row]));
  const importKeys = captureRows.filter(row => row.source?.type === 'icloud').map(row => row.source.key);
  assert(new Set(importKeys).size === importKeys.length, 'Duplicate iCloud import receipts.');
  for (const capture of captures.values()) {
    assert(
      ['work', 'personal'].includes(capture.workspace) &&
        str(capture.text, 8000) &&
        capture.text.trim() &&
        str(capture.createdAt, 100),
      'An Inbox capture is invalid.'
    );
    assert(
      capture.source === undefined ||
        (object(capture.source) &&
          capture.source.type === 'icloud' &&
          str(capture.source.key, 100) &&
          /^(id:[a-f0-9-]{36}|content:[a-f0-9]{64})$/.test(capture.source.key) &&
          /^[a-f0-9]{64}$/.test(capture.source.fingerprint) &&
          str(capture.source.filename, 255) &&
          str(capture.source.importedAt, 100) &&
          str(capture.source.projectHint, 100) &&
          str(capture.source.warning, 1000)),
      'An iCloud import receipt is invalid.'
    );
    assert(capture.intent === undefined || ['project', 'ticket'].includes(capture.intent), 'Invalid idea intent.');
    assert(
      capture.proposedProjectName === undefined || str(capture.proposedProjectName, 100),
      'Invalid suggested project name.'
    );
    assert(
      !capture.createdProjectId ||
        (capture.intent === 'project' &&
          !capture.ticketId &&
          capture.projectId === capture.createdProjectId &&
          projects.get(capture.createdProjectId)?.sourceCaptureId === capture.id),
      'Invalid project idea conversion.'
    );
    assert(
      capture.intent !== 'project' ||
        (!capture.ticketId && (!capture.projectId || capture.createdProjectId === capture.projectId)),
      'A project idea cannot route to an existing project.'
    );
    assert(
      !capture.projectId || projects.get(capture.projectId)?.workspace === capture.workspace,
      'An Inbox capture references a different workspace.'
    );
    assert(
      !capture.ticketId || tickets.get(capture.ticketId)?.workspace === capture.workspace,
      'An Inbox capture references a missing ticket.'
    );
  }
  for (const p of projects.values()) {
    if (p.testProfile) testProfile(p.testProfile);
    assert(
      p.signing === undefined ||
        (object(p.signing) &&
          /^[0-9A-F]{40}$/.test(p.signing.identitySha1) &&
          str(p.signing.identityName, 300) &&
          [undefined, 'apple-development', 'self-signed'].includes(p.signing.identityKind) &&
          str(p.signing.bundle, 500) &&
          str(p.signing.entitlements ?? '', 500) &&
          str(p.signing.entitlementsSha256 ?? '', 64) &&
          ['approved', 'revoked'].includes(p.signing.status)),
      'Project code signing settings are invalid.'
    );
    if (p.autonomy !== undefined)
      assert(
        autonomyLevels.some(level => level.id === p.autonomy),
        'Project autonomy level is invalid.'
      );
    if (p.folderAccess !== undefined)
      assert(
        object(p.folderAccess) &&
          ['read-only', 'read-write'].includes(p.folderAccess.mode) &&
          p.folderAccess.path === p.path &&
          (p.folderAccess.mode !== 'read-write' || p.path.startsWith('/')) &&
          str(p.folderAccess.grantedAt, 100) &&
          Number.isFinite(Date.parse(p.folderAccess.grantedAt)),
        'Project folder access is invalid.'
      );
    assert(
      str(p.name, 100) &&
        p.name.trim() &&
        ['work', 'personal'].includes(p.workspace) &&
        str(p.brief, 20000) &&
        str(p.path, 2000),
      'A project record is invalid.'
    );
  }
  for (const ticket of tickets.values()) {
    const images = ticket.screenshots ?? [];
    assert(
      arr(images, 24) &&
        images.every(object) &&
        new Set(images.map(s => s.id)).size === images.length &&
        images.filter(s => !s.removedAt).length <= 6 &&
        images.reduce((n, s) => n + s.bytes, 0) <= 8 * 1024 * 1024,
      'Ticket screenshot limits are invalid.'
    );
    for (const s of images)
      assert(
        object(s) &&
          validId(s.id) &&
          str(s.filename, 160) &&
          str(s.caption, 1000) &&
          s.mime === 'image/png' &&
          Number.isSafeInteger(s.bytes) &&
          s.bytes > 0 &&
          s.bytes <= imageLimit &&
          Number.isInteger(s.width) &&
          Number.isInteger(s.height) &&
          s.width > 0 &&
          s.height > 0 &&
          s.width <= 4096 &&
          s.height <= 4096 &&
          s.width * s.height <= 8000000 &&
          /^[a-f0-9]{64}$/.test(s.sha256) &&
          str(s.createdAt, 100) &&
          Number.isFinite(Date.parse(s.createdAt)) &&
          (!s.removedAt || (str(s.removedAt, 100) && Number.isFinite(Date.parse(s.removedAt)))),
        'Ticket screenshot metadata is invalid.'
      );
    for (const review of Array.isArray(ticket.reviews) ? ticket.reviews : [])
      assert(
        object(review) &&
          (review.screenshotIds === undefined ||
            (arr(review.screenshotIds, 3) && review.screenshotIds.every(id => images.some(s => s.id === id)))),
        'Review references an unknown screenshot.'
      );
  }
  for (const project of projects.values()) {
    projectContext(project.context);
    assert(
      project.permissions === undefined ||
        (arr(project.permissions, 1000) &&
          project.permissions.every(
            g =>
              object(g) &&
              validId(g.id) &&
              g.projectId === project.id &&
              str(g.projectPath, 2000) &&
              grantCapabilities.includes(g.capability) &&
              str(g.resource, 200) &&
              g.resource.trim() &&
              arr(g.actions, 8) &&
              g.actions.length > 0 &&
              g.actions.every(a => str(a, 160) && a.trim()) &&
              str(g.limits, 2000) &&
              g.limits.trim() &&
              ['approved', 'revoked'].includes(g.status) &&
              g.approvedBy === 'owner' &&
              (g.appConnector === undefined || validConnectorPolicy(g.appConnector)) &&
              str(g.approvedAt, 100) &&
              Number.isFinite(Date.parse(g.approvedAt))
          )),
      'Project permissions are invalid.'
    );
    assert(
      new Set((project.permissions ?? []).map(g => g.id)).size === (project.permissions ?? []).length &&
        activePermissions(project).length <= 16 &&
        JSON.stringify(activePermissions(project)).length <= 12000,
      'Project permission limits are invalid.'
    );
    assert(
      !project.sourceCaptureId || captures.get(project.sourceCaptureId)?.createdProjectId === project.id,
      'Invalid source project idea.'
    );
    assert(
      project.decisions === undefined ||
        (arr(project.decisions, 100) &&
          project.decisions.every(
            d =>
              object(d) &&
              validId(d.id) &&
              str(d.text, 4000) &&
              d.text.trim() &&
              str(d.rationale, 4000) &&
              str(d.createdAt, 100)
          )),
      'Project decisions are invalid.'
    );
    const seenDecisions = new Set(),
      replaced = new Set();
    for (const decision of project.decisions ?? []) {
      assert(
        !seenDecisions.has(decision.id) &&
          (!decision.supersedes || (seenDecisions.has(decision.supersedes) && !replaced.has(decision.supersedes))),
        'Project decision history is invalid.'
      );
      seenDecisions.add(decision.id);
      if (decision.supersedes) replaced.add(decision.supersedes);
    }
  }
  for (const t of tickets.values()) {
    if (t.budgetUsd !== undefined) amount(t.budgetUsd);
    validateDependencies(t, t.dependencies ?? [], data.tickets);
    for (const phase of t.phases ?? []) if (phase.assignment !== undefined) assignment(phase.assignment);
    assert(
      t.routingHistory === undefined ||
        (arr(t.routingHistory, 200) &&
          t.routingHistory.every(
            e => object(e) && validId(e.phaseId) && object(e.from) && object(e.to) && str(e.at, 100)
          )),
      'Ticket routing history is invalid.'
    );
    for (const e of t.routingHistory ?? []) (assignment(e.from), assignment(e.to));
    const p = projects.get(t.projectId);
    assert(
      p &&
        t.workspace === p.workspace &&
        str(t.title, 200) &&
        t.title.trim() &&
        str(t.requirements, 20000) &&
        str(t.acceptance, 20000) &&
        statuses.includes(t.status) &&
        [...workerProviders, null].includes(t.provider) &&
        ['low', 'medium', 'high'].includes(t.priority) &&
        Number.isSafeInteger(t.revision) &&
        t.revision > 0 &&
        str(t.condition, 100),
      'A ticket record is invalid.'
    );
    assert(
      arr(t.phases, 8) &&
        t.phases.length > 0 &&
        t.phases.every(
          p =>
            object(p) &&
            validId(p.id) &&
            str(p.name, 100) &&
            ['pending', 'completed'].includes(p.status) &&
            str(p.evidence)
        ),
      'Ticket phases are invalid.'
    );
    assert(new Set(t.phases.map(p => p.id)).size === t.phases.length, 'Duplicate phase IDs.');
    assert(
      arr(t.questions) &&
        t.questions.every(q => object(q) && validId(q.id) && str(q.question) && str(q.answer) && runs.has(q.runId)),
      'Ticket questions are invalid.'
    );
    for (const question of t.questions)
      assert(
        question.answerSources === undefined ||
          (arr(question.answerSources, 5) &&
            question.answerSources.every(
              source =>
                object(source) &&
                /^k-[a-f0-9]{12}$/.test(source.sourceId) &&
                tickets.get(source.ticketId)?.projectId === t.projectId &&
                str(source.ref, 200)
            )),
        'Shared answer sources are invalid.'
      );
    assert(
      arr(t.notes) && t.notes.every(n => object(n) && validId(n.id) && str(n.text, 10000)),
      'Ticket decisions are invalid.'
    );
    assert(
      t.baseline === undefined ||
        (object(t.baseline) &&
          str(t.baseline.title, 200) &&
          str(t.baseline.requirements, 20000) &&
          str(t.baseline.acceptance, 20000) &&
          arr(t.baseline.phases, 8)),
      'Ticket baseline is invalid.'
    );
    assert(
      t.changeLog === undefined ||
        (arr(t.changeLog, 10000) &&
          t.changeLog.every(
            e =>
              object(e) &&
              validId(e.id) &&
              ['answer', 'decision', 'live_confirmation_policy'].includes(e.kind) &&
              str(e.text, 10000) &&
              (Number.isSafeInteger(e.version) || (e.kind === 'live_confirmation_policy' && e.version === undefined))
          )),
      'Ticket change history is invalid.'
    );
    assert(
      t.decisionReviews === undefined ||
        (arr(t.decisionReviews, 10000) &&
          t.decisionReviews.every(
            review =>
              object(review) &&
              validId(review.id) &&
              Number.isSafeInteger(review.version) &&
              [
                'pending',
                'awaiting_provider',
                'running',
                'ready',
                'failed',
                'interrupted',
                'superseded',
                'applied',
                'dismissed'
              ].includes(review.status) &&
              (!review.runId ||
                (runs.get(review.runId)?.ticketId === t.id && runs.get(review.runId)?.type === 'decision'))
          )),
      'Decision reviews are invalid.'
    );
    for (const review of t.decisionReviews ?? []) if (review.proposal) validateDecision(review.proposal);
    assert(
      !t.captureId || captures.get(t.captureId)?.ticketId === t.id,
      'A ticket references an invalid Inbox capture.'
    );
    assert(
      t.reviews === undefined ||
        (arr(t.reviews) &&
          t.reviews.every(
            review =>
              object(review) &&
              validId(review.id) &&
              ['accept', 'request_changes'].includes(review.decision) &&
              str(review.feedback, 10000) &&
              Number.isSafeInteger(review.revision) &&
              str(review.at, 100) &&
              arr(review.runIds) &&
              review.runIds.every(runId => runs.has(runId))
          )),
      'Review decisions are invalid.'
    );
  }
  for (const r of runs.values()) {
    // Reconciliation and local repairs use compact run shapes. Preserve
    // missing optional fields as recorded, without fabricating evidence.
    const adopted = r.type === 'verification' && r.provider === 'local' && object(r.evidenceReconciliation);
    const repair = r.type === 'execute' && !!r.verificationRepair;
    const compact = adopted || repair || (r.type === 'review' && !!r.reviewOf?.workingCopy);
    if (r.routing !== undefined) {
      const value = r.routing;
      assert(
        object(value) &&
          str(value.policyVersion, 100) &&
          ['low', 'medium', 'high'].includes(value.difficulty) &&
          ['recommendation', 'manual_override'].includes(value.choice) &&
          arr(value.reasons, 20) &&
          value.reasons.every(reason => str(reason, 2000)) &&
          arr(value.warnings, 20) &&
          value.warnings.every(warning => str(warning, 2000)),
        'A run model recommendation is invalid.'
      );
      assert(
        value.selection === null ||
          (object(value.selection) &&
            workerProviders.includes(value.selection.provider) &&
            str(value.selection.model, 100) &&
            str(value.selection.effort, 20)),
        'A recommended model selection is invalid.'
      );
    }

    if (r.report !== undefined)
      assert(
        object(r.report) &&
          typeof r.report.passed === 'boolean' &&
          arr(r.report.checks, 60) &&
          r.report.checks.every(
            c =>
              object(c) &&
              str(c.name, 1000) &&
              typeof c.passed === 'boolean' &&
              (c.error === undefined || str(c.error, 10000))
          ) &&
          ((adopted && r.report.limitations === undefined) ||
            (arr(r.report.limitations, 20) && r.report.limitations.every(v => str(v, 2000)))),
        'Verification evidence is invalid.'
      );
    if (r.billing) {
      assert(
        object(r.billing) &&
          Number.isFinite(r.billing.accountedUsd) &&
          r.billing.accountedUsd >= 0 &&
          Number.isFinite(r.billing.reservationUsd) &&
          r.billing.reservationUsd >= 0 &&
          typeof r.billing.uncertain === 'boolean' &&
          object(r.billing.rate) &&
          Number.isFinite(r.billing.rate.inputUsd) &&
          r.billing.rate.inputUsd > 0 &&
          Number.isFinite(r.billing.rate.outputUsd) &&
          r.billing.rate.outputUsd > 0,
        'Run spending is invalid.'
      );
    }
    if (r.usage?.cachedInputTokens !== undefined)
      assert(
        Number.isSafeInteger(r.usage.cachedInputTokens) &&
          r.usage.cachedInputTokens >= 0 &&
          r.usage.cachedInputTokens <= r.usage.inputTokens,
        'Cached token usage is invalid.'
      );
    if (r.billing?.rate?.cacheInputUsd !== undefined)
      assert(
        Number.isFinite(r.billing.rate.cacheInputUsd) &&
          r.billing.rate.cacheInputUsd >= 0 &&
          r.billing.rate.cacheInputUsd <= r.billing.rate.inputUsd,
        'Cached input price is invalid.'
      );
    if (r.usage)
      assert(
        object(r.usage) &&
          ['inputTokens', 'outputTokens'].every(key => Number.isSafeInteger(r.usage[key]) && r.usage[key] >= 0),
        'Run token usage is invalid.'
      );
    const ticket = r.ticketId ? tickets.get(r.ticketId) : null;
    assert(
      projects.has(r.projectId) &&
        ['scope', 'execute', 'decision', 'verification', 'review', 'guidance', 'chat'].includes(r.type) &&
        [...workerProviders, 'local'].includes(r.provider) &&
        ['running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(r.status) &&
        (str(r.phaseName, 100) || (adopted && r.phaseName === undefined)) &&
        (str(r.model, 100) || (adopted && r.model === undefined)) &&
        (str(r.effort, 20) || (adopted && r.effort === undefined)) &&
        (typeof r.allowEdits === 'boolean' || (adopted && r.allowEdits === undefined)) &&
        arr(r.events, 1000000) &&
        r.events.every(
          e =>
            object(e) &&
            str(e.type, 100) &&
            (str(e.text, 10000) || (e.type === 'file_change' && e.text === undefined && arr(e.changes)))
        ) &&
        (str(r.error, 8000) || (compact && r.error === undefined)) &&
        (str(r.brief, 12000) || (compact && r.brief === undefined)),
      'A run record is invalid.'
    );
    assert(
      r.type === 'scope'
        ? !r.ticketId
        : (r.type === 'chat' && r.ticketId === null) || (ticket && ticket.projectId === r.projectId),
      'A run references an invalid project or ticket.'
    );
    assert(!r.retryOf || runs.has(r.retryOf), 'A retry references a missing attempt.');
    assert(
      r.artifactWarnings === undefined ||
        (arr(r.artifactWarnings, 40) && r.artifactWarnings.every(warning => str(warning))),
      'Artifact warnings are invalid.'
    );
    assert(
      r.artifacts === undefined ||
        (arr(r.artifacts, 40) &&
          r.artifacts.every(
            artifact =>
              object(artifact) &&
              validId(artifact.id) &&
              str(artifact.path, 2000) &&
              str(artifact.filename, 2000) &&
              ['file', 'diff', 'baseline'].includes(artifact.kind) &&
              ['text', 'image', 'download'].includes(artifact.media) &&
              ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/octet-stream'].includes(
                artifact.mime
              ) &&
              Number.isSafeInteger(artifact.bytes) &&
              artifact.bytes >= 0 &&
              artifact.bytes <= 4 * 1024 * 1024 &&
              /^[a-f0-9]{64}$/.test(artifact.sha256)
          )),
      'Saved artifact metadata is invalid.'
    );
    assert(
      !r.artifacts || new Set(r.artifacts.map(artifact => artifact.id)).size === r.artifacts.length,
      'Duplicate saved artifact IDs.'
    );
    if (r.result !== null && !(compact && r.result === undefined)) {
      assert(object(r.result) && str(r.result.summary), 'A run result is invalid.');
      if (r.type === 'scope')
        assert(
          arr(r.result.tickets, 12) &&
            r.result.tickets.every(
              t =>
                object(t) &&
                str(t.title, 200) &&
                str(t.requirements, 20000) &&
                str(t.acceptance, 20000) &&
                arr(t.phases, 8) &&
                t.phases.every(p => str(p, 100))
            ),
          'A scoping result is invalid.'
        );
      else if (r.type === 'decision') validateDecision(r.result);
      else
        assert(
          ['completed', 'needs_input', 'blocked'].includes(r.result.outcome) &&
            (r.result.outcome !== 'blocked' ||
              (validExecutionBlocker(r.result.blocker) &&
                r.result.questions?.length === 0 &&
                !r.result.permissionRequest)) &&
            arr(r.result.questions, 30) &&
            r.result.questions.every(q => str(q)) &&
            arr(r.result.deliverables, 30) &&
            r.result.deliverables.every(d => str(d)),
          'An execution result is invalid.'
        );
    }
  }
  for (const table of ['queue', 'notifications']) {
    assert(
      data[table] === undefined ||
        (arr(data[table]) &&
          data[table].every(row => object(row) && validId(row.id)) &&
          new Set(data[table].map(row => row.id)).size === data[table].length),
      `Invalid ${table} records.`
    );
  }
  for (const job of data.queue ?? []) {
    assert(
      job.accessMode === undefined || ['inherit', 'read-only', 'read-write'].includes(job.accessMode),
      'Queue folder access is invalid.'
    );
    assert(
      tickets.has(job.ticketId) &&
        projects.has(job.projectId) &&
        tickets.get(job.ticketId).projectId === job.projectId &&
        tickets.get(job.ticketId).workspace === job.workspace &&
        ['one', 'continue'].includes(job.mode) &&
        ['queued', 'blocked', 'running', 'paused', 'awaiting_approval', 'completed', 'cancelled'].includes(
          job.status
        ) &&
        str(job.reason, 8000) &&
        typeof job.allowEdits === 'boolean' &&
        arr(job.runIds) &&
        job.runIds.every(key => runs.has(key)) &&
        /^[a-f0-9]{64}$/.test(job.signature),
      'A queue entry is invalid.'
    );
    assignment(job.first);
  }
  for (const update of data.notifications ?? [])
    assert(
      ['work', 'personal'].includes(update.workspace) &&
        ['attention', 'complete'].includes(update.kind) &&
        str(update.title, 200) &&
        str(update.message, 1000) &&
        str(update.createdAt, 100) &&
        str(update.key, 10000) &&
        (!update.ticketId || tickets.has(update.ticketId)) &&
        (!update.runId || runs.has(update.runId)),
      'An update is invalid.'
    );
  const seen = new Set();
  for (const file of contents(files, input.version)) {
    assert(!seen.has(file.path.toLowerCase()), 'Invalid or duplicate artifact file.');
    const screenshot = file.path.match(/^runs\/([a-f0-9-]{36})\/ticket-attachments\/([a-f0-9-]{36})\.png$/i);
    const match = file.path.match(
      /^runs\/([a-f0-9-]{36})\/(?:(?:schema|result|project-knowledge)\.json|artifacts\/([a-f0-9-]{36})\.bin)$/i
    );
    assert(
      screenshot
        ? validId(screenshot[1]) && tickets.has(screenshot[1])
        : match && validId(match[1]) && runs.has(match[1]),
      'Backup contains an unsupported artifact path.'
    );
    if (match?.[2])
      assert(
        validId(match[2]) &&
          runs.get(match[1]).artifacts?.some(artifact => artifact.id === match[2] && artifact.sha256 === file.sha256),
        'Backup artifact is not referenced by its run.'
      );
    assert(
      file.content.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(file.content),
      'Artifact encoding is invalid.'
    );
    const bytes = Buffer.from(file.content, 'base64');
    assert(
      bytes.toString('base64') === file.content && bytes.length <= 8 * 1024 * 1024 && hash(bytes) === file.sha256,
      'Artifact checksum is invalid.'
    );
    if (screenshot) {
      const meta = tickets.get(screenshot[1]).screenshots?.find(s => s.id === screenshot[2]);
      assert(
        meta && meta.sha256 === file.sha256 && meta.bytes === bytes.length,
        'Screenshot file is not referenced by its ticket.'
      );
      const parsed = screenshotPNG(bytes);
      assert(
        parsed.width === meta.width && parsed.height === meta.height && parsed.bytes.equals(bytes),
        'Screenshot image metadata is invalid.'
      );
    }
    seen.add(file.path.toLowerCase());
  }
  for (const run of runs.values())
    for (const artifact of run.artifacts ?? [])
      assert(
        seen.has(`runs/${run.id}/artifacts/${artifact.id}.bin`),
        'A saved review artifact is missing from this backup.'
      );
  for (const ticket of tickets.values())
    for (const image of ticket.screenshots ?? [])
      assert(
        seen.has(`runs/${ticket.id}/ticket-attachments/${image.id}.png`),
        'A ticket screenshot is missing from this backup.'
      );
  validateTrash(data);
}

// Turns off execution authority carried by a restored project. Returns what changed.
export function suspendRestoredAuthority(project, at) {
  const changed = [];
  if (project.folderAccess?.mode === 'read-write') {
    project.folderAccess = { mode: 'read-only', path: project.folderAccess.path, grantedAt: at };
    changed.push('folder write access');
  }
  if (project.testProfile?.enabled) {
    project.testProfile = { ...project.testProfile, enabled: false };
    changed.push('automated test profile');
  }
  if (['L2', 'L3', 'L4'].includes(autonomyLevel(project))) {
    project.autonomy = 'L1';
    changed.push('autopilot');
  }
  if (project.signing?.status === 'approved') {
    project.signing = { ...project.signing, status: 'revoked', revokedAt: at };
    changed.push('code signing');
  }
  const grants = (project.permissions ?? []).filter(grant => grant.status === 'approved');
  for (const grant of grants) {
    grant.status = 'revoked';
    grant.revokedAt = at;
    grant.revokedReason = 'Restored from backup. Approve again on this Mac.';
  }
  if (grants.length) changed.push(`${grants.length} project permission${grants.length === 1 ? '' : 's'}`);
  return changed;
}

export function createBackups(
  store,
  directory,
  { onSaved } = /** @type {{ onSaved?: (backup: any) => Promise<object | undefined> }} */ ({})
) {
  const folder = join(directory, 'backups');
  let staged = null;
  let expiry;
  const counts = data => ({
    projects: data.projects.length,
    tickets: data.tickets.length,
    runs: data.runs.length,
    captures: data.captures?.length ?? 0,
    trash: data.trash?.length ?? 0
  });
  async function packageBackup() {
    const data = Object.fromEntries(
      ['projects', 'tickets', 'runs', 'captures', 'trash', 'queue', 'notifications'].map(table => [
        table,
        store.all(table, { includeDeleted: true, eventLimit: -1 })
      ])
    );
    const files = [],
      digests = new Set();
    let total = Buffer.byteLength(JSON.stringify(data));
    const append = (path, bytes) => {
      const sha256 = hash(bytes);
      if (digests.has(sha256)) {
        files.push({ path, sha256 });
        return;
      }
      total += Math.ceil(bytes.length / 3) * 4;
      assert(total <= MAX_BACKUP_BYTES, limitMessage);
      files.push({ path, sha256, content: bytes.toString('base64') });
      digests.add(sha256);
    };
    for (const ticket of data.tickets)
      for (const image of ticket.screenshots ?? []) {
        const { bytes } = await readScreenshot(directory, ticket.id, image);
        append(`runs/${ticket.id}/ticket-attachments/${image.id}.png`, bytes);
      }
    const runRoot = join(directory, 'runs');
    try {
      assert(
        (await lstat(runRoot)).isDirectory() && !(await lstat(runRoot)).isSymbolicLink(),
        'Run artifacts must be a regular directory.'
      );
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const run of data.runs) {
      const parent = join(runRoot, run.id);
      try {
        assert(
          (await lstat(parent)).isDirectory() && !(await lstat(parent)).isSymbolicLink(),
          'Run artifacts cannot be symbolic links.'
        );
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (run.artifacts?.length)
        assert(
          (await lstat(join(parent, 'artifacts'))).isDirectory() &&
            !(await lstat(join(parent, 'artifacts'))).isSymbolicLink(),
          'Review artifacts must be in a regular directory.'
        );
      const names = [
        'schema.json',
        'result.json',
        'project-knowledge.json',
        ...(run.artifacts ?? []).map(artifact => {
          assert(validId(artifact.id), 'Invalid saved artifact ID.');
          return `artifacts/${artifact.id}.bin`;
        })
      ];
      for (const name of names) {
        let handle;
        try {
          handle = await open(join(parent, name), constants.O_RDONLY | constants.O_NOFOLLOW);
          const info = await handle.stat();
          assert(info.isFile() && info.size <= 8 * 1024 * 1024, 'Artifact is too large or is not a regular file.');
          const bytes = await handle.readFile();
          append(`runs/${run.id}/${name}`, bytes);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        } finally {
          await handle?.close();
        }
      }
    }
    const payload = { createdAt: now(), data, files };
    const { sha256, bytes } = checksum(payload);
    const backup = { format: 'peyton-backup', version: 2, ...payload, sha256 };
    checkBackup(backup);
    return { backup, bytes };
  }
  async function save(kind = 'manual') {
    const { backup, bytes } = await packageBackup();
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const key = randomUUID();
    const filename = `${key}.peyton-backup.json`;
    assert((await lstat(folder)).isDirectory(), 'Backup storage must be a regular directory.');
    const temp = join(folder, key + '.pending');
    try {
      const file = await open(temp, 'wx', 0o600);
      try {
        await file.writeFile(header(backup.sha256));
        let initial = true;
        for (const chunk of payloadChunks(backup)) {
          await file.writeFile(initial ? chunk.slice(1) : chunk);
          initial = false;
        }
        await file.sync();
        assert((await file.stat()).size === bytes, 'Backup write was incomplete.');
      } finally {
        await file.close();
      }
      await rename(temp, join(folder, filename));
    } finally {
      await rm(temp, { force: true });
    }
    // The small sidecar contains only display metadata, not workspace contents.
    const meta = {
      id: key,
      createdAt: backup.createdAt,
      counts: counts(backup.data),
      files: backup.files.length,
      bytes,
      kind
    };
    await writeFile(join(folder, `${key}.meta.json`), JSON.stringify(meta), { mode: 0o600, flag: 'wx' });
    if (onSaved) {
      try {
        const copied = await onSaved(meta);
        if (copied) meta.icloud = copied;
      } catch {
        meta.icloud = { state: 'failed', message: 'The local backup succeeded, but its iCloud copy failed.' };
      }
      await writeFile(join(folder, `${key}.meta.json`), JSON.stringify(meta), { mode: 0o600 });
    }
    return meta;
  }
  async function list() {
    let names;
    try {
      names = await readdir(folder);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const entries = [];
    for (const name of names.filter(n => /^[a-f0-9-]{36}\.meta\.json$/.test(n))) {
      try {
        const meta = JSON.parse(await readFile(join(folder, name), 'utf8'));
        if (
          validId(meta.id) &&
          str(meta.createdAt, 100) &&
          object(meta.counts) &&
          ['projects', 'tickets', 'runs'].every(key => Number.isSafeInteger(meta.counts[key])) &&
          Number.isSafeInteger(meta.bytes) &&
          Number.isSafeInteger(meta.files)
        )
          entries.push(meta);
      } catch {
        /* An incomplete metadata sidecar is not listed. */
      }
    }
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 200);
  }
  async function read(key) {
    assert(validId(key), 'Invalid backup ID.');
    try {
      return await readFile(join(folder, `${key}.peyton-backup.json`));
    } catch (error) {
      if (error.code === 'ENOENT') throw fail('Backup not found.', 404);
      throw error;
    }
  }
  function preview(input) {
    const backup = validateBackup(input);
    clearTimeout(expiry);
    staged = { token: randomUUID(), backup };
    expiry = setTimeout(
      () => {
        staged = null;
      },
      15 * 60 * 1000
    );
    expiry.unref();
    return {
      token: staged.token,
      createdAt: backup.createdAt,
      counts: counts(backup.data),
      files: backup.files.length,
      current: counts(
        Object.fromEntries(
          ['projects', 'tickets', 'runs', 'captures', 'trash', 'queue', 'notifications'].map(table => [
            table,
            store.all(table, { includeDeleted: true, eventLimit: 0 })
          ])
        )
      )
    };
  }
  async function restore(token) {
    if (!staged || token !== staged.token) throw fail('Restore preview expired. Choose the backup again.', 409);
    const backup = staged.backup;
    staged = null;
    clearTimeout(expiry);
    const recovery = await save('before-restore');
    const stage = join(directory, `.restore-${recovery.id}`);
    const nextRuns = join(stage, 'runs');
    await mkdir(nextRuns, { recursive: true, mode: 0o700 });
    let journaled = false;
    const oldRuns = join(folder, `${recovery.id}-previous-artifacts`);
    try {
      for (const file of contents(backup.files, backup.version)) {
        const destination = join(stage, ...file.path.split('/'));
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, Buffer.from(file.content, 'base64'), { mode: 0o600, flag: 'wx' });
      }
      const hadRuns = prepareRestore(store.db, directory, recovery.id);
      journaled = true;
      if (hadRuns) await rename(join(directory, 'runs'), oldRuns);
      await rename(nextRuns, join(directory, 'runs'));
      store.atomic(() => {
        commitRestore(store.db);
        // Current mission and copy identities refer to the replaced generation.
        // Keep local credentials, account usage and external-operation receipts.
        const obsolete = store.db
          .prepare(
            "SELECT id,data FROM local_settings WHERE id GLOB 'autopilot:*' OR id GLOB 'working-copy:*' OR id GLOB 'execution-allowance:*' OR id GLOB 'project-objective:*' OR id GLOB 'project-site:*'"
          )
          .all();
        for (const row of obsolete) {
          store.put('local_settings', {
            id: `archived-restore:${recovery.id}:${row.id}`,
            original: JSON.parse(row.data)
          });
          store.db.prepare('DELETE FROM local_settings WHERE id=?').run(row.id);
        }
        for (const table of ['runs', 'tickets', 'projects', 'captures', 'trash', 'queue', 'notifications'])
          store.db.exec(`DELETE FROM ${table}`);
        for (const project of backup.data.projects) delete project.goalProject;
        for (const run of backup.data.runs) {
          delete run.goal;
          run.restoredAt = now();
          if (run.status === 'running') {
            run.status = 'interrupted';
            run.error = 'Restored from an unfinished run. Inspect file changes before retrying.';
            run.endedAt = now();
          }
        }
        for (const ticket of backup.data.tickets) {
          const firstRun = backup.data.runs.find(run => run.ticketId === ticket.id && run.type === 'execute');
          if (!ticket.baseline && (firstRun || ticket.phases.some(p => p.status === 'completed')))
            ticket.baseline = ticketBaseline(
              firstRun?.context?.ticket ?? ticket,
              firstRun?.startedAt ?? ticket.updatedAt,
              firstRun?.id ?? null
            );
          if (ticket.status === 'in_progress') {
            ticket.status = 'ready';
            ticket.condition = 'interrupted';
          }
          delete ticket.goalRunId;
          delete ticket.goalFinal;
          delete ticket.verified;
          delete ticket.completion;
          // External copies were not included and cannot be adopted by a
          // matching path from a portable archive.
          if (ticket.workCopy?.status === 'active' && ticket.status !== 'done') {
            ticket.status = 'ready';
            ticket.condition = 'interrupted';
            ticket.revision++;
            ticket.phases = ticket.phases.map(p => ({ ...p, status: 'pending', evidence: '' }));
          }
          delete ticket.workCopy;
          ticket.restoredAt = now();
          if (['running', 'requested'].includes(ticket.guidance?.status))
            ticket.guidance = { ...ticket.guidance, status: 'interrupted' };
          for (const review of ticket.decisionReviews ?? [])
            if (['pending', 'awaiting_provider', 'running', 'ready'].includes(review.status)) {
              review.status = 'interrupted';
              review.error = 'Restored from an unfinished decision review. Retry explicitly.';
            }
        }
        // Execution authority is approved per Mac, like provider permissions: a
        // backup's checksum proves integrity, not who wrote it. Restored projects
        // keep their history but need folder writes, test commands and project
        // permissions approved again here.
        const notices = [];
        for (const project of backup.data.projects) {
          const changed = suspendRestoredAuthority(project, now());
          if (changed.length)
            notices.push({
              id: randomUUID(),
              key: `restore:${project.id}:${recovery.id}`,
              workspace: project.workspace,
              kind: 'attention',
              title: 'Review project access after restore',
              message:
                `${project.name}: ${changed.join(', ')} were turned off by the restore. Approve them again in Edit project if you still want them.`.slice(
                  0,
                  1000
                ),
              readAt: null,
              createdAt: now()
            });
        }
        backup.data.notifications = [...(backup.data.notifications ?? []), ...notices];
        for (const job of backup.data.queue ?? [])
          if (!['completed', 'cancelled'].includes(job.status)) {
            job.status = 'paused';
            job.manualPause = true;
            job.activeRunId = null;
            job.reason = 'Restored from backup. Review and resume explicitly.';
            job.approval = null;
            job.updatedAt = now();
          }
        for (const table of ['projects', 'tickets', 'runs', 'captures', 'trash', 'queue', 'notifications'])
          for (const record of backup.data[table] ?? [])
            store.put(table, table === 'captures' ? upgradeCloudCapture(record) : record);
      });
      journaled = false;
      return { restored: counts(backup.data), recoveryBackup: recovery };
    } finally {
      if (journaled) recoverRestore(store.db, directory);
      else await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  }
  return {
    save,
    // Inspect an existing workspace without saving an archive or invoking cloud sync.
    inspect: async () => {
      const { backup, bytes } = await packageBackup();
      return {
        counts: counts(backup.data),
        files: backup.files.length,
        events: backup.data.runs.reduce((n, r) => n + r.events.length, 0),
        contentFiles: backup.files.filter(f => f.content !== undefined).length,
        bytes
      };
    },
    list,
    read,
    preview,
    restore,
    close: () => {
      clearTimeout(expiry);
      staged = null;
    }
  };
}
