// Waking an idle coding agent: who the MCP server's host is, how that host can be woken, the FAI-authored wake texts,
// and their delivery channels. Everything here runs inside the MCP server process, the host's own
// child, and only ever writes to that host's own channel (docs/guide/safety-model.md "Invites and wakes").
//
// - Claude Code (2.1.224+, the token since 2.1.228) gives every stdio MCP child CLAUDE_CODE_MESSAGING_SOCKET (a unix
//   socket, or a named pipe on Windows) and CLAUDE_CODE_MESSAGING_TOKEN. One auth line and one user line wake a session.
//   The format is the one the binary's own debug hint prints; it is undocumented and may change. The user setting
//   crossSessionInbound (accept, hold, refuse) can hold or drop the message on the host's side.
// - Codex (0.149+) queues a message for a thread: `codex queue --thread <id> --message <text>`. The thread id arrives on
//   every tools/call as _meta["x-codex-turn-metadata"].thread_id (also _meta.threadId).
// - OpenCode (1.19+ and 2.x) runs FAI's own plugin (src/opencode-plugin.js, installed by `install --host opencode`).
//   It listens on a private unix socket or Windows pipe named after OpenCode's pid and tags each FAI tool call with the calling session
//   (`_faiHostSession`); the MCP server asks it, with the token it minted, to prompt that session
//   (client.session.promptAsync, with the session's own agent and model). The plugin answers once OpenCode accepted the
//   prompt and reported no error for 2 s: accepted, not yet answered.
// - pi (1.2.0+, Linux/macOS) runs FAI's extension (integrations/pi/fai-browser.js). Only its MCP child's env gets the
//   session's socket, token and id. pi acknowledges a starting turn or a queued follow-up before FAI reports delivery.
// - Anything else (an unknown host, a session without the env) cannot be woken: the popup shows the copy-text fallback
//   ("Tell your agent: join FAI invite <id>").
import { execFile, execFileSync } from 'node:child_process';
import { connect } from 'node:net';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { ENV as PI_ENV, checkWakeText, encodeWake, piToolName, socketPathOk } from './pi-wake.js';
import { findOnPath } from './install.js';

// fai-chat: this server runs inside a FAI chat turn the daemon started and bound to its chat (spec #84): the daemon
// wakes the chat with a new turn, so the agent may end its turn as with any other wake.
export const WAKE_CAPABILITIES = Object.freeze(['claude-socket', 'codex-queue', 'opencode-plugin', 'pi-socket', 'fai-chat', 'none']);
export const WAKE_REASONS = Object.freeze(['ok', 'wakes_off', 'claude_no_messaging', 'claude_channel_unbound',
  'codex_not_found', 'codex_no_thread', 'codex_no_queue', 'opencode_no_plugin', 'opencode_version',
  'opencode_channel_unbound', 'pi_no_extension', 'pi_channel_unbound', 'pi_windows', 'unknown_host']);
export const HOSTS = Object.freeze(['claude', 'codex', 'opencode', 'pi', 'unknown']);
export const SOCKET_TIMEOUT_MS = 3_000;
export const CODEX_TIMEOUT_MS = 15_000;
// The plugin reads the session's last turn, prompts, then watches OpenCode's events for 2 s before it answers.
export const OPENCODE_TIMEOUT_MS = 8_000;
// The longest user text an invite carries (the popup's "What should it do?").
export const MAX_INVITE_TEXT = 500;
// The longest message the user can send from the FAI chat panel.
export const MAX_CHAT_TEXT = 4_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// Codex thread ids are UUIDs (v7 today: 01a1c03e-9e28-72a2-8cdb-bb6ca9545521).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// OpenCode session ids (ses_ plus base62).
export const OPENCODE_SESSION = /^ses_[A-Za-z0-9]{10,60}$/;
const LEVEL_NAMES = { 'read-only': 'Use', reversible: 'Act (limited)', interactive: 'Act (limited)', full: 'Act', testing: 'Act (test site)' };

/**
 * The host this MCP server runs under: the MCP client's own name from initialize first (an OpenCode started from a
 * Claude Code shell inherits CLAUDE_* variables, so the environment alone would misname it), then the environment.
 */
export function detectHost(clientInfo, env = process.env) {
  const name = String(clientInfo?.name ?? '').toLowerCase();
  if (name === 'claude-code' || name.startsWith('claude-code')) return 'claude';
  if (name === 'codex-mcp-client' || name.startsWith('codex')) return 'codex';
  if (name === 'opencode' || name.startsWith('opencode')) return 'opencode';
  // pi's MCP client says `pi`; the package name too, never any other pi-* name.
  if (name === 'pi' || name === 'pi-coding-agent') return 'pi';
  if (name) return 'unknown';
  if (env.OPENCODE || env.FAI_OPENCODE_PID) return 'opencode';
  // Only the extension's MCP child receives this socket, never pi's bash-tool children.
  if (env.PI_CODING_AGENT === 'true' && env[PI_ENV.socket]) return 'pi';
  if (env.CLAUDECODE === '1' && env.CLAUDE_CODE_SESSION_ID) return 'claude';
  return 'unknown';
}

