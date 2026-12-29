// Native Firefox invite prompt regression. Disposable profile, HOME, FAI_HOME and loopback daemon only.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import http from 'node:http';
import { once } from 'node:events';
import { buildFirefox, GECKO_ID } from './build-firefox.mjs';
import { Marionette } from './marionette.mjs';
import { headlessEnv } from './headless-env.mjs';
import { createDaemon } from '../src/daemon.js';
const root = resolve(import.meta.dirname, '..');
const base = process.env.FAI_FIREFOX_ARTIFACTS ?? (await mkdtemp(tmpdir() + '/fai-prompt-artifacts-'));
const dir = await mkdtemp(base + '/ff-prompt-');
const mode = process.argv[2] ?? 'headless';
let ff, m, daemon, site, xvfb, sessionHeader;
process.once('SIGTERM', () => {
  ff?.kill('SIGKILL');
  xvfb?.kill('SIGKILL');
  m?.close();
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = async () => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
};
const api = async (method, path, body) => {
  const r = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
      ...(sessionHeader
        ? {
            'X-Fai-Session': sessionHeader,
          }
        : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return r.json();
};
try {
  const home = dir + '/home',
    profile = dir + '/profile',
    fai = dir + '/fai',
    addon = dir + '/addon';
  for (const path of [home, profile, fai])
    await mkdir(path, {
      recursive: true,
    });
  const env = {
    ...headlessEnv(),
    HOME: home,
    FAI_HOME: fai,
    XDG_CONFIG_HOME: home + '/.config',
    XDG_CACHE_HOME: home + '/.cache',
    XDG_DATA_HOME: home + '/.local/share',
    XDG_STATE_HOME: home + '/.local/state',
    MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1',
    MOZ_CRASHREPORTER_DISABLE: '1',
  };
  const secret = 'prompt-probe-secret-'.repeat(3);
  daemon = createDaemon({
    home: fai,
    env: {
      FAI_BRIDGE_SECRET: secret,
      FAI_EXTENSION_ID: 'a'.repeat(32),
    },
    port: 0,
  });
  await daemon.listen();
  const agent = await api('POST', '/v1/sessions', {
    host: 'unknown',
    repo: 'prompt-fixture',
    pid: process.pid,
    wake: 'none',
  });
  sessionHeader = `${agent.sessionId}:${agent.key}`;
  console.log('agent', agent.sessionId);
  site = http.createServer((req, res) => {
    res.end('<!doctype html><title>Prompt fixture</title><h1>Local fixture</h1>');
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const origin = `http://127.0.0.1:${site.address().port}`;
  await buildFirefox({
    root,
    out: addon,
  });
  const mp = await port();
  await writeFile(
    profile + '/user.js',
    Object.entries({
      'marionette.port': mp,
      'browser.shell.checkDefaultBrowser': false,
      'browser.aboutwelcome.enabled': false,
      'browser.startup.homepage_override.mstone': 'ignore',
      'datareporting.policy.dataSubmissionEnabled': false,
      'extensions.update.enabled': false,
      'app.update.disabledForTesting': true,
    })
      .map(([k, v]) => `user_pref(${JSON.stringify(k)},${JSON.stringify(v)});`)
      .join('\n')
  );
  if (mode === 'xvfb') {
    xvfb = spawn('/usr/bin/Xvfb', ['-displayfd', '1', '-screen', '0', '1280x1024x24'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const [d] = await once(xvfb.stdout, 'data');
    env.DISPLAY = ':' + d.toString().trim();
  } else env.MOZ_HEADLESS = '1';
  ff = spawn(
    '/usr/bin/firefox',
    [...(mode === 'headless' ? ['-headless'] : []), '-no-remote', '-profile', profile, '-marionette', 'about:blank'],
    {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    }
  );
  ff.stderr.on('data', (d) => {});
  m = await Marionette.connect(mp, {
    timeoutMs: 40000,
  });
  console.log('browser', await m.newSession());
  await m.installAddon(addon);
  await m.setContext('chrome');
  const prefix = `const {ExtensionParent}=ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs'); const extension=WebExtensionPolicy.getByID(${JSON.stringify(GECKO_ID)})?.extension;`;
  const uuid = await m.execute(prefix + 'return extension.uuid;');
  console.log('uuid', uuid);
  await m.setContext('content');
  await m.navigate(`moz-extension://${uuid}/offscreen.html`);
  console.log(
    'pair',
    await m.execute(
      `const done=arguments[arguments.length-1];chrome.storage.local.set({endpoint:arguments[0],secret:arguments[1],approvalWindow:false}).then(()=>chrome.runtime.sendMessage({type:'connect'})).then(done,e=>done(String(e)));`,
      [`http://127.0.0.1:${daemon.port}`, secret],
      {
        async: true,
      }
    )
  );
  await m.navigate(origin);
  await sleep(1000);
  await m.setContext('chrome');
  console.log(
    'open',
    await m.execute(
      prefix +
        `const win=Services.wm.getMostRecentWindow('navigator:browser'); const action=ExtensionParent.apiManager.global.browserActionFor(extension); action.triggerAction(win);return true;`
    )
  );
  await sleep(1800);
  if (mode === 'xvfb' && process.env.FAI_FIREFOX_ARTIFACTS)
    spawnSync('/usr/bin/import', ['-window', 'root', base + '/xvfb-root.png'], {
      env,
      timeout: 5000,
    });
  const shot = await m.send('WebDriver:TakeScreenshot', {
    full: true,
  });
  await writeFile(base + '/popup.png', Buffer.from(shot.value ?? shot, 'base64'));
  console.log(
    'bounds',
    await m.execute(
      `const b=Services.wm.getMostRecentWindow('navigator:browser').document.querySelector('browser.webextension-popup-browser');const r=b.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};`
    )
  );
  const bounds = await m.execute(
    `const r=Services.wm.getMostRecentWindow('navigator:browser').document.querySelector('browser.webextension-popup-browser').getBoundingClientRect();return {x:r.x,y:r.y};`
  );
  const level = process.argv[3] === 'close' ? 'full' : 'read-only';
  // The remote popup cannot be switched into as a Marionette frame. Native pointer/key actions reach its widget.
  // This fixed fixture has no test checkbox and a single agent row; assert the resulting grant below.
  const point = {
    x: Math.round(bounds.x + (level === 'full' ? 254 : 111)),
    y: Math.round(bounds.y + 444),
  };
  await m.send('WebDriver:PerformActions', {
    actions: [
      {
        type: 'pointer',
        id: 'mouse',
        parameters: {
          pointerType: 'mouse',
        },
        actions: [
          {
            type: 'pointerMove',
            origin: 'viewport',
            x: Math.round(bounds.x + 90),
            y: Math.round(bounds.y + 308),
          },
          {
            type: 'pointerDown',
            button: 0,
          },
          {
            type: 'pointerUp',
            button: 0,
          },
        ],
      },
    ],
  });
  await m.send('WebDriver:PerformActions', {
    actions: [
      {
        type: 'key',
        id: 'typing',
        actions: [...'Probe own text'].flatMap((value) => [
          {
            type: 'keyDown',
            value,
          },
          {
            type: 'keyUp',
            value,
          },
        ]),
      },
    ],
  });
  console.log(
    'click',
    await m.send('WebDriver:PerformActions', {
      actions: [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: {
            pointerType: 'mouse',
          },
          actions: [
            {
              type: 'pointerMove',
              origin: 'viewport',
              x: point.x,
              y: point.y,
            },
            {
              type: 'pointerDown',
              button: 0,
            },
            {
              type: 'pointerUp',
              button: 0,
            },
          ],
        },
      ],
    })
  );
  await sleep(1500);
  if (mode === 'xvfb')
    spawnSync('/usr/bin/import', ['-window', 'root', base + '/native-prompt.png'], {
      env,
      timeout: 5000,
    });
  const prompt = await m.execute(
    prefix +
      `const win=Services.wm.getMostRecentWindow('navigator:browser');return {panels:[...win.document.querySelectorAll('panel')].filter(n=>n.state==='open'||n.state==='showing').map(n=>({id:n.id,state:n.state,text:n.textContent.slice(0,2000)})),notifications:win.PopupNotifications?.panel?.innerHTML,popup:[...extension.views].filter(v=>v.viewType==='popup').length};`
  );
  assert.ok(prompt.notifications.includes('addon-webext-permissions-notification'), 'native prompt appeared');
  console.log(
    'native prompt',
    JSON.stringify({
      popup: prompt.popup,
      panels: prompt.panels,
    })
  );
  if (process.argv[3] === 'close')
    console.log(
      'close',
      await m.execute(
        `Services.wm.getMostRecentWindow('navigator:browser').document.getElementById('customizationui-widget-panel').hidePopup();return true;`
      )
    );
  const answer = await m.execute(
    `const win=Services.wm.getMostRecentWindow('navigator:browser');const n=win.document.getElementById('addon-webext-permissions-notification');if(!n)return 'missing';const b=arguments[0]==='deny'?(n.secondaryButton||n.querySelector('.popup-notification-secondary-button')):(n.button||n.querySelector('.popup-notification-primary-button'));b?.click();return {exists:!!b};`,
    [process.argv[3] ?? 'allow']
  );
  assert.equal(answer.exists, true, 'native answer button');
  await sleep(1500);
  console.log(
    'afterPopup',
    await m.execute(prefix + `return [...extension.views].filter(v=>v.viewType==='popup').length;`)
  );
  const status = await api('GET', '/v1/status');
  assert.equal(status.invites.length, process.argv[3] === 'deny' ? 0 : 1);
  if (status.invites.length) {
    assert.equal(status.invites[0].level, level);
    assert.equal(status.invites[0].hasText, true);
    assert.equal(status.invites[0].session.sessionId, agent.sessionId);
    assert.equal(status.invites[0].origin, origin);
  }
  await sleep(500);
  assert.equal((await api('GET', '/v1/status')).invites.length, status.invites.length);
  if (status.invites.length) {
    const joined = await api('POST', `/v1/invites/${status.invites[0].inviteId}/join`, {});
    assert.equal(joined.userText, 'Probe own text');
  }
  console.log('verified invite count', status.invites.length);
} catch (e) {
  console.error(e.stack);
  process.exitCode = 1;
} finally {
  try {
    await m?.send('Marionette:Quit', {
      flags: ['eForceQuit'],
    });
  } catch {}
  m?.close();
  if (ff && ff.exitCode === null) {
    ff.kill('SIGTERM');
    await Promise.race([once(ff, 'exit'), sleep(3000)]);
    if (ff.exitCode === null) ff.kill('SIGKILL');
  }
  if (xvfb) xvfb.kill('SIGTERM');
  if (daemon) await daemon.close();
  if (site) await new Promise((r) => site.close(r));
  await rm(dir, {
    recursive: true,
    force: true,
  });
  if (!process.env.FAI_FIREFOX_ARTIFACTS)
    await rm(base, {
      recursive: true,
      force: true,
    });
}
