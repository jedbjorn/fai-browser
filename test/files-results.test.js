import test from 'node:test';
import assert from 'node:assert/strict';
import { outcomeFor, directNext } from '../src/result.js';
import { saveEvidence, saveHistory, pdfDialogReceipt } from '../src/saves.js';
import { agentResult } from '../src/result.js';
import { directText } from '../src/mcp.js';
import { BrowserRuntime } from '../src/runtime.js';
import { FakeBridge } from './runtime-fixtures.js';


test('print_dialog tells the agent about the native dialog and never suggests repeating Print', () => {
  const outcome = outcomeFor('print_dialog');
  assert.equal(outcome.status, 'needs_user');
  assert.match(outcome.message, /save a PDF/);
  assert.match(outcome.message, /do not click Print again/);
  const next = directNext({ ...outcome, code: 'print_dialog', needs: { who: 'user', message: outcome.message } });
  assert.equal(next.kind, 'relay');
  assert.match(next.text, /Relay needs.message/);
});


test('native PDF receipts and history discard paths, contents and arbitrary names', () => {
  const saved = { ...pdfDialogReceipt(), name: '../page text', path: '/unexpected/file.pdf', contents: 'unredacted' };
  assert.deepEqual(saveEvidence({ saved: [saved] }), { saved: [pdfDialogReceipt()] });
  const records = Array.from({ length: 25 }, (_, i) => ({ id: 's-' + i, at: '2026-01-01T00:00:00.000Z',
    kind: 'pdf', name: 'page text', bytes: null, mime: 'application/pdf', path: '/unexpected/file.pdf' }));
  const cleaned = saveHistory(records);
  assert.equal(cleaned.length, 20);
  assert.equal(cleaned[0].id, 's-0');
  assert.equal(cleaned[19].id, 's-19');
  assert.deepEqual(Object.keys(cleaned[0]).sort(), ['at', 'bytes', 'id', 'kind', 'mime', 'name']);
  assert.equal(cleaned[0].name, pdfDialogReceipt().name);
  assert.deepEqual(saveHistory([{ ...records[0], id: 'bad/page' }]), []);
});

for (const state of ['saved', 'pending', 'cancelled', 'failed']) {
  test(`native PDF ${state} survives runtime and lean act results without a screenshot or a second dispatch`, async () => {
    const bridge = new FakeBridge();
    const originalObserve = bridge.observe.bind(bridge);
    bridge.observe = async (...args) => ({ ...await originalObserve(...args), canSavePDF: true });
    let dispatches = 0;
    bridge.execute = async (action, _revision, options) => {
      assert.equal(typeof options.deadline, 'number');
      assert.ok(options.deadline <= Date.now() + 1200);
      dispatches++;
      assert.equal(action.type, 'save_page_pdf');
      return { observation: await bridge.observe(), settle: { reason: 'none' }, save: { state },
        ...(state === 'saved' ? { saved: [pdfDialogReceipt()] } : {}), screenshot: Promise.resolve(null) };
    };
    bridge.capture = async () => { assert.fail('native PDF must not capture a page under the save dialog'); };
    const runtime = new BrowserRuntime({ bridge });
    const observed = await runtime.observe({ mode: 'full', capture: 'last' });
    const action = observed.actions.find(a => a.type === 'save_page_pdf');
    assert.ok(action);
    const result = await runtime.act(action.id, { revision: observed.observation.revision, timeoutMs: 1200 });
    assert.equal(result.code, state === 'saved' ? 'step_complete' : 'save_' + state);
    assert.equal(result.save.state, state);
    const lean = agentResult(result);
    assert.equal(lean.save.state, state);
    const text = directText(lean);
    assert.match(text, new RegExp('save: pdf ' + state));
    if (state === 'saved') {
      assert.match(text, /saved:.*userChosen/);
      assert.doesNotMatch(text, /unexpected|contents|guessed/);
    }
    assert.equal(dispatches, 1);
    if (state === 'saved') assert.deepEqual(lean.saved, [pdfDialogReceipt()]);
    else assert.equal(lean.saved, undefined);
  });
}

test('pending silent rendering asks for observation, never for a nonexistent save dialog',async()=>{
 const bridge=new FakeBridge();const observe=bridge.observe.bind(bridge);
 bridge.observe=async(...args)=>({...await observe(...args),canSavePDF:true,silentPDF:true});
 bridge.execute=async()=>({observation:await bridge.observe(),settle:{reason:'none'},save:{state:'pending',silent:true},screenshot:Promise.resolve(null)});
 const runtime=new BrowserRuntime({bridge});const page=await runtime.observe({mode:'full',capture:'none'});
 const action=page.actions.find(a=>a.type==='save_page_pdf');assert.doesNotMatch(action.description,/dialog/);
 const result=await runtime.act(action.id,{revision:page.observation.revision});
 assert.equal(result.code,'print_pending');assert.equal(result.needs.who,'host');assert.doesNotMatch(result.needs.message,/dialog/);
});

 test('late save evidence survives runtime observe and leanObserve',async()=>{
 const {leanObserve}=await import('../src/result.js');const bridge=new FakeBridge();const observe=bridge.observe.bind(bridge);
 const saved={kind:'download',name:'late.csv',path:'/isolated/late.csv',bytes:3,mime:'text/csv'};
 const saves=[{id:'s-late',kind:'download',name:'late.csv',bytes:3,mime:'text/csv',at:'2026-01-01T00:00:00.000Z'}];
 bridge.observe=async(...args)=>({...await observe(...args),saved:[saved],saves,downloads:[{kind:'download',state:'pending',name:'next.csv'}],save:{kind:'pdf',state:'pending',silent:true}});
 const runtime=new BrowserRuntime({bridge});const response=await runtime.observe({mode:'full',capture:'none'});
 assert.deepEqual(response.observation.saved,[saved]);assert.deepEqual(response.observation.saves,saves);
 const lean=leanObserve({...response,page:response.observation});assert.deepEqual(lean.saved,[saved]);assert.equal(lean.downloads[0].state,'pending');assert.equal(lean.save.silent,true);
 });
