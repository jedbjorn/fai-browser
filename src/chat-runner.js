// FAI chats (spec #84, "A turn"): the daemon's chat runner. One turn is one provider process, started with no shell
// and no window in the chat's own files folder. OpenCode also has a private server owned by the runner. Nothing
// runs between turns. The runner checks the provider is
// available, mints a single-use turn token, reads the program's output into the transcript, and enforces the limits:
// one running turn per chat, three across all chats, Stop, and 30 minutes.
//
// Failures FAI can name are fixed codes with one FAI-written line (CHAT_CODES). A turn the program itself fails is
// chat_turn_failed with the exit status and the program's own error, clipped plain text (decision #28).
import { execFile, spawn as spawnProcess } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { newChatId } from './chat-store.js';
import { PROVIDERS, PROVIDER_NAMES, MIN_VERSIONS, TURN_TOKEN_ENV, argumentSafe, createOutputParser,
  claudeModelsCommand, findProgram, modelsCommand, parseModelCatalogue, parseVersion, signedIn, statusArgs, turnCommand,
  versionSupported } from './chat-providers.js';
import { CARRIED_ENV } from './resume.js';
import { readOpencodeModels } from './chat-opencode.js';
import { checkEffortName } from './chat-settings.js';
// One cleaner and one template for the user's words, in FAI chats and open agents alike (decision #41).
import { MAX_CHAT_TEXT, cleanChatText, wakeText } from './wake.js';

export const MAX_RUNNING = 3;
export const TURN_LIMIT_MS = 30 * 60_000;
export const PROVIDER_ERROR_LIMIT = 1000;
const CHECK_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 5_000;
const CLOSE_WAIT_MS = 5_000;
const STDERR_KEEP = 8192;
// A model catalogue can include metadata for every model of every provider.
const LIST_BUFFER = 8 * 1024 * 1024;

const FIX_INSTALL = {
  claude: 'Install Claude Code (the claude command line), then try again.',
  codex: 'Install the Codex command line (codex), then try again.',
  opencode: 'Install the OpenCode command line (opencode, version 2 or later), then try again.',
};
const FIX_SIGN_IN = {
  claude: 'Sign in to the Claude command line once: run "claude auth login" in a terminal.',
  codex: 'Sign in to the Codex command line once: run "codex login" in a terminal.',
};

/** FAI's own reasons: one fixed line each (spec #84 "Availability"). */
export const CHAT_CODES = Object.freeze({
  chat_not_installed: provider => `${PROVIDER_NAMES[provider]} is not installed. ${FIX_INSTALL[provider]}`,
  chat_signed_out: provider => `${PROVIDER_NAMES[provider]} is not signed in. ${FIX_SIGN_IN[provider] ?? ''}`.trim(),
  chat_unsupported_version: provider => provider === 'opencode' ? 'OpenCode 2 or later is needed for FAI chats.'
    : `This version of ${PROVIDER_NAMES[provider]} is not supported. Update it to ${MIN_VERSIONS[provider]} or newer.`,
  chat_no_model: () => 'Choose an OpenCode model in Browser Chat settings first.',
  chat_start_failed: provider => `${PROVIDER_NAMES[provider]} could not be started.`,
  chat_stopped: () => 'Stopped.',
  chat_timed_out: () => 'The turn ran for 30 minutes and was stopped.',
  // One running turn per chat, MAX_RUNNING across all chats.
  chat_too_many: (provider, inThisChat) => (inThisChat ? 'This chat is already running a turn. Wait for it, or stop it.'
    : `${MAX_RUNNING} chats are already running. Wait for one to finish, or stop one.`),
  chat_turn_failed: (provider, status) => `${PROVIDER_NAMES[provider]} ended the turn with exit status ${status}.`,
});

/**
 * Setup's closing summary (spec #84 "Setup"): which providers can start a FAI chat now, and the fixed fix line of each
 * that cannot, from the runner's own availability check (`providers`: runner.providers()).
 */
export function chatSummary(providers) {
  const ready = providers.filter(item => item.available).map(item => item.name);
  const head = ready.length
    ? `FAI chats: ${ready.length > 1 ? `${ready.slice(0, -1).join(', ')} and ${ready.at(-1)}` : ready[0]} can start a chat now (the Chat button in the browser).`
    : 'FAI chats: no provider can start a chat yet.';
  return [head, ...providers.filter(item => !item.available).map(item => `  ${item.line}`)].join('\n');
}

