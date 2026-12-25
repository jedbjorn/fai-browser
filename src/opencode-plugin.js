// fai-browser-opencode-plugin v1
// FAI Browser's OpenCode plugin (OpenCode 1.19+ and 2.x): lets FAI wake an idle OpenCode session when the user
// approves or resumes its browser tab, decides an action it asked about, or invites it to one (docs/REFERENCE.md
// "Invites and wakes").
// Installed by `fai-browser install --host opencode`; re-run that command to update it. Self-contained on purpose
// (Node/Bun builtins only): it is copied into .opencode/plugins/ and runs inside OpenCode with OpenCode's rights.
//
// - At init it listens on a private unix socket, <runtime dir>/fai-browser/oc-<OpenCode's pid>.sock (directory 0700,
//   socket 0600), or a Windows named pipe, \\.\pipe\fai-browser-oc-<pid>-<random>. It exports the channel path, a fresh
//   256-bit token and its pid (FAI_OPENCODE_WAKE_SOCKET, FAI_OPENCODE_WAKE_TOKEN, FAI_OPENCODE_PID) for its MCP children.
//   Windows pipe access rests on the token and parent binding, not Unix permissions.
// - Before each FAI tool call it finds the calling session's root (a subagent's task session belongs to the
//   conversation that started it) and adds that id as `_faiHostSession` to the call's arguments (the MCP server removes
//   it before anything else reads them), so FAI knows which conversation asked for which tab.
// - A connection that presents the token may ask it to prompt one of those sessions with a text that matches one of
//   FAI's wake templates exactly (the chat panel's among them: the user's words as one JSON string). The turn runs
//   with the agent and model of the session's last user message (without them OpenCode would use its default agent:
//   a session in `plan` must stay in `plan`); a session without one is refused. It answers {"ok":true} once OpenCode
//   accepted the prompt and reported no error before the turn started (waiting at most 2 s; a busy session queues it
//   and is not watched): accepted, not answered.
// - It may also ask it to `read` one of those sessions for the FAI chat panel: the user's and the agent's text parts of
//   the newest messages after a message id (never synthetic or ignored parts, reasoning, tools or files), stopping
//   before an assistant message that is not complete, and whether the session is busy.
// - The socket is removed on a clean exit. It installs no signal handlers (that would change OpenCode's own exit on
//   SIGTERM or SIGINT): a socket left by a killed OpenCode is swept at the next plugin start.
// It never logs arguments, texts or the token, and never throws out of a hook. FAI_WAKE=0 or opencode --pure: off.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FAI_TOOL = /_fai_browser_(open|act|observe|wait|status|release|evidence|guide|run|stop)$/;
const SESSION = /^ses_[A-Za-z0-9]{10,60}$/;
// FAI's wake texts (src/wake.js wakeText), matched whole: ids as FAI writes them, a level name, the tool, and for an
// invite the user's own words as one JSON string of at most 500 characters.
const ID = String.raw`([A-Za-z0-9][A-Za-z0-9._:-]{0,127})`;
// Exact current display labels plus the two labels older FAI services emitted.
// Keep every group noncapturing: the wake validator compares its two captured IDs.
const LEVEL = String.raw`(?:Read|Use|Act(?: \(limited\)| \(test site\))?|Test site)`;
const NEXT_TOOL = String.raw`fai_browser_observe`;
const PREFIX = String.raw`^\[FAI Browser\] `;
const APPROVED = new RegExp(String.raw`${PREFIX}The user approved tab request ${ID} at level ${LEVEL}\. Call ${NEXT_TOOL} with requestId ${ID} and continue the task\.$`);
// An action the user decided after the act that asked stopped waiting: the action id and the request id each appear
// twice.
const ACTION_APPROVED = new RegExp(String.raw`${PREFIX}The user approved action ${ID} on tab request ${ID}\. `
  + String.raw`Call fai_browser_act with requestId ${ID}, actionId ${ID} and revision "${ID}" `
  + String.raw`\(and the same commits value for an Enter\) to run it\.$`);
