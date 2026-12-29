// The pinned panel status surface, against the same fake worker as the chat tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { headlessEnv } from '../scripts/headless-env.mjs';
import { panelPage, ALL_PROVIDERS } from './helpers/chat-panel-fake.js';
let browser;
test.before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  headless: true, env: headlessEnv(), args: ['--no-sandbox'] }); });
test.after(() => browser?.close());
const origin = 'https://shop.example';
const tab = { tabId: 7, origin };
const pending = { requestId: 'strip-request', client: 'Panel test agent', state: 'pending', mode: 'full', origins: [origin],
  currentTab: true, currentTabPage: { ...tab, title: 'Cart' } };
async function load(t, worker = {}) {
  const page = await panelPage(browser, { providers: ALL_PROVIDERS, gecko: true, worker: { panelTab: tab, ...worker } }, { width: 320, height: 720 });
  t.after(async () => {
    try { assert.ok((await page.locator('#panel-strip').boundingBox()).height <= 58); } finally { await page.close(); }
  });
  await page.waitForSelector('#panel-strip');
  return page;
}
const clicks = page => page.evaluate(() => __sent.filter(m => m.surface === 'panel' && m.type !== 'state'));
test('quiet strip is one pinned line at 320px; pending is two, asked level marked, no preselection or focus theft', async t => {
  const page = await load(t);
  assert.match(await page.textContent('#panel-strip'), /shop.example · not shared/);
  const before = await page.locator('#panel-strip').boundingBox();
  assert.ok(before.height <= 30);
  await page.focus('#text');
  await page.evaluate(r => { __scenario.worker.requests = [r]; }, pending);
  await page.waitForFunction(() => document.getElementById('panel-strip').textContent.includes('asks for Act'));
  assert.equal(await page.evaluate(() => document.activeElement.id), 'text');
  assert.deepEqual(await page.locator('#strip-actions button').allTextContents(), ['Use', 'Act (asked for)', 'Deny']);
  assert.equal(await page.locator('#strip-actions [aria-pressed=true]').count(), 0);
  const after = await page.locator('#panel-strip').boundingBox();
  assert.ok(after.height <= 58, `before ${before.height}px, after ${after.height}px`);
  assert.equal(after.y, before.y);
  assert.equal(await page.locator('#strip-line').getAttribute('aria-live'), 'polite');
  await page.evaluate(() => document.getElementById('scroller').scrollTop = 500);
  assert.equal((await page.locator('#panel-strip').boundingBox()).y, before.y);
});
test('Use, Act and Deny send the existing bound request messages', async t => {
  for (const [label, level] of [['Use', 'read-only'], ['Act (asked for)', 'full'], ['Deny', null]]) {
    const page = await load(t, { requests: [pending] });
    await page.getByRole('button', { name: label, exact: true }).click();
    await page.waitForFunction(() => __sent.some(m => m.surface === 'panel' && ['start','deny'].includes(m.type)));
    const sent = (await clicks(page)).find(m => ['start','deny'].includes(m.type));
    assert.equal(sent.type, level ? 'start' : 'deny');
    assert.equal(sent.requestId, pending.requestId);
    assert.equal(sent.tabId, 7);
    assert.equal(sent.origin, origin);
    if (level) assert.equal(sent.level, level);
  }
});
test('working, paused by user, child tab and changed tab: Pause, Resume at held level and Stop', async t => {
  for (const reason of [null, 'paused', 'child_tab', 'tab_changed', 'origin_changed']) {
    const paused = Boolean(reason);
    const page = await load(t, { requests: [{ ...pending, state: paused ? 'paused' : 'active', stateReason: reason }],
      session: { requestId: pending.requestId, tabId: 7, origin, status: paused ? 'paused' : 'active', level: 'interactive' } });
    assert.match(await page.textContent('#strip-line'), paused ? /paused/ : /working/);
    if (paused && await page.getByRole('button', { name: 'Review', exact: true }).count()) {
      assert.equal(await page.locator('#strip-line').evaluate(n => [...n.children].some(child => child.scrollWidth > child.clientWidth)), true);
      await page.getByRole('button', { name: 'Review', exact: true }).click();
      assert.equal(await page.evaluate(() => __reviewOpened), true);
    } else {
      await page.getByRole('button', { name: paused ? 'Resume' : 'Pause', exact: true }).click();
      const sent = (await clicks(page)).find(m => m.type === (paused ? 'start' : 'pause'));
      assert.ok(sent);
      if (!paused) assert.equal(sent.requestId, pending.requestId);
      if (paused) assert.equal(sent.level, 'interactive');
    }
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    assert.ok((await clicks(page)).some(m => m.type === 'stop'));
  }
});
test('another tab or browser gives a location and no authority buttons', async t => {
  for (const request of [{ ...pending, currentTabPage: { tabId: 9, origin } },
    { ...pending, browser: { mine: false, name: 'Other Firefox' } }]) {
    const page = await load(t, { requests: [request] });
    assert.match(await page.textContent('#strip-line'), /another tab|Other Firefox/);
    assert.equal(await page.locator('#strip-actions button').count(), 0);
  }
});
test('purchase and credential approvals retain the window wording, hold and versioned single-use messages', async t => {
  for (const cls of ['purchase', 'secret']) {
    const bundle = { id: 'strip-bundle', requestId: pending.requestId, tabId: 7, version: 3,
      entries: [{ id: 'entry', cls, kind: 'click', label: 'Confirm test', origin, host: 'shop.example', ...(cls === 'purchase' ? { total: 'EUR 84.00' } : {}) }] };
    const page = await load(t, { bundles: [bundle] });
    if (await page.getByRole('button', { name: 'Review', exact: true }).count()) {
      await page.getByRole('button', { name: 'Review', exact: true }).click();
      await page.getByRole('button', { name: 'Deny', exact: true }).click();
      assert.ok((await clicks(page)).some(m => m.type === 'bundle_decision' && m.decision === 'deny'));
      continue;
    }
    assert.match(await page.textContent('#strip-line'), /Click "Confirm test" on shop.example\?/);
    if (cls === 'purchase') assert.match(await page.textContent('#strip-line'), /EUR 84.00 \(as the page shows it\)/);
    assert.equal(await page.getByRole('button', { name: 'Approve once', exact: true }).isDisabled(), true);
    await page.getByRole('button', { name: 'Approve once', exact: true }).click();
    assert.deepEqual((await clicks(page)).find(m => m.type === 'bundle_decision'), { type: 'bundle_decision', bundleId: bundle.id,
      version: 3, decision: 'approve', surface: 'panel', ...tab });
    await page.evaluate(() => __scenario.worker.bundles[0].version++);
    await page.waitForFunction(() => document.getElementById('strip-actions').querySelector('button').disabled);
    await page.getByRole('button', { name: 'Deny', exact: true }).click();
    assert.equal((await clicks(page)).filter(m => m.type === 'bundle_decision').at(-1).decision, 'deny');
  }
});

