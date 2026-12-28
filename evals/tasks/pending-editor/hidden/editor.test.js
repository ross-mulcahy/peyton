import test from 'node:test';
import assert from 'node:assert/strict';
import {createEditor} from '../src/editor.js';

test('retain rejected draft and allow subsequent navigation', async () => {
  const editor=createEditor(), other=createEditor();
  editor.open('Shelf A');
  const save = Promise.withResolvers();
  let writes = 0;
  const result = editor.submit(() => save.promise);
  const opened = editor.open('Shelf B');
  const during = editor.read();
  const extra = editor.submit(() => writes++);
  assert.equal(other.open('Store'),true);
  assert.equal(await other.submit(() => {}),true);
  save.reject(Error('Label already in use'));
  assert.equal(await result,false);
  assert.equal(opened,false);
  assert.deepEqual(during,{label:'Shelf A',error:'',busy:true});
  assert.equal(await extra,false);
  assert.equal(writes,0);
  assert.deepEqual(editor.read(),{label:'Shelf A',error:'Label already in use',busy:false});
  assert.equal(await editor.submit(()=>{throw Error('Offline')}),false);
  assert.deepEqual(editor.read(),{label:'Shelf A',error:'Offline',busy:false});
  assert.equal(await editor.submit(label=>{
    assert.equal(label,'Shelf A');
    assert.equal(editor.read().error,'');
    assert.equal(editor.open('Shelf C'),false);
  }),true);
  assert.equal(editor.open('Shelf B'),true);
  assert.deepEqual(editor.read(),{label:'Shelf B',error:'',busy:false});
});
