export async function collect(load) {
 const result=[];
 let cursor=null;
 do{
   const {items,next}=await load(cursor);
   for(const item of items) {
     if(cursor && item.id<=cursor)throw Error('Invalid page');
     result.push(item);
   }
   cursor=next;
 }while(cursor!==null);
 return result;
}
