import { createHash } from 'node:crypto';
export const KNOWLEDGE_BUDGET_BYTES = 10000;
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const hash = value => createHash('sha256').update(value).digest('hex');
const code = id => `PT-${id.slice(0, 5).toUpperCase()}`;
const stopWords = new Set([
  'the',
  'and',
  'with',
  'that',
  'this',
  'from',
  'should',
  'have',
  'which',
  'what',
  'for',
  'are',
  'can',
  'into',
  'per',
  'ticket',
  'project',
  'use',
  'not',
  'any'
]);
const words = text =>
  new Set(
    (
      text
        .normalize('NFKD')
        .replace(/\p{Diacritic}/gu, '')
        .toLowerCase()
        .match(/[\p{L}\p{N}]{3,}/gu) ?? []
    )
      .map(word => (word.endsWith('ies') ? word.slice(0, -3) + 'y' : word.endsWith('s') ? word.slice(0, -1) : word))
      .filter(word => !stopWords.has(word))
  );
function excerpt(text, query, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return { text, complete: true };
  // Keep complete paragraphs/table rows and prefer matching passages. Full text remains retrievable.
  const lines = text.split('\n');
  const ranked = lines
    .map((line, index) => ({ index, score: [...words(line)].filter(word => query.has(word)).length }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = new Set([0]);
  let used = Buffer.byteLength(lines[0] || '');
  for (const { index } of ranked) {
    const size = Buffer.byteLength(lines[index]) + 1;
    if (!selected.has(index) && used + size < maxBytes - 80) {
      selected.add(index);
      used += size;
    }
  }
  let value = [...selected]
    .sort((a, b) => a - b)
    .map(index => lines[index])
    .join('\n');
  while (Buffer.byteLength(value) > maxBytes - 80) value = value.slice(0, Math.max(0, value.length - 100));
  return { text: value + '\n[Excerpt; consult the source for omitted details.]', complete: false };
}
export function buildProjectKnowledge({
  project,
  ticket = null,
  tickets,
  runs,
  query = '',
  budgetBytes = KNOWLEDGE_BUDGET_BYTES
}) {
  const peers = tickets.filter(
    peer =>
      peer.id !== ticket?.id && peer.projectId === project.id && peer.workspace === project.workspace && !peer.deletedAt
  );
  const search = words(
    [
      ticket?.title,
      ticket?.requirements,
      ticket?.acceptance,
      ...(ticket?.questions ?? []).filter(q => !q.answer).map(q => q.question),
      query
    ]
      .filter(Boolean)
      .join(' ')
  );
  const currentReference = (source, trail = new Set()) => {
    if (!source || typeof source.ref !== 'string' || trail.has(source.sourceId)) return false;
    const nextTrail = new Set([...trail, source.sourceId]);
    const peer = tickets.find(
      peer =>
        peer.id === source.ticketId &&
        peer.projectId === project.id &&
        peer.workspace === project.workspace &&
        !peer.deletedAt
    );
    if (!peer) return false;
    let value;
    if (source.ref.startsWith('question:')) {
      const question = peer.questions?.find(q => q.id === source.ref.slice(9) && q.answer);
      if (
        !question ||
        (question.answerOrigin === 'project_context' &&
          (!question.answerSources?.length || !question.answerSources.every(item => currentReference(item, nextTrail))))
      )
        return false;
      value = question.answer;
    } else if (source.ref.startsWith('note:')) {
      const note = peer.notes?.find(
        note => note.id === source.ref.slice(5) && !peer.notes.some(other => other.supersedes === note.id)
      );
      value = note?.text;
    } else if (source.ref.startsWith('phase:')) {
      value =
        peer.status === 'done'
          ? peer.phases.find(phase => phase.id === source.ref.slice(6) && phase.status === 'completed')?.evidence
          : null;
    } else {
      const match = source.ref.match(/^run:([^:]+):deliverable:(\d+)$/);
      const run = match
        ? runs.find(
            run =>
              run.id === match[1] &&
              run.ticketId === peer.id &&
              !run.deletedAt &&
              run.revision === peer.revision &&
              run.status === 'succeeded' &&
              run.result?.outcome === 'completed'
          )
        : null;
      if (
        !run ||
        peer.status !== 'done' ||
        !peer.phases.some(
          phase => phase.id === run.phaseId && phase.status === 'completed' && phase.evidence === run.result.summary
        )
      )
        return false;
      const latest = runs
        .filter(
          item =>
            item.ticketId === peer.id &&
            item.phaseId === run.phaseId &&
            item.revision === peer.revision &&
            item.type === 'execute' &&
            !item.deletedAt
        )
        .at(-1);
      if (latest?.id !== run.id) return false;
      value = (run.result.deliverables?.length ? run.result.deliverables : [run.result.summary])[Number(match[2])];
    }
    return (
      typeof value === 'string' && source.sourceId === 'k-' + hash(`${peer.id}:${source.ref}:${value}`).slice(0, 12)
    );
  };
  const records = [],
    seen = new Set();
  const add = (peer, kind, title, text, ref, at, assessment = '') => {
    if (typeof text !== 'string' || !text.trim()) return;
    const duplicate = `${kind}:${title}:${text}`.toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(duplicate)) return;
    seen.add(duplicate);
    const sourceId = 'k-' + hash(`${peer.id}:${ref}:${text}`).slice(0, 12);
    const overlap = [...words(`${title} ${text}`)].filter(word => search.has(word)).length;
    const titleOverlap = [...words(`${peer.title} ${title}`)].filter(word => search.has(word)).length;
    const linked = ticket?.dependencies?.includes(peer.id) || ticket?.originTicketId === peer.id;
    records.push({
      sourceId,
      sourceTicketId: peer.id,
      sourceTicket: code(peer.id),
      ticketTitle: peer.title,
      kind,
      title,
      text,
      ref,
      at,
      assessment,
      score:
        overlap +
        titleOverlap * 3 +
        (linked ? 100 : 0) +
        (kind === 'user_answer' ? 35 : kind === 'user_decision' ? 30 : 8)
    });
  };
  for (const peer of peers) {
    for (const question of peer.questions ?? [])
      if (
        question.answer &&
        question.answerOrigin !== 'project_permissions' &&
        (question.answerOrigin !== 'project_context' ||
          (question.answerSources?.length && question.answerSources.every(source => currentReference(source))))
      )
        add(
          peer,
          'user_answer',
          question.question,
          question.answer,
          `question:${question.id}`,
          question.answeredAt || question.createdAt
        );
    for (const note of peer.notes ?? [])
      if (!(peer.notes ?? []).some(other => other.supersedes === note.id)) {
        const change = peer.changeLog?.find(change => change.noteId === note.id);
        const review = change
          ? peer.decisionReviews
              ?.filter(review => review.version >= change.version && review.status !== 'superseded')
              .at(-1)
          : null;
        add(
          peer,
          'user_decision',
          'Current ticket decision',
          note.text,
          `note:${note.id}`,
          note.createdAt,
          review?.status ?? 'not_assessed'
        );
      }
    if (peer.status !== 'done') continue;
    const topics = new Set();
    for (const phase of peer.phases.filter(phase => phase.status === 'completed').toReversed()) {
      const run = runs
        .filter(
          run =>
            !run.deletedAt &&
            run.ticketId === peer.id &&
            run.projectId === project.id &&
            run.type === 'execute' &&
            run.phaseId === phase.id &&
            run.revision === peer.revision
        )
        .at(-1);
      if (run?.status === 'succeeded' && run.result?.outcome === 'completed' && phase.evidence === run.result.summary) {
        const outputs = run.result.deliverables?.length ? run.result.deliverables : [run.result.summary];
        outputs.forEach((value, index) => {
          const topic = value
            .match(/^\*\*([^*]+)\*\*/)?.[1]
            ?.toLowerCase()
            .replace(/[^a-z0-9 ]/g, '')
            .trim();
          if (topic && topics.has(topic)) return;
          if (topic) topics.add(topic);
          add(
            peer,
            'accepted_output',
            `${phase.name}: ${value.split('\n')[0].replace(/\*/g, '').slice(0, 120)}`,
            value,
            `run:${run.id}:deliverable:${index}`,
            run.endedAt || run.startedAt
          );
        });
      } else if (phase.evidence)
        add(peer, 'accepted_manual_evidence', phase.name, phase.evidence, `phase:${phase.id}`, peer.updatedAt);
    }
  }
  records.sort(
    (a, b) =>
      b.score - a.score || String(b.at || '').localeCompare(String(a.at || '')) || a.sourceId.localeCompare(b.sourceId)
  );
  // Context is derived from current records: edits, supersession, reopening and Trash take effect immediately.
  const documents = [];
  let documentBytes = 0;
  for (const record of records.slice(0, 40)) {
    const { score, ...doc } = record;
    if (documentBytes + bytes(doc) > 160000) continue;
    documents.push(doc);
    documentBytes += bytes(doc);
  }
  const context = {
    policy:
      'Same-project sources only. User answers and decisions retain their source-ticket scope. Pending decisions are proposals, not approved scope. Accepted outputs are user-accepted work, not independent proof of external facts. Use current project decisions for project-wide rules; later dated accepted outputs supersede conflicting earlier proposals. Do not ask for information already present; cite the source ticket. Never infer unresolved commercial choices.',
    digest: hash(JSON.stringify(documents)),
    items: [],
    omitted: records.length
  };
  for (const record of documents) {
    const max = record.kind === 'accepted_output' ? 4500 : 1600;
    const content = excerpt(record.text, search, max);
    const item = {
      sourceId: record.sourceId,
      ticket: record.sourceTicket,
      kind: record.kind,
      title: record.title,
      asOf: record.at,
      ...(record.assessment ? { assessment: record.assessment } : {}),
      ...content
    };
    const candidate = {
      ...context,
      items: [...context.items, item],
      omitted: records.length - context.items.length - 1
    };
    if (bytes(candidate) <= budgetBytes && context.items.length < 14) {
      context.items.push(item);
      context.omitted--;
    }
  }
  return { context, documents };
}
