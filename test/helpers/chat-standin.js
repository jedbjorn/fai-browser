// A stand-in for a provider's program (Claude Code, Codex, OpenCode) in the chat runner tests: `node chat-standin.js
// <provider> <the program's own arguments>`. It answers --version and the status commands from STANDIN_DIR/control.json,
// logs every call to STANDIN_DIR/calls.jsonl (arguments, working folder, the turn token), and plays one turn in the
// provider's output shape (D5) as control.json's `mode` says: ok, fail, stderr, hang (with a child process). With
// `hold: true` a turn waits (its process running) until the test writes STANDIN_DIR/release, which it then removes.
import { appendFileSync, readFileSync, unlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { join } from 'node:path';

const [provider, ...args] = process.argv.slice(2);
const DEFAULT_VERSIONS = { claude: '2.1.325 (Claude Code)', codex: '0.169.0', opencode: '2.6.3' };
const dir = process.env.STANDIN_DIR;
let control = {};
try {
  control = JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8'))[provider] ?? {};
} catch {
  // Defaults.
}
const log = entry => appendFileSync(join(dir, 'calls.jsonl'), `${JSON.stringify({ provider, pid: process.pid, ...entry })}\n`);
const out = value => process.stdout.write(`${JSON.stringify(value)}\n`);

if (args[0] === '--version') {
  process.stdout.write(`${provider === 'codex' ? 'codex-cli ' : ''}${control.version ?? DEFAULT_VERSIONS[provider]}\n`);
  process.exit(0);
}
if ((provider === 'claude' && args[0] === 'auth') || (provider === 'codex' && args[0] === 'login')) {
  const signedIn = control.signedIn ?? true;
  if (provider === 'claude') out({ loggedIn: signedIn, authMethod: 'claude.ai' });
  else process.stdout.write(signedIn ? 'Logged in using ChatGPT\n' : 'Not logged in\n');
  process.exit(signedIn ? 0 : 1);
}

// A disposable OpenCode private server: the runner reads the same API records as the installed CLI's UI.
if (provider === 'opencode' && args[0] === 'serve') {
  if (process.env.FAI_CHAT_TURN_TOKEN) {
    log({ turnServer: process.pid });
    if (control.detachedServer) {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      log({ grandchild: process.pid }); log({ grandchild: child.pid });
    }
  } else log({ listing: args, cwd: process.cwd(), configContent: process.env.OPENCODE_CONFIG_CONTENT });
  if (control.initHang || control.initDescendants) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    log({ discoveryPid: process.pid, discoveryChild: child.pid });
  }
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    if (control.initHang) return;
    const location = new URL(req.url, 'http://localhost');
    if (location.searchParams.get('location[directory]') !== process.cwd()) { res.writeHead(400).end(); return; }
    if (location.pathname === '/api/plugin') {
      res.end(JSON.stringify({ data: requests++ < (control.emptyPlugins ?? 0) ? [] : [{ id: 'ready' }] }));
      return;
    }
    if (control.listDelay) await new Promise(resolve => setTimeout(resolve, control.listDelay));
    if (control.listFail) { res.writeHead(500).end(); return; }
    const names = control.models ?? ['p/m', 'q/n'];
    const catalogue = control.catalogue ?? JSON.stringify({ data: names.map(name => ({ providerID: name.split('/')[0],
      id: name.slice(name.indexOf('/') + 1), type: 'chat', variants: [] })) });
    if (control.splitUnicode) {
      const bytes = Buffer.from(catalogue);
      const index = bytes.indexOf(Buffer.from('é')) + 1;
      res.write(bytes.subarray(0, index));
      await new Promise(resolve => setTimeout(resolve, 50));
      res.end(bytes.subarray(index));
    } else res.end(catalogue);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  out({ url: `http://127.0.0.1:${server.address().port}/` });
  await new Promise(() => {});
}

// Model lists for the other programs. Each call is logged with its discovery arguments.
const listing = (provider === 'codex' && args[0] === 'debug' && args[1] === 'models')
  || (provider === 'claude' && (args[0] === '--help' || args.includes('--input-format')))
;
if (listing) {
  if (args.includes('--input-format')) {
    let input = '';
    await new Promise(resolve => process.stdin.on('data', chunk => { input += chunk; if (input.includes('\n')) resolve(); }));
    log({ discoveryInput: input });
    if (control.initHang) {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
      log({ discoveryPid: process.pid, discoveryChild: child.pid });
      await new Promise(() => {});
    }
    if (control.initMissingModels) { out({ type: 'control_response', response: { subtype: 'success', response: {} } }); process.exit(0); }
    if (control.initFail) process.exit(1);
  }
  log({ listing: args, cwd: process.cwd(), configContent: process.env.OPENCODE_CONFIG_CONTENT ?? null,
    noProjectConfig: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null });
  if (control.listFail) {
    process.stderr.write('could not list\n');
    process.exit(1);
  }
  if (control.listDelay) await new Promise(resolve => setTimeout(resolve, control.listDelay));
  if (control.initDescendants && args.includes('--input-format')) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    log({ discoveryPid: process.pid, discoveryChild: child.pid });
  }
  if (typeof control.catalogue === 'string') {
    if (control.splitUnicode) {
      const bytes = Buffer.from(control.catalogue);
      const index = bytes.indexOf(Buffer.from('é')) + 1;
      process.stdout.write(bytes.subarray(0, index));
      await new Promise(resolve => setTimeout(resolve, 50));
      process.stdout.write(bytes.subarray(index));
      process.exit(0);
    }
    process.stdout.write(control.catalogue + (control.initDescendants ? '\n' : ''));
    if (control.initDescendants === true) await new Promise(() => {});
    process.exit(0);
  }
  const names = control.models ?? { codex: ['gpt-a', 'gpt-b'], claude: ['fable', 'opus', 'sonnet'], opencode: ['p/m', 'q/n'] }[provider];
  if (provider === 'codex') {
    out({ models: [...names.map((slug, index) => ({ slug, visibility: 'list', priority: index + 1 })),
      { slug: 'hidden-one', visibility: 'hide', priority: 0 }] });
  } else if (provider === 'claude') {
    process.stdout.write(`Usage: claude [options]\n  --mcp-config <configs...>   Load MCP servers\n  --model <model>   Model for the current session. Provide\n`
      + `                    an alias for the latest model (e.g. ${names.map(name => `'${name}'`).join(', ')}) or a\n`
      + `                    model's full name.\n  --permission-mode <mode>   Permission mode ('default', 'plan')\n`);
  } else {
    process.stdout.write(`${names.join('\n')}\n`);
  }
  process.exit(0);
}

