// Count calls rather than elapsed time: the worker command paths and page.js are real; only the browser transport,
// lease validation and navigation watcher are replaced. Instrument the private observe too, so dispatch and popup
// work cannot hide full observations behind one transport call.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { assertObservationCeilings } from './helpers/observation-counts.js';
import { headlessEnv } from '../scripts/headless-env.mjs';

const workerSource = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
const pageSource = (await readFile(new URL('../extension/page.js', import.meta.url), 'utf8')).replace(
  'function observe({ blocks: withBlocks = true, terms, forbid, allow, sites, expectText } = {}) {',
  '$&\n    globalThis.observationCounts[withBlocks ? "full" : "light"]++;').replace(
  'function nuisanceChoice(operation, terms, consent = lastConsent, overlay = lastOverlay) {',
  '$&\n    globalThis.nuisanceChecks = (globalThis.nuisanceChecks ?? 0) + 1;').replace(
  'globalThis.__faiPage = {',
  "$& legacyNuisancePresent: () => Boolean(nuisanceChoice('cookies_necessary', currentTerms) || nuisanceChoice('newsletter_dismiss', currentTerms)),");
assert.match(pageSource, /globalThis\.observationCounts\[withBlocks/, 'the private observe counter must be installed');
let browser;
test.before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    headless: true, env: headlessEnv(), args: ['--no-sandbox'] });
});
test.after(() => browser?.close());

const cookie = '<div id="onetrust-banner-sdk" style="position:fixed;inset:0;background:white;z-index:20">'
  + '<p>We use cookies and optional tracking.</p><button type="button" onclick="this.parentElement.remove()">Reject all</button>'
  + '<button type="button">Accept all</button></div>';
const newsletter = '<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:white;z-index:10">'
  + '<h2>Subscribe to our newsletter</h2><input type="email"><button type="button" onclick="this.parentElement.remove()">Close</button></div>';

async function harness(t, body = '') {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  t.after(() => page.close());
  await page.route('https://observe.test/**', route => route.fulfill({ contentType: 'text/html',
    body: `<!doctype html><title>Observation fixture</title><body><h1>Article</h1><p>Quiet content.</p>${body}` }));
  await page.goto('https://observe.test/');
  await page.evaluate(() => { globalThis.observationCounts = { full: 0, light: 0 }; });
  await page.addScriptTag({ path: new URL('../extension/input.js', import.meta.url).pathname });
  await page.addScriptTag({ content: pageSource });
  const calls = [];
  const event = () => ({ addListener() {}, removeListener() {} });
  const context = vm.createContext({ URL, AbortSignal, AbortController, setTimeout, clearTimeout, setInterval() {},
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} }, session: { set: async () => {} }, onChanged: event() },
      runtime: { onMessage: event(), onStartup: event(), onInstalled: event() },
      action: { setBadgeText: async () => {}, setTitle: async () => {} },
      tabs: { onCreated: event(), onActivated: event(), onRemoved: event(), onUpdated: event() },
    },
    transport: async (_tabId, method, args = []) => {
      calls.push(method);
      return page.evaluate(async ([method, args]) => __faiPage[method](...args), [method, args]);
    },
  });
  vm.runInContext(workerSource, context);
  vm.runInContext(`
    session = { leaseId: 'lease', tabId: 7, origin: 'https://observe.test', status: 'active', level: 'read-only',
      automaticPopups: AUTOMATIC_POPUPS_POLICY, terms: ['find', 'article'] };
    send = async () => ({ valid: true });
    assertTab = async () => ({ id: 7, url: 'https://observe.test/' });
    callPage = transport;
    devRead = async () => null;
    watchNavigation = () => ({ started: false, urlChanged: false, dispose() {} });
    globalThis.command = { version: 3, id: 'measure', deadline: Date.now() + 30000,
      lease: { id: 'lease', tabId: 7 }, allowedOrigins: ['https://observe.test'],
      args: { level: 'read-only', action: { type: 'scroll', direction: 'down' }, expectedRevision: 'unused', capture: false } };
  `, context);
  return { page, context, calls,
    async run(method) {
      // An act starts with an existing offer. Its setup observation is outside the measurement.
      if (method === 'act') context.command.args.expectedRevision = await page.evaluate(() => __faiPage.observe().revision);
      calls.length = 0;
      await page.evaluate(() => { observationCounts = { full: 0, light: 0 }; });
      const result = await vm.runInContext(method === 'act' ? 'executeCommand(command)' : 'observeCommand(command)', context);
      const counts = { calls: calls.length, ...await page.evaluate(() => observationCounts) };
      return { result: JSON.parse(JSON.stringify(result)), counts };
    } };
}

