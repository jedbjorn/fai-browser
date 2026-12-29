// Opt-in: the FAI pi extension inside a real pi (@earendil-works/pi-coding-agent 1.2.0+) in RPC mode with pi's built-in
// faux model (no API key, no network), against a real FAI daemon with a fake browser hub. Skipped unless FAI_PI_CLI names
// pi's cli.js, for example:
//
//   npm install --prefix /tmp/pi-test --ignore-scripts @earendil-works/pi-coding-agent
//   FAI_PI_CLI=/tmp/pi-test/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js \
//     node --test test/pi-host.test.js
//
// pi runs with HOME, PI_CODING_AGENT_DIR and XDG_RUNTIME_DIR all inside one temp dir: ~/.pi is never read or written.
// One pi process; run it alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDaemon } from '../src/daemon.js';
import { MCP_ENTRY, piLoader } from '../src/install.js';
import { call, createFakeHub } from './helpers/fake-hub.js';
import { ORIGIN, link } from './runtime-fixtures.js';

const INSTALL_E2E = process.env.FAI_PI_INSTALL_E2E === '1';
const CLI = resolve(import.meta.dirname, '..', 'src', 'cli.js');
const PI_CLI = process.env.FAI_PI_CLI;
const FAUX = resolve(import.meta.dirname, 'helpers', 'pi-faux.js');
const PAGES = { '/': { title: 'Home', text: 'Hello', controls: [link('1', 'About', '/about')] } };

