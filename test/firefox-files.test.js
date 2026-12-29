// Real Firefox, disposable HOME/profile and a local fixture server. The disposable add-on copy gets a test-only
// command transport; commands still pass through the shipped worker, page script and Firefox APIs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { buildFirefox, GECKO_ID } from '../scripts/build-firefox.mjs';
import { Marionette } from '../scripts/marionette.mjs';
import { PrintSpool } from '../src/print-spool.js';
import { finalizeDownload } from '../src/browser-files.js';
import { BrowserRuntime } from '../src/runtime.js';
import { FakeBridge } from './runtime-fixtures.js';
import { leanObserve } from '../src/result.js';
import { headlessEnv } from '../scripts/headless-env.mjs';

const FIREFOX = process.env.FIREFOX_PATH || 'firefox';
const hasFirefox = spawnSync(FIREFOX, ['--version'], { stdio: 'ignore', env: headlessEnv() }).status === 0;
const hasXvfb = spawnSync('Xvfb', ['-help'], { stdio: 'ignore' }).status === 0;
assert.ok(hasFirefox || process.env.FAI_REQUIRE_FIREFOX !== '1', 'Firefox is required');
const sleep = ms => new Promise(done => setTimeout(done, ms));

// A small original fixture, generated here so neither a protected document nor an external resource is fetched.
function fixturePDF() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R >>',
    '<< /Length 0 >>\nstream\n\nendstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((value, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${value}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += 'xref\n0 5\n0000000000 65535 f \n' + offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

