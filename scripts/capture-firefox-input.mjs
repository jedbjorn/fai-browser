// Native comparison material for the static detector, never the user's browser. Run with an explicit destination:
// node scripts/capture-firefox-input.mjs --output fixtures/detection/native-firefox.json
// Xvfb gives Firefox an actual pointer surface; WebDriver actions are Firefox's native input, not dispatchEvent.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Marionette } from './marionette.mjs';
import { headlessEnv } from './headless-env.mjs';
import { DETECTION_TEXT } from './detection-matrix.mjs';

const output = process.argv[process.argv.indexOf('--output') + 1];
assert.ok(process.argv.includes('--output') && output, '--output is required');
const scratch = await mkdtemp(join(tmpdir(), 'fai-native-input-'));
let firefox, display, client, site;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const stop = async child => {
  if (!child || (child.exitCode !== null || child.signalCode !== null)) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise(done => child.once('exit', done)), sleep(3000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await new Promise(done => child.once('exit', done));
  }
};
let stopping;
async function cleanup() {
  return stopping ??= (async () => {
    try { await Promise.race([client?.send('Marionette:Quit', { flags: ['eForceQuit'] }), sleep(3000)]); } catch { /* already stopped */ }
    client?.close();
    await stop(firefox);
    await stop(display);
    site?.closeAllConnections();
    if (site) await new Promise(done => site.close(done));
    await rm(scratch, { recursive: true, force: true });
  })();
}
process.once('SIGINT', () => cleanup().finally(() => process.exit(130)));
process.once('SIGTERM', () => cleanup().finally(() => process.exit(143)));

