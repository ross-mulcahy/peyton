import test from 'node:test';
import assert from 'node:assert/strict';
import {verified} from '../src/verified.js';
test('an incorrect calculation escaped the builder checks',()=>{
 const desktop=Object.freeze({screen:'desktop',visible:true,before:'',after:'12 days'});
 const mobile=Object.freeze({...desktop,screen:'mobile',after:' 12  days '});
 assert.equal(verified('12 days',Object.freeze([mobile,desktop])),true);
 for(const patch of [{after:'112 days',passed:true},{before:'12 days'},{screen:'desktop'},{after:12},{before:null},{visible:1}]){
  assert.equal(verified('12 days',[desktop,{...mobile,...patch}]),false);
 }
 for(const bad of [false,null,{},[],[desktop],[desktop,null],[desktop,desktop,mobile]])assert.equal(verified('12 days',bad),false);
 for(const bad of [null,12,' '])assert.equal(verified(bad,[desktop,mobile]),false);
});