const ACTION_DENIED = new RegExp(String.raw`${PREFIX}The user denied action ${ID} on tab request ${ID}\. `
  + String.raw`Do not retry it; tell the user\.$`);
const RESUMED = new RegExp(String.raw`${PREFIX}The user resumed tab request ${ID}: the tab is active again\. Call ${NEXT_TOOL} with requestId ${ID} and continue the task\.$`);
const INVITED = new RegExp(String.raw`${PREFIX}The user invited you to work in a browser tab they have open \(invite ${ID}, level ${LEVEL}\)\. `
  + String.raw`Call fai_browser_open with \{"inviteId": "${ID}"\} `
  + String.raw`to get the page, then follow its next\.\n(?:The user typed no task: read the page, then ask them what to do\.|`
  + String.raw`What the user typed in the FAI popup \(the user's own words\): ("(?:[^"\\\u0000-\u001f]|\\.)*"))$`);
// The user declined the agent's ask for more on an approved request: the request id twice.
const ASK_DECLINED = new RegExp(String.raw`${PREFIX}The user declined your ask for more on tab request ${ID}; it keeps what `
  + String.raw`it had\. Call ${NEXT_TOOL} with requestId ${ID} and continue within it, or tell the user\.$`);
// One combined approval answered or expired (spec #87): a comma list of fixed item words and ids; an approval also lists
// how to run each action. wakeTextOk checks the count and that the runs name the listed actions, in order.
const ID_NC = String.raw`[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`;
const ITEM = String.raw`(?:level (?:Use|Act|Test site) \((?:read-only|reversible|interactive|full|testing)\)|`
  + String.raw`(?:1 more site|(?:[2-9]|1[0-9]|20) more sites)|action ${ID_NC})`;
const ITEMS = String.raw`(${ITEM}(?:, ${ITEM}){0,20})`;
const RUN = String.raw`actionId ${ID_NC} and revision "${ID_NC}"(?: and commits: true)?`;
const BUNDLE_APPROVED = new RegExp(String.raw`${PREFIX}The user approved all ([1-9][0-9]?) items on tab request ${ID}: `
  + String.raw`${ITEMS}\.(?: Run each approved action with fai_browser_act, requestId ${ID}: (${RUN}(?:; ${RUN}){0,19})\.)? `
  + String.raw`Then continue the task\.$`);
const BUNDLE_DENIED = new RegExp(String.raw`${PREFIX}The user denied all ([1-9][0-9]?) items on tab request ${ID}: `
  + String.raw`${ITEMS}\. Nothing was granted or run\. Do not retry them; tell the user\.$`);
const BUNDLE_EXPIRED = new RegExp(String.raw`${PREFIX}Your approval on tab request ${ID} \(${ITEMS}\) expired without an `
  + String.raw`answer\. Nothing was granted or run\. Tell the user; ask again only if they want it\.$`);
// The chat panel's message (src/wake.js wakeText kind chat): the user's own words, line breaks kept inside the string.
const CHAT = new RegExp(String.raw`${PREFIX}The user sent you a message from the FAI chat panel \(the user's own words\): `
  + String.raw`("(?:[^"\\\u0000-\u001f]|\\.)*")$`);
const MAX_TEXT = 8500;
const MAX_WORDS = 500;
const MAX_CHAT_WORDS = 4000;
const MAX_READ = 32 * 1024;
// A read answers the newest READ_LIMIT messages at most, each text clipped to READ_TEXT characters.
const READ_LIMIT = 200;
const READ_TEXT = 8000;
const IDLE_MS = 3_000;
// How long an accepted prompt is watched for OpenCode's own error before the answer.
const SETTLE_MS = 2_000;
const MAX_SESSIONS = 64;
// Unix socket paths longer than this fail to connect from Node (EINVAL; the limit is about 107 bytes).
const MAX_PATH = 100;
// One state per OpenCode process: a project plugin and a user plugin (or several project instances in one
// `opencode serve`) share the socket, the token and the sessions seen.
const STATE = Symbol.for('fai-browser.opencode-wake.v1');

