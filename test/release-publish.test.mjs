import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,mkdir,writeFile,readFile,rm,realpath}from'node:fs/promises';import{join}from'node:path';import{tmpdir}from'node:os';import{execFile}from'node:child_process';import{promisify}from'node:util';
import{publishRelease,publishable,sourceManifest,knownCredentialScan,repositoryChecks,publishTarget}from'../scripts/release-publish.mjs';
const exec=promisify(execFile);
async function fixture(t){const root=await realpath(await mkdtemp(join(tmpdir(),'peyton-release-')));t.after(()=>rm(root,{recursive:true,force:true}));for(const p of ['lib','public','scripts','skills','evals'])await mkdir(join(root,p));await writeFile(join(root,'package.json'),JSON.stringify({name:'peyton',version:'0.1.0'}));await writeFile(join(root,'server.mjs'),'// synthetic fixture');await writeFile(join(root,'README.md'),'Synthetic public source');await writeFile(join(root,'.gitignore'),'.cache/\ndata/\n.env\n');
 const git=(...args)=>exec('git',args,{cwd:root,env:{...process.env,GIT_AUTHOR_NAME:'Synthetic',GIT_AUTHOR_EMAIL:'synthetic@example.test',GIT_COMMITTER_NAME:'Synthetic',GIT_COMMITTER_EMAIL:'synthetic@example.test'}}).then(r=>r.stdout);
 await git('init','--initial-branch=main');await git('add','.');await git('commit','-m','Synthetic baseline');await git('remote','add','origin',publishTarget.remote);return{root,git,options:{root,verify:r=>repositoryChecks(r,{remoteCheck:false}),checks:async()=>{},scan:async()=>{},push:async()=>{},onStep:()=>{}}};}
test('publishing paths reject private, binary and generated state even when inside a source directory',()=>{
 for(const path of ['README.md','LICENSE','.env.example','scripts/release.mjs','docs/REQUIREMENTS.md','test/source.test.mjs'])assert.equal(publishable(path),true,path);
 for(const path of ['data/tickets.json','.env','.env.local','docs/secrets/key.json','public/screenshot.png','dist/Peyton.app','test/output.sqlite','private.txt'])assert.equal(publishable(path),false,path);
});
test('automatic publishing commits and pushes only after every gate succeeds',async t=>{
 const f=await fixture(t),order=[];await writeFile(join(f.root,'README.md'),'Checked updated public source');const before=(await f.git('rev-parse','HEAD')).trim();
 const report=await publishRelease({...f.options,checks:async()=>order.push('checks'),scan:async()=>order.push('scan'),push:async({root,commit})=>{order.push('push');assert.notEqual(commit,before);assert.equal((await f.git('status','--porcelain')).trim(),'');}});
 assert.deepEqual(order,['checks','scan','push']);assert.equal(report.status,'pushed');assert.match((await f.git('log','-1','--format=%s')).trim(),/^Release Peyton/);
});
test('failed checks never stage, commit or push source',async t=>{
 const f=await fixture(t),before=await f.git('rev-parse','HEAD');await writeFile(join(f.root,'README.md'),'Unpublished changes');let pushed=false;
 await assert.rejects(publishRelease({...f.options,checks:async()=>{throw Error('Synthetic test failure');},push:async()=>pushed=true}),/test failure/);
 assert.equal(await f.git('rev-parse','HEAD'),before);assert.equal((await f.git('diff','--cached','--name-only')).trim(),'');assert.equal(pushed,false);
});
test('secret scan failures unstage only owned changes and never create a commit',async t=>{
 const f=await fixture(t),before=await f.git('rev-parse','HEAD');await writeFile(join(f.root,'README.md'),'Pending source');
 await assert.rejects(publishRelease({...f.options,scan:async()=>{throw Error('Synthetic secret finding');}}),/secret finding/);assert.equal(await f.git('rev-parse','HEAD'),before);assert.equal((await f.git('diff','--cached','--name-only')).trim(),'');assert.equal(await readFile(join(f.root,'README.md'),'utf8'),'Pending source');
});
test('source changes during validation invalidate all gates; pre-staged work is preserved',async t=>{
 const f=await fixture(t);await assert.rejects(publishRelease({...f.options,checks:async()=>writeFile(join(f.root,'README.md'),'Changed during checks')}),/Source changed/);
 await f.git('add','README.md');await assert.rejects(publishRelease(f.options),/already has staged/);assert.equal((await f.git('diff','--cached','--name-only')).trim(),'README.md');
});
test('wrong remotes, feature branches, unsafe files and index changes cannot publish',async t=>{
 const f=await fixture(t);await f.git('remote','set-url','origin','https://github.com/example/wrong.git');await assert.rejects(publishRelease(f.options),/Origin must/);await f.git('remote','set-url','origin',publishTarget.remote);await f.git('checkout','-b','feature');await assert.rejects(publishRelease(f.options),/requires main/);await f.git('checkout','main');await writeFile(join(f.root,'private.txt'),'Private notes');await assert.rejects(sourceManifest(f.root),/Refusing unexpected/);
});
test('known credential comparisons cover current source and values removed in past commits without leaking them',async t=>{
 const f=await fixture(t),secret='synthetic'.repeat(4);await writeFile(join(f.root,'.env'),'CONTEXT7_API_KEY='+secret);await writeFile(join(f.root,'README.md'),'Removed credential '+secret);await f.git('add','README.md');await f.git('commit','-m','Synthetic historical finding');await writeFile(join(f.root,'README.md'),'Clean current source');
 await assert.rejects(knownCredentialScan(f.root,await sourceManifest(f.root)),error=>error.message.includes('Git history')&&!error.message.includes(secret));
});
test('network failure leaves a checked local commit ready for retry without rewriting history',async t=>{
 const f=await fixture(t),before=await f.git('rev-parse','HEAD');await writeFile(join(f.root,'README.md'),'Checked release');await assert.rejects(publishRelease({...f.options,push:async()=>{throw Error('Synthetic network error');}}),/network error/);assert.notEqual(await f.git('rev-parse','HEAD'),before);assert.equal((await f.git('status','--porcelain')).trim(),'');
 const committed=await f.git('rev-parse','HEAD');await publishRelease(f.options);assert.equal(await f.git('rev-parse','HEAD'),committed);
});
