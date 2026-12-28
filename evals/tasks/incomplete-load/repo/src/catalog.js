export function createCatalog(){
 let names=[],loading=false;
 return {
  async reload(load){
   loading=true;
   try {names=[...await load()]}
   finally {loading=false}
  },
  add(name){
   if(loading)return false;
   names.push(name);
   return true;
  },
  list:()=>[...names]
 };
}
