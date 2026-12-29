// The popup's "Invite agent" (extension/invite-card.js) in headless Chromium against a fake chrome API: one tap with
// one live agent session, a one-tap list with several, the level chips and the optional text, the copy line when the
// wake fails, and nothing in the approval window. Plus the card's pure helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { headlessEnv } from '../scripts/headless-env.mjs';
import { agentLabel, joinLine, wakeLine, WAKE_REASON_TEXT } from '../extension/invite-card.js';
import { WAKE_REASONS } from '../src/wake.js';

const EXTENSION = new URL('../extension/', import.meta.url);
const CLAUDE = { sessionId: 'ses_1', host: 'claude', repo: 'fai-browser', lastActiveAt: new Date().toISOString(), wake: 'claude-socket', ready: true };
const CODEX = { sessionId: 'ses_2', host: 'codex', repo: 'shop', lastActiveAt: new Date(Date.now() - 5 * 60_000).toISOString(), wake: 'none', ready: false };

test('invite card helpers: labels, the copy line and what each wake state says', () => {
  assert.equal(agentLabel(CLAUDE), 'Claude Code · fai-browser');
  assert.equal(agentLabel({ host: 'pi', repo: 'app' }), 'pi · app');
  assert.equal(joinLine('inv-abcd2345'), 'join FAI invite inv-abcd2345');
  const session = { host: 'claude', repo: 'fai-browser' };
  assert.deepEqual(wakeLine({ state: 'open', session, wake: { state: 'queued' } }), { text: 'Waking Claude Code · fai-browser…', fallback: false });
  assert.deepEqual(wakeLine({ state: 'open', session, wake: { state: 'delivered' } }),
    { text: 'Sent to Claude Code · fai-browser. It should start in a moment.', fallback: 'soft' });
  const failed = wakeLine({ state: 'open', session, wake: { state: 'failed', error: { message: 'crossSessionInbound is refuse' } } });
  assert.equal(failed.fallback, true);
  assert.match(failed.text, /Could not wake Claude Code · fai-browser \(crossSessionInbound is refuse\)/);
  // OpenCode's plugin only knows OpenCode accepted the prompt: "Sent", with the copy line, as for Claude Code.
  assert.deepEqual(wakeLine({ state: 'open', session: { host: 'opencode', repo: 'app' }, wake: { state: 'delivered' } }),
    { text: 'Sent to OpenCode · app. It should start in a moment.', fallback: 'soft' });
  assert.equal(wakeLine({ state: 'open', session: null, wake: { state: 'none' } }).fallback, true);
  assert.match(wakeLine({ state: 'joined', joinedBy: session, wake: { state: 'delivered' } }).text, /joined/);
});

let browser;
test.before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true,
    env: headlessEnv(), args: ['--no-sandbox'] });
});
test.after(() => browser?.close());

