// The actual Firefox sidebar, with a disposable HOME, daemon and profile: a native Use grant, then a page-only
// observation and screenshot while another request waits in the panel. No provider or live agent account is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildFirefox, GECKO_ID } from '../scripts/build-firefox.mjs';
import { headlessEnv } from '../scripts/headless-env.mjs';
import { Marionette } from '../scripts/marionette.mjs';
import { FaiBrowserClient } from '../src/client.js';
import { applyNativeInstall, planNativeInstall } from '../src/native.js';
import { saveSettings } from '../src/settings.js';
import { homePaths } from '../src/home.js';

const ROOT = resolve(import.meta.dirname, '..');
const FIREFOX = process.env.FIREFOX_PATH || 'firefox';
const hasFirefox = spawnSync(FIREFOX, ['--version'], { stdio: 'ignore', env: headlessEnv() }).status === 0;
assert.ok(hasFirefox || process.env.FAI_REQUIRE_FIREFOX !== '1', 'Firefox is required (set FIREFOX_PATH)');
const skip = hasFirefox ? false : 'no Firefox binary (set FIREFOX_PATH)';
const sleep = ms => new Promise(done => setTimeout(done, ms));
const WAIT_MS = 6000;

async function freePort() {
  const server = net.createServer();
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise(done => server.close(done));
  return port;
}

async function until(probe, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe().catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(200);
  }
}

const CHROME_HELPERS = `
  const { ExtensionParent } = ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs');
  const extension = WebExtensionPolicy.getByID(${JSON.stringify(GECKO_ID)})?.extension;
  const browserWindows = () => [...Services.wm.getEnumerator('navigator:browser')];
  const isArm = win => win.gBrowser?.selectedBrowser?.currentURI?.spec?.includes('/arm.html');
  const taskWindow = () => browserWindows().find(win => !isArm(win));
  const permissionNote = () => {
    for (const win of browserWindows()) {
      const note = win.PopupNotifications?.getNotification?.('addon-webext-permissions');
      if (note) return { win, note };
    }
    return null;
  };
`;

