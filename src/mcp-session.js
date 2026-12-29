// The MCP server's entry in the daemon's agent-session registry (src/sessions.js) and its wake channel: register after
// initialize, hold one long-poll for wakes (the heartbeat), write each wake to the host's own channel (src/wake.js),
// report the outcome, and unregister when stdio closes. While the FAI chat panel watches this session, the poll also
// asks it to read its own host's conversation (src/chat.js) and post what is new back to the daemon (spec #80).
//
// It never starts a daemon and never stops one: it connects with `autoStart: false, takeover: false`, so a newer
// daemon (after an update) is left alone; on a version mismatch it waits until this server's own tool call has
// connected (kick). Before it sends anything that matters it checks that the daemon holds the client token (a proof
// in the health answer), so a process squatting on the port gets no registration and cannot inject wakes. When the
// daemon dropped it (it stopped polling for a while), it registers again with its old id and key, and its requests
// and invites move to the new id.
import { createHmac, randomBytes } from 'node:crypto';
import { httpJson } from './client.js';
import { createChatReader, fitPost } from './chat.js';
import { TURN_TOKEN_ENV } from './chat-providers.js';
import {
  claudeSocket, codexSupportsQueue, codexThreadId, deliverWake, hostSessionId, opencodeChannel, opencodeSessionId,
  opencodeVersionOk, piSocket, repoName, wakeCapability, wakeReason, wakeText,
} from './wake.js';

const POLL_MS = 25_000;
const BACKOFF_MIN_MS = 2_000;
const BACKOFF_MAX_MS = 30_000;
const STOP_TIMEOUT_MS = 2_000;
// Wakes this server acts on: each id once (the last 256 remembered), at most 4 from one poll and 12 a minute.
const HANDLED_KEEP = 256;
const WAKES_PER_POLL = 4;
const WAKES_PER_MINUTE = 12;
// OpenCode: one MCP server serves every session of its OpenCode. An invite (addressed to this server, not a session)
// goes to the one session that used FAI within this window; with two or more it is not delivered (the copy line).
export const OPENCODE_RECENT_MS = 10 * 60_000;
const OPENCODE_KEEP = 64;

export class AgentSession {
  /**
   * `connect(options)`: FaiBrowserClient.connect (called with autoStart and takeover false). `host`: claude, codex,
   * opencode, pi or unknown (src/wake.js detectHost).
   * `waiting(wake)`: true when this server already showed the agent what the wake is about (a call waiting on that
   * request, or one that saw it become active). `deliver`: the delivery function (tests); `onOutcome(wake, outcome)`: told how each wake went (the server stops
   * promising wakes after a failure); `pollMs`, `backoffMs`, `ppid`: test overrides. OpenCode: `clientVersion` (from
   * initialize, the plugin's version gate) and `opencodeOwnerOf(requestId)` (the OpenCode session whose call created or
   * joined that request, or null). `chatReader`: the conversation reader (tests; src/chat.js createChatReader).
   */
  constructor({ env, home, connect, clientName, host, log = () => {}, waiting = () => false,
    onOutcome = () => {}, clientVersion = null, clientInfo = null, opencodeOwnerOf = () => null, now = Date.now,
    deliver = deliverWake, pollMs = POLL_MS, backoffMs = BACKOFF_MIN_MS, cwd = process.cwd(), pid = process.pid,
    ppid = undefined, chatReader = null }) {
    this.env = env;
    this.home = home;
    this.connect = connect;
    this.clientName = clientName;
    this.clientInfo = clientInfo;
    this.host = host;
    this.log = log;
    this.waiting = waiting;
    this.onOutcome = onOutcome;
    this.deliver = deliver;
    this.pollMs = pollMs;
    this.backoffMinMs = backoffMs;
    this.repo = repoName(env, cwd);
    this.pid = pid;
    // A test's fixed parent pid; otherwise read live, so a server orphaned by its Claude Code (reparented) fails closed.
    this.ppidOverride = ppid;
    this.startedAt = new Date().toISOString();
    this.threadId = null;
    this.hostSessionId = hostSessionId(host, env);
    this.codexReady = false;
    this.opencodeVersion = host === 'opencode' && opencodeVersionOk({ version: clientVersion });
    this.opencodeOwnerOf = opencodeOwnerOf;
    // OpenCode sessions that tagged a FAI call (id -> last time), newest last.
    this.opencodeSessions = new Map();
    this.now = now;
    this.sessionId = null;
    this.key = null;
    // The id and key the daemon dropped (it stopped seeing polls): sent once on the next registration.
    this.previous = null;
    this.client = null;
    this.stopped = false;
    this.abort = new AbortController();
    this.nap = null;
    this.lastToolCallAt = null;
    this.sentToolCallAt = null;
    this.pendingUpdate = null;
    this.loop = null;
    this.deliveries = new Set();
    this.disabled = false;
    // Waiting for this server's own tool call after a version mismatch (no polling, no registration until then).
    this.held = false;
    this.registered = [];
    this.handled = new Set();
    this.recentWakes = [];
    // The chat panel's reader of this host's own conversation, and whether a read is running (one at a time).
    this.chatVersion = clientInfo?.version ?? clientVersion;
    this.chatReader = chatReader ?? createChatReader({ host, env, version: this.chatVersion,
      opencode: () => opencodeChannel(this.env, { ppid: this.ppid }) });
    this.chatReading = false;
    // A FAI chat turn's token (spec #84): presented once, at the first registration, to a daemon that proved itself.
    // Accepted, this session belongs to the daemon's chat and its wakes are that chat's new turns (fai-chat).
    const token = env?.[TURN_TOKEN_ENV];
    this.chatToken = typeof token === 'string' && token ? token : null;
    this.chatBound = false;
  }