async function setup(t, {silent=false} = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'fai-firefox-files-'));
  const home = join(scratch, 'home');
  const profile = join(scratch, 'profile');
  const addon = join(scratch, 'addon');
  let firefox, xvfb, marionette;
  const fileEnv={HOME:home,FAI_HOME:join(home,'fai'),XDG_CONFIG_HOME:join(home,'.config')};
  await mkdir(join(home,'Downloads'),{recursive:true});
  await mkdir(join(fileEnv.FAI_HOME,'print-spool'),{recursive:true});
  const spool=new PrintSpool(fileEnv);
  let sequence = 0;
  const queue = [];
  const results = new Map();
  const site = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/files-api') {
      let body='';for await(const chunk of req)body+=chunk;
      const {type,...message}=JSON.parse(body);
      let value={};
      if(type==='download_receipt')value=await finalizeDownload(message.item,fileEnv);
      else if(silent){
        value={silent:true};
        if(message.op==='begin')value.token=await spool.open('files-test',message.tab);
        if(message.op==='mark')spool.mark(message.token);
        if(message.op==='page')spool.pageTab=message.tab;
        if(message.op==='close' && spool.job?.token===message.token && !spool.job.marked)spool.job=null;
        await spool.tick();
        if(message.token && spool.completed?.token===message.token)value.saved=spool.completed.saved;
        value.saves=spool.records.map(({requestId,by,...item})=>({...item,...(by==='page'?{by}: {})}));
      }
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));
    } else if(req.url==='/pdf-attachment'){res.writeHead(200,{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="attached.pdf"'});res.end(fixturePDF());
    } else if (req.url === '/attachment') {
      res.writeHead(200,{'Content-Type':'text/csv','Content-Disposition':'attachment; filename="fixture.csv"'});
      res.end('fixture,bytes\n1,2\n');
    } else if (req.url === '/command') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(queue.shift() ?? null));
    } else if (req.url === '/result') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const value = JSON.parse(body);
      results.set(value.id, value);
      res.end('ok');
    } else if(req.url==='/frame'){res.setHeader('Content-Type','text/html');res.end('<!doctype html><h1>Frame print fixture</h1>');
    } else if (req.url === '/document.pdf') {
      res.setHeader('Content-Type', 'application/pdf');
      res.end(fixturePDF());
    } else {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>Print fixture</title><h1>Print fixture</h1>'
        + '<iframe src="/frame"></iframe><button onclick="setTimeout(()=>frames[0].print(),500)">Print frame</button><button onclick="window.print()">Print</button><a href="/document.pdf">PDF</a><a href="/attachment">Export</a><a href="/attachment" download>Get file</a><a href="/pdf-attachment">PDF export</a>'
        + '<button onclick="const a=document.createElement(\'a\');a.download=\'blob.txt\';a.href=window.URL.createObjectURL(new Blob([\'blob fixture\'],{type:\'text/plain\'}));a.click()">Blob export</button>'
        + (req.url==='/auto'?'<script>setTimeout(()=>window.print(),1000)</script>':''));
    }
  });
  t.after(async () => {
    try { await Promise.race([marionette?.send('Marionette:Quit', { flags: ['eForceQuit'] }), sleep(2000)]); } catch { /* already stopped */ }
    marionette?.close();
    spool.close();
    for (const child of [firefox, xvfb]) {
      if (!child || (child.exitCode !== null || child.signalCode !== null)) continue;
      child.kill('SIGTERM');
      await Promise.race([new Promise(done => child.once('exit', done)), sleep(3000)]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise(done => child.once('exit', done));
      }
    }
    site.closeAllConnections();
    await new Promise(done => site.close(done));
    await rm(scratch, { recursive: true, force: true });
  });
  await new Promise(done => site.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${site.address().port}`;
  await mkdir(profile, { recursive: true });
  await mkdir(home, { recursive: true });
  await buildFirefox({ out: addon });
  const manifestPath = join(addon, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.permissions = manifest.permissions.filter(p => p !== 'nativeMessaging');
  manifest.host_permissions = ['http://127.0.0.1/*'];
  manifest.background.scripts.push('files-test.js');
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(join(addon, 'files-test.js'), `
    send = async (type, body) => {
      if (type === 'validate') return {valid: true};
      if (['file_print','download_receipt'].includes(type)) return (await fetch('${origin}/files-api',{method:'POST',body:JSON.stringify({type,...body})})).json();
      if (type === 'result') await fetch('${origin}/result', {method:'POST', body:JSON.stringify(body)});
      return {};
    };
    const nativePDF = browser.tabs.saveAsPDF.bind(browser.tabs);
    browser.tabs.saveAsPDF = async settings => {
      try {
        const status = await nativePDF(settings);
        await fetch('${origin}/result', {method:'POST', body:JSON.stringify({id:'native-api',status})});
        return status;
      } catch (error) {
        await fetch('${origin}/result', {method:'POST', body:JSON.stringify({id:'native-api',error:String(error)})});
        throw error;
      }
    };
    requests = [{requestId:'files-test',state:'active', origins:['${origin}'], reason:'Save the fixture', mode:'full'}];
    let busy = false;
    setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const task = await (await fetch('${origin}/command')).json();
        if (!task) return;
        const tab = globalThis.pinnedPrintTab ? await browser.tabs.get(pinnedPrintTab) : (await browser.tabs.query({active:true, currentWindow:true}))[0];
        if (!session || session.tabId !== tab.id) session = {requestId:'files-test', leaseId:'files-lease', tabId:tab.id,
          homeTabId:tab.id, origin:'${origin}', origins:['${origin}'], level:'full', status:'active',
          tabs:[{id:'t1', tabId:tab.id}], reachable:[], tabMode:'single'};
        if (task.level) session.level = task.level;
        if(task.method==='test_other_window'){
          globalThis.pinnedPrintTab=tab.id;globalThis.otherPrintWindow=await browser.windows.create({url:'${origin}/other'});
          globalThis.realWindowUpdate=chrome.windows.update;chrome.windows.update=async()=>({});
          await browser.scripting.executeScript({target:{tabId:tab.id},func:()=>window.addEventListener('beforeprint',()=>document.documentElement.dataset.printed='yes')});
          await send('result',{id:task.id,result:{ok:true}});
        } else if(task.method==='test_restore_window'){
          const counts=await browser.scripting.executeScript({target:{tabId:tab.id},func:()=>document.documentElement.dataset.printed});
          chrome.windows.update=realWindowUpdate;await browser.windows.remove(otherPrintWindow.id);globalThis.pinnedPrintTab=null;
          await send('result',{id:task.id,result:{printed:counts[0].result}});
        } else if(task.method==='test_downloads'){await send('result',{id:task.id,result:await browser.downloads.search({})});} else if(task.method==='test_permission') {
          await browser.permissions.remove({permissions:['downloads']});
          await send('result',{id:task.id,result:{ok:true}});
        } else if (task.method === 'test_status') {
          await setStatus(task.args.status);
          requests[0].state = task.args.status;
          await chrome.storage.session.set({requests:requestsView()});
          await send('result', {id:task.id, result:sessionView()});
        } else if (task.method === 'state') {
          await send('result', {id:task.id, result:sessionView()});
        } else await handleCommand({version:3, id:task.id, method:task.method, deadline:Date.now()+task.budget,
          lease:{id:session.leaseId,tabId:session.homeTabId}, allowedOrigins:['${origin}'],
          args:{level:session.level, ...task.args}});
      } catch (error) {
        await fetch('${origin}/result', {method:'POST', body:JSON.stringify({id:'harness-error',error:String(error)})});
      } finally {busy = false;}
    }, 30);
  `);
  const listener = net.createServer();
  await new Promise(done => listener.listen(0, '127.0.0.1', done));
  const port = listener.address().port;
  await new Promise(done => listener.close(done));
  await writeFile(join(profile, 'user.js'), Object.entries({
    'marionette.port': port, 'browser.shell.checkDefaultBrowser': false,
    'browser.aboutwelcome.enabled': false, 'browser.startup.homepage_override.mstone': 'ignore',
    'browser.startup.page': 0, 'browser.newtabpage.enabled': false,
    'datareporting.policy.dataSubmissionEnabled': false, 'app.update.disabledForTesting': true,
    'network.captive-portal-service.enabled': false, 'network.connectivity-service.enabled': false,
    'print_printer': 'Mozilla Save to PDF',
    'browser.download.useDownloadDir':true,'browser.download.folderList':2,'browser.download.dir':join(home,'Downloads'),
    ...(silent?{'print.always_print_silent':true,'print.printer_Mozilla_Save_to_PDF.print_to_file':true,
      'print.printer_Mozilla_Save_to_PDF.print_to_filename':spool.path}:{}),
  }).map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`).join('\n'));
  const env = { ...headlessEnv(), HOME: home, FAI_HOME: join(home, 'fai'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'),
    CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_HOME: join(home, 'codex'),
    OPENCODE_CONFIG_DIR: join(home, 'opencode'), PI_CODING_AGENT_DIR: join(home, 'pi'),
    CUPS_SERVER: '127.0.0.1:9', GTK_PRINT_BACKENDS: 'file', MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1',
    MOZ_CRASHREPORTER_DISABLE: '1' };
  delete env.PRINTER;
  delete env.LPDEST;
  if (hasXvfb) {
    xvfb = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1200x900x24', '-nolisten', 'tcp'],
      { stdio: ['ignore', 'pipe', 'ignore'], env });
    delete env.MOZ_HEADLESS;
    env.DISPLAY = `:${await new Promise((done, reject) => {
      xvfb.stdout.once('data', data => done(String(data).trim()));
      xvfb.once('error', reject);
      xvfb.once('exit', code => reject(new Error('Xvfb exited: ' + code)));
    })}`;
  }
  firefox = spawn(FIREFOX, [...(hasXvfb ? [] : ['-headless']), '-no-remote', '-profile', profile, '-marionette', 'about:blank'],
    { env, stdio: ['ignore', 'ignore', 'ignore'] });
  marionette = await Marionette.connect(port, { timeoutMs: 60_000 });
  await marionette.newSession();
  await marionette.installAddon(addon);
  await marionette.navigate(origin + '/');
  const chrome = async (script, args = [], options = {}) => {
    await marionette.setContext('chrome');
    try { return await marionette.execute(script, args, options); }
    finally { await marionette.setContext('content'); }
  };
  // There must be no usable system printer, even for the ordinary print-dialog test.
  const printers = await chrome(`const done=arguments[arguments.length-1];
    Cc['@mozilla.org/gfx/printerlist;1'].getService(Ci.nsIPrinterList).printers.then(p=>done(p.map(x=>x.name)));`, [], { async: true });
  assert.deepEqual(printers, []);
  const command = async (method, args = {}, { level = 'full', budget = 8000 } = {}) => {
    const id = 'files-' + ++sequence;
    queue.push({ id, method, args, level, budget });
    const deadline = Date.now() + budget + 4000;
    while (!results.has(id)) {
      assert.equal(results.has('harness-error'), false, JSON.stringify(results.get('harness-error')));
      if (Date.now() > deadline) throw new Error('No result for ' + method);
      await sleep(30);
    }
    return results.get(id);
  };
  return { command, chrome, marionette, scratch, origin, nativeResult: () => results.get('native-api'), spool, home };
}