for (const [fixture, body] of [['quiet', ''], ['cookie', cookie]]) {
  for (const method of ['observe', 'act']) {
    test(`${fixture}: fixed page-call and full-observation ceilings per ${method}`, async t => {
      const h = await harness(t, body);
      const { result, counts } = await h.run(method);
      t.diagnostic(JSON.stringify({ fixture, method, ...counts, methods: h.calls }));
      const expected = fixture === 'quiet' ? { calls: 1, full: 1, light: method === 'act' ? 1 : 0 } : { calls: 3, full: 2, light: method === 'act' ? 7 : 6 };
      assertObservationCeilings(counts, expected);
      const observation = result.observation ?? result;
      assert.equal(observation.url, 'https://observe.test/');
      if (fixture === 'cookie') {
        assert.deepEqual(observation.automatic.map(({ operation, outcome, reason }) => ({ operation, outcome, reason })),
          [{ operation: 'cookies_necessary', outcome: 'dismissed', reason: 'popup_gone_or_changed' }]);
        assert.equal(await h.page.locator('#onetrust-banner-sdk').count(), 0);
      }
    });
  }
}

for (const type of ['click', 'submit_field', 'press']) {
  test(`${type}: final activation keeps one light observation per act`, async t => {
    const h = await harness(t, '<form id="contact" onsubmit="event.preventDefault()"><label>Name <input value="Example"></label><button>Send</button></form>');
    vm.runInContext("session.level = 'full'; command.args.level = 'full';", h.context);
    const target = await h.page.evaluate(type => {
      const observation = __faiPage.observe();
      if (type === 'press') document.querySelector('button').focus();
      return observation.controls.find(control => control.label === (type === 'submit_field' ? 'Name' : 'Send')).id;
    }, type);
    h.context.command.args.action = type === 'press' ? { type, key: 'Space' } : { type, target };
    const { counts } = await h.run('act');
    t.diagnostic(JSON.stringify({ type, ...counts }));
    assert.deepEqual(counts, { calls: 1, full: 1, light: 1 });
  });
}

test('one clearing call preserves cookie-first receipts for both popups and returns no unused observation', async t => {
  const h = await harness(t, `${newsletter}${cookie}`);
  const { result, counts } = await h.run('observe');
  assert.deepEqual(result.automatic.map(item => [item.operation, item.outcome]),
    [['cookies_necessary', 'dismissed'], ['newsletter_dismiss', 'dismissed']]);
  assert.ok(counts.calls <= 3, JSON.stringify(counts));
  assert.ok(counts.full <= 2, JSON.stringify(counts));
  assert.equal(h.calls.filter(method => method === 'clearNuisances').length, 1);
  assert.equal(Object.hasOwn(result, 'nuisancePresent'), false, 'the hint stays inside the worker');
  const cleared = await h.page.evaluate(() => __faiPage.clearNuisances({ reportObservation: false }));
  assert.equal(Object.hasOwn(cleared, 'observation'), false);
});

test('a same-origin newsletter frame still reports frame_unsupported when the top has no overlay', async t => {
  const h = await harness(t, '<iframe style="width:700px;height:400px;border:0"></iframe>');
  await h.page.evaluate(body => { document.querySelector('iframe').srcdoc = body; }, newsletter);
  await h.page.frameLocator('iframe').locator('[role=dialog]').waitFor();
  const { result, counts } = await h.run('observe');
  assert.equal(result.overlay, undefined);
  assert.deepEqual(result.nuisancePending, [{ operation: 'newsletter_dismiss', reason: 'frame_unsupported' }]);
  assert.ok(counts.calls <= 2, JSON.stringify(counts));
  assert.ok(counts.full <= 1, JSON.stringify(counts));
  assert.equal(await h.page.frameLocator('iframe').locator('[role=dialog]').count(), 1);
});

test('batching preserves the cookie stop and the remaining shared attempt without extra newsletter pending reasons', async t => {
  const blocked = await harness(t, `${newsletter}${cookie.replace('Reject all', 'Settings')}`);
  const { result } = await blocked.run('observe');
  assert.equal(result.automatic, undefined);
  assert.deepEqual(result.nuisancePending, [{ operation: 'cookies_necessary', reason: 'no_clear_cookie_choice' }]);
  const last = await harness(t, cookie);
  const first = await last.run('observe');
  assert.equal(first.result.automatic.length, 1);
  await last.page.evaluate(body => { document.body.insertAdjacentHTML('beforeend', body); }, cookie.replace('Reject all', 'Necessary cookies only') + newsletter);
  const next = await last.run('observe');
  assert.deepEqual(next.result.automatic.map(item => item.operation), ['cookies_necessary']);
  assert.equal(next.result.nuisancePending, undefined);
  assert.equal(await last.page.locator('[role=dialog]').count(), 1);
});