export class ChatError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const fail = (code, provider, detail) => new ChatError(code, CHAT_CODES[code](provider, detail));

/**
/**
 * Spec #80's chat template (src/wake.js wakeText, one template for FAI chats and open agents, decision #41): the text a
 * provider gets for the user's message. `paths`: the absolute paths of the files attached to it, in the chat's files
 * folder (spec #84 "Attachments"), named after the user's words.
 */
export function chatTurnText(words, paths = []) {
  const text = wakeText({ kind: 'chat', userText: words });
  if (!paths.length) return text;
  return `${text}\n[FAI Browser] The user attached ${paths.length === 1 ? 'this file' : 'these files'}, saved in this chat's `
    + `folder: ${paths.map(path => JSON.stringify(path)).join(', ')}`;
}

/**
 * The program's own error as shown to the user: plain text (no colour sequences, zero-width or bidi characters), one
 * block, clipped to 1,000 characters.
 */
export function clipProviderError(text) {
  return String(text ?? '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim().slice(0, PROVIDER_ERROR_LIMIT);
}

// The child's environment: the daemon's, without FAI's own variables (the daemon location ones stay: the MCP server
// needs them to reach this daemon) and without the markers of a host session that may have started this daemon (its
// MCP server auto-starts it).
export function childEnv(env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (/^FAI_/.test(name) && !CARRIED_ENV.includes(name)) continue;
    if (name === 'CLAUDECODE' || /^CLAUDE_CODE_MESSAGING_/.test(name)) continue;
    out[name] = value;
  }
  return out;
}

const digest = value => createHash('sha256').update(String(value)).digest();

/**
 * `store`: src/chat-store.js. `root`: FAI-Local-Chats. `prepare()`: run before every turn (recreates the folder and
 * restores FAI's guidance files). `server`: FAI's MCP server {command, args}. `tools`: FAI's tool names. `uploads`:
 * src/chat-files.js, for a message's attached files. `programs`: tests' stand-ins, {provider: {file, prefix}}, used
 * instead of finding the program. `turnLimitMs`, `maxRunning`: test overrides.
 */