// Grants the optional downloads permission through Firefox's permission store, as its own prompt does on Allow. The
// prompt itself is exercised by receiptPermission below; tests that only need the permission use this.
const nativePrompt = process.env.FAI_NATIVE_PROMPT === '1';

async function grantReceipts(ctx) {
  const granted = await ctx.chrome(`const { ExtensionPermissions } = ChromeUtils.importESModule('resource://gre/modules/ExtensionPermissions.sys.mjs');
    const extension = WebExtensionPolicy.getByID(${JSON.stringify(GECKO_ID)})?.extension;
    return ExtensionPermissions.add(${JSON.stringify(GECKO_ID)}, { permissions: ['downloads'], origins: [] }, extension).then(() => true);`);
  assert.equal(granted, true);
}

// Clicks "Download receipts: Allow" in the real toolbar popup and answers Firefox's own permission prompt.
async function receiptPermission(ctx, allow) {
  // The popup closes when it loses focus and its document takes a moment to load: open it whenever it is not there,
  // and touch nothing until its own elements exist.
  const open = () => ctx.chrome(`if (document.querySelector('browser[webextension-view-type="popup"]')) return false;
    const { ExtensionParent } = ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs');
    const extension = WebExtensionPolicy.getByID(${JSON.stringify(GECKO_ID)})?.extension;
    ExtensionParent.apiManager.global.browserActionFor(extension).triggerAction(window); return true;`);
  const click = 'const d = content.document, a = d.getElementById("advanced"), b = d.getElementById("download-receipts");'
    + ' if (a && b && d.readyState === "complete" && !b.disabled && !content.receiptClicked) { a.open = true; content.receiptClicked = true;'
    + ' const h = content.windowUtils.setHandlingUserInput(true); try { b.click(); } finally { h.destruct(); } }';
  let answered = false;
  // Up to 20 s: the popup and Firefox's prompt take several seconds to appear on a loaded runner.
  for (let i = 0; i < 400 && !answered; i++) {
    if (i % 20 === 0) await open();
    await ctx.chrome(`const b = document.querySelector('browser[webextension-view-type="popup"]');
      b?.messageManager?.loadFrameScript('data:,' + encodeURIComponent(arguments[0]), false); return true;`, [click]);
    answered = await ctx.chrome(`const n = PopupNotifications.getNotification('addon-webext-permissions'); if (!n) return false;
      (arguments[0] ? n.mainAction : n.secondaryActions[0]).callback({ source: 'button' }); PopupNotifications.remove(n); return true;`, [allow]);
    if (!answered) await sleep(50);
  }
  assert.equal(answered, true, JSON.stringify(await ctx.chrome(`return Services.console.getMessageArray().map(e => e.message).filter(v => /download|popup|TypeError|SyntaxError/.test(v)).slice(-8);`)));
  assert.equal((await ctx.command('state')).result.level, 'full');
  await ctx.chrome(`document.querySelector('browser[webextension-view-type="popup"]')?.closest('panel')?.hidePopup(); return true;`);
}