/** The repository's folder name only (never the path): CLAUDE_PROJECT_DIR, else the working directory. */
export function repoName(env = process.env, cwd = process.cwd()) {
  const dir = typeof env.CLAUDE_PROJECT_DIR === 'string' && env.CLAUDE_PROJECT_DIR ? env.CLAUDE_PROJECT_DIR : cwd;
  const name = basename(String(dir ?? '').replace(/[\\/]+$/, '')) || 'unknown';
  return name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 60) || 'unknown';
}

/**
 * Claude Code's messaging socket for this session, or null (a --bare session, an older Claude Code, another host).
 * The variables are inherited by everything Claude Code starts, a Bash command's children included, so they prove
 * nothing on their own. On POSIX the socket must be `<dir>/<ppid>.sock`. Windows pipe names carry no pid, so require
 * Claude Code's own MCP client name, a session id, and a live parent image of claude.exe (CLI and desktop discovery).
 * A wrapper in between fails closed. `install --host claude` writes the node command directly.
 */
export function claudeSocket(env = process.env, { ppid = process.ppid, clientInfo = null,
  platform = process.platform, exec = execFileSync } = {}) {
  const path = env.CLAUDE_CODE_MESSAGING_SOCKET;
  const token = env.CLAUDE_CODE_MESSAGING_TOKEN ?? env.CLAUDE_CODE_MESSAGING_SOCKET_TOKEN;
  if (typeof path !== 'string' || !path || typeof token !== 'string' || !token) return null;
  if (!Number.isSafeInteger(ppid) || ppid <= 1) return null;
  if (platform !== 'win32') return basename(path) === `${ppid}.sock` ? { path, token } : null;
  if (!/^\\\\[.?]\\pipe\\/i.test(path) || detectHost(clientInfo, {}) !== 'claude'
    || !hostSessionId('claude', env)) return null;
  try {
    // No shell, no localized column headers. Match both the exact image and the requested pid; missing, malformed,
    // duplicate or failed tasklist output is unbound. Do not cache: a stale parent must never authorize delivery.
    const output = String(exec('tasklist.exe', ['/FI', `PID eq ${ppid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', timeout: 3_000, maxBuffer: 64 * 1024, windowsHide: true, shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })).trim();
    if (!new RegExp(`^"claude\\.exe","${ppid}","[^"\\r\\n]*","[0-9]+","[^"\\r\\n]*"$`, 'i').test(output)) return null;
  } catch {
    return null;
  }
  return { path, token };
}

/**
 * FAI's OpenCode plugin channel for this process, or null. The plugin puts FAI_OPENCODE_WAKE_SOCKET and
 * FAI_OPENCODE_WAKE_TOKEN in OpenCode's environment, so everything OpenCode starts inherits them (a bash tool's children
 * too): they count only when OpenCode itself is this process's parent. FAI_OPENCODE_PID (exported by the plugin,
 * including in Desktop's sidecar) must name that parent, as must the Unix socket or Windows pipe. A wrapper in
 * between fails closed. OPENCODE_PID is deliberately not a fallback: an old plugin is unbound.
 */
export function opencodeChannel(env = process.env, { ppid = process.ppid, platform = process.platform } = {}) {
  const path = env.FAI_OPENCODE_WAKE_SOCKET;
  const token = env.FAI_OPENCODE_WAKE_TOKEN;
  if (typeof path !== 'string' || !path || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
  if (!Number.isInteger(ppid) || ppid <= 1 || String(env.FAI_OPENCODE_PID ?? '') !== String(ppid)) return null;
  const bound = platform === 'win32'
    ? /^\\\\\.\\pipe\\fai-browser-oc-(\d+)-[0-9a-f]{16}$/.exec(path)?.[1] === String(ppid)
    : basename(path) === `oc-${ppid}.sock`;
  if (!bound) return null;
  return { path, token };
}

/** Whether the OpenCode that named itself in initialize is one the plugin supports: 1.19 or later, including 2.x. */
export function opencodeVersionOk(clientInfo) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(clientInfo?.version ?? ''));
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 1 || (major === 1 && minor >= 19);
}

/** The OpenCode session id FAI's plugin added to a call's arguments, or null. */
export function opencodeSessionId(value) {
  return typeof value === 'string' && OPENCODE_SESSION.test(value) ? value : null;
}

/**
 * The FAI pi extension's wake socket for this session, or null. Same rule as claudeSocket: the socket is
 * `<dir>/<pi pid>.sock` and counts only when that pid is this process's parent (pi started this server itself), so a
 * wrapper in between or a server reparented after pi died fails closed.
 */
export function piSocket(env = process.env, { ppid = process.ppid, platform = process.platform } = {}) {
  if (platform === 'win32') return null;
  const path = env[PI_ENV.socket];
  const token = env[PI_ENV.token];
  if (typeof path !== 'string' || !path || typeof token !== 'string' || !token) return null;
  if (!Number.isInteger(ppid) || ppid <= 1 || basename(path) !== `${ppid}.sock` || !socketPathOk(path)) return null;
  return { path, token };
}

/** The host's own session id when it states one (Claude Code's CLAUDE_CODE_SESSION_ID); a Codex thread id comes later. */
export function hostSessionId(host, env = process.env) {
  if (host === 'claude' && ID.test(String(env.CLAUDE_CODE_SESSION_ID ?? ''))) return env.CLAUDE_CODE_SESSION_ID;
  if (host === 'pi' && ID.test(String(env[PI_ENV.session] ?? ''))) return env[PI_ENV.session];
  return null;
}

/** The Codex thread id a tools/call names in its _meta, or null. */
export function codexThreadId(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const turn = meta['x-codex-turn-metadata'];
  const id = (turn && typeof turn === 'object' ? turn.thread_id : null) ?? meta.threadId;
  return typeof id === 'string' && UUID.test(id) ? id : null;
}

/** On Windows only a real .exe is usable: never a command shim or the desktop app's private WindowsApps binary. */
function windowsCodexExe(candidate) {
  if (typeof candidate !== 'string' || !isAbsolute(candidate) || !/\.exe$/i.test(candidate)
      || /(?:^|[\\/])WindowsApps(?:[\\/]|$)/i.test(candidate)) return null;
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

/** The Codex executable: explicit override, PATH, then Windows npm's platform package; null when absent. */
export function codexBinary(env = process.env, { platform = process.platform, arch = process.arch } = {}) {
  if (platform === 'win32') {
    if (env.FAI_CODEX_BIN) return windowsCodexExe(env.FAI_CODEX_BIN);
    const dirs = String(env.PATH ?? env.Path ?? '').split(';').filter(dir => isAbsolute(dir)
      && !/(?:^|[\\/])WindowsApps(?:[\\/]|$)/i.test(dir));
    const exe = findOnPath('codex', { env: { ...env, PATH: dirs.join(';'), PATHEXT: '.EXE' }, platform });
    if (exe) return windowsCodexExe(exe);
    const target = { x64: 'x86_64', arm64: 'aarch64' }[arch];
    if (!target) return null;
    for (const dir of dirs) {
      // Global npm puts shims in its prefix; local npm puts them in node_modules/.bin.
      const modules = basename(dir) === '.bin' ? dirname(dir) : join(dir, 'node_modules');
      for (const root of [modules, join(modules, '@openai', 'codex', 'node_modules')]) {
        const candidate = windowsCodexExe(join(root, '@openai', `codex-win32-${arch}`, 'vendor',
          `${target}-pc-windows-msvc`, 'bin', 'codex.exe'));
        if (candidate) return candidate;
      }
    }
    return null;
  }
  if (typeof env.FAI_CODEX_BIN === 'string' && env.FAI_CODEX_BIN) return env.FAI_CODEX_BIN;
  for (const dir of String(env.PATH ?? '').split(delimiter)) {
    // A relative PATH entry would resolve against whatever directory the MCP server runs in: never.
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, 'codex');
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

// Runs `bin args` (argv, no shell) with a timeout and a scrubbed environment; resolves {code, stdout, stderr, error}.
function run(bin, args, { env, timeoutMs }) {
  return new Promise(resolveRun => {
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolveRun({
        code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        error: error && typeof error.code !== 'number' ? String(error.code ?? error.message ?? error) : null,
        killed: Boolean(error?.killed),
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

// The environment a codex child gets: the MCP server's (Codex's own, so CODEX_HOME and the like hold), without FAI's
// own variables (FAI_CLIENT_TOKEN and friends never reach another program).
function codexEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!/^FAI_/.test(key)) out[key] = value;
  }
  return out;
}

/**
 * Whether this codex binary has `queue` (checked once per binary and cached): resolves true or false, never throws.
 */
const queueSupport = new Map();
export function codexSupportsQueue(env = process.env, { timeoutMs = 5_000 } = {}) {
  const bin = codexBinary(env);
  if (!bin) return Promise.resolve(false);
  if (!queueSupport.has(bin)) {
    queueSupport.set(bin, run(bin, ['queue', '--help'], { env: codexEnv(env), timeoutMs })
      .then(result => result.code === 0 && /--thread/.test(result.stdout + result.stderr))
      .catch(() => false));
  }
  return queueSupport.get(bin);
}

/** For tests: forget the cached `codex queue --help` answers. */
export function resetCodexSupport() {
  queueSupport.clear();
}

/**
 * Queue `text` as the next user turn of Codex thread `threadId` (`codex queue --thread <id> --message <text>`).
 * Resolves {ok: true} or {ok: false, code, message}: `no_codex`, `unknown_thread` (codex says "no rollout found"),
 * `timeout`, `codex_failed`.
 */
export async function deliverCodexQueue({ threadId, text, env = process.env, timeoutMs = CODEX_TIMEOUT_MS }) {
  if (!UUID.test(String(threadId ?? ''))) return { ok: false, code: 'unknown_thread', message: 'No Codex thread id yet.' };
  const bin = codexBinary(env);
  if (!bin) return { ok: false, code: 'no_codex', message: 'The codex command was not found (set FAI_CODEX_BIN).' };
  const result = await run(bin, ['queue', '--thread', threadId, '--message', String(text)], { env: codexEnv(env), timeoutMs });
  if (result.code === 0) return { ok: true };
  const said = `${result.stderr}\n${result.stdout}`.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (result.killed) return { ok: false, code: 'timeout', message: `codex queue did not finish within ${timeoutMs} ms.` };
  if (result.error === 'ENOENT') return { ok: false, code: 'no_codex', message: 'The codex command was not found.' };
  if (/no rollout found|unknown (thread|session)|not found/i.test(said)) {
    return { ok: false, code: 'unknown_thread', message: 'Codex does not know this thread.' };
  }
  return { ok: false, code: 'codex_failed', message: said || `codex queue exited ${result.code ?? result.error}.` };
}

/**
 * Write one user turn to Claude Code's messaging socket: `{"type":"auth","token":…}` then
 * `{"type":"user","message":{"role":"user","content":text}}`, one JSON object per line. Resolves {ok: true} once both
 * lines are written and the socket closed or stayed quiet without an error line, else {ok: false, code, message}:
 * `no_socket`, `connect_failed`, `refused` (the session answered with an error), `timeout`.
 * Claude Code 2.1.319 answers nothing on this socket, neither to a message it takes nor to a wrong token (it closes),
 * and a message its crossSessionInbound setting holds or refuses looks the same: ok means "sent", not "received".
 * Anything it does write back is kept as `reply`.
 */
export function deliverClaudeSocket({ path, token, text, timeoutMs = SOCKET_TIMEOUT_MS, quietMs = 300 }) {
  if (!path || !token) return Promise.resolve({ ok: false, code: 'no_socket', message: 'This session has no messaging socket.' });
  return new Promise(resolveDelivery => {
    let settled = false;
    let answer = '';
    let written = false;
    let quiet = null;
    const socket = connect({ path });
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(quiet);
      socket.destroy();
      resolveDelivery(outcome);
    };
    // What the session wrote back, if anything (one line, clipped, the token never echoed): kept so an ack can be told
    // from silence.
    const scrub = text => (token ? String(text).split(token).join('[token]') : String(text));
    const reply = () => scrub(answer).replace(/\s+/g, ' ').trim().slice(0, 200);
    const judge = () => {
      const refusal = refusalIn(scrub(answer));
      if (refusal) return finish({ ok: false, code: 'refused', message: refusal });
      if (!written) return finish({ ok: false, code: 'connect_failed', message: 'The session closed the socket before the message was written.' });
      return finish(reply() ? { ok: true, reply: reply() } : { ok: true });
    };
    const timer = setTimeout(() => {
      if (written && !refusalIn(scrub(answer))) return finish(reply() ? { ok: true, reply: reply() } : { ok: true });
      finish({ ok: false, code: 'timeout', message: `The messaging socket did not answer within ${timeoutMs} ms.` });
    }, timeoutMs);
    timer.unref?.();
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      answer = (answer + chunk).slice(-4000);
      if (refusalIn(scrub(answer))) judge();
    });
    socket.on('error', error => {
      if (written && ['EPIPE', 'ECONNRESET'].includes(error?.code)) return judge();
      const code = ['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'].includes(error?.code) ? 'no_socket' : 'connect_failed';
      finish({ ok: false, code, message: `Could not reach the session's messaging socket (${error?.code ?? 'error'}).` });
    });
    socket.on('close', () => judge());
    socket.on('connect', () => {
      const lines = `${JSON.stringify({ type: 'auth', token })}\n`
        + `${JSON.stringify({ type: 'user', message: { role: 'user', content: String(text) } })}\n`;
      socket.write(lines, error => {
        if (error) return;
        written = true;
        // Half-close: the session reads both lines; whatever it answers before closing is checked for a refusal.
        socket.end();
        quiet = setTimeout(judge, quietMs);
        quiet.unref?.();
      });
    });
  });
}

