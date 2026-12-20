export function catalogue(rows) {
  return JSON.stringify(rows.map(({id,title,available}) => ({id,title,available})));
}