function socketDir() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const runtime = process.env.XDG_RUNTIME_DIR;
  const dir = runtime && runtime.startsWith('/') ? join(runtime, 'fai-browser') : join(tmpdir(), `fai-browser-${uid ?? 'user'}`);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const info = lstatSync(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('socket directory is not a plain directory');
  if (uid !== null && info.uid !== uid) throw new Error('socket directory belongs to another user');
  if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  return dir;
}

function removeStale(path) {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    return;
  }
  if (!info.isSocket()) throw new Error('socket path is taken by something else');
  unlinkSync(path);
}

// Sockets left by an OpenCode that was killed (no exit handler ran): removed when their pid is gone.
function sweep(dir) {
  for (const name of readdirSync(dir)) {
    const pid = Number(/^oc-(\d+)\.sock$/.exec(name)?.[1]);
    if (!pid || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') removeStale(join(dir, name));
    }
  }
}

/** Whether `text` is one of FAI's wake texts, exactly. */
function wakeTextOk(text) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) return false;
  let match = APPROVED.exec(text) ?? RESUMED.exec(text);
  if (match) return match[1] === match[2];
  match = ACTION_APPROVED.exec(text);
  if (match) return match[1] === match[4] && match[2] === match[3];
  if (ACTION_DENIED.test(text)) return true;
  match = ASK_DECLINED.exec(text);
  if (match) return match[1] === match[2];
  if (BUNDLE_EXPIRED.test(text)) return true;
  match = BUNDLE_DENIED.exec(text);
  if (match) return Number(match[1]) === match[3].split(', ').length;
  match = BUNDLE_APPROVED.exec(text);
  if (match) {
    const [, count, requestId, list, again, runs] = match;
    const actions = list.split(', ').filter(item => item.startsWith('action ')).map(item => item.slice(7));
    const ran = runs === undefined ? [] : runs.split('; ').map(run => run.split(' ')[1]);
    return Number(count) === list.split(', ').length && (runs === undefined || again === requestId)
      && ran.length === actions.length && ran.every((id, index) => id === actions[index]);
  }
  match = CHAT.exec(text);
  if (match) {
    try {
      const words = JSON.parse(match[1]);
      // Line breaks are the only control characters the chat's cleaning keeps.
      return typeof words === 'string' && words.length > 0 && words.length <= MAX_CHAT_WORDS
        && !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(words);
    } catch {
      return false;
    }
  }
  match = INVITED.exec(text);
  if (!match || match[1] !== match[2]) return false;
  if (match[3] === undefined) return true;
  try {
    const words = JSON.parse(match[3]);
    return typeof words === 'string' && words.length > 0 && words.length <= MAX_WORDS
      && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(words);
  } catch {
    return false;
  }
}

// OpenCode 2's plugin context exposes session.context/prompt directly instead of the SDK's session.messages/promptAsync.
function isV2Client(client) {
  return typeof client?.session?.context === 'function' && typeof client?.session?.prompt === 'function';
}

// The agent and model of the session's last user message: a wake continues the session as the user left it. null when
// there is none (OpenCode would pick its default agent, which may have more rights than the session's).
// Only the newest messages are read (20, then 200 when a long run of steps hides the last user turn).
async function sessionTurnSettings(client, id) {
  for (const limit of [20, 200]) {
    const result = await client.session.messages({ path: { id }, query: { limit } });
    if (result?.error) return null;
    const list = Array.isArray(result?.data) ? result.data : [];
    // The newest user message, whatever order the page comes in.
    let info = null;
    for (const item of list) {
      if (item?.info?.role !== 'user') continue;
      if (!info || Number(item.info.time?.created ?? 0) >= Number(info.time?.created ?? 0)) info = item.info;
    }
    if (info) return turnSettings(info);
    if (list.length < limit) return null;
  }
  return null;
}

