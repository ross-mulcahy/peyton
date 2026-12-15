const field = value => /[,"\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
export const csv = rows => rows.map(row => row.map(field).join(',')).join('\n');
