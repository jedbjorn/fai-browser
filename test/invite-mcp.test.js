// Invites and wakes end to end through the spawned MCP server (src/mcp.js + src/mcp-session.js) and the real daemon
// with a fake hub: the session registers after initialize, an invite wakes it through a fake Claude Code messaging
// socket (or a fake `codex queue`), fai_browser_open {inviteId} returns the page, Approve and Resume wake the owner,
// and stdio close unregisters it. Every socket, binary and environment here is a throwaway this test makes: no real
// Claude Code or Codex session is ever reachable from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDaemon } from '../src/daemon.js';
import { call, createFakeHub } from './helpers/fake-hub.js';
import { ORIGIN, link } from './runtime-fixtures.js';
import { WINDOWS } from './helpers/platform.js';
import { fakeCodex, spawnClaudeMcp, startFakeClaudeSocket, startFakePiSocket } from './helpers/fake-agents.js';

const SECRET_TITLE = 'Payroll - TOP SECRET 5521';
const SECRET_TEXT = 'Salary of Ada Lovelace: 98,765';
const PAGES = {
  '/': { title: SECRET_TITLE, text: SECRET_TEXT, controls: [link('1', 'About', '/about')] },
  '/about': { title: 'About', text: 'About us', controls: [link('1', 'Home', '/')] },
};

async function until(predicate, what, ms = 8000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(20);
  }
}

async function setup(t, { clientName = 'claude-code', env = {}, socket = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'fai-invite-mcp-'));
  const hub = createFakeHub({ bridgeOptions: { pages: PAGES } });
  const daemon = createDaemon({ home, env: {}, port: 0, hub });
  await daemon.listen();
  const fake = socket ? await startFakeClaudeSocket(t) : null;
  // Built from scratch: never the test runner's own environment (which may be a real Claude Code session's).
  const mcpEnv = {
    PATH: process.env.PATH, HOME: home, FAI_HOME: home, FAI_DAEMON_PORT: String(daemon.port), FAI_MCP_APPROVAL_WAIT_MS: '1500',
    ...(fake ? { CLAUDE_CODE_MESSAGING_SOCKET: fake.path, CLAUDE_CODE_MESSAGING_TOKEN: fake.token } : {}),
    CLAUDE_CODE_SESSION_ID: '00000000-test-session', CLAUDE_PROJECT_DIR: '/somewhere/private/my-project',
    ...env,
  };
  const mcp = await spawnClaudeMcp(t, mcpEnv);
  t.after(async () => {
    await mcp.close();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: clientName, version: 'test' } });
  mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const api = (method, path, body) => call(daemon.port, method, path, body, { token: daemon.token });
  const session = await until(async () => (await api('GET', '/v1/status')).body.sessions?.[0], 'the MCP server to register');
  return { home, hub, daemon, mcp, api, fake, session, mcpEnv };
}

const text = result => result.content.map(block => block.text ?? '').join('\n');
// The invite and its wake as the popup sees them (a client without the owner's session sees only id and state).
const inviteOf = (ctx, requestId) => ctx.hub.published.at(-1)?.find(view => view.requestId === requestId)?.invite;

test('MCP: registers after initialize as Claude Code with its socket; the repo is the folder name only', async t => {
  const ctx = await setup(t);
  assert.equal(ctx.session.host, 'claude');
  assert.equal(ctx.session.wake, 'claude-socket');
  assert.equal(ctx.session.wakeReason, 'ok');
  assert.equal(ctx.session.repo, 'my-project');
  const status = await ctx.mcp.callTool('fai_browser_status', {});
  assert.match(text(status), new RegExp(`agent session: ${ctx.session.sessionId} \\(claude, wake claude-socket\\)`));
  assert.ok(!text(status).includes('/somewhere/private'), 'never the path');
  const code = await ctx.mcp.close();
  assert.equal(code, 0);
  await until(async () => (await ctx.api('GET', '/v1/status')).body.sessions.length === 0, 'stdio close to unregister');
});