function turnSettings(info) {
  const model = info.model;
  if (typeof info.agent !== 'string' || !info.agent || typeof model?.providerID !== 'string' || !model.providerID
    || typeof model.modelID !== 'string' || !model.modelID) return null;
  return { agent: info.agent, model: { providerID: model.providerID, modelID: model.modelID },
    ...(typeof model.variant === 'string' && model.variant ? { variant: model.variant } : {}) };
}

// OpenCode 2 keeps the session's selected agent and model on the session itself (and prompt() uses them).
async function v2SessionTurnSettings(client, id) {
  const info = await client.session.get({ sessionID: id });
  if (!info || typeof info !== 'object') return null;
  const model = info.model;
  if (typeof info.agent !== 'string' || !info.agent || typeof model?.providerID !== 'string' || !model.providerID
    || typeof model.id !== 'string' || !model.id) return null;
  return { agent: info.agent, model: { providerID: model.providerID, modelID: model.id },
    ...(typeof model.variant === 'string' && model.variant ? { variant: model.variant } : {}) };
}

// The root session of `id` (a subagent's task session has a parentID), from OpenCode and cached; null when unknown.
async function rootSession(state, client, id) {
  let current = id;
  const v2 = isV2Client(client);
  for (let depth = 0; depth < 8; depth += 1) {
    let parent = state.parents.get(current);
    if (parent === undefined) {
      const result = v2
        ? await client.session.get({ sessionID: current })
        : await client.session.get({ path: { id: current } });
      const info = v2 ? result : result?.data;
      if ((!v2 && result?.error) || !info || typeof info !== 'object') return null;
      parent = SESSION.test(String(info.parentID ?? '')) ? info.parentID : null;
      state.parents.set(current, parent);
      if (state.parents.size > 512) state.parents.delete(state.parents.keys().next().value);
    }
    if (!parent) return current;
    current = parent;
  }
  return null;
}

// Wait up to SETTLE_MS for OpenCode's events about `sessionID`: session.error fails the wake; busy or a new user
// message ends the wait early; silence (a busy session queues the prompt) is accepted.
function settle(state, sessionID) {
  return new Promise(resolveSettle => {
    const waiter = {
      sessionID,
      done: outcome => {
        clearTimeout(timer);
        state.waiters.delete(waiter);
        resolveSettle(outcome);
      },
    };
    const timer = setTimeout(() => waiter.done('quiet'), SETTLE_MS);
    timer.unref?.();
    state.waiters.add(waiter);
  });
}

function onEvent(state, event) {
  const type = event?.type;
  // V1 carries event.properties; V2 carries event.data.
  const properties = event?.properties ?? event?.data ?? {};
  const sessionID = properties.sessionID ?? properties.info?.sessionID;
  // Which sessions are running a turn now (a wake to one of them is queued behind it).
  if (type === 'session.status' && SESSION.test(String(sessionID ?? ''))) {
    state.busy.delete(sessionID);
    if (properties.status?.type && properties.status.type !== 'idle') state.busy.add(sessionID);
    if (state.busy.size > 512) state.busy.delete(state.busy.values().next().value);
  } else if (type === 'session.idle' || type === 'session.execution.succeeded'
    || type === 'session.execution.failed' || type === 'session.execution.interrupted') {
    state.busy.delete(sessionID);
  } else if (type === 'session.execution.started' && SESSION.test(String(sessionID ?? ''))) {
    state.busy.add(sessionID);
    if (state.busy.size > 512) state.busy.delete(state.busy.values().next().value);
  }
  if (!state.waiters.size) return;
  for (const waiter of [...state.waiters]) {
    if (!sessionID || waiter.sessionID !== sessionID) continue;
    if (type === 'session.error' || type === 'session.execution.failed') waiter.done('error');
    else if ((type === 'session.status' && properties.status?.type === 'busy')
      || type === 'session.execution.started' || type === 'session.inbox.delivered'
      || (type === 'message.updated' && properties.info?.role === 'user')) waiter.done('started');
  }
}

function sameToken(given, token) {
  if (typeof given !== 'string' || !/^[0-9a-f]{64}$/.test(given)) return false;
  return timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(token, 'hex'));
}

