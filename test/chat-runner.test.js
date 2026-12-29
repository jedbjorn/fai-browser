// FAI chats' runner (spec #84 "A turn", acceptance 3): one provider process per turn with the exact arguments, the
// chat's files folder as working folder and no shell; one turn per chat and three in all; Stop and the time limit
// leave no process; a missing, too old or signed-out program gives its fixed code; a program that fails a turn has
// its own error shown, clipped, as plain text. Also the turn token and the transcript. Uses a stand-in program
// (test/helpers/chat-standin.js) on every OS. Browserless.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHAT_CODES, chatTurnText, childEnv, clipProviderError, createChatRunner } from '../src/chat-runner.js';
import { wakeText } from '../src/wake.js';
import { createChatStore, renameRetrying } from '../src/chat-store.js';
import { turnCommand } from '../src/chat-providers.js';
import { createChatUploads } from '../src/chat-files.js';

const STANDIN = join(import.meta.dirname, 'helpers', 'chat-standin.js');
const SERVER = { command: process.execPath, args: ['/fai/src/mcp-main.js'] };
const TOOLS = ['fai_browser_open', 'fai_browser_observe'];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const standins = () => Object.fromEntries(['claude', 'codex', 'opencode']
  .map(provider => [provider, { file: process.execPath, prefix: [STANDIN, provider] }]));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function until(predicate, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error('timed out waiting');
}