  get ppid() {
    return this.ppidOverride ?? process.ppid;
  }

  /** claude-socket, codex-queue, opencode-plugin, pi-socket or none, from the host, its environment and what is known so far. */
  get capability() {
    return wakeCapability(this.wakeOptions());
  }

  get wakeReason() {
    return wakeReason(this.wakeOptions());
  }

  wakeOptions() {
    return { host: this.host, env: this.env, threadId: this.threadId, codexReady: this.codexReady,
      ppid: this.ppid, clientInfo: this.clientInfo, opencodeSession: this.hostSessionId, opencodeVersion: this.opencodeVersion,
      chatBound: this.chatBound };
  }

  /**
   * The OpenCode session an invite goes to: the newest one that called a FAI tool, unless two or more did within
   * OPENCODE_RECENT_MS (null: the user pastes the copy line into the one they mean).
   */
  opencodeInviteTarget() {
    const since = this.now() - OPENCODE_RECENT_MS;
    const recent = [...this.opencodeSessions.values()].filter(at => at >= since).length;
    return recent > 1 ? null : opencodeSessionId(this.hostSessionId);
  }

  /** The X-Fai-Session value once registered, else null. */
  auth() {
    return this.sessionId && this.key ? `${this.sessionId}:${this.key}` : null;
  }

  view() {
    const note = this.chatBound ? null : this.host === 'claude' && !claudeSocket(this.env, { ppid: this.ppid, clientInfo: this.clientInfo })
      ? 'no messaging socket of its own (Claude Code 2.1.224+, not --bare, the MCP server started by Claude Code itself)'
      : this.host === 'opencode' && (!this.opencodeVersion || !opencodeChannel(this.env, { ppid: this.ppid }))
        ? 'no FAI plugin channel (install --host opencode, OpenCode 1.19+, not --pure, the MCP server started by OpenCode itself)'
        : this.host === 'pi' && !piSocket(this.env, { ppid: this.ppid })
          ? 'no wake channel (install --host pi; an mcp.json fai-browser entry overrides the extension)'
          : this.held ? 'waiting: the daemon runs another version' : null;
    return { sessionId: this.sessionId, host: this.host, repo: this.repo, wake: this.capability,
      wakeReason: this.wakeReason, ...(note ? { note } : {}) };
  }

  start() {
    if (this.loop || this.stopped) return this.loop;
    this.loop = this.run().catch(error => this.log(`agent session loop ended: ${error?.message ?? error}`));
    return this.loop;
  }

  /** Cut a backoff or a version hold short: this server's own call just reached the daemon (it may be a new one). */
  kick() {
    this.held = false;
    this.nap?.abort();
  }

  /**
   * Resolves once registered (true), or false after `ms` or when the registry is off. A server about to create a
   * request or join an invite waits here, so the daemon records this session as the owner.
   */
  async ready(ms = 3_000) {
    if (this.sessionId) return true;
    if (this.disabled || this.stopped) return false;
    this.kick();
    const deadline = Date.now() + ms;
    while (!this.sessionId && !this.disabled && !this.stopped && Date.now() < deadline) await sleep(25);
    return Boolean(this.sessionId);
  }

