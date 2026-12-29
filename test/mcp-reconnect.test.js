// Reconnect without replaying an action. All services and MCP sessions here are throwaway and use isolated homes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDaemon } from '../src/daemon.js';
import { FaiBrowserClient, FaiClientError } from '../src/client.js';
import { startMcpServer } from '../src/mcp.js';
import { createFakeHub } from './helpers/fake-hub.js';
import { spawnMcp } from './helpers/mcp-harness.js';
import { mcpData, mcpError } from './helpers/mcp-result.js';

async function localMcp(t, connect, extra = {}) {
  const home = await mkdtemp(join(tmpdir(), 'fai-reconnect-'));
  const stdin = new PassThrough();
  const pending = new Map();
  let sequence = 0;
  const server = startMcpServer({ stdin, stdout: { write(line) {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message.result);
    pending.delete(message.id);
  } }, stderr: { write() {} }, env: { FAI_HOME: home }, connect, registry: false, ...extra });
  t.after(async () => { await server.close(); // Windows: the auto-started service can hold its folder briefly after it stops answering.
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  if (extra.registry) await new Promise(resolve => {
    pending.set(0, resolve);
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test-host', version: '1' } } }) + '\n');
  });
  return (name, args = {}) => new Promise(resolve => {
    const id = ++sequence;
    pending.set(id, resolve);
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
}

const refusal = () => new FaiClientError(0, 'daemon_unreachable', 'Connection refused', { retryable: true, connectionRefused: true });
const broken = () => new FaiClientError(0, 'daemon_unreachable', 'Connection lost', { retryable: true, connectionRefused: false });
const page = { revision: 'doc:1', url: 'https://example.com/', title: 'Fixture', digest: [], actions: [] };

for (const [tool, path, args] of [
  ['status', '/v1/status', {}],
  ['open', '/v1/requests', { origins: ['https://example.com'], reason: 'Read the page' }],
  ['observe', '/v1/observe', { requestId: 'req_1' }],
]) {
  test(`a refused ${tool} reconnects once and retries only the request that never arrived`, async t => {
    let connects = 0;
    let attempts = 0;
    const invoke = await localMcp(t, async options => {
      assert.equal(options.autoStart, true);
      const connection = ++connects;
      return { request: async (_method, route) => {
        if (route === path && ++attempts === 1) throw refusal();
        if (connection < connects) throw new Error('The approval read reused the failed transport');
        if (route === '/v1/requests') return { requestId: 'req_1', state: 'pending' };
        if (route === '/v1/wait') return { state: 'active', request: { requestId: 'req_1' } };
        return route === '/v1/observe' ? page : {};
      } };
    });
    const result = await invoke(`fai_browser_${tool}`, args);
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(connects, 2);
    assert.equal(attempts, 2);
  });
}

for (const [failure, description] of [[refusal, 'a refused act'], [broken, 'an act broken mid-call']]) {
  test(`${description} is never replayed, and the next call reconnects`, async t => {
    let connects = 0;
    let acts = 0;
    const invoke = await localMcp(t, async () => {
      connects++;
      return { request: async (_method, path) => {
        if (path === '/v1/act') { acts++; throw failure(); }
        return {};
      } };
    });
    const error = mcpError(await invoke('fai_browser_act', { requestId: 'req_1', nav: 'reload' }));
    assert.equal(acts, 1);
    assert.equal(connects, 1);
    assert.equal(error.retryable, true);
    assert.equal(error.next.kind, 'observe');
    assert.match(error.next.text, /fai_browser_status.*fai_browser_observe/);
    assert.match(error.next.text, /fai_browser_open again/);
    await invoke('fai_browser_status');
    assert.equal(connects, 2);
  });
}

test('a connection broken mid-call is not replayed, even for status', async t => {
  let connects = 0;
  let requests = 0;
  const invoke = await localMcp(t, async () => {
    connects++;
    return { request: async () => { if (++requests === 1) throw broken(); return {}; } };
  });
  const error = mcpError(await invoke('fai_browser_status'));
  assert.equal(requests, 1);
  assert.equal(connects, 1);
  assert.equal(error.next.kind, 'observe');
  assert.equal(error.retryable, true);
  await invoke('fai_browser_status');
  assert.equal(connects, 2);
});

test('a failed reconnect stops and is not retryable', async t => {
  let connects = 0;
  const invoke = await localMcp(t, async () => {
    if (++connects > 1) throw refusal();
    return { request: async () => { throw refusal(); } };
  });
  const error = mcpError(await invoke('fai_browser_status'));
  assert.equal(connects, 2);
  assert.equal(error.next.kind, 'stop');
  assert.equal(error.retryable, false);
});

test('MCP auto-starts an isolated daemon after shutdown between two calls; forgotten requests need open again', async t => {
  const home = await mkdtemp(join(tmpdir(), 'fai-restart-daemon-'));
  const daemon = createDaemon({ home, env: {}, port: 0, hub: createFakeHub() });
  await daemon.listen();
  const env = { PATH: process.env.PATH, HOME: home, FAI_HOME: home, FAI_DAEMON_PORT: String(daemon.port),
    FAI_UPDATE_CHECK: '0' };
  const mcp = spawnMcp(env);
  const client = new FaiBrowserClient({ port: daemon.port, token: daemon.token });
  t.after(async () => {
    await mcp.close();
    await daemon.close();
    await client.shutdown().catch(() => {});
    for (let i = 0; i < 100; i++) {
      if (!(await client.health().catch(() => null))) break;
      await delay(20);
    }
    // Windows: the auto-started service can hold its folder briefly after it stops answering.
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  await mcp.initialize();
  const first = mcpData(await mcp.callTool('fai_browser_status'));
  const request = await client.requestTab({ origins: ['https://example.com'], reason: 'Read the page' });
  await daemon.close();
  const second = await mcp.callTool('fai_browser_status');
  assert.equal(second.isError, undefined, JSON.stringify(second));
  assert.notEqual(mcpData(second).daemon.pid, first.daemon.pid);
  let sessions = [];
  for (let i = 0; i < 250 && !sessions.length; i++) {
    sessions = (await client.status()).sessions ?? [];
    if (!sessions.length) await delay(20);
  }
  assert.equal(sessions.length, 1, 'the session registry reconnects and registers on the new daemon too');
  const error = mcpError(await mcp.callTool('fai_browser_observe', { requestId: request.requestId }));
  assert.equal(error.code, 'unknown_request');
  assert.match(error.next.text, /fai_browser_open again/);
  assert.match(error.next.text, /without the old requestId/);
});


test('immediate open after restart waits for registration and retains an owner', async t => {
  const home = await mkdtemp(join(tmpdir(), 'fai-open-owner-'));
  let daemon = createDaemon({ home, env: {}, port: 0, hub: createFakeHub() });
  await daemon.listen();
  let restarted = false;
  let owner = null;
  const connect = async options => {
    if (!daemon) {
      if (!options.autoStart) throw refusal();
      daemon = createDaemon({ home, env: {}, port: 0, hub: createFakeHub() });
      await daemon.listen();
      restarted = true;
    }
    const client = await FaiBrowserClient.connect({ home, env: {}, port: daemon.port, autoStart: false });
    const request = client.request.bind(client);
    client.request = async (method, path, body, opts) => {
      if (restarted && path === '/v1/sessions') await delay(200);
      const response = await request(method, path, body, opts);
      if (restarted && path === '/v1/requests') owner = response.request.owner;
      return response;
    };
    return client;
  };
  const invoke = await localMcp(t, connect, { registry: true, env: { FAI_HOME: home, FAI_MCP_APPROVAL_WAIT_MS: '1' } });
  t.after(async () => { await daemon?.close(); // Windows: the auto-started service can hold its folder briefly after it stops answering.
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  await invoke('fai_browser_status');
  for (let i = 0; i < 250; i++) {
    const status = await (await connect({})).status();
    if (status.sessions.length) break;
    await delay(20);
  }
  await daemon.close();
  daemon = null;
  const opened = await invoke('fai_browser_open', { origins: ['https://example.com'], reason: 'Read page' });
  assert.equal(opened.isError, undefined, JSON.stringify(opened));
  assert.ok(owner, 'the retried request belongs to a registered session');
  const status = await (await connect({})).status();
  assert.equal(owner.sessionId, status.sessions[0].sessionId);
});

test('already-listening replacement rejects stale ownership before creating a request', async t => {
  const home = await mkdtemp(join(tmpdir(), 'fai-listening-owner-'));
  let daemon = createDaemon({ home, env: {}, port: 0, hub: createFakeHub() });
  await daemon.listen();
  const port = daemon.port;
  let replaced = false;
  const connect = async options => {
    const client = await FaiBrowserClient.connect({ ...options, home, env: {}, port, autoStart: false });
    const request = client.request.bind(client);
    client.request = async (method, path, body, opts) => {
      if (replaced && path === '/v1/sessions') await delay(200);
      return request(method, path, body, opts);
    };
    return client;
  };
  const invoke = await localMcp(t, connect, { registry: true, env: { FAI_HOME: home, FAI_MCP_APPROVAL_WAIT_MS: '1' } });
  t.after(async () => { await daemon.close(); // Windows: the auto-started service can hold its folder briefly after it stops answering.
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  await invoke('fai_browser_status');
  const raw = await connect({});
  for (let i=0; i<250 && !(await raw.status()).sessions.length; i++) await delay(20);
  await daemon.close();
  daemon = createDaemon({ home, env: {}, port, hub: createFakeHub() });
  await daemon.listen();
  replaced = true;
  const r = await invoke('fai_browser_open', { origins: ['https://example.com'], reason: 'Read page' });
  assert.equal(r.isError, undefined, JSON.stringify(r));
  const requests = await raw.listRequests();
  assert.equal(requests.requests.length, 1);
  assert.ok(requests.requests[0].owner?.sessionId);
});