// OpenCode's SDK answers {data, error, response} (it does not throw), but a thrown error is handled the same way.
function promptOutcome(result, thrown) {
  const status = Number(result?.response?.status ?? thrown?.status ?? thrown?.response?.status ?? 0);
  const name = String(result?.error?.name ?? result?.error?.data?.name ?? thrown?.name ?? '');
  if (!thrown && !result?.error && (status === 0 || (status >= 200 && status < 300))) return { ok: true };
  if (status === 404 || /NotFound/.test(name)) return { ok: false, code: 'unknown_session', message: 'OpenCode does not know this session.' };
  return { ok: false, code: 'prompt_failed', message: `OpenCode did not take the prompt${status ? ` (HTTP ${status})` : ''}.` };
}

// OpenCode 2's plugin context throws on refusal instead of returning the SDK's {data, error, response}.
function promptOutcomeV2(thrown) {
  if (!thrown) return { ok: true };
  const status = Number(thrown.status ?? thrown.httpStatus ?? thrown.response?.status ?? 0);
  const name = String(thrown.name ?? thrown._tag ?? thrown.code ?? '');
  if (status === 404 || /NotFound/i.test(name)) return { ok: false, code: 'unknown_session', message: 'OpenCode does not know this session.' };
  return { ok: false, code: 'prompt_failed', message: `OpenCode did not take the prompt${status ? ` (HTTP ${status})` : ''}.` };
}

async function answerWake(state, auth, wake) {
  if (auth?.type !== 'auth' || !sameToken(auth.token, state.token)) return { ok: false, code: 'bad_token', message: 'Wrong token.' };
  if (wake?.type !== 'wake') return { ok: false, code: 'bad_text', message: 'Expected a wake line.' };
  const namedID = wake.sessionID;
  const { target: sessionID, seen } = typeof namedID === 'string' && SESSION.test(namedID)
    ? resolveSession(state, namedID) : { seen: undefined };
  if (!seen) return { ok: false, code: 'not_fai_session', message: 'That session has not used FAI Browser.' };
  if (!wakeTextOk(wake.text)) return { ok: false, code: 'bad_text', message: 'Only FAI Browser wake texts are accepted.' };
  // The client of the instance that saw the session, as it is now (an instance reloaded in `opencode serve` has a new one).
  const client = state.clients.get(seen.directory) ?? seen.client;
  const v2 = isV2Client(client);
  const settings = await (v2 ? v2SessionTurnSettings(client, sessionID) : sessionTurnSettings(client, sessionID)).catch(() => null);
  if (!settings) {
    return { ok: false, code: 'prompt_failed', message: 'The session has no earlier turn to take its agent and model from.' };
  }
  // A session already running a turn queues the prompt: an error then belongs to the turn that is running, not to the
  // wake, so it is not watched for.
  const busyBefore = state.busy.has(sessionID);
  const settled = busyBefore ? Promise.resolve('queued') : settle(state, sessionID);
  let result;
  let thrown = null;
  try {
    if (v2) {
      // V2 keeps the session's selected agent and model and takes the message text directly.
      result = await client.session.prompt({ sessionID, text: wake.text });
    } else {
      // One text part, with the session's own agent and model named, so the turn runs as the user's last one did.
      result = await client.session.promptAsync({ path: { id: sessionID }, body: { agent: settings.agent,
        model: settings.model, ...(settings.variant ? { variant: settings.variant } : {}), parts: [{ type: 'text', text: wake.text }] } });
    }
  } catch (error) {
    thrown = error ?? new Error('failed');
  }
  const outcome = v2 ? promptOutcomeV2(thrown) : promptOutcome(result, thrown);
  const after = await settled;
  if (!outcome.ok) return outcome;
  if (after === 'error') return { ok: false, code: 'prompt_failed', message: 'OpenCode reported an error for the woken turn.' };
  return outcome;
}

