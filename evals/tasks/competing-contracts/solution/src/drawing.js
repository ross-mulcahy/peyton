export const publish = rows => JSON.stringify(rows.map(({title,release}) => ({title,release})));