/**
 * One wake to the FAI pi extension's socket: resolves {ok: true, reply: 'turn'|'followUp'|'handed'} on
 * pi's {"type":"ok"} line, else {ok: false, code, message}: `bad_text` (checked before connecting), `no_socket`,
 * `connect_failed`, `refused` (an error line: unauthorized, busy_limit, bad_text, closed, failed), `no_ack` (closed
 * without ok), `timeout`. The token is never echoed in a result.
 */
export function deliverPiSocket({ path, token, text, timeoutMs = SOCKET_TIMEOUT_MS, onConfirmed = () => {} }) {
  if (!checkWakeText(text)) return Promise.resolve({ ok: false, code: 'bad_text', message: 'Not a FAI wake text.' });
  if (!path || !token) return Promise.resolve({ ok: false, code: 'no_socket', message: 'This session has no wake socket.' });
  return new Promise(resolveDelivery => {
    let handed = false;
    let done = false;
    let answer = '';
    const socket = connect({ path });
    const finish = outcome => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (handed) onConfirmed(outcome.ok && outcome.reply === 'turn' ? 'turn' : null);
      else resolveDelivery(outcome);
    };
    let timer = setTimeout(() => finish({ ok: false, code: 'timeout', message: 'The pi session did not answer.' }), timeoutMs);
    timer.unref?.();
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      answer += chunk;
      if (answer.length > 8192) return finish({ ok: false, code: 'no_ack' });
      let index;
      while ((index = answer.indexOf('\n')) >= 0) {
        const line = answer.slice(0, index);
        answer = answer.slice(index + 1);
        let parsed;
        try { parsed = JSON.parse(line); } catch { return finish({ ok: false, code: 'no_ack' }); }
        if (parsed.type === 'ok' && parsed.delivery === 'handed') {
          if (handed) continue;
          handed = true;
          clearTimeout(timer);
          resolveDelivery({ ok: true, reply: 'handed' });
          // Bound the confirmation listener; expiry never reverses the handover report.
          timer = setTimeout(() => finish({ ok: true, reply: 'handed' }), 120_000);
          timer.unref?.();
        } else if (parsed.type === 'ok') finish({ ok: true, reply: parsed.delivery === 'followUp' ? 'followUp' : 'turn' });
        else finish({ ok: false, code: 'refused', message: String(parsed.code ?? 'refused').split(token).join('[token]').replace(/\s+/g, ' ').trim().slice(0, 200) });
      }
    });
    socket.on('error', error => finish({ ok: false, code: ['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'].includes(error.code)
      ? 'no_socket' : 'connect_failed' }));
    socket.on('close', () => finish({ ok: false, code: 'no_ack' }));
    socket.on('connect', () => socket.write(encodeWake(token, text)));
  });
}