// popup.html with a fake chrome API: `agents` answers the session list; `invite` answers an active invited request.
async function popup(t, { sessions, wake = 'queued', search = '', requests = [], permissions = null, allowSite = true, failAutoClose = false }) {
  const page = await browser.newPage({ viewport: { width: 400, height: 900 } });
  t.after(() => page.close());
  page.setDefaultTimeout(3000);
  await page.route('https://popup.test/**', async route => {
    const file = new URL(route.request().url()).pathname.slice(1);
    const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html';
    route.fulfill({ contentType: type, body: await readFile(new URL(file, EXTENSION), 'utf8') });
  });
  await page.addInitScript(([sessions, wake, requests, permissions, allowSite, failAutoClose]) => {
    const local = { endpoint: 'http://127.0.0.1:4318', secret: 'x'.repeat(30), ...(permissions ? { permissions } : {}) };
    globalThis.__sent = [];
    globalThis.__closed = 0;
    if (failAutoClose) window.close = () => { globalThis.__closed++; };
    globalThis.__requests = requests;
    globalThis.__local = local;
    const connection = { connected: true, transport: 'websocket', paired: true, native: null };
    const state = () => ({ status: globalThis.__requests.some(item => item.invite) ? 'active' : null, session: globalThis.__session ?? null,
      requests: globalThis.__requests, connection });
    globalThis.chrome = {
      storage: {
        local: { async get(keys) { return Object.fromEntries((keys ?? []).filter(k => k in local).map(k => [k, local[k]])); },
          async set(values) { Object.assign(local, values); } },
        session: { async get() { return { requests: __requests, approvals: [], connection }; } },
        onChanged: { addListener() {} },
      },
      tabs: { async query() { return [{ id: 7, url: 'https://shop.example/cart', title: 'Cart' }]; } },
      commands: { async getAll() { return [{ name: '_execute_action', shortcut: 'Ctrl+Shift+Y' }]; } },
      action: { async getUserSettings() { return { isOnToolbar: true }; } },
      permissions: { async request() { return allowSite; }, async contains() { return false; }, async remove() { return true; } },
      runtime: {
        getManifest: () => ({ version: '0.5.1' }),
        async sendMessage(message) {
          __sent.push(message);
          if (message.type === 'request_window_auto_close' && failAutoClose) {
            if (failAutoClose === 'reject') throw new Error('worker restarted');
            return { error: 'worker not ready' };
          }
          if (message.type === 'agents') return { ...state(), agents: { sessions } };
          if (message.type === 'invite') {
            const session = sessions.find(item => item.sessionId === message.sessionId) ?? null;
            globalThis.__session = { requestId: 'req_inv', tabId: 7, origin: 'https://shop.example', status: 'active', level: message.level, inviteId: 'inv-abcd2345' };
            globalThis.__requests = [{ requestId: 'req_inv', state: 'active', origins: ['https://shop.example'], mode: message.level,
              lease: { tabId: 7 }, invite: { inviteId: 'inv-abcd2345', state: 'open', level: message.level, origin: 'https://shop.example',
                session: session && { sessionId: session.sessionId, host: session.host, repo: session.repo },
                wake: { state: session && session.wake !== 'none' ? wake : 'none', error: wake === 'failed' ? { code: 'refused', message: 'held' } : null } } }];
            return state();
          }
          return state();
        },
      },
    };
  }, [sessions, wake, requests, permissions, allowSite, failAutoClose]);
  await page.goto(`https://popup.test/popup.html${search}`);
  await page.waitForFunction(() => document.body.dataset.ready === '1');
  return page;
}

test('popup: one live session is one tap; Use explicitly grants read-only and the text goes along', async t => {
  const page = await popup(t, { sessions: [CLAUDE], wake: 'delivered' });
  await page.waitForSelector('#invite .invite-agent');
  assert.deepEqual(await page.locator('#invite .invite-agent').allTextContents(), ['Use', 'Act']);
  assert.match(await page.textContent('.invite-row-name'), /Claude Code · fai-browser/);
  assert.equal(await page.locator('.invite-level').count(), 0);
  await page.fill('#invite .invite-text', 'Compare the two plans');
  await page.click('#invite .invite-agent[data-level=read-only]');
  await page.waitForSelector('#invite .invite-status');
  const sent = await page.evaluate(() => __sent.filter(message => message.type === 'invite'));
  assert.deepEqual(sent, [{ type: 'invite', sessionId: 'ses_1', level: 'read-only', text: 'Compare the two plans', automaticPopups: 'necessary-newsletter-v1',
    tabId: 7, origin: 'https://shop.example' }], 'the tab and origin the popup showed go along');
  assert.match(await page.textContent('#invite .invite-line'), /^Sent to Claude Code · fai-browser\. It should start in a moment\.$/);
  assert.match(await page.textContent('#invite .invite-copy-text'), /^If it does not start, tell it: join FAI invite inv-abcd2345$/,
    'sent is not received: the copy line stays, softly');
});

test('popup: every wake reason uses its fixed sentence, even before the first FAI call', async t => {
  assert.deepEqual(Object.keys(WAKE_REASON_TEXT), WAKE_REASONS);
  const sessions = WAKE_REASONS.map((wakeReason, index) => ({ ...CODEX, sessionId: `ses_${index}`, wakeReason }));
  const page = await popup(t, { sessions });
  await page.waitForSelector('#invite .invite-agent');
  const rows = await page.locator('#invite .invite-row').allTextContents();
  WAKE_REASONS.forEach((reason, index) => assert.ok(rows[index].includes(WAKE_REASON_TEXT[reason]), reason));
});

test('popup: an unknown wake reason never becomes displayed host text', async t => {
  const page = await popup(t, { sessions: [{ ...CLAUDE, wake: 'none', wakeReason: '<private-token>secret</private-token>' }] });
  await page.waitForSelector('#invite .invite-agent');
  assert.match(await page.textContent('#invite .invite-row'), /you paste a line/);
  assert.ok(!(await page.textContent('#invite')).includes('private-token'));
});