test('receipt-only clearing checks a changed revision before using targets', async t => {
  const h = await harness(t, cookie);
  await h.page.evaluate(() => __faiPage.observe());
  await h.page.evaluate(() => {
    const choice = document.querySelector('#onetrust-banner-sdk button');
    choice.textContent = 'Accept all';
  });
  const cleared = await h.page.evaluate(() => __faiPage.clearNuisances({ enabled: true, reportObservation: false,
    remaining: 2, deadline: Date.now() + 2000, terms: ['find', 'article'], allow: ['navigate'] }));
  assert.equal(cleared.attempted, 0);
  assert.deepEqual(cleared.nuisancePending, [{ operation: 'cookies_necessary', reason: 'no_clear_cookie_choice' }]);
  assert.equal(await h.page.locator('#onetrust-banner-sdk').count(), 1);
});

test('a lost batch reply cannot replay either automatic press on the next observation', async t => {
  const h = await harness(t, `${newsletter}${cookie}`);
  await h.page.evaluate(() => { globalThis.popupPresses = 0; document.addEventListener('pointerdown', () => popupPresses++); });
  vm.runInContext(`
    let batchReplyLost = false;
    callPage = async (...args) => {
      const result = await transport(...args);
      if (args[1] === 'clearNuisances' && !batchReplyLost) {
        batchReplyLost = true;
        throw new Error('Simulated lost batch reply after dispatch');
      }
      return result;
    };
  `, h.context);
  const first = await h.run('observe');
  assert.equal(first.result.automatic.length, 1);
  assert.equal(first.result.automatic[0].outcome, 'unavailable');
  assert.equal(first.result.automatic[0].reason, 'input_unavailable');
  assert.equal(await h.page.locator('#onetrust-banner-sdk,[role=dialog]').count(), 0);
  await h.page.evaluate(body => { document.body.insertAdjacentHTML('beforeend', body); }, cookie);
  const next = await h.run('observe');
  assert.equal(next.result.automatic, undefined, 'neither automatic press is replayed');
  assert.equal(await h.page.evaluate(() => popupPresses), 2);
  assert.deepEqual(next.result.nuisancePending, [{ operation: 'cookies_necessary', reason: 'attempt_limit' }]);
  assert.equal(await h.page.locator('#onetrust-banner-sdk').count(), 1);
});

test('dismissing a newsletter does not restart the cookie pass when a banner appears afterwards', async t => {
  const h = await harness(t, newsletter);
  await h.page.evaluate(body => {
    document.querySelector('[role=dialog] button').onclick = event => {
      event.target.parentElement.remove();
      document.body.insertAdjacentHTML('beforeend', body);
    };
  }, cookie);
  const { result } = await h.run('observe');
  assert.deepEqual(result.automatic.map(item => item.operation), ['newsletter_dismiss']);
  assert.equal(result.nuisancePending, undefined);
  assert.equal(await h.page.locator('#onetrust-banner-sdk').count(), 1);
});

for (const lostAfterPress of [false, true]) {
  test(`a lost clearing reply spends one worker attempt (after press: ${lostAfterPress})`, async t => {
    const h = await harness(t, cookie);
    vm.runInContext(`
      let loseReply = true;
      callPage = async (...args) => {
        if (args[1] === 'clearNuisances' && loseReply) {
          loseReply = false;
          if (${lostAfterPress}) await transport(...args);
          throw new Error('Lost clearing reply');
        }
        return transport(...args);
      };
    `, h.context);
    await h.run('observe');
    // Remove an unpressed cookie so this assertion isolates the remaining newsletter budget.
    await h.page.evaluate(body => {
      document.querySelector('#onetrust-banner-sdk')?.remove();
      document.body.insertAdjacentHTML('beforeend', body);
    }, newsletter);
    const { result } = await h.run('observe');
    assert.deepEqual(result.automatic?.map(item => [item.operation, item.outcome]), [['newsletter_dismiss', 'dismissed']]);
    assert.equal(await h.page.locator('[role=dialog]').count(), 0);
  });
}

test('spent budget still reports a non-modal newsletter when the quiet hint is false', async t => {
  const h = await harness(t, `${newsletter}${cookie}`);
  await h.run('observe');
  await h.page.evaluate(body => { document.body.insertAdjacentHTML('beforeend', body); },
    newsletter.replace('aria-modal="true"', '').replace('inset:0', 'inset:auto 0 0;height:150px'));
  const raw = await h.page.evaluate(() => __faiPage.observe());
  assert.equal(raw.nuisancePresent, false);
  assert.equal(raw.overlay?.kind, 'newsletter');
  const { result } = await h.run('observe');
  assert.deepEqual(result.nuisancePending, [{ operation: 'newsletter_dismiss', reason: 'attempt_limit' }]);
});

