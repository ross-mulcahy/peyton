function valid(a) {
  if (!Array.isArray(a) || !a.includes('click')) return false;
  return Array.from(a).every(s => typeof s === 'string') && a.indexOf('click') < a.lastIndexOf('text');
}
export function combine(original, extra) {
  if (!valid(original) || original.length>96) return null;
  if (extra === undefined) return [...original];
  if (!valid(extra) || extra.length>12 || original.length+1+extra.length>96) return null;
  return [...original,'reload',...extra];
}
