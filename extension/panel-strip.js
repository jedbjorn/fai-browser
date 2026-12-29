// A second approval surface in the extension sidebar, never injected into the task page. All clicks use the popup's
// messages and host-access helper. The worker checks both this sender and the tab and origin the strip showed.
import { agentLabel } from './invite-card.js';
import { formatSize, inviteStage } from './chat-view.js';
import { askSiteAccess, element, pressGuard } from './ui.js';
import { approvalTabMode, AUTOMATIC_POPUPS_POLICY, AUTOMATIC_POPUPS_TEXT, requestedLevel } from './permissions.js';
import { bundleHeadline, bundleItems, decideBundle, directLine, KIND_TEXT, PAGE_CHANGED_TEXT, enterCommitLine, secretUseLine } from './approval-card.js';

const levelName = level => level === 'read-only' ? 'Use' : 'Act';
const host = origin => { try { return new URL(origin).host; } catch { return 'No page'; } };
const PAUSED = { paused: 'by you', child_tab: 'new tab opened', tab_changed: 'tab changed', origin_changed: 'site changed',
  session_inactive: 'extension restarted', disconnected: 'disconnected' };

function requestAgent(request) {
  const agent = request?.invite?.joinedBy ?? request?.invite?.session ?? request?.owner;
  return agent?.host ? agentLabel(agent) : request?.client === 'invite' ? 'FAI chat' : request?.client || 'Agent';
}

export function requestTab(request, arms = []) {
  return request.currentTabPage?.tabId ?? request.lease?.tabId ?? request.invite?.tabId
    ?? arms.find(arm => arm.requestId === request.requestId)?.tabId;
}

/** Only a request for the page beside the panel can expose authority buttons. */
export function stripView(worker) {
  const tab = worker.panelTab;
  const requests = (worker.requests ?? []).filter(r => ['pending', 'active', 'paused'].includes(r.state));
  const matches = r => r.browser?.mine !== false && tab && (requestTab(r, worker.arms) === tab.tabId
    || (requestTab(r, worker.arms) === undefined && r.state === 'pending' && (r.origins ?? []).includes(tab.origin)));
  const bundle = (worker.bundles ?? []).find(b => tab && b.tabId === tab.tabId);
  if (bundle) return { kind: 'approval', bundle, tab };
  const request = requests.find(r => matches(r) && r.state === 'pending') ?? requests.find(matches);
  const session = worker.session?.tabId === tab?.tabId ? worker.session : null;
  const who = requestAgent(request);
  const site = host(tab?.origin);
  if (request?.state === 'pending') return { kind: 'request', request, tab,
    parts: [who, site, `asks for ${levelName(requestedLevel(request))}`],
    line: `${who} · ${site} · asks for ${levelName(requestedLevel(request))}` };
  if (session && ['active', 'paused'].includes(session.status)) {
    const paused = session.status === 'paused';
    const stage = request?.invite ? inviteStage(request.invite) : null;
    const progress = stage === 'Joined' ? 'working · Joined' : stage;
    const phase = `${levelName(session.level)} · ${paused ? `paused: ${PAUSED[request?.stateReason] ?? 'waiting'}` : progress ?? 'working'}`;
    return { kind: paused ? 'paused' : 'working', request, session, tab, parts: [who, site, phase],
      line: `${who} · ${site} · ${levelName(session.level)} · ${paused ? `paused: ${PAUSED[request?.stateReason] ?? 'waiting'}` : progress ?? 'working'}` };
  }
  if (request?.state === 'paused') return { kind: 'paused', request, tab,
    session: { level: request.grant?.level ?? request.mode, requestId: request.requestId },
    parts: [who, site, `paused: ${PAUSED[request.stateReason] ?? 'waiting'}`],
    line: `${who} · ${site} · paused: ${PAUSED[request.stateReason] ?? 'waiting'}` };
  const elsewhere = requests[0];
  if (elsewhere) return { kind: 'elsewhere',
    parts: [requestAgent(elsewhere), host(elsewhere.origins?.[0]), elsewhere.browser?.mine === false ? elsewhere.browser.name || 'another browser' : 'another tab'],
    line: `${requestAgent(elsewhere)} · ${elsewhere.browser?.mine === false
    ? elsewhere.browser.name || 'another browser' : 'another tab'} · ${host(elsewhere.origins?.[0])}` };
  return { kind: 'quiet', parts: [site, 'not shared'], line: `${site} · not shared`, tab };
}

