// OpenCode 2.6.3, isolated captures: public free turn/resume and a local inference fixture for tool/error cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { createOutputParser, parseModelCatalogue, turnCommand } from '../src/chat-providers.js';
import { readOpencodeModels } from '../src/chat-opencode.js';

const capture = name => readFile(new URL(`./fixtures/chat-output/opencode-2.6.3/${name}`, import.meta.url), 'utf8');
const events = async name => (await capture(name)).trim().split('\n').map(JSON.parse);

test('captured OpenCode 2 CLI describes standalone runs, resume and model#variant selection', async () => {
  assert.match(await capture('version.stdout'), /v2\.6\.3/);
  const help = await capture('run-help.stdout');
  for (const option of ['--standalone', '--session', '--format', 'provider/model#variant', '--agent', '--file']) {
    assert.ok(help.includes(option), option);
  }
  assert.ok(!(await capture('models-help.stdout')).includes('--verbose'));
});

test('credential-free captured turn and resume keep the same session and exact UTF-8 reply', async () => {
  const first = await events('run-real.stdout');
  const resumed = await events('resume-real.stdout');
  assert.deepEqual(first.map(event => event.type), ['step_start', 'text', 'step_finish']);
  assert.equal(first.find(event => event.type === 'text').part.text, 'Bonjour café.');
  assert.equal(resumed.find(event => event.type === 'text').part.text, 'Bonjour café.');
  assert.equal(resumed[0].sessionID, first[0].sessionID);
  assert.equal(first.at(-1).part.reason, 'stop');
});

test('captured OpenCode 2 tools and failures use the canonical event/error shapes', async () => {
  const tool = (await events('tool-local.jsonl')).find(event => event.type === 'tool_use');
  assert.equal(tool.part.tool, 'fai_fai_browser_status');
  assert.equal(tool.part.state.status, 'completed');
  const error = (await events('run-error.stdout')).at(-1);
  assert.equal(error.type, 'error');
  assert.equal(typeof error.error.message, 'string');
  assert.ok(error.error.message.length > 0);
  assert.equal(error.error.data, undefined);
});

test('captured OpenCode 2 metadata reports model variants as records with their own ids', async () => {
  const catalogue = JSON.parse(await readFile(new URL('./fixtures/chat-effort/opencode-2.6.3.json', import.meta.url)));
  assert.ok(catalogue.data.length > 0);
  assert.ok(catalogue.data.some(model => model.variants.length > 0));
  for (const model of catalogue.data) {
    assert.equal(typeof model.providerID, 'string');
    assert.equal(typeof model.id, 'string');
    assert.ok(Array.isArray(model.variants));
    for (const variant of model.variants) assert.equal(typeof variant.id, 'string');
  }
});

test('the adapter reads captured 2.x model identities and variant ids without inferred levels', async () => {
  const raw = await readFile(new URL('./fixtures/chat-effort/opencode-2.6.3.json', import.meta.url), 'utf8');
  const catalogue = parseModelCatalogue('opencode', raw);
  const records = JSON.parse(raw).data;
  assert.deepEqual(catalogue.models, records.map(model => `${model.providerID}/${model.id}`));
  for (const model of records) {
    const name = `${model.providerID}/${model.id}`;
    assert.deepEqual(catalogue.efforts[name]?.levels ?? [], model.variants.map(variant => ({ value: variant.id, description: '' })));
  }
});

test('captured configured OpenCode model without the optional type field keeps its model and variants', async () => {
  const raw = await readFile(new URL('./fixtures/chat-effort/opencode-2.6.3-custom.json', import.meta.url), 'utf8');
  const custom = JSON.parse(raw).data.find(model => model.providerID === 'fixture');
  assert.equal(custom.type, undefined);
  const result = parseModelCatalogue('opencode', raw);
  assert.ok(result.models.includes('fixture/probe'));
  assert.deepEqual(result.efforts['fixture/probe'].levels.map(level => level.value), custom.variants.map(variant => variant.id));
});