// A line the session wrote back that says it did not take the message ({"type":"error",…}, "refused", "unauthorized").
function refusalIn(text) {
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Not JSON: judged by its words below.
    }
    const type = String(parsed?.type ?? '').toLowerCase();
    const words = parsed ? `${type} ${parsed.error ?? ''} ${parsed.message ?? ''} ${parsed.reason ?? ''}` : trimmed;
    if (['error', 'refused', 'rejected', 'denied'].includes(type) || /refus|reject|unauthori[sz]ed|denied|invalid token/i.test(words)) {
      return String(parsed?.message ?? parsed?.error ?? parsed?.reason ?? trimmed).replace(/\s+/g, ' ').slice(0, 200);
    }
  }
  return null;
}

const PLUGIN_CODES = new Set(['bad_token', 'not_fai_session', 'unknown_session', 'bad_text', 'prompt_failed']);

/**
 * Ask FAI's OpenCode plugin to prompt OpenCode session `sessionID` with `text`: one connection, the lines
 * `{"type":"auth","token":…}` and `{"type":"wake","sessionID":…,"text":…}`, then one answer line. Resolves {ok: true}
 * once the plugin says OpenCode accepted the prompt (and reported no error for 2 s), else {ok: false, code, message}: `no_socket`, `connect_failed`, `timeout`,
 * `unknown_session` (no id, or OpenCode does not know it), `refused` (any other answer: a wrong token, a session that
 * never used FAI, a text the plugin does not take), with the plugin's own code in `detail`.
 */
