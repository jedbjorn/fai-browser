import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source = await readFile(new URL('../extension/downloads.js',import.meta.url),'utf8');
function fixture(items=[], allowed=true) {
  let control={id:'1',label:'Export',href:'https://fixture.test/file'};
  const state={requestId:'r',leaseId:'l'}; const records=new Map(); let checks=0;
  const context=vm.createContext({Date,Promise,Infinity,setTimeout,URL,
    commandCapabilities:()=>[],sessionSites:()=>[],minLevel:a=>a,cleanLevel:a=>a,grantedLevel:()=> 'full',session:state,taskSaves:records,mergeTaskSaves:(id,items)=>{records.set(id,items);return items;},
    assertTab:async()=>({id:1,url:'https://fixture.test/page'}),
    observePage:async()=>({controls:[control]}),
    delay:async ms=>new Promise(done=>setTimeout(done,ms)),send:async()=>{checks++;return {path:'/isolated/file'};},
    chrome:{tabs:{query:async()=>[{id:1,url:'https://fixture.test/page'}]},permissions:{contains:async()=>allowed},downloads:{search:async q=>q.id?items.filter(i=>i.id===q.id):items},storage:{session:{set:async()=>{}}}}});
  vm.runInContext(source,context);return {setControl:value=>{control=value;},api:context.faiDownloads,records,get checks(){return checks;}};
}
const command=()=>({args:{level:'full',action:{type:'click',target:'1'}},deadline:Date.now()+100});
const item=(id,extra={})=>({id,startTime:new Date(Date.now()+1).toISOString(),url:'https://fixture.test/file',filename:'/isolated/file',fileSize:3,mime:'text/plain',state:'complete',...extra});
test('attribution requires time and exact URL or referrer, including blob exports',()=>{
 const {api}=fixture();const w={start:10,end:20,page:'https://fixture.test/page',url:'https://fixture.test/file'};
 assert.equal(api.matches({startTime:new Date(15).toISOString(),url:w.url},w),true);
 assert.equal(api.matches({startTime:new Date(15).toISOString(),url:'blob:fixture',referrer:w.page},w),true);
 assert.equal(api.matches({startTime:new Date(9).toISOString(),url:w.url},w),false);
 assert.equal(api.matches({startTime:new Date(15).toISOString(),url:'https://else.test/file'},w),false);
});
test('permission decline does not stop the act and names an unseen download',async()=>{
 const f=fixture([],false);let ran=false;const result=await f.api.run(command(),async()=>{ran=true;return {};});
 assert.equal(ran,true);assert.equal(result.downloads[0].state,'unseen');assert.equal(f.checks,0);
});
test('ambiguity withholds every path; failures and pending downloads are distinct',async()=>{
 for(const state of ['complete','interrupted','in_progress']) {
 const items=[];const f=fixture(items);const result=await f.api.run(command(),async()=>{items.push(item(1,{startTime:new Date().toISOString(),state}),item(2,{startTime:new Date().toISOString(),state}));return {};});
 assert.equal(f.checks,0);
 if(state==='complete') {assert.equal(result.saved,undefined);assert.equal(result.downloads[0].state,'ambiguous');}
 else assert.equal(result.downloads[0].state,state==='interrupted'?'failed':'pending');
 }
 const items=[];const f=fixture(items);
 const cancelled=await f.api.run(command(),async()=>{items.push(item(4,{startTime:new Date().toISOString(),state:'interrupted',error:'USER_CANCELED'}));return {};});
 assert.equal(cancelled.downloads[0].state,'cancelled');assert.equal(f.checks,0);
});

test('lower-level actions get no receipt for browser-owned downloads',async()=>{
 const items=[];const f=fixture(items);const action=command();action.args.level='reversible';
 const result=await f.api.run(action,async()=>{items.push(item(5,{startTime:new Date().toISOString()}));return {};});
 assert.equal(result.saved,undefined);assert.equal(result.downloads,undefined);assert.equal(f.checks,0);assert.equal(f.records.size,0);
});

