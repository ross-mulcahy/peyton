import test from 'node:test';
import assert from 'node:assert/strict';
import { openList } from '../src/list.js';

test('keep repeats and metadata through conversion and the next save', () => {
  const values = [' Filter ','Pump','Pump'];
  for (const fields of [{reminders:values},{items:values},{items:values, reminders:[...values]}]) {
    const input=Object.freeze({...fields,font:16});
    const result=openList(input);
    assert.deepEqual(result, {items:values,font:16});
    assert.notEqual(result,input);
    result.items.push('Fan');
    assert.equal(values.length,3);
  }
  assert.deepEqual(openList({reminders:[]}),{items:[]});
});
test('never silently replace ambiguous data', () => {
  for (const state of [null,{}, {items:[],reminders:['Fan']},{items:['x'],reminders:['y']},
    {items:[],reminders:null},{items:[undefined]},{items:['']},{reminders:'Fan'},{items:[17]}])
    assert.throws(()=>openList(state), TypeError);
});