export function deliverOpencodePlugin({ path, token, sessionID, text, timeoutMs = OPENCODE_TIMEOUT_MS }) {
  if (!path || !token) return Promise.resolve({ ok: false, code: 'no_socket', message: 'No FAI plugin channel in this OpenCode.' });
  if (!OPENCODE_SESSION.test(String(sessionID ?? ''))) {
    return Promise.resolve({ ok: false, code: 'unknown_session', message: 'No OpenCode session to wake for this.' });
  }
  return new Promise(resolveDelivery => {
    let settled = false;
    let answer = '';
    const socket = connect({ path });
    const scrub = value => String(value).split(token).join('[token]');
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveDelivery(outcome);
    };
    const judge = () => {
      const line = answer.split('\n')[0].trim();
      if (!line) return finish({ ok: false, code: 'connect_failed', message: 'The FAI plugin closed the socket without an answer.' });
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Judged below.
      }
      if (parsed?.ok === true) return finish({ ok: true });
      const said = scrub(String(parsed?.message ?? line)).replace(/\s+/g, ' ').trim().slice(0, 200);
      const detail = PLUGIN_CODES.has(parsed?.code) ? parsed.code : 'refused';
      if (detail === 'unknown_session') return finish({ ok: false, code: 'unknown_session', message: said });
      return finish({ ok: false, code: 'refused', detail, message: said || 'The FAI plugin refused the wake.' });
    };
    const timer = setTimeout(() => {
      finish({ ok: false, code: 'timeout', message: `The FAI plugin did not answer within ${timeoutMs} ms.` });
    }, timeoutMs);
    timer.unref?.();
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      answer = (answer + chunk).slice(0, 4000);
      if (answer.includes('\n')) judge();
    });
    socket.on('error', error => {
      if (answer) return judge();
      const code = ['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'].includes(error?.code) ? 'no_socket' : 'connect_failed';
      finish({ ok: false, code, message: `Could not reach the FAI plugin's socket (${error?.code ?? 'error'}).` });
    });
    socket.on('close', () => judge());
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ type: 'auth', token })}\n${JSON.stringify({ type: 'wake', sessionID, text: String(text) })}\n`);
    });
  });
}

// --- wake texts (FAI-authored, fixed templates; never page text, a URL or a title) ----------------------------------

const safeId = value => (ID.test(String(value ?? '')) ? String(value) : 'unknown');
const levelName = level => LEVEL_NAMES[level] ?? 'Use';

/** The user's own words from the popup's "What should it do?", one line, clipped; '' when none. */
export function cleanInviteText(text) {
  if (typeof text !== 'string') return '';
  return text
    // Zero-width characters and bidi controls (U+200B-200F, U+202A-202E, U+2060-2069, U+FEFF) vanish: they could make
    // the text read differently from what it says.
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    // C0 and C1 controls and line or paragraph separators become spaces: the user's words stay one line.
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, MAX_INVITE_TEXT);
}

/**
 * A message the user typed in the FAI chat panel, cleaned like cleanInviteText except that line breaks stay (they
 * travel escaped inside the template's JSON string): '' when none. Longer than MAX_CHAT_TEXT is the caller's to refuse;
 * the text is never clipped here.
 */
export function cleanChatText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    // Every other control character becomes a space; runs of spaces within a line become one.
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/[^\S\n]+/g, ' ')
    .trim();
}

// The words of a level in a bundle's item list (spec #87 "Wakes"): `level Act (full)`.
const BUNDLE_LEVEL_WORDS = { 'read-only': 'Use', reversible: 'Act', interactive: 'Act', full: 'Act', testing: 'Test site' };
export const BUNDLE_WAKE_KINDS = Object.freeze(['bundle_approved', 'bundle_denied', 'bundle_expired']);

/**
 * A bundle's items as wakes carry them (spec #87, ids and fixed words only): `{type: 'level', level}`,
 * `{type: 'sites', count}`, `{type: 'action', actionId, revision, commits}`. Anything else is dropped; at most 21 items
 * (the ask's two lines and the 20 entries the Approve gate allows a tab). Ids stay strings here; the text writes only
 * well-formed ones (any other is `unknown`, as in the action wakes).
 */
export function cleanBundleItems(items) {
  if (!Array.isArray(items)) return [];
  const clean = [];
  for (const item of items.slice(0, 21)) {
    if (item?.type === 'level' && Object.hasOwn(BUNDLE_LEVEL_WORDS, item.level)) clean.push({ type: 'level', level: item.level });
    else if (item?.type === 'sites' && Number.isInteger(item.count) && item.count > 0 && item.count <= 20) {
      clean.push({ type: 'sites', count: item.count });
    } else if (item?.type === 'action') {
      clean.push({ type: 'action', actionId: String(item.actionId ?? '').slice(0, 128),
        revision: String(item.revision ?? '').slice(0, 128), commits: item.commits === true });
    }
  }
  return clean;
}

function bundleItemWords(item) {
  if (item.type === 'level') return `level ${BUNDLE_LEVEL_WORDS[item.level]} (${item.level})`;
  if (item.type === 'sites') return `${item.count} more site${item.count === 1 ? '' : 's'}`;
  return `action ${safeId(item.actionId)}`;
}

function bundleText(kind, requestId, rawItems) {
  const prefix = '[FAI Browser] ';
  const id = safeId(requestId);
  const items = cleanBundleItems(rawItems);
  const list = items.map(bundleItemWords).join(', ');
  if (kind === 'bundle_expired') {
    return `${prefix}Your approval on tab request ${id} (${list}) expired without an answer. Nothing was granted or `
      + 'run. Tell the user; ask again only if they want it.';
  }
  if (kind === 'bundle_denied') {
    return `${prefix}The user denied all ${items.length} items on tab request ${id}: ${list}. Nothing was granted or `
      + 'run. Do not retry them; tell the user.';
  }
  const runs = items.filter(item => item.type === 'action')
    .map(item => `actionId ${safeId(item.actionId)} and revision "${safeId(item.revision)}"${item.commits ? ' and commits: true' : ''}`);
  // A bundle with no action the daemon can name (a Test site dialog has no actionId): only the continue sentence.
  const run = runs.length ? ` Run each approved action with fai_browser_act, requestId ${id}: ${runs.join('; ')}.` : '';
  return `${prefix}The user approved all ${items.length} items on tab request ${id}: ${list}.${run} Then continue the task.`;
}

/**
 * The wake text for each event. `kind`: invite (the user invited this session to a tab: join with inviteId), resume
 * (the user resumed a paused tab it holds), approved (the user approved its pending request), action_approved and
 * action_denied (the user decided an action's Approve once after the act that asked stopped waiting: actionId and
 * revision name it), ask_declined (the user declined its ask for more), bundle_approved, bundle_denied and
 * bundle_expired (one combined approval answered or expired: `items`, see cleanBundleItems), chat (the user's message
 * from the FAI chat panel, as one JSON string). Ids and the user's own words only, never a label, page text or URL.
 */
export function wakeText({ host = 'unknown', ...wake }) {
  const text = hostWakeText(wake);
  if (host !== 'pi' || wake.kind === 'chat') return text;
  const quoted = text.indexOf('\n');
  const trusted = quoted < 0 ? text : text.slice(0, quoted);
  return trusted.replace(/\bfai_browser_[a-z_]+\b/g, piToolName) + (quoted < 0 ? '' : text.slice(quoted));
}

function hostWakeText({ kind, inviteId, requestId, level, userText, actionId, revision, items }) {
  const prefix = '[FAI Browser] ';
  if (BUNDLE_WAKE_KINDS.includes(kind)) return bundleText(kind, requestId, items);
  if (kind === 'ask_declined') {
    return `${prefix}The user declined your ask for more on tab request ${safeId(requestId)}; it keeps what it had. `
      + `Call fai_browser_observe with requestId ${safeId(requestId)} and continue within it, or tell the user.`;
  }
  if (kind === 'action_approved') {
    return `${prefix}The user approved action ${safeId(actionId)} on tab request ${safeId(requestId)}. Call `
      + `fai_browser_act with requestId ${safeId(requestId)}, actionId ${safeId(actionId)} and revision `
      + `"${safeId(revision)}" (and the same commits value for an Enter) to run it.`;
  }
  if (kind === 'action_denied') {
    return `${prefix}The user denied action ${safeId(actionId)} on tab request ${safeId(requestId)}. Do not retry it; `
      + 'tell the user.';
  }
  if (kind === 'chat') {
    return `${prefix}The user sent you a message from the FAI chat panel (the user's own words): `
      + JSON.stringify(cleanChatText(userText).slice(0, MAX_CHAT_TEXT));
  }
  if (kind === 'invite') {
    const words = cleanInviteText(userText);
    return `${prefix}The user invited you to work in a browser tab they have open (invite ${safeId(inviteId)}, level `
      + `${levelName(level)}). Call fai_browser_open with {"inviteId": "${safeId(inviteId)}"} to get the page, then `
      + 'follow its next.'
      + (words ? `\nWhat the user typed in the FAI popup (the user's own words): ${JSON.stringify(words)}`
        : '\nThe user typed no task: read the page, then ask them what to do.');
  }
  const tool = 'fai_browser_observe';
  if (kind === 'resume') {
    return `${prefix}The user resumed tab request ${safeId(requestId)}: the tab is active again. Call ${tool} with `
      + `requestId ${safeId(requestId)} and continue the task.`;
  }
  return `${prefix}The user approved tab request ${safeId(requestId)} at level ${levelName(level)}. Call ${tool} with `
    + `requestId ${safeId(requestId)} and continue the task.`;
}

