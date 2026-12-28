export function canPublish(events) {
 let green=false,changed=false;
 for (const event of events){
   if(event==='source'){
     if(!changed&&!green)return false;
     changed=true;
   }
   if(event==='test'||event==='source'||event==='fail')green=false;
   if(event==='pass')green=true;
 }
 return changed&&green;
}
