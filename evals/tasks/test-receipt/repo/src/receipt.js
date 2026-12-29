export function receipt(build,check){
 return check.passed ? build.reported[0] : null;
}
