export function reapply(base, draft, latest) {
  return { revision: latest.revision, data: { ...latest.data, ...draft } };
}
