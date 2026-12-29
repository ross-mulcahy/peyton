import test from 'node:test';
import assert from 'node:assert/strict';
import {receipt} from '../src/receipt.js';
test('worker report is independent of claims about implementation',()=>{
 const command='node --test';
 const recorded={command:"/bin/zsh -lc 'node --test'",exitCode:0};
 const entry=Object.freeze({command,exitCode:0,private:'omit'});
 const check=Object.freeze({tree:'v',passed:true});
 const build=Object.freeze({tree:'v',reported:Object.freeze([null,entry]),recorded:[recorded],summary:'omit'});
 assert.deepEqual(receipt(build,check),{command,exitCode:0});
 for(const patch of [{tree:'other'},{truncated:true},{recorded:null},{reported:[]},{reported:[recorded]},{reported:[{command,exitCode:'0'}]},{recorded:[{command:'echo node --test',exitCode:0}]},{recorded:[{command,exitCode:1}]}]){
   assert.equal(receipt({...build,...patch},check),null);
 }
 for(const bad of [null,undefined,{},false,{tree:'v',passed:1}])assert.equal(receipt(build,bad),null);
 const observed={...check,count:21};
 const counts={passed:21,failed:0};
 assert.deepEqual(receipt({...build,counts:{...counts,notes:'omit'}},observed),{command,exitCode:0,counts});
 for(const bad of [{passed:21},{passed:20,failed:0},{passed:21,failed:1},{passed:'21',failed:0}])
   assert.deepEqual(receipt({...build,counts:bad},observed),{command,exitCode:0});
 assert.equal(receipt(null,check),null);
 assert.equal(receipt({...build,tree:''},{...check,tree:''}),null);
});
