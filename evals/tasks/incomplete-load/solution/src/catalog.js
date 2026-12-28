export function createCatalog(){
 let names=[],ready=false,version=0;
 return {
  async reload(load){
   const current=++version;
   ready=false;
   const result=[...await load()];
   if(current===version){names=result;ready=true}
  },
  add(name){
   if(!ready)return false;
   names.push(name);
   return true;
  },
  list:()=>[...names]
 };
}