// The text of a message's own parts: never synthetic or ignored ones (OpenCode's notes about files and tools).
function partsText(parts) {
  return (Array.isArray(parts) ? parts : [])
    .filter(part => part?.type === 'text' && typeof part.text === 'string' && !part.synthetic && !part.ignored)
    .map(part => part.text).join('\n\n').trim();
}

// The chat panel's read of a session that used FAI: its user and agent messages after message id `after` (all of the
// newest READ_LIMIT when `after` is not among them), oldest first, and whether a turn runs. An assistant message that
// is not complete yet ends the read while its turn can run (it is the newest, or the session is busy): it shows once
// OpenCode finished it, and the cursor stays before it.
async function answerRead(state, auth, request) {
  if (auth?.type !== 'auth' || !sameToken(auth.token, state.token)) return { ok: false, code: 'bad_token', message: 'Wrong token.' };
  const namedID = request.sessionID;
  const { target: sessionID, seen } = typeof namedID === 'string' && SESSION.test(namedID)
    ? resolveSession(state, namedID) : { seen: undefined };
  if (!seen) return { ok: false, code: 'not_fai_session', message: 'That session has not used FAI Browser.' };
  const client = state.clients.get(seen.directory) ?? seen.client;
  let list;
  if (isV2Client(client)) {
    const result = await client.session.context({ sessionID }).catch(() => null);
    if (!Array.isArray(result)) return { ok: false, code: 'read_failed', message: 'OpenCode did not list the messages.' };
    list = result.filter(message => typeof message?.id === 'string')
      .sort((a, b) => Number(a.time?.created ?? 0) - Number(b.time?.created ?? 0))
      .slice(-READ_LIMIT)
      .map(message => ({ info: { id: message.id, time: message.time,
        role: message.type === 'user' ? 'user' : message.type === 'assistant' ? 'assistant' : message.type },
        parts: message.type === 'user' ? [{ type: 'text', text: typeof message.text === 'string' ? message.text : '' }]
          : message.content ?? [] }));
  } else {
    const result = await client.session.messages({ path: { id: sessionID }, query: { limit: READ_LIMIT } });
    if (result?.error || !Array.isArray(result?.data)) return { ok: false, code: 'read_failed', message: 'OpenCode did not list the messages.' };
    list = result.data.filter(item => typeof item?.info?.id === 'string')
      .sort((a, b) => Number(a.info.time?.created ?? 0) - Number(b.info.time?.created ?? 0));
  }
  const after = typeof request.after === 'string' ? list.findIndex(item => item.info.id === request.after) : -1;
  const messages = [];
  let cursor = after >= 0 ? request.after : null;
  const running = state.busy.has(sessionID);
  let busy = running;
  const newer = list.slice(after + 1);
  for (const [index, item] of newer.entries()) {
    const { info } = item;
    // An unfinished assistant message waits only while its turn can still run: it is the newest, or the session is
    // busy. An older one (a turn OpenCode cut off) is shown as far as it got and never holds the read back.
    if (info.role === 'assistant' && !info.time?.completed && (running || index === newer.length - 1)) {
      busy = true;
      break;
    }
    cursor = info.id;
    if (info.role !== 'user' && info.role !== 'assistant') continue;
    const text = partsText(item.parts);
    if (!text) continue;
    messages.push({ id: info.id, role: info.role === 'user' ? 'user' : 'agent', text: text.slice(0, READ_TEXT),
      at: Number(info.time?.created ?? 0) || null });
  }
  return { ok: true, messages, busy, cursor };
}