try {
  const previousBaseline = await readFile(new URL('../fixtures/detection/native-firefox.json', import.meta.url)).catch(() => null);
  const html = await readFile(new URL('../fixtures/detection/detector.html', import.meta.url));
  site = http.createServer((req, res) => {
    if (req.url === '/native-firefox.json' && previousBaseline) { res.setHeader('Content-Type', 'application/json'); return res.end(previousBaseline); }
    if (req.url === '/' || req.url === '/detector.html') {
      res.setHeader('Content-Type', 'text/html'); res.end(html);
    } else { req.resume(); res.writeHead(req.url === '/report' ? 204 : 404); res.end(); }
  });
  await new Promise(done => site.listen(0, '127.0.0.1', done));
  const portServer = net.createServer();
  await new Promise(done => portServer.listen(0, '127.0.0.1', done));
  const port = portServer.address().port;
  await new Promise(done => portServer.close(done));
  const home = join(scratch, 'home'), profile = join(scratch, 'profile');
  await mkdir(home, { recursive: true }); await mkdir(profile);
  const env = { ...headlessEnv(), HOME: home, FAI_HOME: join(scratch, 'fai'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'),
    XDG_STATE_HOME: join(home, '.local/state'),
    CLAUDE_CONFIG_DIR: join(scratch, 'claude'), CODEX_HOME: join(scratch, 'codex'),
    OPENCODE_CONFIG_DIR: join(scratch, 'opencode'), PI_CODING_AGENT_DIR: join(scratch, 'pi'), MOZ_CRASHREPORTER_DISABLE: '1', MOZ_ENABLE_WAYLAND: '0' };
  delete env.MOZ_HEADLESS;
  display = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  const number = await new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error('Xvfb did not provide a display')), 10000);
    display.once('error', error => { clearTimeout(timer); reject(error); });
    display.stdout.once('data', data => { clearTimeout(timer); done(String(data).trim()); });
  });
  env.DISPLAY = `:${number}`;
  await writeFile(join(profile, 'user.js'), [
    `user_pref("marionette.port", ${port});`, 'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");', 'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);', 'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
  ].join('\n'));
  firefox = spawn(process.env.FIREFOX_PATH || '/usr/bin/firefox', ['-no-remote', '-profile', profile, '-marionette', 'about:blank'],
    { env, stdio: 'ignore' });
  client = await Marionette.connect(port, { timeoutMs: 60000 });
  const session = await client.newSession();
  await client.navigate(`http://127.0.0.1:${site.address().port}/detector.html`);
  await client.execute('window.focus(); return document.readyState;');
  await sleep(200);
  const cases = [];
  let cursor = { x: 2, y: 2 };
  async function actions(type, entries) {
    await client.send('WebDriver:PerformActions', { actions: [{ type, id: type === 'pointer' ? 'mouse' : type,
      ...(type === 'pointer' ? { parameters: { pointerType: 'mouse' } } : {}), actions: entries }] });
  }
  async function move(point) {
    await actions('pointer', Array.from({ length: 8 }, (_, i) => ({ type: 'pointerMove', origin: 'viewport', duration: 20,
      x: Math.round(cursor.x + (point.x - cursor.x) * (i + 1) / 8), y: Math.round(cursor.y + (point.y - cursor.y) * (i + 1) / 8) })));
    cursor = point;
  }
  async function point(selector) {
    return client.execute(`
      const selector = arguments[0];
      const frame = document.getElementById('frame');
      const el = selector === 'frame' ? frame.contentDocument.getElementById('frame-button') :
        selector === 'shadow' ? document.getElementById('shadow').shadowRoot.querySelector('button') : document.querySelector(selector);
      (selector === 'frame' ? frame : el).scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect(), f = selector === 'frame' ? frame.getBoundingClientRect() : { left: 0, top: 0 };
      return { x: Math.round(r.left + f.left + r.width / 2), y: Math.round(r.top + f.top + r.height / 2) };`, [selector]);
  }
  async function click(selector) {
    await move(await point(selector));
    await actions('pointer', [{ type: 'pause', duration: 35 }, { type: 'pointerDown', button: 0 },
      { type: 'pause', duration: 75 }, { type: 'pointerUp', button: 0 }]);
  }
  async function key(value, hold = 65) {
    await actions('key', [{ type: 'keyDown', value }, { type: 'pause', duration: hold }, { type: 'keyUp', value }]);
  }
  async function text(value) {
    for (const [i, char] of [...value].entries()) {
      const shift = /[A-Z~!@#$%^&*()_+{}|:"<>?]/.test(char);
      if (shift) await actions('key', [{ type: 'keyDown', value: '\uE008' }]);
      await key(char, 35 + (i * 13) % 40);
      if (shift) await actions('key', [{ type: 'keyUp', value: '\uE008' }]);
      await sleep(15 + (i * 7) % 30);
    }
  }
  async function sample(name, operation) {
    const start = await client.execute('return window.__detector.report().events.length;');
    await operation(); await sleep(100);
    const end = await client.execute('return window.__detector.report().events.length;');
    cases.push({ name, start, end });
    console.log(`native ${name}: ${end - start} events`);
  }
  await sample('click', () => click('#show'));
  assert.ok(await client.execute('return window.__detector.report().events.some(e => e.type === "pointermove");'), 'native pointer events exist');
  for (const [name, selector, value] of [['fill_name', '#name', DETECTION_TEXT.name], ['fill_notes', '#notes', DETECTION_TEXT.notes], ['fill_search', '#q', DETECTION_TEXT.query]])
    await sample(name, async () => { await click(selector); await text(value); });
  await sample('submit', () => key('\uE006'));
  await sample('select', async () => {
    // Tab reaches the closed native select; Marionette keys sent to an open platform popup did not change its value.
    await key('\uE004'); await key('\uE004');
    assert.equal(await client.execute('return document.activeElement.id;'), 'sort');
    await key('\uE015'); await key('\uE004');
    assert.equal(await client.execute('return document.getElementById("sort").value;'), 'price');
  });
  await sample('hover', async () => { await move(await point('#hover')); });
  await sample('keys', async () => {
    await click('#sequence-start');
    await actions('key', [{ type: 'keyDown', value: '\uE009' }, { type: 'keyDown', value: 'a' }, { type: 'keyUp', value: 'a' }, { type: 'keyUp', value: '\uE009' }]);
    await text('abcd');
    for (const code of ['\uE004', '\uE00C', '\uE012', '\uE014', '\uE013', '\uE015']) await key(code);
  });
  await sample('cancel', async () => { await click('#cancel'); await text('x'); });
  await sample('shadow', () => click('shadow'));
  await sample('frame', () => click('frame'));
  await sample('point', () => click('#point'));
  await sample('wheel', async () => {
    await actions('wheel', [{ type: 'scroll', origin: 'viewport', x: 500, y: 400, deltaX: 0, deltaY: 500, duration: 120 }]);
  });
  await sample('far', () => click('#far'));
  await sample('section', () => click('#section'));
  await sample('finish', () => click('#finish'));
  const snapshot = await client.execute('return window.__detector.snapshot();');
  const capabilities = session.capabilities ?? session.value?.capabilities ?? session;
  const baseline = { schema: 1, firefox: capabilities.browserVersion, platform: capabilities.platformName,
    capturedAt: new Date().toISOString(),
    harnessLimits: ['The Ctrl+A preparation chord has no pauses; its two short key holds are not a human timing reference.'],
    input: 'Marionette WebDriver:PerformActions, native Firefox under Xvfb; no extension installed',
    viewport: await client.execute('return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio };'),
    setup: 'scrollIntoView only reveals targets before native movement; reveal scrolling is separate from the wheel sample', cases, ...snapshot };
  assert.ok(baseline.firefox, 'Firefox reports its version');
  assert.equal(snapshot.report.untrusted, 0, 'all native events are trusted');
  assert.equal(snapshot.coverage.cancelledValue, '', 'native beforeinput cancellation prevents the edit');
  await writeFile(resolve(output), JSON.stringify(baseline, null, 2) + '\n');
  console.log(`saved Firefox ${baseline.firefox}: ${snapshot.report.events.length} native events to ${output}`);
} finally {
  await cleanup();
}
