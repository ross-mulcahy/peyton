export function titleCase(value) {
  return value.split(' ').map(word => word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : word).join(' ');
}