export function mountPanelStrip(root) {
  const line = root.querySelector('#strip-line');
  const actions = root.querySelector('#strip-actions');
  const files = root.querySelector('#strip-files');
  const fileList = root.querySelector('#strip-file-list');
  const latest = root.querySelector('#strip-latest');
  const note = root.querySelector('#strip-note');
  let newest = null;
  let saveSignature = '';
  let saveTimer;
  const holdRender = pressGuard(root);
  let worker = {};
  let signature = '';
  let heldUntil = 0;
  let heldChoice = '';
  let busy = false;
  let error = '';
  let timer;

  const bound = (view, body) => ({ ...body, surface: 'panel', ...view.tab });
  function call(message) {
    return chrome.runtime.sendMessage(message).then(reply => {
      if (reply?.error) throw new Error(reply.error);
      if (reply?.connection) update({ ...worker, ...reply });
      return reply;
    });
  }
  function finish(promise) {
    busy = true;
    error = '';
    setDisabled();
    promise.catch(e => { error = e.message; }).finally(() => { busy = false; signature = ''; render(); });
  }
  function grant(view, level) {
    // Native access is asked before the first await, inside the explicit Use, Act or Resume gesture.
    const access = askSiteAccess(null, { requestId: view.request?.requestId, level,
      origins: [view.tab.origin], tabMode: approvalTabMode(level) });
    const attemptId = `panel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const requestId = view.request?.requestId ?? view.session?.requestId;
    const attempt = call(bound(view, { type: 'approval_attempt', requestId, attemptId }));
    finish(Promise.all([access.granted, attempt]).then(([granted]) => {
      if (!granted) throw new Error('Browser site access was not granted. Nothing was approved.');
      return call(bound(view, { type: 'start', requestId, level, tabMode: approvalTabMode(level), attemptId,
        automaticPopups: AUTOMATIC_POPUPS_POLICY, ...(view.request?.currentTab ? { currentTab: true } : {}) }));
    }));
  }
  function button(text, run) {
    const node = element('button', '', text);
    if (/^(Use|Act|Resume)/.test(text)) { node.title = AUTOMATIC_POPUPS_TEXT; node.setAttribute('aria-description', AUTOMATIC_POPUPS_TEXT); }
    node.type = 'button';
    node.addEventListener('click', run);
    actions.append(node);
  }
  function setDisabled() {
    for (const node of actions.querySelectorAll('button')) node.disabled = busy || Date.now() < heldUntil;
  }
  function render() {
    if (holdRender(render)) return;
    const view = stripView(worker);
    const key = JSON.stringify([view, error]);
    if (key === signature) return setDisabled();
    const active = document.activeElement;
    const focused = actions.contains(active) ? active.textContent : null;
    // The approval window holds a new or changed bundle for a second. Current-tab requests have the same hold in
    // the worker too. Polling an unchanged view must never restart it.
    const choice = JSON.stringify([view.kind, view.tab, view.request?.requestId,
      view.request && requestedLevel(view.request), view.bundle?.id, view.bundle?.version]);
    if ((view.kind === 'approval' || view.kind === 'request') && choice !== heldChoice) {
      heldUntil = Date.now() + 1000;
      clearTimeout(timer);
      timer = setTimeout(setDisabled, 1010);
    } else if (!['approval', 'request'].includes(view.kind)) heldUntil = 0;
    heldChoice = choice;
    signature = key;
    line.replaceChildren();
    line.toggleAttribute('data-parts', Boolean(view.parts) && !error);
    actions.replaceChildren();
    if (error) line.textContent = error;
    else if (view.kind === 'approval') {
      const bundle = view.bundle;
      const entry = bundle.entries?.[0];
      if (!bundle.ask && bundle.entries?.length === 1) {
        if (['fill_secret', 'copy_secret'].includes(entry.kind)) line.textContent = secretUseLine(entry).line;
        else if (entry.kind === 'enter_commit') line.textContent = enterCommitLine(entry);
        else {
          line.append(...directLine(entry));
          if (entry.total) line.append(` · ${entry.total} (as the page shows it)`);
        }
      } else line.append(...bundleHeadline(bundleItems(bundle)));
    } else if (view.parts) {
      view.parts.forEach((part, index) => {
        if (index) line.append(element('span', 'strip-separator', ' · '));
        const name = view.parts.length === 2 ? (index ? 'phase' : 'site') : ['who', 'site', 'phase'][index];
        line.append(element('span', `strip-${name}`, part));
      });
    } else line.textContent = view.line;
    const entry = view.kind === 'approval' ? view.bundle.entries?.[0] : null;
    const detail = entry ? [KIND_TEXT[entry.cls], entry.pageChanged ? PAGE_CHANGED_TEXT : '',
      entry.note ? `Agent says: ${entry.note} (not checked)` : ''].filter(Boolean).join(' ') : '';
    line.title = [line.textContent, detail].filter(Boolean).join('\n');
    if (detail) line.setAttribute('aria-description', detail);
    else line.removeAttribute('aria-description');
    if (view.kind === 'request') {
      for (const [name, level] of [['Use', 'read-only'], ['Act', 'full']]) {
        const asked = levelName(requestedLevel(view.request)) === name;
        button(`${name}${asked ? ' (asked for)' : ''}`, () => grant(view, level));
      }
      button('Deny', () => finish(call(bound(view, { type: 'deny', requestId: view.request.requestId,
        ...(view.request.currentTab ? { currentTab: true } : {}) }))));
    } else if (['working', 'paused'].includes(view.kind)) {
      if (view.kind === 'working') button('Pause', () => finish(call(bound(view, { type: 'pause' }))));
      else button('Resume', () => grant(view, view.session.level));
      button('Stop', () => finish(call(bound(view, worker.session?.requestId === view.session.requestId ? { type: 'stop' }
        : { type: 'deny', requestId: view.request.requestId }))));
    } else if (view.kind === 'approval') {
      const bundle = view.bundle;
      const count = bundleItems(bundle).length;
      for (const [name, decision] of [[count === 1 ? 'Approve once' : 'Approve', 'approve'], ['Deny', 'deny']]) {
        button(name, () => finish(decideBundle(bundle, decision, bound(view, {}))));
      }
    }
    note.textContent = AUTOMATIC_POPUPS_TEXT;
    note.title = AUTOMATIC_POPUPS_TEXT;
    note.hidden = !['request', 'paused'].includes(view.kind) || !latest.hidden;
    root.dataset.state = view.kind;
    setDisabled();
    if (focused) [...actions.children].find(node => node.textContent === focused)?.focus({ preventScroll: true });
  }
  function update(next) {
    worker = next;
    const saves = Array.isArray(next.saves) ? next.saves.slice(0, 5) : [];
    files.hidden = saves.length === 0;
    const key = JSON.stringify(saves);
    if (key !== saveSignature) {
      saveSignature = key;
      fileList.replaceChildren(...saves.map(save => element('li', '', `${save.name} · ${formatSize(save.bytes)}`)));
    }
    if (saves[0]?.id !== newest) {
      newest = saves[0]?.id;
      clearTimeout(saveTimer);
      latest.textContent = saves.length ? `Saved ${saves[0].name} · ${formatSize(saves[0].bytes)}` : '';
      latest.title = latest.textContent;
      latest.hidden = !saves.length;
      if (saves.length) note.hidden = true;
      if (saves.length) saveTimer = setTimeout(() => { latest.hidden = true; note.hidden = !['request', 'paused'].includes(root.dataset.state); }, 5000);
    }
    render();
  }
  return { update, current: () => worker };
}
