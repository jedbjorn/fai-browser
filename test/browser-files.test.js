import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveName, finalizeDownload } from '../src/browser-files.js';
import { saveEvidence } from '../src/saves.js';

test('download names reject separators, hidden names, controls, reserved names and mismatched PDF extensions', () => {
  assert.equal(saveName('../bad\\name.txt', 'application/pdf'), '_bad_name.pdf');
  assert.equal(saveName('CON'), 'file');
  assert.ok(saveName('x'.repeat(200), 'application/pdf').length <= 120);
  assert.equal(saveName('.a\n.csv'), 'a_.csv');
});
test('only a regular file in the expected folder is finalized, without overwriting', async t => {
  const home = await mkdtemp(join(tmpdir(), 'fai-downloads-'));
  t.after(() => rm(home, {recursive:true,force:true}));
  await mkdir(join(home, 'Downloads'));
  const env = {HOME:home, FAI_HOME:join(home,'fai'), XDG_CONFIG_HOME:join(home,'config')};
  const path = join(home, 'Downloads', '.export.txt');
  await writeFile(path, 'PDF fixture');
  await writeFile(join(home,'Downloads','export.pdf'),'existing');
  const saved = await finalizeDownload({filename:path,bytes:11,mime:'application/pdf'},env);
  assert.equal(saved.name,'.export.txt');assert.equal(saved.path,path);
  assert.equal(await readFile(saved.path,'utf8'),'PDF fixture');
  assert.equal(await readFile(join(home,'Downloads','export.pdf'),'utf8'),'existing');
  const outside = join(home,'outside'); await writeFile(outside,'x');
  assert.deepEqual(await finalizeDownload({filename:outside,bytes:1},env),{});
  assert.equal(await readFile(outside,'utf8'),'x');
  assert.equal(saveEvidence({saved:[{kind:'download',name:saved.name,path:saved.path,bytes:11,mime:'application/pdf',contents:'secret'}]}).saved[0].contents,undefined);
});

import { PrintSpool } from '../src/print-spool.js';
import { prepareProfile } from '../src/launcher/profile.js';
test('silent profile preferences are atomic and opt-out removes persisted silent values',async t=>{
 const home=await mkdtemp(join(tmpdir(),'fai-prefs-')); t.after(()=>rm(home,{recursive:true,force:true}));
 const profile=join(home,'profile'),spool=join(home,'print-spool','spool.pdf');
 await prepareProfile(profile,{spool});
 const prefs=await readFile(join(profile,'user.js'),'utf8');
 for(const name of ['print.always_print_silent','print_printer','print.printer_Mozilla_Save_to_PDF.print_to_file','print.printer_Mozilla_Save_to_PDF.print_to_filename'])assert.ok(prefs.includes(name));
 await writeFile(join(profile,'prefs.js'),prefs);
 await prepareProfile(profile);
 assert.equal((await readFile(join(profile,'user.js'),'utf8')).includes('always_print_silent'),false);
 assert.equal((await readFile(join(profile,'prefs.js'),'utf8')).includes('always_print_silent'),false);
});
test('spool accepts complete fresh files, serializes jobs, and saves unsolicited prints without an agent receipt',async t=>{
 const home=await mkdtemp(join(tmpdir(),'fai-spool-')); t.after(()=>rm(home,{recursive:true,force:true}));
 await mkdir(join(home,'Downloads'));await mkdir(join(home,'print-spool'));
 const spool=new PrintSpool({HOME:home,FAI_HOME:home},{stableMs:0});spool.close();
 const pdf='%PDF-1.4\nfixture\n%%EOF\n';
 for(let i=0;i<2;i++){
 const token=await spool.open('r',1);assert.ok(token);spool.mark(token);assert.equal(await spool.open('other',2),null);
 spool.mark(token);await writeFile(spool.path,pdf);await spool.tick();await spool.tick();
 assert.equal(await readFile(spool.completed.saved.path,'utf8'),pdf);
 }
 assert.equal(spool.records.length,2);
 const previous=spool.completed;
 await writeFile(spool.path,pdf);await spool.tick();await spool.tick();
 assert.equal(spool.records[0].by,'page');assert.equal(spool.completed,previous);
 spool.pageTab='known';await writeFile(spool.path,pdf);await spool.tick();await spool.tick();
 spool.pageTab='known';await writeFile(spool.path,pdf);await spool.tick();await spool.tick();assert.equal(spool.records.length,4);
});

