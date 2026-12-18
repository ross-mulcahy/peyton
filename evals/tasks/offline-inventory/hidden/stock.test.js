import test from 'node:test';
import assert from 'node:assert/strict';
import { inventory } from '../src/inventory.js';
const row={sku:'red',count:3};
function saved(){
 const s=inventory();
 s.save('west',1,[{...row,notes:'private'}]);
 s.save('east',2,[row]);
 return s;
}
test('load offline',()=>assert.equal(saved().get('west',1)[0].count,3));
test('check revision and key',()=>assert.deepEqual(saved().get('west',2),[]));
test('limit fields',()=>assert.deepEqual(saved().get('west',1),[row]));
test('protect state',()=>{const s=saved();s.get('west',1)[0].count=9;assert.deepEqual(s.get('west',1),[row]);});
test('replace',()=>{const s=saved();s.save('west',3,[]);assert.deepEqual(s.get('west',1),[]);assert.deepEqual(s.get('east',2),[row]);});
test('clear',()=>{const s=saved();s.clear('west');assert.deepEqual(s.get('west',1),[]);assert.deepEqual(s.get('east',2),[row]);});