test('composer Page is Off initially and after a send; Use and Act carry the displayed tab and chosen level', async t => {
  for (const level of ['', 'read-only', 'full']) {
    const page = await load(t);
    assert.equal(await page.inputValue('#page-level'), '');
    await page.selectOption('#page-level', level);
    await page.fill('#text', 'Read this page');
    await page.click('#send');
    await page.waitForFunction(() => __sent.some(m => m.type === 'chat_send'));
    const sent = await page.evaluate(() => __sent.find(m => m.type === 'chat_send'));
    if (level) assert.deepEqual({ ...sent.page, intentId: undefined }, { ...tab, level, intentId: undefined });
    else assert.equal(sent.page, undefined);
    assert.equal(await page.inputValue('#page-level'), '');
  }
});

test('Open agents invite with one click; Queued, Sent and Joined persist in the strip and the list, with copy fallback', async t => {
  const agent = { sessionId: 'ses_panel', host: 'claude', repo: 'sample', wake: 'claude-socket', ready: true };
  const page = await panelPage(browser, { gecko: true, providers: ALL_PROVIDERS, agents: [agent],
    worker: { panelTab: tab } }, { width: 320, height: 720 });
  t.after(() => page.close());
  await page.click('#drawer-toggle');
  await page.selectOption('[data-invite-agent=ses_panel] select', 'full');
  await page.fill('[data-invite-agent=ses_panel] input', 'Compare these plans');
  await page.click('[data-invite-agent=ses_panel] button');
  await page.waitForFunction(() => __sent.some(m => m.type === 'invite'));
  const invite = await page.evaluate(() => __sent.find(m => m.type === 'invite'));
  assert.deepEqual([invite.sessionId, invite.level, invite.tabId, invite.origin, invite.text],
    [agent.sessionId, 'full', 7, origin, 'Compare these plans']);
  for (const [wake, state, stage] of [['queued', 'open', 'Queued'], ['delivered', 'open', 'Sent'], ['delivered', 'joined', 'Joined']]) {
    await page.evaluate(({ wake, state, agent, origin }) => {
      __scenario.worker.session = { requestId: 'invited', tabId: 7, origin, status: 'active', level: 'full' };
      __scenario.worker.requests = [{ requestId: 'invited', client: 'invite', state: 'active', origins: [origin], lease: { tabId: 7 },
        invite: { inviteId: 'inv-panel', state, origin, session: agent, wake: { state: wake } } }];
    }, { wake, state, agent, origin });
    await page.waitForFunction(stage => document.getElementById('strip-line').textContent.includes(stage), stage);
    assert.match(await page.textContent('#strip-line'), /Claude Code/);
    if (stage === 'Joined') assert.match(await page.textContent('#strip-line'), /working/);
    await page.waitForFunction(stage => document.querySelector('[data-invite-status]')?.textContent.includes(stage), stage);
    assert.equal(await page.locator('[data-invite-agent=ses_panel] select').inputValue(), '');
    if (stage === 'Sent') assert.match(await page.textContent('[data-invite-status]'), /join FAI invite inv-panel/);
  }
});