const token = process.env.FAI_CHAT_TURN_TOKEN ?? null;
log({ args, cwd: process.cwd(), token, xdg: process.env.XDG_CONFIG_HOME ?? null,
  configContent: process.env.OPENCODE_CONFIG_CONTENT ?? null,
  faiSecret: Object.keys(process.env).filter(name => /^FAI_/.test(name) && !['FAI_HOME', 'FAI_CHAT_TURN_TOKEN'].includes(name)) });
if (control.realMcp) {
  const { spawnMcp } = await import('./mcp-harness.js');
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).mcp.servers.fai;
  const mcp = spawnMcp({ ...process.env, FAI_MCP_APPROVAL_WAIT_MS: '1000', FAI_DAEMON_PORT: String(control.mcpPort) },
    { bin: config.command[0], args: config.command.slice(1) });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'opencode', version: '2.6.3' } });
  mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const meta = { 'ai.opencode/sessionID': 'ses_disposablechatidentity' };
  log({ mcpStatus: await mcp.callTool('fai_browser_status', {}, { meta }) });
  const inviteId = /invite (inv-[a-z0-9]+)\)/.exec(args.at(-1))?.[1];
  if (inviteId) log({ mcpJoined: await mcp.callTool('fai_browser_open', { inviteId }, { meta }) });
  await mcp.close();
}
if (control.hold) {
  await new Promise(resolve => {
    const timer = setInterval(() => {
      try {
        unlinkSync(join(dir, 'release'));
      } catch {
        return;
      }
      clearInterval(timer);
      resolve();
    }, 20);
  });
}
const mode = control.mode ?? 'ok';
const conversation = control.conversation ?? `conv-${provider}`;
const turnIndex = args.includes('--resume') || args.includes('resume') || args.includes('--session') ? 2 : 1;
const answer = `answer ${turnIndex} from ${provider}`;

if (control.outputFixture) {
  const bytes = readFileSync(control.outputFixture);
  for (let offset = 0; offset < bytes.length; offset += control.chunkSize ?? bytes.length) {
    process.stdout.write(bytes.subarray(offset, offset + (control.chunkSize ?? bytes.length)));
    if (control.chunkSize) await new Promise(resolve => setTimeout(resolve, 1));
  }
  if (control.outputHold) await new Promise(() => {});
  process.exit(control.outputExit ?? 0);
}
if (mode === 'hang' || mode === 'orphan') {
  // A child of its own, like the MCP server a real program starts: Stop must end it too.
  const child = control.detachedServer && args.includes('--server') ? null
    : spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: control.detachedServer === true });
  if (child) log({ grandchild: child.pid });
  if (provider === 'claude') out({ type: 'system', subtype: 'init', session_id: conversation, model: 'stand-in-model' });
  if (mode === 'orphan') process.exit(0);
  setInterval(() => {}, 1000);
} else if (mode === 'stderr') {
  process.stderr.write(control.stderr ?? 'sandbox could not start\n');
  process.exit(1);
} else if (provider === 'claude') {
  out({ type: 'system', subtype: 'init', session_id: conversation, model: 'stand-in-model', tools: ['Read'] });
  out({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hidden thought' }] } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__fai__fai_browser_status', input: {} }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', content: 'tool output' }] } });
  out({ type: 'stand_in_unknown', text: 'never shown' });
  process.stdout.write('not json at all\n');
  if (mode === 'fail') {
    out({ type: 'assistant', error: 'invalid_request', message: { content: [{ type: 'text', text: control.error }] } });
    out({ type: 'result', subtype: 'success', is_error: true, result: control.error, session_id: conversation });
    process.exit(1);
  }
  out({ type: 'assistant', message: { content: [{ type: 'text', text: answer }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: answer, session_id: conversation });
} else if (provider === 'codex') {
  out({ type: 'thread.started', thread_id: conversation });
  out({ type: 'turn.started' });
  out({ type: 'item.completed', item: { type: 'error', message: 'a configuration warning' } });
  if (mode === 'fail') {
    out({ type: 'error', message: control.error });
    out({ type: 'turn.failed', error: { message: control.error } });
    process.exit(1);
  }
  out({ type: 'item.completed', item: { type: 'agent_message', text: answer } });
  out({ type: 'turn.completed', usage: {} });
} else {
  out({ type: 'step_start', sessionID: conversation, part: { type: 'step-start' } });
  if (mode === 'fail') {
    out({ type: 'error', sessionID: conversation, error: { type: 'api', message: control.error } });
    process.exit(1);
  }
  out({ type: 'text', sessionID: conversation, part: { type: 'text', text: answer } });
  out({ type: 'step_finish', sessionID: conversation, part: { type: 'step-finish', reason: 'stop' } });
}