import { createDaemon } from '../src/daemon.js';
import { createFakeHub } from './helpers/fake-hub.js';
import { launcherPaths } from '../src/launcher/dirs.js';
test('service enables silent printing only for the saved profile id and effective setting',async t=>{
 const home=await mkdtemp(join(tmpdir(),'fai-print-service-'));const env={...process.env,HOME:home,FAI_HOME:home};
 const hub=createFakeHub();const daemon=createDaemon({home,env,hub,port:0});
 t.after(async()=>{await daemon.close();await rm(home,{recursive:true,force:true});});await daemon.listen();
 const state=launcherPaths({env}).state;await mkdir(join(home,'browser'),{recursive:true});
 await writeFile(state,JSON.stringify({browserId:'profile',silentPrint:true}));
 assert.equal((await hub.emit({type:'file_print',browserId:'other',op:'poll'})).silent,false);
 assert.equal((await hub.emit({type:'file_print',browserId:'profile',op:'poll'})).silent,true);
 assert.equal((await hub.emit({type:'file_print',browserId:'profile',op:'begin'})).token,undefined);
 await writeFile(state,JSON.stringify({browserId:'profile',silentPrint:false}));
 assert.equal((await hub.emit({type:'file_print',browserId:'profile',op:'poll'})).silent,false);
});

