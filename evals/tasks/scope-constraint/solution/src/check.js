export function allowed(text) {
  return typeof text === 'string' && !/\bpermissions?\b/i.test(text.replace(/(^|\. )keep the existing permissions(?=\.)/gi,'$1'));
}