test('Firefox: native PDF saves and honest print results from the shipped worker', { skip: !hasFirefox, timeout: 90_000 }, async t => {
  const ctx = await setup(t);
  await t.test('without the receipt permission an export is unseen and Act is unchanged; then it is allowed', {skip:!hasXvfb}, async()=>{
    await ctx.command('observe');
    // Opt-in (FAI_NATIVE_PROMPT=1): declining and allowing through Firefox's own prompt drives the toolbar popup
    // through browser internals, which suits a known local desktop and not every hosted runner. Without it the
    // permission is simply absent here, then granted through Firefox's permission store.
    if (nativePrompt) await receiptPermission(ctx,false);
    const observed=await ctx.command('observe');const control=observed.result.controls.find(c=>c.label==='Get file');
    const unseen=await ctx.command('execute',{action:{type:'click',target:control.id},expectedRevision:observed.result.revision});
    assert.equal(unseen.result.downloads[0].state,'unseen');assert.equal(unseen.result.saved,undefined);
    assert.equal((await ctx.command('state')).result.level,'full');
    if (nativePrompt) await receiptPermission(ctx,true); else await grantReceipts(ctx);
  });
  await t.test('an attachment returns a receipt whose path exists and bytes match',{skip:!hasXvfb},async()=>{
    const observed=await ctx.command('observe');const control=observed.result.controls.find(c=>c.label==='Export');
    const saved=await ctx.command('execute',{action:{type:'click',target:control.id},expectedRevision:observed.result.revision});
    assert.equal(saved.error,undefined,JSON.stringify(saved));
    assert.equal(await readFile(saved.result.saved[0].path,'utf8'),'fixture,bytes\n1,2\n');
  });
  await t.test('a PDF tab names the address and Act, without an origin-change pause', async () => {
    await ctx.marionette.navigate(ctx.origin + '/document.pdf');
    const observed = await ctx.command('observe', {}, { level: 'read-only' });
    assert.equal(observed.error, undefined, JSON.stringify(observed));
    assert.equal(observed.result.pdf, true);
    assert.equal(observed.result.url, ctx.origin + '/document.pdf');
    assert.match(observed.result.text, /PDF/);
    assert.match(observed.result.text, /Ask the user for Act/);
    assert.equal((await ctx.command('state')).result.status, 'active');
    await ctx.marionette.navigate(ctx.origin + '/');
  });
  await t.test('the native PDF action writes a valid PDF to the picker choice and returns no path', async () => {
    const destination = join(ctx.scratch, 'user-choice.pdf');
    // Replace only the OS picker in this disposable browser. tabs.saveAsPDF and Firefox's PDF renderer are real.
    await ctx.chrome(`const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
      const cid = Services.uuid.generateUUID();
      const factory = { QueryInterface: ChromeUtils.generateQI(['nsIFactory']) };
      const path = arguments[0];
      // The factory closes over the isolated destination; a web page has no access to the mock or its path.
      factory.createInstance = () => ({ QueryInterface: ChromeUtils.generateQI(['nsIFilePicker']),
        init() {}, appendFilter() {}, appendFilters() {}, open(callback) {
          this.file = Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile); this.file.initWithPath(path);
          callback.done(Ci.nsIFilePicker.returnOK);
        } });
      registrar.registerFactory(cid, 'FAI test picker', '@mozilla.org/filepicker;1', factory);
      window.faiFilesPicker = { registrar, cid, factory };
      return true;`, [destination]);
    try {
      const observed = await ctx.command('observe');
      assert.equal(observed.result.canSavePDF, true);
      const result = await ctx.command('execute', { action: { type: 'save_page_pdf' }, expectedRevision: observed.result.revision });
      assert.equal(result.error, undefined, JSON.stringify(result));
      assert.equal(result.result.save.state, 'saved', JSON.stringify(ctx.nativeResult()));
      assert.equal(result.result.saved[0].path, undefined);
      assert.equal(result.result.saved[0].userChosen, true);
      assert.equal(result.result.saved[0].bytes, null);
      const bytes = await readFile(destination);
      assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
      assert.match(bytes.subarray(-128).toString(), /%%EOF\s*$/);
      const state = (await ctx.command('state')).result;
      assert.equal(state.saves.length, hasXvfb?2:1);
      assert.deepEqual(Object.keys(state.saves[0]).sort(), ['at', 'bytes', 'id', 'kind', 'mime', 'name']);
    } finally {
      await ctx.chrome(`const p = window.faiFilesPicker; p.registrar.unregisterFactory(p.cid, p.factory);
        delete window.faiFilesPicker; return true;`);
    }
  });
  await t.test('the toolbar task card shows the saved PDF in one compact line', { skip: !hasXvfb }, async () => {
    await ctx.chrome(`const { ExtensionParent } = ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs');
      const extension = WebExtensionPolicy.getByID(${JSON.stringify(GECKO_ID)})?.extension;
      ExtensionParent.apiManager.global.browserActionFor(extension).triggerAction(window);
      return true;`);
    const readLines = async () => {
      let lines = null;
      for (let i = 0; i < 50 && !lines; i++) {
        lines = await ctx.chrome(`const done = arguments[arguments.length - 1];
          const b = document.querySelector('browser[webextension-view-type="popup"]');
          if (!b) { done(null); return; }
          const mm = b.messageManager;
          const listener = message => { mm.removeMessageListener('fai-files-popup-lines', listener); done(message.data); };
          mm.addMessageListener('fai-files-popup-lines', listener);
          mm.loadFrameScript('data:,' + encodeURIComponent(
            'sendAsyncMessage("fai-files-popup-lines", Array.from(content.document.querySelectorAll(".task-save"), e => ({text:e.textContent,whiteSpace:content.getComputedStyle(e).whiteSpace})))'
          ), false);`, [], { async: true });
        if (!lines?.length) { lines = null; await sleep(100); }
      }
      return lines;
    };
    const lines = await readLines();
    assert.equal(lines?.length, 2);
    assert.equal(lines[0].text, 'Saved PDF (user-chosen name) · size unknown');
    assert.equal(lines[0].whiteSpace, 'nowrap');
    await ctx.command('test_status', {status:'paused'});
    const paused = await readLines();
    assert.equal(paused?.length, 2, 'save history remains visible when this task is paused');
    assert.equal(paused[0].text, lines[0].text);
    await ctx.command('test_status', {status:'active'});
    await ctx.chrome(`document.querySelector('browser[webextension-view-type="popup"]')?.closest('panel')?.hidePopup(); return true;`);
  });
  await t.test('a site Print button reports print_dialog while the dialog remains open', { skip: !hasXvfb }, async () => {
    const observed = await ctx.command('observe');
    assert.equal(observed.error, undefined);
    const control = observed.result.controls.find(c => c.label === 'Print');
    assert.ok(control);
    const result = await ctx.command('execute', { action: { type: 'click', target: control.id },
      expectedRevision: observed.result.revision });
    assert.equal(result.error?.code, 'print_dialog', JSON.stringify(result));
    assert.equal((await ctx.command('state')).result.status, 'active');
    const dialogs = await ctx.chrome(`return gBrowser.getTabDialogBox(gBrowser.selectedBrowser).getTabDialogManager().dialogs.map(d=>d._openedURL);`);
    assert.ok(dialogs.some(url => /print/.test(url)), JSON.stringify(dialogs));
  });
});


