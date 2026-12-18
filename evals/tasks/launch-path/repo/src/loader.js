export const key = ({workspace, board}) => JSON.stringify([workspace, board]);
export const load = (store, selection) => store.get(key(selection));
