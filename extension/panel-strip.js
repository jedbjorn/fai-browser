// A second approval surface in the extension sidebar, never injected into the task page. All clicks use the popup's
// messages and host-access helper. The worker checks both this sender and the tab and origin the strip showed.
import { agentLabel, HOST_NAMES } from './invite-card.js';
import { formatSize, inviteStage } from './chat-view.js';
import { askSiteAccess, element, pressGuard } from './ui.js';
import { approvalTabMode, AUTOMATIC_POPUPS_POLICY, AUTOMATIC_POPUPS_TEXT, requestedLevel } from './permissions.js';
import { bundleHeadline, bundleItems, decideBundle, directLine, KIND_NAME, KIND_TEXT, PAGE_CHANGED_TEXT, enterCommitLine, secretUseLine } from './approval-card.js';

const levelName = level => level === 'read-only' ? 'Use' : 'Act';
const host = origin => { try { return new URL(origin).host; } catch { return 'No page'; } };
const PAUSED = { paused: 'by you', child_tab: 'new tab opened', tab_changed: 'tab changed', origin_changed: 'site changed',
  session_inactive: 'extension restarted', disconnected: 'disconnected' };

function requestAgent(request, full = false) {
  const agent = request?.invite?.joinedBy ?? request?.invite?.session ?? request?.owner;
  if (agent?.host) return full ? agentLabel(agent) : HOST_NAMES[agent.host] ?? 'Agent';
  return request?.client === 'invite' ? 'FAI chat' : request?.client || 'Agent';
}