async function setup(t, { control = {}, programs = standins(), ...options } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fai-chat-runner-'));
  const root = join(dir, 'FAI-Local-Chats');
  await writeFile(join(dir, 'control.json'), JSON.stringify(control));
  const store = createChatStore({ root });
  const spawned = [];
  const uploads = createChatUploads({ dir: join(dir, 'uploads') });
  const runner = createChatRunner({ store, root, server: SERVER, tools: TOOLS, programs, uploads,
    env: { ...process.env, STANDIN_DIR: dir, FAI_BRIDGE_SECRET: 'never-passed-on', FAI_CLIENT_TOKEN: 'never-either' },
    spawn: (file, args, spawnOptions) => {
      spawned.push({ file, args, options: spawnOptions });
      return spawn(file, args, spawnOptions);
    }, ...options });
  t.after(async () => {
    await runner.close();
    await rm(dir, { recursive: true, force: true });
  });
  const calls = async () => (await readFile(join(dir, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(entry => entry.args);
  const grandchildren = async () => (await readFile(join(dir, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n')
    .filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.grandchild).map(entry => entry.grandchild);
  const setControl = value => writeFile(join(dir, 'control.json'), JSON.stringify(value));
  const listings = async () => (await readFile(join(dir, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n')
    .filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.listing);
  return { dir, root, store, uploads, runner, spawned, calls, grandchildren, setControl, listings };
}

test('the child\'s environment keeps the daemon location variables and drops FAI\'s secrets and host markers', () => {
  assert.deepEqual(childEnv({ PATH: '/bin', FAI_HOME: '/h', FAI_DAEMON_DIR: '/d', FAI_DAEMON_PORT: '1', FAI_BRIDGE_PORT: '2',
    FAI_BRIDGE_SECRET: 's', FAI_CLIENT_TOKEN: 't', CLAUDECODE: '1', CLAUDE_CODE_MESSAGING_X: 'x' }),
  { PATH: '/bin', FAI_HOME: '/h', FAI_DAEMON_DIR: '/d', FAI_DAEMON_PORT: '1', FAI_BRIDGE_PORT: '2' });
});

test('chat template: the user\'s words in spec #80\'s template; 4,000 characters at most, never cut (too_long)', async t => {
  const ctx = await setup(t);
  await assert.rejects(ctx.runner.send({ provider: 'claude', text: 'x'.repeat(4001) }), error => error.code === 'too_long');
  await assert.rejects(ctx.runner.send({ provider: 'claude', text: ' \u200b ' }), error => error.code === 'bad_request');
  assert.deepEqual(await ctx.calls(), [], 'nothing started');
  const { done } = await ctx.runner.send({ provider: 'claude', text: 'x'.repeat(4000) });
  await done;
  const [call] = await ctx.calls();
  assert.equal(call.args[call.args.indexOf('-p') + 1], wakeText({ kind: 'chat', userText: 'x'.repeat(4000) }));
});

test('a turn: one process with the exact arguments, in the chat\'s files folder, no shell, no window; the transcript', async t => {
  const ctx = await setup(t);
  const { chatId, done } = await ctx.runner.send({ provider: 'claude', text: 'What is on the page?' });
  assert.deepEqual(await done, { chatId, turnId: (await done).turnId, code: null });
  const [call] = await ctx.calls();
  const filesDir = ctx.store.filesDir(chatId);
  assert.equal(await realpath(call.cwd), await realpath(filesDir), 'the working folder is chats/<chatId>/files');
  const expected = turnCommand('claude', { text: wakeText({ kind: 'chat', userText: 'What is on the page?' }), filesDir, root: ctx.root,
    server: SERVER, tools: TOOLS, platform: process.platform });
  assert.deepEqual(call.args, expected.args, 'exactly the discovery argument list, and no --model when none was picked');
  assert.ok(!call.args.includes('--model'));
  assert.equal(typeof call.token, 'string', 'the turn token is in the environment');
  assert.deepEqual(call.faiSecret, [], 'none of FAI\'s own variables reach the program');
  const [spawned] = ctx.spawned;
  assert.equal(spawned.options.shell, false);
  assert.equal(spawned.options.windowsHide, true);
  assert.deepEqual(spawned.options.stdio, ['ignore', 'pipe', 'pipe']);

  const { chat, records } = await ctx.store.read(chatId);
  assert.equal(chat.provider, 'claude');
  assert.equal(chat.model, null);
  assert.equal(chat.reportedModel, 'stand-in-model', 'the model the program chose, from its output');
  assert.equal(chat.conversationId, 'conv-claude');
  assert.equal(chat.title, 'What is on the page?');
  assert.deepEqual(records.map(record => [record.id, record.role, record.text]),
    [[1, 'user', 'What is on the page?'], [2, 'agent', 'answer 1 from claude']],
    'messages only: no thinking, tool call, tool result or unknown output');
  assert.deepEqual(records[0].files, []);
  assert.ok(!Number.isNaN(Date.parse(records[1].at)));
});

test('resume by id: the next turn continues the provider\'s conversation, on every provider; a picked model is passed', async t => {
  const ctx = await setup(t);
  for (const [provider, model] of [['claude', 'sonnet'], ['codex', null], ['opencode', 'p/m']]) {
    const first = await ctx.runner.send({ provider, model, text: 'one' });
    await first.done;
    const second = await ctx.runner.send({ chatId: first.chatId, text: 'two' });
    await second.done;
    const calls = (await ctx.calls()).filter(call => call.provider === provider);
    const resume = { claude: ['--resume', 'conv-claude'], codex: ['resume'], opencode: ['--session', 'conv-opencode'] }[provider];
    assert.ok(!calls[0].args.includes(resume.at(-1)), `${provider}: the first turn starts a conversation`);
    for (const arg of resume) assert.ok(calls[1].args.includes(arg), `${provider}: the second continues it (${arg})`);
    if (provider === 'codex') assert.equal(calls[1].args.at(-2), 'conv-codex');
    if (model) assert.equal(calls[1].args[calls[1].args.indexOf(provider === 'claude' ? '--model' : '-m') + 1], model);
    else assert.ok(!calls[1].args.includes('-m'));
    const { records } = await ctx.store.read(first.chatId);
    assert.deepEqual(records.map(record => record.text), ['one', `answer 1 from ${provider}`, 'two', `answer 2 from ${provider}`]);
  }
});

test('limits: one running turn per chat, three in all; the fourth is refused with a fixed line', async t => {
  const ctx = await setup(t, { control: { claude: { mode: 'hang' } } });
  const started = [];
  for (let index = 0; index < 3; index++) started.push(await ctx.runner.send({ provider: 'claude', text: `chat ${index}` }));
  await assert.rejects(ctx.runner.send({ chatId: started[0].chatId, text: 'again' }),
    { code: 'chat_too_many', message: CHAT_CODES.chat_too_many(null, true) });
  await assert.rejects(ctx.runner.send({ provider: 'claude', text: 'a fourth' }),
    { code: 'chat_too_many', message: CHAT_CODES.chat_too_many() });
  assert.equal((await ctx.store.list()).total, 3, 'a refused new chat leaves nothing on disk');
  await ctx.runner.stop(started[0].chatId);
  const next = await ctx.runner.send({ provider: 'claude', text: 'now there is room' });
  assert.ok(next.chatId);
});

test('Stop ends the turn\'s whole process tree and writes Stopped.; the chat continues', async t => {
  const ctx = await setup(t, { control: { claude: { mode: 'hang' } } });
  const { chatId, done } = await ctx.runner.send({ provider: 'claude', text: 'long task' });
  await until(async () => (await ctx.grandchildren()).length === 1);
  const pids = [(await ctx.calls())[0].pid, ...await ctx.grandchildren()];
  assert.ok(pids.every(alive));
  assert.equal(ctx.runner.running(chatId), true);
  assert.equal(await ctx.runner.stop(chatId), true);
  assert.equal((await done).code, 'chat_stopped');
  await until(() => !pids.some(alive));
  assert.equal(ctx.runner.running(chatId), false);
  const { records } = await ctx.store.read(chatId);
  assert.deepEqual(records.at(-1), { ...records.at(-1), role: 'fai', text: 'Stopped.', code: 'chat_stopped' });
  assert.equal(await ctx.runner.stop(chatId), false, 'nothing left to stop');
  await ctx.setControl({});
  const again = await ctx.runner.send({ chatId, text: 'try again' });
  assert.equal((await again.done).code, null);
});

test('the time limit stops a turn that runs too long and leaves no process', async t => {
  const ctx = await setup(t, { control: { codex: { mode: 'hang' } }, turnLimitMs: 400 });
  const { chatId, done } = await ctx.runner.send({ provider: 'codex', text: 'never ends' });
  await until(async () => (await ctx.grandchildren()).length === 1);
  const pids = [(await ctx.calls())[0].pid, ...await ctx.grandchildren()];
  assert.equal((await done).code, 'chat_timed_out');
  await until(() => !pids.some(alive));
  const { records } = await ctx.store.read(chatId);
  assert.equal(records.at(-1).text, CHAT_CODES.chat_timed_out());
});

test('availability: missing, too old, signed out; OpenCode by found and version only; no model for OpenCode', async t => {
  const ctx = await setup(t, { control: { claude: { signedIn: false }, codex: { version: '0.168.0' },
    opencode: { version: '1.19.5' } } });
  const missing = { file: join(ctx.dir, 'no-such-program'), prefix: [] };
  const byProvider = Object.fromEntries((await ctx.runner.providers()).map(item => [item.provider, item]));
  assert.deepEqual(Object.keys(byProvider), ['codex', 'claude', 'opencode'], 'the default order');
  assert.equal(byProvider.claude.code, 'chat_signed_out');
  assert.equal(byProvider.claude.line, CHAT_CODES.chat_signed_out('claude'));
  assert.equal(byProvider.codex.code, 'chat_unsupported_version');
  assert.equal(byProvider.codex.version, '0.168.0');
  assert.equal(byProvider.opencode.code, 'chat_unsupported_version', 'OpenCode 1.x is unavailable for chats');
  assert.equal(byProvider.opencode.line, 'OpenCode 2 or later is needed for FAI chats.');
  await assert.rejects(ctx.runner.send({ provider: 'opencode', model: 'p/m', text: 'hi' }), { code: 'chat_unsupported_version' });
  await assert.rejects(ctx.runner.models('opencode'), { code: 'chat_unsupported_version' });
  assert.deepEqual(await ctx.listings(), [], 'OpenCode 1.x never starts chat discovery or a turn');
  await assert.rejects(ctx.runner.send({ provider: 'claude', text: 'hi' }), { code: 'chat_signed_out' });
  await assert.rejects(ctx.runner.send({ provider: 'opencode', text: 'hi' }), { code: 'chat_no_model',
    message: CHAT_CODES.chat_no_model() });
  assert.equal((await ctx.store.list()).total, 0, 'a refused turn starts no chat');

  const gone = await setup(t, { programs: { claude: missing, codex: missing, opencode: missing } });
  for (const item of await gone.runner.providers()) {
    assert.equal(item.available, false);
    assert.equal(item.code, 'chat_not_installed');
  }
  await gone.setControl({});

  // OpenCode's status command cannot tell signed in from out: found and supported is available.
  const fine = await setup(t, { control: { opencode: { version: '2.6.3' } } });
  assert.deepEqual(await fine.runner.availability('opencode'),
    { provider: 'opencode', name: 'OpenCode', available: true, code: null, version: '2.6.3' });
  assert.ok(!(await fine.calls()).length, 'no turn ran for the checks');
});

test('a program that fails a turn: chat_turn_failed with the exit status and its own error, clipped plain text', async t => {
  const error = `Model <b>refused</b> ${'x'.repeat(1500)}`;
  const ctx = await setup(t, { control: { claude: { mode: 'fail', error }, codex: { mode: 'fail', error: 'model not supported' },
    opencode: { mode: 'stderr', stderr: 'boom on stderr\n' } } });
  const claude = await ctx.runner.send({ provider: 'claude', text: 'hi' });
  assert.equal((await claude.done).code, 'chat_turn_failed');
  const claudeRecords = (await ctx.store.read(claude.chatId)).records;
  assert.deepEqual(claudeRecords.map(record => record.role), ['user', 'fai'], 'the error is not an agent message');
  const failed = claudeRecords.at(-1);
  assert.equal(failed.code, 'chat_turn_failed');
  assert.equal(failed.text, 'Claude ended the turn with exit status 1.');
  assert.equal(failed.providerText, error.slice(0, 1000), 'the program\'s own words, clipped, as text (never parsed as HTML)');

  const codex = await ctx.runner.send({ provider: 'codex', text: 'hi' });
  await codex.done;
  assert.equal((await ctx.store.read(codex.chatId)).records.at(-1).providerText, 'model not supported');

  // A program that writes nothing to stdout (Codex when its sandbox cannot start): its stderr is its error.
  const opencode = await ctx.runner.send({ provider: 'opencode', model: 'p/m', text: 'hi' });
  await opencode.done;
  const last = (await ctx.store.read(opencode.chatId)).records.at(-1);
  assert.equal(last.text, 'OpenCode ended the turn with exit status 1.');
  assert.equal(last.providerText, 'boom on stderr');
  assert.equal(clipProviderError('a\u0000b\u001bc  '), 'abc');
  // A colour sequence goes whole; zero-width and bidi characters go too.
  assert.equal(clipProviderError('\u001b[31mError:\u001b[0m bad\u200b\u202e key'), 'Error: bad key');
});

test('a program that cannot be started gives chat_start_failed', async t => {
  // Found and checked, then gone before the turn starts.
  const ctx = await setup(t, { spawn: (file, args, options) => spawn(join(tmpdir(), 'fai-chat-vanished-program'), args, options) });
  const { chatId, done } = await ctx.runner.send({ provider: 'claude', text: 'hi' });
  assert.equal((await done).code, 'chat_start_failed');
  assert.equal((await ctx.store.read(chatId)).records.at(-1).text, CHAT_CODES.chat_start_failed('claude'));
});

test('turn token: accepted once, only while its turn runs; unknown or used tokens are refused', async t => {
  const ctx = await setup(t, { control: { opencode: { mode: 'hang' } } });
  const { chatId, turnId, done } = await ctx.runner.send({ provider: 'opencode', model: 'p/m', text: 'hi' });
  await until(async () => (await ctx.calls()).length === 1);
  const [{ token, xdg }] = await ctx.calls();
  assert.equal(xdg, process.env.XDG_CONFIG_HOME ?? null, 'OpenCode keeps the user\'s own config folder (decision #43)');
  assert.equal(ctx.runner.claimToken('not-a-token'), null);
  assert.deepEqual(ctx.runner.claimToken(token), { chatId, turnId });
  assert.equal(ctx.runner.claimToken(token), null, 'single use');
  await ctx.runner.stop(chatId);
  await done;
  assert.equal(ctx.runner.claimToken(token), null, 'its turn has ended');

  await ctx.setControl({ opencode: { mode: 'hang' } });
  const next = await ctx.runner.send({ chatId, text: 'again' });
  await until(async () => (await ctx.calls()).length === 2);
  const second = (await ctx.calls())[1].token;
  assert.notEqual(second, token, 'a new token per turn');
  await ctx.runner.stop(chatId);
  await next.done;
  assert.equal(ctx.runner.claimToken(second), null, 'never claimed, and its turn ended');
});

test('close stops every running turn (daemon shutdown)', async t => {
  const ctx = await setup(t, { control: { claude: { mode: 'hang' } } });
  const turn = await ctx.runner.send({ provider: 'claude', text: 'hi' });
  await until(async () => (await ctx.calls()).length === 1);
  const [{ pid }] = await ctx.calls();
  await ctx.runner.close();
  assert.equal((await turn.done).code, 'chat_stopped');
  await until(() => !alive(pid));
  await assert.rejects(ctx.runner.send({ provider: 'claude', text: 'late' }), { code: 'chat_start_failed' });
});

test('the transcript header\'s rename is retried while Windows refuses it (the panel reading the file), then gives up', async () => {
  const refusing = (codes) => {
    const seen = [];
    return { seen, rename: async (from, to) => {
      seen.push([from, to]);
      const code = codes.shift();
      if (code) throw Object.assign(new Error(code), { code });
    } };
  };
  const flaky = refusing(['EPERM', 'EBUSY', 'EACCES']);
  await renameRetrying('a.tmp', 'a', { rename: flaky.rename, waitMs: 1 });
  assert.equal(flaky.seen.length, 4, 'three refusals, then it lands');
  const missing = refusing(['ENOENT']);
  await assert.rejects(renameRetrying('a.tmp', 'a', { rename: missing.rename, waitMs: 1 }), { code: 'ENOENT' });
  assert.equal(missing.seen.length, 1, 'any other error is not retried');
  const stuck = refusing(Array(10).fill('EPERM'));
  await assert.rejects(renameRetrying('a.tmp', 'a', { rename: stuck.rename, tries: 3, waitMs: 1 }), { code: 'EPERM' });
  assert.equal(stuck.seen.length, 3);
});

const b64 = text => Buffer.from(text).toString('base64');

test('OpenCode: canonical policies exclude other MCP servers and plugins without discovery on send', async t => {
  const ctx = await setup(t);
  const { done } = await ctx.runner.send({ provider: 'opencode', model: 'p/m', text: 'hi' });
  assert.equal((await done).code, null);
  assert.deepEqual(await ctx.listings(), []);
  const [turn] = await ctx.calls();
  const config = JSON.parse(turn.configContent);
  for (const action of ['mcp.use', 'plugin.use', 'skill.use', 'websearch.use', 'tool.use']) {
    assert.ok(config.policies.some(rule => rule.action === action && rule.resource === '*' && rule.effect === 'deny'));
  }
  assert.deepEqual(config.policies.filter(rule => rule.effect === 'allow'), [
    { action: 'mcp.use', resource: 'fai', effect: 'allow' }, { action: 'tool.use', resource: 'fai_*:*', effect: 'allow' }]);
  assert.equal(config.mcp.servers.fai.codemode, false);
  assert.deepEqual(turn.args.slice(0, 2), ['run', '--server']);
  assert.match(turn.args[2], /^http:\/\/127\.0\.0\.1:/);
});

test('attachments: waiting files move into the chat\'s files folder under clean names; the turn text names their paths', async t => {
  const ctx = await setup(t);
  const one = await ctx.uploads.add({ chatId: null, name: '../../secret/report.pdf', mime: 'application/pdf', data: b64('%PDF') });
  const two = await ctx.uploads.add({ chatId: null, name: 'shot.png', mime: 'image/png', data: b64('png bytes') });
  const files = ctx.uploads.check([one.fileId, two.fileId], null);
  const { chatId, done } = await ctx.runner.send({ provider: 'codex', text: 'Read these', files });
  await done;
  const filesDir = ctx.store.filesDir(chatId);
  assert.equal(await readFile(join(filesDir, 'report.pdf'), 'utf8'), '%PDF', 'a path in a name cannot leave files');
  assert.equal(await readFile(join(filesDir, 'shot.png'), 'utf8'), 'png bytes');
  assert.equal(ctx.uploads.waiting(), 0);
  const { records } = await ctx.store.read(chatId);
  assert.deepEqual(records[0].files, [{ name: 'report.pdf', size: 4, type: 'application/pdf' },
    { name: 'shot.png', size: 9, type: 'image/png' }]);
  assert.equal(records[0].text, 'Read these', 'the transcript keeps the user\'s words; the files are listed beside them');
  const [call] = await ctx.calls();
  const paths = [join(filesDir, 'report.pdf'), join(filesDir, 'shot.png')];
  assert.equal(call.args.at(-1), chatTurnText('Read these', paths));
  assert.match(call.args.at(-1), /\n\[FAI Browser\] The user attached these files, saved in this chat's folder: "/);
  assert.deepEqual(call.args.slice(0, 5), ['exec', '-i', paths[0], '-i', paths[1]], 'Codex gets them with -i (D10)');

  // The next message of the same chat: a taken name is numbered, never overwritten.
  const again = await ctx.uploads.add({ chatId, name: 'shot.png', mime: 'image/png', data: b64('second') });
  const next = await ctx.runner.send({ chatId, text: 'And this', files: ctx.uploads.check([again.fileId], chatId) });
  await next.done;
  assert.equal(await readFile(join(filesDir, 'shot (2).png'), 'utf8'), 'second');
  assert.equal(await readFile(join(filesDir, 'shot.png'), 'utf8'), 'png bytes');
  const [, second] = await ctx.calls();
  assert.ok(second.args.includes(join(filesDir, 'shot (2).png')));
  assert.ok(!second.args.includes(paths[1]), 'only this message\'s files are handed over again');

  // A file waiting for one chat cannot be sent with another, or with a new chat.
  const stray = await ctx.uploads.add({ chatId, name: 'x.txt', data: b64('x') });
  assert.throws(() => ctx.uploads.check([stray.fileId], null), { code: 'unknown_file' });
});

test('a new chat whose files cannot be moved is not left behind as an empty chat', async t => {
  const ctx = await setup(t);
  const file = await ctx.uploads.add({ chatId: null, name: 'a.txt', data: b64('a') });
  const [entry] = ctx.uploads.check([file.fileId], null);
  // The same file twice: the second is no longer waiting once the first is moved.
  await assert.rejects(ctx.runner.send({ provider: 'claude', text: 'twice', files: [entry, entry] }), { code: 'unknown_file' });
  assert.equal((await ctx.store.list()).total, 0, 'the chat this send created is gone again');
});

test('a refused turn keeps its files waiting: they are moved only once the turn has its slot', async t => {
  const ctx = await setup(t, { control: { claude: { mode: 'hang' } } });
  const running = await ctx.runner.send({ provider: 'claude', text: 'busy' });
  const file = await ctx.uploads.add({ chatId: running.chatId, name: 'a.txt', data: b64('a') });
  await assert.rejects(ctx.runner.send({ chatId: running.chatId, text: 'more', files: ctx.uploads.check([file.fileId], running.chatId) }),
    { code: 'chat_too_many' });
  assert.equal(ctx.uploads.waiting(), 1, 'still waiting, so the user can send it after Stop');
  await ctx.runner.stop(running.chatId);
  await running.done;
});

test('model lists: what each program reports, read live; a list that fails asks for a typed name', async t => {
  const ctx = await setup(t, { control: { codex: { models: ['gpt-6.1-sol', 'gpt-6-luna'] }, claude: { models: ['fable', 'opus'] },
    opencode: { models: ['ollama-cloud/deepseek-v4.1-flash:1017'] } } });
  assert.deepEqual(await ctx.runner.models('codex'), { models: ['gpt-6.1-sol', 'gpt-6-luna'], efforts: {} });
  assert.deepEqual(await ctx.runner.models('claude'), { models: ['fable', 'opus'], efforts: {} });
  assert.deepEqual(await ctx.runner.models('opencode'), { models: ['ollama-cloud/deepseek-v4.1-flash:1017'], efforts: {} });
  const opencodeList = (await ctx.listings()).find(entry => entry.provider === 'opencode');
  assert.equal(JSON.parse(opencodeList.configContent).policies.find(rule => rule.action === 'mcp.use').effect, 'deny',
    'OpenCode lists under the settings a turn uses');
  await ctx.setControl({ codex: { listFail: true } });
  await assert.rejects(ctx.runner.models('codex'), { code: 'models_unavailable' });
  await assert.rejects(ctx.runner.models('nope'), { code: 'bad_request' });
  const gone = await setup(t, { programs: { codex: { file: join(ctx.dir, 'missing'), prefix: [] } } });
  await assert.rejects(gone.runner.models('codex'), { code: 'chat_not_installed' });
});

test('a chat\'s model changes from its next turn; no model argument until one is picked', async t => {
  const ctx = await setup(t);
  const first = await ctx.runner.send({ provider: 'claude', text: 'one' });
  await first.done;
  assert.equal((await ctx.runner.setModel(first.chatId, 'opus')).model, 'opus');
  await (await ctx.runner.send({ chatId: first.chatId, text: 'two' })).done;
  await ctx.runner.setModel(first.chatId, null);
  await (await ctx.runner.send({ chatId: first.chatId, text: 'three' })).done;
  const calls = await ctx.calls();
  assert.ok(!calls[0].args.includes('--model'));
  assert.equal(calls[1].args[calls[1].args.indexOf('--model') + 1], 'opus');
  assert.ok(!calls[2].args.includes('--model'), 'back to the program\'s own default');
  await assert.rejects(ctx.runner.setModel(first.chatId, '--help'), { code: 'bad_request' });
  await assert.rejects(ctx.runner.setModel('c00000000000000000000', 'opus'), { code: 'unknown_chat' });
});

function effortCatalogue(provider, entries) {
  if (provider === 'codex') return JSON.stringify({ models: entries.map(({ name, levels, default: ownDefault }) => ({
    slug: name, visibility: 'list', default_reasoning_level: ownDefault,
    supported_reasoning_levels: levels?.map(effort => ({ effort, description: `Program says ${effort}` })) })) });
  if (provider === 'claude') return JSON.stringify({ type: 'control_response', response: { subtype: 'success', response: {
    models: entries.map(({ name, levels }) => ({ value: name, supportsEffort: Boolean(levels), supportedEffortLevels: levels })) } } });
  return JSON.stringify({ data: entries.map(({ name, levels }) => ({ providerID: name.split('/')[0],
    id: name.slice(name.indexOf('/') + 1), type: 'chat', variants: (levels ?? []).map(id => ({ id })) })) });
}

const effortEntries = [{ name: 'p/model', levels: ['ponder', 'reflect'], default: 'reflect' }, { name: 'p/plain' }];

function effortArgument(provider, args) {
  if (provider === 'codex') return args.find(arg => arg.startsWith('model_reasoning_effort=')) ?? null;
  if (provider === 'opencode') return args[args.indexOf('-m') + 1]?.split('#')[1] ?? null;
  const index = args.indexOf('--effort');
  return index < 0 ? null : args[index + 1];
}

test('effort: current catalogue only, explicit choices survive resume, unknown/no-level models fall back with a line', async t => {
  for (const provider of ['codex', 'claude', 'opencode']) {
    const ctx = await setup(t, { control: { [provider]: { catalogue: effortCatalogue(provider, effortEntries) } } });
    const listed = await ctx.runner.models(provider);
    assert.deepEqual(listed.efforts['p/model'].levels.map(level => level.value), ['ponder', 'reflect']);
    const first = await ctx.runner.send({ provider, model: 'p/model', text: 'one' });
    await first.done;
    assert.equal(effortArgument(provider, (await ctx.calls())[0].args), null, 'the reported default is never passed');
    await ctx.runner.setModel(first.chatId, 'p/model', 'ponder');
    await (await ctx.runner.send({ chatId: first.chatId, text: 'two' })).done;
    assert.equal(effortArgument(provider, (await ctx.calls())[1].args), provider === 'codex' ? 'model_reasoning_effort="ponder"' : 'ponder');
    assert.equal((await ctx.store.header(first.chatId)).effort, 'ponder');
    await ctx.runner.setModel(first.chatId, 'p/plain');
    await (await ctx.runner.send({ chatId: first.chatId, text: 'three' })).done;
    assert.equal(effortArgument(provider, (await ctx.calls())[2].args), null);
    const history = await ctx.store.read(first.chatId);
    assert.match(history.records.find(record => record.code === 'effort_unavailable').text, /no longer lists.*program.s default/i);
    await ctx.runner.setModel(first.chatId, 'typed-unknown', 'ponder');
    await (await ctx.runner.send({ chatId: first.chatId, text: 'four' })).done;
    assert.equal(effortArgument(provider, (await ctx.calls())[3].args), null);
    await ctx.runner.setModel(first.chatId, null, null);
    assert.equal((await ctx.store.header(first.chatId)).effort, null);
    await assert.rejects(ctx.runner.setModel(first.chatId, 'p/model', '--help'), { code: 'bad_request' });
    await assert.rejects(ctx.runner.send({ provider, model: 'p/model', effort: '-x', text: 'unsafe' }), { code: 'bad_request' });
    assert.equal((await ctx.listings()).filter(call => call.listing[0] === 'serve' || call.listing[0] === 'models' || call.listing[1] === 'models'
      || call.listing.includes('--input-format')).length, 1, 'no discovery on send or model/effort change');
  }
});

test('effort: refreshed/failed/missing catalogues omit a saved choice; initial send and old headers are compatible', async t => {
  const ctx = await setup(t, { control: { codex: { catalogue: effortCatalogue('codex', effortEntries) } } });
  await ctx.runner.models('codex');
  const first = await ctx.runner.send({ provider: 'codex', model: 'p/model', effort: 'ponder', text: 'one' });
  await first.done;
  assert.equal(effortArgument('codex', (await ctx.calls())[0].args), 'model_reasoning_effort="ponder"');
  await ctx.setControl({ codex: { catalogue: effortCatalogue('codex', [{ name: 'p/model', levels: ['reflect'] }]) } });
  await ctx.runner.models('codex');
  await (await ctx.runner.send({ chatId: first.chatId, text: 'removed choice' })).done;
  assert.equal(effortArgument('codex', (await ctx.calls())[1].args), null);
  await ctx.setControl({ codex: { listFail: true } });
  await assert.rejects(ctx.runner.models('codex'), { code: 'models_unavailable' });
  await ctx.runner.setModel(first.chatId, 'p/model', 'reflect');
  await (await ctx.runner.send({ chatId: first.chatId, text: 'failed list' })).done;
  assert.equal(effortArgument('codex', (await ctx.calls())[2].args), null);
  const cold = await setup(t);
  const unknown = await cold.runner.send({ provider: 'codex', model: 'p/model', effort: 'ponder', text: 'no catalogue since restart' });
  await unknown.done;
  assert.equal(effortArgument('codex', (await cold.calls())[0].args), null);
  assert.equal((await cold.store.read(unknown.chatId)).records.filter(record => record.code === 'effort_unavailable').length, 1);
  const header = await cold.store.create({ provider: 'codex', title: 'old chat' });
  assert.equal((await cold.store.header(header.chatId)).effort, null);
});

test('Claude capability discovery sends only initialize; unsupported initialization falls back to help without levels', async t => {
  const ctx = await setup(t, { control: { claude: { initFail: true, models: ['alias-from-help'] } } });
  assert.deepEqual(await ctx.runner.models('claude'), { models: ['alias-from-help'], efforts: {} });
  const log = (await readFile(join(ctx.dir, 'calls.jsonl'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const request = log.find(line => line.discoveryInput);
  assert.equal(JSON.parse(request.discoveryInput).request.subtype, 'initialize');
  assert.equal(request.discoveryInput.trim().split('\n').length, 1);
});

test('effort changes during a running turn apply to the next message and wake, with no new listing', async t => {
  const ctx = await setup(t, { control: { codex: { hold: true, catalogue: effortCatalogue('codex', effortEntries) } } });
  await ctx.runner.models('codex');
  const first = await ctx.runner.send({ provider: 'codex', model: 'p/model', effort: 'ponder', text: 'one' });
  await until(async () => (await ctx.calls()).length === 1);
  await ctx.runner.setModel(first.chatId, 'p/model', 'reflect');
  await ctx.setControl({ codex: {} });
  await writeFile(join(ctx.dir, 'release'), '');
  await first.done;
  assert.equal(effortArgument('codex', (await ctx.calls())[0].args), 'model_reasoning_effort="ponder"');
  await (await ctx.runner.send({ chatId: first.chatId, text: 'next message' })).done;
  assert.equal(effortArgument('codex', (await ctx.calls())[1].args), 'model_reasoning_effort="reflect"');
  await (await ctx.runner.startTurn({ chatId: first.chatId, text: '[FAI Browser] Resume approved tab.',
    record: { role: 'fai', text: 'Resume approved tab.' } })).done;
  assert.equal(effortArgument('codex', (await ctx.calls())[2].args), 'model_reasoning_effort="reflect"');
  assert.equal((await ctx.listings()).length, 1, 'a wake uses the same cached catalogue');
  const path = join(ctx.root, 'chats', first.chatId, 'chat.jsonl');
  const lines = (await readFile(path, 'utf8')).split('\n');
  const header = JSON.parse(lines[0]);
  delete header.effort;
  lines[0] = JSON.stringify(header);
  await writeFile(path, lines.join('\n'));
  assert.equal((await ctx.store.header(first.chatId)).effort, null, 'a real old header has no effort property');
});

test('Claude discovery without models falls back; timeout kills the discovery process group and uses help', async t => {
  for (const control of [{ initMissingModels: true }, { initHang: true }]) {
    const ctx = await setup(t, { discoveryTimeoutMs: 200, control: { claude: { ...control, models: ['help-alias'] } } });
    const start = Date.now();
    assert.deepEqual(await ctx.runner.models('claude'), { models: ['help-alias'], efforts: {} });
    assert.ok(Date.now() - start < 8000);
    if (control.initHang && process.platform !== 'win32') {
      const lines = (await readFile(join(ctx.dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
      const entry = lines.find(line => line.discoveryPid);
      assert.ok(entry);
      for (const pid of [entry.discoveryPid, entry.discoveryChild]) await until(async () => {
        if (!alive(pid)) return true;
        return (await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')).includes(') Z ');
      });
    }
  }
});

async function deadProcess(pid) {
  return !alive(pid) || (await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')).includes(') Z ');
}

test('review: shutdown awaits hanging discovery and its descendants', async t => {
  const ctx = await setup(t, { discoveryTimeoutMs: 2000, control: { claude: { initHang: true } } });
  const listing = ctx.runner.models('claude').catch(() => null);
  let entry;
  await until(async () => {
    const lines = (await readFile(join(ctx.dir, 'calls.jsonl'), 'utf8').catch(() => '')).trim().split('\n');
    entry = lines.filter(Boolean).map(JSON.parse).find(line => line.discoveryPid);
    return Boolean(entry);
  });
  try {
    await ctx.runner.close();
    assert.ok(await deadProcess(entry.discoveryPid), 'shutdown must await discovery termination');
    await until(() => deadProcess(entry.discoveryChild));
    await listing;
    await assert.rejects(ctx.runner.models('claude'));
  } finally {
    for (const pid of [entry.discoveryChild, entry.discoveryPid]) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await listing;
  }
});

test('review: normal discovery completion and parent exit clean descendants', async t => {
  // Windows completes initialization before closing input, while the parent can still own its tree.
  for (const initDescendants of process.platform === 'win32' ? [true] : [true, 'exit']) {
    const ctx = await setup(t, { control: { claude: { initDescendants, catalogue: effortCatalogue('claude', effortEntries) } } });
    await ctx.runner.models('claude');
    const entry = (await readFile(join(ctx.dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse).find(line => line.discoveryChild);
    try { await until(() => deadProcess(entry.discoveryChild), 500); }
    finally { try { process.kill(entry.discoveryChild, 'SIGKILL'); } catch {} }
  }
});

test('review: send and wake retain the last completed capabilities while refresh is pending', async t => {
  const catalogue = effortCatalogue('codex', effortEntries);
  const ctx = await setup(t, { control: { codex: { catalogue } } });
  await ctx.runner.models('codex');
  const first = await ctx.runner.send({ provider: 'codex', model: 'p/model', effort: 'ponder', text: 'one' });
  await first.done;
  await ctx.setControl({ codex: { catalogue, listDelay: 1000 } });
  const refresh = ctx.runner.models('codex');
  await (await ctx.runner.send({ chatId: first.chatId, text: 'during refresh' })).done;
  await (await ctx.runner.startTurn({ chatId: first.chatId, text: 'wake', record: { role: 'fai', text: 'wake' } })).done;
  await refresh;
  for (const call of await ctx.calls()) assert.equal(effortArgument('codex', call.args), 'model_reasoning_effort="ponder"');
  assert.equal((await ctx.store.read(first.chatId)).records.some(line => line.code === 'effort_unavailable'), false);
});

test('review: an existing send carries its own effort even before the header write', async t => {
  const ctx = await setup(t, { control: { codex: { catalogue: effortCatalogue('codex', effortEntries) } } });
  await ctx.runner.models('codex');
  const first = await ctx.runner.send({ provider: 'codex', model: 'p/model', effort: 'ponder', text: 'one' });
  await first.done;
  await (await ctx.runner.send({ chatId: first.chatId, effort: 'reflect', text: 'two' })).done;
  assert.equal(effortArgument('codex', (await ctx.calls())[1].args), 'model_reasoning_effort="reflect"');
  assert.equal((await ctx.store.header(first.chatId)).effort, 'reflect');
});

test('review: discovery preserves UTF-8 across stdout chunk boundaries', async t => {
  const entries = [{ name: 'modèle', levels: ['réfléchir'] }];
  const ctx = await setup(t, { control: { claude: { catalogue: effortCatalogue('claude', entries), splitUnicode: true } } });
  const listed = await ctx.runner.models('claude');
  assert.deepEqual(listed.models, ['modèle']);
  assert.equal(listed.efforts['modèle'].levels[0].value, 'réfléchir');
});

test('review: Windows normal initialization cleans the tree while the parent is alive', { skip: process.platform === 'win32' }, async t => {
  const { mkdir, chmod } = await import('node:fs/promises');
  const ctx = await setup(t, { control: { claude: { initDescendants: true, catalogue: effortCatalogue('claude', effortEntries) } } });
  await mkdir(join(ctx.dir, 'System32'));
  const taskkill = join(ctx.dir, 'System32', 'taskkill.exe');
  await writeFile(taskkill, `#!${process.execPath}\nconst fs = require('node:fs'); const pid = Number(process.argv[3]);\nfs.writeFileSync(${JSON.stringify(join(ctx.dir, 'tree-cleaned'))}, String(pid));\ntry { process.kill(-pid, 'SIGKILL'); } catch {}\n`);
  await chmod(taskkill, 0o700);
  const runner = createChatRunner({ store: ctx.store, root: ctx.root, server: SERVER, tools: TOOLS, programs: standins(),
    platform: 'win32', env: { ...process.env, STANDIN_DIR: ctx.dir, SystemRoot: ctx.dir },
    discoverySpawn: (file, args, options) => spawn(file, args, { ...options, detached: true }) });
  t.after(() => runner.close());
  await runner.models('claude');
  assert.ok(await readFile(join(ctx.dir, 'tree-cleaned'), 'utf8'));
  const entry = (await readFile(join(ctx.dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse).find(line => line.discoveryChild);
  try { await until(() => deadProcess(entry.discoveryChild), 500); }
  finally { try { process.kill(entry.discoveryChild, 'SIGKILL'); } catch {} }
});

const opencodeCapture = name => join(import.meta.dirname, 'fixtures', 'chat-output', 'opencode-2.6.3', name);

test('OpenCode 2 captured stdout streams into the transcript before exit, across one-byte UTF-8 chunks, and resumes', async t => {
  const ctx = await setup(t, { control: { opencode: { outputFixture: opencodeCapture('run-real.stdout'),
    chunkSize: 1, outputHold: true } } });
  const first = await ctx.runner.send({ provider: 'opencode', model: 'p/m', text: 'one' });
  await until(async () => (await ctx.store.read(first.chatId)).records.some(record => record.text === 'Bonjour café.'));
  assert.equal(ctx.runner.running(first.chatId), true, 'the completed block arrives while the provider still runs');
  const header = await ctx.store.header(first.chatId);
  assert.match(header.conversationId, /^ses_/);
  await ctx.runner.stop(first.chatId);
  assert.equal((await first.done).code, 'chat_stopped');
  await ctx.setControl({ opencode: { outputFixture: opencodeCapture('resume-real.stdout'), chunkSize: 7 } });
  const second = await ctx.runner.send({ chatId: first.chatId, text: 'two' });
  assert.equal((await second.done).code, null);
  const args = (await ctx.calls())[1].args;
  assert.equal(args[args.indexOf('--session') + 1], header.conversationId);
  assert.equal((await ctx.store.read(first.chatId)).records.filter(record => record.text === 'Bonjour café.').length, 2);
});

test('OpenCode 2 captured error is a plain failure even if its process exits zero', async t => {
  const ctx = await setup(t, { control: { opencode: { outputFixture: opencodeCapture('run-error.stdout') } } });
  const turn = await ctx.runner.send({ provider: 'opencode', model: 'p/m', text: 'one' });
  assert.equal((await turn.done).code, 'chat_turn_failed');
  const notice = (await ctx.store.read(turn.chatId)).records.at(-1);
  assert.equal(notice.providerText, 'Model unavailable: missing/missing');
  assert.match(notice.text, /^OpenCode ended the turn/);
});

for (const ending of ['stop', 'timeout', 'shutdown', 'exit']) {
  test(`OpenCode 2 ${ending} ends the whole turn process tree`,
    { skip: ending === 'exit' && process.platform === 'win32' ? 'parent-exit reaping uses POSIX process groups' : false }, async t => {
    const ctx = await setup(t, { turnLimitMs: ending === 'timeout' ? 350 : 30_000,
      control: { opencode: { mode: ending === 'exit' ? 'orphan' : 'hang' } } });
    const turn = await ctx.runner.send({ provider: 'opencode', model: 'p/m', text: 'one' });
    await until(async () => (await ctx.grandchildren()).length > 0);
    if (ending === 'stop') await ctx.runner.stop(turn.chatId);
    if (ending === 'shutdown') await ctx.runner.close();
    const result = await turn.done;
    assert.equal(result.code, ending === 'exit' ? null : ending === 'timeout' ? 'chat_timed_out' : 'chat_stopped');
    for (const pid of await ctx.grandchildren()) await until(() => deadProcess(pid));
  });
}

for (const ending of ['timeout', 'shutdown', 'success']) {
  test(`OpenCode 2 discovery ${ending} reaps its private server and descendants`, async t => {
    const ctx = await setup(t, { discoveryTimeoutMs: ending === 'timeout' ? 350 : 5000,
      control: { opencode: { initHang: ending !== 'success', initDescendants: true } } });
    const pending = ctx.runner.models('opencode');
    // Attach the rejection handler before waiting for a process on a loaded host.
    const settled = pending.then(value => ({ value }), error => ({ error }));
    let entry;
    await until(async () => {
      entry = (await readFile(join(ctx.dir, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
        .map(JSON.parse).find(line => line.discoveryChild);
      return Boolean(entry);
    });
    if (ending === 'shutdown') await ctx.runner.close();
    const result = await settled;
    if (ending === 'success') assert.deepEqual(result.value.models, ['p/m', 'q/n']);
    else assert.equal(result.error.code, 'models_unavailable');
    for (const pid of [entry.discoveryPid, entry.discoveryChild]) await until(() => deadProcess(pid));
  });
}

test('OpenCode 2 discovery handles initial empty snapshots and split UTF-8 metadata', async t => {
  const entries = [{ name: 'p/modèle', levels: ['réfléchir'] }];
  const ctx = await setup(t, { control: { opencode: { emptyPlugins: 2, splitUnicode: true,
    catalogue: effortCatalogue('opencode', entries) } } });
  const result = await ctx.runner.models('opencode');
  assert.deepEqual(result.models, ['p/modèle']);
  assert.equal(result.efforts['p/modèle'].levels[0].value, 'réfléchir');
});

for (const ending of ['stop', 'timeout', 'shutdown']) {
  test(`OpenCode ${ending} awaits its unresponsive detached server`, { skip: process.platform === 'win32' }, async t => {
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    t.after(() => { try { process.kill(-unrelated.pid, 'SIGKILL'); } catch {} });
    const ctx = await setup(t, { turnLimitMs: ending === 'timeout' ? 1000 : 30_000,
      control: { opencode: { mode: 'hang', detachedServer: true } } });
    const turn = await ctx.runner.send({ provider: 'opencode', model: 'p/m', text: 'one' });
    await until(async () => (await ctx.grandchildren()).length > 0);
    const pids = await ctx.grandchildren();
    t.after(() => { for (const pid of pids) { try { process.kill(-pid, 'SIGKILL'); } catch {} } });
    for (const pid of pids) process.kill(pid, 'SIGSTOP');
    if (ending === 'stop') await ctx.runner.stop(turn.chatId);
    if (ending === 'shutdown') await ctx.runner.close();
    await turn.done;
    // The stop awaited the server FAI started. Its descendants got the same SIGKILL through the owned group, and the
    // kernel finishes them a moment after the awaited exit: they must be gone shortly, with nothing further done.
    for (const pid of pids) await until(() => deadProcess(pid), 2000);
    assert.ok(alive(unrelated.pid), 'a process outside the owned groups is untouched');
  });
}

test('OpenCode normal completion awaits its directly owned server', async t => {
  const ctx = await setup(t);
  const turn = await ctx.runner.send({ provider: 'opencode', model: 'p/m', text: 'one' });
  assert.equal((await turn.done).code, null);
  const log = (await readFile(join(ctx.dir, 'calls.jsonl'), 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  const server = log.find(entry => entry.turnServer);
  assert.ok(server);
  assert.ok(await deadProcess(server.turnServer));
  assert.ok(await deadProcess((await ctx.calls())[0].pid));
});