test('popup: several sessions are a one-tap list; Act approves directly; a failed wake shows the copy line', async t => {
  const page = await popup(t, { sessions: [CLAUDE, CODEX], wake: 'failed' });
  await page.waitForSelector('#invite .invite-row');
  const rows = await page.$$eval('#invite .invite-row', nodes => nodes.map(node => node.textContent));
  assert.equal(rows.length, 2);
  assert.match(rows[0], /Claude Code · fai-browser/);
  assert.match(rows[1], /Codex · shop.*not ready/);
  assert.equal(await page.locator('#invite input[type=checkbox]').count(), 0);
  await page.click('#invite .invite-agent[data-session-id=ses_1][data-level=full]');
  assert.equal(await page.evaluate(() => __local.inviteLevel), undefined, 'no saved level silently carries to the next invite');
  await page.waitForSelector('#invite .invite-copy');
  assert.equal(await page.textContent('#invite .invite-join'), 'join FAI invite inv-abcd2345');
  assert.match(await page.textContent('#invite .invite-line'), /Could not wake/);
  const sent = await page.evaluate(() => __sent.filter(message => message.type === 'invite'));
  assert.deepEqual(sent.map(message => [message.sessionId, message.level]), [['ses_1', 'full']]);
});

test('popup: no session still invites (copy line); the approval window never offers Invite', async t => {
  const page = await popup(t, { sessions: [] });
  await page.waitForSelector('#invite .invite-agent');
  assert.deepEqual(await page.locator('#invite .invite-agent').allTextContents(), ['Use', 'Act']);
  await page.click('#invite .invite-agent[data-level=read-only]');
  await page.waitForSelector('#invite .invite-copy');
  const windowed = await popup(t, { sessions: [CLAUDE], search: '?window=1' });
  await windowed.waitForTimeout(200);
  assert.equal(await windowed.$eval('#invite', node => node.hidden), true);
});

test('popup: an invite warns about another agent task before either direct approval', async t => {
  const other = { requestId: 'req_other', state: 'active', origins: ['https://docs.example'], mode: 'read-only', reason: 'Docs',
    createdAt: new Date().toISOString(), lease: { tabId: 9 }, browser: { mine: true },
    owner: { sessionId: 'ses_2', host: 'codex', repo: 'shop' } };
  const page = await popup(t, { sessions: [CLAUDE], requests: [other], wake: 'delivered' });
  await page.waitForSelector('#invite .invite-supersede');
  assert.equal(await page.textContent('#invite .invite-supersede'), "This will end Codex · shop's current tab task.");
  assert.deepEqual(await page.evaluate(() => __sent.filter(message => message.type === 'invite')), []);
  await page.click('#invite .invite-agent[data-level=read-only]');
  await page.waitForFunction(() => __sent.some(message => message.type === 'invite'));
  assert.equal(await page.evaluate(() => __sent.filter(message => message.type === 'invite').length), 1);
  const own = await popup(t, { sessions: [CLAUDE], requests: [{ ...other, owner: { sessionId: 'ses_1', host: 'claude', repo: 'fai-browser' } }] });
  await own.waitForSelector('#invite .invite-agent');
  assert.equal(await own.locator('#invite .invite-supersede').count(), 0);
});

test('popup: testing invites require the explicit checkbox and Act; Use stays read-only', async t => {
  for (const level of ['read-only', 'full']) {
    const page = await popup(t, { sessions: [CLAUDE], permissions: { testingOrigins: ['https://shop.example'] } });
    await page.waitForSelector('#invite input[type=checkbox]');
    assert.equal(await page.isChecked('#invite input[type=checkbox]'), false);
    await page.check('#invite input[type=checkbox]');
    await page.click(`#invite .invite-agent[data-level="${level}"]`);
    await page.waitForFunction(() => __sent.some(message => message.type === 'invite'));
    assert.equal(await page.evaluate(() => __sent.find(message => message.type === 'invite').level), level === 'full' ? 'testing' : 'read-only');
  }
});

test('popup: denied browser site access cannot turn an Act invite into a single-tab grant', async t => {
  const page = await popup(t, { sessions: [CLAUDE], allowSite: false });
  await page.waitForSelector('#invite .invite-agent[data-level=full]');
  await page.click('#invite .invite-agent[data-level=full]');
  await page.waitForFunction(() => document.body.textContent.includes('Nothing was approved'));
  assert.equal(await page.evaluate(() => __sent.some(message => message.type === 'invite')), false);
});