async function until(predicate, what, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

test('pi: the extension registers FAI, the model sees the instructions, an invite wakes an idle session, '
  + 'a new session re-registers, nothing is left behind', { skip: process.platform === 'win32' ? 'pi wakes require Unix sockets' : PI_CLI ? false : 'set FAI_PI_CLI to run against a real pi',
  timeout: 180_000 }, async t => {
  // Short: the socket path must stay under 100 bytes.
  const evidence = process.env.FAI_PI_EVIDENCE_DIR;
  const root = mkdtempSync(join(evidence ?? '/tmp', 'fai-pih-'));
  t.diagnostic(`isolated pi root: ${root}`);
  if (!evidence) t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = Object.fromEntries(['home', 'agent', 'run', 'fai', 'project'].map(name => [name, join(root, name)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const loader = join(root, 'fai-loader.js');
  if (!INSTALL_E2E) writeFileSync(loader, piLoader({ command: process.execPath, args: [MCP_ENTRY] }));
  const fauxLog = join(root, 'faux.jsonl');
  writeFileSync(fauxLog, '');

  const hub = createFakeHub({ bridgeOptions: { pages: PAGES } });
  const daemon = createDaemon({ home: dirs.fai, env: {}, port: 0, hub, providerFactory: () => { throw new Error('no provider'); } });
  await daemon.listen();
  t.after(() => daemon.close());
  const api = (method, path, body) => call(daemon.port, method, path, body, { token: daemon.token });
  const sessions = async () => (await api('GET', '/v1/status')).body.sessions ?? [];

  // Built from scratch: no API key, no real agent's variables, no real home.
  const env = { PATH: process.env.PATH, HOME: dirs.home, PI_CODING_AGENT_DIR: dirs.agent, PI_TELEMETRY: '0', PI_OFFLINE: '1',
    XDG_RUNTIME_DIR: dirs.run, FAI_HOME: dirs.fai, FAI_DAEMON_PORT: String(daemon.port), FAI_MCP_APPROVAL_WAIT_MS: '1500',
    FAUX_LOG: fauxLog, FAUX_RELEASE: join(root, 'release') };
  const args = [PI_CLI, '--mode', 'rpc', '--offline', '--no-session',
    '-e', FAUX, ...(!INSTALL_E2E ? ['-e', loader] : []), '--provider', 'faux', '--model', 'faux-1'];
  if (INSTALL_E2E) {
    const installed = spawnSync(process.execPath, [CLI, 'install', '--host', 'pi', '--scope', 'user'],
      { cwd: dirs.project, env, encoding: 'utf8' });
    assert.equal(installed.status, 0, installed.stderr + installed.stdout);
    assert.ok(existsSync(join(dirs.agent, 'extensions', 'fai-browser.js')));
    t.diagnostic('install --host pi --scope user: exit 0; pi auto-loads the installed extension');
    if (evidence) writeFileSync(join(root, 'install.json'), installed.stdout);
  }
  if (evidence) writeFileSync(join(root, 'invocation.json'), JSON.stringify({ command: process.execPath, args,
    cwd: dirs.project, env }, null, 2));
  const pi = spawn(process.execPath, args, { cwd: dirs.project, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const events = [];
  let stdout = '';
  let stderr = '';
  pi.stdout.setEncoding('utf8');
  pi.stdout.on('data', chunk => {
    stdout += chunk;
    let index;
    while ((index = stdout.indexOf('\n')) >= 0) {
      const line = stdout.slice(0, index);
      stdout = stdout.slice(index + 1);
      try {
        events.push(JSON.parse(line));
        if (evidence) appendFileSync(join(root, 'rpc-events.jsonl'), `${line}\n`);
      } catch {
        events.push({ raw: line });
      }
    }
  });
  pi.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const exited = new Promise(resolveExit => pi.once('exit', resolveExit));
  t.after(async () => {
    if (pi.exitCode === null && pi.signalCode === null) pi.kill('SIGKILL');
    await exited;
  });
  const send = command => {
    if (evidence) appendFileSync(join(root, 'rpc-commands.jsonl'), `${JSON.stringify(command)}\n`);
    pi.stdin.write(`${JSON.stringify(command)}\n`);
  };
  const records = () => readFileSync(fauxLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const modelCalls = () => records().filter(entry => entry.event === 'model_call');
  const settled = () => events.filter(event => event.type === 'agent_settled').length;
  const fail = what => `${what}; pi stderr: ${stderr}; notes: ${JSON.stringify(events.filter(e => /notify|ui/.test(e.type ?? e.method ?? '')))}`;

  send({ id: 'p1', type: 'prompt', message: 'CALLSTATUS please' });

  // 1. The extension registered the server with its wake socket: the registry shows pi and pi-socket.
  const first = await until(async () => (await sessions()).find(item => item.host === 'pi' && item.wake === 'pi-socket'),
    fail('the pi session in the registry'));
  assert.equal(first.repo, 'project');
  t.diagnostic(`registered host=${first.host} capability=${first.wake}`);
  const sockets = readdirSync(dirs.run).filter(name => name.startsWith('fai-pi-'));
  assert.equal(sockets.length, 1);
  assert.ok(existsSync(join(dirs.run, sockets[0], `${pi.pid}.sock`)), 'named after pi\'s pid');

  // 2. A prompt: the FAI tools are declared directly, the instructions section is in the system prompt, a call works.
  await until(() => settled() >= 1, fail('the first turn'));
  const calls = modelCalls();
  assert.ok(calls[0].tools.includes('mcp__fai_browser__fai_browser_open'), JSON.stringify(calls[0].tools));
  assert.equal(calls[0].faiSection, true, 'the FAI instructions (with pi\'s tool names) reach the model');
  const toolEnd = events.find(event => event.type === 'tool_execution_end' && event.toolName === 'mcp__fai_browser__fai_browser_status');
  assert.ok(toolEnd, 'the status tool ran');
  assert.ok(!toolEnd.isError, JSON.stringify(toolEnd).slice(0, 400));

  // 3. An invite while pi is idle: the wake starts a new turn with FAI's text, and pi acknowledged it.
  const before = settled();
  const reply = await hub.emit({ type: 'invite', tabId: 7, origin: ORIGIN, title: 'Home', level: 'reversible',
    sessionId: first.sessionId, text: 'Slow wake: Summarise this page' });
  assert.ok(reply.invite?.inviteId, JSON.stringify(reply));
  const handed = await until(() => {
    const wake = hub.published.at(-1)?.find(item => item.requestId === reply.requestId)?.invite?.wake;
    return wake?.state === 'delivered' && wake.detail === 'handed' ? wake : null;
  }, 'unconfirmed handover during slow before_agent_start');
  assert.equal(handed.state, 'delivered');
  t.diagnostic('slow idle wake: delivered/handed before confirmed turn');
  const woken = await until(() => modelCalls().find(entry => entry.lastUser.startsWith('[FAI Browser] The user invited you')),
    fail('the wake turn'));
  assert.match(woken.lastUser, new RegExp(`mcp__fai_browser__fai_browser_open with \\{"inviteId": "${reply.invite.inviteId}"\\}`));
  assert.match(woken.lastUser, /Summarise this page/);
  await until(() => settled() > before, fail('the wake turn to settle'));
  const view = await until(() => {
    const wake = hub.published.at(-1)?.find(item => item.requestId === reply.requestId)?.invite?.wake;
    return wake?.detail === 'turn' ? wake : null;
  },
    'the invite view');
  assert.equal(view.state, 'delivered');
  assert.equal(view.detail, 'turn');
  t.diagnostic(`idle wake: state=${view.state} detail=${view.detail} text=${woken.lastUser}`);

  if (INSTALL_E2E) {
    // Hold a real model request open until the delivery report says the busy wake was queued.
    const beforeBusy = settled();
    send({ id: 'busy', type: 'prompt', message: 'HOLD_FOR_WAKE' });
    await until(() => modelCalls().find(entry => entry.event === 'model_call' && entry.lastUser === 'HOLD_FOR_WAKE'),
      fail('the busy faux model request'));
    const busy = await hub.emit({ type: 'invite', tabId: 8, origin: ORIGIN, level: 'full',
      sessionId: first.sessionId, text: 'Finish after the current turn' });
    const queued = await until(() => {
      const wake = hub.published.at(-1)?.find(item => item.requestId === busy.requestId)?.invite?.wake;
      return wake?.state === 'delivered' ? wake : null;
    }, fail('the busy wake acknowledgement'));
    assert.equal(queued.detail, 'followUp');
    const input = records().find(entry => entry.event === 'input' && entry.text.includes(busy.invite.inviteId));
    assert.equal(input?.source, 'extension');
    assert.equal(input?.streamingBehavior, 'followUp');
    assert.equal(settled(), beforeBusy, 'the original turn is still running when the wake is acknowledged');
    writeFileSync(env.FAUX_RELEASE, 'release');
    const followUp = await until(() => modelCalls().find(entry => entry.event === 'model_call'
      && entry.lastUser.includes(busy.invite.inviteId)), fail('the queued wake to reach the model'));
    assert.match(followUp.lastUser, /Finish after the current turn/);
    assert.match(followUp.lastUser, /mcp__fai_browser__fai_browser_open/);
    await until(() => settled() > beforeBusy, fail('the follow-up turn to settle'));
    t.diagnostic(`busy wake: state=${queued.state} detail=${queued.detail} input=followUp; model text=${followUp.lastUser}`);
  }

  // 4. A new session: pi restarts the server with the new session's socket; the old entry leaves the registry.
  send({ id: 'n1', type: 'new_session' });
  const second = await until(async () => {
    const list = await sessions();
    return list.length === 1 && list[0].sessionId !== first.sessionId && list[0].wake === 'pi-socket' ? list[0] : null;
  }, fail('the new session\'s registration'));
  assert.equal(second.host, 'pi');
  t.diagnostic(`new_session: re-registered as ${second.host}/${second.wake}; session_start events=${records().filter(e => e.event === 'session_start').length}`);
  await until(() => readdirSync(dirs.run).filter(name => name.startsWith('fai-pi-')).length === 1,
    'one socket dir (the double session_start is idempotent)');

  // 5. SIGTERM: pi shuts the session down, the socket dir goes, the server leaves the registry.
  pi.kill('SIGTERM');
  await exited;
  await until(() => readdirSync(dirs.run).filter(name => name.startsWith('fai-pi-')).length === 0, 'the socket dir removed',
    5_000);
  await until(async () => (await sessions()).length === 0, 'the registry entry gone', 15_000);
  t.diagnostic('SIGTERM: zero socket directories and zero registered sessions');
});