test('reopening the panel restores the last chat and its scroll position', async t => {
  const messages = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, role: i % 2 ? 'agent' : 'user', text: `Message ${i}\n${'Detail '.repeat(20)}` }));
  const page = await panelPage(browser, { providers: ALL_PROVIDERS, worker: { panelTab: tab },
    chats: [{ chatId: 'chat_restore', title: 'Restore me', provider: 'codex', lastActiveAt: new Date().toISOString() }],
    transcripts: { chat_restore: messages } }, { width: 320, height: 720 });
  t.after(() => page.close());
  await page.click('#drawer-toggle');
  await page.click('[data-chat-id=chat_restore]');
  await page.waitForSelector('#messages .message');
  await page.evaluate(() => { document.getElementById('scroller').scrollTop = 137; });
  await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('fai-panel-fake-local') ?? '{}').panelLocation?.scroll === 137);
  await page.reload();
  await page.waitForFunction(() => document.getElementById('title').textContent === 'Restore me');
  assert.equal(await page.evaluate(() => document.getElementById('scroller').scrollTop), 137);
});

test('optional saves: latest line expires, Files retains five, absent field stays invisible and height stays bounded', async t => {
  const page = await load(t);
  assert.equal(await page.locator('#strip-files').isVisible(), false);
  const saves = Array.from({ length: 7 }, (_, i) => ({ id: `saved-${i}`, kind: 'download', name: i ? `file-${i}.pdf` : 'report.pdf',
    bytes: 84 * 1024, mime: 'application/pdf', at: new Date().toISOString() }));
  await page.evaluate(saves => { __scenario.worker.saves = saves; }, saves);
  await page.waitForFunction(() => document.getElementById('strip-latest').textContent === 'Saved report.pdf · 84 KB');
  assert.ok((await page.locator('#panel-strip').boundingBox()).height <= 58);
  await page.locator('#strip-files summary').click();
  assert.equal(await page.locator('#strip-file-list li').count(), 5);
  await page.waitForFunction(() => document.getElementById('strip-latest').hidden, null, { timeout: 7000 });
  assert.equal(await page.locator('#strip-file-list li').count(), 5);
  await page.evaluate(() => { delete __scenario.worker.saves; });
  await page.waitForFunction(() => document.getElementById('strip-files').hidden);
});