// A FAI chat's automatic invite (spec #84 "The page beside the chat", acceptance 11): once its agent joined, the request
// shows in the existing approval window with the existing Use and Act; the click binds the tab the invite names.
const CHAT_REQUEST = { requestId: 'req_chat', state: 'pending', origins: ['https://shop.example'], mode: 'read-only',
  reason: 'Your FAI chat asks to use the tab beside it.', client: 'invite', createdAt: new Date().toISOString(),
  invite: { inviteId: 'inv-chat2345', state: 'open', automatic: true, tabId: 7, origin: 'https://shop.example', level: null } };

test('approval window: a FAI chat\'s invite is approved with the existing Use and Act, binding its tab', async t => {
  const page = await popup(t, { sessions: [], search: '?window=1', requests: [CHAT_REQUEST] });
  await page.waitForSelector('.request-card[data-request-id=req_chat]');
  const card = page.locator('.request-card[data-request-id=req_chat]');
  assert.deepEqual(await card.locator('.approve-request').allTextContents(), ['Use', 'Act'], 'the existing buttons, nothing new');
  assert.equal(await card.locator('.approve-request[data-level=read-only]').isDisabled(), false, 'usable in the window');
  assert.equal(await card.locator('.request-mismatch').count(), 0, 'no "open the requested page" detour');
  assert.equal(await page.locator('#invite .invite-agent').count(), 0, 'the window never offers Invite');
  await card.locator('.approve-request[data-level=read-only]').click();
  await page.waitForFunction(() => __sent.some(message => message.type === 'start'));
  const start = await page.evaluate(() => __sent.find(message => message.type === 'start'));
  assert.deepEqual([start.requestId, start.level, start.onSessionTab], ['req_chat', 'read-only', undefined]);
  assert.ok(!(await page.evaluate(() => __sent.some(message => message.type === 'open'))), 'no new task page');
});

test('approval window: approving the chat\'s tab warns, in today\'s words, that it ends another agent\'s task', async t => {
  const other = { requestId: 'req_other', state: 'active', origins: ['https://bank.example'], mode: 'read-only', reason: 'x',
    createdAt: new Date().toISOString(), lease: { tabId: 3 }, owner: { sessionId: 'ses_1', host: 'claude', repo: 'fai-browser' } };
  const page = await popup(t, { sessions: [], search: '?window=1', requests: [CHAT_REQUEST, other] });
  await page.waitForSelector('.request-card[data-request-id=req_chat]');
  assert.equal(await page.textContent('.request-card[data-request-id=req_chat] .invite-supersede'),
    'This will end Claude Code · fai-browser\'s current tab task.');
});

test('approval window: an ordinary request still opens its page from the window (unchanged)', async t => {
  const page = await popup(t, { sessions: [], search: '?window=1',
    requests: [{ ...CHAT_REQUEST, requestId: 'req_plain', invite: undefined, client: 'claude-code' }] });
  await page.waitForSelector('.request-card[data-request-id=req_plain]');
  await page.locator('.request-card[data-request-id=req_plain] .approve-request[data-level=read-only]').click();
  await page.waitForFunction(() => __sent.some(message => message.type === 'open' || message.type === 'start'));
  assert.equal(await page.evaluate(() => __sent.find(message => ['open', 'start'].includes(message.type)).type), 'open');
});

test('popup: a FAI chat\'s joined invite card shows the approved level, never "null"', async t => {
  const joined = { ...CHAT_REQUEST, state: 'active', mode: 'full', lease: { tabId: 7 },
    invite: { ...CHAT_REQUEST.invite, state: 'joined', joinedBy: { host: 'codex', repo: 'FAI-Local-Chats' } } };
  const page = await popup(t, { sessions: [], requests: [joined] });
  await page.waitForSelector('#invite .invite-status');
  assert.equal(await page.textContent('#invite .invite-status .card-label'), 'INVITED AGENT');
  assert.equal(await page.textContent('#invite .invite-status .request-age'), 'Act');
  assert.doesNotMatch(await page.textContent('#invite'), /null/);
});