async function setup(t, extraLocal = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'fai-ff-approve-'));
  const home = join(scratch, 'home');
  const faiHome = join(scratch, 'fai');
  const profile = join(scratch, 'profile');
  const addon = join(scratch, 'addon');
  let firefox = null;
  let marionette = null;
  let client = null;
  // `/held`: no answer until the test calls release(). `/trickle`: the page commits at once, then its body streams
  // until release().
  const held = [];
  const release = () => { for (const done of held.splice(0)) done(); };
  // Every path the browser asked for, in order (a form's submission is a GET of its action).
  const hits = [];
  const site = http.createServer((req, res) => {
    hits.push(req.url);
    const reply = () => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(SITE_PAGES[new URL(req.url, 'http://site').pathname] ?? '<!doctype html><title>Portal</title><h1>Portal</h1>');
    };
    // `/away`: redirects to the same server under another host (localhost), which the requests here never list.
    if (req.url.startsWith('/away')) {
      res.writeHead(302, { Location: `http://localhost:${site.address().port}/landed` });
      res.end();
      return;
    }
    if (req.url.startsWith('/held')) held.push(reply);
    else if (req.url.startsWith('/trickle')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.write(`<!doctype html><title>Loading</title><h1>Loading</h1>${' '.repeat(4096)}`);
      held.push(() => res.end('<p>done</p>'));
    } else reply();
  });
  t.after(async () => {
    try { await marionette?.send('Marionette:Quit', { flags: ['eForceQuit'] }); } catch { /* gone */ }
    marionette?.close();
    if (firefox && firefox.exitCode === null) {
      await Promise.race([new Promise(done => firefox.once('exit', done)), sleep(5000)]);
      if (firefox.exitCode === null) firefox.kill('SIGKILL');
    }
    try { await client?.shutdown(); } catch { /* not running */ }
    release();
    site.closeAllConnections?.();
    await new Promise(done => site.close(() => done()));
    await rm(scratch, { recursive: true, force: true });
  });
  await new Promise(done => site.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${site.address().port}`;

  await mkdir(join(home, '.config', 'mozilla'), { recursive: true });
  const env = { ...headlessEnv(), HOME: home, FAI_HOME: faiHome, FAI_DAEMON_PORT: String(await freePort()),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'), CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude'),
    OPENCODE_CONFIG_DIR: join(home, 'opencode'), PI_CODING_AGENT_DIR: join(home, 'pi'), MOZ_HEADLESS: '1', MOZ_CRASHREPORTER_DISABLE: '1',
    MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' };
  const paths = homePaths({ env });
  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  await saveSettings({ FAI_BRIDGE_SECRET: randomBytes(32).toString('hex') }, paths.envFile);
  await applyNativeInstall(planNativeInstall({ env, platform: process.platform, home, only: ['firefox'] }));
  client = await FaiBrowserClient.connect({ home: faiHome, env, autoStart: true, clientName: 'firefox-approve' });

  await buildFirefox({ root: ROOT, out: addon });
  const marionettePort = await freePort();
  await mkdir(profile, { recursive: true });
  const prefs = {
    'marionette.port': marionettePort, 'browser.shell.checkDefaultBrowser': false,
    'browser.startup.homepage_override.mstone': 'ignore', 'browser.startup.page': 0, 'browser.aboutwelcome.enabled': false,
    'datareporting.policy.dataSubmissionEnabled': false, 'toolkit.telemetry.reportingpolicy.firstRun': false,
    'app.update.disabledForTesting': true, 'extensions.autoDisableScopes': 0, 'extensions.update.enabled': false,
    'browser.tabs.warnOnClose': false, 'network.captive-portal-service.enabled': false,
    'network.connectivity-service.enabled': false, 'browser.newtabpage.enabled': false,
  };
  await writeFile(join(profile, 'user.js'),
    Object.entries(prefs).map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`).join('\n'));
  firefox = spawn(FIREFOX, ['-headless', '-no-remote', '-profile', profile, '-marionette', 'about:blank'],
    { env, stdio: ['ignore', 'ignore', 'ignore'] });
  marionette = await Marionette.connect(marionettePort, { timeoutMs: 60_000 });
  await marionette.newSession();
  await marionette.installAddon(addon, { temporary: true });
  assert.ok(await until(async () => (await client.status()).extension?.connected, 30_000), 'the add-on paired and connected');
  // The shortened site-access wait, set in the add-on's own storage from one of its pages.
  await marionette.setContext('chrome');
  const uuid = await marionette.execute(`return WebExtensionPolicy.getByID(${JSON.stringify(GECKO_ID)})?.mozExtensionHostname ?? null;`);
  await marionette.setContext('content');
  await marionette.navigate(`moz-extension://${uuid}/offscreen.html`);
  await marionette.execute(`const done = arguments[arguments.length - 1];
    chrome.storage.local.set({ siteAccessWaitMs: arguments[0], ...arguments[1] }).then(() => done(true), error => done(error.message));`,
  [WAIT_MS, extraLocal], { async: true });
  await marionette.navigate('about:blank');

  const chrome = async (body, args = []) => {
    await marionette.setContext('chrome');
    try {
      return await marionette.execute(`${CHROME_HELPERS}\n${body}`, args);
    } finally {
      await marionette.setContext('content');
    }
  };
  const handles = async () => {
    const value = await marionette.send('WebDriver:GetWindowHandles');
    return value.value ?? value;
  };
  // The request modal's window handle, once it has opened.
  const armWindow = () => until(async () => {
    for (const handle of await handles()) {
      await marionette.send('WebDriver:SwitchToWindow', { handle, focus: false });
      const url = await marionette.send('WebDriver:GetCurrentURL');
      if (String(url.value ?? url).includes('/arm.html')) return handle;
    }
    return null;
  }, 20_000);
  const approvals = async requestId => (await readFile(paths.logFile, 'utf8')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(line => line.event === 'approval' && line.requestId === requestId);
  const stateOf = async requestId => (await client.status()).requests.find(item => item.requestId === requestId);
  return { origin, client, marionette, chrome, handles, armWindow, approvals, stateOf, release, hits };
}

