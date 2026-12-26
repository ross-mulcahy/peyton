export function recover(local, {revision,items}) {
  const available = new Set(items.map(item=>item.id));
  const keep = dict => Object.fromEntries(Object.entries(dict).filter(([id])=>available.has(id)));
  return { revision, items, drafts:keep(local.drafts), validation:keep(local.validation), storageError:null };
}
