export async function check(page){
  await page.click();
  return page.reload();
}
