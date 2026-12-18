export async function start({store, selection, show, refresh}) {
  show(await refresh(selection));
}