  /**
   * A tool call arrived (its _meta, and the OpenCode session FAI's plugin tagged it with): the last activity, a Codex
   * thread id the first time one is named, and for OpenCode the calling session (the newest is the session id reported).
   */
  noteToolCall(meta, { opencodeSession = null } = {}) {
    this.lastToolCallAt = new Date().toISOString();
    if (this.host === 'opencode') {
      const id = opencodeSessionId(opencodeSession);
      if (!id) return;
      this.opencodeSessions.delete(id);
      this.opencodeSessions.set(id, this.now());
      if (this.opencodeSessions.size > OPENCODE_KEEP) this.opencodeSessions.delete(this.opencodeSessions.keys().next().value);
      if (this.hostSessionId !== id) {
        this.hostSessionId = id;
        this.pushUpdate();
      }
      return;
    }
    if (this.host !== 'codex' || this.threadId) return;
    const threadId = codexThreadId(meta);
    if (!threadId) return;
    this.threadId = threadId;
    this.hostSessionId = threadId;
    codexSupportsQueue(this.env).then(ready => {
      this.codexReady = ready;
      this.pushUpdate();
    }, () => {});
  }

  // Send the thread id and the capability now (not at the next poll), so an invite right after works.
  pushUpdate() {
    if (!this.sessionId || !this.client || this.stopped) return;
    const body = { hostSessionId: this.hostSessionId ?? undefined, wake: this.capability, wakeReason: this.wakeReason };
    this.pendingUpdate = this.client.request('POST', `/v1/sessions/${encodeURIComponent(this.sessionId)}/update`,
      withoutUndefined(body), { timeoutMs: 5_000 }).catch(() => null);
  }

  async ensureClient() {
    if (this.client) return this.client;
    // Never starts a daemon, never stops one of another version (`version_mismatch` instead).
    const client = await this.connect({ home: this.home, env: this.env, autoStart: false, takeover: false,
      clientName: this.clientName });
    // Every new connection proves the daemon holds the client token before the token or the session key is sent to it.
    await this.verifyDaemon(client);
    client.sessionAuth = () => this.auth();
    this.client = client;
    return client;
  }

  /** The daemon on this port holds the client token: its health answer carries the HMAC of a fresh nonce. */
  async verifyDaemon(client) {
    const challenge = randomBytes(18).toString('base64url');
    // No token on this request: a squatter learns nothing from it.
    const { status, body } = await httpJson({ port: client.port, method: 'GET', path: `/v1/health?challenge=${challenge}`,
      timeoutMs: 3_000 });
    const expected = createHmac('sha256', client.token).update(`fai-health:${client.port}:${challenge}`).digest('hex');
    if (status !== 200 || body?.proof !== expected) {
      const error = new Error('The FAI Browser daemon on this port did not prove it holds the client token');
      error.code = body?.service === 'fai-browser' && body?.proof === undefined ? 'no_proof' : 'unproven';
      throw error;
    }
  }

  async register() {
    if (!this.registration) {
      this.registration = this.registerSession().finally(() => { this.registration = null; });
    }
    return this.registration;
  }

  // A retried create must have an owner before it reaches the daemon, not after its approval arrives.
  async reconnectForRequest(client, signal) {
    if (this.disabled || this.stopped) return;
    await this.registration?.catch(() => {});
    await this.verifyDaemon(client);
    this.client = client;
    const id = this.sessionId;
    if (id) {
      try {
        await client.request('POST', `/v1/sessions/${encodeURIComponent(id)}/update`, {}, { timeoutMs: 5_000, signal });
        return;
      } catch (error) {
        if (error?.code !== 'unknown_session') throw error;
        if (this.sessionId === id) this.forget({ keepPrevious: true });
      }
    }
    await this.register();
  }

