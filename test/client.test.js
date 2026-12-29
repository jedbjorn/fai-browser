import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FaiBrowserClient, FaiClientError, ensureDaemon } from '../src/client.js';

test('ensureDaemon without autoStart reports an unreachable daemon', async t => {
  const home = await mkdtemp(join(tmpdir(), 'fai-client-none-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(ensureDaemon({ home, env: { FAI_DAEMON_PORT: '0' }, autoStart: false }),
    error => error instanceof FaiClientError && error.code === 'daemon_unreachable');
  const closed = new FaiBrowserClient({ port: 1, token: 'x' });
  await assert.rejects(closed.health(), error => error.code === 'daemon_unreachable' && error.retryable && error.connectionRefused === true);
});

test('a connection broken after arrival is distinct from a refused connection', async t => {
  let arrived = 0;
  const server = http.createServer(req => { arrived++; req.socket.destroy(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new FaiBrowserClient({ port: server.address().port, token: 'test-only' });
  await assert.rejects(client.status(), error => error.status === 0 && error.connectionRefused === false);
  assert.equal(arrived, 1);
});
