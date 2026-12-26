const key=v=>typeof v==='string' && v.length>0;
export async function collect(load) {
 const result=[], ids=new Set(), seen=new Set();
 let cursor=null;
 do{
   const page=await load(cursor);
   if(!Array.isArray(page?.items))throw Error('Invalid page');
   for(const item of page.items) {
     if(!key(item?.id)||ids.has(item.id))throw Error('Invalid page');
     ids.add(item.id);
     result.push(item);
   }
   cursor=page.next;
   if(cursor!==null && (!key(cursor)||seen.has(cursor)))throw Error('Invalid page');
   seen.add(cursor);
 }while(cursor!==null);
 return result;
}
