import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { headlessEnv } from '../scripts/headless-env.mjs';
import { panelPage, ALL_PROVIDERS } from './helpers/chat-panel-fake.js';
import { inviteStage } from '../extension/chat-view.js';
let browser;
test.before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  headless: true, env: headlessEnv(), args: ['--no-sandbox'] }); });
test.after(()=>browser?.close());
const tab={tabId:7,origin:'https://shop.example'};
const req={requestId:'review-request',state:'pending',client:'Agent',origins:[tab.origin],mode:'full'};
const entry={id:'entry',kind:'click',cls:'purchase',label:'Continue',host:'shop.example',origin:tab.origin,total:'EUR 84.00'};
const bundle=entries=>({id:'review-bundle',version:1,tabId:7,entries});
async function load(t,worker={},extra={}){const p=await panelPage(browser,{providers:ALL_PROVIDERS,gecko:true,worker:{panelTab:tab,...worker},...extra},{width:320,height:720});t.after(()=>p.close());return p;}
test('review 1: old errors never replace a new approval and bundle decisions refresh state',async t=>{
 const p=await load(t,{requests:[req]});
 await p.evaluate(()=>{const send=chrome.runtime.sendMessage;chrome.runtime.sendMessage=async m=>m.type==='start'?{error:'Old refusal'}:send(m);});
 await p.getByRole('button',{name:'Use',exact:true}).click();
 await p.waitForFunction(()=>document.getElementById('strip-note').textContent.includes('Old refusal'));
 assert.match(await p.textContent('#strip-line'),/asks for Act/);
 await p.evaluate(b=>{__scenario.worker.requests=[];__scenario.worker.bundles=[b];},bundle([{...entry,total:null}]));
 await p.waitForFunction(()=>document.getElementById('strip-line').textContent.includes('Continue'));
 assert.doesNotMatch(await p.textContent('#panel-strip'),/Old refusal/);
 await p.evaluate(()=>{const send=chrome.runtime.sendMessage;chrome.runtime.sendMessage=async m=>{if(m.type==='bundle_decision'){__scenario.worker.bundles=[];return {};}return send(m);};});
 await p.getByRole('button',{name:'Approve once',exact:true}).click();
 await p.waitForFunction(()=>document.getElementById('strip-actions').children.length===0);
});
test('review 2: hidden bundle items and asks require Review and Deny',async t=>{
 for(const b of [bundle([entry,{...entry,id:'secret',cls:'secret'}]),bundle([entry,{...entry,id:'secret-second',cls:'secret'},entry]),{...bundle([]),ask:{origins:['https://one.example','https://two.example']}}]){
 const p=await load(t,{bundles:[b]});assert.equal(await p.getByRole('button',{name:/^Approve/}).count(),0);
 await p.getByRole('button',{name:'Review',exact:true}).click();
 assert.ok(await p.evaluate(()=>__sent.some(m=>m.type==='bundle_show')));
 }
});
test('review 2: single wording, fixed site and total are visible at 320px or approval requires Review',async t=>{
 let direct = 0;
 for(const e of [entry,{...entry,cls:null,total:null}, {...entry,cls:null,total:null,origin:'https://x.test',kind:'upload',file:{name:'report.pdf',size:1024}}, {...entry,cls:null,total:null,origin:'https://x.test',kind:'dialog'}, {...entry,frameOf:'https://parent.example'}]){
 const p=await load(t,{bundles:[bundle([e])]});
 const approve=p.getByRole('button',{name:'Approve once',exact:true});
 if(await approve.count()){
  direct++;
  const visible=await p.locator('#strip-line').evaluate(n=>[...n.children].map(e=>({text:e.textContent,fits:e.scrollWidth<=e.clientWidth,inside:e.getBoundingClientRect().right<=n.getBoundingClientRect().right})));
  assert.ok(visible.length);assert.ok(visible.every(e=>e.fits&&e.inside));
  if(e.total)assert.ok(visible.some(v=>v.text.includes(e.total)));
  if(e.kind==='upload')assert.match(await p.textContent('#strip-line'),/Upload report.pdf \(1 KB\) to/);
  if(e.kind==='dialog')assert.match(await p.textContent('#strip-line'),/Accept this page dialog\?/);
  if(e.frameOf)assert.match(await p.textContent('#strip-line'),/in a frame of/);
 }else assert.equal(await p.getByRole('button',{name:'Review',exact:true}).count(),1);
 }
 assert.ok(direct >= 2, 'exercise actual inline approval geometry');
});
test('a cut approval label requires Review; the same full label approves once at a wide width', async t => {
 const e = { ...entry, cls: 'delete', total: null, label: 'Delete all 4,512 customer records permanently' };
 const p = await load(t, { bundles: [bundle([e])] });
 assert.deepEqual(await p.locator('#strip-actions button').allTextContents(), ['Review', 'Deny']);
 await p.getByRole('button', { name: 'Review', exact: true }).click();
 assert.ok(await p.evaluate(() => __sent.some(m => m.type === 'bundle_show')));
 await p.setViewportSize({ width: 900, height: 720 });
 await p.getByRole('button', { name: 'Approve once', exact: true }).waitFor();
 assert.equal(await p.locator('.approval-label-short').textContent(), e.label);
 assert.equal(await p.locator('#strip-line').evaluate(n => [...n.children].every(e => e.scrollWidth <= e.clientWidth
   && e.getBoundingClientRect().right <= n.getBoundingClientRect().right)), true);
 await p.getByRole('button', { name: 'Approve once', exact: true }).click();
 assert.ok(await p.evaluate(() => __sent.some(m => m.type === 'bundle_decision' && m.decision === 'approve')));
 await p.setViewportSize({ width: 320, height: 720 });
 await p.getByRole('button', { name: 'Review', exact: true }).waitFor();
 assert.equal(await p.getByRole('button', { name: 'Approve once', exact: true }).count(), 0);
});
test('Test-site dialog acceptance always requires the full approval surface', async t => {
 const p = await load(t, { bundles: [bundle([{ ...entry, kind: 'dialog', cls: null, total: null, label: 'OK' }])] });
 for (const width of [320, 900]) {
  await p.setViewportSize({ width, height: 720 });
  assert.deepEqual(await p.locator('#strip-actions button').allTextContents(), ['Review', 'Deny']);
 }
});
test('review 3: multiple sites require Review instead of undisclosed Use or Act',async t=>{
 const p=await load(t,{requests:[{...req,origins:[tab.origin,'https://other.example']}]});
 assert.equal(await p.getByRole('button',{name:/^(Use|Act)/}).count(),0);
 assert.equal(await p.getByRole('button',{name:'Review',exact:true}).count(),1);
 assert.match(await p.textContent('#strip-line'),/\+1 site/);
});
const agent={sessionId:'ses_review',host:'claude',repo:'sample',wake:'claude-socket',ready:true};
test('review 4: a Page invite cannot silently shorten a long agent message',async t=>{
 const p=await load(t,{}, {agents:[agent],agentReads:{ses_review:{messages:[],readable:true}}});
 await p.click('#drawer-toggle');await p.click('.drawer-open[data-session-id=ses_review]');await p.selectOption('#page-level','full');await p.fill('#text','x'.repeat(501));await p.click('#send');
 await p.waitForFunction(()=>document.getElementById('composer-error').textContent.includes('500'));
 assert.equal(await p.evaluate(()=>__sent.some(m=>m.type==='invite')),false);
 await p.fill('#text','😀'.repeat(251));await p.click('#send');
 await p.waitForFunction(()=>document.getElementById('composer-error').textContent.includes('500'));
 assert.equal(await p.evaluate(()=>__sent.some(m=>m.type==='invite')),false);
 // Two lines are sent as one, not refused.
 await p.selectOption('#page-level','full');await p.fill('#text','first line\nsecond line');await p.click('#send');
 await p.waitForFunction(()=>__sent.some(m=>m.type==='invite'));
 assert.equal(await p.evaluate(()=>__sent.find(m=>m.type==='invite').text),'first line second line');
});
test('review 5: row refresh preserves the task field node and caret',async t=>{
 const p=await load(t,{}, {agents:[agent,{...agent,sessionId:'ses_other'}]});await p.click('#drawer-toggle');await p.fill('[data-invite-agent=ses_review] input','draft');
 await p.evaluate(()=>{window.savedField=document.querySelector('[data-invite-agent=ses_review] input');savedField.focus();savedField.setSelectionRange(2,2);__scenario.agents[0].lastActiveAt='2000-01-01';__scenario.worker.requests=[{requestId:'other',state:'active',lease:{tabId:7},owner:{sessionId:'ses_other'}}];});
 await p.waitForTimeout(300);
 assert.equal(await p.evaluate(()=>savedField===document.querySelector('[data-invite-agent=ses_review] input')&&document.activeElement===savedField&&savedField.selectionStart===2),true);
});
test('review 6: failed and unavailable wakes are not Queued',()=>{for(const state of ['failed','none'])assert.equal(inviteStage({state:'open',wake:{state}}),'Not sent: paste this line');});
test('review 7: superseding task is disclosed beside grant controls',async t=>{
 const active={requestId:'other-task',state:'active',lease:{tabId:8},origins:['https://other.example'],owner:agent};
 const p=await load(t,{requests:[req,active]});assert.match(await p.textContent('#strip-note'),/This will end Claude Code · sample's current tab task\./);
 await p.selectOption('#page-level','full');assert.match(await p.textContent('#page-hint'),/This will end Claude Code · sample's current tab task\./);
});

test('review 1: tab activation refreshes immediately instead of waiting for the poll',async t=>{
 const p=await load(t,{}, {pollMs:5000});await p.evaluate(()=>{__scenario.worker.panelTab={tabId:8,origin:'https://next.example'};__fake.activate();});
 await p.waitForFunction(()=>document.getElementById('strip-line').textContent.includes('next.example'),null,{timeout:1000});
});
test('review 3: Review opens the existing request card',async t=>{
 const p=await load(t,{requests:[{...req,origins:[tab.origin,'https://other.example']}]});await p.getByRole('button',{name:'Review',exact:true}).click();
 assert.equal(await p.evaluate(()=>__reviewOpened),true);
});
test('review 6: addressed failed wakes keep the copy line in both surfaces',async t=>{
 const invite={inviteId:'inv-review-copy',state:'open',session:agent,wake:{state:'failed'}};
 const r={...req,state:'active',lease:{tabId:7},invite};
 const p=await load(t,{requests:[r],session:{requestId:req.requestId,tabId:7,origin:tab.origin,status:'active',level:'full'}},{agents:[agent]});
 assert.match(await p.textContent('#strip-line'),/Not sent: paste this line/);
 assert.equal(await p.locator('.strip-phase').evaluate(n=>n.scrollWidth<=n.clientWidth),true);
 assert.match(await p.textContent('#strip-note'),/join FAI invite inv-review-copy/);
 await p.click('#drawer-toggle');assert.match(await p.textContent('[data-invite-status]'),/Not sent: paste this line/);
});

test('review 1: a changed bundle refreshes its description instead of showing the refusal',async t=>{
 const p=await load(t,{bundles:[bundle([{...entry,total:null}])]});
 await p.evaluate(()=>{const send=chrome.runtime.sendMessage;chrome.runtime.sendMessage=async m=>{
  if(m.type==='bundle_decision') {__scenario.worker.bundles[0].version++;__scenario.worker.bundles[0].entries[0].label='New credential';
   return {error:'Check the list again',code:'bundle_changed'};}
  return send(m);
 };});
 await p.getByRole('button',{name:'Approve once',exact:true}).click();
 await p.waitForFunction(()=>document.getElementById('strip-line').textContent.includes('New credential'));
 assert.doesNotMatch(await p.textContent('#strip-note'),/Check the list again/);
});


test('fractional label clipping requires Review even when integer widths match', async t => {
 const p = await load(t, { bundles: [bundle([{ ...entry, cls: null, total: null }])] });
 const width = await p.locator('.approval-label-short').evaluate(n => n.getBoundingClientRect().width);
 await p.addStyleTag({ content: `.approval-label-short { max-width: ${width - 0.03}px; }` });
 assert.equal(await p.locator('.approval-label-short').evaluate(n => n.scrollWidth === n.clientWidth), true);
 await p.evaluate(() => window.dispatchEvent(new Event('resize')));
 assert.deepEqual(await p.locator('#strip-actions button').allTextContents(), ['Review', 'Deny']);
});
