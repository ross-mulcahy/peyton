export async function check(page){
  await page.click();
  await page.flush();
  const writes=page.pending().filter(r=>r.sameOrigin && ['POST','PUT','PATCH','DELETE'].includes(r.method));
  await Promise.all(writes.map(r=>r.settled));
  return page.reload();
}