test('automatic receipt permission asks once only with existing host access; refusal is stored only after the prompt',async()=>{
 const permissionSource=await readFile(new URL('../extension/download-permission.js',import.meta.url),'utf8');
 const asked=[],store={};let heldOrigins=['https://fixture.test/*'];
 const ctx=vm.createContext({Promise,chrome:{permissions:{getAll:async()=>({origins:heldOrigins,permissions:[]}),
   request:request=>{assert.notEqual(store.downloadReceiptsDeclined,true);asked.push(request);return Promise.resolve(false);}},
   storage:{local:{get:async()=>store,set:async values=>Object.assign(store,values)}}}});
 vm.runInContext(permissionSource.replaceAll('export ',''),ctx);await new Promise(done=>setTimeout(done,0));
 vm.runInContext("maybeDownloadReceipts('full',['https://missing.test/*'])",ctx);assert.equal(asked.length,0);
 vm.runInContext("maybeDownloadReceipts('full',['https://fixture.test/*'])",ctx);await new Promise(done=>setTimeout(done,0));
 assert.equal(asked.length,1);assert.deepEqual(JSON.parse(JSON.stringify(asked[0])),{permissions:['downloads']});
 vm.runInContext("maybeDownloadReceipts('full',['https://fixture.test/*'])",ctx);assert.equal(asked.length,1);
});

test('a completed download receipt survives a post-click tab pause',async()=>{
 const items=[];const f=fixture(items);const error=Object.assign(new Error('viewer opened'),{code:'child_tab'});
 await assert.rejects(f.api.run(command(),async()=>{items.push(item(9,{startTime:new Date().toISOString()}));throw error;}),failure=>{
   assert.equal(failure.saved[0].path,'/isolated/file');return true;
 });
});
test('late completion is request-owned and never repeats the act',async()=>{
 const items=[];const f=fixture(items);let calls=0;
 const result=await f.api.run(command(),async()=>{calls++;items.push(item(3,{state:'in_progress',startTime:new Date().toISOString()}));return {};});
 assert.equal(result.downloads[0].state,'pending');items[0].state='complete';await f.api.refresh();
 assert.equal(f.api.take('another'),undefined);assert.equal(f.api.take('r')[0].path,'/isolated/file');assert.equal(calls,1);
});

test('receipt collection defers only page-boundary pauses, never user stop',async()=>{
 const f=fixture();
 await f.api.run(command(),async()=>{
  assert.equal(f.api.deferStatus({reason:'child_tab',status:'paused'}),true);
  assert.equal(f.api.deferStatus({reason:'stopped',status:'stopped'}),false);return {};
 });await f.api.flush();assert.equal(f.api.deferStatus({reason:'child_tab'}),false);
});

test('referrers omit SPA fragments and another extension cannot supply an act receipt',()=>{
 const {api}=fixture();const w={start:10,end:20,page:'https://fixture.test/page#invoice',origin:'https://fixture.test',url:'https://fixture.test/file'};
 const base={startTime:new Date(15).toISOString(),url:'https://fixture.test/file',referrer:'https://fixture.test/page'};
 assert.equal(api.matches(base,w),true);
 assert.equal(api.matches({...base,byExtensionId:'another-extension'},w),false);
 assert.equal(api.matches({...base,referrer:'https://other.test/page'},w),false);
});

 test('ordinary Save clicks and export-labelled fills do not imply downloads',async()=>{
 for(const [type,label] of [['click','Save changes'],['fill','Export name']]){
 const f=fixture([],false);
 f.setControl({id:'1',label});const action=command();action.args.action.type=type;
 const result=await f.api.run(action,async()=>({}));assert.equal(result.downloads,undefined);
 }
 });
 test('an export waits for a delayed start, and observes one after the initial budget',async()=>{
 const items=[];const f=fixture(items);const action=command();action.deadline=Date.now()+1400;
 let timer;const result=await f.api.run(action,async()=>{timer=setTimeout(()=>items.push(item(11,{startTime:new Date().toISOString()})),100);return {};});clearTimeout(timer);
 assert.equal(result.saved?.length,1);
 const later=[];const g=fixture(later);const noTime=command();const waiting=await g.api.run(noTime,async()=>({}));
 assert.equal(waiting.downloads[0].state,'waiting');later.push(item(12,{startTime:new Date().toISOString()}));await g.api.refresh();
 assert.equal(g.api.take('r')[0].kind,'download');
 });

 test('transient approval windows never open receipt prompts',async()=>{
 const arm=await readFile(new URL('../extension/arm.js',import.meta.url),'utf8');assert.doesNotMatch(arm,/maybeDownloadReceipts/);
 });