test('strip keyboard and narrowest width: controls Tab in order, and neither buttons nor words wrap', async t => {
  const page = await load(t, { requests: [pending] });
  await page.waitForFunction(() => !document.querySelector('#strip-actions button')?.disabled);
  let reached = false;
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press('Tab');
    if (await page.evaluate(() => document.activeElement.closest('#strip-actions') && document.activeElement.textContent === 'Use')) {
      reached = true; break;
    }
  }
  assert.equal(reached, true, 'Tab reaches the strip from the composer');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Act (asked for)');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Deny');
  await page.setViewportSize({ width: 200, height: 720 });
  const size = await page.evaluate(() => ({ height: document.getElementById('panel-strip').offsetHeight,
    lines: [...document.querySelectorAll('#strip-actions button')].map(b => ({ top: b.offsetTop, height: b.offsetHeight,
      whiteSpace: getComputedStyle(b).whiteSpace })) }));
  assert.ok(size.height <= 58);
  assert.equal(new Set(size.lines.map(b => b.top)).size, 1);
  assert.ok(size.lines.every(b => b.whiteSpace === 'nowrap'));
});

test('agent composer Page invites that session, resets Off and holds Send until the invite answers', async t => {
  const agent = { sessionId: 'ses_composer', host: 'claude', repo: 'sample', wake: 'claude-socket', ready: true };
  const page = await panelPage(browser, { gecko: true, providers: ALL_PROVIDERS, agents: [agent],
    agentReads: { ses_composer: { messages: [], readable: true } }, delays: { invite: 400 }, worker: { panelTab: tab } });
  t.after(() => page.close());
  await page.click('#drawer-toggle');
  await page.click('.drawer-open[data-session-id=ses_composer]');
  await page.selectOption('#page-level', 'read-only');
  await page.fill('#text', 'Read these plans');
  await page.click('#send');
  assert.equal(await page.inputValue('#page-level'), '');
  assert.equal(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true);
  const sent = await page.evaluate(() => __sent.find(m => m.type === 'invite'));
  assert.deepEqual([sent.sessionId, sent.level, sent.text], [agent.sessionId, 'read-only', 'Read these plans']);
  await page.waitForFunction(() => !document.getElementById('send').disabled);
  assert.equal(await page.evaluate(() => __sent.some(m => m.type === 'agent_send')), false);
});
test('a first short message remembers the new conversation even without scrolling or closing the panel', async t => {
  const page = await load(t);
  await page.fill('#text', 'Hello');
  await page.click('#send');
  await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('fai-panel-fake-local') ?? '{}').panelLocation?.view === 'chat');
  const id = await page.evaluate(() => JSON.parse(sessionStorage.getItem('fai-panel-fake-local')).panelLocation.id);
  assert.equal(id, await page.evaluate(() => __scenario.chats[0].chatId));
});