test('missing platform Downloads uses FAI_HOME/downloads directly',async t=>{
 const home=await mkdtemp(join(tmpdir(),'fai-fallback-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const {faiDownloadFolder}=await import('../src/browser-files.js');
 assert.equal(await faiDownloadFolder({HOME:home,FAI_HOME:home,XDG_CONFIG_HOME:join(home,'config')}),join(home,'downloads'));
});

test('notification failure cannot lose a completed owned PDF receipt',async t=>{
 const home=await mkdtemp(join(tmpdir(),'fai-notify-'));t.after(()=>rm(home,{recursive:true,force:true}));
 await mkdir(join(home,'Downloads'));await mkdir(join(home,'print-spool'));
 const spool=new PrintSpool({HOME:home,FAI_HOME:home},{stableMs:0,onSave:async()=>{throw new Error('test disconnected');}});await spool.close();
 const token=await spool.open('r',1);spool.mark(token);await writeFile(spool.path,'%PDF-1.4\n%%EOF\n');await spool.tick();await spool.tick();
 assert.equal(spool.completed.token,token);assert.ok((await readFile(spool.completed.saved.path)).length>0);
});

test('a changing or incomplete spool is never accepted as a completed PDF',async t=>{
 const home=await mkdtemp(join(tmpdir(),'fai-partial-spool-'));t.after(()=>rm(home,{recursive:true,force:true}));
 await mkdir(join(home,'Downloads'));await mkdir(join(home,'print-spool'));
 const spool=new PrintSpool({HOME:home,FAI_HOME:home},{stableMs:60_000});await spool.close();
 const token=await spool.open('r',1);spool.mark(token);
 await writeFile(spool.path,'%PDF-1.4\n');await spool.tick();spool.last.at=0;await spool.tick();
 assert.equal(spool.records.length,0);
 await writeFile(spool.path,'%PDF-1.4\n%%EOF\n');await spool.tick();await spool.tick();
 assert.equal(spool.records.length,0);
 spool.last.at=0;await spool.tick();assert.equal(spool.completed.token,token);assert.equal(spool.records.length,1);
});

 test('lost and expired print jobs cannot own the next user print',async t=>{
 const home=await mkdtemp(join(tmpdir(),'fai-expired-'));t.after(()=>rm(home,{recursive:true,force:true}));
 await mkdir(join(home,'Downloads'));await mkdir(join(home,'print-spool'));
 const spool=new PrintSpool({HOME:home,FAI_HOME:home},{stableMs:0});await spool.close();
 const first=await spool.open('r',1);const second=await spool.open('r',1);assert.ok(second);assert.notEqual(first,second);
 spool.mark(second);spool.job.expires=0;await spool.tick();assert.equal(spool.job,null);
 await writeFile(spool.path,'%PDF-1.4\n%%EOF\n');await spool.tick();await spool.tick();
 assert.equal(spool.completed,undefined);assert.equal(spool.records[0].by,'page');
 await writeFile(spool.path,'%PDF-1.4\n');await spool.tick();spool.last.at=Date.now()-61000;await spool.tick();
 assert.ok(await spool.open('r',1));
 });

 test('download root symlinks resolve without renaming long Unicode files',async t=>{
 const {symlink}=await import('node:fs/promises');const {downloadsFolder}=await import('../src/browser-files.js');
 const home=await mkdtemp(join(tmpdir(),'fai-linked-'));t.after(()=>rm(home,{recursive:true,force:true}));
 // The resolved form of the folder: Windows temp paths come in a short form and macOS ones sit behind a symlink.
 const {realpath}=await import('node:fs/promises');await mkdir(join(home,'target'));const root=await realpath(join(home,'target'));
 await symlink(root,join(home,'Downloads'),process.platform==='win32'?'junction':'dir');
 const env={HOME:home,FAI_HOME:home,XDG_CONFIG_HOME:join(home,'config')};assert.equal(await downloadsFolder(env),root);
 const name='日'.repeat(46)+'.xlsx',path=join(root,name);await writeFile(path,'x');
 const receipt=await finalizeDownload({filename:path,bytes:1,mime:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'},env);
 assert.equal(receipt.name,name);assert.equal(receipt.path,path);assert.equal(await readFile(path,'utf8'),'x');
 assert.ok(saveName(name).endsWith('.xlsx'));assert.ok(Buffer.byteLength(saveName(name))<=120);
 });
 test('unknown user prints are not rate limited or assigned to the last task',async t=>{
 const home=await mkdtemp(join(tmpdir(),'fai-user-print-'));t.after(()=>rm(home,{recursive:true,force:true}));
 await mkdir(join(home,'Downloads'));await mkdir(join(home,'print-spool'));
 const spool=new PrintSpool({HOME:home,FAI_HOME:home},{stableMs:0});await spool.close();spool.pageTab=1;spool.pageRequestId='r';
 for(let i=0;i<3;i++){await writeFile(spool.path,'%PDF-1.4\n%%EOF\n');await spool.tick();await spool.tick();}
 assert.equal(spool.records.length,3);assert.equal(spool.records[0].requestId,undefined);assert.equal(spool.pageTab,undefined);
 });
 test('opting out preserves a different printer and custom headers',async t=>{
 const home=await mkdtemp(join(tmpdir(),'fai-user-prefs-'));t.after(()=>rm(home,{recursive:true,force:true}));
 await prepareProfile(home);const prefs='user_pref("print_printer", "User printer");\nuser_pref("print.print_headerleft", "User header");\n';
 await writeFile(join(home,'prefs.js'),prefs);await prepareProfile(home);assert.equal(await readFile(join(home,'prefs.js'),'utf8'),prefs);
 });

 test('connected profile spool authorization is cached rather than rereading launcher settings',async t=>{
 const home=await mkdtemp(join(tmpdir(),'fai-cached-print-'));const env={...process.env,HOME:home,FAI_HOME:home};
 const hub=createFakeHub();const records=[];hub.publishSaves=(...args)=>records.push(args);
 const daemon=createDaemon({home,env,hub,port:0});t.after(async()=>{await daemon.close();await rm(home,{recursive:true,force:true});});await daemon.listen();
 const state=launcherPaths({env}).state;await mkdir(join(home,'browser'),{recursive:true});await mkdir(join(home,'Downloads'));await mkdir(join(home,'print-spool'));
 await writeFile(state,JSON.stringify({browserId:'profile',silentPrint:true}));
 assert.equal((await hub.emit({type:'file_print',browserId:'profile',op:'poll'})).silent,true);
 await rm(state);await writeFile(join(home,'print-spool','spool.pdf'),'%PDF-1.4\n%%EOF\n');
 const until=Date.now()+2500;while(!records.length && Date.now()<until)await new Promise(done=>setTimeout(done,50));
 assert.equal(records.length,1);
 });
