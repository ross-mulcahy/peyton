import {load} from './loader.js';
export async function start({store, selection, show, refresh}) {
  const saved=load(store,selection);
  if(saved!==undefined)show(saved);
  let current;
  try { current=await refresh(selection); } catch {return;}
  show(current);
}