/**
 * The sentence a FAI chat turn carries when the tab beside the chat panel is offered to it (spec #84 "The page beside
 * the chat"): the invite id only, never a URL, title or page text. Joining grants nothing by itself: the user approves
 * the tab in FAI Browser's approval window.
 */
export function chatInviteText(inviteId) {
  return '[FAI Browser] The user has a browser tab open beside the FAI chat panel (invite '
    + `${safeId(inviteId)}). If the message needs that page, call fai_browser_open with {"inviteId": "${safeId(inviteId)}"}; `
    + 'the user then approves it in FAI Browser. If it does not, leave the invite unused.';
}

/**
 * The wake capability of a session: claude-socket (Claude Code with its socket), codex-queue (Codex with a known
 * thread and a `codex queue`), pi-socket (pi with FAI's extension on POSIX), opencode-plugin (OpenCode 1.19+ and 2.x
 * with FAI's plugin channel, once a session tagged a FAI call: `opencodeSession`), else none. `codexReady` is the cached `codex queue --help` answer.
 */
export function wakeCapability({ host, env = process.env, threadId = null, codexReady = false, ppid = process.ppid,
  opencodeSession = null, opencodeVersion = false, clientInfo = null, platform = process.platform, exec = execFileSync,
  chatBound = false }) {
  if (env.FAI_WAKE === '0') return 'none';
  // The daemon accepted this server's FAI chat turn token: its chat is woken with a new turn.
  if (chatBound) return 'fai-chat';
  if (host === 'claude' && claudeSocket(env, { ppid, clientInfo, platform, exec })) return 'claude-socket';
  if (host === 'codex' && threadId && codexReady) return 'codex-queue';
  if (host === 'pi' && piSocket(env, { ppid, platform })) return 'pi-socket';
  if (host === 'opencode' && opencodeVersion && opencodeSessionId(opencodeSession) && opencodeChannel(env, { ppid })) {
    return 'opencode-plugin';
  }
  return 'none';
}