  async registerSession() {
    const client = await this.ensureClient();
    const response = await client.request('POST', '/v1/sessions', withoutUndefined({
      host: this.host,
      hostSessionId: this.hostSessionId ?? undefined,
      repo: this.repo,
      pid: this.pid,
      startedAt: this.startedAt,
      wake: this.capability,
      wakeReason: this.wakeReason,
      client: this.clientName,
      previous: this.previous ?? undefined,
      chatTurnToken: this.chatToken ?? undefined,
    }), { timeoutMs: 5_000, signal: this.abort.signal });
    if (typeof response?.sessionId !== 'string' || typeof response?.key !== 'string') throw new Error('The daemon registered no session');
    if (this.chatToken) {
      // Single use: a re-registration as itself (`previous`) keeps the chat on the daemon's side.
      this.chatToken = null;
      this.chatBound = response.chat === true;
    }
    this.sessionId = response.sessionId;
    this.key = response.key;
    this.previous = null;
    this.sentToolCallAt = null;
    this.registered.push(this.sessionId);
    this.log(`registered agent session ${this.sessionId} (${this.host}, wake ${this.capability})`);
  }

  // Forget the connection, keep the session: the next round connects and verifies the daemon again; if it no longer
  // knows this session (a restart), the poll's unknown_session registers again.
  dropClient() {
    this.client = null;
  }

  forget({ keepPrevious = false } = {}) {
    if (keepPrevious && this.sessionId && this.key) this.previous = { sessionId: this.sessionId, key: this.key };
    this.sessionId = null;
    this.key = null;
  }