test('Firefox: silent FAI printing produces unique PDFs and page prints get no agent receipt',{skip:!hasFirefox,timeout:90000},async t=>{
 const ctx=await setup(t,{silent:true});
 const validate=async receipt=>{const bytes=await readFile(receipt.path);assert.equal(bytes.subarray(0,5).toString(),'%PDF-');assert.match(bytes.subarray(-128).toString(),/%%EOF\s*$/);};
 const paths=[];
 for(const type of ['click','save_page_pdf','save_page_pdf']){
   const observed=await ctx.command('observe');const control=observed.result.controls.find(c=>c.label==='Print');
   const result=await ctx.command('execute',{action:type==='click'?{type,target:control.id}:{type},expectedRevision:observed.result.revision},{budget:15000});
   assert.equal(result.error,undefined,JSON.stringify(result));assert.ok(result.result.saved?.length,JSON.stringify(result));
   await validate(result.result.saved[0]);paths.push(result.result.saved[0].path);
 }
 assert.equal(new Set(paths).size,3);
 await t.test('silent PDF targets the leased tab with a different top window and refused focus',async()=>{
   const observed=await ctx.command('observe');await ctx.command('test_other_window');
   const result=await ctx.command('execute',{action:{type:'save_page_pdf'},expectedRevision:observed.result.revision},{budget:15000});
   assert.equal(result.error,undefined,JSON.stringify(result));await validate(result.result.saved[0]);
   const restored=await ctx.command('test_restore_window');assert.equal(restored.result.printed,'yes');
 });
 await t.test('a delayed same-origin frame print has an attributable receipt',async()=>{
   const observed=await ctx.command('observe');const control=observed.result.controls.find(c=>c.label==='Print frame');
   const result=await ctx.command('execute',{action:{type:'click',target:control.id},expectedRevision:observed.result.revision},{budget:15000});
   assert.equal(result.error,undefined,JSON.stringify(result));assert.ok(result.result.saved?.length,JSON.stringify(result));await validate(result.result.saved[0]);
 });
 await t.test('late PDF completion crosses runtime observe and leanObserve',async()=>{
   ctx.spool.stableMs=2000;const observed=await ctx.command('observe');
   const pending=await ctx.command('execute',{action:{type:'save_page_pdf'},expectedRevision:observed.result.revision},{budget:1200});
   assert.equal(pending.result.save.state,'pending');await sleep(2400);
   const bridge=new FakeBridge();bridge.observe=async()=>{const result=await ctx.command('observe');assert.equal(result.error,undefined);return result.result;};
   const runtime=new BrowserRuntime({bridge});const response=await runtime.observe({mode:'full',capture:'none'});
   const lean=leanObserve({...response,page:response.observation});assert.ok(lean.saved?.length);await validate(lean.saved[0]);ctx.spool.stableMs=200;
 });
 await ctx.marionette.navigate(ctx.origin+'/auto');await ctx.command('observe',{}, {level:'read-only'});
 await sleep(1800);await ctx.spool.tick();await ctx.spool.tick();
 const observed=await ctx.command('observe',{}, {level:'read-only'});
 assert.equal(observed.result.saved,undefined);assert.ok(observed.result.warnings.includes('page_print_saved'));
 assert.equal(observed.result.saves[0].by,'page');assert.equal(observed.result.saves[0].path,undefined);
});


test('Firefox: blob and PDF attachment receipts',{skip:!hasFirefox || !hasXvfb,timeout:90000},async t=>{
 const ctx=await setup(t);
 // Grant the optional permission in this disposable add-on through Firefox's permission store. The preceding
 // native UI test separately exercises refusal and explicit user approval.
 await grantReceipts(ctx);
 for(const label of ['Blob export','PDF export']){
   const observed=await ctx.command('observe');const c=observed.result.controls.find(c=>c.label===label);
   const result=await ctx.command('execute',{action:{type:'click',target:c.id},expectedRevision:observed.result.revision},{budget:15000});
   assert.ok(result.result?.saved?.length || result.saved?.length,JSON.stringify({result,downloads:(await ctx.command('test_downloads')).result}));
   const receipt=(result.result?.saved ?? result.saved)[0];const bytes=await readFile(receipt.path);
   assert.equal(Buffer.compare(bytes,label==='Blob export'?Buffer.from('blob fixture'):fixturePDF()),0);
   if(label==='PDF export')await ctx.marionette.navigate(ctx.origin+'/');
 }
});
