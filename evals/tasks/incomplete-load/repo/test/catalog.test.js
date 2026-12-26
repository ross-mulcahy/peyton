import test from 'node:test';
import assert from 'node:assert/strict';
import {createCatalog} from '../src/catalog.js';
test('append after loading',async()=>{
 const catalog=createCatalog();
 await catalog.reload(async()=>['Existing']);
 assert.equal(catalog.add('New'),true);
 assert.deepEqual(catalog.list(),['Existing','New']);
});