  async run() {
    let backoff = this.backoffMinMs;
    while (!this.stopped) {
      if (this.held) {
        // A daemon of another version answers: wait for this server's own call (which may replace it), no timer.
        await this.rest(null);
        continue;
      }
      let pollingSession = null;
      try {
        await this.ensureClient();
        if (!this.sessionId) await this.register();
        const body = { maxMs: this.pollMs, wake: this.capability, wakeReason: this.wakeReason };
        if (this.lastToolCallAt && this.lastToolCallAt !== this.sentToolCallAt) body.lastToolCallAt = this.lastToolCallAt;
        if (this.hostSessionId) body.hostSessionId = this.hostSessionId;
        pollingSession = this.sessionId;
        const response = await this.client.request('POST', `/v1/sessions/${encodeURIComponent(pollingSession)}/poll`, body,
          { timeoutMs: this.pollMs + 10_000, signal: this.abort.signal });
        this.sentToolCallAt = body.lastToolCallAt ?? this.sentToolCallAt;
        backoff = this.backoffMinMs;
        // New wakes only, at most WAKES_PER_POLL of them (the daemon hands out no more); any extra is reported as
        // rate_limited at once, so the daemon and the popup show the copy line instead of waiting for nothing.
        const wakes = (Array.isArray(response?.wakes) ? response.wakes : [])
          .filter(wake => typeof wake?.wakeId === 'string' && !this.handled.has(wake.wakeId));
        for (const wake of wakes.slice(0, WAKES_PER_POLL)) this.handle(wake);
        for (const wake of wakes.slice(WAKES_PER_POLL)) this.refuse(wake, 'More wakes in one poll than FAI takes.');
        if (response?.chatRead && typeof response.chatRead === 'object') this.readChat(response.chatRead.cursor);
        if (response?.closed) {
          // The daemon is shutting down: whatever answers on this port next proves itself before it gets anything.
          this.dropClient();
          await this.rest(backoff);
        }
      } catch (error) {
        if (this.stopped) break;
        if (error?.code === 'version_mismatch') {
          this.log('the FAI Browser daemon runs another version: the agent session waits for this server\'s next call');
          this.client = null;
          this.forget();
          this.held = true;
          continue;
        }
        if (error?.code === 'chat_token_refused') {
          // The daemon did not start this turn, or its turn has ended: no session, no wakes (fails closed).
          this.log('the FAI chat turn token was refused; invites and wakes are off');
          this.chatToken = null;
          this.disabled = true;
          break;
        }
        if (error?.status === 404 && error.code === 'unknown_session') {
          if (pollingSession && pollingSession !== this.sessionId) continue;
          // Dropped (no poll for a while) or a restarted daemon: register again at once, as itself if it can.
          this.forget({ keepPrevious: true });
          continue;
        }
        if (error?.code === 'no_proof' || error?.status === 404 || error?.status === 400) {
          // An older daemon without the registry (or one that refuses our fields): no invites or wakes here.
          this.log(`agent session registry unavailable (${error.code ?? error.status}); invites and wakes are off`);
          this.disabled = true;
          break;
        }
        if (error?.code === 'unproven' || error?.status === 401) {
          // A new daemon (another token or port), or something else on the port: connect again later. The old id and key
          // go along only to a daemon that proved itself, and take over only for this same process.
          this.client = null;
          this.forget({ keepPrevious: true });
        } else {
          // Shutting down (503), any other server error, a transport error, a timeout: the next round connects and
          // proves the daemon again before it sends the token or the session key anywhere.
          this.dropClient();
        }
        await this.rest(backoff);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  // Sleep `ms` (null: until kicked or stopped).
  rest(ms) {
    this.nap = new AbortController();
    const signals = [this.abort.signal, this.nap.signal];
    return new Promise(resolveRest => {
      const timer = ms === null ? null : setTimeout(done, ms);
      timer?.unref?.();
      function done() {
        clearTimeout(timer);
        for (const signal of signals) signal.removeEventListener('abort', done);
        resolveRest();
      }
      for (const signal of signals) signal.addEventListener('abort', done, { once: true });
      if (signals.some(signal => signal.aborted)) done();
    });
  }

  /** Deliver one wake to this session's own host (never another one's) and report how it went. */
  handle(wake) {
    if (!wake || typeof wake.wakeId !== 'string') return;
    // Each wake once; and never a flood, whatever a daemon (or something posing as one) sends.
    if (this.handled.has(wake.wakeId)) return;
    this.handled.add(wake.wakeId);
    if (this.handled.size > HANDLED_KEEP) this.handled.delete(this.handled.values().next().value);
    const now = Date.now();
    this.recentWakes = this.recentWakes.filter(at => now - at < 60_000);
    if (this.recentWakes.length >= WAKES_PER_MINUTE) {
      this.log('wake dropped: more than 12 a minute');
      this.refuse(wake, 'More than 12 wakes a minute.', { marked: true });
      return;
    }
    this.recentWakes.push(now);
    const sessionId = this.sessionId;
    const client = this.client;
    const task = (async () => {
      let outcome;
      // A tab approval, resume or declined ask a call already saw needs no wake. An action or bundle decision is never
      // skipped here: the daemon queues one only when no call waited for it, and only once per approval.
      if (['approved', 'resume', 'ask_declined'].includes(wake.kind) && this.waiting(wake)) {
        outcome = { outcome: 'skipped' };
      } else {
        const text = wakeText({ kind: wake.kind, inviteId: wake.inviteId, requestId: wake.requestId, level: wake.level,
          userText: wake.userText, host: this.host, actionId: wake.actionId, revision: wake.revision, items: wake.items });
        const capability = this.capability;
        // OpenCode: Approve and Resume go to the session whose call made (or joined) that request, never a guess; an
        // invite or a chat message to the only session that used FAI lately (the one the chat panel reads).
        const toRecent = wake.kind === 'invite' || wake.kind === 'chat';
        const opencodeSession = capability !== 'opencode-plugin' ? null
          : toRecent ? this.opencodeInviteTarget() : this.opencodeOwnerOf(wake.requestId) ?? null;
        let confirm;
        const confirmation = new Promise(resolve => { confirm = resolve; });
        const delivered = capability === 'opencode-plugin' && !opencodeSession
          ? (toRecent
            ? { ok: false, code: 'ambiguous_session', message: wake.kind === 'chat'
              ? 'Several OpenCode sessions use FAI here: FAI cannot tell which one the message is for'
              : 'Several OpenCode sessions use FAI here: paste the line into the one you mean' }
            : { ok: false, code: 'unknown_session', message: 'No OpenCode session of this server made this request' })
          : await this.deliver({ capability, text, env: this.env, threadId: this.threadId, opencodeSession,
            ppid: this.ppid, clientInfo: this.clientInfo, onConfirmed: confirm });
        outcome = delivered.ok ? { outcome: 'delivered', ...(delivered.reply ? { message: delivered.reply } : {}) }
          : { outcome: 'failed', code: delivered.code ?? 'wake_failed', message: delivered.message ?? 'The wake failed.' };
        if (delivered.reply === 'handed') outcome.confirmation = confirmation;
        this.log(`wake ${wake.kind} ${outcome.outcome}${delivered.ok ? '' : ` (${outcome.code})`}`);
      }
      const confirmation = outcome.confirmation;
      delete outcome.confirmation;
      this.onOutcome(wake, outcome);
      // Reported to the daemon that handed it out, and only while that connection is still the current, verified one:
      // after a shutdown something else may hold the port by now (the daemon then fails the wake as no_report).
      if (client && sessionId && this.client === client) {
        await client.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/wakes/${encodeURIComponent(wake.wakeId)}`,
          outcome, { timeoutMs: 5_000 }).catch(() => null);
        if (confirmation && await confirmation === 'turn' && this.client === client) {
          await client.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/wakes/${encodeURIComponent(wake.wakeId)}`,
            { outcome: 'delivered', message: 'turn' }, { timeoutMs: 5_000 }).catch(() => null);
        }
      }
    })().catch(error => this.log(`wake failed: ${error?.message ?? error}`));
    this.deliveries.add(task);
    task.finally(() => this.deliveries.delete(task));
  }

  /**
   * The host session the chat panel reads and writes: Claude Code's own session, the Codex thread of this server's
   * calls, or the only OpenCode session that used FAI lately (with several, none: `ambiguous`).
   */
  chatTarget() {
    if (this.host === 'codex') return { target: this.threadId };
    if (this.host !== 'opencode') return { target: this.hostSessionId };
    const target = this.opencodeInviteTarget();
    return target || !this.hostSessionId ? { target } : { target: null, ambiguous: true };
  }

  /**
   * Read what is new in this host's conversation after `cursor` and post it to the daemon, which asked for it on the
   * poll because a panel watches. One read at a time; nothing about the conversation is logged.
   */
  readChat(cursor) {
    if (this.chatReading || this.stopped) return;
    this.chatReading = true;
    const sessionId = this.sessionId;
    const client = this.client;
    const task = (async () => {
      const { target, ambiguous } = this.chatTarget();
      const read = ambiguous ? { error: { code: 'ambiguous_session', version: '' } }
        : await this.chatReader.read({ target, cursor: typeof cursor === 'string' ? cursor : null });
      const body = read.error ? { error: { code: read.error.code, version: read.error.version } }
        : { messages: fitPost(read.messages), busy: read.busy, cursor: read.cursor };
      // Posted only over the connection the read was asked on (a daemon that proved it holds the client token).
      if (!client || !sessionId || this.client !== client) return;
      const path = `/v1/sessions/${encodeURIComponent(sessionId)}/chat`;
      const refused = await client.request('POST', path, body, { timeoutMs: 5_000 })
        .then(() => false, error => error?.status >= 400 && error.status !== 409);
      // The daemon refused what was read (too large, not understood): the panel shows the cannot-read line, not an
      // empty conversation that looks readable.
      if (refused && !read.error) {
        await client.request('POST', path, { error: { code: 'unreadable', version: this.chatVersion ?? undefined } },
          { timeoutMs: 5_000 }).catch(() => null);
      }
    })().catch(() => this.log('chat read failed')).finally(() => {
      this.chatReading = false;
    });
    this.deliveries.add(task);
    task.finally(() => this.deliveries.delete(task));
  }

  /** Fail a wake at once without acting on it (`rate_limited`), reported only over the current connection. */
  refuse(wake, message, { marked = false } = {}) {
    if (!marked) {
      this.handled.add(wake.wakeId);
      if (this.handled.size > HANDLED_KEEP) this.handled.delete(this.handled.values().next().value);
    }
    const outcome = { outcome: 'failed', code: 'rate_limited', message };
    this.onOutcome(wake, outcome);
    const client = this.client;
    if (!client || !this.sessionId) return;
    client.request('POST', `/v1/sessions/${encodeURIComponent(this.sessionId)}/wakes/${encodeURIComponent(wake.wakeId)}`,
      outcome, { timeoutMs: 5_000 }).catch(() => null);
  }

  /** stdio closed: stop polling and leave the registry (bounded; a gone daemon drops the entry by pid anyway). */
  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort(new Error('closing'));
    const client = this.client;
    const sessionId = this.sessionId;
    await Promise.race([Promise.allSettled([...this.deliveries]), sleep(STOP_TIMEOUT_MS)]);
    if (client && sessionId) {
      await client.request('DELETE', `/v1/sessions/${encodeURIComponent(sessionId)}`, {},
        { timeoutMs: STOP_TIMEOUT_MS }).catch(() => null);
    }
    await this.loop?.catch?.(() => {});
  }
}

function withoutUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

function sleep(ms) {
  return new Promise(resolveSleep => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}
