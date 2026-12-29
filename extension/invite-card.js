// "Invite agent" in the toolbar popup (docs/REFERENCE.md "Invites and wakes"): the user is on a tab they already have
// open and invites a connected coding agent to work in it. One tap with one live agent session, one tap on its row
// with several, and a copy line ("Tell your agent: join FAI invite inv-…") when the agent cannot be woken. The level
// is chosen directly with Use or Act; testing is available only on a listed test site. The
// optional "What should it do?" text is the user's own words: it comes only from this input.
// Everything the daemon reports (host, repo name, ids, errors) is rendered with textContent only.
import { askSiteAccess, element, pressGuard, TESTING_WARNING } from './ui.js';
import { approvalTabMode, AUTOMATIC_POPUPS_POLICY, AUTOMATIC_POPUPS_TEXT } from './permissions.js';

export const HOST_NAMES = Object.freeze({ claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', pi: 'pi', unknown: 'Agent' });
export const WAKE_REASON_TEXT = Object.freeze({
  ok: 'FAI can wake this agent.',
  wakes_off: 'Automatic wakes are turned off (FAI_WAKE=0).',
  claude_no_messaging: 'Start a Claude Code session with messaging enabled so FAI can wake it.',
  claude_channel_unbound: 'Let Claude Code start FAI directly so FAI can wake this session.',
  codex_not_found: 'Install the Codex command so FAI can wake Codex (ask your agent to help).',
  codex_no_thread: 'Ask Codex to run any FAI command so FAI knows which conversation to wake.',
  codex_no_queue: 'Update the Codex command to a version with queue support so FAI can wake it.',
  opencode_no_plugin: 'Install the FAI OpenCode plugin and run any FAI command so FAI can wake this session.',
  opencode_version: 'Use OpenCode 1.19 or later (2.x included) so FAI can wake it.',
  opencode_channel_unbound: 'Let OpenCode start FAI directly so FAI can wake this session.',
  pi_no_extension: 'Install the FAI pi extension (install --host pi), then restart pi or run /reload.',
  pi_channel_unbound: 'Let pi start FAI directly through its FAI extension so FAI can wake this session.',
  pi_windows: 'Automatic pi wakes are supported on Linux and macOS; paste the invite line on Windows.',
  unknown_host: 'FAI cannot wake this agent host; paste the invite line into your agent.',
});
export const INVITE_LEVELS = Object.freeze([
  { level: 'read-only', name: 'Use' },
  { level: 'full', name: 'Act' },
]);
// No persisted action preselection: Use is always read-only.
export const DEFAULT_INVITE_LEVEL = 'read-only';
const LEVEL_NAMES = { 'read-only': 'Use', reversible: 'Act', interactive: 'Act', full: 'Act', testing: 'Test site' };
const LIVE_INVITE = new Set(['open', 'joined']);

/** "Claude Code · fai-browser" for a session view. */
export function agentLabel(agent) {
  return `${HOST_NAMES[agent?.host] ?? 'Agent'} · ${String(agent?.repo ?? 'unknown')}`;
}

/** The text the user copies when the agent cannot be woken. */
export function joinLine(inviteId) {
  return `join FAI invite ${inviteId}`;
}

function since(at) {
  const ms = Date.now() - Date.parse(at ?? '');
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 60_000) return 'active just now';
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `active ${minutes} min ago` : `active ${Math.round(minutes / 60)} h ago`;
}

/**
 * What the invite's wake did, in a line, and whether the copy fallback is needed (true; `soft` after a sent wake). `invite` is the request view's
 * `invite` ({state, wake: {state, error}, session, joinedBy}).
 */
export function wakeLine(invite, waitingSince = Date.parse(invite?.createdAt ?? '')) {
  const who = invite?.session ? agentLabel(invite.session) : 'your agent';
  if (invite?.state === 'joined') {
    return { text: `${invite.joinedBy ? agentLabel(invite.joinedBy) : 'The agent'} joined this tab.`, fallback: false };
  }
  const wake = invite?.wake?.state ?? 'none';
  const slow = Number.isFinite(waitingSince) && Date.now() - waitingSince >= 10_000;
  if (['queued', 'sent', 'delivered', 'skipped'].includes(wake) && slow) {
    return { text: `Still waiting for ${who}. No agent has joined after 10 seconds.`, fallback: true };
  }
  if (wake === 'queued') return { text: `Waiting for ${who}. Wake queued; no agent has joined yet.`, fallback: false };
  if (wake === 'sent') return { text: `Waiting for ${who}. Wake sent; no agent has joined yet.`, fallback: false };
  // "Sent", not "received": Claude Code's socket answers nothing, not even to a refused or held message (checked on
  // 2.1.319), so a delivered wake only means the message was written. The copy line stays one tap away.
  if (wake === 'delivered' && invite.wake.detail === 'handed') {
    return { text: `Waiting for ${who}. Pi has the input; its turn is not confirmed yet.`, fallback: 'soft' };
  }
  if (wake === 'delivered' || wake === 'skipped') return { text: `Waiting for ${who}. Wake sent; no agent has joined yet.`, fallback: 'soft' };
  if (wake === 'failed') {
    const why = invite.wake.error?.message ? ` (${String(invite.wake.error.message).slice(0, 120)})` : '';
    return { text: `Could not wake ${who}${why}.`, fallback: true };
  }
  return { text: invite?.session ? `${who} cannot be woken by FAI.` : 'Invite ready.', fallback: true };
}

/**
 * Mounts the invite section in `root`. `context()` returns the popup's current view: {connected, currentOrigin,
 * currentTabId, windowMode, testingOrigins, session, requests, here(request)}. `onState(state)` applies a worker
 * reply; `say(text)` writes the popup's status line.
 */
export function mountInvite({ root, context, onState, say }) {
  let agents = null;
  let refreshing = false;
  let lastAgent = null;
  let focusedOnce = false;
  const waitingSince = new Map();
  const holdRender = pressGuard(root);
  chrome.storage.local.get(['lastInvitedAgent']).then(saved => {
    const item = saved.lastInvitedAgent;
    if (item && ['sessionId', 'host', 'repo'].every(key => typeof item[key] === 'string')) lastAgent = item;
    render();
  }, () => {});
  let testing = false;
  let busy = false;
  let copiedFor = null;
  const text = element('input', 'invite-text');
  text.type = 'text';
  text.maxLength = 500;
  text.placeholder = 'What should it do? (optional)';
  text.setAttribute('aria-label', 'What should the agent do? Optional; your own words go to the agent.');
  text.spellcheck = true;

  function refresh() {
    if (context().windowMode || refreshing) return Promise.resolve();
    refreshing = true;
    return chrome.runtime.sendMessage({ type: 'agents' }).then(reply => {
      if (reply && !reply.error) agents = Array.isArray(reply.agents?.sessions) ? reply.agents.sessions : [];
      render();
    }, () => {}).finally(() => { refreshing = false; });
  }

  // The click: the browser's own site-access prompt first, synchronously inside the gesture (Firefox needs the exact
  // origin; Chromium's toolbar popup already holds activeTab on this tab), then the worker binds the tab.
  function invite(agent, chosen) {
    const ctx = context();
    if (busy || agents === null || !ctx.currentOrigin) return;
    // The explicit button is the grant; remembered invite levels never choose it.
    if (chosen === 'full' && testing && (ctx.testingOrigins ?? []).includes(ctx.currentOrigin)) chosen = 'testing';
    const asked = askSiteAccess(null, { origins: [ctx.currentOrigin], tabMode: approvalTabMode(chosen), level: chosen,
      invite: { sessionId: agent?.sessionId ?? null, level: chosen, automaticPopups: AUTOMATIC_POPUPS_POLICY,
        text: text.value.trim(), tabId: ctx.currentTabId, origin: ctx.currentOrigin } });
    busy = true;
    render();
    say(agent ? `Inviting ${agentLabel(agent)}…` : 'Creating the invite…');
    asked.reply.then(reply => {
      if (reply?.error) throw new Error(reply.error);
      if (agent) {
        lastAgent = { sessionId: agent.sessionId, host: agent.host, repo: agent.repo };
        chrome.storage.local.set({ lastInvitedAgent: lastAgent }).catch(() => {});
      }
      text.value = '';
      say('');
      onState(reply);
    }).catch(error => say(error.message)).finally(() => {
      busy = false;
      render();
    });
  }

  function cancel(request) {
    busy = true;
    render();
    chrome.runtime.sendMessage({ type: 'invite_cancel', inviteId: request.invite.inviteId, requestId: request.requestId })
      .then(reply => {
        if (reply?.error) throw new Error(reply.error);
        say('Invite cancelled.');
        onState(reply);
      }).catch(error => say(error.message)).finally(() => {
        busy = false;
        render();
      });
  }

  function copy(inviteId, button) {
    const line = joinLine(inviteId);
    Promise.resolve(navigator.clipboard?.writeText?.(line)).then(() => {
      copiedFor = inviteId;
      button.textContent = 'Copied';
    }, () => {
      button.textContent = 'Select and copy';
    });
  }

  function statusCard(request) {
    const invite = request.invite;
    const card = element('article', 'request-card invite-status');
    card.dataset.requestId = request.requestId;
    card.dataset.state = invite.state === 'joined' ? 'active' : 'invited';
    const top = element('div', 'card-topline');
    // A FAI chat's automatic invite has no level of its own (spec #84): the level the user approved, else none.
    const level = invite.level ?? request.mode;
    top.append(element('span', 'card-label', invite.state === 'joined' ? 'INVITED AGENT' : 'INVITE'),
      element('span', 'request-age', level ? LEVEL_NAMES[level] ?? String(level) : ''));
    card.append(top);
    card.append(element('p', 'invite-where', `${invite.origin}${request.state === 'paused' ? ' · paused' : ''}`));
    if (!waitingSince.has(invite.inviteId)) waitingSince.set(invite.inviteId, Date.now());
    const { text: line, fallback } = wakeLine(invite, Number.isFinite(Date.parse(invite.createdAt))
      ? Date.parse(invite.createdAt) : waitingSince.get(invite.inviteId));
    const said = element('p', 'invite-line', line);
    said.setAttribute('role', 'status');
    card.append(said);
    if (fallback && invite.state === 'open') {
      const row = element('div', fallback === true ? 'invite-copy invite-copy-prominent' : 'invite-copy');
      const label = element('p', 'invite-copy-text');
      // `soft`: the wake was sent, but a held or refused message cannot be told from a taken one.
      label.append(element('span', '', fallback === 'soft' ? 'If it does not start, tell it: ' : 'Tell your agent: '),
        element('code', 'invite-join', joinLine(invite.inviteId)));
      const button = element('button', 'secondary-button invite-copy-button', copiedFor === invite.inviteId ? 'Copied' : 'Copy');
      button.type = 'button';
      button.addEventListener('click', () => copy(invite.inviteId, button));
      row.append(label, button);
      card.append(row);
    }
    if (invite.state === 'open') {
      const actions = element('div', 'request-actions');
      const stop = element('button', 'link-button invite-cancel', 'Cancel invite');
      stop.type = 'button';
      stop.disabled = busy;
      stop.addEventListener('click', () => cancel(request));
      actions.append(stop);
      card.append(actions);
    }
    return card;
  }

  function picker(ctx) {
    const wrap = element('div', 'invite-picker');
    const top = element('div', 'card-topline');
    top.append(element('span', 'card-label', 'INVITE AN AGENT TO THIS TAB'));
    wrap.append(top);
    wrap.append(element('p', 'field-help', 'Use: one task tab for reading and navigation. Act: actions and up to eight task tabs.'), text);
    wrap.append(element('p', 'automatic-popups-help', AUTOMATIC_POPUPS_TEXT));
    text.disabled = busy;
    if ((ctx.testingOrigins ?? []).includes(ctx.currentOrigin)) {
      const label = element('label', 'check-row');
      const input = element('input');
      input.type = 'checkbox';
      input.checked = testing;
      input.disabled = busy;
      input.addEventListener('change', () => { testing = input.checked; });
      label.append(input, element('span', '', 'Enable testing with Act (test sites only)'));
      wrap.append(label, element('p', 'level-warning', TESTING_WARNING));
    } else testing = false;
    const list = element('div', 'invite-agents');
    if (agents === null) {
      list.append(element('p', 'field-help invite-loading', 'Looking for agents…'));
      wrap.append(list);
      return wrap;
    }
    // Remembering an agent only changes the order. The clicked row still supplies the exact session id.
    const preferred = agents.find(agent => agent.sessionId === lastAgent?.sessionId)
      ?? agents.find(agent => agent.host === lastAgent?.host && agent.repo === lastAgent?.repo);
    const ordered = preferred ? [preferred, ...agents.filter(agent => agent !== preferred)] : agents;
    for (const agent of ordered.length ? ordered : [null]) {
      const row = element('div', 'invite-row');
      row.append(element('p', 'invite-row-name', agent ? agentLabel(agent) : 'Invite agent'));
      const actions = element('div', 'request-actions invite-row-actions');
      for (const item of INVITE_LEVELS) {
        const button = element('button', 'primary-button invite-agent', item.name);
        button.type = 'button';
        button.dataset.level = item.level;
        if (agent) button.dataset.sessionId = agent.sessionId;
        button.disabled = busy;
        button.addEventListener('click', () => invite(agent, item.level));
        actions.append(button);
      }
      row.append(actions, element('p', 'field-help', agent ? hint(agent)
        : 'No agent session is running FAI Browser. You get a line to paste into your agent.'));
      list.append(row);
    }
    wrap.append(list);
    // One line before the click: an invite here ends the task this browser runs on another tab.
    const conflicts = (agents?.length ? agents : [null]).map(agent => busyTask(ctx, agent)).filter(Boolean);
    const other = conflicts[0];
    if (other) {
      const line = element('p', 'level-warning invite-supersede', other.owner
        ? `This will end ${agentLabel(other.owner)}'s current tab task.`
        : 'This will end the current FAI tab task.');
      line.setAttribute('role', 'note');
      wrap.append(line);
    }
    return wrap;
  }

  /**
   * The task this browser runs now (an active or paused tab of another request) that an invite for `agent` would end,
   * or null. A request the invited session itself owns is no conflict: it moves to the new tab.
   */
  function busyTask(ctx, agent) {
    return (ctx.requests ?? []).find(request => ['active', 'paused'].includes(request.state) && ctx.here(request)
      && request.lease?.tabId !== undefined && request.lease?.tabId !== ctx.currentTabId
      && !(agent && request.owner?.sessionId === agent.sessionId)) ?? null;
  }

  // Started at (so two look-alike sessions of one repo can be told apart), last activity, and how it is reached.
  function hint(agent) {
    const reason = Object.hasOwn(WAKE_REASON_TEXT, agent.wakeReason) ? WAKE_REASON_TEXT[agent.wakeReason] : null;
    if (!reason && ['codex', 'opencode'].includes(agent.host) && !agent.ready) return `${startedLabel(agent)}not ready: ask it to run any FAI command`;
    const when = since(agent.lastActiveAt);
    return `${startedLabel(agent)}${[when, reason ?? (agent.wake === 'none' ? 'you paste a line' : '')].filter(Boolean).join(' · ')}`;
  }

  function startedLabel(agent) {
    const at = Date.parse(agent.startedAt ?? '');
    if (!Number.isFinite(at)) return '';
    return `started ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · `;
  }

  function render() {
    if (holdRender(render)) return;
    const ctx = context();
    // Building the picker moves the shared field into a new card, so capture focus before building it.
    const active = document.activeElement;
    const typing = active === text;
    const focus = !typing && root.contains(active) ? {
      sessionId: active.dataset.sessionId, level: active.dataset.level, className: active.className,
      requestId: active.closest('[data-request-id]')?.dataset.requestId,
      checkbox: active.type === 'checkbox',
    } : null;
    const caret = typing ? [text.selectionStart, text.selectionEnd] : null;
    // An active invited tab gets this status card; a paused one keeps its usual request card (Resume, Release).
    const live = (ctx.requests ?? []).filter(request => request.invite && LIVE_INVITE.has(request.invite.state)
      && request.state === 'active' && ctx.here(request));
    const onSessionTab = ctx.session && ['active', 'paused'].includes(ctx.session.status)
      && ctx.session.tabId === ctx.currentTabId;
    const invitedHere = live.some(request => request.lease?.tabId === ctx.currentTabId);
    const showPicker = Boolean(ctx.connected && ctx.currentOrigin && !ctx.windowMode && !onSessionTab && !invitedHere);
    const cards = live.map(statusCard);
    if (showPicker) cards.unshift(picker(ctx));
    root.replaceChildren(...cards);
    root.hidden = cards.length === 0;
    if (!focusedOnce && ctx.focusReady !== false && showPicker && text.isConnected && !busy) {
      focusedOnce = true;
      // Do not move focus from another control, a pending approval or an error in this popup.
      if ((!document.activeElement || document.activeElement === document.body) && ctx.canFocus !== false) {
        text.focus({ preventScroll: true });
      }
    }
    if (focus) {
      const next = [...root.querySelectorAll('button, input')].find(node => !node.disabled
        && node.className === focus.className && node.dataset.sessionId === focus.sessionId
        && node.dataset.level === focus.level && (node.type === 'checkbox') === focus.checkbox
        && node.closest('[data-request-id]')?.dataset.requestId === focus.requestId);
      next?.focus({ preventScroll: true });
    }
    if (typing && text.isConnected) {
      text.focus({ preventScroll: true });
      text.setSelectionRange(...caret);
    }
  }

  refresh();
  // Popup lifetime only: sessions may register or leave while it is open; this never sends another wake.
  setInterval(() => {
    refresh();
    // Progress still advances if the daemon's next agent-list reply is slow.
    if ((context().requests ?? []).some(request => request.invite?.state === 'open')) render();
  }, 2_000);
  return { render, refresh };
}