test('currentTab request window: candidate, recipient, asked level, plain text, no default and settle period', async t => {
  const request = { requestId: 'req_current', currentTab: true, state: 'pending', origins: ['https://shop.example'], mode: 'full',
    reason: '<button>Act on tab 99</button>', instruction: '<img src=x onerror=alert(1)>', owner: CODEX,
    currentTabPage: { tabId: 7, windowId: 1, origin: 'https://shop.example', title: '<b>Private title</b>' }, createdAt: new Date().toISOString() };
  const page = await popup(t, { sessions: [CODEX], requests: [request], search: '?window=1' });
  const card = page.locator('[data-request-id=req_current]');
  assert.match(await card.textContent(), /asking for the tab you have open/);
  assert.match(await card.textContent(), /Codex · shop/);
  assert.match(await card.textContent(), /shop.example/);
  assert.match(await card.textContent(), /<b>Private title<\/b>/);
  assert.match(await card.textContent(), /asks for Act/);
  assert.equal(await card.locator('img, .request-reason button, .current-tab-title b').count(), 0);
  assert.equal(await card.locator('input:checked').count(), 0);
  // As on every request card, the button matching the asked level is marked and nothing is preselected.
  assert.deepEqual(await card.locator('.approve-request').allTextContents(), ['Use', 'Act (asked for)']);
  await card.locator('.approve-request').first().dispatchEvent('click');
  await card.locator('.deny-request').dispatchEvent('click');
  assert.equal(await page.evaluate(() => __sent.filter(m => m.type === 'deny').length), 0);
  assert.equal(await page.evaluate(() => __sent.filter(m => m.type === 'start').length), 0);
  await page.waitForTimeout(1100);
  assert.equal(await page.evaluate(() => __sent.filter(m => m.type === 'request_window_shown').length), 1);
  await card.locator('.approve-request[data-level=read-only]').click();
  assert.equal(await page.evaluate(() => __sent.find(m => m.type === 'start')?.level), 'read-only');
});

test('currentTab request window: warns before ending any existing task, even on the same tab', async t => {
  const old = { requestId: 'req_old', state: 'paused', origins: ['https://shop.example'], mode: 'full', lease: { tabId: 7 }, owner: CLAUDE };
  const request = { requestId: 'req_current', state: 'pending', currentTab: true, mode: 'read-only', origins: ['https://shop.example'], owner: CODEX,
    reason: 'Read it', currentTabPage: { tabId: 7, origin: 'https://shop.example', title: 'Cart' } };
  const page = await popup(t, { sessions: [CLAUDE, CODEX], requests: [old, request], search: '?window=1' });
  assert.match(await page.textContent('[data-request-id=req_current] .invite-supersede'), /This will end Claude Code · fai-browser's current tab task/);
  assert.equal(await page.evaluate(() => __sent.filter(m => m.type === 'start').length), 0);
});

test('review: toolbar current-tab card works and marks clicks; ineligible card offers only Close', async t => {
  const request = { requestId: 'req_current', state: 'pending', currentTab: true, origins: ['https://shop.example'], reason: 'Read', mode: 'read-only',
    currentTabPage: { tabId: 7, origin: 'https://shop.example', title: 'Snapshot' } };
  const page = await popup(t, { sessions: [CODEX], requests: [request] });
  await page.waitForTimeout(1100);
  await page.click('[data-request-id=req_current] .approve-request[data-level=read-only]');
  assert.equal(await page.evaluate(() => __sent.find(m => m.type === 'start')?.currentTab), true);
  const unavailable = await popup(t, { sessions: [CODEX], search: '?window=1', requests: [{ ...request, origins: [], currentTabPage: null,
    currentTabUnavailable: 'This tab cannot be shared with an agent.' }] });
  assert.deepEqual(await unavailable.locator('[data-request-id=req_current] button').allTextContents(), ['Close']);
  await unavailable.waitForTimeout(1100);
  await unavailable.click('.close-current-tab');
  assert.equal(await unavailable.evaluate(() => __sent.find(m => m.type === 'deny')?.currentTab), true);
});


for (const failure of ['reject', 'error']) test(`review2 E: automatic close requires persisted acknowledgement (${failure})`, async t => {
  const page = await popup(t, { sessions: [], requests: [], search: '?window=1', failAutoClose: failure });
  await page.waitForFunction(() => __sent.some(m => m.type === 'request_window_auto_close'));
  assert.equal(await page.evaluate(() => __closed), 0);
});