test('a long agent name shortens before the site and requested state at 320px', async t => {
  const page = await load(t, { requests: [{ ...pending, client: 'Long agent name '.repeat(30) }] });
  await page.waitForSelector('#strip-line .strip-phase');
  const sizes = await page.evaluate(() => {
    const who = document.querySelector('.strip-who'); const phase = document.querySelector('.strip-phase');
    return { short: who.scrollWidth > who.clientWidth, state: phase.textContent,
      fits: phase.scrollWidth <= phase.clientWidth, height: document.getElementById('panel-strip').offsetHeight };
  });
  assert.equal(sizes.short, true);
  assert.equal(sizes.state, 'asks for Act');
  assert.equal(sizes.fits, true);
  assert.ok(sizes.height <= 58);
  assert.deepEqual(await page.locator('#strip-actions button').allTextContents(), ['Review', 'Deny']);
});

test('Firefox flex coordinate rounding keeps a fully visible request in one click', async t => {
  const page = await load(t, { requests: [pending] });
  await page.evaluate(() => {
    const bounds = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function() {
      const rect = bounds.call(this);
      return this.matches('.strip-phase') ? { ...rect.toJSON(), right: rect.right + 0.0000152587891 } : rect;
    };
    window.dispatchEvent(new Event('resize'));
  });
  assert.deepEqual(await page.locator('#strip-actions button').allTextContents(), ['Use', 'Act (asked for)', 'Deny']);
});

test('Resume requires Review when any fact is cut or the request covers more sites', async t => {
  for (const change of [{ client: 'Long agent name '.repeat(30) }, { origins: [origin, 'https://other.example'] },
    { stateReason: 'child_tab' }, { origins: ['https://' + 'long-site-name'.repeat(6) + '.example'] }]) {
    const request = { ...pending, state: 'paused', lease: { tabId: 7 }, ...change };
    const page = await load(t, { panelTab: { tabId: 7, origin: request.origins[0] }, requests: [request] });
    if (change.stateReason) {
      await page.setViewportSize({ width: 160, height: 720 });
      await page.getByRole('button', { name: 'Review', exact: true }).waitFor();
      // Which part gives way at this width depends on the fonts; some part of the line must be cut.
      assert.equal(await page.locator('#strip-line').evaluate(line => line.scrollWidth > line.clientWidth
        || [...line.children].some(node => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return node.scrollWidth > node.clientWidth || range.getBoundingClientRect().width > node.getBoundingClientRect().width + 0.001;
        })), true);
    }
    assert.deepEqual(await page.locator('#strip-actions button').allTextContents(), ['Review', 'Stop']);
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    assert.equal(await page.evaluate(() => __reviewOpened), true);
  }
});


test('registered host names fit at 320px for one-site requests and Resume, with the repo in the title', async t => {
  for (const paused of [false, true]) {
    const request = { ...pending, owner: { host: 'claude', repo: 'fai-browser' },
      state: paused ? 'paused' : 'pending', stateReason: 'paused', lease: { tabId: 7 } };
    const page = await load(t, { requests: [request], session: paused ? { requestId: request.requestId, tabId: 7, origin, status: 'paused', level: 'read-only' } : null });
    assert.equal(await page.textContent('.strip-who'), 'Claude Code');
    assert.match(await page.getAttribute('#strip-line', 'title'), /Claude Code · fai-browser/);
    assert.deepEqual(await page.locator('#strip-actions button').allTextContents(), paused ? ['Resume', 'Stop'] : ['Use', 'Act (asked for)', 'Deny']);
    await page.getByRole('button', { name: paused ? 'Resume' : 'Use', exact: true }).click();
    assert.ok((await clicks(page)).some(m => m.type === 'start'));
  }
});
test('a registered host with a cut site still requires Review at 320px', async t => {
  const origin = 'https://' + 'long-site-name'.repeat(6) + '.example';
  const page = await load(t, { panelTab: { tabId: 7, origin }, requests: [{ ...pending,
    owner: { host: 'claude', repo: 'fai-browser' }, origins: [origin] }] });
  assert.deepEqual(await page.locator('#strip-actions button').allTextContents(), ['Review', 'Deny']);
});