for (const revoke of ['stop', 'cancel', 'deadline']) {
  test(`combined clearing blocks the newsletter press after cookie ${revoke}`, async t => {
    const h = await harness(t, `${newsletter}${cookie}`);
    vm.runInContext("chrome.runtime.id = 'fixture';", h.context);
    await h.page.exposeBinding('popupBroker', async (_source, message) => {
      h.context.brokerMessage = message;
      return JSON.parse(JSON.stringify(await vm.runInContext(`
        (brokerMessage.kind === 'fai-click-delay' ? clickDelay : framePointCheck)(brokerMessage,
          { id: 'fixture', tab: { id: 7 }, frameId: 0, url: 'https://observe.test/' })
      `, h.context)));
    });
    await h.page.exposeBinding('revokeAfterCookie', async () => {
      vm.runInContext(revoke === 'stop' ? "session.status = 'stopped'"
        : revoke === 'cancel' ? "cancelled.add('measure')" : 'session.automaticGuard.deadline = 0', h.context);
    });
    await h.page.evaluate(() => {
      globalThis.chrome = { runtime: { id: 'fixture', sendMessage: message => popupBroker(message) } };
      const click = __faiInput.click;
      __faiInput.click = async (el, options) => {
        const result = await click(el, options);
        if (el.textContent === 'Reject all') await revokeAfterCookie();
        return result;
      };
      globalThis.newsletterPresses = 0;
      document.querySelector('[role=dialog] button').addEventListener('pointerdown', () => newsletterPresses++);
    });
    if (revoke === 'deadline') await h.run('observe');
    else await assert.rejects(h.run('observe'), error => ['session_inactive', 'stopped'].includes(error.code));
    assert.equal(await h.page.locator('#onetrust-banner-sdk').count(), 0, 'cookie press landed');
    assert.equal(await h.page.locator('[role=dialog]').count(), 1);
    assert.equal(await h.page.evaluate(() => newsletterPresses), 0);
  });
}

test('a popup arriving after a quiet read waits for the next call and makes the earlier revision stale', async t => {
  const h = await harness(t);
  h.context.appear = () => h.page.evaluate(body => { document.body.insertAdjacentHTML('beforeend', body); }, cookie);
  vm.runInContext(`
    let appeared = false;
    callPage = async (...args) => {
      const result = await transport(...args);
      if (args[1] === 'observe' && !appeared) { appeared = true; await appear(); }
      return result;
    };
  `, h.context);
  const first = await h.run('observe');
  assert.equal(first.result.automatic, undefined);
  assert.equal(await h.page.locator('#onetrust-banner-sdk').count(), 1);
  const code = await h.page.evaluate(async revision => {
    try { await __faiPage.execute({ type: 'scroll', direction: 'down' }, revision, { quietMs: 1, capMs: 50 }); }
    catch (error) { return error.code; }
  }, first.result.revision);
  assert.equal(code, 'stale');
  const next = await h.run('observe');
  assert.equal(next.result.automatic[0].outcome, 'dismissed');
});

test('a quiet observation derives its hint without repeating nuisance inspection', async t => {
  const h = await harness(t);
  const hint = await h.page.evaluate(() => {
    globalThis.nuisanceChecks = 0;
    const observation = __faiPage.observe();
    return { present: observation.nuisancePresent, checks: nuisanceChecks };
  });
  assert.deepEqual(hint, { present: false, checks: 0 });
});

test('the derived hint equals the old clearing inspection for candidates, pending reasons and frames', async t => {
  for (const body of ['', cookie, cookie.replace('Reject all', 'Settings'), newsletter,
    newsletter.replace('<input type="email">', '<input type="email" value="entered@example.test">'),
    newsletter.replace('aria-modal="true"', '').replace('inset:0', 'inset:auto 0 0;height:150px'),
    '<iframe style="width:700px;height:400px;border:0"></iframe>']) {
    const h = await harness(t, body);
    if (body.startsWith('<iframe')) {
      await h.page.evaluate(body => { document.querySelector('iframe').srcdoc = body; }, newsletter);
      await h.page.frameLocator('iframe').locator('[role=dialog]').waitFor();
    }
    const hints = await h.page.evaluate(() => {
      const observation = __faiPage.observe({ terms: ['find', 'article'] });
      return { derived: observation.nuisancePresent, legacy: __faiPage.legacyNuisancePresent() };
    });
    assert.equal(hints.derived, hints.legacy, body);
  }
});
