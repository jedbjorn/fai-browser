// First-run guidance and command hints, without running setup or touching a live install.
import test from 'node:test';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TOOLS } from '../src/mcp.js';

const ROOT = resolve(import.meta.dirname, '..');

test('setup offers permanent Firefox choices on every platform, including after a declined profile', async () => {
  const { setupNextSteps } = await import('../src/launcher/offer.js');
  for (const windows of [false, true]) {
    for (const launched of [false, true]) {
      const text = setupNextSteps({ cli: 'node /checkout/src/cli.js', windows, launched, agents: [] }).join('\n');
      assert.doesNotMatch(text, /chrome:|brave:|edge:|unpacked|Temporary Add-on|build:firefox/i);
      assert.match(text, /or codex, opencode, pi/);
      if (!launched) {
        assert.match(text, /node \/checkout\/src\/cli.js launch --download/);
        assert.match(text, /signed .xpi.*https:\/\/github.com\/jedbjorn\/fai-browser\/releases/);
      } else assert.match(text, /FAI profile.*is open/);
    }
  }
  const setup = await readFile(join(ROOT, 'scripts', 'setup.mjs'), 'utf8');
  assert.match(setup, /install-native --browser firefox/);
  assert.match(setup, /plan\.browsers = plan\.browsers\.filter\(browser => browser\.id === 'firefox'\)/);
  assert.doesNotMatch(setup, /chrome:\/\/extensions|Load Temporary Add-on/);
  const browser = TOOLS.find(tool => tool.name === 'fai_browser_open').inputSchema.properties.browser.description;
  assert.match(browser, /Firefox|firefox/);
  assert.doesNotMatch(browser, /chrome|edge|brave/i);
  const skill = await readFile(join(ROOT, 'skills', 'fai-browser', 'SKILL.md'), 'utf8');
  assert.doesNotMatch(skill, /`browser`:.*chrome/);
});

test('CLI hints prefer PATH and otherwise quote the absolute checkout for POSIX and PowerShell', async t => {
  const { cliCommand } = await import('../src/cli-command.js');
  const dir = await mkdtemp(join(tmpdir(), 'fai-command-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = "/checkout with 'quotes'/$literal`/fai";
  assert.equal(cliCommand({ env: { PATH: '' }, platform: 'linux', root }),
    "node '/checkout with '\\''quotes'\\''/$literal`/fai/src/cli.js'");
  assert.equal(cliCommand({ env: { PATH: '' }, platform: 'win32', root: "C:\\Ada's FAI" }),
    'node "C:\\Ada\'s FAI\\src\\cli.js"');
  await writeFile(join(dir, 'fai-browser'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(cliCommand({ env: { PATH: dir }, platform: 'linux', root }), 'fai-browser');
  await writeFile(join(dir, 'fai-browser.CMD'), '@exit /b 0\r\n');
  assert.equal(cliCommand({ env: { PATH: dir, PATHEXT: '.CMD' }, platform: 'win32', root }), 'fai-browser');
});


test('guide recovery commands use the same runnable CLI hint', async () => {
  const { cliCommand } = await import('../src/cli-command.js');
  const { guideText } = await import('../src/guide.js');
  const text = guideText('troubleshooting');
  assert.ok(text.includes(`${cliCommand()} daemon status`));
  assert.ok(text.includes(`${cliCommand()} daemon logs --lines 200`));
  const background = await readFile(join(ROOT, 'extension', 'background.js'), 'utf8');
  assert.doesNotMatch(background, /Run npm run setup in the fai-browser folder/);
});


test('setup native pairing filters detected browsers to Firefox and preserves Windows registration', async () => {
  const source = await readFile(join(ROOT, 'scripts', 'setup.mjs'), 'utf8');
  const body = source.match(/function nativeHost\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(body);
  for (const [platform, detected] of [['linux', ['chrome']], ['darwin', ['firefox', 'chrome']], ['linux', []],
    ['win32', []]]) {
    const writes = [];
    const options = [];
    const run = vm.runInNewContext(`(${body})`, {
      process: { platform },
      planNativeInstall: flags => {
        options.push(flags);
        return { browsers: (flags.only ?? detected).map(id => ({ id })) };
      },
      applyNativeInstall: async plan => { writes.push(plan); return plan; },
    });
    const result = await run();
    const expected = platform === 'win32' || detected.includes('firefox') ? ['firefox'] : [];
    assert.deepEqual([...result.plan.browsers].map(browser => browser.id), expected);
    assert.equal(writes.length, expected.length);
    assert.equal(options[0].only?.[0], platform === 'win32' ? 'firefox' : undefined);
  }
});


test('review: installer marker takes precedence over an empty PATH', async t => {
  const { cliCommand } = await import('../src/cli-command.js');
  const dir = await mkdtemp(join(tmpdir(), 'fai-marker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, '.fai-install'), '{}');
  assert.equal(cliCommand({ root: dir, platform: 'win32', env: { PATH: '' } }), 'fai-browser');
});

test('review: launcher reads persisted browser ids and refuses unreadable history', async t => {
  const { knownBrowserIds } = await import('../src/launcher/launch.js');
  const dir = await mkdtemp(join(tmpdir(), 'fai-known-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { FAI_HOME: dir };
  assert.deepEqual(await knownBrowserIds(env, 'linux'), []);
  await writeFile(join(dir, 'browsers.json'), JSON.stringify({ everyday: { origin: 'moz-extension://fake' } }));
  assert.deepEqual(await knownBrowserIds(env, 'linux'), ['everyday']);
  await writeFile(join(dir, 'browsers.json'), '{broken');
  assert.equal(await knownBrowserIds(env, 'linux'), null);
});


test('Windows recovery hints cover each quoting branch without changing the environment', async () => {
  const { cliCommand } = await import('../src/cli-command.js');
  const env = Object.freeze({ PATH: '', SystemRoot: 'D:\\Windows' });
  for (const [root, expected] of [
    ['D:\\fai', 'node D:\\fai\\src\\cli.js'],
    ['D:\\fai folder', 'node "D:\\fai folder\\src\\cli.js"'],
    ["D:\\Ada's $FAI`", "node 'D:\\Ada''s $FAI`\\src\\cli.js'"],
  ]) assert.equal(cliCommand({ platform: 'win32', env, root }), expected);
  assert.deepEqual(env, { PATH: '', SystemRoot: 'D:\\Windows' });
});