const SITE_PAGES = {};
const allowPrompt = ctx => ctx.chrome(`const found = permissionNote(); if (!found) return false;
  found.note.mainAction.callback({ source: 'button' }); found.win.PopupNotifications.remove(found.note); return true;`);
const promptOpen = ctx => ctx.chrome("const found = permissionNote(); return Boolean(found && found.win.PopupNotifications.panel.state === 'open');");

// Sidebar extension browsers are remote and have no top-level WebDriver handle. Use the same Marionette actor as
// WebDriver in that browser's own browsing context; clickElement supplies a real user gesture.
const SIDEBAR_ACTOR = `const win = browserWindows().find(w => w.SidebarController?.currentID?.includes('fai')) ?? taskWindow();
  const b = win.document.getElementById('sidebar').contentDocument.getElementById('webext-panels-browser');
  const actor = b.browsingContext.currentWindowGlobal.getActor('MarionetteCommands');`;
async function sidebar(ctx, script, args = []) {
  return ctx.chrome(SIDEBAR_ACTOR + `return actor.executeScript(arguments[0], arguments[1], {});`, [script, args]);
}
async function sidebarClick(ctx, selector) {
  return ctx.chrome(SIDEBAR_ACTOR + `return (async () => {
    const el = await actor.executeScript('return document.querySelector(arguments[0]);', [arguments[0]], {});
    await actor.clickElement(el, new Map([['moz:accessibilityChecks', false], ['moz:webdriverClick', true]]));
    return true;
  })();`, [selector]);
}