test('captured reasoning and retries stay hidden while the eventual text arrives once', async () => {
  for (const name of ['thinking-local.jsonl', 'retry-local.jsonl']) {
    const raw = await events(name);
    assert.ok(raw.some(event => event.type === (name.startsWith('thinking') ? 'reasoning' : 'retry')));
    const parser = createOutputParser('opencode');
    const output = raw.flatMap(event => parser.line(JSON.stringify(event)));
    assert.deepEqual(output.filter(event => event.type === 'message').map(event => event.text), ['Bonjour café.']);
    assert.deepEqual(output.filter(event => event.type === 'error'), []);
  }
});

test('the adapter surfaces captured 2.x errors, ignores tools, and never treats a tool step as turn completion', async () => {
  for (const name of ['run-error.stdout', 'tool-real.jsonl']) {
    const raw = await events(name);
    const parsed = raw.flatMap(event => createOutputParser('opencode').line(JSON.stringify(event)));
    assert.deepEqual(parsed.filter(event => event.type === 'error').map(event => event.message),
      raw.filter(event => event.type === 'error').map(event => event.error.message));
    assert.ok(parsed.some(event => event.type === 'end' && event.ok === false));
  }
  const parser = createOutputParser('opencode');
  const parsed = (await events('tool-local.jsonl')).flatMap(event => parser.line(JSON.stringify(event)));
  assert.deepEqual(parsed.filter(event => event.type === 'message').map(event => event.text), ['Bonjour café.']);
  assert.deepEqual(parsed.filter(event => event.type === 'end'), [], 'process exit ends the turn, not step_finish');
});

test('a 2.x turn owns a private server, selects its variant and exposes only direct FAI tools', () => {
  const command = turnCommand('opencode', { text: 'hello', model: 'p/model', effort: 'future-variant',
    filesDir: '/chat/files', root: '/chat', server: { command: '/node', args: ['/mcp.js'] }, tools: [] });
  assert.ok(command.args.includes('--standalone'));
  assert.equal(command.args[command.args.indexOf('-m') + 1], 'p/model#future-variant');
  assert.ok(!command.args.includes('--pure'));
  const config = JSON.parse(command.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.mcp.servers.fai.codemode, false);
  assert.deepEqual(config.instructions, [join('/chat', 'AGENTS.md')]);
  assert.equal(config.agents['fai-browser-chat'].permissions[0].effect, 'deny');
  assert.ok(config.policies.some(rule => rule.action === 'plugin.use' && rule.resource === '*' && rule.effect === 'deny'));
});

test('private OpenCode metadata requests bind the working folder, authenticate, and cap response bytes', async t => {
  const requests = [];
  const directory = '/disposable/chat café';
  const server = http.createServer((req, res) => {
    requests.push({ path: new URL(req.url, 'http://localhost'), auth: req.headers.authorization });
    const body = req.url.startsWith('/api/plugin') ? { data: [{ id: 'ready' }] } : { data: 'x'.repeat(200) };
    res.end(JSON.stringify(body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const endpoint = `http://127.0.0.1:${server.address().port}/`;
  await assert.rejects(readOpencodeModels(endpoint, 'fixture-password', { directory, maxBuffer: 64,
    signal: AbortSignal.timeout(2000) }), /too large/);
  assert.deepEqual(requests.map(request => request.path.pathname), ['/api/plugin', '/api/model']);
  for (const request of requests) {
    assert.equal(request.path.searchParams.get('location[directory]'), directory);
    assert.equal(request.auth, `Basic ${Buffer.from('opencode:fixture-password').toString('base64')}`);
  }
  for (const endpoint of ['https://127.0.0.1:1234', 'http://example.com:1234', 'http://127.0.0.1:1234/path']) {
    await assert.rejects(readOpencodeModels(endpoint, 'fixture-password', { directory, maxBuffer: 64 }), /private OpenCode endpoint/);
  }
});

test('captured cancellation ends the process without inventing a final message', async () => {
  const receipt = JSON.parse(await capture('cancel-local.status.json'));
  assert.deepEqual(receipt, { code: 143, signal: 'SIGTERM', stdoutBytes: 0, stderrBytes: 0 });
  assert.equal(await capture('cancel-local.jsonl'), '', 'SIGTERM exited before the first JSON event in this capture');
});