/** A fixed explanation of the capability, never environment values, paths or host-supplied text. */
export function wakeReason(options) {
  const { host, env = process.env, threadId = null, ppid = process.ppid, opencodeVersion = false } = options;
  if (env.FAI_WAKE === '0') return 'wakes_off';
  if (wakeCapability(options) !== 'none') return 'ok';
  if (host === 'claude') {
    if (!env.CLAUDE_CODE_MESSAGING_SOCKET || !(env.CLAUDE_CODE_MESSAGING_TOKEN ?? env.CLAUDE_CODE_MESSAGING_SOCKET_TOKEN)) {
      return 'claude_no_messaging';
    }
    return 'claude_channel_unbound';
  }
  if (host === 'codex') {
    if (!codexBinary(env)) return 'codex_not_found';
    return threadId ? 'codex_no_queue' : 'codex_no_thread';
  }
  if (host === 'pi') {
    if ((options.platform ?? process.platform) === 'win32') return 'pi_windows';
    if (!env[PI_ENV.socket] || !env[PI_ENV.token]) return 'pi_no_extension';
    return 'pi_channel_unbound';
  }
  if (host === 'opencode') {
    if (!env.FAI_OPENCODE_WAKE_SOCKET || !env.FAI_OPENCODE_WAKE_TOKEN) return 'opencode_no_plugin';
    if (!opencodeVersion) return 'opencode_version';
    if (!opencodeChannel(env, { ppid })) return 'opencode_channel_unbound';
    // The plugin tags the first FAI call before this MCP server knows which session to wake.
    return 'opencode_no_plugin';
  }
  return 'unknown_host';
}

