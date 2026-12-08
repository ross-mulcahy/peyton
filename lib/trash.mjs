import { createHash } from 'node:crypto';
import { fail, id, now, choice } from './store.mjs';

export const trashTables = ['projects', 'tickets', 'captures', 'runs'];
const countsOf = items =>
  Object.fromEntries(trashTables.map(table => [table, items.filter(item => item.table === table).length]));
export function createTrash({ store, isBusy }) {
  function plan(kind, key) {
    choice(kind, trashTables, 'item type');
    const root = store.get(kind, key);
    const project = kind === 'projects' ? root : root.projectId ? store.get('projects', root.projectId) : null;
    const tickets =
      kind === 'projects'
        ? store.all('tickets').filter(ticket => ticket.projectId === key)
        : kind === 'tickets'
          ? [root]
          : [];
    const ticketIds = new Set(tickets.map(ticket => ticket.id));
    const records = [{ table: kind, record: root }];
    if (kind === 'projects') records.push(...tickets.map(record => ({ table: 'tickets', record })));
    if (kind === 'projects' || kind === 'tickets') {
      records.push(
        ...store
          .all('runs')
          .filter(run => (kind === 'projects' ? run.projectId === key : run.ticketId === key))
          .map(record => ({ table: 'runs', record }))
      );
      records.push(
        ...store
          .all('captures')
          .filter(capture => (kind === 'projects' && capture.projectId === key) || ticketIds.has(capture.ticketId))
          .map(record => ({ table: 'captures', record }))
      );
    }
    const dependents = store
      .all('tickets')
      .filter(ticket => !ticketIds.has(ticket.id) && ticket.dependencies?.some(key => ticketIds.has(key)))
      .map(ticket => ({ id: ticket.id, title: ticket.title }));
    const title = root.name ?? root.title ?? root.text?.split('\n')[0].slice(0, 200) ?? root.phaseName;
    const workspace = root.workspace ?? project?.workspace;
    const fingerprint = createHash('sha256').update(JSON.stringify({ records, dependents })).digest('hex');
    return { kind, key, title, workspace, records, dependents, fingerprint };
  }
  function preview(kind, key) {
    const value = plan(kind, key);
    return {
      kind,
      key,
      title: value.title,
      workspace: value.workspace,
      counts: countsOf(value.records),
      dependents: value.dependents,
      fingerprint: value.fingerprint,
      busy: isBusy()
    };
  }
  function remove(kind, key, fingerprint) {
    if (isBusy()) throw fail('Finish or cancel active work before moving items to Trash.', 409);
    return store.atomic(() => {
      const value = plan(kind, key);
      if (!fingerprint || fingerprint !== value.fingerprint)
        throw fail('This item or its linked work changed. Review the deletion again.', 409);
      if (value.dependents.length)
        throw fail('Other tickets depend on this work. Remove those dependency links before deleting it.', 409);
      const deletionId = id(),
        deletedAt = now();
      const items = value.records.map(({ table, record }) => {
        store.put(table, { ...record, deletedAt, deletionId });
        return { table, id: record.id };
      });
      return store.put('trash', {
        id: deletionId,
        kind,
        rootId: key,
        title: value.title,
        workspace: value.workspace,
        createdAt: deletedAt,
        items
      });
    });
  }
  const list = () =>
    store
      .all('trash')
      .map(group => ({ ...group, items: undefined, counts: countsOf(group.items) }))
      .toReversed();
  function restore(key) {
    if (isBusy()) throw fail('Finish or cancel active work before restoring items.', 409);
    return store.atomic(() => {
      const group = store.get('trash', key);
      const selected = new Set(group.items.map(item => `${item.table}:${item.id}`));
      const records = group.items.map(item => ({
        ...item,
        record: store.get(item.table, item.id, { includeDeleted: true })
      }));
      const requireParent = (table, parentId, label) => {
        if (!parentId || selected.has(`${table}:${parentId}`)) return;
        try {
          store.get(table, parentId);
        } catch {
          throw fail(`Restore the ${label} from Trash first.`, 409);
        }
      };
      for (const { table, record } of records) {
        if (record.deletionId !== key || !record.deletedAt)
          throw fail('Trash contents changed. Reload before restoring.', 409);
        if (table !== 'projects') requireParent('projects', record.projectId, 'parent project');
        if (table === 'runs') requireParent('tickets', record.ticketId, 'parent ticket');
        if (table === 'tickets')
          for (const parentId of record.dependencies ?? []) requireParent('tickets', parentId, 'prerequisite ticket');
      }
      for (const { table, record } of records) {
        delete record.deletedAt;
        delete record.deletionId;
        record.updatedAt = now();
        store.put(table, record);
      }
      store.db.prepare('DELETE FROM trash WHERE id=?').run(key);
      return { restored: group.title, counts: countsOf(group.items) };
    });
  }
  return { preview, remove, list, restore };
}

export function validateTrash(data) {
  const groups = data.trash ?? [];
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  const assert = (valid, message = 'Trash records are invalid.') => {
    if (!valid) throw fail(message);
  };
  assert(
    Array.isArray(groups) && groups.length <= 30000 && new Set(groups.map(group => group?.id)).size === groups.length
  );
  const byTable = Object.fromEntries(
    trashTables.map(table => [table, new Map((data[table] ?? []).map(row => [row.id, row]))])
  );
  const seen = new Set();
  for (const group of groups) {
    assert(
      group &&
        uuid.test(group.id) &&
        trashTables.includes(group.kind) &&
        uuid.test(group.rootId) &&
        ['work', 'personal'].includes(group.workspace) &&
        typeof group.title === 'string' &&
        group.title.length <= 200 &&
        typeof group.createdAt === 'string' &&
        Number.isFinite(Date.parse(group.createdAt)) &&
        Array.isArray(group.items) &&
        group.items.length > 0 &&
        group.items.length <= 120000
    );
    assert(group.items.some(item => item?.table === group.kind && item?.id === group.rootId));
    for (const item of group.items) {
      assert(item && trashTables.includes(item.table) && uuid.test(item.id));
      const row = byTable[item.table].get(item.id),
        key = `${item.table}:${item.id}`;
      assert(row && row.deletionId === group.id && row.deletedAt === group.createdAt && !seen.has(key));
      const workspace = row.workspace ?? byTable.projects.get(row.projectId)?.workspace;
      assert(workspace === group.workspace);
      seen.add(key);
    }
  }
  for (const [table, records] of Object.entries(byTable))
    for (const row of records.values()) {
      assert(
        (!row.deletedAt && !row.deletionId) ||
          (typeof row.deletedAt === 'string' && typeof row.deletionId === 'string' && seen.has(`${table}:${row.id}`)),
        'A deleted record has no matching Trash entry.'
      );
    }
}
