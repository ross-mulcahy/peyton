export const publish = rows => JSON.stringify(rows.map(({title}) => ({title})));
