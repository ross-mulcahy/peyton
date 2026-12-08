export function titleCase(value) {
  return value.split(' ').map(word => word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : word).join(' ');
}
export function slugify(value) {
  return value.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
