export async function save(state, write, read) {
  const result = await write({ revision: state.revision, note: state.draft });
  if (result.status !== 200) throw Error('Could not save');
  return { ...state, revision: result.revision, saved: state.draft, conflict: false };
}