export function createChatRunner({ store, root, prepare = async () => {}, server, tools, uploads = null,
  env = process.env, platform = process.platform, arch = process.arch, programs = {}, log = () => {},
  turnLimitMs = TURN_LIMIT_MS, discoveryTimeoutMs = CHECK_TIMEOUT_MS, maxRunning = MAX_RUNNING, spawn = spawnProcess, discoverySpawn = spawnProcess }) {
  const baseEnv = childEnv(env);
  const turns = new Map();
  const catalogues = new Map();
  const discoveries = new Set();
  let closing = false;

  function programFor(provider) {
    if (programs[provider]) return { file: programs[provider].file, prefix: programs[provider].prefix ?? [] };
    const file = findProgram(provider, { env, platform, arch });
    return file ? { file, prefix: [] } : null;
  }

  function run(program, args, { extraEnv = {}, cwd, maxBuffer = 256 * 1024, input = '', discovery = false, opencode = false } = {}) {
    return new Promise(resolveRun => {
      if (closing) { resolveRun({ code: null, stdout: '', stderr: '' }); return; }
      let stdout = '', stderr = '', failed = false, missing = false, response = false, cleanup;
      const controller = new AbortController();
      const password = opencode ? randomBytes(32).toString('base64url') : null;
      let stopped;
      const done = new Promise(resolve => { stopped = resolve; });
      const child = discoverySpawn(program.file, [...program.prefix, ...args], {
        env: { ...baseEnv, ...extraEnv, ...(opencode ? { OPENCODE_PASSWORD: password } : {}) }, cwd,
        detached: platform !== 'win32', windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
      const kill = () => cleanup ??= new Promise(resolve => {
        controller.abort();
        if (platform === 'win32' && child.pid) {
          const taskkill = join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'taskkill.exe');
          execFile(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => {
            child.kill('SIGKILL'); resolve();
          });
        } else {
          if (child.pid) signalGroup(child.pid, 'SIGKILL');
          child.kill('SIGKILL'); resolve();
        }
      });
      const record = { stop: () => { failed = true; return kill(); }, done };
      discoveries.add(record);
      const timer = setTimeout(record.stop, discovery ? discoveryTimeoutMs : CHECK_TIMEOUT_MS);
      // Decode incrementally: a buffer boundary is not a character boundary.
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      let pending = '';
      child.stdout.on('data', chunk => {
        stdout += chunk;
        if (Buffer.byteLength(stdout) > maxBuffer) { failed = true; kill(); return; }
        if (opencode) {
          if (response || pending.includes('\n')) return;
          pending += chunk;
          const end = pending.indexOf('\n');
          if (end < 0) return;
          Promise.resolve().then(() => readOpencodeModels(JSON.parse(pending.slice(0, end)).url, password,
            { signal: controller.signal, maxBuffer, directory: cwd ?? process.cwd() })).then(output => {
            stdout = output; response = true; kill();
          }, () => { failed = true; kill(); });
          return;
        }
        if (!input || response) return;
        pending += chunk;
        let end;
        while ((end = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, end); pending = pending.slice(end + 1);
          try {
            if (JSON.parse(line)?.type === 'control_response') {
              response = true;
              // Keep stdin open until the reply, so Windows can kill the tree while its parent still exists.
              kill();
            }
          } catch { /* Another event or malformed output is not initialization. */ }
        }
      });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
      child.on('exit', () => { kill(); });
      child.on('error', error => { failed = true; missing = ['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code); });
      child.on('close', async code => {
        clearTimeout(timer);
        await kill();
        discoveries.delete(record);
        resolveRun({ code: failed ? null : response ? 0 : code, missing, stdout, stderr });
        stopped();
      });
      child.stdin.on('error', () => {});
      if (input) child.stdin.write(input);
      else if (!opencode) child.stdin.end();
    });
  }

  /**
   * Whether `provider` can run a turn now: found, a supported version, and (Claude, Codex) signed in by its own
   * status command. Resolves {provider, name, available: true, code: null, version} or, when not, {..., code, line}.
   */
  async function availability(provider) {
    const answer = { provider, name: PROVIDER_NAMES[provider], available: false, code: null, version: null };
    const refused = code => ({ ...answer, code, line: CHAT_CODES[code](provider) });
    const program = programFor(provider);
    if (!program) return refused('chat_not_installed');
    const versionRun = await run(program, ['--version']);
    if (versionRun.missing) return refused('chat_not_installed');
    const version = versionRun.code === 0 ? parseVersion(versionRun.stdout) : null;
    if (version) answer.version = version.join('.');
    if (!versionSupported(provider, version)) return refused('chat_unsupported_version');
    const args = statusArgs(provider);
    if (args && !signedIn(provider, await run(program, args))) return refused('chat_signed_out');
    return { ...answer, available: true };
  }

  const runningCount = () => turns.size;

  function checkLimits(chatId) {
    if (closing) throw new ChatError('chat_start_failed', 'FAI Browser is shutting down.');
    if (chatId && turns.has(chatId)) throw fail('chat_too_many', null, true);
    if (runningCount() >= maxRunning) throw fail('chat_too_many');
  }

  function signalGroup(pid, signal) {
    try {
      process.kill(-pid, signal);
    } catch {
      // The group is gone.
    }
  }

  // Ends the turn's whole process tree (D8): the process group on macOS and Linux, taskkill /T on Windows.
  function killTree(turn, reason) {
    if (turn.stopReason) return;
    turn.stopReason = reason;
    if (turn.server) killTree(turn.server, reason);
    // Not started yet: launch() sees the reason and starts nothing.
    const pid = turn.child?.pid;
    if (!pid || turn.child.exitCode != null || turn.child.signalCode != null) return;
    if (platform === 'win32') {
      const taskkill = join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'taskkill.exe');
      turn.killDone = new Promise(resolve => {
        execFile(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, resolve);
      });
      return;
    }
    signalGroup(pid, 'SIGTERM');
    turn.killTimer = setTimeout(() => signalGroup(pid, 'SIGKILL'), KILL_GRACE_MS);
    turn.killTimer.unref?.();
  }

  async function finish(turn, { code, startError }) {
    clearTimeout(turn.limitTimer);
    clearTimeout(turn.killTimer);
    if (turn.server) {
      killTree(turn.server, 'stopped');
      await turn.server.closed;
      await turn.server.killDone;
      clearTimeout(turn.server.killTimer);
    }
    await turn.killDone;
    const { chatId, provider } = turn;
    let line = null;
    if (turn.stopReason === 'timed_out') line = { code: 'chat_timed_out' };
    else if (turn.stopReason) line = { code: 'chat_stopped' };
    else if (startError) line = { code: 'chat_start_failed' };
    else if (code !== 0 || turn.ended === false) {
      const status = code ?? 'unknown';
      line = { code: 'chat_turn_failed', status,
        providerText: clipProviderError(turn.providerText || turn.stderr) || null };
    }
    try {
      await turn.writes;
      if (line) {
        await store.append(chatId, { role: 'fai', text: CHAT_CODES[line.code](provider, line.status), code: line.code,
          ...(line.providerText ? { providerText: line.providerText } : {}) });
      }
    } catch (error) {
      log('chat_transcript_error', { chatId, message: String(error?.message ?? error).slice(0, 200) });
    }
    turns.delete(chatId);
    log('chat_turn_end', { chatId, turnId: turn.turnId, provider, code: line?.code ?? 'ok' });
    turn.resolveDone({ chatId, turnId: turn.turnId, code: line?.code ?? null });
  }

  function onEvents(turn, events) {
    for (const event of events) {
      if (event.type === 'message') {
        turn.writes = turn.writes.then(() => store.append(turn.chatId, { role: 'agent', text: event.text }));
      } else if (event.type === 'conversation') {
        turn.writes = turn.writes.then(() => store.updateHeader(turn.chatId, { conversationId: event.id }));
      } else if (event.type === 'model') {
        turn.writes = turn.writes.then(() => store.updateHeader(turn.chatId, { reportedModel: event.name }));
      } else if (event.type === 'error') {
        turn.providerText = event.message;
      } else if (event.type === 'end') {
        turn.ended = event.ok;
      }
    }
    turn.writes = turn.writes.catch(error => log('chat_transcript_error', { chatId: turn.chatId,
      message: String(error?.message ?? error).slice(0, 200) }));
  }

  // Own the private server directly: OpenCode's --standalone child detaches from the CLI's process group.
  // Its PID is the spawn result, never a server found by name or by a scan of the user's running programs.
  function startOpencodeServer(turn, program, cwd, serverEnv) {
    const child = spawn(program.file, [...program.prefix, 'serve', '--stdio', '--port', '0'], {
      cwd, env: serverEnv, shell: false, windowsHide: true, detached: platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'] });
    const record = { child, stopReason: null };
    turn.server = record;
    record.closed = new Promise(resolve => child.once('close', resolve));
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { turn.stderr = (turn.stderr + chunk).slice(-STDERR_KEEP); });
    child.on('exit', () => { if (platform !== 'win32' && child.pid) signalGroup(child.pid, 'SIGKILL'); });
    return new Promise((resolve, reject) => {
      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const timer = setTimeout(() => { killTree(record, 'timed_out'); reject(new Error('OpenCode server startup timed out')); }, CHECK_TIMEOUT_MS);
      const clear = () => { clearTimeout(timer); reader.close(); };
      child.once('error', error => { clear(); reject(error); });
      child.once('close', () => { clear(); reject(new Error('OpenCode server exited')); });
      reader.once('line', raw => {
        try {
          const endpoint = JSON.parse(raw).url;
          if (typeof endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(endpoint)) throw new Error('Invalid private server endpoint');
          clear(); resolve(endpoint);
        } catch (error) { clear(); killTree(record, 'stopped'); reject(error); }
      });
    });
  }

  // Starts the provider's process for a turn already reserved in `turns`. `files`: this message's attached paths.
  async function launch(turn, header, text, files = []) {
    const { chatId, provider } = turn;
    const program = programFor(provider);
    const filesDir = store.filesDir(chatId);
    let child;
    try {
      if (!program) throw new Error('not found');
      await prepare();
      await mkdir(filesDir, { recursive: true });
      if (turn.stopReason) return finish(turn, {});
      // Only a list explicitly fetched by the panel can authorize an effort. Sending never fetches a catalogue.
      const catalogue = catalogues.get(provider);
      const levels = header.model && catalogue && Object.hasOwn(catalogue.efforts, header.model)
        ? catalogue.efforts[header.model].levels : [];
      const effort = levels.some(level => level.value === header.effort) ? header.effort : null;
      if (header.effort && !effort) {
        await store.append(chatId, { role: 'fai', code: 'effort_unavailable',
          text: "This program no longer lists the saved effort for this model. Using the program's default." });
      }
      if (turn.stopReason) return finish(turn, {});
      const options = { text, model: header.model, effort, conversationId: header.conversationId,
        files, filesDir, root, server, tools, env: baseEnv, platform };
      const command = turnCommand(provider, options);
      let extraEnv = command.env;
      if (provider === 'opencode') {
        const password = randomBytes(32).toString('base64url');
        extraEnv = { ...extraEnv, OPENCODE_PASSWORD: password };
        turn.limitTimer ??= setTimeout(() => killTree(turn, 'timed_out'), turnLimitMs);
        const endpoint = await startOpencodeServer(turn, program, filesDir,
          { ...baseEnv, ...extraEnv, [TURN_TOKEN_ENV]: turn.token });
        if (turn.stopReason) return finish(turn, {});
        command.args = turnCommand(provider, { ...options, opencodeEndpoint: endpoint }).args;
      }
      child = spawn(program.file, [...program.prefix, ...command.args], {
        cwd: filesDir, env: { ...baseEnv, ...extraEnv, [TURN_TOKEN_ENV]: turn.token }, shell: false,
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: platform !== 'win32' });
    } catch (error) {
      log('chat_start_error', { chatId, provider, message: String(error?.message ?? error).slice(0, 200) });
      return finish(turn, { startError: true });
    }
    turn.child = child;
    let startError = false;
    child.on('error', error => {
      startError = true;
      log('chat_start_error', { chatId, provider, message: String(error?.code ?? error?.message ?? error).slice(0, 200) });
    });
    const parser = createOutputParser(provider);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', raw => onEvents(turn, parser.line(raw)));
    // The turn ends only once every output line has been read: the process's 'close' can come before the reader's
    // last lines (seen on Node 22 in CI), and the turn would then end without the answer it printed.
    // Also once stdout itself has closed (a turn never waits on a reader that did not close).
    const linesRead = new Promise(resolve => {
      lines.once('close', resolve);
      child.stdout.once('close', () => setImmediate(resolve));
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      turn.stderr = (turn.stderr + chunk).slice(-STDERR_KEEP);
    });
    child.on('exit', () => {
      // A provider can exit before an MCP child. Nothing from this turn may outlive its process.
      if (platform !== 'win32' && child.pid) signalGroup(child.pid, 'SIGKILL');
    });
    child.on('close', code => linesRead.then(() => finish(turn, { code, startError: startError && !turn.stopReason })));
    turn.limitTimer ??= setTimeout(() => killTree(turn, 'timed_out'), turnLimitMs);
    turn.limitTimer.unref?.();
    log('chat_turn_start', { chatId, turnId: turn.turnId, provider, resumed: Boolean(header.conversationId) });
    return undefined;
  }

  function reserve(chatId, provider) {
    const token = randomBytes(32).toString('base64url');
    let resolveDone;
    const done = new Promise(resolve => {
      resolveDone = resolve;
    });
    const turn = { chatId, provider, turnId: randomBytes(8).toString('hex'), token, tokenDigest: digest(token),
      claimed: false, child: null, stopReason: null, ended: null, providerText: '', stderr: '',
      writes: Promise.resolve(), done, resolveDone };
    turns.set(chatId, turn);
    return turn;
  }

  // Checks and reserves the chat's slot (unless `turn` is already reserved), moves the message's waiting files into
  // the chat's folder, writes the record, starts the process. `compose(paths)` gives {text, record} once the files'
  // paths are known; `files`: waiting files checked by uploads.check. `addendum(chatId)`: more text for this turn (the
  // page beside the chat, spec #84), asked once the turn may start.
  async function begin(header, compose, files = [], turn = null, addendum = null, fresh = false, saveEffort = false) {
    const { chatId, provider } = header;
    if (!turn) {
      checkLimits(chatId);
      if (provider === 'opencode' && !header.model) throw fail('chat_no_model', provider);
      const available = await availability(provider);
      if (!available.available) throw new ChatError(available.code, available.line);
      checkLimits(chatId);
      turn = reserve(chatId, provider);
    }
    let attached = [];
    let composed;
    try {
      if (saveEffort) await store.updateHeader(chatId, { effort: header.effort });
      if (files.length) attached = await uploads.commit(files, store.filesDir(chatId));
      composed = compose(attached.map(file => file.path));
      const extra = addendum ? await addendum(chatId) : null;
      if (extra) composed = { ...composed, text: `${composed.text}\n${extra}` };
      await store.append(chatId, { ...composed.record,
        ...(attached.length ? { files: attached.map(({ name, size, type }) => ({ name, size, type })) } : {}) });
    } catch (error) {
      turns.delete(chatId);
      // A chat this send created holds nothing yet (no message, perhaps some of the files): it goes, rather than
      // stay in the list as an empty chat.
      if (fresh) await store.remove(chatId).catch(() => {});
      throw error;
    }
    await launch(turn, header, composed.text, attached.map(file => file.path));
    return { chatId, turnId: turn.turnId, done: turn.done };
  }

  /**
   * Start a turn in an existing chat with `text` as the provider's text (a FAI template), after appending `record`
   * ({role, text, ...}) to the transcript. Resolves {chatId, turnId, done}; `done` resolves when the turn has ended
   * and its last line is written ({chatId, turnId, code}: a CHAT_CODES code, or null when it succeeded).
   * Rejects with a ChatError: unknown_chat, chat_too_many, chat_no_model, or an availability code.
   */
  async function startTurn({ chatId, text, record, addendum = null }) {
    const header = await store.header(chatId);
    if (!header) throw new ChatError('unknown_chat', 'No such chat.');
    return begin(header, () => ({ text, record }), [], null, addendum);
  }

  /**
   * The panel's message: `{provider, model, text, files}` starts a new chat, `{chatId, text, files}` continues one.
   * `files`: waiting files from uploads.check, moved into the chat's folder once the turn has its slot. The user's
   * words travel inside the chat template, followed by the files' paths; `addendum(chatId)` may add a line after them
   * once the turn may start. Resolves {chatId, turnId, done}; rejects with a ChatError (bad_request, too_long: a
   * message is never cut silently).
   */
  async function send({ chatId: existing = null, provider = null, model = null, effort = undefined, text, files = [], addendum = null }) {
    const words = cleanChatText(text);
    if (!words) throw new ChatError('bad_request', 'Type a message first.');
    if (words.length > MAX_CHAT_TEXT) throw new ChatError('too_long', `A message can be at most ${MAX_CHAT_TEXT} characters.`);
    if (files.length && !uploads) throw new ChatError('bad_request', 'Attachments are not available.');
    const compose = paths => ({ text: chatTurnText(words, paths), record: { role: 'user', text: words, files: [] } });
    if (existing) {
      const header = await store.header(existing);
      if (!header) throw new ChatError('unknown_chat', 'No such chat.');
      if (effort !== undefined) header.effort = checkEffortName(effort);
      return begin(header, compose, files, null, addendum, false, effort !== undefined);

    }
    if (!PROVIDERS.includes(provider)) throw new ChatError('bad_request', 'Choose a provider.');
    if (model !== null && (typeof model !== 'string' || !argumentSafe(model.trim()) || model.length > 200)) {
      throw new ChatError('bad_request', 'The model must be a name.');
    }
    effort = checkEffortName(effort ?? null);
    checkLimits(null);
    if (provider === 'opencode' && !model) throw fail('chat_no_model', provider);
    const available = await availability(provider);
    if (!available.available) throw new ChatError(available.code, available.line);
    checkLimits(null);
    const chatId = newChatId();
    const turn = reserve(chatId, provider);
    let header;
    try {
      header = await store.create({ chatId, provider, model: model?.trim() ?? null, effort, title: words });
    } catch (error) {
      turns.delete(chatId);
      throw error;
    }
    return begin(header, compose, files, turn, addendum, true);
  }

  /**
   * The models `provider`'s program lists, read live (decision #30): Codex's catalogue, the aliases Claude's help
   * names, OpenCode's list under a turn's own settings. Resolves {models: [name]}. Rejects with a ChatError:
   * chat_not_installed, or models_unavailable when the list cannot be read (the panel then takes a typed name).
   */
  async function models(provider) {
    if (!PROVIDERS.includes(provider)) throw new ChatError('bad_request', 'Choose a provider.');
    if (closing) throw new ChatError('chat_start_failed', 'FAI Browser is shutting down.');
    const program = programFor(provider);
    if (!program) { catalogues.delete(provider); throw fail('chat_not_installed', provider); }
    if (provider === 'opencode') {
      const available = await availability(provider);
      if (!available.available) {
        catalogues.delete(provider);
        throw new ChatError(available.code, available.line);
      }
    }
    if (provider === 'claude') {
      const command = claudeModelsCommand();
      const answer = await run(program, command.args, { input: command.input, maxBuffer: LIST_BUFFER, discovery: true });
      try {
        if (answer.code !== 0) throw new Error(`exit ${answer.code}`);
        const catalogue = parseModelCatalogue(provider, answer.stdout);
        catalogues.set(provider, catalogue);
        return catalogue;
      } catch {
        // Older versions may list aliases only in help. That fallback never supplies effort choices.
      }
    }
    if (closing) throw new ChatError('chat_start_failed', 'FAI Browser is shutting down.');
    const command = modelsCommand(provider, { server });
    const answer = await run(program, command.args, { extraEnv: command.env, maxBuffer: LIST_BUFFER, discovery: true, opencode: command.opencode });
    if (answer.missing) { catalogues.delete(provider); throw fail('chat_not_installed', provider); }
    try {
      if (answer.code !== 0) throw new Error(`exit ${answer.code}`);
      const catalogue = parseModelCatalogue(provider, answer.stdout);
      catalogues.set(provider, catalogue);
      return catalogue;
    } catch (error) {
      catalogues.delete(provider);
      log('chat_models_error', { provider, message: String(error?.message ?? error).slice(0, 200) });
      throw new ChatError('models_unavailable', `${PROVIDER_NAMES[provider]} did not list its models. Type a model name.`);
    }
  }

  /** Change a chat's model (null: the program's own default) from its next turn. Resolves the chat's header view. */
  async function setModel(chatId, model, effort = undefined) {
    if (model !== null && (!argumentSafe(model) || model.length > 200)) throw new ChatError('bad_request', 'The model must be a name.');
    const choice = effort === undefined ? {} : { effort: checkEffortName(effort) };
    if (!await store.header(chatId)) throw new ChatError('unknown_chat', 'No such chat.');
    return store.updateHeader(chatId, { model, ...choice });
  }

  /** Stop the chat's running turn and wait for it to end. Resolves true when one was running. */
  async function stop(chatId) {
    const turn = turns.get(chatId);
    if (!turn) return false;
    killTree(turn, 'stopped');
    await turn.done;
    return true;
  }

  /**
   * A turn token presented by an MCP server started inside a turn: accepted once, only while that turn's process
   * runs. Resolves {chatId, turnId}, or null for a token that is unknown, used, or whose turn has ended.
   */
  function claimToken(token) {
    if (typeof token !== 'string' || !token) return null;
    const presented = digest(token);
    for (const turn of turns.values()) {
      if (!turn.child || turn.child.exitCode !== null || turn.child.signalCode !== null || turn.stopReason) continue;
      if (!timingSafeEqual(presented, turn.tokenDigest)) continue;
      if (turn.claimed) return null;
      turn.claimed = true;
      return { chatId: turn.chatId, turnId: turn.turnId };
    }
    return null;
  }

  /** Stop every running turn (daemon shutdown); waits up to a few seconds for them to end. */
  async function close() {
    closing = true;
    const listing = [...discoveries];
    for (const discovery of listing) discovery.stop();
    await Promise.all(listing.map(discovery => discovery.done));
    const running = [...turns.values()];
    for (const turn of running) killTree(turn, 'stopped');
    await Promise.allSettled(running.filter(turn => turn.provider === 'opencode').map(turn => turn.done));
    let timer;
    await Promise.race([Promise.allSettled(running.map(turn => turn.done)),
      new Promise(resolveWait => {
        timer = setTimeout(resolveWait, CLOSE_WAIT_MS);
      })]);
    clearTimeout(timer);
  }

  return {
    availability,
    /** Every provider's availability, in the default order (Codex, Claude, OpenCode). */
    providers: () => Promise.all(PROVIDERS.map(availability)),
    send,
    startTurn,
    models,
    setModel,
    stop,
    claimToken,
    running: chatId => turns.has(chatId),
    /** Resolves when the chat's running turn has ended (at once when none runs). */
    whenDone: chatId => turns.get(chatId)?.done ?? Promise.resolve(null),
    busy: () => turns.size > 0,
    close,
  };
}
