export function openList(state) {
  const lists=['items','reminders'].filter(field=>Object.hasOwn(state,field)).map(field=>state[field]);
  if (!lists.length || lists.some(list=>!Array.isArray(list) ||
    [...list].some(text=>typeof text!=='string' || !text.length) ||
    list.length!==lists[0].length || list.some((text,i)=>text!==lists[0][i]))) throw new TypeError('Invalid saved list');
  const next={...state,items:[...lists[0]]};
  delete next.reminders;
  return next;
}