test('Firefox sidebar: native permission, Use shares this tab, page observation and screenshot exclude the pending strip',
  { skip, timeout: 120_000 }, async t => {
  const ctx = await setup(t, { approvalWindow: false, openRightAway: false, panelPollMs: 100 });
  await ctx.marionette.navigate(ctx.origin + '/portal');
  await ctx.chrome(`return (async () => {
    const win = taskWindow();
    const id = [...win.SidebarController.sidebars.keys()].find(id => id.includes('fai') && id.endsWith('sidebar-action'));
    await win.SidebarController.show(id); return true;
  })();`);
  assert.ok(await until(() => sidebar(ctx, 'return !!document.getElementById("panel-strip");')));
  const created = await ctx.client.requestTab({ origins: [ctx.origin], mode: 'read-only', reason: 'Read the portal', url: ctx.origin + '/portal' });
  const use = await until(() => sidebar(ctx, 'return document.getElementById("strip-actions").textContent.includes("Use");'));
  assert.ok(use, JSON.stringify(await sidebar(ctx, `const line = document.getElementById('strip-line');
    return { width: line.clientWidth, scroll: line.scrollWidth,
      parts: [...line.children].map(n => ({ text: n.textContent, width: n.clientWidth, scroll: n.scrollWidth,
        right: n.getBoundingClientRect().right, edge: line.getBoundingClientRect().right })),
      buttons: [...document.querySelectorAll('#strip-actions button')].map(n => n.textContent) };`)));
  await until(() => sidebar(ctx, 'return !document.querySelector("#strip-actions button").disabled;'));
  await sidebarClick(ctx, '#strip-actions button');
  assert.ok(await until(() => promptOpen(ctx)), 'sidebar Use opens Firefox native site access');
  assert.equal(await allowPrompt(ctx), true);
  assert.ok(await until(async () => (await ctx.stateOf(created.requestId))?.state === 'active'), 'Use bound a lease');
  // captureVisibleTab in Firefox requires activeTab even with exact-host permission. The browser's own toolbar
  // gesture grants it for this test; the popup is closed before capture, leaving the sidebar open.
  await ctx.chrome(`const win = taskWindow(); ExtensionParent.apiManager.global.browserActionFor(extension).triggerAction(win); return true;`);
  await sleep(400);
  await ctx.chrome(`for (const win of browserWindows()) for (const p of win.document.querySelectorAll('panel')) if (p.state === 'open') p.hidePopup(); return true;`);
  await ctx.client.requestTab({ origins: [ctx.origin], mode: 'full', reason: 'Second request waits', url: ctx.origin + '/portal' });
  assert.ok(await until(() => sidebar(ctx, 'return document.getElementById("strip-line").textContent.includes("asks for Act");')));
  const marker = await sidebar(ctx, `const strip = document.getElementById('panel-strip'); strip.style.background = 'rgb(0, 255, 0)';
    document.getElementById('strip-line').textContent = 'STRIP-ONLY-SENTINEL';
    return { color: getComputedStyle(strip).backgroundColor, height: strip.getBoundingClientRect().height,
      buttons: document.querySelectorAll('#strip-actions button').length };`);
  assert.equal(marker.color, 'rgb(0, 255, 0)');
  assert.ok(marker.height > 0);
  assert.equal(marker.buttons, 2);
  const observed = await ctx.client.observe({ requestId: created.requestId, capture: true });
  assert.equal(observed.state, 'ok');
  assert.equal(typeof observed.screenshot, 'string', 'real worker screenshot artifact captured');
  const { screenshot, ...agentView } = observed;
  assert.doesNotMatch(JSON.stringify(agentView), /STRIP-ONLY-SENTINEL|asks for Act|asked for|Approve once|not shared|Pause|Resume|Deny/);
  // Decode the actual returned screenshot in the browser. The fluorescent panel background must occupy no pixels;
  // width must be the page viewport (which excludes the sidebar), not the browser window.
  const bytes = await readFile(observed.screenshot);
  const data = `data:image/jpeg;base64,${bytes.toString('base64')}`;
  const pixels = await ctx.marionette.execute(`const done = arguments[arguments.length - 1];
    const img = new Image(); img.onerror=()=>done({ error: 'image decode failed' }); img.onload = () => { const canvas = document.createElement('canvas'); canvas.width=img.width; canvas.height=img.height;
      const c=canvas.getContext('2d');c.drawImage(img,0,0);const d=c.getImageData(0,0,img.width,img.height).data;
      let green=0;for(let i=0;i<d.length;i+=4)if(d[i]<30&&d[i+1]>220&&d[i+2]<30)green++;
      done({ green, width: img.width, viewport: innerWidth }); };img.src=arguments[0];`, [data], { async: true });
  assert.equal(pixels.green, 0, 'no strip background or controls in screenshot');
  assert.equal(pixels.width, Math.round(pixels.viewport * await ctx.marionette.execute('return devicePixelRatio;')));
  if (process.env.FAI_PANEL_EVIDENCE_DIR) {
    await mkdir(process.env.FAI_PANEL_EVIDENCE_DIR, { recursive: true });
    await writeFile(join(process.env.FAI_PANEL_EVIDENCE_DIR, 'firefox-page.jpg'), bytes);
    await writeFile(join(process.env.FAI_PANEL_EVIDENCE_DIR, 'firefox-observation.json'), JSON.stringify(agentView, null, 2));
    await writeFile(join(process.env.FAI_PANEL_EVIDENCE_DIR, 'firefox-proof.json'), JSON.stringify({
      nativePrompt: true, stripUseSharedTab: true, pendingStripDuringCapture: true, panel: marker, screenshot: pixels,
    }, null, 2));
  }
  const before = await sidebar(ctx, 'return document.activeElement?.id;');
  assert.notEqual(before, 'strip-line');
});
