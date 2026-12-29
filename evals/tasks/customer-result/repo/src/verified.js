export function verified(expected,checks){
  return checks.some(c=>c.after.includes(expected));
}