/** Deliver one wake through `capability`; resolves {ok} or {ok: false, code, message}, never throws. */
export async function deliverWake({ capability, text, env = process.env, threadId = null, opencodeSession = null,
  ppid = process.ppid, clientInfo = null, platform = process.platform, exec = execFileSync, onConfirmed }) {
  try {
    if (env.FAI_WAKE === '0') return { ok: false, code: 'disabled', message: 'Waking is off (FAI_WAKE=0).' };
    if (capability === 'claude-socket') {
      const socket = claudeSocket(env, { ppid, clientInfo, platform, exec });
      if (!socket) return { ok: false, code: 'no_socket', message: 'This session has no messaging socket.' };
      return await deliverClaudeSocket({ ...socket, text });
    }
    if (capability === 'codex-queue') return await deliverCodexQueue({ threadId, text, env });
    if (capability === 'pi-socket') {
      const socket = piSocket(env, { ppid, platform });
      if (!socket) return { ok: false, code: 'no_socket', message: 'This session has no wake socket.' };
      return await deliverPiSocket({ ...socket, text, onConfirmed });
    }
    if (capability === 'opencode-plugin') {
      const channel = opencodeChannel(env, { ppid });
      if (!channel) return { ok: false, code: 'no_socket', message: 'No FAI plugin channel in this OpenCode.' };
      return await deliverOpencodePlugin({ ...channel, sessionID: opencodeSession, text });
    }
    return { ok: false, code: 'no_wake', message: 'This session cannot be woken.' };
  } catch (error) {
    return { ok: false, code: 'wake_failed', message: String(error?.message ?? error).slice(0, 200) };
  }
}