test('MCP: an invite wakes the session through its own socket with the FAI text only; open {inviteId} returns the page', async t => {
  const ctx = await setup(t);
  const reply = await ctx.hub.emit({ type: 'invite', tabId: 7, origin: ORIGIN, title: SECRET_TITLE, level: 'reversible',
    sessionId: ctx.session.sessionId, text: 'Summarise this page for me', browserId: 'b1' });
  assert.ok(reply.leaseId, JSON.stringify(reply));
  const inviteId = reply.invite.inviteId;
  const message = await until(() => ctx.fake.received[0], 'the wake on the fake socket');
  assert.equal(message.type, 'user');
  assert.equal(message.message.role, 'user');
  const wake = message.message.content;
  assert.match(wake, /^\[FAI Browser\] The user invited you/);
  assert.match(wake, new RegExp(`fai_browser_open with \\{"inviteId": "${inviteId}"\\}`));
  assert.match(wake, /"Summarise this page for me"/);
  // Deep scan: the wake carries no page title, text, URL or origin.
  for (const secret of [SECRET_TITLE, 'TOP SECRET', SECRET_TEXT, 'Lovelace', ORIGIN, 'example.com']) {
    assert.ok(!wake.includes(secret), `the wake must not contain ${secret}`);
  }
  await until(async () => inviteOf(ctx, reply.requestId)?.wake.state === 'delivered',
    'the delivered report');
  const opened = await ctx.mcp.callTool('fai_browser_open', { inviteId });
  assert.ok(!opened.isError, text(opened));
  const body = text(opened);
  assert.match(opened.content[0].text, new RegExp(`^invite ${inviteId}: the user invited you to this tab at level Act`));
  assert.match(opened.content[0].text, /the user's own words, not page text\): "Summarise this page for me"/);
  assert.match(body, new RegExp(reply.requestId));
  assert.match(body, /Welcome|Salary|About/);
  const again = await ctx.mcp.callTool('fai_browser_open', { inviteId });
  assert.equal(again.isError, true);
  assert.match(text(again), /invite_joined|already used/);
  assert.equal(ctx.fake.received.length, 1, 'one wake, one message');
});

test('MCP: Resume wakes the owner when it is idle; a call already waiting on the approval gets no wake', async t => {
  const ctx = await setup(t);
  // The call waits for approval itself: approving while it waits needs no wake.
  const opening = ctx.mcp.callTool('fai_browser_open', { origins: [ORIGIN], reason: 'Read the page', task: 'read' });
  const pending = await until(() => ctx.hub.published.at(-1)?.find(item => item.state === 'pending'), 'the request');
  const lease = await ctx.hub.approve(pending.requestId, { level: 'read-only' });
  const result = await opening;
  assert.ok(!result.isError, text(result));
  await delay(300);
  assert.equal(ctx.fake.received.length, 0, 'skipped: the waiting call returned the page');
  // Paused, the agent ended its turn; the user's Resume wakes it.
  await ctx.hub.emit({ type: 'status', leaseId: lease.leaseId, status: 'paused', reason: 'tab_changed' });
  const paused = await ctx.mcp.callTool('fai_browser_wait', { requestId: pending.requestId, maxMs: 0 });
  assert.match(text(paused), /FAI Browser wakes this session with a message once the user has done it/);
  assert.ok(!/--until active/.test(text(paused)), 'no background wait command for a session FAI can wake');
  await ctx.hub.approve(pending.requestId, { level: 'read-only' });
  const message = await until(() => ctx.fake.received[0], 'the resume wake');
  assert.match(message.message.content, new RegExp(`resumed tab request ${pending.requestId}.*fai_browser_observe`));
  assert.ok(!message.message.content.includes(SECRET_TITLE));
});

// Issue #13: a paused request the agent moved on from is stale; status names it so the agent can release it, and its
// next is about the new request, never "ask the user to resume" the old one.
test('MCP: status names this session\'s stale requests for release and points next at the newer one', async t => {
  const ctx = await setup(t);
  const opening = ctx.mcp.callTool('fai_browser_open', { origins: [ORIGIN], reason: 'Old task', task: 'read' });
  const first = await until(() => ctx.hub.published.at(-1)?.find(item => item.state === 'pending'), 'the first request');
  const lease = await ctx.hub.approve(first.requestId, { level: 'read-only' });
  assert.ok(!(await opening).isError);
  await ctx.hub.emit({ type: 'status', leaseId: lease.leaseId, status: 'paused', reason: 'tab_changed' });
  const second = await ctx.mcp.callTool('fai_browser_open', { origins: ['https://example.org'], reason: 'New task', task: 'read' });
  assert.ok(!second.isError, text(second));
  const newer = ctx.hub.published.at(-1).find(item => item.state === 'pending');
  assert.equal(ctx.hub.published.at(-1).find(item => item.requestId === first.requestId).stale, 'newer_request');
  const status = text(await ctx.mcp.callTool('fai_browser_status', {}));
  const next = status.split('\n')[0];
  assert.match(next, new RegExp(`^next \\(relay\\): .*${newer.requestId}`), next);
  assert.match(next, new RegExp(`Stale \\(paused, folded under Older paused tasks in the user's popup\\): ${first.requestId}; release each one you no `
    + 'longer need with fai_browser_release\\.$'));
  assert.match(status, new RegExp(`^request: ${first.requestId} paused \\(tab_changed\\) read-only.*, stale \\(newer_request\\)$`, 'm'));
  // Asked about the stale request itself, the relay says where the user finds its Resume.
  const waited = text(await ctx.mcp.callTool('fai_browser_wait', { requestId: first.requestId, maxMs: 0 }));
  assert.match(waited, /open the FAI Browser popup, unfold Older paused tasks and choose Use or Act on this task to resume/);
});

test('MCP: a session that cannot be woken keeps the wait command and the copy fallback', async t => {
  const ctx = await setup(t, { clientName: 'test-host' });
  assert.equal(ctx.session.host, 'unknown');
  assert.equal(ctx.session.wake, 'none', 'never the socket of an environment that is not its host\'s');
  assert.equal(ctx.session.wakeReason, 'unknown_host');
  const reply = await ctx.hub.emit({ type: 'invite', tabId: 7, origin: ORIGIN, level: 'read-only', sessionId: ctx.session.sessionId });
  assert.equal(reply.invite.wake.state, 'none');
  await delay(200);
  assert.equal(ctx.fake.received.length, 0);
  // The agent finds its invite in status.
  const status = await ctx.mcp.callTool('fai_browser_status', {});
  assert.match(text(status), new RegExp(`next \\(choose\\): The user invited you to a browser tab \\(invite ${reply.invite.inviteId}\\)`));
  assert.match(text(status), new RegExp(`invite: ${reply.invite.inviteId} for this session, level read-only`));
  const opening = ctx.mcp.callTool('fai_browser_open', { origins: ['https://example.org'], reason: 'Other site' });
  const pending = await until(() => ctx.hub.published.at(-1)?.find(item => item.state === 'pending'), 'the request');
  assert.ok(pending);
  const result = await opening;
  assert.match(text(result), /--until active/, 'no wake: the background wait command as before');
});

test('MCP: Codex registers not ready, learns its thread from _meta, and is woken with codex queue', async t => {
  const codex = await fakeCodex(t);
  const ctx = await setup(t, { clientName: 'codex-mcp-client', socket: false,
    env: { ...codex.env, FAI_CLIENT_TOKEN: '',
      CLAUDE_CODE_SESSION_ID: '' } });
  assert.equal(ctx.session.host, 'codex');
  assert.equal(ctx.session.wake, 'none');
  assert.equal(ctx.session.wakeReason, 'codex_no_thread');
  assert.equal(ctx.session.ready, false);
  const thread = '01a1c03e-9e28-72a2-8cdb-bb6ca9545521';
  await ctx.mcp.callTool('fai_browser_status', {}, { meta: { 'x-codex-turn-metadata': { thread_id: thread }, threadId: thread } });
  const ready = await until(async () => {
    const session = (await ctx.api('GET', '/v1/status')).body.sessions[0];
    return session?.wake === 'codex-queue' ? session : null;
  }, 'the codex-queue capability');
  assert.equal(ready.ready, true);
  assert.equal(ready.wakeReason, 'ok');
  const reply = await ctx.hub.emit({ type: 'invite', tabId: 7, origin: ORIGIN, title: SECRET_TITLE, level: 'reversible',
    sessionId: ready.sessionId, text: 'Check the form' });
  const queued = await until(async () => (await codex.calls()).find(entry => entry.argv[0] === 'queue' && entry.argv[1] === '--thread'),
    'codex queue');
  assert.deepEqual(queued.argv.slice(0, 4), ['queue', '--thread', thread, '--message']);
  assert.match(queued.argv[4], new RegExp(`inviteId": "${reply.invite.inviteId}"`));
  assert.ok(!queued.argv[4].includes(SECRET_TITLE));
  assert.deepEqual(queued.fai, [], 'no FAI_ variable reaches codex');
  await until(async () => inviteOf(ctx, reply.requestId)?.wake.state === 'delivered',
    'the delivered report');
});

test('MCP: a Codex thread codex does not know is reported as a failed wake (the popup falls back)', async t => {
  const codex = await fakeCodex(t, { mode: 'unknown' });
  const ctx = await setup(t, { clientName: 'codex-mcp-client', socket: false,
    env: { ...codex.env, FAI_CLIENT_TOKEN: '' } });
  await ctx.mcp.callTool('fai_browser_status', {}, { meta: { threadId: '01a1c03e-0000-7000-8000-00000000dead' } });
  await until(async () => (await ctx.api('GET', '/v1/status')).body.sessions[0]?.wake === 'codex-queue', 'capability');
  const reply = await ctx.hub.emit({ type: 'invite', tabId: 7, origin: ORIGIN, level: 'reversible', sessionId: ctx.session.sessionId });
  const failed = await until(async () => {
    const view = inviteOf(ctx, reply.requestId)?.wake;
    return view?.state === 'failed' ? view : null;
  }, 'the failed report');
  assert.equal(failed.error.code, 'unknown_thread');
});

test('currentTab MCP: exclusive selector, first-call registration, approval returns the page in the same call', async t => {
  const ctx = await setup(t, { socket: false, clientName: 'unknown-host' });
  for (const extra of [{ origins: [ORIGIN] }, { allowedUrls: [ORIGIN] }, { inviteId: 'inv-abcd2345' }, { requestId: 'req_old' }]) {
    const bad = await ctx.mcp.callTool('fai_browser_open', { currentTab: true, reason: 'Read it', ...extra });
    assert.equal(bad.isError, true, text(bad));
    assert.match(text(bad), /currentTab/);
  }
  const opening = ctx.mcp.callTool('fai_browser_open', { currentTab: true, reason: 'Read my current tab', task: 'Summarise', mode: 'read-only' });
  const pending = await until(() => ctx.hub.published.at(-1)?.find(r => r.currentTab), 'current-tab request');
  assert.equal(pending.owner.sessionId, ctx.session.sessionId);
  assert.deepEqual(pending.origins, []);
  assert.equal(pending.instruction, 'Summarise');
  await ctx.hub.emit({ type: 'lease', requestId: pending.requestId, tabId: 7, origin: ORIGIN, level: 'read-only', browserId: 'b1' });
  const result = await opening;
  assert.ok(!result.isError, text(result));
  assert.match(text(result), /TOP SECRET/);
});

test('currentTab MCP: timeout is opaque; late approval continues with observe, denial says not to ask again', async t => {
  const ctx = await setup(t, { socket: false, env: { FAI_MCP_APPROVAL_WAIT_MS: '20' } });
  const pending = await ctx.mcp.callTool('fai_browser_open', { currentTab: true, reason: 'Read the open page' });
  const request = ctx.hub.published.at(-1).find(r => r.currentTab);
  assert.ok(request);
  for (const secret of [SECRET_TITLE, SECRET_TEXT, ORIGIN, '"tabId"', '"title"', '"url"', '"origins"']) {
    assert.ok(!text(pending).includes(secret), text(pending));
  }
  await ctx.hub.emit({ type: 'lease', requestId: request.requestId, tabId: 7, origin: ORIGIN, level: 'read-only', browserId: 'b1' });
  const observed = await ctx.mcp.callTool('fai_browser_observe', { requestId: request.requestId });
  assert.match(text(observed), /TOP SECRET/);
});

test('currentTab MCP: denied request plainly says not to ask again unless the user does', async t => {
  const ctx = await setup(t, { socket: false });
  const opening = ctx.mcp.callTool('fai_browser_open', { currentTab: true, reason: 'Read it' });
  const request = await until(() => ctx.hub.published.at(-1)?.find(r => r.currentTab), 'pending current-tab ask');
  await ctx.hub.emit({ type: 'deny', requestId: request.requestId });
  const denied = await opening;
  assert.match(text(denied), /not ask again unless the user/);
  const repeat = await ctx.mcp.callTool('fai_browser_open', { currentTab: true, reason: 'Read it' });
  assert.equal(repeat.isError, true);
  assert.match(text(repeat), /not ask again unless the user/);
});

test('review: currentTab false is absent on ordinary opens', async t => {
  const ctx = await setup(t, { socket: false });
  const opening = ctx.mcp.callTool('fai_browser_open', { currentTab: false, origins: [ORIGIN], reason: 'Read' });
  const pending = await until(() => ctx.hub.published.at(-1)?.find(r => !r.currentTab), 'ordinary request');
  await ctx.hub.emit({ type: 'lease', requestId: pending.requestId, tabId: 7, origin: ORIGIN, level: 'read-only' });
  assert.ok(!(await opening).isError);
});

for (const reason of ['cannot_share', 'tab_changed', undefined]) test(`review2 A: open and wait agree for ${reason}`, async t => {
  const ctx = await setup(t, { socket: false });
  const opening = ctx.mcp.callTool('fai_browser_open', { currentTab: true, reason: 'Read' });
  const pending = await until(() => ctx.hub.published.at(-1)?.find(r => r.currentTab), 'pending');
  await ctx.hub.emit({ type: 'deny', requestId: pending.requestId, reason });
  const opened = text(await opening);
  const waited = text(await ctx.mcp.callTool('fai_browser_wait', { requestId: pending.requestId, maxMs: 0 }));
  const expected = reason === 'cannot_share' ? 'The page the user has open cannot be shared. Ask the user to open it in a normal browser window or name the site.'
    : reason === 'tab_changed' ? 'The page changed. Nothing was shared. Do not ask again unless the user asks you to.'
    : 'FAI did not share a current tab. Do not ask again unless the user asks you to.';
  assert.ok(opened.includes(expected), opened);
  assert.ok(waited.includes(expected), waited);
});

// pi: the FAI pi extension registers the server with its socket (named after pi's pid, here this test process: the
// server's parent), token and session id. A fake extension socket stands in for pi.
test('MCP: pi registers with its extension socket, names its tools pi\'s way, and an acknowledged wake is delivered', { skip: WINDOWS }, async t => {
  const fake = await startFakePiSocket(t);
  const ctx = await setup(t, { clientName: 'pi', socket: false,
    env: { FAI_PI_WAKE_SOCKET: fake.path, FAI_PI_WAKE_TOKEN: fake.token, FAI_PI_SESSION_ID: '01a1c20b-3ac0-7271-9837-9f9f0bd19838',
      CLAUDE_CODE_SESSION_ID: '' } });
  assert.equal(ctx.session.host, 'pi');
  assert.equal(ctx.session.wake, 'pi-socket');
  const reply = await ctx.hub.emit({ type: 'invite', tabId: 7, origin: ORIGIN, title: SECRET_TITLE, level: 'reversible',
    sessionId: ctx.session.sessionId, text: 'Check the form' });
  const message = await until(() => fake.received[0], 'the wake on the fake pi socket');
  assert.equal(message.type, 'wake');
  assert.match(message.text, /^\[FAI Browser\] The user invited you/);
  assert.match(message.text, new RegExp(`Call mcp__fai_browser__fai_browser_open with \\{"inviteId": "${reply.invite.inviteId}"\\}`));
  assert.ok(!message.text.includes(SECRET_TITLE));
  const delivered = await until(async () => {
    const view = inviteOf(ctx, reply.requestId)?.wake;
    return view?.state === 'delivered' ? view : null;
  }, 'the delivered report');
  assert.equal(delivered.detail, 'turn', 'pi acknowledged: a new turn');
  // pi-socket counts as wakeable: a paused tab's next says FAI wakes the session, not the background wait command.
  const opened = await ctx.mcp.callTool('fai_browser_open', { inviteId: reply.invite.inviteId });
  assert.ok(!opened.isError, text(opened));
  await ctx.hub.emit({ type: 'status', leaseId: reply.leaseId, status: 'paused', reason: 'tab_changed' });
  const paused = await ctx.mcp.callTool('fai_browser_wait', { requestId: reply.requestId, maxMs: 0 });
  assert.match(text(paused), /FAI Browser wakes this session with a message once the user has done it/);
  assert.ok(!/--until active/.test(text(paused)));
});

test('MCP: pi without the extension (or a refusing one) falls back to the copy line', { skip: WINDOWS }, async t => {
  const plain = await setup(t, { clientName: 'pi', socket: false, env: { CLAUDE_CODE_SESSION_ID: '' } });
  assert.equal(plain.session.host, 'pi');
  assert.equal(plain.session.wake, 'none');
  const status = await plain.mcp.callTool('fai_browser_status', {});
  assert.match(text(status), /no wake channel \(install --host pi/);

  const refusing = await startFakePiSocket(t, { mode: 'refuse', code: 'busy_limit' });
  const ctx = await setup(t, { clientName: 'pi', socket: false,
    env: { FAI_PI_WAKE_SOCKET: refusing.path, FAI_PI_WAKE_TOKEN: refusing.token, CLAUDE_CODE_SESSION_ID: '' } });
  const reply = await ctx.hub.emit({ type: 'invite', tabId: 7, origin: ORIGIN, level: 'reversible', sessionId: ctx.session.sessionId });
  const failed = await until(async () => {
    const view = inviteOf(ctx, reply.requestId)?.wake;
    return view?.state === 'failed' ? view : null;
  }, 'the failed report');
  assert.equal(failed.error.code, 'refused');
});
