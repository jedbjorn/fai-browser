import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliCommand } from '../src/cli-command.js';
import { runInstall } from '../src/install.js';
import { waitForProfile } from '../src/launcher/launch.js';
import { offerFirefoxProfile } from '../src/launcher/offer.js';
const root = new URL('../', import.meta.url);
async function scratch(t) { const dir = await mkdtemp(join(tmpdir(), 'fai-review-')); t.after(() => rm(dir, {recursive:true,force:true})); return dir; }

test('review 1: CI release clones explicitly skip setup on both runs; Windows stays files-only', async () => {
 const ci = await readFile(new URL('.github/workflows/ci.yml', root), 'utf8');
 const step = ci.slice(ci.indexOf('      - name: Fresh clone'), ci.indexOf('      - name: Setup of this checkout'));
 assert.equal((step.match(/install.sh --yes --no-setup --dir/g) ?? []).length, 2);
 assert.equal(step.split("grep -Fq 'Done (--no-setup)'").length - 1, 2);
 assert.doesNotMatch(ci, /setup waits for a terminal|since setup refuses to run without one/);
 assert.equal((ci.match(/FAI_INSTALL_NO_SETUP: '1'/g) ?? []).length, 2);
});
async function frames(before, browserId, knownIds, samples) {
 let time=0; let last=[];
 return waitForProfile({status:async()=>({extension:{browsers: samples.length ? (last=samples.shift()) : last}})},
 {before,browserId,knownIds,timeoutMs:4,settleMs:1,now:()=>time,pause:async()=>{time++;}});
}
const everyday={id:'everyday',product:'firefox',connectedAt:'old',connectionId:'old'};
const fai={id:'fai',product:'firefox',connectedAt:'old',connectionId:'new'};
test('review 2: late everyday reconnect never replaces saved FAI id or a known everyday id', async()=>{
 assert.equal((await frames([], 'fai', ['everyday'], [[],[everyday]])).browserId,null);
 assert.equal((await frames([], null, ['everyday'], [[],[everyday]])).browserId,null);
 assert.equal((await frames([], null, ['everyday'], [[everyday],[everyday,fai]])).browserId,'fai');
 const ambiguous=await frames([], null, [], [[everyday],[everyday,fai]]);
 assert.equal(ambiguous.browserId,null); assert.equal(ambiguous.ambiguous,true);
});
test('review 7: per-connection identity detects a FAI reconnect inside disconnect grace',async()=>{
 assert.equal((await frames([{...fai,connectionId:'old'}], 'fai', ['fai'], [[fai]])).browserId,'fai');
 const bridge=await readFile(new URL('src/bridge.js',root),'utf8');
 assert.match(bridge,/connectionId: browser.connectionId/);
});
test('review 3: unsafe Windows registration refuses before writes or remove; add failure discloses removal',async t=>{
 const home=await scratch(t); const calls=[]; let out='';
 const deps={home,cwd:home,env:{},platform:'win32',claudePath:'C:\\bin\\claude.cmd',run:(...args)=>calls.push(args),stdout:{write:s=>out+=s},stderr:{write(){}}};
 assert.equal(await runInstall({host:'claude',scope:'user','always-load':true},deps),1);
 assert.deepEqual(calls,[]); assert.deepEqual(await import('node:fs/promises').then(fs=>fs.readdir(home)),[]);
 assert.match(out,/without --always-load/); assert.doesNotMatch(out,/2>\/dev\/null/);
 out='';
 assert.equal(await runInstall({host:'claude',scope:'user'},{...deps,claudePath:'/fake/claude',platform:'linux',run:(file,args)=>{if(args[1]==='add-json')throw Error('failed');}}),1);
 assert.match(out,/earlier.*removed/);
});
test('review 4 and 8: installer marker and Windows shell-compatible command hints',async t=>{
 const dir=await scratch(t); await writeFile(join(dir,'.fai-install'),'{}');
 assert.equal(cliCommand({root:dir,platform:'win32',env:{PATH:''}}),'fai-browser');
 assert.equal(cliCommand({root:'C:\\FAI',platform:'win32',env:{PATH:''}}),'node C:\\FAI\\src\\cli.js');
 assert.equal(cliCommand({root:'C:\\Ada\'s FAI',platform:'win32',env:{PATH:''}}),'node "C:\\Ada\'s FAI\\src\\cli.js"');
 const cli=await readFile(new URL('src/cli.js',root),'utf8'); assert.doesNotMatch(cli,/`fai-browser daemon status`/);
});
test('review 5: Chromium development docs use explicit native install',async()=>{
 const text=await readFile(new URL('docs/guide/install.md',root),'utf8');
 assert.match(text.slice(text.indexOf('## Chromium family')),/install-native --browser <name>/);
});
test('review 6: setup yes reaches the launcher and its menu decision',async()=>{
 const calls=[];
 await offerFirefoxProfile({yes:true,ask:async()=>{throw Error("yes must not ask");},log(){},find:()=>({chosen:{},sandboxed:[]}),start:async options=>calls.push(options)});
 assert.equal(calls[0].yes,true);
 const source=await readFile(new URL('src/launcher/launch.js',root),'utf8');assert.match(source,/options.desktop \|\| options.yes/);
 const setup=await readFile(new URL('scripts/setup.mjs',root),'utf8');assert.match(setup,/yes: flags.yes/);
});


test('review 3: failed add explicitly discloses a successful removal', async t => {
 const home=await scratch(t); let text='';
 const result=await runInstall({host:'claude',scope:'user'}, {home,cwd:home,env:{},claudePath:'/fake/claude',
 run:(file,args)=>{if(args[1]==='add-json') throw Error('failed');}, stdout:{write:s=>text+=s},stderr:{write(){}}});
 assert.equal(result,1); assert.match(text,/earlier entry was removed/);
});
