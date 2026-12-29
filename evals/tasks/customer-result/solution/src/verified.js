const clean=s=>s.trim().replace(/\s+/g,' ');
export function verified(expected,checks){
 if(typeof expected!=='string'||!clean(expected)||!Array.isArray(checks)||checks.length!==2)return false;
 return ['desktop','mobile'].every(screen=>checks.some(c=>c?.screen===screen&&c.visible===true&&typeof c.before==='string'&&typeof c.after==='string'&&clean(c.before)!==clean(expected)&&clean(c.after)===clean(expected)));
}
