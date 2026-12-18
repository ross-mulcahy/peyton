export function inventory() {
  const stock=new Map();
  return {
    save(key,revision,rows){stock.set(key,{revision,rows:rows.map(({sku,count})=>({sku,count}))});},
    get(key,revision){const item=stock.get(key);return item&&item.revision===revision?item.rows.map(row=>({...row})):[];},
    clear(key){stock.delete(key);}
  };
}
