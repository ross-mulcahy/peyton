export function openList(state) {
  return { ...state, items: state.items ?? [] };
}