export function taskWarning(worker, requestId = null, agentId = null) {
  const other = (worker.requests ?? []).find(r => ['active', 'paused'].includes(r.state) && r.browser?.mine !== false
    && r.requestId !== requestId && r.lease?.tabId !== undefined
    && !(agentId && r.owner?.sessionId === agentId));
  return other ? other.owner ? `This will end ${agentLabel(other.owner)}'s current tab task.` : 'This will end the current FAI tab task.' : '';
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
    parts: [who, `${site}${request.origins?.length > 1 ? ` +${request.origins.length - 1} site${request.origins.length > 2 ? 's' : ''}` : ''}`, `asks for ${levelName(requestedLevel(request))}`],
    line: `${who} · ${site} · asks for ${levelName(requestedLevel(request))}` };
  if (session && ['active', 'paused'].includes(session.status)) {
    const paused = session.status === 'paused';
    const stage = request?.invite ? inviteStage(request.invite) : null;
    const progress = stage === 'Joined' ? 'working · Joined' : stage;
    const phase = stage === 'Not sent: paste this line' ? stage : `${levelName(session.level)} · ${paused ? `paused: ${PAUSED[request?.stateReason] ?? 'waiting'}` : progress ?? 'working'}`;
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
  note.setAttribute('role', 'status');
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
  let errorView = '';
  let errorTimer;
  let viewKey = '';
  let timer;

  const refresh = () => chrome.runtime.sendMessage({ type: 'state', windowId: worker.panelTab?.windowId }).then(update);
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
    const originKey = viewKey;
    promise.catch(e => { if (viewKey === originKey) { error = e.message; errorView = originKey;
      clearTimeout(errorTimer); errorTimer = setTimeout(() => { error = ''; signature = ''; render(); }, 4000); } }).finally(() => { busy = false; signature = ''; render(); });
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
    viewKey = JSON.stringify([view.kind, view.tab, view.request?.requestId, view.request?.mode, view.request?.origins,
      view.session?.level, view.line, view.bundle?.id, view.bundle?.version]);
    if (errorView !== viewKey) error = '';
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
    line.classList.remove('approval-line');
    line.toggleAttribute('data-parts', Boolean(view.parts));
    actions.replaceChildren();
    if (view.kind === 'approval') {
      const bundle = view.bundle;
      const entry = bundle.entries?.[0];
      if (!bundle.ask && bundle.entries?.length === 1) {
        line.classList.add('approval-line');
        const fixed = text => line.append(element('span', 'approval-fixed', text));
        const label = text => line.append(element('span', 'approval-label-short', text));
        if (entry.kind === 'upload' && entry.file) {
          fixed(`Upload ${entry.file.name} (${formatSize(entry.file.size)}) to ${entry.origin || entry.host}?`);
        } else if (entry.kind === 'dialog') { fixed('Accept this page dialog? '); label(entry.label || ''); fixed(` · ${host(entry.origin)}`); }
        else if (['fill_secret', 'copy_secret'].includes(entry.kind)) fixed(secretUseLine(entry).line);
        else if (entry.kind === 'enter_commit') fixed(enterCommitLine(entry));
        else { if (KIND_NAME[entry.cls]) fixed(`${KIND_NAME[entry.cls]} · `); fixed('Click "'); label(entry.label || '(unlabelled control)'); fixed(`" on ${host(entry.origin) || entry.host}?`); }
        if (entry.frameOf && entry.frameOf !== entry.origin) fixed(` (in a frame of ${entry.frameOf})`);
        if (entry.total) fixed(` · ${entry.total} (as the page shows it)`);
      } else line.textContent = `${bundleItems(bundle).length} things to approve`;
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
    line.title = [view.request ? requestAgent(view.request, true) : '', line.textContent, (view.request?.origins?.length > 1 ? `${view.request.origins.join(', ')}. The agent may move between these sites in its tab.` : ''), detail].filter(Boolean).join('\n');
    if (detail) line.setAttribute('aria-description', detail);
    else line.removeAttribute('aria-description');
    // Flex children can hide their own text without overflowing the line. Every fact must be visible to consent.
    // Firefox's fractional flex edges can differ by floating-point noise even when they coincide in layout.
    const fits = () => line.scrollWidth <= line.clientWidth && [...line.children].every(node => {
      const box = node.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(node);
      // Integer scroll widths can miss an ellipsis caused by fractional clipping.
      return node.scrollWidth <= node.clientWidth && text.getBoundingClientRect().width <= box.width + 0.001
        && box.right <= line.getBoundingClientRect().right + 0.001;
    });
    const reviewRequest = () => (view.request?.origins ?? []).length > 1 || taskWarning(worker, view.request?.requestId) || !fits();
    if (view.kind === 'request') {
      if (reviewRequest()) button('Review', () => finish(chrome.action.openPopup()));
      else for (const [name, level] of [['Use', 'read-only'], ['Act', 'full']]) {
        const asked = levelName(requestedLevel(view.request)) === name;
        button(`${name}${asked ? ' (asked for)' : ''}`, () => grant(view, level));
      }
      button('Deny', () => finish(call(bound(view, { type: 'deny', requestId: view.request.requestId,
        ...(view.request.currentTab ? { currentTab: true } : {}) }))));
    } else if (['working', 'paused'].includes(view.kind)) {
      if (view.kind === 'working') button('Pause', () => finish(call(bound(view, { type: 'pause', requestId: view.session.requestId }))));
      else if (reviewRequest()) button('Review', () => finish(chrome.action.openPopup()));
      else button('Resume', () => grant(view, view.session.level));
      button('Stop', () => finish(call(bound(view, worker.session?.requestId === view.session.requestId ? { type: 'stop', requestId: view.session.requestId }
        : { type: 'deny', requestId: view.request.requestId }))));
    } else if (view.kind === 'approval') {
      const bundle = view.bundle;
      const single = !bundle.ask && bundle.entries?.length === 1;
      const decision = choice => finish(decideBundle(bundle, choice, bound(view, {})).finally(refresh));
      if (single && fits() && entry.kind !== 'dialog' && !entry.note && !entry.pageChanged) button('Approve once', () => decision('approve'));
      else {
        line.classList.remove('approval-line');
        line.textContent = `${bundleItems(bundle).length} things to approve`;
        button('Review', () => finish(call(bound(view, { type: 'bundle_show', bundleId: bundle.id }))));
      }
      button('Deny', () => decision('deny'));
    }
    const warning = ['request', 'paused'].includes(view.kind) ? taskWarning(worker, view.request?.requestId) : '';
    const fallback = view.request?.invite && inviteStage(view.request.invite) === 'Not sent: paste this line'
      ? `join FAI invite ${view.request.invite.inviteId}` : '';
    if (fallback) button('Copy', () => navigator.clipboard.writeText(fallback));
    note.textContent = error || warning || fallback || AUTOMATIC_POPUPS_TEXT;
    note.title = note.textContent;
    note.hidden = !(error || warning || fallback || ['request', 'paused'].includes(view.kind));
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
      if (saves.length && !error && !taskWarning(worker, stripView(worker).request?.requestId)) note.hidden = true;
      if (saves.length) saveTimer = setTimeout(() => { latest.hidden = true; note.hidden = !['request', 'paused'].includes(root.dataset.state); }, 5000);
    }
    render();
  }
  window.addEventListener('resize', () => { signature = ''; render(); });
  return { update, current: () => worker };
}