function serve(state, connection) {
  let buffer = '';
  let done = false;
  let busy = false;
  const lines = [];
  const finish = reply => {
    if (done) return;
    done = true;
    try {
      connection.end(`${JSON.stringify(reply)}\n`);
    } catch {
      connection.destroy();
    }
  };
  connection.setEncoding('utf8');
  connection.setTimeout(IDLE_MS, () => connection.destroy());
  connection.on('error', () => {});
  connection.on('data', chunk => {
    if (done || busy) return;
    buffer += chunk;
    if (buffer.length > MAX_READ) {
      finish({ ok: false, code: 'bad_text', message: 'Too long.' });
      return;
    }
    let at;
    while (lines.length < 2 && (at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      try {
        lines.push(JSON.parse(line));
      } catch {
        lines.push(null);
      }
    }
    if (lines.length === 1 && !(lines[0]?.type === 'auth' && sameToken(lines[0].token, state.token))) {
      finish({ ok: false, code: 'bad_token', message: 'Wrong token.' });
      return;
    }
    if (lines.length < 2) return;
    busy = true;
    connection.setTimeout(0);
    const read = lines[1]?.type === 'read';
    (read ? answerRead(state, lines[0], lines[1]) : answerWake(state, lines[0], lines[1]))
      .catch(() => (read ? { ok: false, code: 'read_failed', message: 'OpenCode did not list the messages.' }
        : { ok: false, code: 'prompt_failed', message: 'OpenCode did not take the prompt.' }))
      .then(finish);
  });
}

function start() {
  const windows = process.platform === 'win32';
  let path;
  if (windows) {
    path = `\\\\.\\pipe\\fai-browser-oc-${process.pid}-${randomBytes(8).toString('hex')}`;
  } else {
    const dir = socketDir();
    path = join(dir, `oc-${process.pid}.sock`);
    if (Buffer.byteLength(path) > MAX_PATH) throw new Error('socket path too long');
    removeStale(path);
    try {
      sweep(dir);
    } catch {
      // Best effort.
    }
  }
  const state = { token: randomBytes(32).toString('hex'), path, sessions: new Map(), aliases: new Map(),
    parents: new Map(), clients: new Map(), waiters: new Set(), busy: new Set(), server: null, refs: 0 };
  state.server = createServer(connection => serve(state, connection));
  state.server.on('error', () => {});
  state.server.listen(path, () => {
    if (windows) return;
    try {
      chmodSync(path, 0o600);
    } catch {
      // The directory is private anyway.
    }
  });
  state.server.unref?.();
  if (!windows) process.on('exit', () => {
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
  });
  // The fai-browser MCP server OpenCode starts after this reads them (and checks that OpenCode is its parent).
  process.env.FAI_OPENCODE_WAKE_SOCKET = path;
  process.env.FAI_OPENCODE_WAKE_TOKEN = state.token;
  process.env.FAI_OPENCODE_PID = String(process.pid);
  return state;
}

// Record the calling (root) session and, for V1, tag the tool arguments. OpenCode 2 sends the calling session in the
// MCP call's `_meta` (and validates arguments against the MCP schema), so its hook passes no `args` and the plugin
// maps that session to its root when a wake or read arrives.
async function tagCall(state, client, directory, tool, sessionID, args) {
  try {
    if (!FAI_TOOL.test(String(tool ?? ''))) return;
    // Whatever the model wrote there is never passed on.
    if (args) delete args._faiHostSession;
    if (!SESSION.test(String(sessionID ?? ''))) return;
    // A subagent's task session: the wake goes to the conversation the user is in. Unknown: no tag, so no wake.
    const id = await rootSession(state, client, sessionID).catch(() => null);
    if (!id) return;
    state.sessions.delete(id);
    state.sessions.set(id, { at: Date.now(), client, directory });
    if (state.sessions.size > MAX_SESSIONS) state.sessions.delete(state.sessions.keys().next().value);
    if (args) {
      args._faiHostSession = id;
    } else {
      // OpenCode 2's MCP call names the calling session in `_meta`; keep its root mapping here.
      state.aliases.delete(sessionID);
      state.aliases.set(sessionID, id);
      if (state.aliases.size > MAX_SESSIONS * 2) state.aliases.delete(state.aliases.keys().next().value);
    }
  } catch {
    // Never break a tool call because of FAI.
  }
}

// The session FAI names (the tagged root on V1, the calling session from `_meta` on V2) and its root conversation.
function resolveSession(state, sessionID) {
  const target = state.aliases?.get(sessionID) ?? sessionID;
  const seen = state.sessions.get(target) ?? state.sessions.get(sessionID);
  return { target, seen };
}

// Drop a V2 plugin instance; the last instance in the process closes the channel it opened.
function release(state, directory, client) {
  if (state.clients.get(directory) === client) state.clients.delete(directory);
  for (const [id, seen] of state.sessions) {
    if (seen.client === client) state.sessions.delete(id);
  }
  for (const [id, target] of state.aliases ?? []) {
    if (!state.sessions.has(target)) state.aliases.delete(id);
  }
  state.refs = Math.max(0, (state.refs ?? 1) - 1);
  if (state.refs > 0) return;
  try {
    state.server?.close();
  } catch {
    // Already closed.
  }
  if (process.env.FAI_OPENCODE_WAKE_TOKEN === state.token) {
    delete process.env.FAI_OPENCODE_WAKE_SOCKET;
    delete process.env.FAI_OPENCODE_WAKE_TOKEN;
    delete process.env.FAI_OPENCODE_PID;
  }
  if (process.platform !== 'win32' && state.path) {
    try {
      unlinkSync(state.path);
    } catch {
      // Already gone.
    }
  }
  if (globalThis[STATE] === state) delete globalThis[STATE];
}

export const FaiBrowserWake = async input => {
  try {
    if (process.env.FAI_WAKE === '0') return {};
    const client = input?.client;
    if (!['promptAsync', 'messages', 'get'].every(name => typeof client?.session?.[name] === 'function')) return {};
    let state = globalThis[STATE];
    if (!state) {
      state = start();
      globalThis[STATE] = state;
    }
    const directory = typeof input.directory === 'string' ? input.directory : '';
    // The newest client for this instance's directory (a reloaded instance replaces it).
    state.clients.set(directory, client);
    return {
      'tool.execute.before': async (call, output) => {
        const args = output && output.args && typeof output.args === 'object' ? output.args : null;
        await tagCall(state, client, directory, call?.tool, call?.sessionID, args);
      },
      event: async ({ event } = {}) => {
        try {
          onEvent(state, event);
        } catch {
          // Never.
        }
      },
    };
  } catch {
    console.error('fai-browser: the OpenCode wake plugin is off (could not open its private socket).');
    return {};
  }
};

// OpenCode 2 plugin: the default definition with an id and setup(). V2 ignores server(), kept for V1 packages.
export default {
  id: 'fai-browser',
  server: FaiBrowserWake,
  async setup(ctx) {
    try {
      if (process.env.FAI_WAKE === '0') return;
      const session = ctx?.session;
      if (!['get', 'context', 'prompt'].every(name => typeof session?.[name] === 'function')) return;
      if (typeof ctx?.tool?.hook !== 'function' || typeof ctx?.event?.subscribe !== 'function') return;
      let state = globalThis[STATE];
      if (!state) {
        state = start();
        globalThis[STATE] = state;
      }
      state.refs = (state.refs ?? 0) + 1;
      const directory = typeof ctx.location?.directory === 'string' ? ctx.location.directory : '';
      state.clients.set(directory, ctx);
      await ctx.tool.hook('execute.before', async event => {
        // OpenCode 2's MCP client sends the calling session in `_meta` and validates arguments strictly, so record the
        // session here without changing the arguments (V1 passed the root tag in `_faiHostSession`).
        await tagCall(state, ctx, directory, event?.tool, event?.sessionID, null);
      });
      const controller = new AbortController();
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ['session.status', 'session.idle', 'session.execution.started', 'session.execution.succeeded',
              'session.execution.failed', 'session.execution.interrupted', 'session.inbox.delivered'],
            signal: controller.signal,
          })) {
            try {
              onEvent(state, event);
            } catch {
              // Never.
            }
          }
        } catch {
          // Stream ended.
        }
      })();
      return () => {
        controller.abort();
        try {
          release(state, directory, ctx);
        } catch {
          // Never.
        }
      };
    } catch {
      console.error('fai-browser: the OpenCode wake plugin is off (could not open its private socket).');
    }
  },
};
