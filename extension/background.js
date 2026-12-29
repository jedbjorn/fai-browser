'use strict';
// FAI Browser service worker: keeps a push connection to the FAI service (the local daemon), shows pending tab
// requests, holds the user-granted tab session, runs commands in the selected tab through page.js, and delivers
// annotated screenshots out of band.
//
// Pairing: with no saved secret, and again whenever the FAI service cannot be reached, the worker asks the native
// messaging host (NATIVE_HOST, installed by `npm run setup`) for the service's address and pairing secret; the host
// starts the service when it is not running. The secret goes only to chrome.storage.local (trusted contexts) and to
// the service on 127.0.0.1, never to a page or the popup's UI. Pasting it under the popup's Advanced section is the
// fallback when the host is not installed.
//
// MV3 lifecycle notes
// - The session lives only in worker memory on purpose. If Chrome restarts the worker, the authority the user
//   granted by clicking the popup is gone; the new worker's `hello` carries session:null and the daemon pauses
//   the old lease. The user must select the tab again.
// - Transport is a WebSocket to ws://127.0.0.1:<port>/ext/ws (protocol v3), authenticated with the subprotocols
//   ['fai-browser.v3', 'fai-auth.<secret>']. The worker connects whenever it is paired and stays connected
//   between runs. It pings every 20 s; on Chrome 116+ WebSocket traffic keeps the worker alive. Reconnects back
//   off 0.5, 1, 2, 4, 8, then 15 s (±20 %), and a 30 s alarm reconnects a worker that Chrome restarted.
// - After 3 consecutive WebSocket failures before open, while HTTP POST /hello works, the worker falls back to
//   the HTTP long-poll (POST /commands?wait=25000) for 5 minutes, then tries the WebSocket again. In that mode a
//   cheap chrome.storage.session.get() every 20 s keeps the worker alive.
// - The port comes from the saved FAI service address. The shipped manifest grants HTTP host access only to
//   127.0.0.1:4318; the WebSocket needs no host permission, and test harnesses use their own manifest.
// - Several browsers may be paired with one FAI service at once (issue #9). This install has a stable browser id
//   (chrome.storage.local.browserId, random, created once) that it sends as the WebSocket URL's `browser` parameter,
//   the X-Fai-Browser header and in the hello, with the product (firefox, chrome, chromium, edge, brave, ...). A close
//   with CLOSE_SUPERSEDED (4003) means a newer connection of this same browser took over: no reconnect until the
//   user opens the popup (or SUPERSEDED_RETRY_MS passes). A close with 4000 comes from an older service that lets two
//   browsers replace each other: the worker backs off and says so. A connection counts as stable (its backoff
//   resets) only after STABLE_MS, so no close pattern can reconnect it in a tight loop.
// - A pending request names the browser it waits in (`request.browser`). Only that browser opens its approval UI;
//   every other connected browser lists it with "Open here", which moves it (`move`). Opening the popup or clicking
//   the toolbar icon tells the service this browser was used last (`used`), where new requests then go.

const PROTOCOL_VERSION = 3;
const WS_PROTOCOL = 'fai-browser.v3';
const AUTH_PROTOCOL_PREFIX = 'fai-auth.';
const PING_MS = 20_000;
const BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000];
const FALLBACK_AFTER_FAILURES = 3;
const FALLBACK_WINDOW_MS = 5 * 60_000;
const REPLY_TIMEOUT_MS = 10_000;
// Panel messages whose work takes longer than a reply (spec #84): a send may first check the program (the service's
// own check allows 15 s), a model list may run that check and the program's list (15 s each), and a file carries up
// to 25 MB. A reply that comes after its timeout is lost, so the panel would show an error for work the service did.
const LONG_REPLY_MS = { chat_send: 60_000, chat_models: 60_000, chat_file: 120_000 };
const CONNECT_WAIT_MS = 2_500;
const LONG_POLL_MS = 25_000;
const POLL_RETRIES = 3;
const RECONNECT_ALARM = 'fai-reconnect';
// Close codes from the FAI service (src/bridge.js): 4000 an older service replacing this browser with another one,
// 4003 a newer connection of this same browser.
const CLOSE_REPLACED_LEGACY = 4000;
const CLOSE_SUPERSEDED = 4003;
// The service refused this install's browser id: it is bound to another extension Origin (a reinstall that kept old
// storage, a stale record). The worker gives up its own claim once (a new id) and connects again.
const CLOSE_IDENTITY_REFUSED = 4004;
const SUPERSEDED_RETRY_MS = 5 * 60_000;
// A connection that lasted at least this long resets the reconnect backoff.
const STABLE_MS = 10_000;
// The ids this worker creates (src/bridge.js BROWSER_ID); a saved value of any other shape is replaced.
const BROWSER_ID = /^b-[A-Za-z0-9]{8,40}$/;
// The native messaging host (src/native.js NATIVE_HOST_NAME) and how often an unreachable service re-asks it.
const NATIVE_HOST = 'fai_browser';
const NATIVE_RETRY_MS = 30_000;
const MIN_SECRET_LENGTH = 24;
// captureVisibleTab is quota-limited to two calls per second.
const CAPTURE_SPACING_MS = 500;
// Settle policy (see docs/design/PROPOSAL.md 3.3). A navigation may start up to NAV_START_WINDOW_MS after the click (slow
// servers, click handlers that navigate late); the wait ends as soon as the tab is loading or its URL changed,
// re-checking the tab every NAV_POLL_MS in case an onUpdated event is late.
const NAV_START_WINDOW_MS = 2_000;
const NAV_POLL_MS = 50;
// How long an opened start URL may take to load before its tab is armed (see openAndArm).
const OPEN_LOAD_MS = 15_000;
const NAV_CAP_MS = 3_000;
// Once a load has started late, it still gets at least this long to complete.
const NAV_MIN_LOAD_MS = 1_000;
// executeScript failures that mean the document went away under the call (a navigation tore it down).
const TEARDOWN = /Page returned no result|message port closed|Receiving end does not exist|frame (with id \d+ )?was removed|No frame with id|No document with id|document was unloaded|Frame was removed/i;
// executeScript failures that mean the tab shows Chrome's own error page (chrome-error://chromewebdata/: an HTTP error
// sent without a page body, or a network failure) while tab.url keeps the URL it tried. Chromium 156 says "Frame with ID
// 0 is showing error page"; other versions name the error page's URL ("Cannot access contents of url
// "chrome-error://chromewebdata/""). Neither is an origin change. Anchored at the start of Chrome's own wording, so
// page-controlled text (a URL with "chrome-error://" in its query, quoted in some other error) never matches: Chrome
// percent-encodes a URL's quotes and spaces, so `url "chrome-error://` can only be Chrome naming the page itself.
const BROWSER_ERROR_PAGE = /^(?:Frame with ID \d+ is showing error page|Cannot access contents of url "chrome-error:\/\/)/i;
const BROWSER_ERROR_MESSAGE = 'The browser shows its own error page here (the server sent an HTTP error without a page, '
  + 'or the site could not be reached); nothing on it can be used. Reload it or open another approved URL later.';
const MAX_TERMS = 30;
const SETTLE_AFTER_NAVIGATION = { quietMs: 100, capMs: 1_500 };
const SETTLE_IN_PLACE = { quietMs: 50, capMs: 300 };
const WAIT_ACTION_MS = 500;

// fill_secret / copy_secret: a secret handle's value into one field, or onto the clipboard, each approved by the user.
// press / hover: a key (src/runtime.js pressKey) and a pointer rest, both from reversible (page.js checks); history:
// back, forward or reload of the leased tab (same-origin entries only where the page can tell); switch_tab: another tab
// of this lease (a popup or new tab it followed); dialog: a JavaScript dialog's answer (Test site, the main-world hook).
const ACTION_TYPES = new Set(['click', 'reveal', 'fill_supplied_text', 'select', 'scroll', 'navigate_allowed_url', 'wait',
  'submit_field', 'fill_secret', 'copy_secret', 'press', 'hover', 'history', 'switch_tab', 'open_tab', 'dialog', 'upload', 'save_page_pdf']);
const HISTORY_MOVES = new Set(['back', 'forward', 'reload']);
// Errors that mean the grant no longer covers what the user selected; they end the session.
// Everything else (stale, target_unavailable, cross_origin, blocked_risky, a blocked child-tab link, ...) is
// reported for that command only and the session stays active.
const SESSION_ENDING_ERRORS = new Set(['tab_changed', 'origin_changed']);
const KNOWN_CODES = new Set([
  'stale', 'target_unavailable', 'blocked_risky', 'cross_origin', 'child_tab', 'tab_changed', 'origin_changed',
  'session_inactive', 'capture_failed', 'timeout', 'unsupported', 'disconnected', 'paused', 'stopped',
  // Point clicks (locate): nothing clickable at the point, a point outside the viewport, a frame page.js cannot read.
  'no_control', 'point_outside', 'point_frame',
  // The page stopped answering while a JavaScript dialog (alert, confirm, prompt) is most likely open (callPage).
  'js_dialog', 'print_dialog', 'save_requires_act', 'save_pending', 'print_pending', 'page_print',
  // A fill with a line break aimed at a single-line input (page.js refuseLineBreak): refused, nothing typed.
  'line_break_input',
]);
const RECOVERABLE = new Set(['stale', 'target_unavailable', 'capture_failed']);
// Message types that get exactly one reply, and their HTTP fallback paths.
// The chat panel's messages (extension/chat-api.js has the contract): accepted only from panel.html and forwarded to
// the service unchanged, as replies over the socket or on HTTP at /<type with dashes> (chat_list -> /chat-list).
const PANEL_MESSAGES = new Set(['chat_providers', 'chat_settings', 'chat_settings_set', 'chat_models', 'chat_list',
  'chat_history', 'chat_file', 'chat_send', 'chat_stop', 'chat_delete', 'chat_model', 'agent_chat', 'agent_send']);
const REPLY_TYPES = new Set(['hello', 'lease', 'lease_level', 'deny', 'validate', 'settings', 'update', 'move',
  'invite', 'invite_cancel', 'agents', 'download_receipt', 'file_print', ...PANEL_MESSAGES]);
const HTTP_PATHS = {
  hello: '/hello',
  lease: '/lease',
  lease_level: '/lease-level',
  settings: '/settings',
  update: '/update',
  deny: '/deny',
  status: '/status',
  validate: '/validate',
  result: '/results',
  screenshot: '/screenshots',
  used: '/used',
  move: '/move',
  invite: '/invite',
  invite_cancel: '/invite-cancel', download_receipt: '/download-receipt', file_print: '/file-print',
  agents: '/agents',
  approval: '/approval',
  action_decision: '/action-decision',
  bundle_open: '/bundle-open',
  bundle_decision: '/bundle-decision',
  ...Object.fromEntries([...PANEL_MESSAGES].map(type => [type, `/${type.replaceAll('_', '-')}`])),
};
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

// Permission levels (configurable-guardrails.md §3.1), lowest first, and the capabilities each grants. Identical to
// extension/permissions.js (drift check in test/extension-permissions.test.js); the worker cannot import it.
const LEVELS = ['read-only', 'reversible', 'interactive', 'full', 'testing'];
const CAPABILITIES = {
  'read-only': ['navigate'],
  reversible: ['navigate', 'controls'],
  interactive: ['navigate', 'controls', 'submit_safe'],
  full: ['navigate', 'controls', 'submit_safe', 'submit', 'delete', 'consent_accept'],
  testing: ['navigate', 'controls', 'submit_safe', 'submit', 'delete', 'consent_accept', 'sign_in', 'purchase'],
};

// The Public Suffix List (generated by scripts/update-psl.mjs). A classic service worker: importScripts runs once at
// start; without it (a test harness) FAI_PSL_RULES is absent and every domain root fails closed (exact origins only).
if (typeof importScripts === 'function') { importScripts('downloads.js'); importScripts('psl-data.js'); }
// Trusted input (opt-in, chrome.debugger; off without the trusted-input build's permission): trusted-input.js.
if (typeof importScripts === 'function') importScripts('trusted-input.js');
// Approved cross-origin frames (frames.js, globalThis.faiFrames): without it every cross-origin frame stays unread.
if (typeof importScripts === 'function') importScripts('frames.js');
const PSL_RULES = globalThis.FAI_PSL_RULES ?? '';

// <site-match> Identical in src/origins.js, extension/permissions.js and extension/background.js (drift check in
// test/origins.test.js). Plain declarations only: the worker loads it as a classic script under the test harness.

// The Public Suffix List (ICANN and PRIVATE sections, wildcard and exception rules), vendored and generated by
// scripts/update-psl.mjs: PSL_RULES is defined just above this block in each file (src/psl-data.js here,
// extension/psl-data.js in the extension). Parsed once, on first use.
let SITE_PSL = null;
let SITE_PSL_PARENTS = null;
function pslRules() {
  if (!SITE_PSL) SITE_PSL = new Set(String(PSL_RULES || '').split('\n').filter(Boolean));
  return SITE_PSL;
}

// Every name with a public suffix strictly below it (amazonaws.com above s3.amazonaws.com, kawasaki.jp above the
// wildcard *.kawasaki.jp, r.appspot.com above *.r.appspot.com): a root there would span several owners.
function pslParents() {
  if (!SITE_PSL_PARENTS) {
    SITE_PSL_PARENTS = new Set();
    for (const rule of pslRules()) {
      const labels = rule.replace(/^[!]/, '').split('.');
      const own = rule.startsWith('*.') ? 1 : 0;
      for (let i = own + 1; i < labels.length; i++) SITE_PSL_PARENTS.add(labels.slice(i).join('.'));
      if (own) SITE_PSL_PARENTS.add(labels.slice(1).join('.'));
    }
  }
  return SITE_PSL_PARENTS;
}

// Fail-closed overlay for multi-tenant domains the list does not (fully) cover: no root at or under them, so a page
// there is only ever approved by its exact origin and never suggested as a root. `SITE_SHARED_LABELS`: a registrable
// domain whose first label is one of these (blogspot.de, blogspot.co.uk, ...).
const SITE_SHARED = new Set(['amazonaws.com', 'on.aws', 'azure.com', 'windows.net', 'azurecontainerapps.io',
  'github.dev', 'gitpod.io', 'googleusercontent.com', 'wordpress.com', 'glitch.me', 'firebaseio.com', 'neocities.org',
  'loca.lt', 'stackblitz.io', 'sourceforge.io', 'tumblr.com', 'substack.com', 'weebly.com', '000webhostapp.com',
  'codesandbox.io']);
const SITE_SHARED_LABELS = new Set(['blogspot']);

/**
 * The number of labels of `labels`' public suffix under the list's rules (the longest matching rule, an exception rule
 * winning; "*" by default), or 0 when the top-level label is not in the list at all (localhost, test, example, ...).
 */
function publicSuffixLength(labels) {
  const rules = pslRules();
  const n = labels.length;
  if (!rules.has(labels[n - 1]) && !rules.has(`*.${labels[n - 1]}`)) return 0;
  let best = 1;
  for (let i = n - 1; i >= 0; i--) {
    const name = labels.slice(i).join('.');
    if (rules.has(`!${name}`)) return n - i - 1;
    if (rules.has(name)) best = Math.max(best, n - i);
    if (i < n - 1 && rules.has(`*.${labels.slice(i + 1).join('.')}`)) best = Math.max(best, n - i);
  }
  return best;
}

/**
 * True for a host that can never be a domain root: a public suffix (or a name inside one, such as a wildcard rule's
 * label), a host under an unknown top-level label, or a shared hosting domain of the overlay.
 */
function isSiteSuffix(host) {
  const labels = host.split('.');
  const suffix = publicSuffixLength(labels);
  if (suffix === 0 || labels.length <= suffix || pslParents().has(host)) return true;
  for (const shared of SITE_SHARED) if (host === shared || host.endsWith(`.${shared}`)) return true;
  return SITE_SHARED_LABELS.has(labels[labels.length - suffix - 1]);
}

/**
 * The root of a domain-root entry "https://*.<root>": a lower-case ASCII (punycode) DNS name of at least two labels
 * ending in a letter label (no IP address), not a public suffix. Null for anything else, an exact origin included.
 */
function siteRoot(entry) {
  if (typeof entry !== 'string' || entry.length > 262) return null;
  const match = /^https:\/\/\*\.((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/.exec(entry);
  if (!match || match[1].length > 253 || isSiteSuffix(match[1])) return null;
  return match[1];
}

/** True when `host` is `root` itself or a subdomain of it. */
function hostInSite(host, root) {
  return typeof host === 'string' && (host === root || (host.length > root.length && host.endsWith(`.${root}`)));
}

/** The host of a default-port https origin ("https://docs.example.com"), else null. */
function siteHost(origin) {
  const match = typeof origin === 'string' ? /^https:\/\/([a-z0-9.-]+)$/.exec(origin) : null;
  return match && !match[1].endsWith('.') ? match[1] : null;
}

/**
 * True when `origin` (a tab's or page's origin, as URL.origin writes it) is covered by `entries`: equal to an exact
 * entry, or an https origin on the default port whose host is a domain root or one of its subdomains.
 */
function originCovered(origin, entries) {
  if (typeof origin !== 'string' || origin.includes('*') || !Array.isArray(entries)) return false;
  if (entries.includes(origin)) return true;
  const host = siteHost(origin);
  return Boolean(host) && entries.some(entry => {
    const root = siteRoot(entry);
    return root !== null && hostInSite(host, root);
  });
}

/** The Chrome host permission pattern for a domain root: "https://*.<root>/*" (the root and every subdomain). */
function sitePattern(root) {
  return `https://*.${root}/*`;
}
// </site-match>

// <secret-rules> Identical in src/secrets.js, extension/background.js and extension/page.js (there indented two
// spaces inside its closure); drift check in test/secrets.test.js. Plain declarations only, every name starting with
// SECRET_ or secret: the worker loads it as a classic script and the page script inside its closure.
//
// Known formats, always on (every level, testing included, and on Relaxed origins): [kind, pattern, check?]. Group
// `pre` is the public prefix a placeholder keeps; group `lead` is text before the secret that stays (a parameter
// name, a connection string's user); the rest of the match is the secret. Without a check, the part after the prefix
// must mix letters and digits and not be words joined by dashes (secretFormatBody).
const SECRET_FORMATS = [
  ['private-key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|[A-Za-z0-9+/=\s:,.-]*)/g, () => true],
  ['anthropic', /(?<![\w-])(?<pre>sk-ant-(?:[a-z]+\d*-)?)[\w-]{20,}/g],
  ['openai', /(?<![\w-])(?<pre>sk-(?:proj-|svcacct-|admin-|None-)?)(?!ant-)[\w-]{20,}/g],
  ['github', /(?<![\w-])(?<pre>gh[pousr]_)[A-Za-z0-9]{30,}/g],
  ['github', /(?<![\w-])(?<pre>github_pat_)\w{40,}/g],
  ['slack', /(?<![\w-])(?<pre>xox[abposr]-)[A-Za-z0-9-]{10,}/g],
  ['slack', /(?<![\w.-])(?<pre>(?:xoxe\.)?xapp-)\d-[A-Z0-9]{8,14}-\d{10,14}-[A-Za-z0-9]{32,64}(?![\w-])/g],
  ['slack-webhook', /(?<pre>https:\/\/hooks\.slack\.com\/services\/)[A-Za-z0-9_/-]{20,}/g],
  ['discord-webhook', /(?<pre>https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/)\d+\/[\w-]{30,}/g],
  ['discord-bot', /(?<![\w.-])[MNO][\w-]{22,26}\.[\w-]{6}\.[\w-]{27,43}(?![\w.-])/g, value => secretDiscord(value)],
  ['aws', /(?<![A-Za-z0-9])(?<pre>AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g],
  ['aws-secret', /(?<=(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}[\s,;:|"'=]{1,6})[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g],
  ['google', /(?<![\w-])(?<pre>AIza)[\w-]{35}(?![\w-])/g],
  ['google-oauth', /(?<![\w-])(?<pre>ya29\.)[\w-]{20,}/g],
  ['google-oauth', /(?<![\w-])(?<pre>GOCSPX-)[\w-]{20,}/g],
  ['gitlab', /(?<![\w-])(?<pre>gl(?:pat|ptt|rt|rtr|dt|cbt|jsrt|oas|ft|imt|agent|wt|soat|ffct)-)[\w-]{20,}/g, value => secretPrefixed(value)],
  ['vault', /(?<![\w.-])(?<pre>hv[sbr]\.)[\w-]{24,}(?:\.[\w-]+)?(?![\w.-])/g, value => secretPrefixed(value)],
  ['databricks', /(?<![\w-])(?<pre>dapi)[a-f0-9]{32}(?![\w-])/g, () => true],
  ['notion', /(?<![\w-])(?<pre>ntn_)[A-Za-z0-9]{40,}(?![\w-])/g, value => secretPrefixed(value)],
  ['cloudflare', /(?<![\w-])(?<pre>cf(?:ut|at|k)_)[A-Za-z0-9]{40}[a-f0-9]{8}(?![\w-])/g, value => secretPrefixed(value)],
  ['azure-storage', /(?<lead>(?<![\w])AccountKey=)[A-Za-z0-9+/]{86}==(?=$|[\s;,"'<>])/gi, () => true],
  ['telegram-bot', /(?<![\w:-])\d{6,12}:AA[\w-]{33}(?![\w-])/g, () => true],
  // SK identifies a Twilio API key. Its unprefixed secret is too generic for a format rule.
  ['twilio', /(?<![\w-])(?<pre>SK)[a-fA-F0-9]{32}(?![\w-])/g, () => true],
  ['stripe', /(?<![\w-])(?<pre>(?:sk|rk)_(?:live|test)_)[A-Za-z0-9]{16,}/g],
  ['stripe-webhook', /(?<![\w-])(?<pre>whsec_)[A-Za-z0-9+/=]{20,}/g],
  ['npm', /(?<![\w-])(?<pre>npm_)[A-Za-z0-9]{36,}/g],
  ['pypi', /(?<![\w-])(?<pre>pypi-AgEI)[\w-]{50,}/g],
  ['huggingface', /(?<![\w-])(?<pre>hf_)[A-Za-z0-9]{30,}/g],
  ['groq', /(?<![\w-])(?<pre>gsk_)[A-Za-z0-9]{40,}/g],
  ['xai', /(?<![\w-])(?<pre>xai-)[A-Za-z0-9]{40,}/g],
  ['replicate', /(?<![\w-])(?<pre>r8_)[A-Za-z0-9]{30,}/g],
  ['sendgrid', /(?<![\w-])(?<pre>SG\.)[\w-]{16,}\.[\w-]{16,}/g],
  ['digitalocean', /(?<![\w-])(?<pre>do[por]_v1_)[a-f0-9]{64}/g],
  ['shopify', /(?<![\w-])(?<pre>shp(?:at|ss|ca|pa)_)[a-fA-F0-9]{32}/g],
  ['linear', /(?<![\w-])(?<pre>lin_api_)[A-Za-z0-9]{40}/g],
  ['postman', /(?<![\w-])(?<pre>PMAK-)[a-f0-9]{24}-[a-f0-9]{34}/g],
  ['supabase', /(?<![\w-])(?<pre>sbp_)[a-f0-9]{40}/g],
  ['atlassian', /(?<![\w-])(?<pre>ATATT)[\w=-]{50,}/g],
  ['jwt', /(?<![\w-])(?<pre>eyJ)[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{10,}/g],
  // A signed or secret URL parameter (query or fragment): the value goes, the origin, path and name stay.
  ['url-param', /(?<lead>[?&#;](?:[\w.-]*[_.-])?(?:token|key|secret|sig|signature|code|auth|session|sessionid|password|passwd|pwd|apikey|credential)=)(?!\[secret:)[^&#\s"'<>\]]{6,}/gi, () => true],
  // A connection string's password: scheme://user:PASSWORD@host.
  ['password', /(?<lead>(?<![\w+.-])[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@?#[\]]{1,100}:)(?!\[secret:)[^\s@/?#[\]]{1,200}(?=@)/gi, value => !/^(?:\*+|x+|•+)$/i.test(value)],
  ['card', /(?<![\w-])(?:\d[ -]?){12,18}\d(?![\d-])/g, value => secretCard(value)],
];
// Generic and context rules (Standard and Strict; off on Relaxed origins). A candidate is a run of 20 or more key
// characters; it counts only next to a word that says key, token, secret, password, bearer, credential or recovery
// code (in the 60 characters before it or in the label the caller passes), or anywhere on a secret page or in Strict.
const SECRET_CANDIDATE = /(?<![\w+/-])[\w+/-]{20,}={0,2}(?![\w+/=-])/g;
const SECRET_CONTEXT = /(?<![A-Za-z])(?:api[\s_-]?keys?|keys?|tokens?|secrets?|passwords?|passwd|passphrase|passcode|bearer|credentials?|auth(?:orization)?|recovery[\s_-]?codes?|backup[\s_-]?codes?)(?![A-Za-z])/i;
const SECRET_CONTEXT_CHARS = 60;
// A base32 TOTP seed ("JBSW Y3DP EHPK 3PXP") next to setup key / authenticator wording.
const SECRET_TOTP = /(?<![A-Za-z0-9])(?:[A-Za-z2-7]{4}[ -]?){3,15}[A-Za-z2-7]{4}(?![A-Za-z0-9])/g;
const SECRET_TOTP_CONTEXT = /(?<![A-Za-z])(?:setup[\s_-]?key|secret[\s_-]?key|authenticator|two[\s-]?factor|2fa|mfa|totp|otp)(?![A-Za-z])/i;
const SECRET_TOTP_CHARS = 160;
// Recovery and backup codes in the list under such a heading.
const SECRET_RECOVERY = /(?<![A-Za-z0-9-])(?:[A-Za-z0-9]{4,6}-[A-Za-z0-9]{4,6}|\d{4}[ -]\d{4}|[A-Za-z0-9]{8,16})(?![A-Za-z0-9-])/g;
const SECRET_RECOVERY_CONTEXT = /(?<![A-Za-z])(?:recovery|backup)[\s_-]?(?:codes?|keys?)(?![A-Za-z])/i;
const SECRET_RECOVERY_CHARS = 400;
// An environment variable row: an UPPER_SNAKE name that says key, token, secret, password or DSN (or DATABASE_URL),
// then its value.
const SECRET_ENV = /(?<lead>(?<![A-Za-z0-9_])(?<name>[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?![A-Za-z0-9_])["']?[ \t]*(?:[=:|\t\n][ \t]*|[ \t]+)["']?)(?!\[secret:)[^\s"'|,;]{6,}/g;
const SECRET_ENV_NAME = /(?:^|_)[A-Z0-9]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|DSN|PRIVATE|CREDENTIALS?)[A-Z0-9]*(?:_|$)|^DATABASE_URL$/;
// "Password: X" (a temporary password, a generated one).
const SECRET_PASSWORD_LABEL = /(?<lead>(?<![A-Za-z])(?:password|passwd|passphrase|passcode|pwd)(?![A-Za-z])\s*(?:is\s+)?[:=]\s*["']?)(?!\[secret:)[^\s"'<>]{6,64}/gi;
// Pages that exist to show credentials: their paths and their top headings. There the generic rule needs no context.
const SECRET_PAGE_PATH = /\/(?:api[-_]?keys|credentials|security|2fa|mfa|totp|recovery(?:[-_]codes)?|personal[-_]access[-_]tokens|access[-_]tokens|service[-_]?accounts|webhooks|secrets)(?=\/|$)|\/settings\/(?:[^/]+\/)*tokens(?=\/|$)/i;
const SECRET_PAGE_HEADING = /(?<![A-Za-z])(?:api[\s-]keys?|access[\s-]tokens?|personal access tokens?|environment variables|recovery codes|backup codes|secret keys?|signing secrets?|credentials|two-factor authentication|authenticator app)(?![A-Za-z])/i;
// Kinds whose placeholder names only the kind; the generic kind names nothing.
const SECRET_BARE = new Set(['password', 'private-key', 'totp', 'recovery-code', 'url-param']);
// Every rule needs one of these (a digit in the value, a private-key header, a parameter, a URL password, a label's
// colon, an UPPER_SNAKE name, or a format that may contain only letters): text without any is skipped at once.
const SECRET_HINT = /\d|PRIVATE KEY|[=:@_]|hv[sbr]\.|gl(?:pat|ptt|rt|rtr|dt|cbt|jsrt|oas|ft|imt|agent|wt|soat|ffct)-|dapi|SK|[MNO][A-Za-z_-]{22,26}\./;

// A Discord bot token's first segment encodes a decimal user id, not an arbitrary base64 document or hash.
function secretDiscord(value) {
  const head = value.split('.')[0];
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let bits = 0;
  let width = 0;
  let digits = 0;
  for (const char of head) {
    bits = (bits << 6) | alphabet.indexOf(char);
    width += 6;
    if (width < 8) continue;
    width -= 8;
    const byte = (bits >>> width) & 255;
    if (byte < 48 || byte > 57) return false;
    digits++;
  }
  return digits >= 17 && digits <= 20 && (bits & ((1 << width) - 1)) === 0;
}

function secretLuhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/** A payment card number: 13-19 digits, a card network's prefix, card grouping (or none) and a valid Luhn digit. */
function secretCard(value) {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/.test(digits)) return false;
  if (!/^(?:4|5[1-5]|2[2-7]|3[47]|3[0689]|35|6(?:011|5|4[4-9]|2))/.test(digits)) return false;
  const groups = value.split(/[ -]/).map(group => group.length);
  if (groups.length > 1) {
    const fours = groups.slice(0, -1).every(length => length === 4) && groups.at(-1) <= 4;
    const amex = groups.length === 3 && groups[0] === 4 && groups[1] === 6 && groups[2] >= 4 && groups[2] <= 5;
    if (!fours && !amex) return false;
  }
  return secretLuhn(digits);
}

/** Shannon entropy in bits per character. */
function secretEntropy(token) {
  const counts = new Map();
  for (const char of token) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / token.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * A generic key-shaped token: letters and digits mixed, at least 3.5 bits per character, not a path ("/a/b/c", or
 * "8080/qa/i18n/page": slashes between short segments) and not words and numbers joined by dashes
 * ("screenshot-2024-01-01-at-10").
 */
function secretKeyShaped(token) {
  const bare = token.replace(/=+$/, '');
  if (bare.length < 20 || !/[A-Za-z]/.test(bare) || !/\d/.test(bare)) return false;
  if (/^\/|\/\/|\/$|(?:^|\/)[a-z]{3,}(?:[-_][a-z]+)*\//.test(bare)) return false;
  if (bare.includes('/') && bare.split('/').every(segment => segment.length < 12)) return false;
  const parts = bare.split(/[-_./+]+/).filter(Boolean);
  if (parts.length >= 2 && parts.every(part => /^[A-Za-z]+$/.test(part) || /^\d+$/.test(part))) return false;
  return secretEntropy(bare) >= 3.5;
}

// Keep recognizable prose and environment-style word sequences out of distinctive prefix rules.
function secretPrefixed(value) {
  const body = value.replace(/^(?:gl\w+-|hv[sbr]\.|ntn_|cf\w+_)/, '');
  const words = body.split(/[-_.]+/);
  if (words.length >= 3 && words.every(word => /^[a-z]{3,}$/i.test(word) || /^\d+$/.test(word))) return false;
  if (/^(?:authentication|configuration|documentation|reference|example|production|runner|west|east)+$/i.test(body)) return false;
  return true;
}

/** The default format check: the part after the public prefix mixes letters and digits and is not dashed words. */
function secretFormatBody(value, match) {
  const body = value.slice((match.groups?.pre ?? '').length);
  if (!/[A-Za-z]/.test(body) || !/\d/.test(body)) return false;
  const parts = body.split(/[-_.]+/).filter(Boolean);
  return !(parts.length >= 3 && parts.every(part => /^[A-Za-z]+$/.test(part) || /^\d+$/.test(part)));
}

/** Whether a page is a credentials page: its path, or one of its top headings. */
function secretPageSignal(path, headings = []) {
  if (typeof path === 'string' && SECRET_PAGE_PATH.test(path)) return true;
  return headings.some(text => typeof text === 'string' && text.length <= 120 && SECRET_PAGE_HEADING.test(text));
}

/**
 * The secrets in `text`: [{start, end, kind, pre}] in order, never overlapping. `options.strict` applies the generic
 * rule without context (Strict, or a secret page); `options.relaxed` keeps the known formats only; `options.context`
 * is extra label text that counts as context (a column header, a field label).
 */
function secretFind(text, options = {}) {
  const spans = [];
  if (typeof text !== 'string' || text.length < 6 || !SECRET_HINT.test(text)) return spans;
  const push = (match, kind, check) => {
    const lead = match.groups?.lead ?? '';
    const value = match[0].slice(lead.length).replace(/\s+$/, '');
    if (!value || (check && !check(value, match))) return;
    const start = match.index + lead.length;
    spans.push({ start, end: start + value.length, kind, pre: match.groups?.pre ?? '' });
  };
  for (const [kind, pattern, check] of SECRET_FORMATS) {
    for (const match of text.matchAll(pattern)) push(match, kind, check ?? secretFormatBody);
  }
  if (!options.relaxed) {
    const extra = typeof options.context === 'string' ? options.context.slice(-200) : '';
    const before = (index, chars) => `${extra} ${text.slice(Math.max(0, index - chars), index)}`;
    for (const match of text.matchAll(SECRET_CANDIDATE)) {
      if (!secretKeyShaped(match[0])) continue;
      if (options.strict || SECRET_CONTEXT.test(before(match.index, SECRET_CONTEXT_CHARS))) push(match, 'generic');
    }
    for (const match of text.matchAll(SECRET_TOTP)) {
      const bare = match[0].replace(/[ -]/g, '');
      if (bare.length < 16 || !/[2-7]/.test(bare) || (bare !== bare.toUpperCase() && bare !== bare.toLowerCase())) continue;
      if (SECRET_TOTP_CONTEXT.test(before(match.index, SECRET_TOTP_CHARS))) push(match, 'totp');
    }
    if (SECRET_RECOVERY_CONTEXT.test(`${extra} ${text}`)) {
      for (const match of text.matchAll(SECRET_RECOVERY)) {
        if (!/\d/.test(match[0]) || (/^[A-Za-z0-9]+$/.test(match[0]) && !/[A-Za-z]/.test(match[0]) && match[0].length !== 8)) continue;
        if (SECRET_RECOVERY_CONTEXT.test(before(match.index, SECRET_RECOVERY_CHARS))) push(match, 'recovery-code');
      }
    }
    for (const match of text.matchAll(SECRET_ENV)) {
      const value = match[0].slice(match.groups.lead.length);
      if (!SECRET_ENV_NAME.test(match.groups.name) || /^[•*●·.x]+$/i.test(value)) continue;
      if (/[\d:/@.+=_-]/.test(value)) push(match, 'generic');
    }
    for (const match of text.matchAll(SECRET_PASSWORD_LABEL)) {
      const value = match[0].slice(match.groups.lead.length);
      if (/^[•*●·.x]+$/i.test(value) || !(/[\d\W_]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)))) continue;
      push(match, 'password');
    }
  }
  // Nothing inside a placeholder an earlier pass wrote (its tag or kind words) is a secret: redaction is idempotent.
  const placed = text.includes('[secret:') ? [...text.matchAll(/\[secret:[^\]]*\]/g)].map(m => [m.index, m.index + m[0].length]) : [];
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept = [];
  for (const span of spans) {
    if (placed.some(([start, end]) => span.start < end && span.end > start)) continue;
    const last = kept.at(-1);
    if (last && span.start < last.end) {
      // Overlap: the longer span wins; on a tie the earlier rule (a known format before the generic one).
      if (span.end - span.start > last.end - last.start) kept[kept.length - 1] = span;
      continue;
    }
    kept.push(span);
  }
  return kept;
}

/** A 53-bit string hash (cyrb53), base 36. Salted, it tags a value without revealing it. */
function secretHash(value, salt = '') {
  const text = `${salt}\u0000${value}`;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** The placeholder for one secret value; `id` is its number (or `~<hash>` before the worker numbers it). */
function secretPlaceholder(id, kind, value, pre = '') {
  if (kind === 'generic') return `[secret:${id}]`;
  if (SECRET_BARE.has(kind)) return `[secret:${id} ${kind === 'url-param' ? 'param' : kind}]`;
  const body = kind === 'card' ? value.replace(/\D/g, '') : value;
  const tail = body.length - pre.length >= 16 || kind === 'card' ? body.slice(-4) : '';
  return `[secret:${id} ${kind} ${pre}…${tail} len ${body.length}]`;
}

/**
 * `text` with every secret replaced by its placeholder. `options` as secretFind, plus `id(value)` (the number a
 * value gets; default: `~` and its hash salted with `options.salt`).
 */
function secretRedactText(text, options = {}) {
  const spans = secretFind(text, options);
  if (!spans.length) return text;
  const idOf = typeof options.id === 'function' ? options.id : value => `~${secretHash(value, options.salt ?? '')}`;
  let out = '';
  let at = 0;
  for (const span of spans) {
    const value = text.slice(span.start, span.end);
    out += text.slice(at, span.start) + secretPlaceholder(idOf(value), span.kind, value, span.pre);
    at = span.end;
  }
  return out + text.slice(at);
}

/** A URL with its secrets redacted (known formats, signed parameters, a password): origin and path stay as they are. */
function secretRedactUrl(url, options = {}) {
  return secretRedactText(url, { ...options, relaxed: true, strict: false });
}
// </secret-rules>

// Domain roots the user approved keep Chrome's host permission https://*.<root>/* (requested by the popup inside the
// Approve click) only while their session lives (active or paused). It is removed when the session ends, unless the user
// turned on "Remember domain approvals" (chrome.storage.local.domainMemory) and the session was Read-only or Reversible:
// then it is kept for REMEMBER_MS (chrome.storage.local.rememberedSites, never extended). reconcileSites() enforces this
// on every session end, worker start, settings change and reconnect alarm; it only ever touches https://*.<root>/*
// patterns, never the manifest's required service permission.
const REMEMBER_MS = 24 * 60 * 60_000;
const REMEMBER_LEVELS = ['read-only', 'reversible'];
const MAX_REMEMBERED_SITES = 50;
const SITE_PERMISSION = /^https:\/\/\*\.[a-z0-9.-]+\/\*$/;
/** A host permission pattern this extension may request, track and remove: a domain root's only. */
function managedPattern(pattern) {
  return typeof pattern === 'string' && (SITE_PERMISSION.test(pattern) || /^https?:\/\/[^/*]+\/\*$/.test(pattern));
}

// Where "Open <host>" opens a request: its `url` when http(s) on one of its origins, else the first exact origin
// plus "/". Never taken from the popup; same rule as startTarget in permissions.js.
function requestTarget(request) {
  const origins = Array.isArray(request?.origins) ? request.origins.filter(entry => typeof entry === 'string') : [];
  let url = null;
  if (typeof request?.url === 'string' && /^https?:\/\//i.test(request.url)) {
    try {
      const parsed = new URL(request.url);
      if (!parsed.username && !parsed.password && originCovered(parsed.origin, origins)) url = parsed.href;
    } catch {
      // Not a URL: fall back to the first exact origin.
    }
  }
  if (!url) {
    const first = origins.find(entry => !entry.includes('*') && originOf(entry) === entry);
    if (first) url = `${first}/`;
  }
  if (!url) return null;
  const { origin, host } = new URL(url);
  return { url, origin, host };
}

// {requestId, leaseId, tabId, origin, origins, level, status, scope, sites, patterns}: `level` is what the user approved
// in the popup; `origin` is the tab's current origin; `scope` is 'domain' when the user approved the request's domain
// roots and Chrome granted their host permission (`sites`: those root entries, `patterns`: their permission patterns).
let session = null;
// Host permission patterns a start in progress is about to use (reconcileSites keeps them).
let pendingPatterns = [];
// When each https://*.<root>/* permission was granted (chrome.permissions.onAdded): the popup requests it in the Approve
// click and only then sends `start`, so a reconcile in between must not take it away. Kept for RECENT_GRANT_MS.
const recentGrants = new Map();
const RECENT_GRANT_MS = 60_000;
// "Open <host>" with "All of <root>" in progress: the popup's intent, sent before Chrome's prompt, which can close the
// popup before its own `open` is sent. { requestId, level, patterns, at, running }; see openFromIntent.
let openIntent = null;
const OPEN_INTENT_MS = 60_000;
// The user's testing environments (chrome.storage.local.permissions.testingOrigins), kept current from storage.
let testingOrigins = [];
// The user's per-request call budget (chrome.storage.local.budget {maxCalls, maxMs}; null: not set), reported to the
// daemon in the hello and in a `settings` message on every change, and the budget the daemon says is in effect
// ({maxCalls, maxMs, source}), shown by the popup.
let budget = null;
let budgetLoaded = false;
let effectiveBudget = null;
// This install's browser identity ({id, product, name, version}; browserIdentity()), the browsers the service has
// connected ([{id, product, name}]), and why the connection is held back: 'superseded' (this browser's newer
// connection took over), 'replaced' (an older service keeps replacing this browser with another), or null.
let identity = null;
let connectedBrowsers = [];
let conflict = null;
let supersededAt = 0;
// How often this worker gave up its id after a refusal: once, then it stops (conflict 'identity') until the popup opens.
let identityResets = 0;
const replacedCloses = [];
// The FAI service's update state (docs/REFERENCE.md "Updates"): a newer release, the last install. Shown by the popup.
let updateInfo = null;
// "Open requested pages right away" (chrome.storage.local.openRightAway): on unless the user turned it off (an absent
// value is on). Reported with the budget, so the daemon can tell the agent whether the page opened by itself.
let openRightAway = true;
// Tab access belongs to each explicit approval; legacy global settings are ignored.
// Browser match patterns omit ports; runtime origin checks still require the exact approved origin.
function taskOriginPattern(origin) {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
}
// {endpoint, secret}: the saved FAI service address and pairing secret.
let pairing = null;
let socket = null;
let socketOpen = false;
let wsFailures = 0;
let backoffIndex = 0;
let reconnectTimer = null;
let fallbackUntil = 0;
let longPolling = false;
let pollController = null;
// Set once a hello was answered on the current transport.
let connected = false;
let transportName = 'none';
// The last native pairing outcome for the popup: 'paired', 'missing' (host not installed), 'error' or null (not tried).
let nativeState = null;
let nativeAt = 0;
let nativePairing = null;
let requests = [];
let refSequence = 0;
const replies = new Map();
const cancelled = new Set();
// Resolved whenever a connection attempt settles (hello answered, or the attempt failed).
let attemptWaiters = [];
let lastCapture = 0;
// Resolves once the most recent capture has taken its frame. An execute waits on it so an action can never
// change the page between a capture's revision check and captureVisibleTab().
let captureGate = Promise.resolve();
let creatingOffscreen = null;
// Values this worker filled as secrets (a fill the host marked sensitive, or one into a password input), most recent
// last. Screenshot annotations never carry them: not the action's text, and not a page label that echoes them.
const sensitiveTexts = new Set();
const SENSITIVE_MAX = 20;
const SENSITIVE_MIN_LENGTH = 3;
// Secret redaction (src/secrets.js): the user's setting (chrome.storage.local.secretRedaction {mode: 'standard' |
// 'strict', relaxed: [origins]}; never config.json, which an agent with a shell could edit). page.js receives it with
// every call and scrubs what it returns; this worker numbers the page's `~<hash>` tags per session.
let secretRedaction = { mode: 'standard', relaxed: [] };
// Secret handles (docs/REFERENCE.md "Secret handles"): the salt page.js tags values with, the session number of each
// tag (1, 2, 3 ...) and the vault: number -> { value, kind, pre, origin, at } for values page.js redacted from page text
// or a read-only field (never a card number or a URL parameter). Values never leave this worker except into the one
// field, or onto the clipboard, the user approves each time (fill_secret, copy_secret). Memory only, never storage: a
// restarted worker has no session to use them in. A session that takes over from a live one (the agent's next approved
// request) keeps the vault, so a key read on one site can be pasted on another; stopping (the user, a release, an
// expiry) clears it, and an entry lapses VAULT_TTL_MS after it was last seen.
const VAULT_KEY = '__faiVault';
const VAULT_MAX = 50;
const VAULT_TTL_MS = 30 * 60_000;
let secretVault = newVault();
function newVault() {
  return { salt: newSecretSalt(), ids: new Map(), entries: new Map() };
}
function newSecretSalt() {
  return globalThis.crypto?.randomUUID?.() ?? `${Math.random()}:${Date.now()}`;
}

class ExtensionError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const ignore = promise => promise?.catch?.(() => {});

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

// The saved FAI service address must be plain http on 127.0.0.1; the pairing secret is only ever sent there.
function serviceEndpoint(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) {
    throw new Error('The FAI service address must be on http://127.0.0.1');
  }
  return url.origin;
}

function validPairing(endpoint, secret) {
  if (typeof secret !== 'string' || !secret) return null;
  try {
    return { endpoint: serviceEndpoint(endpoint), secret };
  } catch {
    return null;
  }
}

// --- state published to the popup ----------------------------------------------------------------------------

function storeSession(values) {
  try {
    ignore(chrome.storage.session?.set?.(values));
  } catch {
    // storage.session is unavailable in some test contexts.
  }
}

function connectionView() {
  return { connected, transport: connected ? transportName : 'none', budget: effectiveBudget, paired: Boolean(pairing),
    native: nativeState, ...(updateInfo ? { update: updateInfo } : {}),
    ...(identity ? { browserId: identity.id } : {}), ...(connectedBrowsers.length ? { browsers: connectedBrowsers } : {}),
    ...(conflict ? { conflict } : {}) };
}

// --- browser identity ------------------------------------------------------------------------------------------

// The product this browser is, by feature (Firefox builds carry gecko settings) and the User-Agent Client Hints brand.
function detectProduct() {
  const manifest = chrome.runtime.getManifest?.() ?? {};
  if (manifest.browser_specific_settings?.gecko) return { product: 'firefox', name: 'Firefox' };
  const nav = globalThis.navigator;
  if (nav?.brave) return { product: 'brave', name: 'Brave' };
  const brands = (nav?.userAgentData?.brands ?? []).map(entry => String(entry?.brand ?? ''));
  const known = [['Microsoft Edge', 'edge', 'Edge'], ['Brave', 'brave', 'Brave'], ['Opera', 'opera', 'Opera'],
    ['Vivaldi', 'vivaldi', 'Vivaldi'], ['Google Chrome', 'chrome', 'Chrome']];
  for (const [brand, product, name] of known) {
    if (brands.some(item => item === brand || item.startsWith(`${brand} `))) return { product, name };
  }
  return { product: 'chromium', name: 'Chromium' };
}

function newBrowserId() {
  const uuid = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  return `b-${uuid.replace(/[^A-Za-z0-9]/g, '').slice(0, 24)}`;
}

// This install's identity: the id saved in chrome.storage.local (created once), the product and its version.
async function browserIdentity() {
  if (identity) return identity;
  const saved = await chrome.storage.local.get(['browserId']).catch(() => ({}));
  let id = typeof saved?.browserId === 'string' && BROWSER_ID.test(saved.browserId) ? saved.browserId : null;
  if (!id) {
    id = newBrowserId();
    await chrome.storage.local.set({ browserId: id }).catch(() => {});
  }
  const { product, name } = detectProduct();
  let version = null;
  try {
    const info = await globalThis.browser?.runtime?.getBrowserInfo?.();
    if (typeof info?.version === 'string') version = info.version;
  } catch {
    // Not Firefox.
  }
  if (!version) {
    const brands = globalThis.navigator?.userAgentData?.brands ?? [];
    version = brands.find(entry => /Chrom|Edge|Brave|Opera|Vivaldi/.test(String(entry?.brand)))?.version ?? null;
  }
  identity = { id, product, name, version: typeof version === 'string' ? version.slice(0, 20) : null };
  return identity;
}

// Whether a request is meant for this browser: one that names no browser (an older service), or names this one.
// The service marks each request `browser.mine` for this connection and never sends another browser's id; a
// service from before that sends ids, compared with this install's own.
function here(request) {
  if (typeof request?.browser?.mine === 'boolean') return request.browser.mine;
  return !request?.browser?.id || !identity || request.browser.id === identity.id;
}

// --- updates ---------------------------------------------------------------------------------------------------

const PLAIN_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const RELEASE_NOTES = 'https://github.com/jedbjorn/fai-browser/releases/tag/v';
const INSTALL_STATES = ['running', 'succeeded', 'failed', 'rolled_back'];
const CHECK_STATUSES = ['never', 'ok', 'not_found', 'error', 'rate_limited'];

/**
 * The daemon's update view, reduced to what the popup shows: versions, a release-notes link, the last install, and
 * the last check's outcome (Advanced, "Check for updates").
 */
function cleanUpdate(value) {
  if (!value || typeof value !== 'object' || !PLAIN_VERSION.test(String(value.current))) return null;
  const latest = PLAIN_VERSION.test(String(value.latest)) ? value.latest : null;
  const install = value.install && INSTALL_STATES.includes(value.install.state) ? {
    state: value.install.state,
    to: PLAIN_VERSION.test(String(value.install.to)) ? value.install.to : null,
    at: typeof value.install.at === 'string' && Number.isFinite(Date.parse(value.install.at)) ? value.install.at : null,
    message: typeof value.install.message === 'string' ? value.install.message.slice(0, 400) : '',
  } : null;
  return { current: value.current, latest, available: value.available === true && Boolean(latest),
    installable: value.installable !== false,
    installer: value.installer === true,
    notesUrl: latest && value.notesUrl === `${RELEASE_NOTES}${latest}` ? value.notesUrl : null, install,
    checkedAt: typeof value.checkedAt === 'string' && Number.isFinite(Date.parse(value.checkedAt)) ? value.checkedAt : null,
    status: CHECK_STATUSES.includes(value.status) ? value.status : null,
    error: typeof value.error === 'string' && /^[a-z0-9_]{1,40}$/.test(value.error) ? value.error : null };
}

function newerVersion(a, b) {
  if (!PLAIN_VERSION.test(String(a)) || !PLAIN_VERSION.test(String(b))) return false;
  const [x, y] = [a, b].map(text => text.split('.').map(Number));
  for (let index = 0; index < 3; index++) if (x[index] !== y[index]) return x[index] > y[index];
  return false;
}

async function readUpdate(action = 'status') {
  const data = await send('update', { action });
  updateInfo = cleanUpdate(data?.update) ?? updateInfo;
  publishConnection();
  return data;
}

// After an update the new FAI service answers with a newer version than the files this extension loaded. A
// Chromium-family browser loads extension/ unpacked from the checkout, so a reload picks up the new files; the signed
// Firefox add-on updates itself (update_url) and never reloads here. Once per service version, never during a session.
async function reloadForUpdate(daemonVersion) {
  const manifest = chrome.runtime.getManifest?.() ?? {};
  if (manifest.browser_specific_settings?.gecko || typeof chrome.runtime.reload !== 'function') return;
  if (session || !newerVersion(daemonVersion, manifest.version)) return;
  const { updateReloadedFor } = await chrome.storage.local.get(['updateReloadedFor']);
  if (updateReloadedFor === daemonVersion) return;
  await chrome.storage.local.set({ updateReloadedFor: daemonVersion });
  chrome.runtime.reload();
}

function publishConnection() {
  storeSession({ connection: connectionView() });
  updateBadge();
}

function setRequests(list, browsers) {
  requests = Array.isArray(list) ? list.filter(item => item && typeof item.requestId === 'string') : [];
  if (Array.isArray(browsers)) {
    // {product, name, self}: names only (no ids), `self` for this browser.
    connectedBrowsers = browsers.filter(item => item && typeof item === 'object')
      .map(item => ({ product: String(item.product ?? '').slice(0, 24), name: String(item.name ?? '').slice(0, 48),
        self: item.self === true || (typeof item.id === 'string' && item.id === identity?.id) }));
    publishConnection();
  }
  let pruned = false;
  for (const id of currentTabPages.keys()) {
    if (!requests.some(item => item.requestId === id && item.state === 'pending')) { currentTabPages.delete(id); pruned = true; }
  }
  if (pruned) ignore(saveCurrentTabs());
  syncBundles();
  updateBadge();
  ignore(expireArms(true));
  promptChain = promptChain.then(async () => {
    const saved = await chrome.storage.session?.get?.(['currentTabPages']) ?? {};
    for (const [id, entry] of saved.currentTabPages ?? []) {
      if (requests.some(item => item.requestId === id && item.state === 'pending') && !currentTabPages.has(id)) currentTabPages.set(id, entry);
    }
    if (saved.currentTabPages?.length || currentTabPages.size) await saveCurrentTabs();
    await showApproval();
  }).catch(() => {});
}

// The request window: the popup page in a small window of its own near the last-focused browser window's toolbar, never
// a centered dialog and never the toolbar popup (spec #87 "Approvals are always popups": the transient toolbar popup
// closes at the first click elsewhere). Requests already shown are kept in storage.session, so a worker restart does
// not show them again. Off under Permissions (approvalWindow: false). The agent's ask for more on the task this browser
// runs is not shown here: it joins the tab's approval bundle (approve.html, see "Approval bundles").
const APPROVAL_PAGE = 'popup.html?window=1';
const APPROVAL_SIZE = { width: 420, height: 620 };
const POPUP_WINDOW_INSET = { right: 24, top: 90 };
const SHOWN_KEEP = 100;
let promptChain = Promise.resolve();
const CURRENT_TAB_REFUSAL = 'This tab cannot be shared with an agent.';
const CURRENT_TAB_SETTLE_MS = 1000;
const currentTabPages = new Map();
let requestWindowId = null;
let focusHistory = Promise.resolve();
chrome.windows?.onFocusChanged?.addListener(id => {
  if (!Number.isInteger(id) || id < 0) return;
  focusHistory = focusHistory.then(async () => {
    const window = await chrome.windows.get(id).catch(() => null);
    if (!window || window.type === 'normal') await chrome.storage.session?.set?.({ lastNormalWindowId: id });
  }).catch(() => {});
});

// Snapshot once, before any request window takes focus. Keep in extension session storage only: sending even an
// eligibility bit to the daemon would tell the asking agent something about a personal tab before the click.
async function snapshotCurrentTabs(ids, shown) {
  await focusHistory;
  const saved = await chrome.storage.session?.get?.(['currentTabPages']) ?? {};
  for (const [id, entry] of saved.currentTabPages ?? []) if (!currentTabPages.has(id)) currentTabPages.set(id, entry);
  for (const id of ids) {
    if (!requests.find(item => item.requestId === id)?.currentTab || currentTabPages.has(id)) continue;
    let window = shown.includes(id) ? null : await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    // Firefox ignores windowTypes. Its active tabs also report equal lastAccessed values, so use focus history.
    if (window && window.type === 'normal') await chrome.storage.session?.set?.({ lastNormalWindowId: window.id });
    if (window && window.type !== 'normal') {
      const history = await chrome.storage.session?.get?.(['lastNormalWindowId']) ?? {};
      window = Number.isInteger(history.lastNormalWindowId)
        ? await chrome.windows.get(history.lastNormalWindowId).catch(() => null) : null;
    }
    let page = null;
    if (!shown.includes(id) && window?.type === 'normal' && !window.incognito && Number.isInteger(window.id)) {
      const [tab] = await chrome.tabs.query({ active: true, windowId: window.id }).catch(() => []);
      if (Number.isInteger(tab?.id) && tab.windowId === window.id && !tab.incognito && /^https?:\/\//.test(tab.url ?? '')) {
        page = { windowId: window.id, tabId: tab.id, origin: new URL(tab.url).origin, title: String(tab.title ?? '').slice(0, 300) };
      }
    }
    currentTabPages.set(id, { page, shownAt: Date.now(), retry: -1 });
  }
  // Retain only requests still waiting. A completed request never needs its personal candidate again.
  for (const id of currentTabPages.keys()) if (!requests.some(item => item.requestId === id && item.state === 'pending')) currentTabPages.delete(id);
  await saveCurrentTabs();
}

async function saveCurrentTabs() {
  await chrome.storage.session?.set?.({ currentTabPages: [...currentTabPages] });
  storeSession({ requests: requestsView() });
}

async function currentTabsShown(ids) {
  if (!ids.some(id => currentTabPages.has(id))) return;
  for (const id of ids) {
    const entry = currentTabPages.get(id);
    if (entry) { entry.shownAt = Date.now(); entry.lastOpenedAt = Date.now(); entry.retry = requests.find(item => item.requestId === id)?.currentTabRetry ?? 0; }
  }
  await saveCurrentTabs();
}

let currentTabCloseFlush = null;
function flushCurrentTabClosures() {
  if (!connected) return Promise.resolve();
  if (currentTabCloseFlush) return currentTabCloseFlush;
  currentTabCloseFlush = (async () => {
    const saved = await chrome.storage.session?.get?.(['closedCurrentTabRequests']) ?? {};
    for (const requestId of saved.closedCurrentTabRequests ?? []) {
      try { await send('deny', { requestId, reason: 'cannot_share' }); }
      catch (error) { if (!['request_not_pending', 'no_request'].includes(error.code)) return; }
      const latest = await chrome.storage.session?.get?.(['closedCurrentTabRequests']) ?? {};
      await chrome.storage.session?.set?.({ closedCurrentTabRequests: (latest.closedCurrentTabRequests ?? []).filter(id => id !== requestId) });
    }
  })().finally(() => { currentTabCloseFlush = null; });
  return currentTabCloseFlush;
}

async function currentTabClick(requestId, sender) {
  const request = requests.find(item => item.requestId === requestId && item.currentTab && item.state === 'pending');
  const entry = currentTabPages.get(requestId);
  if (!request || !entry) throw new Error('The current-tab request and snapshot have not loaded. Wait for the card.');
  const stored = await chrome.storage.session?.get?.(['approvalWindowId']) ?? {};
  const surface = approvalSurface(sender);
  if (!(fromChatPanel(sender) || fromToolbarPopup(sender) || (sender.url === chrome.runtime.getURL(APPROVAL_PAGE)
    && (!sender.tab || sender.tab.windowId === stored.approvalWindowId)))) {
    throw new Error('Choose Use or Act in the FAI request window or toolbar popup.');
  }
  if (!entry.shownAt || Date.now() - entry.shownAt < CURRENT_TAB_SETTLE_MS) throw new Error('Wait a moment for the request window to settle.');
  return entry;
}

async function tabForCurrentRequest(requestId, sender) {
  const entry = await currentTabClick(requestId, sender);
  if (!entry.page) throw new Error(CURRENT_TAB_REFUSAL);
  const page = entry.page;
  const recheck = async (data = null) => {
    const tab = await chrome.tabs.get(page.tabId).catch(() => null);
    const window = await chrome.windows.get(page.windowId).catch(() => null);
    if (!tab || tab.id !== page.tabId || tab.windowId !== page.windowId || tab.incognito || window?.incognito
      || window?.type !== 'normal' || !/^https?:\/\//.test(tab.url ?? '') || new URL(tab.url).origin !== page.origin) {
      if (!data) await send('deny', { requestId, reason: 'tab_changed' });
      throw new Error('The page changed. Nothing was shared.');
    }
    return tab;
  };
  const tab = await recheck();
  await chrome.tabs.update(page.tabId, { active: true });
  await chrome.windows.update(page.windowId, { focused: true });
  // Site access and connection work may await before binding. Check the same snapshot again at the actual send.
  return { ...tab, approvalGuard: recheck, currentTab: true, modalPattern: taskOriginPattern(page.origin) };
}

async function popupWindowPlacement(size) {
  const parent = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const left = Number.isInteger(parent?.left) ? parent.left : 0;
  const top = Number.isInteger(parent?.top) ? parent.top : 0;
  const width = Number.isInteger(parent?.width) ? parent.width : 1280;
  return {
    left: Math.max(left, left + width - size.width - POPUP_WINDOW_INSET.right),
    top: top + POPUP_WINDOW_INSET.top,
  };
}

async function createPopupWindow(url, size) {
  return chrome.windows.create({ url, type: 'popup', ...size, ...await popupWindowPlacement(size), focused: true });
}

async function showApproval() {
  const stored = (await chrome.storage.session?.get?.(['shownRequests', 'approvalWindowId'])) ?? {};
  const shown = Array.isArray(stored.shownRequests) ? stored.shownRequests : [];
  // A request the live session already serves needs no window.
  const served = session && ['active', 'paused'].includes(session.status) ? session.requestId : null;
  // Only the requests meant for this browser: another browser shows its own (this popup lists them with Open here).
  // The composer already has an explicit grant in flight. Its fast-joining chat must not open another approval
  // surface while that same click finishes binding; an unanswered or failed click returns to the ordinary flow.
  const pending = requests.filter(item => item.state === 'pending' && here(item)
    && !(item.invite?.automatic && !item.currentTab && [...chatPageHolds.values()].some(hold => hold.tabId === item.invite.tabId)))
    .map(item => item.requestId);
  requestWindowId = stored.approvalWindowId ?? null;
  if (pending.some(id => requests.find(item => item.requestId === id)?.currentTab)) await snapshotCurrentTabs(pending, shown);
  const fresh = pending.filter(id => id !== served && (!shown.includes(id) || (currentTabPages.has(id)
    && currentTabPages.get(id).retry !== (requests.find(item => item.requestId === id).currentTabRetry ?? 0))));
  // The agent's asks for more on an approved task (issue #30): shown once each, always in the window (its page is
  // already open), keyed by the ask's time.
  const asks = requests.filter(item => item.ask && ['active', 'paused'].includes(item.state) && here(item) && !askBundled(item))
    .map(item => `${item.requestId}#${item.ask.at}`).filter(key => !shown.includes(key));
  const open = Number.isInteger(requestWindowId) && await chrome.windows.get(requestWindowId).then(Boolean, () => false);
  for (let i = fresh.length - 1; i >= 0; i--) {
    const entry = currentTabPages.get(fresh[i]);
    if (entry?.lastOpenedAt && (open || Date.now() - entry.lastOpenedAt < 60_000)) {
      entry.retry = requests.find(item => item.requestId === fresh[i])?.currentTabRetry ?? 0;
      fresh.splice(i, 1);
    }
  }
  if (currentTabPages.size) await saveCurrentTabs();
  if (!fresh.length && !asks.length) return;
  await chrome.storage.session?.set?.({ shownRequests: [...shown, ...fresh, ...asks].slice(-SHOWN_KEEP) });
  if (!pairing) return;
  const settings = await chrome.storage.local.get(['approvalWindow', 'openRightAway']);
  // Opening requested pages is independent of approval. Every page still needs an explicit Use or Act choice.
  let left = fresh;
  if (settings.openRightAway !== false) {
    left = [];
    for (const id of fresh) {
      const request = requests.find(item => item.requestId === id);
      // A request the FAI tab already covers gets the window ("Approve on the FAI tab"), not a second page.
      const onFaiTab = served && session.origin && Array.isArray(request?.origins) && originCovered(session.origin, request.origins);
      const level = request ? rightAwayLevel(request) : null;
      // A FAI chat's invite binds the tab beside the chat: it is approved in the window, never opened anew.
      if (!request || onFaiTab || request.currentTab || request.invite?.automatic || !level || !requestTarget(request)) left.push(id);
      else await openAndArm(id, level, false).catch(() => left.push(id));
    }
  }
  if ((!left.length && !asks.length) || (settings.approvalWindow === false && !fresh.some(id => currentTabPages.has(id)))) return;
  const id = stored.approvalWindowId;
  if (Number.isInteger(id) && await chrome.windows.get(id).then(Boolean, () => false)) {
    await chrome.windows.update(id, { ...await popupWindowPlacement(APPROVAL_SIZE), focused: true });
    await currentTabsShown(fresh);
    return;
  }
  const created = await createPopupWindow(chrome.runtime.getURL(APPROVAL_PAGE), APPROVAL_SIZE);
  requestWindowId = created?.id ?? null;
  await chrome.storage.session?.set?.({ approvalWindowId: requestWindowId });
  await currentTabsShown(fresh);
}

// The tab the per-tab badge text was last set on (cleared when the session ends or moves).
let badgeTabId = null;

// On the driven tab only: … until an invited agent joins, ON while active after a join (or an ordinary approval),
// Ⅱ while paused. Everywhere: ? while a tab request waits for the user, Ⅱ for another paused request, else empty.
function updateBadge() {
  let text = '';
  let title = 'FAI Browser';
  const pendingCount = requests.filter(item => (item.state === 'pending' || (item.ask && item.state !== 'pending' && !askBundled(item)))
    && here(item)).length;
  const live = session && ['active', 'paused'].includes(session.status) ? session : null;
  const invite = live ? requests.find(item => item.requestId === live.requestId)?.invite : null;
  const waiting = (live?.inviteId || invite) && invite?.state !== 'joined';
  const tabText = live ? (live.status === 'active' ? waiting ? '…' : 'ON' : 'Ⅱ') : null;
  if (live?.status === 'active' && (live.inviteId || invite)) {
    const who = invite?.session ? inviteAgentLabel(invite.session) : 'your agent';
    title = waiting ? `FAI Browser: Waiting for ${who}` : 'FAI Browser: Agent joined';
  }
  try {
    if (badgeTabId !== null && badgeTabId !== live?.tabId) {
      // null clears the tab's own text, so it shows the global text again.
      ignore(chrome.action.setBadgeText({ tabId: badgeTabId, text: null }));
      ignore(chrome.action.setTitle?.({ tabId: badgeTabId, title: 'FAI Browser' }));
    }
    // Kept in storage.session too: per-tab text outlives this worker, so the next one clears it (unmarkLeftover).
    if (badgeTabId !== (live ? live.tabId : null)) ignore(chrome.storage.session?.set?.({ badgeTab: live ? live.tabId : null }));
    badgeTabId = live ? live.tabId : null;
    if (live) {
      ignore(chrome.action.setBadgeText({ tabId: live.tabId, text: tabText }));
      ignore(chrome.action.setTitle?.({ tabId: live.tabId, title }));
    }
  } catch {
    // The action API is unavailable in some test contexts.
  }
  const approving = [...bundles.values()].reduce((sum, bundle) => sum + bundle.entryIds.length + (bundle.askId ? 1 : 0), 0);
  if (approving) {
    text = '!';
    title = `FAI Browser: approve ${approving === 1 ? 'this' : `${approving} things`}?`;
  } else if (pendingCount) {
    text = '?';
    title = `FAI Browser: ${pendingCount} tab request${pendingCount === 1 ? '' : 's'} waiting`;
  } else if (requests.some(item => item.state === 'paused' && !item.stale && here(item) && item.requestId !== live?.requestId)) {
    text = 'Ⅱ';
  } else if (!pairing) {
    title = 'FAI Browser: not paired';
  } else if (conflict === 'superseded') {
    title = 'FAI Browser: another copy of this browser profile took the FAI connection';
  } else if (conflict === 'identity') {
    title = 'FAI Browser: the FAI service refused this browser\'s id';
  } else if (conflict === 'replaced') {
    title = 'FAI Browser: another browser keeps taking the FAI connection';
  } else if (!connected) {
    title = 'FAI Browser: daemon not running';
  }
  try {
    ignore(chrome.action.setBadgeText({ text }));
    if (text === '?') ignore(chrome.action.setBadgeBackgroundColor?.({ color: '#a66e20' }));
    if (text === '!') ignore(chrome.action.setBadgeBackgroundColor?.({ color: '#b3261e' }));
    ignore(chrome.action.setTitle?.({ title }));
  } catch {
    // The action API is unavailable in some test contexts.
  }
  // The same changes (an approval or ask waiting or answered, a pause) can change FAI's group titles.
  retitleFaiGroups();
}

async function setStatus(value, { preserveVault = false } = {}) {
  if (session) session.status = value;
  // A stopped session (the user, a release, an expiry) takes its secret handles with it.
  if (value === 'stopped' && !preserveVault) clearVault();
  // A stopped session is over (a pause can still be resumed): its domain host permissions go now.
  if (value === 'stopped' && session) releaseSites(session);
  // ... and its Test-site hook registration.
  if (value === 'stopped' && session?.devHooks) {
    session.devHooks = false;
    ignore(disarmDevHooks());
  }
  if (session) markTab(session);
  await chrome.storage.local.set({ status: value });
  updateBadge();
}

// --- FAI's tab group: one per normal window, holding every tab FAI arms or drives (spec #88), nothing in the page --

// Titled by the most urgent state of FAI's tabs in it: FAI ? (a tab waits for the user), FAI ⏸ (paused), else FAI.
const MARK_TITLE = { waiting: 'FAI ?', paused: 'FAI ⏸', active: 'FAI' };
const MARK_TITLES = Object.values(MARK_TITLE);
const MARK_COLOR = 'grey';
const NO_GROUP = -1; // chrome.tabGroups.TAB_GROUP_ID_NONE
// Group changes run one at a time, so joins, leaves and retitles never interleave.
let markChain = Promise.resolve();
// windowId -> the group this extension made there, also in storage.session.faiGroups so a restarted worker finds it.
// FAI only ever uses a group by an id it recorded, never by its title.
let faiGroups = null;
let retitleQueued = false;

async function loadFaiGroups() {
  if (faiGroups) return faiGroups;
  const { faiGroups: stored } = (await chrome.storage.session?.get?.(['faiGroups'])) ?? {};
  faiGroups ??= new Map(Object.entries(stored ?? {}).filter(([, groupId]) => Number.isInteger(groupId))
    .map(([windowId, groupId]) => [Number(windowId), groupId]));
  return faiGroups;
}

function saveFaiGroups() {
  return chrome.storage.session?.set?.({ faiGroups: Object.fromEntries(faiGroups) });
}

// The window's FAI group id, or null. A recorded group that is gone (the browser removes an empty group) or that the
// user renamed is forgotten.
async function windowGroup(windowId) {
  const groups = await loadFaiGroups();
  const groupId = groups.get(windowId);
  if (groupId === undefined) return null;
  const group = await chrome.tabGroups.get(groupId).catch(() => null);
  if (group && group.windowId === windowId && MARK_TITLES.includes(group.title)) return groupId;
  groups.delete(windowId);
  await saveFaiGroups();
  return null;
}

// The one read of "this tab waits for the user" (FAI ?): an armed tab, an action approval pending on it, or the
// request's open ask for more while its session is on it. Spec #87's bundles are made of exactly these items.
function waitsForUser(tabId) {
  if (armed.has(tabId)) return true;
  if ([...approvals.values()].some(entry => entry.status === 'pending' && entry.tabId === tabId)) return true;
  return session?.tabId === tabId && requests.some(item => item.requestId === session.requestId && item.ask
    && ['active', 'paused'].includes(item.state) && here(item));
}

// Tabs FAI holds now -> 'armed' | 'active' | 'paused': armed tabs, and every tab of an active or paused session.
function heldTabs() {
  const held = new Map();
  if (session && ['active', 'paused'].includes(session.status)) {
    for (const tabId of [session.tabId, session.homeTabId, ...(session.tabs ?? []).map(entry => entry.tabId)]) {
      if (Number.isInteger(tabId)) held.set(tabId, session.status);
    }
  }
  for (const tabId of armed.keys()) held.set(tabId, 'armed');
  return held;
}

// The title rule for a set of held tabs: any waiting gives FAI ?, else any paused FAI ⏸, else FAI.
function titleFor(tabIds, held = heldTabs()) {
  const states = tabIds.map(tabId => (waitsForUser(tabId) ? 'waiting' : held.get(tabId)));
  return states.includes('waiting') ? MARK_TITLE.waiting : states.includes('paused') ? MARK_TITLE.paused : MARK_TITLE.active;
}

// The title a FAI group gets from the tabs FAI holds in it.
async function groupTitle(groupId) {
  const held = heldTabs();
  const members = [];
  for (const tabId of held.keys()) {
    if ((await chrome.tabs.get(tabId).catch(() => null))?.groupId === groupId) members.push(tabId);
  }
  return titleFor(members, held);
}

// Every window's FAI group gets the title its tabs give it now (inside the chain).
async function retitleAll() {
  await loadArms();
  for (const windowId of [...(await loadFaiGroups()).keys()]) {
    const groupId = await windowGroup(windowId);
    if (groupId === null) continue;
    const title = await groupTitle(groupId);
    const group = await chrome.tabGroups.get(groupId).catch(() => null);
    if (group && group.title !== title) await chrome.tabGroups.update(groupId, { title });
  }
}

// After a status change (a pause, an approval or ask waiting or answered, an arm): one retitle is queued at a time.
function retitleFaiGroups() {
  if (!chrome.tabGroups?.get || retitleQueued) return;
  retitleQueued = true;
  markChain = markChain.then(() => {
    retitleQueued = false;
    return retitleAll();
  }).catch(() => {});
}

// Puts a tab FAI holds into its window's FAI group, made only when the window has none (inside the chain). A tab
// already in a group (one the user made) is left there. Returns the FAI group the tab is in, or null.
async function joinFaiGroup(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return null;
  let groupId = await windowGroup(tab.windowId);
  if ((tab.groupId ?? NO_GROUP) !== NO_GROUP) return tab.groupId === groupId ? groupId : null;
  if (groupId !== null) {
    await chrome.tabs.group({ groupId, tabIds: [tabId] });
  } else {
    // The tab's own window, named: Firefox otherwise moves the tab into the last focused window (a prompt popup).
    const title = titleFor([tabId]);
    groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(groupId, { title, color: MARK_COLOR, collapsed: false });
    (await loadFaiGroups()).set(tab.windowId, groupId);
    await saveFaiGroups();
  }
  await retitleAll();
  return groupId;
}

// Takes one tab out of its window's FAI group (inside the chain) unless FAI still holds it; the group and its other
// tabs stay. A tab the user moved elsewhere is left where it is.
async function leaveFaiGroup(tabId) {
  if (heldTabs().has(tabId)) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || (tab.groupId ?? NO_GROUP) === NO_GROUP || tab.groupId !== await windowGroup(tab.windowId)) return;
  await chrome.tabs.ungroup([tabId]);
}

// The live session's tabs in FAI's group, for a restarted worker to take back (unmarkLeftover).
function saveMarked() {
  const live = session && ['active', 'paused'].includes(session.status) && session.groupId != null ? session : null;
  return chrome.storage.session?.set?.({ markedTab: live
    ? { tabId: live.homeTabId ?? live.tabId, tabIds: (live.tabs ?? []).map(entry => entry.tabId), groupId: live.groupId }
    : null });
}

// An active or paused session's tab joins FAI's group once (a tab the user drags out stays out); every status
// change retitles the group; when the session stops (or another takes its place) its tabs leave.
function markTab(target) {
  markChain = markChain.then(async () => {
    if (!chrome.tabGroups || !chrome.tabs.group) return;
    if (session !== target || !['active', 'paused'].includes(target.status)) {
      await unmark(target);
      return;
    }
    if (target.groupId == null) target.groupId = await joinFaiGroup(target.tabId);
    else await retitleAll();
    await saveMarked();
  }).catch(() => {});
}

async function unmark(target) {
  if (target.groupId == null) return;
  target.groupId = null;
  const ids = new Set([target.tabId, target.homeTabId, ...(target.tabs ?? []).map(entry => entry.tabId)]);
  for (const id of ids) if (Number.isInteger(id)) await leaveFaiGroup(id);
  await retitleAll();
  await saveMarked();
}

// A restarted worker: no session survives it, so the previous session's tabs leave FAI's group; armed tabs (kept in
// storage.session.armedTabs) stay in it, and the group record stays for them.
function unmarkLeftover() {
  markChain = markChain.then(async () => {
    const { markedTab, badgeTab } = (await chrome.storage.session?.get?.(['markedTab', 'badgeTab'])) ?? {};
    if (Number.isInteger(badgeTab) && badgeTab !== badgeTabId) {
      ignore(chrome.action.setBadgeText({ tabId: badgeTab, text: null }));
      ignore(chrome.action.setTitle?.({ tabId: badgeTab, title: 'FAI Browser' }));
    }
    if (!chrome.tabGroups || !chrome.tabs.group) return;
    await loadArms();
    const ids = Number.isInteger(markedTab?.tabId) ? new Set([markedTab.tabId, ...(markedTab.tabIds ?? [])]) : new Set();
    for (const id of ids) if (Number.isInteger(id)) await leaveFaiGroup(id);
    await retitleAll();
    if (markedTab) await saveMarked();
  }).catch(() => {});
}

// --- domain roots: session coverage and host permissions ----------------------------------------------------------

/** The approved domain roots page.js may follow links within (empty without domain scope). */
function sessionSites() {
  return session?.scope === 'domain' ? (session.sites ?? []).map(siteRoot).filter(Boolean) : [];
}

// True when the session covers `url`: its current origin, or with domain scope another https page on an approved domain
// root (Chrome's host permission for it is what keeps tab.url and scripting available there; without it tab.url is
// absent and this fails). Moving within the root makes that origin the current one. Else the one consent redirect.
function sessionCovers(url) {
  const next = originOf(url);
  if (!session || !next) return false;
  if (next === session.origin) return true;
  if (session.scope === 'domain' && originCovered(next, session.sites ?? [])) {
    session.origin = next;
    return true;
  }
  // Another exact origin the user approved for this request (listed in it, or added on the agent's ask) whose host
  // access the browser gives: the tab's URL is only readable here with it, so the session follows (issue #30).
  if (reachableOrigin(next)) {
    session.origin = next;
    return true;
  }
  return followConsentRedirect(url);
}

// An exact origin of the lease that this extension holds host access to (session.reachable, see reachableOrigins).
function reachableOrigin(origin) {
  return Boolean(origin) && Array.isArray(session?.reachable) && session.reachable.includes(origin);
}

// A navigation the session may start: the current origin, another approved exact origin it can follow, or with domain
// scope a page under a root that also covers the current origin.
function sameSessionSite(url) {
  const next = originOf(url);
  if (!session || !next) return false;
  if (next === session.origin || reachableOrigin(next)) return true;
  const from = siteHost(session.origin);
  const to = siteHost(next);
  return Boolean(from && to) && sessionSites().some(root => hostInSite(from, root) && hostInSite(to, root));
}

function cleanRemembered(list, now) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const until = Number(item?.until);
    if (!(until > now) || until > now + REMEMBER_MS) continue;
    const root = typeof item?.root === 'string' ? item.root : '';
    if (siteRoot(`https://*.${root}`) !== root) continue;
    if (!out.some(entry => entry.root === root)) out.push({ root, until });
  }
  return out.slice(0, MAX_REMEMBERED_SITES);
}

async function hasSitePermission(patterns) {
  try {
    return patterns.length > 0 && (await chrome.permissions?.contains?.({ origins: patterns })) === true;
  } catch {
    return false;
  }
}

// Ends a session's hold on its domain host permissions (once): remembered when the user opted in and the session never
// went above Reversible, then every permission no live session or remembered domain needs is removed.
function releaseSites(ended) {
  if (!ended || ended.sitesReleased) return;
  ended.sitesReleased = true;
  for (const pattern of [...(ended.patterns ?? []), ...(ended.origins ?? []).filter(origin => !origin.includes('*')).map(taskOriginPattern)]) recentGrants.delete(pattern);
  if (ended.origin) recentGrants.delete(taskOriginPattern(ended.origin));
  // Without domain patterns there is nothing to remember, but exact-origin access this extension added for the
  // session goes now, not at the next alarm pass.
  if (!ended.patterns?.length) {
    ignore(reconcileSites());
    return;
  }
  ignore(rememberSites(ended).catch(() => {}).then(reconcileSites));
}

async function forgetSites(roots) {
  const saved = await chrome.storage.local.get(['rememberedSites']);
  const list = cleanRemembered(saved.rememberedSites, Date.now());
  const next = list.filter(entry => !roots.includes(entry.root));
  if (next.length !== list.length || !Array.isArray(saved.rememberedSites)) await chrome.storage.local.set({ rememberedSites: next });
}

async function rememberSites(ended) {
  const saved = await chrome.storage.local.get(['domainMemory', 'rememberedSites']);
  if (saved.domainMemory?.remember !== true || ended.scope !== 'domain') return;
  if (!REMEMBER_LEVELS.includes(cleanLevel(ended.level))) return;
  const now = Date.now();
  const list = cleanRemembered(saved.rememberedSites, now);
  for (const root of (ended.sites ?? []).map(siteRoot).filter(Boolean)) {
    // Time-boxed from the first remembered approval: a later one never extends it.
    if (!list.some(entry => entry.root === root)) list.push({ root, until: now + REMEMBER_MS });
  }
  await chrome.storage.local.set({ rememberedSites: list.slice(0, MAX_REMEMBERED_SITES) });
}

// The https://*.<root>/* patterns this extension asked Chrome for (chrome.storage.local.trackedSites, written only
// here: the popup reports each pattern it is about to request with a `track` message). reconcileSites() only ever removes a
// tracked pattern, so a site the user allowed by hand in chrome://extensions is never taken away.
const MAX_TRACKED_SITES = 100;

async function trackSites(patterns) {
  const valid = (Array.isArray(patterns) ? patterns : []).filter(pattern => managedPattern(pattern)
    && (!SITE_PERMISSION.test(pattern) || siteRoot(pattern.slice(0, -2)) !== null));
  if (!valid.length) return;
  const saved = await chrome.storage.local.get(['trackedSites']);
  const list = Array.isArray(saved.trackedSites) ? saved.trackedSites.filter(managedPattern) : [];
  for (const pattern of valid) {
    recentGrants.set(pattern, Date.now());
    if (!list.includes(pattern)) list.push(pattern);
  }
  await chrome.storage.local.set({ trackedSites: list.slice(-MAX_TRACKED_SITES) });
}

// Tracks only the patterns the browser does not hold yet, checked when an approval click is about to ask for them (the
// contains checks are issued before that click's permission request, so they see the state before it): only access
// this extension itself added is ever removed, as the request modal does with its own held check (arm.js heldBefore).
async function trackNewSites(patterns) {
  const list = Array.isArray(patterns) ? patterns.filter(item => typeof item === 'string').slice(0, 20) : [];
  // An unknown answer counts as held: never tracked, so never removed.
  const held = await Promise.all(list.map(pattern => Promise.resolve(chrome.permissions?.contains?.({ origins: [pattern] }))
    .then(value => value !== false, () => true)));
  const fresh = list.filter((pattern, index) => !held[index]);
  if (fresh.length) await trackSites(fresh);
}

let reconciling = Promise.resolve();
// Removes every tracked https://*.<root>/* host permission that neither the live session (active or paused), a start in
// progress, a tab armed for "All of <root>", a just-requested approval nor an unexpired remembered domain (with the
// setting on) needs; drops expired remembered domains, and forgets tracked patterns Chrome no longer holds.
function reconcileSites() {
  reconciling = reconciling.then(async () => {
    if (!chrome.permissions?.getAll) return;
    await loadArms();
    const saved = await chrome.storage.local.get(['domainMemory', 'rememberedSites', 'trackedSites']);
    const tracked = new Set(Array.isArray(saved.trackedSites) ? saved.trackedSites : []);
    const remembered = saved.domainMemory?.remember === true ? cleanRemembered(saved.rememberedSites, Date.now()) : [];
    if (JSON.stringify(remembered) !== JSON.stringify(saved.rememberedSites ?? [])) {
      await chrome.storage.local.set({ rememberedSites: remembered });
    }
    const keep = new Set([...remembered.map(entry => sitePattern(entry.root)),
      ...pendingPatterns, ...[...inviteIntents.values()].map(intent => intent.pattern), ...[...armed.values()].flatMap(arm => arm.patterns ?? []),
      ...[...modalIntents.values()].filter(intent => armed.get(intent.arm.tabId) === intent.arm && Date.now() - intent.arm.at <= ARM_MS)
        .flatMap(intent => [intent.pattern, ...(intent.extraPatterns ?? [])])]);
    for (const [pattern, at] of recentGrants) {
      if (Date.now() - at < RECENT_GRANT_MS) keep.add(pattern);
      else recentGrants.delete(pattern);
    }
    if (session && !session.sitesReleased && ['active', 'paused'].includes(session.status)) {
      for (const pattern of session.patterns ?? []) keep.add(pattern);
      // The session's exact origins: the Firefox build's approval click (toolbar icon or popup) asks for them, and a
      // request modal that prepared the same request may have tracked them first; without this a popup approval of a
      // request with domain roots lost its own page's access at once, and the lease its page at the next navigation.
      for (const entry of Array.isArray(session.origins) ? session.origins : []) {
        if (typeof entry === 'string' && !entry.includes('*') && /^https?:/.test(entry)) {
          try { keep.add(taskOriginPattern(entry)); } catch { /* not an origin */ }
        }
      }
    }
    const granted = (await chrome.permissions.getAll())?.origins ?? [];
    const drop = granted.filter(pattern => managedPattern(pattern) && tracked.has(pattern) && !keep.has(pattern));
    if (drop.length) await chrome.permissions.remove({ origins: drop });
    const still = [...tracked].filter(pattern => keep.has(pattern) || (granted.includes(pattern) && !drop.includes(pattern)));
    if (still.length !== tracked.size) await chrome.storage.local.set({ trackedSites: still });
  }).catch(() => {});
  return reconciling;
}

// The daemon's agent list as the popup may show it: names, repo folder names and states only.
const WAKE_REASONS = ['ok', 'wakes_off', 'claude_no_messaging', 'claude_channel_unbound',
  'codex_not_found', 'codex_no_thread', 'codex_no_queue', 'opencode_no_plugin', 'opencode_version',
  'opencode_channel_unbound', 'pi_no_extension', 'pi_channel_unbound', 'pi_windows', 'unknown_host'];
const AGENT_HOSTS = ['claude', 'codex', 'opencode', 'pi', 'unknown'];
function cleanAgents(data) {
  const text = (value, max) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '');
  const sessions = (Array.isArray(data?.sessions) ? data.sessions : []).slice(0, 32)
    .filter(item => typeof item?.sessionId === 'string')
    .map(item => ({ sessionId: text(item.sessionId, 64), host: AGENT_HOSTS.includes(item.host) ? item.host : 'unknown',
      repo: text(item.repo, 60) || 'unknown', lastActiveAt: text(item.lastActiveAt, 40) || null,
      startedAt: text(item.startedAt, 40) || null,
      wake: ['claude-socket', 'codex-queue', 'opencode-plugin', 'pi-socket', 'fai-chat'].includes(item.wake) ? item.wake : 'none',
      ...(WAKE_REASONS.includes(item.wakeReason) ? { wakeReason: item.wakeReason } : {}),
      ready: item.ready !== false }));
  return { sessions };
}

function sessionView() {
  if (!session) return null;
  const { requestId, leaseId, tabId, origin, status } = session;
  return { requestId, leaseId, tabId, origin, status, level: grantedLevel(), scope: session.scope ?? 'origin', tabMode: session.tabMode ?? 'single',
    ...(session.automaticPopups === AUTOMATIC_POPUPS_POLICY ? { automaticPopups: AUTOMATIC_POPUPS_POLICY } : {}),
    ...(session.inviteId ? { inviteId: session.inviteId } : {}), saves: taskSaves.get(requestId) ?? [] };
}

// --- permission levels -------------------------------------------------------------------------------------------

// Legacy explicit levels retain their original capability ceiling; new UI approvals use only Use or Act.
function approvalLevel(level) {
  return cleanLevel(level) ?? 'read-only';
}
function approvalTabMode(level) {
  return level === 'full' || level === 'testing' ? 'multiple' : 'single';
}
const AUTOMATIC_POPUPS_POLICY = 'necessary-newsletter-v1';

/** A known level, or null. */
// The popup's names for the levels (extension/permissions.js LEVEL_TEXT), for the icon title.
const LEVEL_NAMES = { 'read-only': 'Use', reversible: 'Act', interactive: 'Act', full: 'Act', testing: 'Test site' };

function cleanLevel(level) {
  return typeof level === 'string' && LEVELS.includes(level) ? level : null;
}

function minLevel(a, b) {
  return LEVELS[Math.min(Math.max(0, LEVELS.indexOf(a)), Math.max(0, LEVELS.indexOf(b)))];
}

// Exact http(s) origins only: what the popup stores is compared as typed.
// A stored or reported budget {maxCalls, maxMs} within the bounds (extension/permissions.js BUDGET_LIMITS, the same as
// src/settings.js), with its `source` when the daemon names one; anything else is null (not set).
const BUDGET_BOUNDS = { maxCalls: [1, 10_000], maxMs: [1000, 14_400_000] };
function cleanBudget(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const [key, [min, max]] of Object.entries(BUDGET_BOUNDS)) {
    if (!Number.isInteger(value[key]) || value[key] < min || value[key] > max) return null;
    out[key] = value[key];
  }
  if (['extension', 'config', 'default'].includes(value.source)) out.source = value.source;
  return out;
}

async function loadBudget() {
  const saved = await chrome.storage.local.get(['budget', 'openRightAway']);
  budget = cleanBudget(saved.budget);
  openRightAway = saved.openRightAway !== false;
  budgetLoaded = true;
  return budget;
}

// The popup settings the daemon is told about: the budget, whether a request's page opens by itself, and which Approve
// gate asks are on (booleans only), so the agent's offer marks an action "(asks the user)" only when it will ask.
function reportedSettings() {
  return { budget, openRightAway, approvals: { ...approvalSettings } };
}

// Tells the daemon a popup setting changed (settings reply: the budget now in effect, shown by the popup).
async function reportSettings() {
  if (!connected) return;
  try {
    const data = await send('settings', { settings: reportedSettings() });
    effectiveBudget = cleanBudget(data?.budget);
    publishConnection();
  } catch {
    // The next hello carries the setting.
  }
}

function cleanTestingOrigins(permissions) {
  const list = Array.isArray(permissions?.testingOrigins) ? permissions.testingOrigins : [];
  return list.filter(item => {
    if (typeof item !== 'string' || item.includes('*')) return false;
    try {
      const url = new URL(item);
      return /^https?:$/.test(url.protocol) && url.origin === item;
    } catch {
      return false;
    }
  });
}

async function loadTestingOrigins() {
  const saved = await chrome.storage.local.get(['permissions']);
  testingOrigins = cleanTestingOrigins(saved.permissions);
  revokeTesting();
  return testingOrigins;
}

// A testing session whose origins are no longer all listed drops to Full for good (listing the origin again does
// not bring testing back: that needs a new approval on a request card), and the daemon is told, so its grant, the
// receipts' `permissions` and the actions it offers follow. The daemon accepts a lower level from this message only.
function revokeTesting() {
  if (!session || cleanLevel(session.level) !== 'testing') return;
  const level = grantedLevel();
  if (level === 'testing') return;
  session.level = level;
  ignore(send('lease_level', { leaseId: session.leaseId, level }));
}

function allListed(origins, listed) {
  return Array.isArray(origins) && origins.length > 0 && origins.every(origin => listed.includes(origin));
}

// The level the user granted for the current session. A testing grant holds only while the session's origin is
// still a listed testing environment (the user can remove it mid-session); otherwise it falls back to Full.
function grantedLevel() {
  if (!session) return null;
  const level = cleanLevel(session.level) ?? 'read-only';
  // Every origin of the lease must still be listed, not only the current one.
  const origins = [session.origin, ...(Array.isArray(session.origins) ? session.origins : [])];
  if (level === 'testing' && !origins.every(origin => testingOrigins.includes(origin))) return 'full';
  return level;
}

// The capabilities page.js may use for one command: the lower of the level the host sent (none means read-only)
// and the user's grant. The host can lower what the user granted, never raise it.
function commandCapabilities(command) {
  const effective = minLevel(cleanLevel(command?.args?.level) ?? 'read-only', grantedLevel() ?? 'read-only');
  return [...CAPABILITIES[effective]];
}

// --- transport ---------------------------------------------------------------------------------------------

function settleAttempt() {
  const waiters = attemptWaiters;
  attemptWaiters = [];
  for (const resolve of waiters) resolve();
}

// Waits until the current connection attempt settles, at most `ms`.
function waitForAttempt(ms) {
  if (connected) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    attemptWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function rejectReplies(code, message) {
  for (const [ref, entry] of replies) {
    clearTimeout(entry.timer);
    entry.reject(new ExtensionError(code, message));
    replies.delete(ref);
  }
}

// The HTTP headers of every call to the service: the pairing secret, and this browser's identity once known.
function requestHeaders(current) {
  return { Authorization: `Bearer ${current.secret}`, 'Content-Type': 'application/json',
    ...(identity ? { 'X-Fai-Browser': identity.id } : {}) };
}

async function http(type, body, current = pairing) {
  if (!current) throw new ExtensionError('session_inactive', 'Pair the extension first');
  // Every call names this browser: a call without the id would count as another (older) browser at the service.
  await browserIdentity();
  const response = await fetch(current.endpoint + HTTP_PATHS[type], {
    method: 'POST',
    headers: requestHeaders(current),
    body: JSON.stringify({ v: 3, ...body }),
  });
  const data = await response.json();
  if (!response.ok) {
    throw new ExtensionError(data.code || 'rejected', data.error || `The FAI service returned ${response.status}`, {
      origins: data.origins,
    });
  }
  return data;
}

// Sends one message: over the socket when open, else over HTTP. Reply types resolve with the reply data.
function send(type, body = {}) {
  if(type === 'status' && globalThis.faiDownloads?.deferStatus(body))return Promise.resolve({});
  if (!socketOpen) return http(type, body);
  const message = { v: 3, type, ...body };
  if (!REPLY_TYPES.has(type)) {
    socket.send(JSON.stringify(message));
    return Promise.resolve({});
  }
  const ref = String(++refSequence);
  message.ref = ref;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      replies.delete(ref);
      reject(new ExtensionError('timeout', 'The FAI service did not reply'));
    }, LONG_REPLY_MS[type] ?? REPLY_TIMEOUT_MS);
    replies.set(ref, { resolve, reject, timer });
    socket.send(JSON.stringify(message));
  });
}

function helloBody() {
  const version = chrome.runtime.getManifest?.().version ?? null;
  // `settings.budget`: the user's per-request budget, or null when not set (the daemon's default then applies);
  // `settings.openRightAway`: whether a request's page opens by itself (the daemon words its approval hint by it).
  // `browser`: which browser this is (its id is also in the connection itself), so the service can tell several apart.
  const browser = identity ? { product: identity.product, name: identity.name, version: identity.version } : undefined;
  return { ext: { version, protocol: PROTOCOL_VERSION }, session: sessionView(), settings: reportedSettings(),
    ...(browser ? { browser } : {}) };
}

function handleHello(data, via) {
  connected = true;
  transportName = via;
  // The budget the daemon applies (the user's, else config.json, else its default); an older daemon names none.
  effectiveBudget = cleanBudget(data?.budget);
  updateInfo = cleanUpdate(data?.update);
  ignore(reloadForUpdate(data?.daemonVersion));
  if (data?.endSession && session) {
    releaseSites(session);
    const ended = session;
    session = null;
    markTab(ended);
    updateBadge();
    ignore(chrome.storage.local.set({ status: 'Reconnect required' }));
  } else if (!session) {
    // Connected with no lease: clear the worker-start "Reconnect required" text so the popup reads Ready.
    ignore(chrome.storage.local.set({ status: '' }));
  }
  if (Array.isArray(data?.requests)) setRequests(data.requests, data.browsers);
  publishConnection();
  settleAttempt();
  flushApprovals();
}

function markDisconnected() {
  connected = false;
  transportName = 'none';
  if (!session) {
    const text = conflict === 'identity' ? 'The FAI service refused this browser\'s id, even a new one. Open this popup to try again; if it keeps happening, reinstall the extension.'
    : conflict === 'superseded' ? 'Another copy of this browser profile took the FAI connection. Open this popup again to use it here.'
      : conflict === 'replaced' ? 'Another browser keeps taking the FAI service connection (an older FAI service). Retrying slowly; update FAI Browser to use both.'
        : 'Not connected to the FAI service. Retrying.';
    ignore(chrome.storage.local.set({ status: text }));
  }
  publishConnection();
}

function scheduleReconnect() {
  if (reconnectTimer || !pairing) return;
  // This browser's newer connection holds the service: never fight it (the popup or the alarm retries later). A
  // refused id the worker already replaced once: only the popup tries again.
  if (conflict === 'superseded' || conflict === 'identity') return;
  // An unreachable service: the native host can start it, or knows a new address or secret (setup ran again).
  if (backoffIndex >= 2) ignore(nativePair());
  const base = BACKOFF_MS[Math.min(backoffIndex, BACKOFF_MS.length - 1)];
  backoffIndex++;
  const wait = Math.round(base * (0.8 + Math.random() * 0.4));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, wait);
}

// Three WebSocket failures before open: use the long-poll if the service answers over HTTP.
async function tryFallback() {
  try {
    const data = await http('hello', helloBody());
    handleHello(data, 'longpoll');
    fallbackUntil = Date.now() + FALLBACK_WINDOW_MS;
    longPollLoop();
  } catch (error) {
    if (error?.code === 'identity_refused') {
      if (await identityRefused()) tryFallback();
      return;
    }
    markDisconnected();
    settleAttempt();
    scheduleReconnect();
  }
}

// The service refused this install's browser id (bound to another extension Origin). The first time, the worker
// gives up its own claim: a new id, saved, and true (connect again). A second refusal in this worker's life stops
// with a visible status (conflict 'identity') instead of a loop; opening the popup tries once more.
async function identityRefused() {
  if (identityResets >= 1) {
    conflict = 'identity';
    markDisconnected();
    settleAttempt();
    return false;
  }
  identityResets++;
  identity = null;
  await chrome.storage.local.set({ browserId: newBrowserId() }).catch(() => {});
  await browserIdentity();
  return true;
}

function connectionFailed(opened) {
  if (!opened) wsFailures++;
  if (wsFailures >= FALLBACK_AFTER_FAILURES) {
    tryFallback();
    return;
  }
  markDisconnected();
  settleAttempt();
  scheduleReconnect();
}

// Asks the native messaging host for the FAI service's address and secret (it starts the service when needed) and
// saves them. At most once per NATIVE_RETRY_MS unless `force` (the popup's Pair button). Resolves the outcome.
function nativePair({ force = false } = {}) {
  if (nativePairing) return nativePairing;
  if (!force && Date.now() - nativeAt < NATIVE_RETRY_MS) return Promise.resolve(nativeState);
  if (typeof chrome.runtime?.sendNativeMessage !== 'function') return Promise.resolve(nativeState);
  nativeAt = Date.now();
  nativePairing = (async () => {
    let reply;
    try {
      reply = await chrome.runtime.sendNativeMessage(NATIVE_HOST, { type: 'pair' });
    } catch (error) {
      nativeState = /not found|forbidden|not allowed/i.test(String(error?.message)) ? 'missing' : 'error';
      return nativeState;
    }
    let next = null;
    if (reply?.ok === true && typeof reply.secret === 'string' && reply.secret.length >= MIN_SECRET_LENGTH) {
      next = validPairing(reply.endpoint, reply.secret);
    }
    if (!next) {
      nativeState = 'error';
      return nativeState;
    }
    nativeState = 'paired';
    await chrome.storage.local.set({ endpoint: next.endpoint, secret: next.secret });
    await usePairing(next);
    return nativeState;
  })().finally(() => {
    nativePairing = null;
    publishConnection();
  });
  return nativePairing;
}

async function connect() {
  if (!pairing) {
    const saved = await chrome.storage.local.get(['endpoint', 'secret']);
    pairing = validPairing(saved.endpoint, saved.secret);
  }
  // Not paired yet: pair through the native host (installed by setup); usePairing then connects.
  if (!pairing && await nativePair() === 'paired') return;
  // The first hello carries the user's budget, so it is read before connecting.
  if (!budgetLoaded) await loadBudget();
  if (!pairing) {
    markDisconnected();
    settleAttempt();
    return;
  }
  if (socket || longPolling) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  await browserIdentity();
  if (socket || longPolling) return;
  if (Date.now() < fallbackUntil) {
    longPollLoop();
    return;
  }
  if (typeof WebSocket !== 'function' || !TOKEN.test(pairing.secret)) {
    // No usable WebSocket (or a secret that is not a valid subprotocol token): long-poll only.
    wsFailures = FALLBACK_AFTER_FAILURES;
    tryFallback();
    return;
  }
  const url = `${pairing.endpoint.replace(/^http:/, 'ws:')}/ext/ws?browser=${encodeURIComponent(identity.id)}`;
  let current;
  try {
    current = new WebSocket(url, [WS_PROTOCOL, AUTH_PROTOCOL_PREFIX + pairing.secret]);
  } catch {
    connectionFailed(false);
    return;
  }
  socket = current;
  let opened = false;
  let openedAt = 0;
  current.onopen = () => {
    if (socket !== current) return;
    opened = true;
    openedAt = Date.now();
    socketOpen = true;
    wsFailures = 0;
    fallbackUntil = 0;
    send('hello', helloBody()).then(data => {
      // Only a connection the service answered clears a conflict.
      if (socket === current) conflict = null;
      handleHello(data, 'websocket');
    }, () => {});
  };
  current.onmessage = event => {
    if (socket !== current) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    handleMessage(message);
  };
  current.onerror = () => {};
  current.onclose = event => {
    if (socket !== current) return;
    socket = null;
    socketOpen = false;
    rejectReplies('disconnected', 'Connection to the FAI service closed');
    // A connection only counts as stable after STABLE_MS: one that keeps closing early keeps backing off.
    if (opened && Date.now() - openedAt >= STABLE_MS) backoffIndex = 0;
    const code = event?.code;
    if (code === CLOSE_IDENTITY_REFUSED) {
      ignore(identityRefused().then(retry => {
        if (!retry) return;
        backoffIndex = 0;
        connect();
      }));
      return;
    }
    if (code === CLOSE_SUPERSEDED) {
      // A newer connection of this same browser took over (src/bridge.js): reconnecting would only take it back.
      conflict = 'superseded';
      supersededAt = Date.now();
      markDisconnected();
      settleAttempt();
      return;
    }
    if (code === CLOSE_REPLACED_LEGACY) {
      // An older FAI service replaced this browser with another one. Back off at least 4 s, longer each time.
      const now = Date.now();
      replacedCloses.push(now);
      while (replacedCloses.length && now - replacedCloses[0] > 60_000) replacedCloses.shift();
      backoffIndex = Math.max(backoffIndex, 3);
      if (replacedCloses.length >= 2) conflict = 'replaced';
    }
    connectionFailed(opened);
  };
}

// Drops the current transport and connects with the saved pairing (after a pairing change).
function reconnect() {
  conflict = null;
  const current = socket;
  socket = null;
  socketOpen = false;
  rejectReplies('disconnected', 'Pairing changed');
  try {
    current?.close(1000);
  } catch {
    // Already closed.
  }
  pollController?.abort();
  fallbackUntil = 0;
  wsFailures = 0;
  backoffIndex = 0;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  markDisconnected();
  connect();
}

async function usePairing(next) {
  if (pairing && next && pairing.endpoint === next.endpoint && pairing.secret === next.secret) return;
  if (!pairing && !next) return;
  pairing = next;
  reconnect();
}

// Tells the service the user just used FAI in this browser (popup opened, toolbar click), so new tab requests open
// here. Best effort: nothing waits on it.
function reportUsed() {
  if (!connected || !pairing) return;
  ignore(send('used', {}));
}

// Approval events for daemon.log (docs/REFERENCE.md "Approval events"): an approval surface shown, an approval attempt
// and why one failed, so an Approve that did nothing leaves a trace. Only codes, the request id and an origin: never a
// URL, page text or anything the user typed. Best effort: nothing waits on it.
const APPROVAL_SURFACES = new Set(['page_modal', 'toolbar', 'popup', 'window']);
const APPROVAL_STEPS = new Set(['shown', 'attempt', 'waiting', 'failed', 'approved', 'denied']);
const REASON_CODE = /^[a-z][a-z0-9_]{0,39}$/;
// Events while the service is not connected wait here (the newest APPROVAL_QUEUE_MAX) and go out after the next hello.
const APPROVAL_QUEUE_MAX = 20;
const approvalQueue = [];
function reportApproval({ requestId = null, surface, step, reason = null, origin = null }) {
  if (!APPROVAL_SURFACES.has(surface) || !APPROVAL_STEPS.has(step)) return;
  const event = {
    requestId: typeof requestId === 'string' ? requestId.slice(0, 64) : null,
    surface, step,
    reason: typeof reason === 'string' && REASON_CODE.test(reason) ? reason : null,
    origin: typeof origin === 'string' ? originOf(origin) : null,
  };
  if (connected && pairing) {
    ignore(send('approval', event));
    return;
  }
  approvalQueue.push(event);
  if (approvalQueue.length > APPROVAL_QUEUE_MAX) approvalQueue.shift();
}
function flushApprovals() {
  ignore(flushCurrentTabClosures());
  if (!connected || !pairing) return;
  for (const event of approvalQueue.splice(0)) ignore(send('approval', event));
  for (const { type, body } of decisionQueue.splice(0)) ignore(send(type, body));
}

// What the daemon learns about approvals, in order, waiting for the next hello while not connected: an action decided
// (Approve once or Deny) after the act that asked stopped waiting (`action_decision`, the entry id and the decision
// only; the daemon wakes the owner session, docs/REFERENCE.md "Invites and wakes"), and a bundle's window opening or
// changing and its one answer (`bundle_open`, `bundle_decision`: ids only, see "Approval bundles").
const decisionQueue = [];
function reportBridge(type, body) {
  if (connected && pairing) {
    ignore(send(type, body));
    return;
  }
  decisionQueue.push({ type, body });
  if (decisionQueue.length > MAX_APPROVALS * 2) decisionQueue.shift();
}
function reportDecision(entryId, decision) {
  reportBridge('action_decision', { entryId, decision });
}

// A failure that repeats without a new click (the modal preparing its approval again on every render) is logged once
// per request, surface and reason.
const loggedFailures = new Set();
function reportFailureOnce(event) {
  const key = `${event.requestId}|${event.surface}|${event.reason}`;
  if (loggedFailures.has(key)) return;
  if (loggedFailures.size > 200) loggedFailures.clear();
  loggedFailures.add(key);
  reportApproval({ ...event, step: 'failed' });
}

// How long a click waits for the browser's site-access prompt before it is given up (docs/REFERENCE.md "A site-access
// prompt that does not answer"): SITE_ACCESS_WAIT_MS, or a shorter `siteAccessWaitMs` in storage.local (tests only;
// clamped, so it can only shorten the wait). The arm.html modal applies the same rule.
const SITE_ACCESS_WAIT_MS = 45_000;
const SITE_ACCESS_HINT_MS = 5_000;
async function siteAccessWaitMs() {
  const { siteAccessWaitMs: value } = await chrome.storage.local.get(['siteAccessWaitMs']).catch(() => ({}));
  return Number.isInteger(value) && value >= 1_000 && value < SITE_ACCESS_WAIT_MS ? value : SITE_ACCESS_WAIT_MS;
}

// Waits for the browser's answer to a site-access prompt opened in a click, at most `waitMs`: {granted}, or
// {timedOut: true}. After SITE_ACCESS_HINT_MS without an answer `onWaiting` runs once. A later answer approves nothing.
function boundedAccess(access, waitMs, onWaiting = () => {}) {
  return new Promise(resolve => {
    let done = false;
    const hint = setTimeout(() => { if (!done) onWaiting(); }, Math.min(SITE_ACCESS_HINT_MS, Math.floor(waitMs / 2)));
    const giveUp = setTimeout(() => {
      done = true;
      clearTimeout(hint);
      resolve({ timedOut: true });
    }, waitMs);
    Promise.resolve(access).then(value => value, () => false).then(granted => {
      if (done) return;
      done = true;
      clearTimeout(hint);
      clearTimeout(giveUp);
      resolve({ granted });
    });
  });
}

// The reason code of an approval that failed: the error's own code, else the code of a known refusal text.
function approvalReason(error) {
  if (typeof error?.code === 'string' && REASON_CODE.test(error.code)) return error.code;
  const text = String(error?.message ?? error ?? '');
  const known = [[ARM_DECLINED, 'not_waiting'], [ARM_STALE, 'stale_approval'], [STILL_LOADING, 'still_loading'],
    [MOVED_ON_SITE, 'moved_on_site'], [MOVED_AWAY, 'moved_away'], [PAGE_NOT_LOADED, 'page_not_loaded']];
  for (const [message, code] of known) if (text === message) return code;
  if (/site access was not granted/i.test(text)) return 'site_access_denied';
  if (/did not ask for that level/.test(text)) return 'level_not_asked';
  if (/Testing mode needs/.test(text)) return 'testing_not_listed';
  if (/The page changed/.test(text)) return 'page_changed';
  if (/Select an HTTP page/.test(text)) return 'not_http_page';
  if (/Approve from this request window only/.test(text)) return 'wrong_sender';
  if (/Connect to the FAI service|did not reply|pairing secret/i.test(text)) return 'not_connected';
  return 'error';
}

// Popup and approval-window clicks waiting for the browser's site-access prompt, by attempt id: {requestId, surface,
// timer, givenUp}. The popup asks inside its click and sends `start` (or `open`) only once the prompt is answered; if
// the popup closes meanwhile (the prompt took focus) that never comes. So the attempt is bounded like the modal's:
// after siteAccessWaitMs (and a moment for the message) it is logged as `popup_no_outcome`, and a `start` or `open`
// that names it afterwards is refused, so a late answer approves nothing.
const popupAttempts = new Map();
const POPUP_ATTEMPT_SLACK_MS = 2_000;
const POPUP_GAVE_UP = 'This approval waited too long for the browser\'s site-access prompt and was given up: nothing was '
  + 'approved. Choose Use or Act again.';
async function popupAttempt(message, surface) {
  const attemptId = message.attemptId.slice(0, 64);
  const request = requests.find(item => item.requestId === message.requestId);
  const origin = request ? requestTarget(request)?.origin ?? null : null;
  // Registered before anything is awaited: with no prompt to answer (Chromium without a domain root, access already
  // held) the popup's `start` follows at once and must find it (popupAttemptDone), or the timer would log a click with
  // no outcome over the start's own result.
  const entry = { requestId: message.requestId, surface, givenUp: false, done: false, timer: null, at: Date.now() };
  popupAttempts.set(attemptId, entry);
  while (popupAttempts.size > 50) popupAttempts.delete(popupAttempts.keys().next().value);
  reportApproval({ requestId: message.requestId, surface, step: 'attempt', origin });
  const waitMs = await siteAccessWaitMs();
  if (entry.done) return;
  entry.timer = setTimeout(() => {
    if (entry.done) return;
    entry.givenUp = true;
    setTimeout(() => { if (popupAttempts.get(attemptId) === entry) popupAttempts.delete(attemptId); }, ARM_MS);
    // An "All of <root>" Open the worker completed itself (openFromIntent) has an outcome: its armed page.
    const opened = [...armed.values()].some(arm => arm.requestId === entry.requestId && arm.at >= entry.at);
    const live = requests.find(item => item.requestId === entry.requestId);
    // A request's click is lost while the request still waits; an ask's while the ask is still open.
    const waiting = live && (message.ask === true ? Boolean(live.ask) && ['active', 'paused'].includes(live.state) : live.state === 'pending');
    if (!opened && waiting) {
      reportApproval({ requestId: entry.requestId, surface, step: 'failed',
        reason: message.ask === true ? 'ask_no_outcome' : 'popup_no_outcome', origin });
    }
  }, waitMs + POPUP_ATTEMPT_SLACK_MS);
}
function popupAttemptDone(message) {
  const attemptId = typeof message.attemptId === 'string' ? message.attemptId.slice(0, 64) : null;
  const entry = attemptId ? popupAttempts.get(attemptId) : null;
  if (!entry) return;
  if (entry.givenUp) throw Object.assign(new Error(POPUP_GAVE_UP), { code: 'site_access_timeout' });
  entry.done = true;
  clearTimeout(entry.timer);
  popupAttempts.delete(attemptId);
}

// Which approval surface an extension page is: the page request modal, the approval window or the toolbar popup.
function approvalSurface(sender) {
  const url = typeof sender?.url === 'string' ? sender.url : '';
  if (!url || typeof chrome.runtime.getURL !== 'function') return null;
  if (fromChatPanel(sender)) return 'popup';
  if (url.startsWith(chrome.runtime.getURL('arm.html'))) return 'page_modal';
  if (url.split('?')[0] !== chrome.runtime.getURL('popup.html')) return null;
  return url.includes('window=1') ? 'window' : 'popup';
}

// Daemon -> extension messages, from the socket or from a long-poll response.
function handleMessage(message) {
  switch (message?.type) {
    case 'reply': {
      const entry = replies.get(message.ref);
      if (!entry) return;
      replies.delete(message.ref);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.data ?? {});
      else {
        const error = message.error ?? {};
        const code = error.code || 'rejected';
        entry.reject(new ExtensionError(code, error.message || 'Rejected', { origins: error.origins }));
      }
      return;
    }
    case 'requests':
      setRequests(message.requests, message.browsers);
      return;
    case 'command':
      handleCommand(message.command);
      return;
    case 'file_saves': {
      const saves=(message.saves ?? []).slice(0,20).map(({id,kind,name,bytes,mime,at,by})=>({id,kind,name,bytes,mime,at,...(by==='page'?{by}: {})}));
      if(saves.some(item=>item.by==='page' && !seenPagePrints.has(item.id))){pagePrintNotice=true;}
      if(saves.some(item=>item.by==='page'))userSaves=[...new Map([...userSaves,...saves.filter(item=>item.by==='page')].map(item=>[item.id,item])).values()].sort((a,b)=>b.at.localeCompare(a.at)).slice(0,20);
      if(message.requestId || session?.requestId)mergeTaskSaves(message.requestId ?? session.requestId,saves);
      ignore(chrome.storage.session.set({savedFiles:saves}));
      return;
    }
    case 'cancel':
      cancelled.add(message.id);
      if (cancelled.size > 200) cancelled.delete(cancelled.values().next().value);
      return;
    case 'lease_update':
      if (session && message.leaseId === session.leaseId && message.state !== 'active') {
        // The daemon ended the lease; end the session locally without reporting back.
        // A new user-approved request supersedes the old lease before its lease reply arrives.
        // Keep only the in-memory handles for that handoff; the old lease still stops immediately.
        // Explicit stop, release and expiry continue to clear the vault.
        ignore(setStatus(message.state === 'paused' ? 'paused' : 'stopped',
          { preserveVault: message.reason === 'superseded' }));
      }
      return;
    default:
  }
}

async function longPollLoop() {
  if (longPolling) return;
  longPolling = true;
  let failures = 0;
  let refused = false;
  try {
    while (pairing && !socketOpen && Date.now() < fallbackUntil) {
      const current = pairing;
      const controller = new AbortController();
      pollController = controller;
      let body;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(LONG_POLL_MS + 5_000)]);
        // POST, not GET: Chrome omits the Origin header on extension GETs and the service requires it.
        const response = await fetch(`${current.endpoint}/commands?wait=${LONG_POLL_MS}`, {
          method: 'POST',
          headers: requestHeaders(current),
          body: '{}',
          signal,
        });
        body = await response.json();
        if (!response.ok) {
          throw new ExtensionError(body.code || 'rejected', body.error || `The FAI service returned ${response.status}`);
        }
        failures = 0;
      } catch (error) {
        if (controller.signal.aborted || pairing !== current) continue;
        if (error?.code === 'identity_refused') {
          refused = true;
          break;
        }
        if (++failures >= POLL_RETRIES) {
          fallbackUntil = 0;
          markDisconnected();
          break;
        }
        await delay(250 * failures);
        continue;
      }
      if (!connected) {
        connected = true;
        transportName = 'longpoll';
        publishConnection();
      }
      if (Array.isArray(body.requests)) setRequests(body.requests, body.browsers);
      for (const message of body.messages ?? []) handleMessage(message);
      if (body.command) await handleCommand(body.command);
    }
  } finally {
    longPolling = false;
    pollController = null;
  }
  if (refused) {
    if (await identityRefused()) longPollLoop();
    return;
  }
  if (pairing && !socketOpen) scheduleReconnect();
}

// --- session -------------------------------------------------------------------------------------------------

// Ends (pauses or stops) the current session locally first, so a user Pause/Stop always takes effect even when
// the FAI service is unreachable, then reports it. `reason` becomes the BridgeError code on the service side.
async function endSession(status, reason, extra = {}) {
  if (!session) return;
  const current = session;
  expireApprovals(current.leaseId);
  await setStatus(status);
  await send('status', { leaseId: current.leaseId, status, reason, ...extra }).catch(() => {});
}

// The origin a tab left the approved site for, for an origin_changed pause: { origin } with the origin only (never
// the path or query), redacted like any reported URL; {} when the browser withholds the URL or it is not http(s).
function leftOrigin(url) {
  const origin = originOf(url ?? '');
  return origin && /^https?:\/\/[^/\s]+$/.test(origin) ? { origin: String(reportedUrl(origin)).replace(/\/$/, '') } : {};
}

function inactiveError() {
  const status = session?.status;
  if (status === 'paused' || status === 'stopped') return new ExtensionError(status, `Browser session is ${status}`);
  return new ExtensionError('session_inactive', 'Browser session is not active');
}

// A consent wall on its own host (consent.google.com, consent.youtube.com: "Before you continue") redirects to the
// page the user asked for once it is answered. The session follows that one hop, and only when the new origin is
// one the approved request listed; any other origin change still ends the session. One hop per session: after a
// redirect has been followed, no further origin change is (not even from one consent.* host to another).
function followConsentRedirect(url) {
  const next = originOf(url);
  if (!session || session.consentFollowed || !next || next === session.origin || !Array.isArray(session.origins)) {
    return false;
  }
  let host = '';
  try {
    host = new URL(session.origin).hostname;
  } catch {
    return false;
  }
  if (!/^consent\./i.test(host) || !originCovered(next, session.origins)) return false;
  session.origin = next;
  session.consentFollowed = true;
  return true;
}

// Called once per command: the leased tab must still exist, be the active tab of its window (capture and the
// activeTab grant both depend on that), and still be on the leased origin.
async function assertTab() {
  const current = session;
  if (current?.childFollow) await current.childFollow;
  if (session !== current) throw inactiveError();
  if (session?.status !== 'active') throw inactiveError();
  let tab;
  try {
    tab = await chrome.tabs.get(session.tabId);
  } catch {
    throw new ExtensionError('tab_changed', 'Selected tab was closed');
  }
  const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  if (active?.id !== tab.id) throw new ExtensionError('tab_changed', 'Selected tab is no longer active');
  if (session?.status !== 'active') throw inactiveError();
  // Without a live grant Chrome omits tab.url; treat that as having left the leased origin. A toolbar (activeTab) grant
  // also ends when Chrome commits its own error page (an opaque origin), on the approved URL: nothing can be read
  // there either, so the session pauses the same way, with a message that names both causes.
  if (!sessionCovers(tab.url)) {
    throw new ExtensionError('origin_changed', tab.url ? 'Origin changed; select this tab again'
      : 'The browser withdrew access to this tab: it left the approved site, or (toolbar approval) the browser '
        + 'showed its own error page; approve this tab again', { left: leftOrigin(tab.url) });
  }
  return tab;
}

// The secret redaction options for page.js: the user's mode and Relaxed origins, and the session's salt (stable tags
// across the session's documents).
function cleanSecretRedaction(value) {
  const mode = value?.mode === 'strict' ? 'strict' : 'standard';
  const relaxed = Array.isArray(value?.relaxed)
    ? value.relaxed.filter(origin => typeof origin === 'string' && /^https?:\/\/[^/\s]+$/.test(origin)).slice(0, 50) : [];
  return { mode, relaxed };
}

async function loadSecretRedaction() {
  const saved = await chrome.storage.local.get(['secretRedaction']);
  secretRedaction = cleanSecretRedaction(saved.secretRedaction);
}

function secretNumbering() {
  return secretVault;
}

function clearVault() {
  secretVault = newVault();
}

// One typing-rhythm seed per lease (input.js RHYTHM), random and unrelated to the lease id, so every document of a
// task types at the same pace and the next task at another. Kept in storage.session, so a worker restart in the middle
// of a task keeps the pace.
let typingRhythm = { leaseId: null, seed: 0 };
function sessionStore(method, value) {
  try {
    return Promise.resolve(chrome.storage?.session?.[method]?.(value)).catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}
// Page calls wait for this read, so a restarted worker never draws a new seed before the saved one is back.
const typingRhythmRestored = sessionStore('get', ['typingRhythm']).then(saved => {
  const kept = saved?.typingRhythm;
  if (!typingRhythm.seed && Number.isInteger(kept?.seed) && kept.seed > 0) typingRhythm = { leaseId: kept.leaseId ?? null, seed: kept.seed };
});
function rhythmSeed() {
  const leaseId = session?.leaseId ?? null;
  if (!typingRhythm.seed || typingRhythm.leaseId !== leaseId) {
    const seed = globalThis.crypto?.getRandomValues?.(new Uint32Array(1))[0] ?? Math.floor(Math.random() * 2 ** 32);
    typingRhythm = { leaseId, seed: seed || 1 };
    sessionStore('set', { typingRhythm });
  }
  return typingRhythm.seed;
}

function secretOptions() {
  // `input`: input.js's settings for the call (trusted input on or off, trusted-input.js; the lease's rhythm seed).
  const trusted = typeof trustedInputOn === 'function' && trustedInputOn();
  // `context`: what the tab's approved frames add to the page's restrictions (frames.js); none without frames.
  // `origins` there: the other approved exact origins the tab may go to (page.js onApprovedSite).
  const top = globalThis.faiFrames?.topContext(session?.tabId) ?? null;
  const reachable = Array.isArray(session?.reachable) ? session.reachable.filter(origin => origin !== session.origin) : [];
  const context = reachable.length ? { ...(top ?? {}), origins: reachable } : top;
  return { ...secretRedaction, salt: secretNumbering().salt, gates: approvalSettings, vault: true, input: { trusted, rhythmSeed: rhythmSeed() }, context };
}

// The values page.js redacted (VAULT_KEY of a page result: [{ tag, value, kind, pre, origin }]), kept under their
// session numbers. Anything malformed is dropped.
function vaultFound(found) {
  if (!Array.isArray(found)) return;
  const now = Date.now();
  for (const item of found.slice(0, VAULT_MAX)) {
    if (!item || typeof item.tag !== 'string' || !/^[0-9a-z]{1,12}$/.test(item.tag) || typeof item.value !== 'string'
      || item.value.length < 6 || item.value.length > 8192 || ['card', 'url-param', 'filled'].includes(item.kind)) continue;
    const handle = secretNumber(item.tag);
    secretVault.entries.delete(handle);
    secretVault.entries.set(handle, { value: item.value, kind: typeof item.kind === 'string' ? item.kind.slice(0, 32) : 'generic',
      pre: typeof item.pre === 'string' ? item.pre.slice(0, 32) : '', origin: originOf(item.origin) ?? session?.origin ?? null, at: now });
  }
  while (secretVault.entries.size > VAULT_MAX) secretVault.entries.delete(secretVault.entries.keys().next().value);
}

// One vault entry by handle ('3'), or null when there is none (never seen, lapsed, or the vault was cleared).
function vaultEntry(handle) {
  const entry = typeof handle === 'string' ? secretVault.entries.get(handle) : null;
  if (!entry) return null;
  if (Date.now() - entry.at > VAULT_TTL_MS) {
    secretVault.entries.delete(handle);
    return null;
  }
  return entry;
}

// What an observation tells the daemon about the vault: [{ handle, kind, origin, label }], newest first, at most 10.
// `label` is the placeholder (kind, public prefix, last four, length: what the page text already showed). No value.
function vaultView() {
  const out = [];
  for (const handle of [...secretVault.entries.keys()].reverse()) {
    const entry = vaultEntry(handle);
    if (!entry) continue;
    out.push({ handle, kind: entry.kind, origin: entry.origin, label: secretPlaceholder(handle, entry.kind, entry.value, entry.pre) });
    if (out.length >= 10) break;
  }
  return out;
}

// The session number of a page tag (`~<hash>`): 1, 2, 3 ... in order of first sight.
function secretNumber(hash) {
  const { ids } = secretNumbering();
  if (!ids.has(hash)) ids.set(hash, String(ids.size + 1));
  return ids.get(hash);
}

// A page result with its `[secret:~<hash>` tags numbered for the session.
function numberSecrets(value) {
  if (typeof value === 'string') {
    return value.includes('[secret:~') ? value.replace(/\[secret:~([0-9a-z]{1,12})\b/g, (_, hash) => `[secret:${secretNumber(hash)}`) : value;
  }
  if (Array.isArray(value)) return value.map(numberSecrets);
  if (!value || typeof value !== 'object') return value;
  const copy = {};
  for (const [key, item] of Object.entries(value)) copy[key] = numberSecrets(item);
  return copy;
}

// A URL this worker reports itself (the tab's URL before an action), redacted as page.js redacts the page's URL, with
// the same tags, so the two compare equal.
function reportedUrl(url) {
  if (typeof url !== 'string') return url;
  const { salt } = secretNumbering();
  return numberSecrets(secretRedactUrl(url, { salt }));
}

// Text this worker reports itself (the tab's title on a lease), redacted by the same rules.
function reportedText(text) {
  const { salt } = secretNumbering();
  return numberSecrets(secretRedactText(text, { salt }));
}

// Runs inside the page (serialized by chrome.scripting); must not reference anything outside itself.
function pageCall(method, args, secrets) {
  if (globalThis.document?.contentType === 'application/pdf') return { pdf: true };
  const page = globalThis.__faiPage;
  if (!page) return { missing: true };
  if (secrets && typeof page.useSecrets === 'function') page.useSecrets(secrets);
  if (secrets?.gates && typeof page.useGates === 'function') page.useGates(secrets.gates);
  if (secrets?.input && typeof globalThis.__faiInput?.configure === 'function') globalThis.__faiInput.configure(secrets.input);
  if (secrets && typeof page.useContext === 'function') page.useContext(secrets.context ?? null);
  return Promise.resolve()
    .then(() => page[method](...args))
    .then(
      value => ({ value }),
      error => ({ error: { code: error?.code || 'unsupported', message: String(error?.message || error) } }),
    );
}

// One executeScript per command in the common case. page.js is injected once per document: the first call
// probes for it, and only a new document (after navigation) costs the extra injection. The injection and retry
// are pinned to the probed documentId so they cannot land in a different document.
// A page whose main thread stops answering (a native alert, confirm or prompt blocks it until the user answers; below
// Test site no hook answers it): after PAGE_SLOW_MS a one-line probe runs in the page, and when that does not answer
// within PAGE_PROBE_MS either, the call fails with js_dialog instead of waiting for the command timeout. A page busy
// with its own async work (typing, a fetch) still answers the probe.
const PAGE_SLOW_MS = 6_000;
const PAGE_PROBE_MS = 2_000;

function callPage(tabId, method, args = []) {
  const call = printAware(tabId, () => callPageOnce(tabId, method, args));
  let timer;
  const watchdog = new Promise((_, reject) => {
    timer = setTimeout(async () => {
      const probe = chrome.scripting.executeScript({ target: { tabId }, func: () => true }).then(() => true, () => true);
      if (!(await resolvesWithin(probe, PAGE_PROBE_MS))) {
        reject(new ExtensionError('js_dialog', 'The page stopped answering; a JavaScript dialog is most likely open'));
      }
    }, PAGE_SLOW_MS);
  });
  return Promise.race([call, watchdog]).finally(() => clearTimeout(timer));
}

// chrome.scripting.executeScript for a page call. On the browser's own error page no page script runs: observe paths
// turn that into an error page observation (observePage); anything else fails that command only, never the session.
// beforeprint arrives over extension messaging while the original executeScript is still blocked in print().
// Only pending calls in the approved tab are affected; an idle page cannot manufacture a command result.
const printCalls = new Map();
function printAware(tabId, run) {
  const calls = printCalls.get(tabId) ?? new Set();
  printCalls.set(tabId, calls);
  let rejectPrint;
  const notice = new Promise((_, reject) => { rejectPrint = reject; });
  calls.add(rejectPrint);
  return Promise.race([Promise.resolve().then(run), notice]).finally(() => {
    calls.delete(rejectPrint);
    if (!calls.size) printCalls.delete(tabId);
  });
}

let silentJob = null;
const pendingPrints = new Map();
const seenPagePrints = new Set();
function printNotice(sender) {
  if (sender.id !== chrome.runtime.id || session?.status !== 'active'
    || !leaseTab(sender.tab?.id) || !sessionCovers(sender.url)) return false;
  if (silentJob?.tab === sender.tab.id) {
    silentJob.printed = true;
    ignore(send('file_print', {op:'mark',token:silentJob.token,leaseId:session.leaseId,tab:sender.tab.id}));
    return true;
  }
  ignore(send('file_print', {op:'page',leaseId:session.leaseId,tab:sender.tab.id}));
  const calls = printCalls.get(sender.tab.id);
  for (const reject of calls ?? []) reject(new ExtensionError(silentProfile ? 'page_print' : 'print_dialog',
    silentProfile ? 'The page started printing a PDF for the user.'
      : 'The page opened Firefox printing; the user can save a PDF from the print dialog or close it.'));
  return Boolean(calls?.size);
}

// A URL ending in .pdf is a hint, not a MIME check. Firefox gives the same injection error for its PDF viewer and a
// missing host grant, so this fallback keeps that uncertainty in the observation instead of inventing a MIME type.
function pdfAddress(url) {
  try { return /\.pdf$/i.test(new URL(url).pathname); } catch { return false; }
}

async function scriptPage(details) {
  try {
    return await chrome.scripting.executeScript(details);
  } catch (error) {
    if (BROWSER_ERROR_PAGE.test(String(error?.message || error))) {
      throw new ExtensionError('target_unavailable', BROWSER_ERROR_MESSAGE, { browserErrorPage: true });
    }
    if (/Missing host permission|Cannot access/i.test(String(error?.message || error))) {
      const tab = await chrome.tabs.get(details.target.tabId).catch(() => null);
      if (sessionCovers(tab?.url) && pdfAddress(tab.url)) {
        throw new ExtensionError('unsupported', 'This address may show a PDF', { pdf: true, inferred: true });
      }
    }
    throw error;
  }
}

async function callPageOnce(tabId, method, args = []) {
  await typingRhythmRestored;
  const secrets = secretOptions();
  let [injection] = await scriptPage({ target: { tabId }, func: pageCall, args: [method, args, secrets] });
  if (injection?.result?.missing) {
    const target = injection.documentId ? { tabId, documentIds: [injection.documentId] } : { tabId };
    await scriptPage({ target, files: ['input.js', 'page.js'] });
    [injection] = await scriptPage({ target, func: pageCall, args: [method, args, secrets] });
  }
  const outcome = injection?.result;
  if (outcome?.pdf) throw new ExtensionError('unsupported', 'This tab shows a PDF', { pdf: true });
  if (outcome?.error) throw new ExtensionError(outcome.error.code, numberSecrets(outcome.error.message));
  if (!outcome?.value) throw new ExtensionError('unsupported', 'Page returned no result', { teardown: true });
  // The values page.js redacted go into the vault here and nowhere else (after the result is numbered, so a value's
  // handle is the number its placeholder got).
  if (outcome.value && typeof outcome.value === 'object' && Object.hasOwn(outcome.value, VAULT_KEY)) {
    const { [VAULT_KEY]: found, ...rest } = outcome.value;
    const numbered = numberSecrets(rest);
    vaultFound(found);
    return numbered;
  }
  return numberSecrets(outcome.value);
}

// A short stable hash (FNV-1a, base 36) for the error page's revision: the same URL reads as the same page.
function shortHash(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(36);
}

// The revision of the browser's error page at `url`: a hash of the reported (redacted) URL, never of the raw one, so a
// low-entropy secret in the URL cannot be recovered from it.
function browserErrorRevision(url) {
  return `browser-error:${shortHash(String(reportedUrl(url)))}`;
}

// What the worker reports for a tab that shows the browser's own error page: the URL the tab tried (still on the
// approved site, or the observation is refused as an origin change by checkedObservation), no controls, a fixed text
// written here (no page text exists), `browserErrorPage: true` and the `browser_error_page` warning. The HTTP status is
// unknown: Chrome uses this page for an error status with an empty body and for network failures alike.
async function browserErrorObservation(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new ExtensionError('tab_changed', 'Selected tab was closed');
  if (!sessionCovers(tab.url)) throw new ExtensionError('origin_changed', 'Origin changed; select this tab again');
  const url = reportedUrl(tab.url);
  const text = 'The browser shows its own error page for this address: the server answered with an HTTP error and no '
    + 'page, or the site could not be reached. Nothing on it can be read or used; reload it later, or report it.';
  return {
    revision: browserErrorRevision(tab.url),
    documentId: 'browser-error',
    url,
    title: reportedText(String(tab.title ?? '').slice(0, 300)),
    text,
    textTruncated: false,
    blocks: [{ t: 'h1', text: 'Browser error page' }, { t: 'p', text }],
    blocksTruncated: false,
    controls: [],
    consent: null,
    warnings: ['browser_error_page'],
    browserErrorPage: true,
    viewport: { width: Number(tab.width) || 0, height: Number(tab.height) || 0, dpr: 1 },
    scroll: { top: 0, height: 0 },
  };
}

async function pdfObservation(tabId, inferred) {
  const tab = await chrome.tabs.get(tabId);
  if (!sessionCovers(tab.url)) throw new ExtensionError('origin_changed', 'Origin changed; select this tab again');
  const text = (inferred ? 'The address suggests this tab shows a PDF; its content type could not be confirmed. '
    : 'This tab shows a PDF. ') + 'Firefox does not expose its PDF viewer to the page reader. '
    + (['full', 'testing'].includes(grantedLevel()) ? 'At Act, choose Save this page as PDF when offered, or ask the user to save it.'
      : 'Ask the user for Act to save it.');
  return { revision: `pdf:${shortHash(String(reportedUrl(tab.url)))}`, documentId: 'pdf', url: reportedUrl(tab.url),
    title: 'PDF document', text, blocks: [{ t: 'p', text }], controls: [], consent: null, pdf: true,
    warnings: ['pdf_document', ...(inferred ? ['pdf_type_unconfirmed'] : [])],
    viewport: { width: Number(tab.width) || 0, height: Number(tab.height) || 0, dpr: 1 }, scroll: { top: 0, height: 0 } };
}

// observe or settleAndObserve through page.js, or, where the tab shows the browser's own error page, that page as an
// observation (the session goes on: the agent can report it, wait, or reload once the site is back).
async function observePage(tabId, method, args) {
  if (pdfPicker?.tabId === tabId && pdfPicker.requestId === session?.requestId) {
    const observation = { ...pdfPicker.observation, warnings: [...(pdfPicker.observation.warnings ?? []), 'pdf_save_pending'] };
    return method === 'settleAndObserve' ? { observation, settle: { reason: 'none', ms: 0 } } : observation;
  }
  try {
    const value = await callPage(tabId, method, args);
    const frames = globalThis.faiFrames;
    return frames ? await frames.withFrames(tabId, value, frames.optionsOf(method, args)) : value;
  } catch (error) {
    if (!error?.browserErrorPage && !error?.pdf) throw error;
    const observation = error.pdf ? await pdfObservation(tabId, error.inferred === true) : await browserErrorObservation(tabId);
    return method === 'settleAndObserve' ? { settle: { reason: 'none', ms: 0 }, observation } : observation;
  }
}

const AUTOMATIC_OPERATIONS = new Set(['cookies_necessary', 'newsletter_dismiss']);
const AUTOMATIC_REASONS = new Set(['popup_unchanged', 'popup_gone_or_changed', 'stale', 'target_unavailable',
  'blocked_risky', 'cross_origin', 'input_unavailable']);
const NUISANCE_PENDING_REASONS = new Set(['no_clear_cookie_choice', 'agent_interaction', 'unknown_task', 'task_related',
  'entered_data', 'no_clear_newsletter_close', 'deadline', 'attempt_limit', 'already_attempted', 'target_unavailable',
  'guardrail', 'pacing_unavailable', 'frame_unsupported', 'other_dialog', 'inspection_limit', 'not_blocking']);

function automaticReceipt(value) {
  if (!value || !AUTOMATIC_OPERATIONS.has(value.operation)
    || !['dismissed', 'unchanged', 'unavailable'].includes(value.outcome)) return null;
  return { operation: value.operation, outcome: value.outcome,
    reason: AUTOMATIC_REASONS.has(value.reason) ? value.reason : 'input_unavailable',
    ms: Number.isFinite(value.ms) ? Math.max(0, Math.min(60_000, Math.round(value.ms))) : 0,
    ...(typeof value.label === 'string' ? { label: value.label.slice(0, 160) } : {}) };
}

// Only observation-return boundaries run this stage. No status/capture/locate call, nor an agent's pending choice,
// can enable it. A document's two-attempt budget is shared across the top page and its approved child frames.
async function automaticPopupStage(tab, observation, options, commandId = null) {
  const current = session;
  if (current?.automaticPopups !== AUTOMATIC_POPUPS_POLICY || current.status !== 'active') return observation;
  const prior = current.automaticStage;
  const run = async () => {
    if (prior) {
      await prior.catch(() => {});
      if (session !== current || current.status !== 'active' || current.tabId !== tab.id) throw inactiveError();
      observation = await observePage(tab.id, 'observe', [options]);
    }
    const leaseId = current.leaseId;
    const deadline = Date.now() + 2_000;
    const live = () => session === current && current.leaseId === leaseId && current.status === 'active'
      && current.tabId === tab.id && current.automaticPopups === AUTOMATIC_POPUPS_POLICY
      && (!commandId || !cancelled.has(commandId));
    const assertLive = async () => {
      if (!live()) throw inactiveError();
      const active = await assertTab();
      if (!live() || active.id !== tab.id) throw inactiveError();
    };
    await assertLive();
    checkedObservation(observation, tab.id);
    const documents = current.automaticDocuments ??= new Map();
    const documentKey = `${tab.id}:${observation.documentId ?? observation.url}`;
    let used = documents.get(documentKey) ?? 0;
    if (used >= 2) {
      const pending = observation.consent ? [{ operation: 'cookies_necessary', reason: 'attempt_limit' }]
        : observation.overlay?.kind === 'newsletter' ? [{ operation: 'newsletter_dismiss', reason: 'attempt_limit' }] : [];
      return pending.length ? { ...observation, nuisancePending: pending } : observation;
    }
    if (observation.nuisancePresent === false) return observation;
    const automatic = [];
    const pending = [];
    let attempts = 0;
    let stopped = false;
    const consume = result => {
      const attempted = Number.isInteger(result?.attempted) ? Math.max(0, Math.min(2 - attempts, 2 - used, result.attempted)) : 0;
      if (attempted) {
        attempts += attempted;
        used += attempted;
        documents.set(documentKey, used);
        while (documents.size > 20) documents.delete(documents.keys().next().value);
      }
      for (const value of Array.isArray(result?.automatic) ? result.automatic.slice(0, attempted) : []) {
        const receipt = automaticReceipt(value);
        if (receipt) automatic.push(receipt);
      }
      for (const value of Array.isArray(result?.nuisancePending) ? result.nuisancePending.slice(0, 2) : []) {
        if (AUTOMATIC_OPERATIONS.has(value?.operation) && NUISANCE_PENDING_REASONS.has(value?.reason)
          && !pending.some(item => item.operation === value.operation && item.reason === value.reason)) {
          pending.push({ operation: value.operation, reason: value.reason });
        }
      }
      stopped ||= result?.stopped === true || automatic.some(item => item.outcome !== 'dismissed');
      return attempted;
    };
    // A readable cross-origin frame may hold cookies that must precede the top document's newsletter.
    // Keep those operation passes ordered; without one, page.js can do both in a single call.
    const combined = typeof observation.nuisancePresent === 'boolean' && !observation.frames?.some(frame => frame.read);
    const batches = combined ? [['cookies_necessary', 'newsletter_dismiss']] : [['cookies_necessary'], ['newsletter_dismiss']];
    for (const operations of batches) {
      const operation = operations[0];
      while (!stopped && attempts < 2 && used < 2 && Date.now() < deadline) {
        await assertLive();
        const remaining = combined ? Math.min(2 - attempts, 2 - used) : 1;
        const args = { ...options, enabled: true, remaining, deadline, operations, reportObservation: false };
        const guard = { commandId, deadline, leaseId, tabId: tab.id };
        current.automaticGuard = guard;
        let count = 0;
        try {
          count += consume(await callPage(tab.id, 'clearNuisances', [args]));
          await assertLive();
          if (!count && !stopped && Date.now() < deadline && globalThis.faiFrames?.clearNuisances) {
            count += consume(await globalThis.faiFrames.clearNuisances(tab.id, args));
            await assertLive();
          }
        } catch (error) {
          if (!live()) throw inactiveError();
          // Charge one uncertain attempt, as for a single operation. The page keeps its own count and
          // fingerprints, so a lost batch reply cannot replay presses that landed.
          if (!count) consume({ attempted: 1, automatic: [{ operation, outcome: 'unavailable', reason: 'input_unavailable', ms: 0 }], stopped: true });
          stopped = true;
          break;
        } finally {
          if (current.automaticGuard === guard) delete current.automaticGuard;
        }
        if (!count || combined) break;
      }
      if (stopped || attempts >= 2 || used >= 2 || Date.now() >= deadline) break;
    }
    if (attempts) {
      await assertLive();
      observation = await observePage(tab.id, 'observe', [options]);
      await assertLive();
    }
    return { ...observation, ...(automatic.length ? { automatic: automatic.slice(0, 2) } : {}),
      ...(pending.length ? { nuisancePending: pending.slice(0, 2) } : {}) };
  };
  const job = run();
  current.automaticStage = job;
  try { return await job; } finally { if (current.automaticStage === job) delete current.automaticStage; }
}

// The document was replaced or unloaded while a page call ran.
function isTeardown(error) {
  if (error?.teardown) return true;
  if (error instanceof ExtensionError) return false;
  return TEARDOWN.test(String(error?.message || error));
}

// Expectation texts (the run's textIncludes) the page script looks for in the rendered text past the viewport:
// lower-case strings of at most 200 characters, at most four. [] when absent or malformed.
function cleanExpectText(texts) {
  if (!Array.isArray(texts)) return [];
  return texts.filter(text => typeof text === 'string' && text.trim() && text.length <= 200)
    .map(text => text.toLowerCase()).slice(0, 4);
}

// Instruction terms for control ordering: lower-case words, at most MAX_TERMS. null when absent or malformed.
function cleanTerms(terms) {
  if (!Array.isArray(terms)) return null;
  return terms.filter(term => typeof term === 'string' && term.length <= 40)
    .map(term => term.toLowerCase()).slice(0, MAX_TERMS);
}

// Guardrail additions (src/guardrails.js): plain phrases, at most 40 of at most 60 characters. The page script escapes
// and compiles them itself; the worker never passes regex source. null when absent or malformed.
const MAX_FORBID = 40;
const FORBID_PHRASE = /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} '’&/:,!#%@-]{0,59}$/u;
function cleanForbid(forbid) {
  if (!Array.isArray(forbid)) return null;
  return forbid.filter(item => typeof item === 'string' && FORBID_PHRASE.test(item)).slice(0, MAX_FORBID);
}

// Observations never leave the worker unless they are from the leased origin (or its approved domain roots).
function checkedObservation(observation, tabId) {
  if (!sessionCovers(observation?.url)) {
    throw new ExtensionError('origin_changed', 'Origin changed; select this tab again', { left: leftOrigin(observation?.url) });
  }
  // The secret handles the agent may use (fill_secret, copy_secret): handles and placeholders only, never a value.
  const secrets = vaultView();
  const tabs = leaseTabsView(observation);
  // The lease's other exact origins this worker can follow (reachableOrigins): the runtime offers links and URLs there.
  const reachable = (session?.reachable ?? []).filter(origin => origin !== session.origin);
  const { nuisancePresent: _nuisance, ...reported } = observation;
  return { ...reported, tabId, ...(secrets.length ? { secrets } : {}), ...(tabs ? { tabs } : {}),
    ...(reachable.length ? { reachable } : {}), canSavePDF: typeof pdfSaveAPI() === 'function', silentPDF:silentProfile,
    saves: taskSaves.get(session.requestId) ?? [] };
}

// --- Dev logs and JavaScript dialogs, Test site only (docs/REFERENCE.md "Dev logs and JavaScript dialogs") ---------
// A session granted at testing (every origin listed under Test sites) gets extension/devhook.js in the page's own
// world and extension/devlog.js beside page.js, registered at document_start for its origins and injected into the
// page open now. Nothing is registered at any other level, and the registration goes when the session ends. The hook
// is visible to the page and what it reports is untrusted page content: acceptable only on the user's own test sites.
const DEV_SCRIPT_IDS = ['fai-devhook', 'fai-devlog'];

function devPatterns(origins) {
  return [...new Set((origins ?? []).map(origin => {
    try {
      const url = new URL(origin);
      return ['http:', 'https:'].includes(url.protocol) ? `${url.protocol}//${url.host}/*` : null;
    } catch {
      return null;
    }
  }).filter(Boolean))];
}

async function armDevHooks(current) {
  if (!current || cleanLevel(current.level) !== 'testing' || !chrome.scripting?.registerContentScripts) return;
  await disarmDevHooks();
  const matches = devPatterns([current.origin, ...(current.origins ?? [])]);
  if (!matches.length) return;
  current.devHooks = true;
  try {
    await chrome.scripting.registerContentScripts([
      { id: 'fai-devlog', matches, js: ['devlog.js'], runAt: 'document_start', persistAcrossSessions: false },
      { id: 'fai-devhook', matches, js: ['devhook.js'], runAt: 'document_start', world: 'MAIN', persistAcrossSessions: false },
    ]);
  } catch {
    // No host access for those origins yet (the page open now still gets the hook below).
  }
  await injectDevHooks(current.tabId);
}

async function injectDevHooks(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['devlog.js'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['devhook.js'], world: 'MAIN' });
  } catch {
    // A page the extension cannot script: no logs there.
  }
}

async function disarmDevHooks() {
  if (!chrome.scripting?.unregisterContentScripts) return;
  try {
    const registered = await chrome.scripting.getRegisteredContentScripts({ ids: DEV_SCRIPT_IDS });
    if (registered?.length) await chrome.scripting.unregisterContentScripts({ ids: registered.map(item => item.id) });
  } catch {
    // Nothing registered.
  }
}

// What the hook reported since the last read: { logs, logsDropped, dialog } (logs only when asked for), redacted as
// any page text this worker reports, or null outside a testing session.
async function devRead(tabId, withLogs) {
  if (!session?.devHooks || grantedLevel() !== 'testing') return null;
  let read = null;
  try {
    [{ result: read } = {}] = await chrome.scripting.executeScript({ target: { tabId }, args: [withLogs], func: drain => {
      const log = globalThis.__faiDevLog;
      if (!log) return { missing: true };
      return drain ? log.drain() : { dialog: log.takeDialog() };
    } });
  } catch {
    return null;
  }
  if (read?.missing) {
    // A document the registration did not reach (no host access): the hook from now on.
    await injectDevHooks(tabId);
    return withLogs ? { logs: [], logsDropped: 0 } : null;
  }
  const out = {};
  const dialog = read?.dialog;
  if (dialog && ['alert', 'confirm', 'prompt'].includes(dialog.kind)) {
    out.dialog = { kind: dialog.kind, text: reportedText(String(dialog.text ?? '')).slice(0, 300),
      answered: dialog.answered === 'accept' ? 'accept' : 'dismiss' };
    // The last dialog, for the Approve gate on accepting it (approveCommand kind dialog, armDialog).
    session.lastDialog = { kind: out.dialog.kind, text: out.dialog.text };
  }
  if (withLogs) {
    out.logs = (Array.isArray(read?.logs) ? read.logs : []).slice(-50).map(entry => {
      const item = { kind: String(entry?.kind ?? ''), text: reportedText(String(entry?.text ?? '')).slice(0, 300) };
      if (typeof entry?.method === 'string' && entry.method) item.method = entry.method.slice(0, 10);
      if (typeof entry?.url === 'string' && entry.url) item.url = reportedUrl(entry.url).slice(0, 300);
      if (Number.isInteger(entry?.status)) item.status = entry.status;
      return item;
    });
    out.logsDropped = Number.isInteger(read?.dropped) ? read.dropped : 0;
  }
  return out;
}

// An upload's file as the approval and the execute name it: { name, size } (a plain file name, at most 25 MB), or null.
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
function uploadFileInfo(file) {
  if (!file || typeof file !== 'object' || typeof file.name !== 'string' || !file.name || file.name.length > 255
    || /[\\/\u0000-\u001f]/.test(file.name) || !Number.isInteger(file.size) || file.size < 0 || file.size > MAX_UPLOAD_BYTES) return null;
  return { name: file.name, size: file.size };
}

// A dialog whose text names a destructive or paying step: accepting it asks the user first (Approve once).
const DIALOG_GATED = /\b(delete|deleting|remove|erase|destroy|discard|permanently|wipe|purge|buy|purchase|pay|payment|order|checkout|subscribe)\b/i;

// The answer the page's next confirm or prompt gets (act {dialog}, Test site only). Accepting after a dialog whose
// text is gated (DIALOG_GATED) needs the user's approval for exactly that dialog (approval, from takeApproval).
async function armDialog(tabId, answer, text, approval = null) {
  if (!session?.devHooks || grantedLevel() !== 'testing') {
    throw new ExtensionError('blocked_risky', 'JavaScript dialogs are answered only on a Test site');
  }
  if (answer === 'accept' && DIALOG_GATED.test(session.lastDialog?.text ?? '') && approval?.kind !== 'dialog') {
    throw new ExtensionError('blocked_risky', 'Accepting this dialog needs the user\'s approval in the FAI Browser window');
  }
  const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId }, args: [answer, text ?? null], func: (a, t) => {
    const log = globalThis.__faiDevLog;
    if (!log) return false;
    log.arm(a, typeof t === 'string' ? t : undefined);
    return true;
  } });
  if (!result) throw new ExtensionError('target_unavailable', 'The dialog hook is not on this page yet; reload it first');
}

// --- Lease tabs (docs/REFERENCE.md "Popups and new tabs") -------------------------------------------------------
// A tab the leased tab opens (an OAuth popup, a link that opens a new tab) joins the lease when its first page is on
// the approved origins, and commands follow it; a page anywhere else pauses the lease (child_tab) for the user, as
// before. The lease never reaches a tab it did not open: switch_tab moves only among these, and a closed child hands
// the commands back to the tab that opened it.
const MAX_LEASE_TABS = 8;
const CHILD_URL_WAIT_MS = 10_000;
const CHILD_POLL_MS = 250;

function leaseTab(tabId) {
  return session?.tabs?.find(entry => entry.tabId === tabId) ?? null;
}

// The lease's tabs for a result (only when there is more than one): ids, the page each shows, which one is current.
function leaseTabsView(observation) {
  if (!Array.isArray(session?.tabs) || session.tabs.length < 2) return null;
  return session.tabs.map(entry => {
    const current = entry.tabId === session.tabId;
    if (current && observation) {
      entry.url = reportedUrl(observation.url ?? entry.url);
      entry.title = reportedText(String(observation.title ?? entry.title ?? '')).slice(0, 120);
    }
    return { id: entry.id, url: entry.url ?? '', title: entry.title ?? '', ...(current ? { current: true } : {}) };
  });
}

// The origin of a tab or window the page opened, for its child_tab pause (issue #13: the agent can then request it up
// front): { origin } with the origin only, redacted like leftOrigin; {} while it shows no page yet or the browser
// withholds its URL (it shows it only with site access to that origin).
function childOrigin(url) {
  return url && url !== 'about:blank' ? leftOrigin(url) : {};
}

// A child that paused the lease before its address was readable (a popup window opens on about:blank first): its
// origin is reported once for the same lease when it shows up within CHILD_URL_WAIT_MS, while the pause lasts.
async function reportChildOrigin(current, tabId) {
  const deadline = Date.now() + CHILD_URL_WAIT_MS;
  while (Date.now() < deadline && session === current && current.status === 'paused') {
    await delay(CHILD_POLL_MS);
    const fresh = await chrome.tabs.get(tabId).catch(() => null);
    if (!fresh) return;
    const found = childOrigin(fresh.pendingUrl || fresh.url || '');
    if (found.origin) {
      if (session === current && current.status === 'paused') {
        await send('status', { leaseId: current.leaseId, status: 'paused', reason: 'child_tab', ...found }).catch(() => {});
      }
      return;
    }
  }
}

// In multiple-tab mode a download can close its empty child before any document commits.
// Ignore its queued activation only if control is already back on the approved task tab.
async function closedChild(current, tabId) {
  const parent = await chrome.tabs.get(current.tabId).catch(() => null);
  const active = parent ? await chrome.tabs.query({ active: true, windowId: parent.windowId }) : [];
  if (session !== current || current.status !== 'active') return;
  if (!parent || active[0]?.id !== parent.id || !sessionCovers(parent.url)) {
    await endSession('paused', 'tab_changed');
    return;
  }
  current.closedChildren ??= new Set();
  current.closedChildren.add(tabId);
  if (current.closedChildren.size > MAX_CREATED) current.closedChildren.delete(current.closedChildren.values().next().value);
}

// A child of a lease tab: followed once its URL is known (an about:blank start waits for its first navigation).
async function followChild(tab) {
  const current = session;
  const opener = leaseTab(tab.openerTabId);
  if (!opener || current?.status !== 'active' || leaseTab(tab.id)) return;
  if (current.tabMode !== 'multiple') {
    // One task tab: the child pauses the lease at once, naming its origin when the browser shows it.
    const found = childOrigin(tab.pendingUrl || tab.url || '');
    await endSession('paused', 'child_tab', found);
    if (!found.origin) ignore(reportChildOrigin(current, tab.id));
    return;
  }
  // pendingUrl may become a download, never a document. Adopt only a committed URL.
  let url = tab.url || '';
  const deadline = Date.now() + CHILD_URL_WAIT_MS;
  while ((!url || url === 'about:blank') && Date.now() < deadline && session === current) {
    await delay(NAV_POLL_MS);
    const fresh = await chrome.tabs.get(tab.id).catch(() => null);
    if (!fresh) {
      await closedChild(current, tab.id);
      return;
    }
    url = fresh.url || '';
    tab = fresh;
  }
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple') return;
  if (!url || url === 'about:blank' || !sessionAllows(url) || current.tabs.length >= MAX_LEASE_TABS) {
    await endSession('paused', 'child_tab', childOrigin(url));
    return;
  }
  const permitted = await hasSitePermission([taskOriginPattern(new URL(url).origin)]);
  // Reapproving with Use during this await revokes multiple-tab authority immediately.
  if (session === current && current.status === 'active' && current.tabMode !== 'multiple') {
    await endSession('paused', 'child_tab', childOrigin(url));
    return;
  }
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple') return;
  // It can disappear while the browser's site permission check is in flight.
  if (!(await chrome.tabs.get(tab.id).catch(() => null))) {
    await closedChild(current, tab.id);
    return;
  }
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple') return;
  // Recheck after the last await: concurrent children must not exceed the cap or duplicate an entry.
  if (!permitted || current.tabs.length >= MAX_LEASE_TABS) {
    await endSession('paused', 'child_tab', childOrigin(url));
    return;
  }
  if (leaseTab(tab.id)) return;
  const entry = { id: `t${Math.max(...current.tabs.map(item => Number(item.id.slice(1)))) + 1}`,
    tabId: tab.id, opener: opener.tabId, url: reportedUrl(url), title: '', origin: originOf(url) };
  current.tabs.push(entry);
  // Grouping is cosmetic: a tab the browser will not move or group (a popup window's) still belongs to the request.
  await groupLeaseTab(current, tab.id).catch(() => {});
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple') return;
  // Commands follow the child when it is in front (a link's new tab, a popup window). One the page opened in the
  // background stays listed in `tabs` for `tab: "tN"`: making it current would act on a tab the user does not see,
  // and the next command would find the request's tab no longer active (issue #30: tab_changed).
  const fresh = await chrome.tabs.get(tab.id).catch(() => null);
  if (fresh?.active && session === current && current.status === 'active' && current.tabMode === 'multiple') {
    current.tabId = tab.id;
    // The origin that was checked above (the live URL may still read about:blank).
    current.origin = originOf(url) ?? current.origin;
  }
}

// True when a page at `url` is one this session may work on, without moving the session there (see sessionCovers):
// its current origin, another reachable exact origin of the lease, or under an approved domain root.
function sessionAllows(url) {
  const next = originOf(url);
  if (!session || !next) return false;
  if (next === session.origin || reachableOrigin(next)) return true;
  return session.scope === 'domain' && originCovered(next, session.sites ?? []);
}

// Only tabs recorded in this lease can join FAI's group, and only while the lease's home tab is in it. Personal tabs
// are never adopted by group membership. On the one markChain, like every group change.
function groupLeaseTab(current, tabId) {
  if (!chrome.tabs.group || !chrome.tabGroups) return Promise.resolve();
  const live = () => session === current && current.status === 'active' && current.tabMode === 'multiple';
  const step = markChain.then(async () => {
    if (!live()) return;
    const home = await chrome.tabs.get(current.homeTabId).catch(() => null);
    if (!home || current.groupId == null || home.groupId !== current.groupId) return;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || (tab.groupId ?? NO_GROUP) !== NO_GROUP) return;
    if (!live()) return;
    // A popup window's tab stays in its window (the browser moves and groups only tabs of normal windows).
    const win = tab.windowId !== home.windowId ? await chrome.windows.get(tab.windowId).catch(() => null) : null;
    if (win && win.type !== 'normal') return;
    if (!live()) return;
    if (tab.windowId !== home.windowId) await chrome.tabs.move(tabId, { windowId: home.windowId, index: -1 });
    if (!live()) return;
    await joinFaiGroup(tabId);
    if (!live()) return;
    await saveMarked();
  });
  markChain = step.catch(() => {});
  return step;
}

async function openLeaseTab(url) {
  const current = session;
  if (current?.tabMode !== 'multiple') {
    throw new ExtensionError('blocked_risky', 'Use allows one task tab; choose Act to allow multiple task tabs');
  }
  if (current.tabs.length >= MAX_LEASE_TABS) throw new ExtensionError('blocked_risky', 'This request already has eight task tabs');
  const parsed = new URL(url);
  if (parsed.username || parsed.password || !sameSessionSite(url)) throw new ExtensionError('cross_origin', 'Tab outside approved site');
  if (!(await hasSitePermission([taskOriginPattern(parsed.origin)]))) {
    throw new ExtensionError('blocked_risky', 'Browser site access is required for another task tab; approve again');
  }
  const home = await chrome.tabs.get(current.homeTabId);
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple') throw inactiveError();
  // Inactive until registered: onActivated must not mistake our own new tab for a personal-tab switch.
  const tab = await chrome.tabs.create({ windowId: home.windowId, url, active: false });
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple' || current.tabs.length >= MAX_LEASE_TABS) {
    await ignore(chrome.tabs.remove(tab.id));
    throw new ExtensionError('blocked_risky', 'This request changed while opening its tab');
  }
  const id = `t${Math.max(...current.tabs.map(item => Number(item.id.slice(1)))) + 1}`;
  current.tabs.push({ id, tabId: tab.id, opener: current.tabId, url: reportedUrl(url), title: '', origin: parsed.origin });
  await groupLeaseTab(current, tab.id);
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple') throw inactiveError();
  current.tabId = tab.id;
  await chrome.tabs.update(tab.id, { active: true });
  await waitTabComplete(tab.id, OPEN_LOAD_MS);
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple') throw inactiveError();
  return assertTab();
}

// The command target moves to another tab of the lease (switch_tab): it is brought to the front of its window.
async function switchLeaseTab(id) {
  const current = session;
  const entry = current?.tabs?.find(item => item.id === id);
  if (!entry) throw new ExtensionError('target_unavailable', 'That tab is not part of this request');
  const tab = await chrome.tabs.get(entry.tabId).catch(() => null);
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple') throw inactiveError();
  if (!tab) {
    current.tabs = current.tabs.filter(item => item !== entry);
    throw new ExtensionError('target_unavailable', 'That tab was closed');
  }
  if (!sameSessionSite(tab.url)) throw new ExtensionError('cross_origin', 'That tab left the approved site');
  if (!(await hasSitePermission([taskOriginPattern(new URL(tab.url).origin)]))) throw new ExtensionError('blocked_risky', 'Browser site access was removed');
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple') throw inactiveError();
  const active = await chrome.tabs.update(entry.tabId, { active: true }).catch(() => null);
  if (session !== current || current.status !== 'active' || current.tabMode !== 'multiple') throw inactiveError();
  if (!active || !sessionCovers(active.url)) throw new ExtensionError('cross_origin', 'That tab left the approved site');
  current.tabId = entry.tabId;
  return active;
}

// A lease tab closed: dropped; when it was the current one, commands go back to the tab that opened it (an OAuth
// popup that closes itself), else the lease pauses.
function leaseTabClosed(tabId) {
  const entry = leaseTab(tabId);
  if (!entry) return false;
  session.tabs = session.tabs.filter(item => item !== entry);
  if (session.tabId !== tabId) return true;
  const back = leaseTab(entry.opener) ?? session.tabs.at(-1);
  if (!back) return false;
  session.tabId = back.tabId;
  if (back.origin) session.origin = back.origin;
  ignore(chrome.tabs.update(back.tabId, { active: true }).catch(() => {}));
  return true;
}

const resolvesWithin = (promise, ms) => new Promise(resolve => {
  const timer = setTimeout(() => resolve(false), ms);
  promise.then(() => {
    clearTimeout(timer);
    resolve(true);
  });
});

// Watches the tab for a navigation started by the action. Registered before dispatch so no event is missed;
// tabs.onUpdated is backed by a short chrome.tabs.get poll because its 'loading' event can trail the click by
// several hundred milliseconds. `fromTab` is the tab as it was just before dispatch.
function watchNavigation(fromTab) {
  const tabId = fromTab.id;
  const fromUrl = fromTab.url;
  // A tab still loading its first document is not evidence of a new navigation; only a transition counts.
  const wasLoading = fromTab.status === 'loading';
  let started = false;
  let urlChanged = false;
  let complete = false;
  let markChange;
  let markComplete;
  const changePromise = new Promise(resolve => { markChange = resolve; });
  const completePromise = new Promise(resolve => { markComplete = resolve; });
  const note = ({ status, url, pendingUrl }, fromEvent) => {
    if ((status === 'loading' && (fromEvent || !wasLoading)) || (pendingUrl && pendingUrl !== fromUrl)) {
      started = true;
      markChange();
    }
    if (url && url !== fromUrl) {
      urlChanged = true;
      markChange();
    }
    if (status === 'complete' && started && (fromEvent || urlChanged)) {
      complete = true;
      markComplete();
    }
  };
  const listener = (id, info) => {
    if (id === tabId) note(info, true);
  };
  chrome.tabs.onUpdated.addListener(listener);
  const poll = async () => {
    try {
      note(await chrome.tabs.get(tabId), false);
    } catch {
      // A closed tab surfaces as tab_changed on the next page call.
    }
  };
  // Resolves when `signal` resolves or `deadline` passes, polling the tab in between.
  const waitUntil = async (signal, done, deadline) => {
    let settled = false;
    signal.then(() => { settled = true; });
    while (!done() && !settled && Date.now() < deadline) {
      await resolvesWithin(signal, Math.min(NAV_POLL_MS, Math.max(0, deadline - Date.now())));
      if (!done() && !settled) await poll();
    }
    return done();
  };
  return {
    get started() {
      return started;
    },
    get urlChanged() {
      return urlChanged;
    },
    // Waits up to NAV_START_WINDOW_MS after dispatch for a load to start or the URL to change.
    // 'load' when a document load started, 'url' for a same-document URL change, 'none' otherwise.
    async waitStart(dispatchedAt) {
      await waitUntil(changePromise, () => started || urlChanged, dispatchedAt + NAV_START_WINDOW_MS);
      return started ? 'load' : urlChanged ? 'url' : 'none';
    },
    // After a load started: 'complete', or 'cap' at NAV_CAP_MS after dispatch (at least NAV_MIN_LOAD_MS from now).
    async waitLoad(dispatchedAt) {
      const deadline = Math.max(dispatchedAt + NAV_CAP_MS, Date.now() + NAV_MIN_LOAD_MS);
      return (await waitUntil(completePromise, () => complete, deadline)) ? 'complete' : 'cap';
    },
    dispose() {
      chrome.tabs.onUpdated.removeListener(listener);
    },
  };
}

// A viewport point for a point click: finite, non-negative x and y (CSS pixels of the leased tab).
function validPoint(point) {
  return Boolean(point) && typeof point === 'object' && Number.isFinite(point.x) && Number.isFinite(point.y)
    && point.x >= 0 && point.y >= 0;
}

function validateAction(action) {
  if (!action || typeof action !== 'object' || !ACTION_TYPES.has(action.type)) {
    throw new ExtensionError('unsupported', 'Unsupported action');
  }
  if (action.target !== undefined && typeof action.target !== 'string') {
    throw new ExtensionError('unsupported', 'Invalid action target');
  }
  // A point click: a click with a viewport point and no target; page.js runs it only on the control it located.
  if (action.point !== undefined && (action.type !== 'click' || action.target !== undefined || !validPoint(action.point))) {
    throw new ExtensionError('unsupported', 'Invalid point');
  }
  // No command can lift a page-script block (the removed Jev intent clearance included).
  if (action.intentCleared !== undefined) throw new ExtensionError('unsupported', 'Invalid cleared click');
  if (['navigate_allowed_url', 'open_tab'].includes(action.type) && !sameSessionSite(action.url)) {
    throw new ExtensionError('cross_origin', 'Navigation outside selected origin');
  }
  // An approved action (the Approve gate): bound to a target, never a point (copy_secret names a handle instead; an
  // accepted dialog has no control, the dialog's own text was approved).
  if (action.approvalId !== undefined && (!['click', 'fill_secret', 'copy_secret', 'upload', 'submit_field', 'dialog'].includes(action.type) || action.point !== undefined
    || (!['copy_secret', 'dialog'].includes(action.type) && action.target === undefined)
    || typeof action.approvalId !== 'string' || action.approvalId.length > 64)) {
    throw new ExtensionError('unsupported', 'Invalid approved click');
  }
  // A secret handle's use: always approved, by handle; a fill on a target, a copy on none. Never a value.
  if (action.type === 'fill_secret' || action.type === 'copy_secret') {
    if (typeof action.handle !== 'string' || !/^\d{1,4}$/.test(action.handle) || typeof action.approvalId !== 'string'
      || action.text !== undefined || (action.type === 'fill_secret') !== (action.target !== undefined)) {
      throw new ExtensionError('unsupported', 'Invalid secret action');
    }
  }
  // Enter in a filled text field: on a target only (page.js gates it as the form submit it is).
  if (action.type === 'submit_field' && action.target === undefined) {
    throw new ExtensionError('unsupported', 'Invalid field submit');
  }
  if (action.type === 'press' && (typeof action.key !== 'string' || action.key.length > 20)) {
    throw new ExtensionError('unsupported', 'Invalid key');
  }
  if (action.type === 'hover' && action.target === undefined) throw new ExtensionError('unsupported', 'Invalid hover');
  if (action.type === 'upload' && (action.target === undefined || !uploadFileInfo(action.file) || typeof action.file.data !== 'string'
    || action.file.data.length > Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 || typeof action.approvalId !== 'string')) {
    throw new ExtensionError('unsupported', 'Invalid upload');
  }
  if (action.type === 'history' && (!HISTORY_MOVES.has(action.move) || action.target !== undefined)) {
    throw new ExtensionError('unsupported', 'Invalid history move');
  }
  if (action.type === 'switch_tab' && (typeof action.tab !== 'string' || !/^t\d{1,5}$/.test(action.tab))) {
    throw new ExtensionError('unsupported', 'Invalid tab');
  }
  if (action.type === 'dialog' && (!['accept', 'dismiss'].includes(action.answer) || (action.text !== undefined
    && (typeof action.text !== 'string' || action.text.length > 5000)))) {
    throw new ExtensionError('unsupported', 'Invalid dialog answer');
  }
  // Typed text (the agent's own, never a supplied value): a plain fill of a string.
  if (action.typed !== undefined && (action.type !== 'fill_supplied_text' || action.typed !== true)) {
    throw new ExtensionError('unsupported', 'Invalid typed fill');
  }
}

// A history move of the leased tab: Chrome's own back, forward or reload. Back and forward go only to an entry of
// the same origin when the page can tell (the Navigation API lists same-origin entries only); without it the landing
// page's origin check pauses the lease as for any navigation off the approved site.
async function historyMove(tabId, move) {
  if (move !== 'reload') {
    const [probe] = await chrome.scripting.executeScript({ target: { tabId }, func: historyProbe, args: [move] }).catch(() => []);
    if (probe?.result === false) throw new ExtensionError('cross_origin', `There is no page to go ${move} to on the approved site`);
  }
  if (move === 'back') await chrome.tabs.goBack(tabId);
  else if (move === 'forward') await chrome.tabs.goForward(tabId);
  else await chrome.tabs.reload(tabId);
}

// In the page: whether the next history entry that way is listed (same origin), or null when the page cannot tell.
function historyProbe(move) {
  const navigation = globalThis.navigation;
  if (!navigation?.entries || !navigation.currentEntry) return null;
  const index = navigation.currentEntry.index + (move === 'back' ? -1 : 1);
  return index >= 0 && index < navigation.entries().length;
}

async function observeCommand(command) {
  await globalThis.faiDownloads?.refresh();
  const printed = await send('file_print',{op:'poll',token:pendingPrints.get(session?.requestId),leaseId:session?.leaseId,tab:session?.tabId}).catch(()=>({}));
  silentProfile=printed.silent === true;
  if(printed.saved) pendingPrints.delete(session.requestId);
  if(printed.saves?.length) mergeTaskSaves(session.requestId,printed.saves);
  const tab = await assertTab();
  const terms = cleanTerms(command.args?.terms);
  if (terms && session) session.terms = terms;
  // Each observe states the run's additions; none means none (a later run never inherits an earlier run's list).
  const forbid = cleanForbid(command.args?.forbid) ?? [];
  if (session) session.forbid = forbid;
  // Each observe states its expectation texts too (none means none); the act that follows keeps them.
  const expectText = cleanExpectText(command.args?.expectText);
  if (session) session.expectText = expectText;
  const allow = commandCapabilities(command);
  const sites = sessionSites();
  const observationOptions = { terms: session?.terms ?? [], forbid, allow, sites, expectText };
  let observation = await observePage(tab.id, 'observe', [observationOptions]);
  if (pdfPicker?.tabId === tab.id) return checkedObservation(observation, tab.id);
  observation = await automaticPopupStage(tab, observation, observationOptions, command.id);
  if(printed.saved) observation.saved=[printed.saved];
  else if(pendingPrints.has(session.requestId))observation.save={kind:'pdf',state:'pending',silent:true};
  const late=globalThis.faiDownloads?.take(session.requestId);
  const lateStates=globalThis.faiDownloads?.takeStatuses(session.requestId);
  if(lateStates?.length)observation.downloads=lateStates;
  if(late?.length)observation.saved=[...(observation.saved ?? []),...late];
  if(pagePrintNotice || printed.saves?.some(item=>item.by==='page' && !seenPagePrints.has(item.id))) observation.warnings=[...(observation.warnings ?? []),'page_print_saved'];
  pagePrintNotice=false;
  for(const item of printed.saves ?? []) if(item.by==='page')seenPagePrints.add(item.id);
  while(seenPagePrints.size>50)seenPagePrints.delete(seenPagePrints.values().next().value);
  // Test site: the dialog the page opened since the last read, and the dev logs when the observe asks for them.
  const dev = await devRead(tab.id, command.args?.logs === true);
  return checkedObservation(dev ? { ...observation, ...dev } : observation, tab.id);
}

// The `locate` command (a point click's first half): the control under a viewport point on the expected revision,
// described as an observation control, with its id when it is one of the observed controls. Nothing runs; the
// execute that follows carries the same point and page.js clicks only the element located here.
async function locateCommand(command) {
  const { point, expectedRevision } = command.args ?? {};
  if (!validPoint(point)) throw new ExtensionError('unsupported', 'Invalid point');
  if (typeof expectedRevision !== 'string') throw new ExtensionError('unsupported', 'expectedRevision is required');
  const tab = await assertTab();
  const terms = cleanTerms(command.args?.terms) ?? session.terms ?? [];
  const forbid = cleanForbid(command.args?.forbid) ?? session.forbid ?? [];
  const allow = commandCapabilities(command);
  const sites = sessionSites();
  // A point lands in the top document (a point on a cross-origin frame is refused there as point_frame).
  const revision = globalThis.faiFrames?.resolve(tab.id, expectedRevision, undefined).top ?? expectedRevision;
  const found = await callPage(tab.id, 'locate', [{ x: point.x, y: point.y }, revision, terms, forbid, allow, sites]);
  return { id: typeof found?.id === 'string' ? found.id : null, control: found?.control ?? null };
}

// Settles in the document that is current after a navigation and observes it. A document that is torn down
// under the call (a redirect, or a load that began after the start window) is waited for and observed again.
async function observeAfterNavigation(tabId, terms, forbid = [], allow = [...CAPABILITIES['read-only']], sites = [],
  expectText = []) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await observePage(tabId, 'settleAndObserve', [SETTLE_AFTER_NAVIGATION, terms, forbid, allow, sites, expectText]);
    } catch (error) {
      if (attempt >= 2 || !isTeardown(error)) throw error;
      await waitTabComplete(tabId, NAV_START_WINDOW_MS);
    }
  }
}

// Polls until the tab's current load completes, at most `ms`.
async function waitTabComplete(tabId, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.status !== 'loading') return;
    await delay(NAV_POLL_MS);
  }
}

// --- Approve gate (docs/REFERENCE.md "Approve gate") ----------------------------------------------------------
// An agent's act on a gated control (purchase, secret, delete, submit) sends an `approve` command first. The worker
// reads the control from the page itself (page.js approvalInfo: label, label hash, gate class, a detected total),
// adds it to its tab's approval bundle (its approval window over the tab, a red badge, a popup card; never the toolbar
// popup) and waits for the user's click. Approve once
// mints a random single-use approvalId bound to the tab, lease, document, revision, target, class and label hash, valid
// for 60 s (5 min when no act waited for the click: the agent is woken to use it); Deny refuses. The execute that
// follows carries the id: only an id this worker minted, unused, unexpired and
// bound to that very dispatch lets page.js run the control (it rechecks the label and class itself). The daemon only
// ever relays ids; it cannot mint one. Settings (chrome.storage.local `approvals`, never config.json): ask before
// purchases, credential actions and actions above the granted level; all on. There is no "always allow".
const APPROVAL_CLASSES = ['purchase', 'secret', 'delete', 'submit'];
const APPROVAL_PENDING_MS = 5 * 60_000;
const APPROVAL_USE_MS = 60_000;
// An approval decided while no act waited for it: the agent learns of it through a wake (a queued Codex turn or a busy
// session may start late), so it stays usable this long from the decision.
const APPROVAL_WAKE_USE_MS = 5 * 60_000;
const APPROVAL_MAX_WAIT_MS = 120_000;
const APPROVAL_PROMPT_PAGE = 'approve.html';
const APPROVAL_PROMPT_SIZE = { width: 440, height: 420 };
const MAX_APPROVALS = 20;
let approvalSettings = { purchase: true, secret: true, level: true };
// id -> { id, key, tabId, leaseId, requestId, origin, title, revision, documentId, target, cls, label, labelHash, total,
// note, level, createdAt, expiresAt, status: pending | approved | denied, approvalId, useBy, waiters, host,
// pageChanged }
const approvals = new Map();

// A random id from the platform's secure source (never Math.random): approval ids are the user's consent.
function randomId() {
  if (typeof globalThis.crypto?.randomUUID !== 'function') throw new Error('No secure random source');
  return globalThis.crypto.randomUUID();
}

function cleanApprovalSettings(value) {
  return { purchase: value?.purchase !== false, secret: value?.secret !== false, level: value?.level !== false };
}

async function loadApprovalSettings() {
  const saved = await chrome.storage.local.get(['approvals']);
  approvalSettings = cleanApprovalSettings(saved.approvals);
}

// Which setting covers a class: purchases, credential actions, or anything above the granted level.
function approvalSetting(cls) {
  return cls === 'purchase' ? 'purchase' : cls === 'secret' ? 'secret' : 'level';
}

// What the popup card and the approval window show (no label hash, no approvalId, never a secret's value: a secret
// use shows its handle, its placeholder and the origin it came from).
function approvalView(entry) {
  return {
    id: entry.id, requestId: entry.requestId, origin: entry.origin, ...(entry.frameOf ? { frameOf: entry.frameOf } : {}),
    title: entry.title, host: entry.host, cls: entry.cls, label: entry.label,
    ...(entry.pageChanged ? { pageChanged: true } : {}),
    ...(entry.total ? { total: entry.total } : {}), ...(entry.note ? { note: entry.note } : {}), level: entry.level,
    ...(entry.kind ? { kind: entry.kind, handle: entry.handle, secret: entry.secret } : {}),
    ...(entry.file ? { file: { ...entry.file } } : {}),
    createdAt: entry.createdAt, expiresAt: entry.expiresAt,
  };
}

function publishApprovals() {
  storeSession({ approvals: [...approvals.values()].filter(entry => entry.status === 'pending').map(approvalView) });
  syncBundles();
}

function settleApproval(entry, answer) {
  for (const resolve of entry.waiters) resolve(answer);
  entry.waiters.clear();
}

// Drops approvals past their time (approved and unused: 60 s, or 5 min when no act waited; denied: when its bundle
// would have ended), and with `leaseId` every approval of that lease (its session ended). A pending approval waits in
// its bundle, which expires as a whole (syncBundles).
function expireApprovals(leaseId = null) {
  const now = Date.now();
  for (const entry of [...approvals.values()]) {
    const stale = (entry.status === 'approved' && now > entry.useBy) || (entry.status === 'denied' && now > entry.expiresAt);
    if (!stale && (leaseId === null || entry.leaseId !== leaseId)) continue;
    approvals.delete(entry.id);
    settleApproval(entry, { decision: entry.status === 'denied' ? 'denied' : 'pending' });
  }
  publishApprovals();
}

// --- Approval bundles (spec #87 "Combined approvals"; docs/REFERENCE.md "Approve gate") ------------------------------
// Everything the agent waits on for one task tab is one bundle: every pending action approval of that lease and tab,
// plus the request's open ask for more (a higher level and/or more sites) while this browser runs that request. The
// ask joins the tab the lease was on when it was first seen. One approval window per browser (approve.html?bundle=<id>)
// shows the oldest bundle, each item on its own line, with one Approve and one Deny; other tabs' bundles wait for it
// and are never refused. A bundle's version changes when an item joins or leaves: Approve and Deny carry the version
// the user saw, and a changed bundle refuses them (bundle_changed). A bundle stays open 5 min from its newest item and
// 10 min at most, and its items do not expire on their own. Closing its window is not an answer: the bundle stays
// pending (badge, popup card) and the window comes back once when an item joins, when the agent's next call is paused
// (the daemon raises its request's pausedCallSeq: a repeat act, observe, wait or open), or when the user clicks Show
// approval window on the card. The daemon gets `bundle_open` when the window opens and whenever its items
// change, then one `bundle_decision` (approved, denied or expired) after every item was applied here. When the lease,
// the request or the site ends, the bundle goes with it and no decision is sent.
const BUNDLE_IDLE_MS = 5 * 60_000;
const BUNDLE_MAX_MS = 10 * 60_000;
const BUNDLE_CHANGED = 'Updated: the agent added an item. Check the list again.';
const BUNDLE_GONE = 'This approval is no longer waiting.';
const ASKS_KEPT = 100;
// `leaseId|tabId` -> { id, key, leaseId, tabId, requestId, host, version, entryIds, askId, openedAt, newestAt, windowId,
// opening, dismissed, announced, deciding, pausedSeen }
const bundles = new Map();
// The tab each ask joined (ask id -> tab id), and the asks answered or expired in a bundle (never bundled again).
const askTabs = new Map();
const settledAsks = new Set();
let bundleTimer = null;

function keepRecent(collection) {
  while (collection.size > ASKS_KEPT) collection.delete(collection.keys().next().value);
}

// The ask for more on the request this browser runs while its lease is active: a member of that tab's bundle.
function liveAsk() {
  if (session?.status !== 'active') return null;
  const request = requests.find(item => item.requestId === session.requestId && item.state === 'active' && here(item));
  const ask = request?.ask;
  if (typeof ask?.id !== 'string' || settledAsks.has(ask.id)) return null;
  if (!askTabs.has(ask.id)) {
    askTabs.set(ask.id, session.tabId);
    keepRecent(askTabs);
  }
  return ask;
}

/** Whether a request's ask is shown in a bundle (or was answered there): no ask card, no request window for it. */
function askBundled(request) {
  const id = request?.ask?.id;
  return typeof id === 'string' && (settledAsks.has(id) || [...bundles.values()].some(bundle => bundle.askId === id));
}

// The requests as the popup sees them: an ask a bundle shows is marked, so the popup shows no second card for it.
function requestsView() {
  return requests.map(item => {
    const candidate = currentTabPages.get(item.requestId);
    const local = item.currentTab && item.state === 'pending' ? { ...item, currentTabPage: candidate?.page ?? null,
      ...(candidate?.page ? { origins: [candidate.page.origin] } : { currentTabUnavailable: CURRENT_TAB_REFUSAL }) } : item;
    return askBundled(item) ? { ...local, askBundled: true } : local;
  });
}

// The daemon's count of the request's paused calls (0 before the first), or null when this browser has no view of it.
function pausedCalls(requestId) {
  const request = requests.find(item => item.requestId === requestId);
  if (!request) return null;
  return Number.isInteger(request.pausedCallSeq) ? request.pausedCallSeq : 0;
}

function bundleExpiry(bundle) {
  return Math.min(bundle.newestAt + BUNDLE_IDLE_MS, bundle.openedAt + BUNDLE_MAX_MS);
}

function bundleWire(bundle) {
  return { requestId: bundle.requestId, tabId: bundle.tabId, bundleId: bundle.id, version: bundle.version,
    askId: bundle.askId, entryIds: [...bundle.entryIds] };
}

// The ask as the bundle shows and applies it: the level asked (or the one granted, for an ask for sites only), the
// sites it adds, and what the Approve click asks the browser for (askSiteAccess): the sites the ask adds or needs
// access to, the task's own origin when the level brings multiple task tabs, and the domain roots' patterns when the
// task or the ask has a root. Never a site of the request the ask is not about.
function askView(ask) {
  const strings = list => (Array.isArray(list) ? list.filter(item => typeof item === 'string') : []);
  const added = strings(ask.origins);
  const access = strings(ask.access);
  const level = cleanLevel(ask.level) ?? grantedLevel() ?? 'read-only';
  const request = requests.find(item => item.requestId === session?.requestId);
  const wanted = [...new Set([...strings(request?.origins), ...added])];
  const own = approvalTabMode(level) === 'multiple' ? [session?.origin] : [];
  const origins = [...new Set([...own, ...added, ...access])].filter(origin => typeof origin === 'string' && !origin.includes('*'));
  const roots = [...new Set(wanted.map(siteRoot).filter(Boolean))];
  const domain = roots.length > 0 && (session?.scope === 'domain' || added.some(origin => siteRoot(origin)));
  return { id: ask.id, level: cleanLevel(ask.level), origins: added, access,
    apply: { level, origins, patterns: domain ? roots.map(sitePattern) : [], scope: domain ? 'domain' : null } };
}

// What the window and the popup card show, the bundle on screen first.
function bundleViews() {
  return [...bundles.values()].sort((a, b) => a.openedAt - b.openedAt).map(bundle => {
    const ask = bundle.askId ? requests.find(item => item.requestId === bundle.requestId)?.ask : null;
    return { id: bundle.id, version: bundle.version, requestId: bundle.requestId, tabId: bundle.tabId, host: bundle.host,
      expiresAt: bundleExpiry(bundle), shown: Number.isInteger(bundle.windowId),
      ask: ask?.id === bundle.askId ? askView(ask) : null,
      entries: bundle.entryIds.map(id => approvals.get(id)).filter(Boolean).map(approvalView) };
  });
}

function publishBundles() {
  storeSession({ requests: requestsView(), bundles: bundleViews() });
  updateBadge();
}

// Rebuilds the bundles from the pending approvals and the live ask: an item joins or leaves (a new version, and the
// daemon hears it once the window has opened), a bundle past its time expires, and the bundle on screen gets its window.
function syncBundles() {
  const now = Date.now();
  const members = new Map();
  const member = (leaseId, tabId, requestId) => {
    const key = `${leaseId}|${tabId}`;
    if (!members.has(key)) members.set(key, { leaseId, tabId, requestId, entryIds: [], askId: null, host: null });
    return members.get(key);
  };
  const pending = [...approvals.values()].filter(entry => entry.status === 'pending').sort((a, b) => a.createdAt - b.createdAt);
  for (const entry of pending) {
    const found = member(entry.leaseId, entry.tabId, entry.requestId);
    found.entryIds.push(entry.id);
    found.host ??= entry.host;
  }
  const ask = liveAsk();
  if (ask) member(session.leaseId, askTabs.get(ask.id), session.requestId).askId = ask.id;
  for (const [key, bundle] of bundles) {
    if (bundle.deciding || members.has(key)) continue;
    // Every item left without an answer: the lease, the request or the site ended. No decision.
    bundles.delete(key);
    closeBundleWindow(bundle);
  }
  for (const [key, found] of members) {
    let bundle = bundles.get(key);
    if (bundle?.deciding) continue;
    if (!bundle) {
      bundle = { id: randomId(), key, leaseId: found.leaseId, tabId: found.tabId, requestId: found.requestId,
        host: found.host ?? hostOf(session?.origin ?? ''), version: 0, entryIds: [], askId: null, openedAt: now,
        newestAt: now, windowId: null, opening: false, dismissed: false, announced: false, deciding: false,
        pausedSeen: pausedCalls(found.requestId) };
      bundles.set(key, bundle);
    }
    const joined = found.entryIds.some(id => !bundle.entryIds.includes(id)) || (found.askId !== null && found.askId !== bundle.askId);
    const left = bundle.entryIds.some(id => !found.entryIds.includes(id)) || (bundle.askId !== null && bundle.askId !== found.askId);
    if (!joined && !left) continue;
    bundle.version++;
    bundle.entryIds = found.entryIds;
    bundle.askId = found.askId;
    if (joined) {
      bundle.newestAt = now;
      bundle.dismissed = false;
    }
    if (bundle.announced) reportBridge('bundle_open', bundleWire(bundle));
  }
  for (const bundle of [...bundles.values()]) {
    if (!bundle.deciding && now > bundleExpiry(bundle)) expireBundle(bundle);
  }
  // The agent's call was paused since the last snapshot: a window the user closed comes back, once per rise (one
  // still open stays as it is; an answered or expired bundle is gone).
  for (const bundle of bundles.values()) {
    const seen = pausedCalls(bundle.requestId);
    if (seen === null || bundle.deciding) continue;
    if (bundle.pausedSeen !== null && seen > bundle.pausedSeen) bundle.dismissed = false;
    bundle.pausedSeen = seen;
  }
  // Items do not expire on their own while in a bundle: a pending answer names the bundle's time.
  for (const bundle of bundles.values()) {
    for (const id of bundle.entryIds) if (approvals.has(id)) approvals.get(id).expiresAt = bundleExpiry(bundle);
  }
  showBundle();
  clearTimeout(bundleTimer);
  bundleTimer = null;
  const next = Math.min(...[...bundles.values()].filter(bundle => !bundle.deciding).map(bundleExpiry));
  if (Number.isFinite(next)) bundleTimer = setTimeout(syncBundles, Math.max(0, next - now) + 50);
  publishBundles();
}

// Nobody answered in time: nothing is granted or run; the ask is not shown again.
function expireBundle(bundle) {
  bundles.delete(bundle.key);
  closeBundleWindow(bundle);
  for (const id of bundle.entryIds) {
    const entry = approvals.get(id);
    if (entry?.status !== 'pending') continue;
    approvals.delete(id);
    settleApproval(entry, { decision: 'pending' });
  }
  if (bundle.askId) settleAsk(bundle.askId);
  announceBundle(bundle);
  reportBridge('bundle_decision', { ...bundleWire(bundle), decision: 'expired' });
}

function settleAsk(id) {
  settledAsks.add(id);
  keepRecent(settledAsks);
}

function closeBundleWindow(bundle) {
  if (!Number.isInteger(bundle?.windowId)) return;
  const id = bundle.windowId;
  bundle.windowId = null;
  ignore(chrome.windows?.remove?.(id));
}

// One approval window per browser: the oldest bundle's. The others wait until it is answered or expires.
function showBundle() {
  const [current, ...waiting] = [...bundles.values()].sort((a, b) => a.openedAt - b.openedAt);
  for (const bundle of waiting) closeBundleWindow(bundle);
  if (!current || current.dismissed || current.opening || Number.isInteger(current.windowId)) return;
  current.opening = true;
  ignore(openBundleWindow(current).finally(() => { current.opening = false; }));
}

// The approval window always opens over the bundle's tab: inside the browser window that holds it, top right below its
// toolbar (the arm prompt's inset), not over whichever window was focused last, also when that window is focused. Never
// the toolbar popup (spec #86): the browser counts the window focused while the user is in the agent's chat or another
// app, and the transient popup then closes at the first click elsewhere, leaving nothing on screen. A minimized
// window, unknown bounds, or bounds the browser refuses (a window partly off screen) get the browser's own placement,
// as showPrompt does. The daemon hears `bundle_open` once it opened (or could not open: the badge and card remain).
async function openBundleWindow(bundle) {
  try {
    const tab = await chrome.tabs.get(bundle.tabId).catch(() => null);
    if (hostOf(tab?.url ?? '')) bundle.host = hostOf(tab.url);
    const parent = Number.isInteger(tab?.windowId) ? await chrome.windows.get(tab.windowId).catch(() => null) : null;
    const size = APPROVAL_PROMPT_SIZE;
    const placed = parent && parent.state !== 'minimized' && Number.isInteger(parent.left) && Number.isInteger(parent.top)
      && Number.isInteger(parent.width)
      ? { left: Math.max(parent.left, parent.left + parent.width - size.width - PROMPT_INSET.right), top: parent.top + PROMPT_INSET.top }
      : {};
    const options = { url: chrome.runtime.getURL(`${APPROVAL_PROMPT_PAGE}?bundle=${bundle.id}`), type: 'popup', ...size, focused: true };
    const created = await chrome.windows.create({ ...options, ...placed })
      .catch(error => (placed.left === undefined ? Promise.reject(error) : chrome.windows.create(options)));
    if (Number.isInteger(created?.id) && bundles.get(bundle.key) === bundle && !bundle.dismissed) bundle.windowId = created.id;
    else if (Number.isInteger(created?.id)) ignore(chrome.windows.remove(created.id));
  } catch {
    // No window: the badge and the popup card still show the bundle.
  }
  if (bundles.get(bundle.key) !== bundle) return;
  announceBundle(bundle);
  publishBundles();
}

// The daemon records a bundle (and what its ask asks for) only from `bundle_open`, and drops a decision on one it never
// recorded: a bundle answered or expired before its window opened (one queued behind another tab's, answered from its
// popup card) is announced first.
function announceBundle(bundle) {
  if (bundle.announced) return;
  bundle.announced = true;
  reportBridge('bundle_open', bundleWire(bundle));
}

// The window was closed without an answer: the bundle stays pending (flag #18).
chrome.windows?.onRemoved?.addListener(id => {
  ignore((async () => {
    const saved = await chrome.storage.session?.get?.(['requestWindowPresentation']) ?? {};
    const presentation = saved.requestWindowPresentation;
    if (presentation?.windowId !== id) return;
    const queued = await chrome.storage.session?.get?.(['closedCurrentTabRequests']) ?? {};
    const ids = presentation.automatic ? [] : (presentation.entries ?? []).filter(entry => entry.ineligible).map(entry => entry.requestId);
    await chrome.storage.session?.set?.({ requestWindowPresentation: null,
      closedCurrentTabRequests: [...new Set([...(queued.closedCurrentTabRequests ?? []), ...ids])] });
    await flushCurrentTabClosures();
  })());
  if (id === requestWindowId) requestWindowId = null;
  const closed = [...bundles.values()].filter(bundle => bundle.windowId === id);
  for (const bundle of closed) {
    bundle.windowId = null;
    bundle.dismissed = true;
  }
  if (closed.length) publishBundles();
});

// "Show approval window" on a popup card: the window on screen comes to the front, a closed one opens again.
function showBundleAgain(bundleId) {
  if (![...bundles.values()].some(bundle => bundle.id === bundleId)) throw new Error(BUNDLE_GONE);
  for (const bundle of bundles.values()) bundle.dismissed = false;
  const [current] = [...bundles.values()].sort((a, b) => a.openedAt - b.openedAt);
  if (Number.isInteger(current.windowId)) ignore(chrome.windows.update(current.windowId, { focused: true }));
  showBundle();
}

// The `approve` command: { target, expectedRevision, cls, note?, waitMs, kind?, handle? }. Answers { decision:
// approved (approvalId) | denied | pending (expiresAt) | off (the user's setting does not ask for this class) | refused
// (reason) }. `kind` fill_secret (target: the field) or copy_secret (no target) with `handle` asks to use a secret
// handle's value: always asked, whatever the settings, at every level from reversible.
async function approveCommand(command) {
  const { target, expectedRevision, cls, note, waitMs, kind, handle, file } = command.args ?? {};
  const secretUse = kind === 'fill_secret' || kind === 'copy_secret';
  // An upload (Act and Test site): always asked, whatever the settings; the card names the file and its size.
  const uploadUse = kind === 'upload';
  if (uploadUse && (cls !== 'submit' || !uploadFileInfo(file))) throw new ExtensionError('unsupported', 'Invalid approval request');
  // Accepting a JavaScript dialog whose text is gated (Test site): no control, the dialog's own text is what the
  // user approves.
  const dialogUse = kind === 'dialog';
  // A committing Enter (the agent sent commits: true): Enter in a filled text field, class submit, always asked,
  // whatever the settings (the agent asked to be checked). Its level was checked before the ask and is checked again
  // at dispatch: the approval never stands in for it.
  const enterUse = kind === 'enter_commit';
  if (enterUse && cls !== 'submit') throw new ExtensionError('unsupported', 'Invalid approval request');
  if ((kind !== undefined && kind !== null && !secretUse && !dialogUse && !uploadUse && !enterUse) || (secretUse && (cls !== 'secret' || typeof handle !== 'string' || !/^\d{1,4}$/.test(handle)))) {
    throw new ExtensionError('unsupported', 'Invalid approval request');
  }
  const targetless = kind === 'copy_secret' || dialogUse;
  if ((!targetless && (typeof target !== 'string' || target.length > 8)) || (targetless && target !== undefined)
    || typeof expectedRevision !== 'string' || !APPROVAL_CLASSES.includes(cls)) {
    throw new ExtensionError('unsupported', 'Invalid approval request');
  }
  const tab = await assertTab();
  const level = grantedLevel() ?? 'read-only';
  // Never at read-only; a purchase only from Full (purchases otherwise stay the user's own job outside testing).
  if (level === 'read-only') return { decision: 'refused', reason: 'read_only' };
  if (cls === 'purchase' && !['full', 'testing'].includes(level)) return { decision: 'refused', reason: 'level' };
  if (uploadUse && !['full', 'testing'].includes(level)) return { decision: 'refused', reason: 'level' };
  if (dialogUse && (grantedLevel() !== 'testing' || !DIALOG_GATED.test(session.lastDialog?.text ?? ''))) {
    return { decision: 'refused', reason: 'class_mismatch' };
  }
  if (!secretUse && !dialogUse && !uploadUse && !enterUse && !approvalSettings[approvalSetting(cls)]) return { decision: 'off' };
  const secret = secretUse ? vaultEntry(handle) : null;
  if (secretUse && !secret) return { decision: 'refused', reason: 'unknown_secret' };
  // A copy names no control: what the user approves is the handle itself.
  const info = dialogUse
    ? { revision: expectedRevision, documentId: null, label: session.lastDialog.text, labelHash: `dialog:${session.lastDialog.text}`, cls }
    : kind === 'copy_secret'
    ? { revision: expectedRevision, documentId: null, label: '', labelHash: '', cls: 'secret' }
    : globalThis.faiFrames ? await globalThis.faiFrames.approvalInfo(tab.id, target, expectedRevision, kind ?? null)
    : await callPage(tab.id, 'approvalInfo', [target, expectedRevision, kind ?? null]);
  // The page script must classify the control the same way: the daemon cannot pick the class the user sees.
  if (info?.cls !== cls || typeof info.labelHash !== 'string') return { decision: 'refused', reason: 'class_mismatch' };
  expireApprovals();
  const upload = uploadUse ? uploadFileInfo(file) : null;
  // A control in an approved cross-origin frame (frames.js): the card names the frame's own origin, "in a frame of"
  // the page's, and the approval is bound to that origin too.
  const inFrame = typeof info.frameOrigin === 'string' && globalThis.faiFrames?.frameApproved(info.frameOrigin) === true;
  const key = [tab.id, session.leaseId, info.revision, target ?? '', cls, info.labelHash, kind ?? 'click', handle ?? '',
    upload ? `${upload.name}:${upload.size}` : '', inFrame ? info.frameOrigin : ''].join('|');
  let entry = [...approvals.values()].find(item => item.key === key);
  // Every answer about an entry names it (entryId, never the approvalId's stand-in): the daemon records a pending one
  // and learns when an act picked a decided one up.
  if (entry?.status === 'approved') return { decision: 'approved', approvalId: entry.approvalId, entryId: entry.id };
  if (entry?.status === 'denied') return { decision: 'denied', entryId: entry.id };
  if (!entry) {
    if (approvals.size >= MAX_APPROVALS) return { decision: 'refused', reason: 'too_many' };
    const now = Date.now();
    entry = {
      id: randomId(), key, tabId: tab.id, leaseId: session.leaseId, requestId: session.requestId ?? null,
      origin: inFrame ? info.frameOrigin : session.origin, ...(inFrame ? { frameOf: session.origin } : {}),
      title: reportedText(String(tab.title ?? '')).slice(0, 120), host: hostOf(tab.url) || hostOf(session.origin),
      pageChanged: false, revision: info.revision,
      documentId: info.documentId, target, cls, label: String(info.label ?? '').slice(0, 200), labelHash: info.labelHash,
      total: typeof info.total === 'string' ? info.total.slice(0, 120) : null,
      note: typeof note === 'string' && note.trim() ? reportedText(note.replace(/\s+/g, ' ').trim()).slice(0, 200) : null,
      level, createdAt: now, expiresAt: now + APPROVAL_PENDING_MS, status: 'pending', approvalId: null, useBy: 0,
      waiters: new Set(),
      // A secret use: the handle, and what the card shows of it (its placeholder and the origin it came from).
      kind: secretUse || dialogUse || uploadUse || enterUse ? kind : null, handle: secretUse ? handle : null,
      // An upload: the file's name and size the user approves (the bytes are checked against them at execute).
      file: upload,
      secret: secretUse ? { label: secretPlaceholder(handle, secret.kind, secret.value, secret.pre), kind: secret.kind, from: secret.origin } : null,
    };
    approvals.set(entry.id, entry);
  } else {
    // The agent repeats an item whose window the user closed: the window comes back.
    const bundle = [...bundles.values()].find(item => item.entryIds.includes(entry.id));
    if (bundle) bundle.dismissed = false;
  }
  publishApprovals();
  const room = Math.min(APPROVAL_MAX_WAIT_MS, Number.isFinite(waitMs) ? Math.max(0, waitMs) : 0,
    Math.max(0, command.deadline - Date.now() - 1_000));
  return new Promise(resolve => {
    const done = answer => {
      clearTimeout(timer);
      entry.waiters.delete(done);
      resolve(answer);
    };
    const timer = setTimeout(() => done({ decision: 'pending', expiresAt: entry.expiresAt, entryId: entry.id }), room);
    entry.waiters.add(done);
  });
}

// One item of an answered bundle. An act waiting for it gets the answer (no wake; the approval is usable for 60 s).
// Otherwise the approval stays usable for 5 min, and in a bundle of one the daemon is told (action_decision), to wake
// the agent; a larger bundle's one wake comes from its bundle_decision.
function settleEntry(entry, decision, report) {
  const waited = entry.waiters.size > 0;
  if (decision === 'approve') {
    entry.status = 'approved';
    entry.approvalId = randomId();
    entry.useBy = Date.now() + (waited ? APPROVAL_USE_MS : APPROVAL_WAKE_USE_MS);
    settleApproval(entry, { decision: 'approved', approvalId: entry.approvalId, entryId: entry.id });
  } else {
    entry.status = 'denied';
    settleApproval(entry, { decision: 'denied', entryId: entry.id });
  }
  if (!waited && report) reportDecision(entry.id, entry.status);
}

// The ask inside a bundle, answered the way its card answered it: Approve applies exactly the shown ask on the same
// request and tab (lease with ask and askId; the site access was asked in the click), Deny declines it. In a bundle of
// more than one item it says `bundled`: the daemon sends no wake of its own for it.
async function answerAsk(bundle, decision, single) {
  const request = requests.find(item => item.requestId === bundle.requestId);
  if (request?.ask?.id !== bundle.askId) throw new ExtensionError('bundle_changed', BUNDLE_CHANGED);
  const bundled = single ? {} : { bundled: true };
  if (decision !== 'approve') {
    reportApproval({ requestId: request.requestId, surface: 'window', step: 'denied', reason: 'ask_declined' });
    await send('deny', { requestId: request.requestId, ask: true, ...bundled });
    return;
  }
  if (session?.requestId !== request.requestId) throw new Error(BUNDLE_GONE);
  const { apply } = askView(request.ask);
  await approveOnSessionTab({ type: 'start', requestId: request.requestId, level: apply.level, ask: true,
    askId: request.ask.id, tabMode: approvalTabMode(apply.level), onSessionTab: true,
    ...(apply.scope ? { scope: 'domain' } : {}),
    ...(session.automaticPopups === AUTOMATIC_POPUPS_POLICY ? { automaticPopups: AUTOMATIC_POPUPS_POLICY } : {}), ...bundled });
  reportApproval({ requestId: request.requestId, surface: 'window', step: 'approved', origin: session?.origin ?? null });
}

// Approve or Deny on a bundle, from its window or its popup card: every item shown, once each, or none. `version` is
// the bundle the user saw: a bundle that changed since refuses the click. If the ask cannot be applied (the browser's
// site access was refused, the daemon refused the lease), nothing in the bundle is approved.
async function decideBundle(bundleId, version, decision) {
  const bundle = [...bundles.values()].find(item => item.id === bundleId);
  if (!bundle || bundle.deciding || Date.now() > bundleExpiry(bundle)) throw new Error(BUNDLE_GONE);
  if (version !== bundle.version) throw new ExtensionError('bundle_changed', BUNDLE_CHANGED);
  const single = bundle.entryIds.length + (bundle.askId ? 1 : 0) === 1;
  // Before the ask is answered: the daemon takes the ask's level and sites from the open ask when the bundle opens.
  announceBundle(bundle);
  bundle.deciding = true;
  try {
    if (bundle.askId) await answerAsk(bundle, decision, single);
  } catch (error) {
    bundle.deciding = false;
    syncBundles();
    throw error;
  }
  for (const id of bundle.entryIds) {
    const entry = approvals.get(id);
    if (entry?.status === 'pending') settleEntry(entry, decision, single);
  }
  if (bundle.askId) settleAsk(bundle.askId);
  bundles.delete(bundle.key);
  closeBundleWindow(bundle);
  reportBridge('bundle_decision', { ...bundleWire(bundle), decision: decision === 'approve' ? 'approved' : 'denied' });
  publishApprovals();
}

// The approval an execute carries, checked against what the user approved: minted here, approved, unused, within its
// use window (60 s, or 5 min), for this tab, lease, revision and target. Spent before the dispatch. Returns what
// page.js rechecks.
function takeApproval(action, expectedRevision, tab) {
  const entry = [...approvals.values()].find(item => item.approvalId !== null && item.approvalId === action.approvalId);
  if (!entry || entry.status !== 'approved') throw new ExtensionError('blocked_risky', 'This action has no approval from the user');
  approvals.delete(entry.id);
  publishApprovals();
  if (Date.now() > entry.useBy) throw new ExtensionError('blocked_risky', 'The approval expired');
  // The approval names the action kind (a click, a secret fill or copy, a committing Enter) and, for a secret use, the
  // handle.
  const kind = action.type === 'click' ? null : action.type === 'submit_field' ? 'enter_commit' : action.type;
  if (entry.tabId !== tab.id || entry.leaseId !== session.leaseId || (entry.target ?? undefined) !== action.target
    || (entry.kind ?? null) !== kind || (entry.handle ?? undefined) !== action.handle) {
    throw new ExtensionError('blocked_risky', 'The approval was for another action');
  }
  if (entry.revision !== expectedRevision) throw new ExtensionError('stale', 'The page changed since the user approved this action');
  // An upload runs only the file the user approved: its name, and bytes of the size the card showed.
  if (kind === 'upload') {
    const given = uploadFileInfo(action.file);
    const bytes = typeof action.file?.data === 'string' ? Math.floor(action.file.data.replace(/=+$/, '').length * 3 / 4) : -1;
    if (!given || !entry.file || given.name !== entry.file.name || given.size !== entry.file.size || bytes !== entry.file.size) {
      throw new ExtensionError('blocked_risky', 'The approval was for another file');
    }
  }
  return { target: entry.target, cls: entry.cls, labelHash: entry.labelHash, ...(kind ? { kind } : {}) };
}

// The clipboard, written from an extension context only: the offscreen document on Chromium (reason CLIPBOARD), the
// background page itself where there are no offscreen documents (Firefox). Never from the page.
async function writeClipboard(text) {
  // A real offscreen document (Chromium). Firefox's background is a page: its own navigator.clipboard (with
  // clipboardWrite) first, compat.js's offscreen frame stand-in (`polyfill`) only when that is missing.
  const realOffscreen = chrome.offscreen?.createDocument && chrome.offscreen.polyfill !== true;
  if (!realOffscreen && typeof globalThis.navigator?.clipboard?.writeText === 'function' && typeof globalThis.document !== 'undefined') {
    await globalThis.navigator.clipboard.writeText(text);
    return;
  }
  if (chrome.offscreen?.createDocument) {
    await ensureOffscreen();
    const reply = await chrome.runtime.sendMessage({ type: 'clipboard_write', text });
    if (reply?.ok !== true) throw new ExtensionError('failed', 'Could not write to the clipboard');
    return;
  }
  if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
    await globalThis.navigator.clipboard.writeText(text);
    return;
  }
  throw new ExtensionError('unsupported', 'This browser gives the extension no clipboard access');
}

// The native picker owns the destination. Keep one picker open per browser and remember completion even when the
// agent's act budget expires first, so a later observe can report it without opening a second picker.
// Prefer Firefox's browser namespace; a source-loaded development build may expose only chrome.
function pdfSaveAPI() { return globalThis.browser?.tabs?.saveAsPDF ?? chrome.tabs.saveAsPDF; }

let pdfPicker = null;
let pdfSaveReserved = false;
let saveSequence = 0;
let userSaves=[];
let pagePrintNotice=false;
let silentProfile=false;
const taskSaves = new Map();
function mergeTaskSaves(requestId, saves) {
  const merged=[...new Map([...(taskSaves.get(requestId) ?? []),...saves].map(item=>[item.id,item])).values()]
    .sort((a,b)=>b.at.localeCompare(a.at)).slice(0,20);
  taskSaves.set(requestId,merged);
  ignore(chrome.storage.session.set({savedFiles:merged}));
  while(taskSaves.size>50)taskSaves.delete(taskSaves.keys().next().value);
  return merged;
}
const DIALOG_PDF_NAME = 'PDF (user-chosen name)';

async function rememberPDFSave(requestId) {
  const record = { id: `s-${Date.now().toString(36)}-${++saveSequence}`, kind: 'pdf', name: DIALOG_PDF_NAME,
    bytes: null, mime: 'application/pdf', at: new Date().toISOString() };
  const saves = [record, ...(taskSaves.get(requestId) ?? [])].slice(0, 20);
  taskSaves.delete(requestId);
  taskSaves.set(requestId, saves);
  while (taskSaves.size > 50) taskSaves.delete(taskSaves.keys().next().value);
  // The popup reads the current session on this change. Only the six metadata fields above enter shared state.
  await chrome.storage.session.set({ savedFiles: saves }).catch(() => {});
}

async function savePagePDF(command, tab, options) {
  const effective = minLevel(cleanLevel(command.args?.level) ?? 'read-only', grantedLevel());
  if (!['full', 'testing'].includes(effective)) throw new ExtensionError('save_requires_act', 'Ask the user for Act to save a file');
  if (typeof pdfSaveAPI() !== 'function') throw new ExtensionError('unsupported', 'This browser has no Save as PDF API');
  if (pdfPicker || pdfSaveReserved) throw new ExtensionError('save_pending', 'A PDF save dialog is already open; finish it before saving again');
  pdfSaveReserved = true;
  try {
    const current = session;
    const observation = checkedObservation(await observePage(tab.id, 'observe', [options]), tab.id);
    if (observation.revision !== command.args.expectedRevision) throw new ExtensionError('stale', 'Stale observation');
    // Firefox prints the active tab of the top window. Recheck after focusing; never switch away from a tab the user
    // selected meanwhile, and never invoke the browser API for a different lease or an expired command.
    await chrome.windows.update(tab.windowId, { focused: true });
    const active = await assertTab();
    const focused = await chrome.windows.get(tab.windowId);
    checkCommand(command);
    if (focused.focused !== true) throw new ExtensionError('target_unavailable', 'Keep the task window focused to save its PDF');
    if (!['full', 'testing'].includes(minLevel(cleanLevel(command.args?.level) ?? 'read-only', grantedLevel()))) {
      throw new ExtensionError('save_requires_act', 'Ask the user for Act to save a file');
    }
    if (session !== current || active.id !== tab.id || active.url !== tab.url || cancelled.has(command.id)) {
      throw new ExtensionError('timeout', 'Command cancelled or expired');
    }
    const job = { requestId: current.requestId, tabId: tab.id, observation, state: 'pending', finished: null };
    pdfPicker = job;
    job.finished = Promise.resolve().then(() => pdfSaveAPI()({ toFileName: 'FAI page.pdf',
      headerLeft: '', headerCenter: '', headerRight: '', footerLeft: '', footerCenter: '', footerRight: '' }))
      .then(async status => {
        job.state = ['saved', 'replaced'].includes(status) ? 'saved' : status === 'canceled' ? 'cancelled' : 'failed';
        if (job.state === 'saved') await rememberPDFSave(job.requestId);
      }, () => { job.state = 'failed'; })
      .finally(() => { if (pdfPicker === job) pdfPicker = null; });
    // Leave time for the worker and bridge to deliver the pending result before the act's deadline.
    await resolvesWithin(job.finished, Math.max(0, command.deadline - Date.now() - 500));
    const saved = job.state === 'saved' ? [{ kind: 'pdf', name: DIALOG_PDF_NAME,
      bytes: null, mime: 'application/pdf', userChosen: true }] : null;
    return { observation: checkedObservation(observation, tab.id), settle: { reason: 'none', ms: 0 },
      save: { kind: 'pdf', state: job.state }, ...(saved ? { saved } : {}) };
  } finally {
    pdfSaveReserved = false;
  }
}

async function executeCommand(command) {
  if(command.args?.action?.type === 'save_page_pdf' && !['full','testing'].includes(minLevel(cleanLevel(command.args?.level) ?? 'read-only',grantedLevel())))throw new ExtensionError('save_requires_act','Ask the user for Act to save a file');
  if(silentJob){
    if(command.args?.action?.type==='save_page_pdf')throw new ExtensionError('print_pending','Another PDF save is active');
    return executeCommandOnce(command);
  }
  const full = ['full','testing'].includes(minLevel(cleanLevel(command.args?.level) ?? 'read-only', grantedLevel()));
  const tab = await assertTab();
  const info = full ? await send('file_print', {op:'begin',leaseId:session.leaseId,tab:tab.id}).catch(()=>({})) : {};
  if (info.silent && !info.token && command.args?.action?.type === 'save_page_pdf') throw new ExtensionError('print_pending','Another PDF save is pending');
  if (info.token) silentJob = {token:info.token,tab:tab.id,printed:false};
  try {
    const run = () => executeCommandOnce(command);
    const result = await (globalThis.faiDownloads ? faiDownloads.run(command,run) : run());
    if(silentJob && !silentJob.printed && command.args?.action?.type==='click' && /print/i.test(result.observation?.controls?.find(c=>c.id===command.args.action.target)?.label ?? '')) {
      const until=Math.min(Date.now()+1500,command.deadline-700);
      while(!silentJob.printed && Date.now()<until)await delay(50);
    }
    if (silentJob?.printed) {
      await send('file_print',{op:'mark',token:info.token,leaseId:session.leaseId,tab:tab.id});
      let receipt;
      do {
        receipt = await send('file_print',{op:'poll',token:info.token,leaseId:session.leaseId,tab:tab.id});
        if (receipt.saved || Date.now() >= command.deadline-700) break;
        await delay(100);
      } while (true);
      if (receipt.saved) result.saved=[...(result.saved ?? []),receipt.saved];
      else {result.save={kind:'pdf',state:'pending',silent:true};pendingPrints.set(session.requestId,info.token);}
      if (receipt.saves) mergeTaskSaves(session.requestId,receipt.saves);
    }
    return result;
  } catch(error) {
    if(info.token) await send('file_print',{op:'cancel',token:info.token,leaseId:session?.leaseId}).catch(()=>{});
    throw error;
  } finally {
    silentJob=null;
    if(info.token) await send('file_print',{op:'close',token:info.token,leaseId:session?.leaseId,tab:tab.id}).catch(()=>{});
  }
}

async function executeCommandOnce(command) {
  const { action, expectedRevision, capture } = command.args ?? {};
  validateAction(action);
  if (['open_tab', 'switch_tab'].includes(action.type) && (command.lease?.tabMode !== 'multiple'
    || session?.tabMode !== 'multiple')) {
    throw new ExtensionError('blocked_risky', 'This request allows one task tab');
  }
  if (typeof expectedRevision !== 'string') throw new ExtensionError('unsupported', 'expectedRevision is required');
  if (cancelled.has(command.id)) throw new ExtensionError('timeout', 'Command cancelled');
  const { valid } = await send('validate', { id: command.id, leaseId: session.leaseId });
  if (!valid || cancelled.has(command.id)) throw new ExtensionError('timeout', 'Command cancelled or expired');
  await captureGate;
  const tab = await assertTab();
  // Validation can become obsolete while capture or the tab API is pending.
  checkCommand(command);
  if (cancelled.has(command.id)) throw new ExtensionError('timeout', 'Command cancelled');
  // The terms the decision's observation was ordered with, so control ids resolve the same way.
  const terms = cleanTerms(command.args?.terms) ?? session.terms ?? [];
  // The run's guardrail additions, so the page script refuses those controls at dispatch and on the next page.
  const forbid = cleanForbid(command.args?.forbid) ?? session.forbid ?? [];
  // What page.js may dispatch: the command's level clamped to the user's grant.
  const allow = commandCapabilities(command);
  // The approved domain roots: page.js follows a link to another https subdomain only within one of them.
  const sites = sessionSites();
  // The run's expectation texts, from its last observe.
  const expectText = session.expectText ?? [];
  // The Approve gate: an approval this worker minted for exactly this click, spent now (takeApproval).
  const approval = action.approvalId !== undefined ? takeApproval(action, expectedRevision, tab) : null;
  const { approvalId: _approvalId, handle: _handle, ...pageAction } = action;
  // A secret use: the handle's value from the vault, into the one approved field (page.js) or onto the clipboard.
  const secret = action.type === 'fill_secret' || action.type === 'copy_secret' ? vaultEntry(action.handle) : null;
  if ((action.type === 'fill_secret' || action.type === 'copy_secret') && !secret) {
    throw new ExtensionError('blocked_risky', 'That secret handle is no longer available');
  }
  if (action.type === 'fill_secret') pageAction.text = secret.value;
  if (action.type === 'save_page_pdf' && silentJob) {
    const observation=checkedObservation(await observePage(tab.id,'observe',[{terms,forbid,allow,sites,expectText}]),tab.id);
    if(observation.revision !== expectedRevision) throw new ExtensionError('stale','Stale observation');
    checkCommand(command);
    await assertTab();
    checkCommand(command);
    if(cancelled.has(command.id))throw new ExtensionError('timeout','Command cancelled');
    await chrome.scripting.executeScript({target: {tabId: tab.id}, func: () => window.print()});
    silentJob.printed=true;
    await send('file_print',{op:'mark',token:silentJob.token,leaseId:session.leaseId,tab:tab.id});
    return {observation,settle:{reason:'none',ms:0}};
  }
  if (action.type === 'save_page_pdf') return savePagePDF(command, tab, { terms, forbid, allow, sites, expectText });
  const navigation = watchNavigation(tab);
  const dispatchedAt = Date.now();
  try {
    let outcome;
    let navigated = false;
    if (action.type === 'copy_secret') {
      await writeClipboard(secret.value);
      const observation = await observePage(tab.id, 'observe', [{ terms, forbid, allow, sites, expectText }]);
      outcome = { observation, settle: { reason: 'none' }, fromUrl: reportedUrl(tab.url), target: null };
    } else if (action.type === 'wait') {
      await delay(WAIT_ACTION_MS);
      const observation = await observePage(tab.id, 'observe', [{ terms, forbid, allow, sites, expectText }]);
      outcome = { observation, settle: { reason: 'none' }, fromUrl: reportedUrl(tab.url), target: null };
    } else if (action.type === 'history') {
      // Navigation (read-only and up), outside the page: the tab's own history.
      if (!allow.includes('navigate')) throw new ExtensionError('blocked_risky', 'Navigation is not allowed at this level');
      await historyMove(tab.id, action.move);
      const start = await navigation.waitStart(dispatchedAt);
      const loaded = start === 'load' ? await navigation.waitLoad(dispatchedAt) : 'none';
      const after = await observeAfterNavigation(tab.id, terms, forbid, allow, sites, expectText);
      navigated = start !== 'none';
      outcome = { observation: after.observation, settle: { reason: loaded === 'complete' ? 'load_complete' : after.settle.reason },
        fromUrl: reportedUrl(tab.url), target: null };
    } else if (action.type === 'dialog') {
      // Arms the answer for the page's next confirm or prompt (the hook answers it at once when it opens).
      await armDialog(tab.id, action.answer, action.text, approval);
      const observation = await observePage(tab.id, 'observe', [{ terms, forbid, allow, sites, expectText }]);
      outcome = { observation, settle: { reason: 'none' }, fromUrl: reportedUrl(tab.url), target: null };
    } else if (action.type === 'switch_tab' || action.type === 'open_tab') {
      if (!allow.includes('navigate')) throw new ExtensionError('blocked_risky', 'Navigation is not allowed at this level');
      const next = action.type === 'open_tab' ? await openLeaseTab(action.url) : await switchLeaseTab(action.tab);
      const observation = await observePage(next.id, 'observe', [{ terms, forbid, allow, sites, expectText }]);
      outcome = { observation, settle: { reason: 'none' }, fromUrl: reportedUrl(tab.url), target: null };
      navigated = true;
    } else {
      try {
        // Validate, dispatch, settle in place and observe in a single round trip.
        // A control of an approved cross-origin frame runs in that frame (frames.js).
        const rest = [SETTLE_IN_PLACE, terms, forbid, allow, sites, expectText, approval];
        outcome = globalThis.faiFrames ? await globalThis.faiFrames.execute(tab, pageAction, expectedRevision, rest, navigation)
          : await callPage(tab.id, 'execute', [pageAction, expectedRevision, ...rest]);
      } catch (error) {
        if (error?.browserErrorPage && action.type === 'navigate_allowed_url') {
          // From the browser's own error page an approved URL (validateAction checked it) opens through the tab API,
          // as a history move does: page.js cannot run there. Any other page action fails this command only.
          if (!allow.includes('navigate')) throw new ExtensionError('blocked_risky', 'Navigation is not allowed at this level');
          // The action must come from an observation of this error page (its revision), as page.js would check.
          if (expectedRevision !== browserErrorRevision(tab.url)) throw new ExtensionError('stale', 'Stale observation');
          await chrome.tabs.update(tab.id, { url: new URL(action.url).href });
        } else {
          // A click that navigates tears the document down under the call ("Page returned no result", "message
          // port closed", ...). That is success if a navigation shows up within the start window.
          if (!isTeardown(error)) throw error;
          if (!navigation.started && !navigation.urlChanged && (await navigation.waitStart(dispatchedAt)) === 'none') {
            throw error;
          }
        }
        outcome = { expectNavigation: true, fromUrl: reportedUrl(tab.url), target: null };
      }
      if (outcome.expectNavigation || navigation.started) {
        const start = navigation.started ? 'load' : await navigation.waitStart(dispatchedAt);
        const loaded = start === 'load' ? await navigation.waitLoad(dispatchedAt) : 'none';
        const after = await observeAfterNavigation(tab.id, terms, forbid, allow, sites, expectText);
        const reason = loaded === 'complete' ? 'load_complete' : loaded === 'cap' ? 'cap' : after.settle.reason;
        navigated = start !== 'none' || navigation.started || navigation.urlChanged;
        outcome = { ...outcome, observation: after.observation, settle: { reason } };
      }
    }
    // The action opened a tab the lease followed (a link to a new tab or a popup on the approved origins): its page is
    // the outcome. A child the extension cannot read (no host access to it) pauses the lease for the user, as before.
    if (session?.childFollow) await resolvesWithin(session.childFollow, CHILD_URL_WAIT_MS);
    if (session?.status === 'active' && session.tabId !== tab.id && leaseTab(session.tabId)) {
      const childId = session.tabId;
      await waitTabComplete(childId, NAV_START_WINDOW_MS * 4);
      let after;
      try {
        after = await observeAfterNavigation(childId, terms, forbid, allow, sites, expectText);
      } catch (error) {
        await endSession('paused', 'child_tab');
        throw new ExtensionError('child_tab', `The new tab cannot be read: ${String(error?.message ?? error).slice(0, 120)}`);
      }
      outcome = { ...outcome, observation: after.observation, settle: { reason: 'child_tab' } };
      navigated = true;
    }
    if (action.type === 'fill_supplied_text' && (action.sensitive === true || outcome.target?.type === 'password')) {
      rememberSensitive(action.text);
    }
    // A secret's value is never drawn on a screenshot annotation either.
    if (secret) rememberSensitive(secret.value);
    // Test site: a JavaScript dialog the action made the page open (answered by the hook at once).
    const dev = action.type === 'dialog' ? null : await devRead(session?.tabId ?? tab.id, false);
    const finalTabId = session?.tabId ?? tab.id;
    const finalTab = finalTabId === tab.id ? tab : await chrome.tabs.get(finalTabId);
    const prepared = await automaticPopupStage(finalTab, outcome.observation, { terms, forbid, allow, sites, expectText }, command.id);
    const observation = checkedObservation(dev?.dialog ? { ...prepared, dialog: dev.dialog } : prepared, finalTabId);
    navigated ||= Boolean(outcome.fromUrl) && observation.url !== outcome.fromUrl;
    const settle = { reason: outcome.settle.reason, ms: Date.now() - dispatchedAt };
    if (navigated) Object.assign(settle, { navigated: true, url: observation.url });
    const shown = action.type === 'upload' ? { ...action, file: uploadFileInfo(action.file) } : action;
    const captureDetails = capture ? { action: shown, target: outcome.target, fromUrl: outcome.fromUrl } : null;
    // A fill's read-back (booleans only); a secret fill names what the field holds by its handle, never its value.
    const kept = outcome.fill && typeof outcome.fill.kept === 'boolean' ? { kept: outcome.fill.kept, empty: outcome.fill.empty === true,
      ...(typeof outcome.fill.corrected === 'boolean' ? { corrected: outcome.fill.corrected } : {}) } : null;
    const fill = kept && action.type === 'fill_secret' ? { ...kept, holds: `[secret:${action.handle}]` } : kept;
    const reveal = action.type === 'reveal' && typeof outcome.reveal?.revealed === 'boolean'
      ? { revealed: outcome.reveal.revealed,
        ...(typeof outcome.reveal.reason === 'string' && /^[a-z_]{1,40}$/.test(outcome.reveal.reason)
          ? { reason: outcome.reveal.reason } : {}) } : null;
    return { observation, settle, navigated, captureDetails, ...(fill ? { fill } : {}), ...(reveal ? { reveal } : {}),
      ...(observation.automatic ? { automatic: observation.automatic } : {}),
      ...(observation.nuisancePending ? { nuisancePending: observation.nuisancePending } : {}) };
  } finally {
    navigation.dispose();
  }
}

function rememberSensitive(text) {
  if (typeof text !== 'string' || text.length < SENSITIVE_MIN_LENGTH) return;
  sensitiveTexts.delete(text);
  sensitiveTexts.add(text);
  while (sensitiveTexts.size > SENSITIVE_MAX) sensitiveTexts.delete(sensitiveTexts.values().next().value);
}

// A copy of an annotation payload part with every remembered secret replaced in its strings, and without the text
// of a fill (the caption never draws it). Data URLs are left alone.
function scrubAnnotation(value) {
  if (typeof value === 'string') {
    if (value.startsWith('data:')) return value;
    let out = value;
    for (const secret of sensitiveTexts) if (out.includes(secret)) out = out.split(secret).join('[redacted]');
    return out;
  }
  if (Array.isArray(value)) return value.map(scrubAnnotation);
  if (!value || typeof value !== 'object') return value;
  const copy = {};
  for (const [key, item] of Object.entries(value)) copy[key] = scrubAnnotation(item);
  return copy;
}

function annotationAction(action) {
  if (!action || typeof action !== 'object') return action ?? null;
  const { text, ...rest } = action;
  return scrubAnnotation(rest);
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  creatingOffscreen ??= chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['BLOBS', 'CLIPBOARD'],
    justification: 'Annotate captured browser evidence; copy a secret the user approved to the clipboard',
  }).finally(() => {
    creatingOffscreen = null;
  });
  await creatingOffscreen;
}

// --- screenshot redaction (docs/REFERENCE.md "Screenshot redaction") ------------------------------------------
// The secret boxes are asked of page.js right before and right after captureVisibleTab, with its dirty watch armed in
// between; the image gets the union of both sets. A frame that changed meanwhile (dirty, or boxes that moved) is taken
// again once; still unstable, or a scan that could not look at everything, and the whole frame is filled solid black
// (`withheld`). A query that fails or does not answer in time means no image at all (fail closed).
const REDACT_QUERY_MS = 2_000;
const REDACT_TOLERANCE_PX = 2;

function redactionQuery(tabId, arm) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ExtensionError('capture_failed', 'Secret boxes did not arrive in time')), REDACT_QUERY_MS);
    callPage(tabId, 'redactionRects', [{ arm }]).then(value => {
      clearTimeout(timer);
      if (!value || !Array.isArray(value.rects) || !value.viewport) {
        reject(new ExtensionError('capture_failed', 'Malformed secret boxes'));
        return;
      }
      resolve(value);
    }, error => {
      clearTimeout(timer);
      reject(new ExtensionError('capture_failed', `Secret boxes unavailable: ${String(error?.message || error).slice(0, 200)}`));
    });
  });
}

function cleanRect(rect) {
  const numbers = ['x', 'y', 'width', 'height'].map(key => Number(rect?.[key]));
  if (!numbers.every(Number.isFinite)) return null;
  const [x, y, width, height] = numbers;
  const out = { x, y, width, height };
  // A holder's tag, numbered like the text ("[secret:3]"); nothing else is ever drawn.
  if (typeof rect.label === 'string' && /^\[secret:\d{1,6}\]$/.test(rect.label)) out.label = rect.label;
  return out;
}

function sameRects(a, b) {
  if (a.length !== b.length) return false;
  const near = (p, q) => Math.abs(p.x - q.x) <= REDACT_TOLERANCE_PX && Math.abs(p.y - q.y) <= REDACT_TOLERANCE_PX
    && Math.abs(p.width - q.width) <= REDACT_TOLERANCE_PX && Math.abs(p.height - q.height) <= REDACT_TOLERANCE_PX;
  return a.every(rect => b.some(other => near(rect, other)));
}

// One capture of the leased tab with the boxes to fill: { raw, redaction: { rects, viewport, withheld } }.
async function captureRedacted(tab) {
  for (let attempt = 0; ; attempt++) {
    if (attempt) await delay(Math.max(0, CAPTURE_SPACING_MS - (Date.now() - lastCapture)));
    const frames = globalThis.faiFrames;
    const before = await redactionQuery(tab.id, true).then(value => frames?.redaction(tab.id, value, true) ?? value);
    const raw = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
    lastCapture = Date.now();
    const after = await redactionQuery(tab.id, false).then(value => frames?.redaction(tab.id, value, false) ?? value);
    const first = before.rects.map(cleanRect);
    const second = after.rects.map(cleanRect);
    if (first.includes(null) || second.includes(null)) throw new ExtensionError('capture_failed', 'Malformed secret boxes');
    const incomplete = before.incomplete === true || after.incomplete === true;
    const sameView = before.viewport.width === after.viewport.width && before.viewport.height === after.viewport.height
      && before.viewport.dpr === after.viewport.dpr && before.scroll?.x === after.scroll?.x && before.scroll?.y === after.scroll?.y;
    const stable = after.dirty === false && sameView && !incomplete && sameRects(first, second);
    if (stable || incomplete || attempt >= 1) {
      // The union: whatever either query boxed is filled (a duplicate costs nothing).
      const rects = [...first, ...second.filter(rect => !first.some(other => sameRects([rect], [other])))];
      return { raw, redaction: { rects, viewport: after.viewport, withheld: !stable } };
    }
  }
}

// Captures, annotates and returns one screenshot of the leased tab. Holds the capture gate until the frame is
// taken, so an execute can never change the page between the revision check and captureVisibleTab().
// `observation` is the post-action observation the image should match, or null to label the current page.
// `details.labels` (control ref -> action ids) are drawn only on the revision they were made for: that observation's,
// or `labelRevision` for a capture of the current page.
async function takeScreenshot(observation, details, labelRevision = observation?.revision ?? null) {
  let releaseGate;
  const previousGate = captureGate;
  captureGate = new Promise(resolve => { releaseGate = resolve; });
  const started = Date.now();
  try {
    await previousGate;
    await delay(Math.max(0, CAPTURE_SPACING_MS - (Date.now() - lastCapture)));
    const waited = Date.now();
    // captureVisibleTab captures whatever tab is active in the window, so the tab check is required here.
    const tab = await assertTab();
    // The single revision check, immediately before capture. If the page changed by itself, annotate what
    // is actually on screen and label it with that revision; the runtime decides whether it is acceptable.
    const fresh = checkedObservation(await (globalThis.faiFrames?.observeTab(tab.id) ?? callPage(tab.id, 'observe')).catch(error => {
      // The browser's own error page: no page script to ask for secret boxes, so no image (fail closed).
      throw error?.browserErrorPage ? new ExtensionError('capture_failed', BROWSER_ERROR_MESSAGE) : error;
    }), tab.id);
    const shown = observation && fresh.revision === observation.revision ? observation : fresh;
    const { raw, redaction } = await captureRedacted(tab);
    releaseGate();
    await ensureOffscreen();
    // Action-id tags are drawn only when the frame shows the revision they were made for: on another revision
    // the ids would name controls of a page the host has not seen.
    const labels = details.labels && (labelRevision === null || shown.revision === labelRevision) ? details.labels : undefined;
    const annotated = await chrome.runtime.sendMessage({
      type: 'annotate',
      dataUrl: raw,
      observation: sensitiveTexts.size ? scrubAnnotation(shown) : shown,
      action: annotationAction(details.action),
      target: scrubAnnotation(details.target),
      fromUrl: scrubAnnotation(reportedUrl(details.fromUrl)),
      ...(labels ? { labels } : {}),
      redact: redaction,
    });
    if (!annotated || annotated.error) throw new Error(annotated?.error || 'Annotation failed');
    // The offscreen document must confirm it drew every box (or withheld the frame): anything else is no image.
    if (annotated.redactions !== redaction.rects.length || annotated.withheld !== redaction.withheld) {
      throw new Error('Redaction was not applied');
    }
    return {
      dataUrl: annotated.dataUrl,
      revision: shown.revision,
      format: 'jpeg',
      ms: Date.now() - started,
      width: annotated.width,
      height: annotated.height,
      // How many boxes hide secrets on the image, and `withheld` when the page would not hold still long enough to
      // trust the boxes (the whole frame is filled solid black).
      redactions: redaction.rects.length,
      ...(redaction.withheld ? { redaction: 'withheld' } : {}),
      ...(Array.isArray(annotated.tags) ? { tags: annotated.tags } : {}),
      timings: {
        spacingWaitMs: waited - started,
        captureMs: lastCapture - waited,
        ...annotated.timings,
        encoder: annotated.encoder,
      },
    };
  } finally {
    releaseGate();
  }
}

// Captures after the observation has already been returned. Never throws: failures are reported as
// capture_failed in a `screenshot` message and never fail the action.
function startCapture(commandId, observation, details) {
  takeScreenshot(observation, details).then(
    screenshot => send('screenshot', { id: commandId, screenshot }),
    error => {
      const failure = { code: 'capture_failed', message: String(error?.message || error).slice(0, 500) };
      return send('screenshot', { id: commandId, error: failure });
    },
  ).catch(() => {});
}

// Action-id labels for the capture's badges: control ref -> offered action ids ("a12"), at most MAX_LABELS refs of at
// most 24 ids each. The ids are drawn as given (they match ACTION_ID, never page text). null when absent or malformed.
const MAX_LABELS = 300;
const ACTION_ID = /^a\d{1,4}$/;
function cleanLabels(labels) {
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return null;
  const out = {};
  for (const [ref, ids] of Object.entries(labels).slice(0, MAX_LABELS)) {
    if (typeof ref !== 'string' || ref.length > 8 || !Array.isArray(ids)) continue;
    const clean = ids.filter(id => typeof id === 'string' && ACTION_ID.test(id)).slice(0, 24);
    if (clean.length) out[ref] = clean;
  }
  return Object.keys(out).length ? out : null;
}

// The `capture` command (capture policy 'last', and observe evidence): screenshot the page as it is now,
// annotated with the action the runtime names, or labelled "Observation" when `action` is null. Only the closed
// action vocabulary and a ref/label pair are accepted; the label is drawn, never executed. With `labels` (control
// ref -> offered action ids) the badges read the action ids instead of the refs, and only offered controls are boxed.
// The frame is taken under `revision` when given: it must still be the page the labels were made for.
async function captureCommand(command) {
  const { action, target, fromUrl, labels, revision } = command.args ?? {};
  if (action !== null && (!action || typeof action !== 'object' || !ACTION_TYPES.has(action.type))) {
    throw new ExtensionError('unsupported', 'Unsupported action');
  }
  const cleanedLabels = cleanLabels(labels);
  const details = {
    ...(cleanedLabels ? { labels: cleanedLabels } : {}),
    action: action === null ? null : {
      type: action.type,
      ...(typeof action.target === 'string' ? { target: action.target } : {}),
      ...(typeof action.value === 'string' ? { value: action.value } : {}),
      ...(action.direction === 'up' || action.direction === 'down' ? { direction: action.direction } : {}),
    },
    target: target && typeof target === 'object'
      ? { id: String(target.id ?? ''), label: String(target.label ?? '').slice(0, 300) }
      : null,
    fromUrl: typeof fromUrl === 'string' ? fromUrl : undefined,
  };
  // The revision the labels belong to; the capture reports the revision it shows either way.
  const labelRevision = cleanedLabels && typeof revision === 'string' && revision ? revision : null;
  try {
    return { screenshot: await takeScreenshot(null, details, labelRevision) };
  } catch (error) {
    if (error instanceof ExtensionError && error.code !== 'capture_failed') throw error;
    throw new ExtensionError('capture_failed', String(error?.message || error));
  }
}

function wireError(error) {
  let code = error instanceof ExtensionError ? error.code : null;
  const message = String(error?.message || error).slice(0, 500);
  if (!code) {
    if (/No tab with id|Tabs cannot be edited/i.test(message)) code = 'tab_changed';
    // The browser's own error page on the approved URL is not an origin change (assertTab already checked the URL).
    else if (BROWSER_ERROR_PAGE.test(message)) code = 'target_unavailable';
    else if (/Cannot access|host permission|chrome:\/\//i.test(message)) code = 'origin_changed';
    else code = 'unsupported';
  }
  if (!KNOWN_CODES.has(code)) code = 'unsupported';
  return { code, message, recoverable: RECOVERABLE.has(code) };
}


function checkCommand(command) {
  if (command?.version !== PROTOCOL_VERSION) throw new ExtensionError('unsupported', 'Unsupported protocol version');
  // The lease first: a command for a lease this worker does not hold (yet) never reports the status of another
  // session (issue #31: an older, superseded session's `stopped` read as "the user stopped the tab").
  if (!session || command.lease?.tabId !== (session.homeTabId ?? session.tabId) || command.lease?.id !== session.leaseId) {
    throw new ExtensionError('session_inactive', 'This browser does not hold that tab lease');
  }
  if (session.status !== 'active') throw inactiveError();
  if (Array.isArray(command.allowedOrigins) && !originCovered(session.origin, command.allowedOrigins)) {
    throw new ExtensionError('cross_origin', 'Selected tab origin is not approved for this command');
  }
  if (!(Date.now() <= command.deadline)) throw new ExtensionError('timeout', 'Command expired');
}

async function handleCommand(command) {
  // A lease the daemon bound a moment ago: its first command can arrive while startSession is still finishing (a modal
  // approval checks the tab again after the lease reply). Wait for it, briefly, instead of failing on the old session.
  if (startingLease && command?.lease?.id !== session?.leaseId) await resolvesWithin(startingLease, START_WAIT_MS);
  const current = session;
  let reply;
  let endReason = null;
  let endExtra = {};
  try {
    checkCommand(command);
    if (command.method === 'observe') {
      reply = { id: command.id, result: await observeCommand(command) };
    } else if (command.method === 'execute') {
      const { observation, settle, navigated, captureDetails, fill, reveal, automatic, nuisancePending, saved, save, downloads } = await executeCommand(command);
      // Following a navigation can keep a command busy for seconds. One cancelled meanwhile, or whose session
      // ended or changed, reports no navigation and starts no capture.
      if (cancelled.has(command.id) || session !== current || session?.status !== 'active') {
        throw new ExtensionError(session?.status === 'paused' ? 'paused' : 'timeout', 'Command cancelled or expired', {saved,downloads});
      }
      checkCommand(command);
      // Start capture before sending the result so the next execute, which can only arrive after the result,
      // already sees the capture gate.
      if (captureDetails) startCapture(command.id, observation, captureDetails);
      // A navigation is reported at the top level and inside `settle` (the field the bridge forwards).
      reply = { id: command.id, result: { observation, settle, ...(navigated ? { navigated: true, url: observation.url } : {}),
        ...(fill ? { fill } : {}), ...(reveal ? { reveal } : {}),
        ...(saved ? { saved } : {}), ...(save ? { save } : {}), ...(downloads?.length ? { downloads } : {}),
        ...(automatic?.length ? { automatic } : {}), ...(nuisancePending?.length ? { nuisancePending } : {}) } };
    } else if (command.method === 'capture') {
      reply = { id: command.id, result: await captureCommand(command) };
    } else if (command.method === 'locate') {
      reply = { id: command.id, result: await locateCommand(command) };
    } else if (command.method === 'approve') {
      reply = { id: command.id, result: await approveCommand(command) };
    } else {
      throw new ExtensionError('unsupported', 'Unsupported command');
    }
  } catch (error) {
    const wire = wireError(error);
    reply = { id: command?.id, error: wire, ...(error.saved ? {saved:error.saved} : {}), ...(error.downloads ? {downloads:error.downloads} : {}) };
    if (SESSION_ENDING_ERRORS.has(wire.code)) {
      endReason = wire.code;
      endExtra = wire.code === 'origin_changed' && error?.left ? error.left : {};
    }
  }
  cancelled.delete(command?.id);
  await send('result', reply).catch(() => {});
  await globalThis.faiDownloads?.flush().catch(()=>{});
  if (endReason && session === current && current?.status === 'active') await endSession('paused', endReason, endExtra);
}

// Without an explicit request (the legacy "Select tab and start" button): the newest pending request that asked for
// this tab's origin; with none pending, a paused request only on its own tab. Never the oldest request, never a paused
// one on another tab, never a paused one while a request for the origin waits (issue #13: an old request must not take
// the click meant for a new one). Never an invited tab: it is bound only through its invite. Null: the user chooses on a
// request card.
function legacyCandidate(item, origin) {
  return !item.invite && here(item) && Array.isArray(item.origins) && originCovered(origin, item.origins);
}
function pickRequest(origin, tabId) {
  // Newest first; the service lists requests in creation order, so a same-millisecond tie goes to the later one.
  const matching = state => requests
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.state === state && legacyCandidate(item, origin))
    .sort((a, b) => String(b.item.createdAt ?? '').localeCompare(String(a.item.createdAt ?? '')) || b.index - a.index)
    .map(({ item }) => item);
  return matching('pending')[0]?.requestId
    ?? matching('paused').find(item => Number.isInteger(tabId) && item.lease?.tabId === tabId)?.requestId ?? null;
}

// Open a fresh task tab in the most recently focused normal, non-private window. Approval popups must never
// become task windows, and a private window must never inherit an ordinary request. Creating a tab grants no
// page access: choosing Use or Act approves it. The existing active-tab guard pauses work if the user switches tabs.
async function openTaskTab(url) {
  const suitable = win => Number.isInteger(win?.id) && win.id >= 0 && win.type === 'normal' && !win.incognito;
  let win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (!suitable(win)) {
    const candidates = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
    win = candidates.find(candidate => suitable(candidate) && candidate.focused) ?? candidates.find(suitable);
  }
  if (suitable(win)) {
    // The tab a live request works on stays in front: another request's page opens behind it (its prompt window's
    // Approve brings it forward). Opening it in front paused the working request as if the user had switched tabs.
    const working = session?.status === 'active' ? await chrome.tabs.get(session.tabId).catch(() => null) : null;
    const behind = Boolean(working?.active && working.windowId === win.id);
    // A window can close between lookup and create; only a failed create falls back to a new window.
    const tab = await chrome.tabs.create({ windowId: win.id, url, active: !behind }).catch(() => null);
    if (Number.isInteger(tab?.id)) {
      await ignore(chrome.windows.update(win.id, { focused: true }));
      return { tab, window: win };
    }
  }
  const created = await chrome.windows.create({ url, focused: true });
  const tab = created?.tabs?.[0];
  if (!tab?.id) throw new Error('Could not open the page.');
  return { tab, window: created };
}

// The exact origins of a lease other than the tab's own, in host-permission form: what an approval that added origins
// (an agent's ask) obtained in its click, held for the session (reconcileSites keeps them while it lives).
function askPatterns(message, leaseOrigins) {
  if (message?.ask !== true) return [];
  return leaseOrigins.filter(entry => typeof entry === 'string' && !entry.includes('*') && originOf(entry) === entry)
    .map(taskOriginPattern);
}

// The lease's exact origins the browser lets this extension read (host permission): a navigation to one of them keeps
// the session (sessionCovers), and page.js may follow a link there (its context `origins`). Without the permission
// the tab's address would be hidden after the hop, so such a link stays refused up front.
async function reachableOrigins(current) {
  const exact = [...new Set([current.origin, ...(current.origins ?? [])])]
    .filter(entry => typeof entry === 'string' && !entry.includes('*') && /^https?:\/\/[^/\s]+$/.test(entry));
  const held = [];
  for (const entry of exact.slice(0, 20)) {
    if (await hasSitePermission([taskOriginPattern(entry)])) held.push(entry);
  }
  return held;
}

// While an approval is binding a lease (startSession), the promise it settles when done (never rejects): a command for
// the new lease waits for it (handleCommand) rather than failing on the session it replaces.
let startingLease = null;
const START_WAIT_MS = 5_000;

// The popup click is the activeTab gesture: the active tab at this moment is bound to the chosen request. `given` is
// a tab the worker already holds activeTab on (the toolbar icon click on an armed tab, or the live session's own tab).
async function startSession(message, given = null) {
  let settle;
  const marker = new Promise(resolve => { settle = resolve; });
  startingLease = marker;
  try {
    return await bindSession(message, given);
  } finally {
    settle();
    if (startingLease === marker) startingLease = null;
  }
}

async function bindSession(message, given) {
  const next = validPairing(message.endpoint ?? pairing?.endpoint, message.secret ?? pairing?.secret);
  if (!next) {
    serviceEndpoint(message.endpoint ?? pairing?.endpoint ?? '');
    throw new Error('Enter the pairing secret once to connect.');
  }
  await chrome.storage.local.set({ endpoint: next.endpoint, secret: next.secret });
  await usePairing(next);
  if (!connected) await waitForAttempt(CONNECT_WAIT_MS);
  // `invite`: the popup's Invite click ({sessionId, text}): no request exists yet; the daemon makes one for this tab.
  const invite = message.invite && typeof message.invite === 'object' ? message.invite : null;
  let requestId = typeof message.requestId === 'string' ? message.requestId : null;
  const [tab] = given ? [given] : await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:/.test(tab.url)) throw new Error('Select an HTTP page');
  if (invite && tab.incognito) throw new Error('Invite works in a normal window, not a private one.');
  const origin = new URL(tab.url).origin;
  // The invite names the tab and origin the popup showed: a tab that changed since is never bound.
  if (invite && (invite.tabId !== tab.id || invite.origin !== origin)) {
    throw new Error('This tab changed since the popup opened. Nothing was shared: open the popup again.');
  }
  if (!requestId && !invite) {
    requestId = pickRequest(origin, tab.id);
    // Requests for this site that the rule refuses (a paused one on another tab): the user picks one on its card. With
    // none known, the service decides (the in-process companion has no requests; the daemon applies the same rule).
    const known = requests.some(item => ['pending', 'paused'].includes(item.state) && legacyCandidate(item, origin));
    if (!requestId && known) throw new Error('Choose the request in the FAI Browser popup: none waits for this tab.');
  }
  // The level the user picked on the request card. Anything unknown or missing is read-only.
  const level = approvalLevel(message.level);
  if (level === 'testing') {
    // Re-checked here, not only in the popup: testing needs a known request whose every origin, and this tab's
    // origin, is a listed testing environment, read fresh from storage.
    const listed = await loadTestingOrigins();
    const request = invite ? { origins: [origin] } : requests.find(item => item.requestId === requestId);
    const requested = message.ask === true ? request?.ask?.level ?? request?.mode ?? request?.level : request?.mode ?? request?.level;
    const requestedOrigins = [...(request?.origins ?? []), ...(message.ask === true ? request?.ask?.origins ?? [] : [])];
    if (!request || (!invite && requested !== 'testing') || !allListed(requestedOrigins, listed) || !listed.includes(origin)) {
      throw new Error('Testing mode needs every requested origin listed under Testing environments.');
    }
  }
  // Site scope for a request with domain roots: `domain` only when the user chose "All of <root>" on the card and
  // Chrome holds the host permission for every root (the popup requested it inside the Approve click); checked here,
  // never taken from the popup's word. Otherwise `origin`: the tab's exact origin stands in for the roots.
  const request = requests.find(item => item.requestId === requestId);
  const askedSites = (Array.isArray(request?.origins) ? request.origins : []).filter(entry => siteRoot(entry));
  const askedPatterns = askedSites.map(entry => sitePattern(siteRoot(entry)));
  const taskPattern = taskOriginPattern(origin);
  const approvedTabMode = approvalTabMode(level);
  if (approvedTabMode === 'multiple' && !await hasSitePermission([taskPattern])) {
    recentGrants.delete(taskPattern);
    ignore(reconcileSites());
    throw new Error('Act needs browser site access for multiple task tabs. Allow access and click Act again. Nothing was approved.');
  }
  // The same request's own session, approved again on one of its tabs (a higher level or another origin the agent
  // asked for, or a resume): the request keeps its tabs. An active lease approved again keeps its lease id and is
  // updated in place (the daemon's re-approval names the tab the lease was bound to).
  const own = session && session.requestId === requestId && ['active', 'paused'].includes(session.status)
    && session.tabs?.some(entry => entry.tabId === tab.id) ? session : null;
  const leaseTabId = own?.status === 'active' ? own.homeTabId ?? tab.id : tab.id;
  let scope = 'origin';
  let data;
  // This approval claims (or declines) what the popup obtained for it: pending until the session holds it.
  const settlePending = () => {
    pendingPatterns = [];
    for (const pattern of [...askedPatterns, taskPattern]) recentGrants.delete(pattern);
  };
  pendingPatterns = approvedTabMode === 'multiple' ? [taskPattern] : [];
  try {
    if (message.scope === 'domain' && askedPatterns.length) {
      pendingPatterns = [...pendingPatterns, ...askedPatterns];
      if (await hasSitePermission(askedPatterns)) scope = 'domain';
    }
    const asked = askedSites.length ? { scope } : {};
    if (given?.approvalGuard) await given.approvalGuard();
    const title = reportedText(String(tab.title ?? '').slice(0, 300));
    data = invite
      ? await send('invite', { tabId: tab.id, origin, title, level, tabMode: approvedTabMode,
        ...(message.automaticPopups === AUTOMATIC_POPUPS_POLICY ? { automaticPopups: AUTOMATIC_POPUPS_POLICY } : {}),
        sessionId: typeof invite.sessionId === 'string' ? invite.sessionId : null,
        text: typeof invite.text === 'string' ? invite.text.slice(0, 500) : '' })
      : await send('lease', { requestId, tabId: leaseTabId, origin, title, level, tabMode: approvedTabMode, ...asked,
        ...(message.automaticPopups === AUTOMATIC_POPUPS_POLICY ? { automaticPopups: AUTOMATIC_POPUPS_POLICY } : {}),
        // The ask the user's card showed (its id): the daemon applies exactly that one, or nothing.
        ...(message.ask === true ? { ask: true, askId: typeof message.askId === 'string' ? message.askId.slice(0, 64) : '',
          ...(message.bundled === true ? { bundled: true } : {}) } : {}) });
  } catch (error) {
    settlePending();
    // A failed start (refused lease, daemon unreachable) never leaves the permission it just obtained behind.
    ignore(reconcileSites());
    throw error;
  }
  if (approvedTabMode === 'multiple' && data.grant?.tabMode !== 'multiple') {
    settlePending();
    await send('status', { leaseId: data.leaseId ?? data.id, status: 'stopped', reason: 'not_approved' }).catch(() => {});
    ignore(reconcileSites());
    throw new Error('The FAI service could not grant multiple task tabs for Act. Update the service and approve again. Nothing was approved.');
  }
  const leaseOrigins = Array.isArray(data.origins) ? data.origins.filter(item => typeof item === 'string') : [origin];
  if (level === 'testing' && !allListed(leaseOrigins, testingOrigins)) {
    // The daemon bound the lease to an origin the user did not list: give the lease back rather than run it.
    settlePending();
    ignore(reconcileSites());
    await send('status', { leaseId: data.leaseId ?? data.id, status: 'stopped', reason: 'not_approved' }).catch(() => {});
    throw new Error('Testing mode needs every requested origin listed under Testing environments.');
  }
  // The roots the lease covers (the daemon keeps them only for a `domain` lease) whose permission Chrome holds.
  const sites = scope === 'domain' && data.grant?.scope !== 'origin' ? leaseOrigins.filter(entry => siteRoot(entry)) : [];
  const patterns = sites.map(entry => sitePattern(siteRoot(entry)));
  const leaseScope = sites.length && (await hasSitePermission(patterns)) ? 'domain' : 'origin';
  if (given?.approvalGuard) {
    try { await given.approvalGuard(data); } catch (error) {
      settlePending();
      await send('status', { leaseId: data.leaseId ?? data.id, status: 'stopped', reason: 'not_approved' }).catch(() => {});
      if (given.currentTab) await send('deny', { requestId, reason: 'tab_changed' }).catch(() => {});
      throw error;
    }
  }
  const previous = session;
  const automaticPopups = message.automaticPopups === AUTOMATIC_POPUPS_POLICY
    && data.grant?.automaticPopups === AUTOMATIC_POPUPS_POLICY ? AUTOMATIC_POPUPS_POLICY : null;
  if (own && previous === own && (data.leaseId ?? data.id) === own.leaseId) {
    // Re-approved in place: the level, origins and tab mode change; the tabs, the current tab and the page stay.
    own.level = level;
    own.automaticPopups = automaticPopups;
    own.origins = leaseOrigins;
    own.tabMode = approvedTabMode === 'multiple' && data.grant?.tabMode === 'multiple' ? 'multiple' : 'single';
    own.patterns = [...new Set([...(own.patterns ?? []), ...askPatterns(message, leaseOrigins)])];
    if (own.tabMode === 'multiple' && !own.patterns.includes(taskPattern)) own.patterns.push(taskPattern);
    if (own.tabMode !== 'multiple') own.tabs = own.tabs.filter(entry => entry.tabId === own.tabId);
    own.reachable = await reachableOrigins(own);
    if (askedSites.length && !REMEMBER_LEVELS.includes(level)) await forgetSites(askedSites.map(siteRoot));
    settlePending();
    await setStatus('active');
    if (cleanLevel(level) === 'testing' && !own.devHooks) ignore(armDevHooks(own));
    return;
  }
  // A resumed request keeps the tabs it had when it paused (with Multiple task tabs), and works on the approved tab.
  const keptTabs = own && own.tabMode === 'multiple' && approvedTabMode === 'multiple' && data.grant?.tabMode === 'multiple'
    ? own.tabs.map(entry => ({ ...entry })) : null;
  session = {
    requestId: data.requestId ?? requestId,
    leaseId: data.leaseId ?? data.id,
    tabId: tab.id,
    // The tab the daemon's lease names, and every tab the lease covers: this one, and a popup or new tab it opened on
    // the approved origins (followChild). `tabId` is the one commands act on.
    homeTabId: tab.id,
    tabMode: approvedTabMode === 'multiple' && data.grant?.tabMode === 'multiple' ? 'multiple' : 'single',
    tabs: keptTabs ?? [{ id: 't0', tabId: tab.id, url: reportedUrl(tab.url ?? ''), title: reportedText(String(tab.title ?? '')).slice(0, 120), origin }],
    origin,
    // The lease's approved origins, for following a consent wall's redirect (followConsentRedirect).
    origins: leaseOrigins,
    level,
    automaticPopups,
    status: 'active',
    scope: leaseScope,
    sites,
    patterns,
    // The invite this session came from (the popup's Invite click), until an agent joins it.
    ...((data.invite?.inviteId ?? request?.invite?.inviteId)
      ? { inviteId: data.invite?.inviteId ?? request.invite.inviteId } : {}),
  };
  if (session.scope !== 'domain') {
    session.sites = [];
    session.patterns = [];
  }
  if (given?.modalPattern && !session.patterns.includes(given.modalPattern)) session.patterns.push(given.modalPattern);
  for (const extra of given?.modalPatterns ?? []) if (!session.patterns.includes(extra)) session.patterns.push(extra);
  if (session.tabMode === 'multiple' && !session.patterns.includes(taskPattern)) session.patterns.push(taskPattern);
  for (const extra of askPatterns(message, leaseOrigins)) if (!session.patterns.includes(extra)) session.patterns.push(extra);
  // The same request resumed: the site access its earlier session held stays with it.
  if (own && previous === own) for (const kept of own.patterns ?? []) if (!session.patterns.includes(kept)) session.patterns.push(kept);
  session.reachable = await reachableOrigins(session);
  // An armed tab already in FAI's group stays in it as the session's tab (markTab retitles the group).
  if (Number.isInteger(given?.armGroupId)) session.groupId = given.armGroupId;
  else if (keptTabs && Number.isInteger(own.groupId)) session.groupId = own.groupId;
  // Other tabs armed for this request (Open clicked twice) are done: it is served now.
  for (const arm of [...armed.values()]) {
    if (arm.requestId === requestId && arm.tabId !== tab.id) ignore(disarm(arm.tabId));
  }
  settlePending();
  // A note from an unpermitted open is answered once any approval starts.
  ignore(chrome.storage.session?.set?.({ openNotice: null }));
  // The superseded session gives up its host permissions (kept when the new one uses the same roots).
  if (previous && previous !== session) {
    releaseSites(previous);
    markTab(previous);
  }
  // Remembering is per level: an approval above Reversible ends any remembered grant for its roots, so the permission
  // goes with this session. Existing native permission never substitutes for clicking Act.
  if (askedSites.length && !REMEMBER_LEVELS.includes(level)) ignore(forgetSites(askedSites.map(siteRoot)));
  // A permission granted for this approval that the session does not use (declined scope, narrowed lease) goes now.
  if (askedPatterns.length && session.scope !== 'domain') ignore(reconcileSites());
  await setStatus('active');
  // Save ordering in the worker too: the site prompt may have destroyed the inviting popup.
  if (invite?.sessionId && data.invite?.session?.sessionId === invite.sessionId) {
    const [agent] = cleanAgents({ sessions: [data.invite.session] }).sessions;
    const { sessionId, host, repo } = agent;
    ignore(chrome.storage.local.set({ lastInvitedAgent: { sessionId, host, repo } }));
  }
  // Test site: the dev-log and dialog hook for this session's origins (armDevHooks), never at another level.
  if (cleanLevel(level) === 'testing') ignore(armDevHooks(session));
  else if (previous?.devHooks) ignore(disarmDevHooks());
  // Warm the annotator so the first capture does not pay for document creation.
  ensureOffscreen().catch(() => {});
  // The service answered over HTTP but the socket is not up: receive commands over the long-poll.
  if (!socketOpen && !longPolling) {
    fallbackUntil = Date.now() + FALLBACK_WINDOW_MS;
    longPollLoop();
  }
}

// --- armed tabs: opening a page never approves it; Use and Act are explicit choices ------------------------
// Toolbar approval grants activeTab (needed by captureVisibleTab). Modal approval instead requests explicit host
// access, bound to the same armed task tab. Thus "Open <host>" opens the request's start URL in a new task tab and arms it:
// { tabId, requestId, level, scope, patterns, client, at, groupId, promptWindowId } here and in
// storage.session.armedTabs (a worker restart keeps it; `patterns`: the roots' host permissions a domain arm holds
// until it is approved or ends; `promptWindowId`: the prompt window of a page that opened by itself). An armed tab
// opens the Use/Act popup, shows a ? badge and joins its window's FAI group (titled FAI ?). Explicit approval ends the arm.
const ARM_MS = 10 * 60_000;
const POPUP_PAGE = 'popup.html';
const ARM_DECLINED = 'The request was no longer waiting or this tab left its site: nothing was approved.';
const armed = new Map();
// Arms that ended in the last ARM_MS, by tab: a modal's grant reported after its arm ended is still tracked (arm_track).
const recentArms = new Map();
let armsLoaded = null;

function loadArms() {
  armsLoaded ??= (async () => {
    const { armedTabs } = (await chrome.storage.session?.get?.(['armedTabs'])) ?? {};
    for (const arm of Array.isArray(armedTabs) ? armedTabs : []) {
      if (Number.isInteger(arm?.tabId) && !armed.has(arm.tabId)) armed.set(arm.tabId, arm);
    }
  })().catch(() => {});
  return armsLoaded;
}

function saveArms() {
  return ignore(chrome.storage.session?.set?.({ armedTabs: [...armed.values()] }));
}

// Opening any requested page approves nothing. A stale arm always defaults to read-only.
function rightAwayLevel() { return 'read-only'; }

// Opens the request's start URL in a new task tab and arms that tab. `domain` only when Chrome holds every root's
// host permission (the popup requested it in the click); else the arm's scope is origin. A small prompt window next
// to the page says to click the icon (showPrompt): the popup that said so has closed, or there was none.
async function openAndArm(requestId, level, wantDomain, approve = false, consentGuard = null) {
  await loadArms();
  const request = requests.find(item => item.requestId === requestId && ['pending', 'paused'].includes(item.state));
  if (request?.currentTab && request.state === 'pending') throw new Error('Choose Use or Act in the FAI request window.');
  const target = request ? requestTarget(request) : null;
  if (!target) throw new Error('This request has no page to open.');
  const roots = request.origins.filter(entry => siteRoot(entry)).map(entry => sitePattern(siteRoot(entry)));
  const scope = wantDomain && roots.length && await hasSitePermission(roots) ? 'domain' : 'origin';
  const { tab, window: opened } = await openTaskTab(target.url);
  // opened: FAI opened this task tab for the request (its own tab, which it may close again unapproved).
  const arm = { tabId: tab.id, requestId, opened: true, tabMode: approvalTabMode(level), level: cleanLevel(level) ?? 'read-only', scope, patterns: scope === 'domain' ? roots : [],
    client: typeof request.client === 'string' ? request.client.slice(0, 80) : '', at: Date.now(), groupId: null,
    promptWindowId: null, origin: target.origin, origins: [...request.origins] };
  armed.set(tab.id, arm);
  saveArms();
  setTimeout(() => expireArms(), ARM_MS + 1_000);
  // Show the approval choices immediately, even while the task page is loading.
  await showArm(arm);
  if (!approve) await showPrompt(arm, opened);
  // Per-tab action values are set once the page has loaded (Chrome may reset them on the first commit).
  await waitTabComplete(tab.id, OPEN_LOAD_MS).catch(() => {});
  if (approve) {
    // Reuse the modal's before/after lease guard: opening a page never skips cancellation,
    // navigation, origin or permission checks while approval is in flight.
    const message = { tabId: tab.id, requestId, at: arm.at };
    const sender = { url: chrome.runtime.getURL(`arm.html?tab=${tab.id}`) };
    const prepared = await prepareModalApproval(message, sender);
    await finishModalApproval({ ...message, ...prepared.approval, level, granted: true }, sender, consentGuard);
  } else if (armed.get(tab.id) === arm) await showArm(arm);
  return { tabId: tab.id, scope };
}

// The waiting prompt for a page that opened by itself: arm.html in a small popup window of its own, placed under the
// toolbar at the top right of the page's window (where the icon is), saying to click the FAI Browser icon there, at
// Use and Act choices, plus Deny. Nothing can be put into the page itself before the click (no host
// permission, and scripting needs one or activeTab), and the badge, icon title and tab group are easy to miss, so a
// window is the one unmissable sign that needs no further permission. It closes when the arm ends (disarm, and the
// page itself when its arm leaves storage.session.armedTabs).
const PROMPT_PAGE = 'arm.html';
const PROMPT_SIZE = { width: 440, height: 430 };
const PROMPT_INSET = { right: 24, top: 90 };
async function showPrompt(arm, win) {
  const placed = Number.isInteger(win?.left) && Number.isInteger(win?.width)
    ? { left: Math.max(0, win.left + win.width - PROMPT_SIZE.width - PROMPT_INSET.right), top: Math.max(0, (win.top ?? 0) + PROMPT_INSET.top) }
    : {};
  try {
    const options = { url: chrome.runtime.getURL(`${PROMPT_PAGE}?tab=${arm.tabId}`), type: 'popup', ...PROMPT_SIZE, focused: true };
    // A page window partly off screen puts the placement outside it too ("Bounds must be at least 50% within visible
    // screen space"): the browser's own placement then.
    const created = await chrome.windows.create({ ...options, ...placed })
      .catch(error => (placed.left === undefined ? Promise.reject(error) : chrome.windows.create(options)));
    if (Number.isInteger(created?.id) && armed.get(arm.tabId) === arm) {
      arm.promptWindowId = created.id;
      saveArms();
    } else if (Number.isInteger(created?.id)) {
      ignore(chrome.windows.remove(created.id));
    }
  } catch {
    // No prompt: the badge, title and group still show the arm.
    reportApproval({ requestId: arm.requestId, surface: 'page_modal', step: 'failed', reason: 'prompt_window_failed', origin: arm.origin });
  }
}

function closePrompt(arm) {
  if (!Number.isInteger(arm?.promptWindowId)) return;
  const id = arm.promptWindowId;
  arm.promptWindowId = null;
  ignore(chrome.windows.remove(id));
}

// The armed tab opens the Use/Act popup, with ? badge, in its window's FAI group.
async function showArm(arm) {
  // Each step only while the arm is still current: a tab update landing as the tab is approved (disarmed) must not
  // put the "?" look back on the session's tab.
  const current = () => armed.get(arm.tabId) === arm;
  try {
    if (!current()) return;
    await chrome.action.setPopup?.({ tabId: arm.tabId, popup: 'popup.html' });
    if (!current()) return;
    await chrome.action.setBadgeText({ tabId: arm.tabId, text: '?' });
    if (!current()) return;
    await chrome.action.setTitle?.({ tabId: arm.tabId,
      title: `FAI Browser: click to approve ${arm.client || 'the agent'}'s request (${LEVEL_NAMES[arm.level] ?? arm.level})` });
  } catch {
    // The tab closed meanwhile.
  }
  // It joins its window's FAI group once (titled FAI ? while it waits); a tab the user drags out stays out.
  markChain = markChain.then(async () => {
    if (!chrome.tabGroups || !chrome.tabs.group || armed.get(arm.tabId) !== arm) return;
    if (arm.groupId != null) return retitleAll();
    const groupId = await joinFaiGroup(arm.tabId);
    if (groupId === null || armed.get(arm.tabId) !== arm) return;
    arm.groupId = groupId;
    saveArms();
  }).catch(() => {});
}

// Ends an arm: the popup comes back on that tab, the per-tab title and badge go, and the tab leaves FAI's group unless
// `keepGroup` (a lease is about to take it over). `notice` is what the popup then says on that tab.
async function disarm(tabId, { notice = null, keepGroup = false } = {}) {
  const arm = armed.get(tabId);
  if (!arm) return null;
  armed.delete(tabId);
  const modal = modalIntents.get(tabId);
  if (modal && !keepGroup) {
    recentGrants.delete(modal.pattern);
    if (!modal.started) modalIntents.delete(tabId);
  }
  // A modal grant reported for this arm (arm_track) is no longer an approval in progress: the next reconcile removes it
  // unless a session uses it. The arm stays known a while, so a grant reported late is still tracked.
  for (const pattern of keepGroup ? [] : arm.grants ?? []) recentGrants.delete(pattern);
  recentArms.set(tabId, arm);
  setTimeout(() => { if (recentArms.get(tabId) === arm) recentArms.delete(tabId); }, ARM_MS);
  saveArms();
  closePrompt(arm);
  try {
    await chrome.action.setPopup?.({ tabId, popup: POPUP_PAGE });
    await chrome.action.setTitle?.({ tabId, title: 'FAI Browser' });
    if (session?.tabId !== tabId) await chrome.action.setBadgeText({ tabId, text: null });
  } catch {
    // The tab is gone.
  }
  // The FAI tab shows its own badge again; a domain arm that ends unapproved gives the roots' permission back.
  if (session?.tabId === tabId) updateBadge();
  if (!keepGroup && (arm.patterns?.length || arm.grants?.length)) ignore(reconcileSites());
  if (notice) await ignore(chrome.storage.session?.set?.({ openNotice: { tabId, requestId: arm.requestId, message: notice } }));
  // Only this tab leaves FAI's group; the group keeps FAI's other tabs and its title follows them. Queued even before
  // the arm's join finished: the chain runs it after that join.
  if (!keepGroup && chrome.tabGroups && chrome.tabs.group) {
    markChain = markChain.then(async () => {
      await leaveFaiGroup(tabId);
      await retitleAll();
    }).catch(() => {});
  }
  return arm;
}

// Ends arms older than ARM_MS and, with `byRequest` (a fresh requests snapshot from the daemon), arms whose request
// left pending/paused. A restarted worker has no requests until that snapshot, so timers never judge by them.
async function expireArms(byRequest = false) {
  await loadArms();
  const now = Date.now();
  for (const [tabId, intent] of modalIntents) {
    if (now - (intent.started || intent.arm.at) > ARM_MS && armed.get(tabId) !== intent.arm) modalIntents.delete(tabId);
  }
  for (const arm of [...armed.values()]) {
    // A request moved to another browser ("Open here" there) is no longer this tab's to approve.
    const live = requests.some(item => item.requestId === arm.requestId && ['pending', 'paused'].includes(item.state) && here(item));
    const leasing = modalIntents.get(arm.tabId)?.running && requests.some(item => item.requestId === arm.requestId && item.state === 'active');
    if ((byRequest && !live && !leasing) || now - arm.at > ARM_MS) {
      await disarm(arm.tabId);
      // Replaced by a newer request of the agent's (it asked for more while this one waited): the task tab FAI opened
      // for it closes, unapproved, so the successor's page is the only one left to approve.
      const replaced = byRequest && !live && arm.opened === true
        && requests.some(item => item.replaces === arm.requestId && item.state === 'pending' && here(item));
      if (replaced) ignore(chrome.tabs.remove(arm.tabId).catch(() => {}));
    }
  }
}

// Modal approval uses optional host access, never an activeTab grant from the extension window.
// Preparation happens before enabling Approve; permissions.request itself must run in that button's gesture.
const modalIntents = new Map();
function modalSender(message, sender) {
  const arm = armed.get(message.tabId);
  if (sender.url !== chrome.runtime.getURL(`arm.html?tab=${message.tabId}`)
    || (sender.tab && Number.isInteger(arm?.promptWindowId) && sender.tab.windowId !== arm.promptWindowId)) {
    throw new Error('Approve from this request window only.');
  }
}
function modalArmState(message, ownLease = null) {
  const arm = armed.get(message.tabId);
  const request = requests.find(item => item.requestId === message.requestId && (['pending', 'paused'].includes(item.state)
    || (item.state === 'active' && ownLease?.requestId === message.requestId && typeof ownLease.leaseId === 'string')));
  if (!arm || arm.requestId !== message.requestId || arm.at !== message.at || !request || Date.now() - arm.at > ARM_MS) {
    throw new Error(ARM_DECLINED);
  }
  return { arm, request };
}
async function modalArm(message, ownLease = null) {
  await loadArms();
  return modalArmState(message, ownLease);
}
async function prepareModalApproval(message, sender) {
  modalSender(message, sender);
  const { arm, request } = await modalArm(message);
  const existing = modalIntents.get(arm.tabId);
  if (existing?.arm === arm) return { approval: { token: existing.token, pattern: existing.pattern, patterns: [existing.pattern, ...existing.extraPatterns] } };
  const tab = await chrome.tabs.get(arm.tabId);
  // Without activeTab Chrome may omit url; with `tabs` Firefox reports about:blank (origin "null") until the page
  // commits. A freshly opened arm records its original origin; after permission is granted, approval always reads and
  // verifies the actual tab URL, including pending navigations. A page seen off the request's origins (a redirect to
  // another host) is refused as moved away, before any site-access prompt.
  const seen = tab.url && tab.url !== 'about:blank' ? originOf(tab.url) : null;
  if (seen && !originCovered(seen, request.origins) && !tab.incognito) throw new Error(MOVED_AWAY);
  const origin = seen || arm.origin || requestTarget(request)?.origin;
  if (!origin || !originCovered(origin, request.origins) || tab.incognito) throw new Error(ARM_DECLINED);
  const pattern = taskOriginPattern(origin);
  const owned = !await hasSitePermission([pattern]);
  // The request's other exact origins in the same browser prompt: an approved cross-origin frame (frames.js) or a
  // sign-in hop can only be read with host access to its origin. Only those not held yet are tracked (and removed
  // again with the session); a site the user allowed by hand is never touched.
  const extraPatterns = [];
  for (const entry of Array.isArray(request.origins) ? request.origins : []) {
    const other = typeof entry === 'string' && !entry.includes('*') ? originOf(entry) : null;
    if (!other || other !== entry || !/^https?:/.test(other)) continue;
    const extra = taskOriginPattern(other);
    if (extra !== pattern && !extraPatterns.includes(extra)) extraPatterns.push(extra);
  }
  const ownedExtra = [];
  for (const extra of extraPatterns.slice(0, 10)) if (!await hasSitePermission([extra])) ownedExtra.push(extra);
  if (armed.get(arm.tabId) !== arm) throw new Error(ARM_DECLINED);
  const intent = { arm, origin, pattern, owned, token: randomId(), running: false,
    addedPattern: !arm.patterns.includes(pattern), extraPatterns: extraPatterns.slice(0, 10) };
  modalIntents.set(arm.tabId, intent);
  if (owned) await trackSites([pattern]);
  if (ownedExtra.length) await trackSites(ownedExtra);
  if (armed.get(arm.tabId) !== arm || modalIntents.get(arm.tabId) !== intent) {
    modalIntents.delete(arm.tabId);
    recentGrants.delete(pattern);
    await reconcileSites();
    throw new Error(ARM_DECLINED);
  }
  if (!arm.patterns.includes(pattern)) arm.patterns.push(pattern);
  await saveArms();
  return { approval: { token: intent.token, pattern, patterns: [pattern, ...intent.extraPatterns] } };
}
// The modal's click can come before the opened page has committed (tab.url still empty, the page in pendingUrl) or
// while it passes through a redirect: wait for the tab to commit on the approved origin, at most COMMIT_WAIT_MS, before
// the origin check (validate), which is unchanged. A tab that is not loading is not waited for.
const COMMIT_WAIT_MS = 15_000;
// Resolves true when it stopped waiting because the tab was still loading at the deadline.
async function waitCommitted(tabId, origin, ms = COMMIT_WAIT_MS) {
  for (let waited = 0; ; waited += NAV_POLL_MS) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return false;
    const there = originOf(tab.url ?? '') === origin && (!tab.pendingUrl || originOf(tab.pendingUrl) === origin);
    if (there || tab.status !== 'loading') return false;
    if (waited >= ms) return true;
    await delay(NAV_POLL_MS);
  }
}
const ARM_STALE = 'This approval was prepared by an earlier run of the extension. Nothing was approved.';
const STILL_LOADING = 'The page is still loading. Choose Use or Act once it has loaded.';
const PAGE_NOT_LOADED = 'The task page has not loaded the site yet (it is blank, still loading or shows a browser error), '
  + 'so nothing was approved. Once it shows the site, click the FAI Browser icon on that tab again.';
const MOVED_ON_SITE = 'The page moved to another address on the site the agent asked for. Nothing was approved; click the '
  + 'FAI Browser icon on the tab to approve it there.';
const MOVED_AWAY = 'The page moved to an address this approval does not cover. Nothing was approved. If it is still the '
  + 'site the agent asked for, click the FAI Browser icon on the tab.';

// The host patterns a modal approval of this arm may ask Chrome for (prepareModalApproval's derivation): one per exact
// origin of the request, and, under a domain root the request lists, only the host of the page the arm opened.
function armPatternAllowed(arm, pattern) {
  if (typeof pattern !== 'string' || !/^https?:\/\/[^/*\s:]+\/\*$/.test(pattern)) return false;
  const origins = Array.isArray(arm.origins) ? arm.origins
    : requests.find(item => item.requestId === arm.requestId)?.origins ?? [];
  if (origins.some(entry => typeof entry === 'string' && !entry.includes('*') && originOf(entry) === entry
    && taskOriginPattern(entry) === pattern)) return true;
  return typeof arm.origin === 'string' && originCovered(arm.origin, origins) && taskOriginPattern(arm.origin) === pattern;
}

// arm_track: the modal reports the host patterns Chrome just granted in its click that were not held before it (its
// own chrome.permissions.contains snapshot). They are tracked like any pattern this extension asked for, so the
// reconcile removes them once no session or approval in progress needs them, whatever order the click, Chrome's
// prompt and arm_prepare took, and even when the approval itself failed or the arm ended meanwhile. Only patterns of
// the arm's own request are accepted.
async function trackModalGrant(message, sender) {
  modalSender(message, sender);
  await loadArms();
  const live = armed.get(message.tabId);
  const arm = [live, recentArms.get(message.tabId)]
    .find(item => item && item.requestId === message.requestId && item.at === message.at);
  if (!arm) throw new Error(ARM_DECLINED);
  const patterns = [...new Set(Array.isArray(message.patterns) ? message.patterns.slice(0, 11) : [])]
    .filter(pattern => armPatternAllowed(arm, pattern));
  if (!patterns.length) return { tracked: [] };
  await trackSites(patterns);
  if (live === arm) {
    arm.grants = [...new Set([...(arm.grants ?? []), ...patterns])];
  } else {
    for (const pattern of patterns) recentGrants.delete(pattern);
  }
  await reconcileSites();
  return { tracked: patterns };
}

async function finishModalApproval(message, sender, consentGuard = null) {
  modalSender(message, sender);
  const intent = modalIntents.get(message.tabId);
  // An unknown token (a worker restarted after arm_prepare): the modal prepares again and retries once.
  if (!intent || intent.token !== message.token) throw Object.assign(new Error(ARM_STALE), { code: 'stale_approval' });
  if (intent.running) throw new Error(ARM_DECLINED);
  intent.running = true;
  const { arm, pattern } = intent;
  let stillLoading = false;
  const validate = async (ownLease = null) => {
    consentGuard?.();
    await modalArm(message, ownLease);
    const level = cleanLevel(message.level);
    if (!await hasSitePermission([pattern])) throw new Error('Browser site access was not granted. Nothing was approved.');
    if (level === 'testing') await loadTestingOrigins();
    // Read the bound tab last, then check current in-memory consent without another asynchronous gap.
    const tab = await chrome.tabs.get(arm.tabId);
    const fresh = modalArmState(message, ownLease);
    consentGuard?.();
    const asked = cleanLevel(fresh.request.mode ?? fresh.request.level) ?? 'read-only';
    if (fresh.arm !== arm || !level || (level === 'testing' && asked !== 'testing')) throw new Error('The agent did not ask for that level.');
    if (tab.incognito) throw new Error('The page changed. Nothing was approved.');
    if (originOf(tab.url ?? '') !== intent.origin || (tab.pendingUrl && originOf(tab.pendingUrl) !== intent.origin)) {
      if (stillLoading) throw new Error(STILL_LOADING);
      // Unreadable (no `tabs` and no access to the new host) or readable off the request's origins: moved away.
      const now = tab.pendingUrl ? originOf(tab.pendingUrl) : originOf(tab.url ?? '');
      throw new Error(now && originCovered(now, fresh.request.origins) ? MOVED_ON_SITE : MOVED_AWAY);
    }
    if (level === 'testing' && (!allListed(fresh.request.origins, testingOrigins) || !testingOrigins.includes(intent.origin))) {
      throw new Error('Testing mode needs every requested origin listed under Testing environments.');
    }
    return tab;
  };
  try {
    if (message.granted !== true) throw new Error('Browser site access was not granted. You can try again or use the toolbar icon.');
    if (await hasSitePermission([pattern])) stillLoading = await waitCommitted(arm.tabId, intent.origin);
    const tab = await validate();
    // Focus the exact task tab, never the extension window's active tab.
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    await startSession({ requestId: arm.requestId, level: message.level, scope: arm.scope, tabMode: arm.tabMode,
      automaticPopups: message.automaticPopups === AUTOMATIC_POPUPS_POLICY ? AUTOMATIC_POPUPS_POLICY : null },
      { ...tab, armGroupId: arm.groupId, modalPattern: pattern, modalPatterns: intent.extraPatterns, approvalGuard: validate });
    await disarm(arm.tabId, { keepGroup: true });
    reportApproval({ requestId: arm.requestId, surface: 'page_modal', step: 'approved', origin: intent.origin });
    return popupState();
  } finally {
    modalIntents.delete(arm.tabId);
    if (intent.addedPattern) arm.patterns = arm.patterns.filter(item => item !== pattern);
    recentGrants.delete(pattern);
    for (const extra of intent.extraPatterns ?? []) recentGrants.delete(extra);
    await saveArms();
    await reconcileSites();
  }
}

// The roots' permission Chrome just granted completes a fresh "All of <root>" Open: open and arm here, so it finishes
// even when the popup closed with the prompt. `running` is set synchronously; the popup's own `open` waits for it.
function openFromIntent(added) {
  const intent = openIntent;
  if (!intent || intent.running || Date.now() - intent.at > OPEN_INTENT_MS) return;
  if (!intent.patterns.some(pattern => added.includes(pattern))) return;
  intent.running = (async () => {
    if (!await hasSitePermission(intent.patterns)) throw new Error('Browser site access was not granted. Nothing was approved.');
    if (openIntent !== intent || Date.now() - intent.at > OPEN_INTENT_MS) throw new Error('Approval expired. Choose Use or Act again.');
    const consentGuard = () => {
      if (openIntent !== intent || Date.now() - intent.at > OPEN_INTENT_MS) throw new Error('Approval expired or canceled. Nothing was approved.');
    };
    return openAndArm(intent.requestId, intent.level, intent.scope === 'domain', intent.approve, consentGuard);
  })().catch(error => error);
}

// The popup's `open`: when the intent already opened the page, that open is the answer (exactly one task tab).
async function openRequest(message) {
  const fresh = openIntent && Date.now() - openIntent.at <= OPEN_INTENT_MS;
  const intent = fresh && openIntent.requestId === message.requestId && openIntent.level === message.level ? openIntent : null;
  if (intent?.running) {
    const outcome = await intent.running;
    if (openIntent === intent) openIntent = null;
    if (outcome instanceof Error) throw outcome;
    return outcome;
  }
  if (intent) openIntent = null;
  return openAndArm(message.requestId, message.level, message.scope === 'domain', message.approve === true);
}

// "Approve on the FAI tab": a new request the live session's own tab already covers (a higher level for the tab it is
// driving) is leased on that tab directly, under the activeTab grant it still holds. When the lease is refused or the
// tab's url is no longer readable, that tab remains pending with Use and Act available.
async function approveOnSessionTab(message) {
  const tabId = session?.tabId;
  const tab = Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
  if (!tab) throw new Error('No FAI tab to approve on.');
  // The agent's ask on the task this tab serves (issue #30): approved on the same request, tab and page, or not at all.
  if (message.ask === true && session?.requestId === message.requestId) {
    await startSession({ ...message, type: 'start' }, tab);
    return null;
  }
  try {
    await startSession({ ...message, type: 'start' }, tab);
    return null;
  } catch {
    const request = requests.find(item => item.requestId === message.requestId && ['pending', 'paused'].includes(item.state));
    if (!request) throw new Error('This request is no longer waiting.');
    const arm = { tabId, requestId: request.requestId, tabMode: approvalTabMode(message.level), level: cleanLevel(message.level) ?? 'read-only',
      scope: message.scope === 'domain' ? 'domain' : 'origin', patterns: [], client: String(request.client ?? '').slice(0, 80),
      at: Date.now(), groupId: null, origins: Array.isArray(request.origins) ? [...request.origins] : [] };
    armed.set(tabId, arm);
    saveArms();
    await showArm(arm);
    return ARM_ON_SESSION_TAB;
  }
}
const ARM_ON_SESSION_TAB = 'Click the FAI Browser icon on the FAI tab to approve.';

// The chat panel page itself: Chrome's side panel or Firefox's sidebar (panel.html, never opened as a tab: no sender tab).
function fromChatPanel(sender) {
  return typeof sender?.url === 'string' && sender.url.split(/[?#]/)[0] === chrome.runtime.getURL('panel.html') && !sender.tab;
}

// A strip click always names what was on screen. Check it again after native permission and at lease binding;
// changing the selected tab during either await must never approve a different page or another task's controls.
const PANEL_CONTROLS = new Set(['start', 'pause', 'stop', 'deny', 'approval_attempt', 'bundle_decision']);
async function panelClick(message) {
  const recheck = async () => {
    const page = await tabBesideChat(message.windowId);
    if (!page || page.tabId !== message.tabId || page.origin !== message.origin) throw new Error('The page changed. Nothing was shared.');
    const tab = await chrome.tabs.get(page.tabId);
    if (tab.incognito || originOf(tab.url ?? '') !== page.origin) throw new Error('The page changed. Nothing was shared.');
    return tab;
  };
  const tab = await recheck();
  if (message.type === 'bundle_decision') {
    const bundle = bundleViews().find(b => b.id === message.bundleId && b.tabId === tab.id);
    if (!bundle) throw new Error('This approval is for another tab.');
  } else {
    const id = message.requestId ?? session?.requestId;
    const request = requests.find(r => r.requestId === id);
    if (!request || !here(request)) throw new Error('This request is not for this browser.');
    const bound = request.currentTabPage?.tabId ?? currentTabPages.get(id)?.page?.tabId ?? request.lease?.tabId
      ?? request.invite?.tabId ?? [...armed.values()].find(a => a.requestId === id)?.tabId;
    const origins = request.currentTab && request.state === 'pending' ? [currentTabPages.get(id)?.page?.origin].filter(Boolean) : request.origins;
    const onTask = session?.requestId === id && session.tabId === tab.id && session.tabs?.some(entry => entry.tabId === tab.id);
    if ((bound !== undefined && bound !== tab.id && !onTask)
      || (['start', 'approval_attempt'].includes(message.type) && !originCovered(message.origin, origins))) {
      throw new Error('This request is for another tab or site.');
    }
    if (['pause', 'stop'].includes(message.type) && (message.requestId !== session?.requestId || session?.requestId !== id || session.tabId !== tab.id)) {
      throw new Error('This task is for another tab.');
    }
  }
  return { ...tab, approvalGuard: recheck, modalPattern: taskOriginPattern(message.origin) };
}

// FAI chats (spec #84 "The page beside the chat"). The tab beside the chat panel: the active tab of the window the
// panel names (last-focused for older panels), when it is a normal http(s) page this extension can read. The daemon makes a
// pending invite for it when a turn starts; only the panel's own chat_send carries it (no page, no client API).
async function tabBesideChat(windowId = null) {
  const [tab] = await chrome.tabs.query(Number.isInteger(windowId) ? { active: true, windowId } : { active: true, lastFocusedWindow: true }).catch(() => []);
  if (!Number.isInteger(tab?.id) || tab.incognito || !/^https?:\/\//.test(tab.url ?? '')) return null;
  return { tabId: tab.id, origin: new URL(tab.url).origin, ...(Number.isInteger(windowId) ? { windowId } : {}) };
}

// Open automatic invites by tab id ({inviteId, origin}): ended when their tab closes or leaves its site.
const chatInvites = new Map();

function endChatInvite(tabId, reason) {
  const invite = chatInvites.get(tabId);
  if (!invite) return;
  chatInvites.delete(tabId);
  if (connected) ignore(send('invite_cancel', { inviteId: invite.inviteId, reason }));
}

// The panel's message: forwarded with the tab beside it; the invite the daemon made is the worker's to watch.
const chatPageHolds = new Map();
function endChatPageHold(id) {
  const hold = chatPageHolds.get(id);
  if (!hold) return;
  chatPageHolds.delete(id);
  clearTimeout(hold.timer);
  hold.release?.();
  ignore(showApproval());
}

async function sendChatMessage(body) {
  const { page, windowId, ...content } = body;
  const hold = page ? chatPageHolds.get(page.intentId) : null;
  const currentTab = await tabBesideChat(page?.windowId ?? windowId);
  let retryable = false;
  const validate = async () => {
    const tab = await tabBesideChat(page?.windowId ?? windowId);
    if (!hold || chatPageHolds.get(page.intentId) !== hold || page.tabId !== hold.tabId || page.origin !== hold.origin
      || tab?.tabId !== page.tabId || tab.origin !== page.origin || !['read-only', 'full'].includes(page.level)
      || !await hasSitePermission([taskOriginPattern(page.origin)])) throw new Error('The page changed or site access expired. Nothing was shared.');
    const actual = await chrome.tabs.get(tab.tabId);
    if (actual.incognito || originOf(actual.url ?? '') !== page.origin) throw new Error('The page changed. Nothing was shared.');
    return actual;
  };
  try {
    if (page) await validate();
    const reply = await send('chat_send', { ...content, currentTab, ...(page ? { pageOrigin: page.origin } : {}) });
    const { invite, pageRequestId, ...answer } = reply ?? {};
    if (invite && Number.isInteger(invite.tabId) && typeof invite.inviteId === 'string' && invite.tabId === currentTab?.tabId) {
      chatInvites.set(invite.tabId, { inviteId: invite.inviteId, origin: currentTab.origin });
    }
    if (page) {
      try {
        const tab = await validate();
        const requestId = invite?.requestId ?? pageRequestId;
        if (typeof requestId !== 'string') throw new Error('The chat page request is unavailable. Nothing was shared.');
        const request = requests.find(item => item.requestId === requestId);
        // A fresh invite is made for this exact origin. Reusing a request must never regrant its other sites.
        if (request && (request.origins?.length !== 1 || request.origins[0] !== page.origin)) throw new Error(
          "This chat's request covers other sites. Review it to change access.");
        if (!request && !invite) throw new Error('The chat page request is unavailable. Nothing was shared.');
        await startSession({ requestId, level: page.level, automaticPopups: AUTOMATIC_POPUPS_POLICY },
          { ...tab, approvalGuard: validate, modalPattern: taskOriginPattern(page.origin) });
      } catch (error) {
        await send('chat_stop', { chatId: answer.chatId }).catch(() => {});
        if (invite?.inviteId) await send('invite_cancel', { inviteId: invite.inviteId }).catch(() => {});
        throw error;
      }
    }
    return answer;
  } catch (error) {
    // The panel retries a discarded upload once. It is still the original click, with its original deadline.
    retryable = error.code === 'unknown_file';
    throw error;
  } finally { if (page && !retryable) endChatPageHold(page.intentId); }
}

/**
 * A FAI chat's automatic invite (the request view's invite is `automatic`, with its tabId): Use or Act in the approval
 * window binds the tab beside the chat the invite named, not whichever tab is active. null for any other request.
 */
async function tabForChatInvite(requestId) {
  const request = requests.find(item => item.requestId === requestId);
  const invite = request?.invite;
  if (invite?.automatic !== true || !Number.isInteger(invite.tabId)) return null;
  const tab = await chrome.tabs.get(invite.tabId).catch(() => null);
  if (!/^https?:\/\//.test(tab?.url ?? '') || (request.currentTab ? !originCovered(new URL(tab.url).origin, request.origins) : new URL(tab.url).origin !== invite.origin)) {
    if (request.currentTab) throw new Error('The task tab closed or left its approved sites. Nothing was shared.');
    throw new Error('The tab beside the chat closed or left its site. Nothing was shared.');
  }
  chatInvites.delete(invite.tabId);
  return tab;
}

// The toolbar popup itself (popup.html, not the approval window popup.html?window=1, never a page or content script).
function fromToolbarPopup(sender) {
  return typeof sender?.url === 'string' && sender.url.split('?')[0] === chrome.runtime.getURL('popup.html')
    && !sender.url.includes('window=1') && !sender.tab;
}

// Keep the exact click through popup closure. Other FAI permission clicks cancel overlapping intents before
// asking; otherwise an exact host addition can finish the click, including access allowed in browser settings.
const inviteIntents = new Map();
const usedInviteIntents = new Set();
const inviteRecords = Object.create(null);
let inviteSave = Promise.resolve();
function saveInviteRecords() {
  const snapshot = JSON.parse(JSON.stringify(inviteRecords));
  inviteSave = inviteSave.then(() => chrome.storage.session.set({ pendingInvites: snapshot }));
  return inviteSave;
}
const inviteRecovery = Promise.resolve(chrome.storage.session?.get?.(['pendingInvites']) ?? {}).then(saved => {
  for (const [id, record] of Object.entries(saved.pendingInvites ?? {})) {
    usedInviteIntents.add(id);
    inviteRecords[id] = record;
    if (!record || record.deadline <= Date.now() || !['awaiting', 'granted'].includes(record.state)) continue;
    if (record.message?.intentId !== id || !Number.isInteger(record.message.tabId)) continue;
    inviteRecords[id] = record;
    ignore(inviteAgent(record.message, record));
  }
}).catch(() => {});

const INVITE_CHANGED = 'This tab closed or left its origin. Nothing was approved. Open the popup again.';

function cancelOverlappingInvites(patterns, except = null) {
  const overlaps = (pattern, origin) => {
    if (['<all_urls>', 'https://*/*', 'http://*/*'].includes(pattern)) return pattern === '<all_urls>' || origin.startsWith(pattern.split('*')[0]);
    const match = /^(https?):\/\/(\*\.)?([^/]+)\/\*$/.exec(pattern);
    if (!match) return false;
    const url = new URL(origin);
    return url.protocol === `${match[1]}:` && (url.hostname === match[3] || Boolean(match[2] && url.hostname.endsWith(`.${match[3]}`)));
  };
  for (const [id, intent] of inviteIntents) if (id !== except && patterns.some(pattern => overlaps(pattern, intent.origin))) {
    endInviteIntent(intent, 'Another site-access request replaced this invite. Nothing was approved.');
  }
}

function inviteAgentLabel(agent) {
  const host = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' }[agent?.host] ?? 'Agent';
  return `${host} · ${String(agent?.repo ?? 'unknown')}`;
}

function endInviteIntent(intent, message) {
  intent.error = new Error(message);
  if (intent.record) { intent.record.state = 'cancelled'; ignore(saveInviteRecords()); }
  intent.answer(false);
}

async function checkInviteAccess(intent) {
  if (intent.answered && !intent.error && await hasSitePermission([intent.pattern])) intent.answer(true);
}

// The popup's Invite click: check the shown tab now, and again immediately before and after the lease is bound.
async function inviteAgent(message, restored = null) {
  const level = cleanLevel(message.level);
  if (!level) throw new Error('Choose Use or Act for the invite.');
  if (!Number.isInteger(message.tabId) || typeof message.origin !== 'string') throw new Error('Open the popup on the tab to invite to.');
  const intentId = typeof message.intentId === 'string' ? message.intentId.slice(0, 100) : null;
  if (!restored && intentId && (usedInviteIntents.has(intentId) || Object.hasOwn(inviteRecords, intentId))) throw new Error('This invite click was already used.');
  if (intentId) {
    usedInviteIntents.add(intentId);
    if (usedInviteIntents.size > 200) usedInviteIntents.delete(usedInviteIntents.values().next().value);
  }
  let answer;
  const access = new Promise(resolve => { answer = resolve; });
  const intent = { tabId: message.tabId, origin: message.origin, level,
    sessionId: typeof message.sessionId === 'string' && message.sessionId ? message.sessionId.slice(0, 64) : null,
    text: typeof message.text === 'string' ? message.text.slice(0, 500) : '', at: restored?.at ?? Date.now(), answer, error: null,
    answered: restored?.state === 'granted', record: restored,
    pattern: taskOriginPattern(message.origin) };
  intent.record ??= { message: { ...message }, at: intent.at, deadline: intent.at + SITE_ACCESS_WAIT_MS, state: 'awaiting' };
  if (intentId) {
    for (const previous of inviteIntents.values()) if (previous.tabId === intent.tabId) {
      endInviteIntent(previous, 'A newer invite replaced this click. Nothing was approved.');
    }
    inviteIntents.set(intentId, intent);
  }
  const releaseOrigin = globalThis.faiCompat?.holdOrigin?.(intent.origin);
  try {
    const waitMs = restored ? restored.deadline - intent.at : await siteAccessWaitMs();
    if (intentId) {
      if (!restored) intent.record.deadline = intent.at + waitMs;
      inviteRecords[intentId] = intent.record;
      await saveInviteRecords();
    }
    const owns = () => {
      if (intent.error) throw intent.error;
      if (intentId && inviteIntents.get(intentId) !== intent) throw new Error('A newer invite replaced this click. Nothing was approved.');
    };
    const needsAccess = intentId && (approvalTabMode(level) === 'multiple'
      || Boolean(chrome.runtime.getManifest?.()?.browser_specific_settings?.gecko));
    const guard = async (requireAccess = false) => {
      owns();
      if (Date.now() - intent.at >= waitMs) throw new Error(POPUP_GAVE_UP);
      if (requireAccess && needsAccess && !await hasSitePermission([intent.pattern])) {
        throw new Error('Browser site access was not granted. Nothing was approved.');
      }
      if (message.surface === 'panel') {
        const page = await tabBesideChat(message.windowId);
        if (page?.tabId !== intent.tabId || page.origin !== intent.origin) throw new Error(INVITE_CHANGED);
      }
      const tab = await chrome.tabs.get(intent.tabId).catch(() => null);
      owns();
      if (Date.now() - intent.at >= waitMs) throw new Error(POPUP_GAVE_UP);
      if (!tab || tab.incognito || originOf(tab.url ?? '') !== intent.origin
        || (tab.pendingUrl && originOf(tab.pendingUrl) !== intent.origin)) throw new Error(INVITE_CHANGED);
      return tab;
    };
    const [active] = restored ? [await chrome.tabs.get(intent.tabId)] : await chrome.tabs.query(message.surface === 'panel' && Number.isInteger(message.windowId)
      ? { active: true, windowId: message.windowId } : { active: true, currentWindow: true });
    if (active?.id !== intent.tabId || originOf(active?.url ?? '') !== intent.origin) {
      throw new Error('This tab changed since the popup opened. Nothing was shared: open the popup again.');
    }
    await guard();
    if (needsAccess) {
      await checkInviteAccess(intent);
      const result = await boundedAccess(access, Math.max(0, waitMs - (Date.now() - intent.at)));
      if (intent.error) throw intent.error;
      if (result.timedOut) throw new Error(POPUP_GAVE_UP);
      if (!result.granted || !await hasSitePermission([intent.pattern])) {
        throw new Error('Browser site access was not granted. Nothing was approved.');
      }
    }
    if (!connected) await waitForAttempt(CONNECT_WAIT_MS);
    if (!connected) throw new Error('Connect to the FAI service first.');
    const tab = await guard(true);
    if (intent.record) { intent.record.state = 'binding'; await saveInviteRecords(); }
    owns();
    await startSession({ type: 'start', level,
      automaticPopups: message.automaticPopups === AUTOMATIC_POPUPS_POLICY ? AUTOMATIC_POPUPS_POLICY : null,
      invite: { sessionId: intent.sessionId, text: intent.text, tabId: intent.tabId, origin: intent.origin } },
    { ...tab, approvalGuard: () => guard(true) });
    return { inviteId: session?.inviteId ?? null, requestId: session?.requestId ?? null };
  } finally {
    if (intentId && inviteIntents.get(intentId) === intent) inviteIntents.delete(intentId);
    if (intent.record) { intent.record.state = 'done'; ignore(saveInviteRecords()); }
    releaseOrigin?.();
  }
}

// A bounded timer for explicit pointer actions, independent of debugger permission and page visibility. Sender
// checks bind both ends of the wait to the same active lease; a minimized task window remains supported.
function automaticInputPermitted(current) {
  const guard = current?.automaticGuard;
  return !guard || guard.leaseId === current.leaseId && guard.tabId === current.tabId
    && current.automaticPopups === AUTOMATIC_POPUPS_POLICY && Date.now() < guard.deadline
    && (!guard.commandId || !cancelled.has(guard.commandId));
}

async function clickDelay(message, sender) {
  const current = session;
  const leaseId = current?.leaseId;
  const permitted = () => sender.id === chrome.runtime.id && Number.isInteger(sender.frameId) && sender.frameId >= 0
    && (sender.frameId === 0 || globalThis.faiFrames?.frameApproved(originOf(sender.url || '')) === true)
    && sender.tab?.id === current?.tabId && current?.status === 'active' && current.leaseId === leaseId && session === current
    && automaticInputPermitted(current);
  if (!permitted()) return { ok: false, reason: 'not_leased' };
  if (!Number.isInteger(message.ms) || message.ms < 0 || message.ms > 450) return { ok: false, reason: 'invalid' };
  await new Promise(resolve => setTimeout(resolve, message.ms));
  return permitted() ? { ok: true, paced: true } : { ok: false, reason: 'not_leased' };
}

// A child page asks whether its selected point is reachable through every approved ancestor frame. The broker
// derives the path from its own observed frame records; page messages cannot name another frame or tab.
async function framePointCheck(message, sender) {
  const current = session;
  const leaseId = current?.leaseId;
  const permitted = () => sender.id === chrome.runtime.id && Number.isInteger(sender.frameId) && sender.frameId >= 0
    && sender.tab?.id === current?.tabId && current?.status === 'active' && session === current
    && current.leaseId === leaseId
    && automaticInputPermitted(current)
    && (sender.frameId === 0 ? sessionCovers(sender.url ?? '')
      : globalThis.faiFrames?.frameApproved(originOf(sender.url ?? '')) === true);
  const point = message.point;
  if (!permitted() || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)
    || point.x < 0 || point.y < 0 || point.x > 100_000 || point.y > 100_000
    || (sender.frameId !== 0 && typeof globalThis.faiFrames?.validatePoint !== 'function')) return { ok: false };
  await assertTab();
  if (!permitted()) return { ok: false };
  const valid = sender.frameId === 0 || await globalThis.faiFrames.validatePoint(current.tabId, sender.frameId, { x: point.x, y: point.y });
  return permitted() ? { ok: true, valid: valid === true } : { ok: false };
}

function popupState() {
  return {
    status: session?.status ?? null,
    session: sessionView(),
    userSaves,
    connection: connectionView(),
    requests: requestsView(),
  };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === 'annotate') return;
  if (message?.kind === 'fai.beforeprint') {
    respond({ ok: printNotice(sender) });
    return;
  }
  if (message?.kind === 'fai.framePoint') {
    framePointCheck(message, sender).then(respond, () => respond({ ok: false }));
    return true;
  }
  if (message?.kind === 'fai-click-delay') {
    clickDelay(message, sender).then(respond, () => respond({ ok: false, reason: 'unavailable' }));
    return true;
  }
  // input.js's trusted-input steps: answered by trusted-input.js only.
  if (message?.kind === 'fai-trusted-input') return;
  if (sender.id !== chrome.runtime.id) return;
  // Everything below is for the extension's own pages (popup, approval window, request modal, chat panel). FAI's
  // content scripts carry the extension id too but run in the page's renderer, so they get none of it: their own
  // messages (above) are the only ones they send.
  if (typeof sender.url !== 'string' || !sender.url.startsWith(chrome.runtime.getURL(''))) {
    respond({ error: 'Only the FAI Browser popup and its own windows can send this' });
    return;
  }
  (async () => {
    let note = null;
    if (message.surface === 'panel' && !fromChatPanel(sender)) throw new Error('Unsupported panel control');
    const stripClick = fromChatPanel(sender) && PANEL_CONTROLS.has(message.type);
    if (stripClick && message.surface !== 'panel') throw new Error('Unsupported panel control');
    const panelTab = stripClick ? await panelClick(message) : null;
    if (message.type === 'site_access_begin') {
      await inviteRecovery;
      if (fromChatPanel(sender) && message.surface === 'panel' && typeof message.intentId === 'string') {
        const page = await tabBesideChat(message.windowId);
        if (!page || page.tabId !== message.tabId || page.origin !== message.origin) throw new Error('The page changed. Nothing was shared.');
        for (const id of chatPageHolds.keys()) endChatPageHold(id);
        const release = globalThis.faiCompat?.holdOrigin?.(page.origin);
        const timer = setTimeout(() => endChatPageHold(message.intentId), await siteAccessWaitMs());
        chatPageHolds.set(message.intentId, { ...page, release, timer });
      }
      cancelOverlappingInvites(Array.isArray(message.patterns) ? message.patterns.filter(item => typeof item === 'string') : [], message.intentId);
    } else if (message.type === 'arm_begin') {
      modalSender(message, sender);
      const intent = modalIntents.get(message.tabId);
      if (!intent || intent.token !== message.token || armed.get(message.tabId) !== intent.arm) throw new Error(ARM_DECLINED);
      intent.started = Date.now();
    } else if (message.type === 'arm_prepare') {
      return await prepareModalApproval(message, sender);
    } else if (message.type === 'arm_approve') {
      return await finishModalApproval(message, sender);
    } else if (message.type === 'arm_track') {
      return await trackModalGrant(message, sender);
    } else if (message.type === 'arm_report') {
      // The page modal's own events (shown, the click, a site-access prompt that does not answer): logged only.
      modalSender(message, sender);
      await loadArms();
      const arm = [armed.get(message.tabId), recentArms.get(message.tabId)].find(item => item?.requestId === message.requestId);
      if (!arm || !['shown', 'attempt', 'waiting', 'failed'].includes(message.step)) throw new Error(ARM_DECLINED);
      reportApproval({ requestId: arm.requestId, surface: 'page_modal', step: message.step, reason: message.reason, origin: arm.origin });
      return { ok: true };
    } else if (message.type === 'approval_attempt') {
      // The popup's or approval window's Approve or Open click, sent right after the browser's site-access prompt
      // opened in it and before the popup waits for the answer: logged, and bounded (popupAttempt).
      const surface = approvalSurface(sender);
      if (!['popup', 'window'].includes(surface) || typeof message.requestId !== 'string' || typeof message.attemptId !== 'string') {
        throw new Error('Unsupported control');
      }
      await popupAttempt(message, surface);
    } else if (message.type === 'start') {
      // `attemptId`: a popup click given up meanwhile approves nothing (popupAttemptDone).
      popupAttemptDone(message);
      // `onSessionTab`: "Approve on the FAI tab" (approveOnSessionTab); else the popup's own activeTab gesture.
      const surface = approvalSurface(sender);
      // Content scripts and daemon command fields cannot opt into automatic work. Only disclosed approval UIs
      // supply this marker; the daemon must echo it in its grant before the session enables the resolver.
      const approvalMessage = { ...message, automaticPopups: (fromChatPanel(sender) || fromToolbarPopup(sender) || (sender.url === chrome.runtime.getURL(APPROVAL_PAGE)
        && (!sender.tab || sender.tab.windowId === requestWindowId))) && ['popup', 'window'].includes(surface)
        && message.automaticPopups === AUTOMATIC_POPUPS_POLICY ? AUTOMATIC_POPUPS_POLICY : null };
      const currentRequest = requests.find(item => item.requestId === message.requestId);
      if (message.currentTab === true && !currentRequest) throw new Error('The current-tab request has not loaded.');
      if (currentRequest?.currentTab && currentRequest.state === 'pending') {
        await startSession(approvalMessage, await tabForCurrentRequest(message.requestId, sender));
      } else if (panelTab) await startSession(approvalMessage, panelTab);
      else if (message.onSessionTab === true) note = await approveOnSessionTab(approvalMessage);
      else await startSession(approvalMessage, await tabForChatInvite(message.requestId));
      if (['popup', 'window'].includes(surface)) {
        reportApproval({ requestId: message.requestId ?? session?.requestId ?? null, surface, step: 'approved', origin: session?.origin ?? null });
      }
    } else if (message.type === 'intent') {
      // The popup is about to request the roots' `patterns` for "Open <host>" with "All of <root>" (see openFromIntent).
      const patterns = Array.isArray(message.patterns) ? message.patterns.filter(managedPattern) : [];
      if (typeof message.requestId !== 'string' || !patterns.length) throw new Error('No request to open');
      openIntent = { intentId: typeof message.intentId === 'string' ? message.intentId : null, requestId: message.requestId, level: cleanLevel(message.level) ?? 'read-only', patterns, scope: message.scope === 'domain' ? 'domain' : 'origin', approve: message.approve === true,
        at: Date.now(), running: null };
    } else if (message.type === 'intent_cancel') {
      if (openIntent && openIntent.intentId === message.intentId && openIntent.requestId === message.requestId) {
        const canceled = openIntent;
        openIntent = null;
        for (const pattern of canceled.patterns) recentGrants.delete(pattern);
        await reconcileSites();
      }
    } else if (message.type === 'pause' || message.type === 'stop') {
      if (!session) throw new Error('Select a tab and start first');
      const status = message.type === 'pause' ? 'paused' : 'stopped';
      await endSession(status, status);
    } else if (message.type === 'forget') {
      // Forget a remembered domain: its host permission goes at once unless the live session uses it.
      await forgetSites(message.root ? [message.root] : []);
      await reconcileSites();
    } else if (message.type === 'open') {
      // "Open <host>": open the request's page in a new task tab and arm it (see openAndArm).
      if (typeof message.requestId !== 'string') throw new Error('No request to open');
      popupAttemptDone(message);
      await openRequest(message);
    } else if (message.type === 'track') {
      // The popup is about to request these patterns in an Approve click (see trackSites); one the browser already
      // holds (the user allowed it by hand, or it was remembered) is never tracked, so never removed (trackNewSites).
      await trackNewSites(message.patterns);
    } else if (message.type === 'bundle_decision' || message.type === 'bundle_show') {
      // Approve or Deny on a bundle (the version shown), or Show approval window: from the approval window or the popup
      // card, an extension page only, never a web page.
      const extensionPage = typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
      if (!extensionPage || typeof message.bundleId !== 'string'
        || (message.type === 'bundle_decision' && (!Number.isInteger(message.version) || !['approve', 'deny'].includes(message.decision)))) {
        throw new Error('Approvals come from the FAI Browser window only.');
      }
      if (message.type === 'bundle_show') showBundleAgain(message.bundleId);
      else await decideBundle(message.bundleId, message.version, message.decision);
    } else if (message.type === 'arm_level') {
      // Legacy level-selection messages update metadata only; no icon click grants that level (startSession
      // checks Testing against the listed environments again).
      await loadArms();
      const arm = armed.get(message.tabId);
      const level = cleanLevel(message.level);
      if (!arm || !level) throw new Error('This page is no longer waiting for approval.');
      // Never above what the agent asked for (the prompt offers no higher level either).
      const request = requests.find(item => item.requestId === arm.requestId);
      const asked = cleanLevel(request?.level ?? request?.mode) ?? 'read-only';
      if (request && level === 'testing' && asked !== 'testing') throw new Error('The agent did not ask for that level.');
      arm.level = level;
      saveArms();
      ignore(showArm(arm));
    } else if (message.type === 'move') {
      // "Open here": a request that waits in another browser moves to this one (it then shows here as usual).
      if (typeof message.requestId !== 'string') throw new Error('No request to move');
      if (!connected) throw new Error('Connect to the FAI service first.');
      await send('move', { requestId: message.requestId });
    } else if (message.type === 'deny') {
      if (typeof message.requestId !== 'string') throw new Error('No request to deny');
      const deniedRequest = requests.find(item => item.requestId === message.requestId);
      if (message.currentTab === true && !deniedRequest) throw new Error('The current-tab request has not loaded.');
      if (deniedRequest?.currentTab && deniedRequest.state === 'pending' && here(deniedRequest) && message.ask !== true) {
        const entry = await currentTabClick(message.requestId, sender);
        if (!entry.page) message = { ...message, reason: 'cannot_share' };
      }
      // Declining only the agent's ask leaves the request, and any tab armed for it (a paused task resumed in a new
      // tab), as they were.
      if (message.ask !== true) for (const arm of [...armed.values()]) if (arm.requestId === message.requestId) await disarm(arm.tabId);
      // Which surface's Deny (or Release) it was: a deny the user did not mean shows where the click came from. A
      // declined ask (the agent asked for more on an approved request) is not a deny of the request.
      reportApproval({ requestId: message.requestId, surface: approvalSurface(sender), step: 'denied',
        reason: message.ask === true ? 'ask_declined' : null });
      await send('deny', { requestId: message.requestId, ...(message.reason === 'cannot_share' ? { reason: 'cannot_share' } : {}), ...(message.ask === true ? { ask: true } : {}) });
    } else if (message.type === 'connect') {
      // Sent when the popup opens or its permissions change: connect with the saved pairing if not connected yet,
      // and re-read the testing environments so the reply's session level is current (no race with onChanged).
      await loadTestingOrigins();
      // The toolbar popup (not the approval window the worker opened by itself) is the user using FAI here.
      const toolbarPopup = typeof sender.url === 'string' && sender.url.split('?')[0] === chrome.runtime.getURL('popup.html')
        && !sender.url.includes('window=1');
      if (!connected) {
        // Opening the popup is a user action: it may take the connection back from this browser's other window.
        if (toolbarPopup && (conflict === 'superseded' || conflict === 'identity')) {
          if (conflict === 'identity') identityResets = 0;
          conflict = null;
        }
        connect();
        await waitForAttempt(1_000);
      }
      if (toolbarPopup) reportUsed();
      // The popup or approval window opened with requests waiting: the user saw their cards.
      for (const request of requests.filter(item => item.state === 'pending' && here(item)).slice(0, 5)) {
        reportApproval({ requestId: request.requestId, surface: approvalSurface(sender), step: 'shown' });
      }
      // The daily check may have found a release since the hello (a service that knows updates said so in it).
      if (connected && updateInfo) await readUpdate().catch(() => {});
    } else if (message.type === 'request_window_shown' || message.type === 'request_window_auto_close') {
      const saved = await chrome.storage.session?.get?.(['approvalWindowId', 'requestWindowPresentation']) ?? {};
      if (sender.url !== chrome.runtime.getURL(APPROVAL_PAGE) || !sender.tab
        || sender.tab.windowId !== saved.approvalWindowId) throw new Error('Unsupported request window');
      const previous = saved.requestWindowPresentation?.windowId === sender.tab.windowId ? saved.requestWindowPresentation : null;
      if (message.type === 'request_window_auto_close') {
        await chrome.storage.session?.set?.({ requestWindowPresentation: { windowId: sender.tab.windowId, entries: previous?.entries ?? [], automatic: true } });
      } else {
        const ids = Array.isArray(message.requestIds) ? message.requestIds : [];
        const entries = ids.filter(id => requests.some(item => item.requestId === id && item.currentTab && item.state === 'pending' && here(item)) && currentTabPages.has(id))
          .map(requestId => ({ requestId, ineligible: !currentTabPages.get(requestId).page }));
        await chrome.storage.session?.set?.({ requestWindowPresentation: { windowId: sender.tab.windowId,
          entries: [...new Map([...(previous?.entries ?? []), ...entries].map(entry => [entry.requestId, entry])).values()], automatic: previous?.automatic ?? false } });
      }
    } else if (message.type === 'state') {
      // The sidebar needs the selected page and approval bundles, without connecting or marking a toolbar use.
      if (fromChatPanel(sender)) return { ...popupState(), panelTab: await tabBesideChat(message.windowId), bundles: bundleViews(),
        arms: [...armed.values()].map(({ tabId, requestId }) => ({ tabId, requestId })) };
    } else if (message.type === 'invite') {
      // "Invite agent": only the toolbar popup or sidebar click creates an invite (never a page, a content script or the
      // approval window); the daemon accepts it only over this paired channel.
      if (!fromToolbarPopup(sender) && !fromChatPanel(sender)) throw new Error('Invite an agent from the FAI Browser popup.');
      await inviteRecovery;
      const invited = await inviteAgent(message);
      return { ...popupState(), invited };
    } else if (message.type === 'invite_access') {
      if (!fromToolbarPopup(sender) && !fromChatPanel(sender)) throw new Error('Invite an agent from the FAI Browser popup.');
      await inviteRecovery;
      const intent = inviteIntents.get(message.intentId);
      if (intent && !intent.error) {
        if (message.granted === true) {
          intent.answered = true;
          if (intent.record.state === 'awaiting') {
            intent.record.state = 'granted';
            await saveInviteRecords();
          }
          await checkInviteAccess(intent);
        }
        else endInviteIntent(intent, 'Browser site access was not granted. Nothing was approved.');
      }
    } else if (message.type === 'invite_cancel') {
      if (!fromToolbarPopup(sender) && !fromChatPanel(sender)) throw new Error('Cancel an invite from the FAI Browser popup.');
      if (typeof message.inviteId !== 'string' && typeof message.requestId !== 'string') throw new Error('No invite to cancel');
      if (!connected) throw new Error('Connect to the FAI service first.');
      await send('invite_cancel', { inviteId: message.inviteId, requestId: message.requestId });
      if (session?.inviteId && (session.inviteId === message.inviteId || session.requestId === message.requestId)) {
        await setStatus('stopped');
      }
    } else if (message.type === 'chat_send') {
      if (!fromChatPanel(sender)) throw new Error('Unsupported control');
      if (!connected) throw new ExtensionError('not_connected', 'Connect to the FAI service first.');
      const { type: _type, currentTab: _forged, ...body } = message;
      return await sendChatMessage(body);
    } else if (PANEL_MESSAGES.has(message.type)) {
      // The panel's other messages, forwarded unchanged (chat_send has its own branch above: the tab beside the chat).
      if (!fromChatPanel(sender)) throw new Error('Unsupported control');
      if (!connected) throw new ExtensionError('not_connected', 'Connect to the FAI service first.');
      const { type, ...body } = message;
      return await send(type, body);
    } else if (message.type === 'agents') {
      // The popup's Invite list and the chat panel's Open agents: the live agent sessions (host, repo name, last
      // activity, whether FAI can wake it).
      if (!fromToolbarPopup(sender) && !fromChatPanel(sender)) throw new Error('Unsupported control');
      if (!connected) return { ...popupState(), agents: { sessions: [], invites: [] } };
      const data = await send('agents').catch(() => ({ sessions: [], invites: [] }));
      return { ...popupState(), agents: cleanAgents(data) };
    } else if (message.type === 'update_install' || message.type === 'update_check') {
      // The popup's update card only: Update (the user's click installs the release) or Check now.
      const popupUrl = chrome.runtime.getURL('popup.html');
      if (typeof sender.url !== 'string' || sender.url.split('?')[0] !== popupUrl) {
        throw new Error('Update FAI Browser from its popup.');
      }
      if (!connected) throw new Error('Connect to the FAI service first.');
      await readUpdate(message.type === 'update_install' ? 'install' : 'check');
    } else if (message.type === 'pair') {
      // The popup's "Pair automatically": ask the native host now, whatever the last attempt said.
      const outcome = await nativePair({ force: true });
      if (outcome !== 'paired') {
        throw new Error(outcome === 'missing'
          ? 'Automatic pairing is not installed. Run the setup command from the README installation instructions.'
          : 'Automatic pairing failed. Run the setup command from the README installation instructions.');
      }
      if (!connected) await waitForAttempt(CONNECT_WAIT_MS);
    } else {
      throw new Error('Unsupported control');
    }
    return note ? { ...popupState(), note } : popupState();
  })().then(respond, error => {
    // An approval attempt that was refused or threw: its reason goes to daemon.log (an Approve that did nothing).
    // Logging never keeps the reply from the page.
    try {
      if (['arm_prepare', 'arm_approve', 'arm_begin', 'start', 'open'].includes(message.type)) {
        const requestId = typeof message.requestId === 'string' ? message.requestId : armed.get(message.tabId)?.requestId ?? null;
        const event = { requestId, surface: approvalSurface(sender) ?? 'popup', step: 'failed', reason: approvalReason(error),
          origin: armed.get(message.tabId)?.origin ?? null };
        // The modal prepares again on every render: a refusal that repeats without a click is logged once.
        if (['arm_prepare', 'arm_begin'].includes(message.type)) reportFailureOnce(event);
        else reportApproval(event);
      }
    } catch {
      // Nothing to log with.
    }
    // A panel call keeps the service's code (chat_too_many, chat_signed_out …): the panel shows FAI's line for it.
    const code = ['stale_approval', 'bundle_changed'].includes(error.code) || (PANEL_MESSAGES.has(message.type) && typeof error.code === 'string');
    respond({ error: error.message, ...(code ? { code: error.code } : {}) });
  });
  return true;
});

// Session-changing browser events. Each pauses the lease with a reason the service maps to a BridgeError.
function startFollow(tab) {
  // An act that opened it waits for this (executeCommand) and reports the new tab's page.
  const current = session;
  const following = followChild(tab).catch(() => {}).finally(() => {
    if (current.childFollow === following) current.childFollow = null;
  });
  current.childFollow = following;
}
// The browser may name a new tab's opener only after its creation event (Chromium for some tabs; issue #30): one more
// look shortly after, still only for a tab a lease tab opened.
const OPENER_RECHECK_MS = 250;
// Tabs created while the session lives (any opener), so a tab that comes to the front with a lease tab as its opener
// is followed only when it is new: a tab the user opened from that page before the request existed is personal and
// never adopted. In worker memory only: a worker restart ends the session anyway, and an unknown tab pauses it.
const MAX_CREATED = 200;
chrome.tabs.onCreated.addListener(tab => {
  if (session?.status !== 'active') return;
  session.created ??= new Set();
  session.created.add(tab.id);
  if (session.created.size > MAX_CREATED) session.created.delete(session.created.values().next().value);
  if (leaseTab(tab.openerTabId)) {
    startFollow(tab);
    return;
  }
  if (tab.openerTabId !== undefined && tab.openerTabId !== null) return;
  const current = session;
  setTimeout(async () => {
    const fresh = await chrome.tabs.get(tab.id).catch(() => null);
    if (fresh && session === current && current.status === 'active' && leaseTab(fresh.openerTabId) && !leaseTab(fresh.id)) {
      startFollow(fresh);
    }
  }, OPENER_RECHECK_MS);
});
chrome.tabs.onActivated.addListener(async info => {
  const current = session;
  if (current?.childFollow) await current.childFollow;
  if (session !== current || current?.closedChildren?.has(info.tabId)) return;
  if (session?.status !== 'active' || info.tabId === session.tabId) return;
  // The user brought another tab of the lease forward: commands follow it.
  if (leaseTab(info.tabId)) {
    session.tabId = info.tabId;
    if (leaseTab(info.tabId).origin) session.origin = leaseTab(info.tabId).origin;
    return;
  }
  // Only a switch inside the leased tab's window matters; working in another window is fine.
  const leased = await chrome.tabs.get(session.tabId).catch(() => null);
  if (leased && leased.windowId !== info.windowId) return;
  // A tab the request's page opened since the session started, whose opener the browser named only now: it is a child
  // (followed, or a child_tab pause naming its origin), never a tab switch by the user. A tab that existed before
  // (never seen created in this session) is the user's own: it pauses the session as a tab switch.
  const tab = current.created?.has(info.tabId) ? await chrome.tabs.get(info.tabId).catch(() => null) : null;
  if (session !== current || current.status !== 'active') return;
  if (tab && leaseTab(tab.openerTabId)) {
    if (!current.childFollow) {
      const following = followChild(tab).catch(() => {});
      current.childFollow = following;
      await following;
      if (current.childFollow === following) current.childFollow = null;
    } else {
      await current.childFollow;
    }
    if (session === current && current.status === 'active' && !current.closedChildren?.has(info.tabId) && !leaseTab(info.tabId) && current.tabId !== info.tabId) {
      endSession('paused', 'child_tab', childOrigin(tab.pendingUrl || tab.url || ''));
    }
    return;
  }
  endSession('paused', 'tab_changed');
});
// An armed tab's events: closed, or any change. A page committed off the request's origins keeps its arm: Use or Act
// there says why nothing can be approved (MOVED_AWAY, logged) and the tab can still come back to the site; the click
// re-checks the tab, which is the authoritative check.
chrome.tabs.onRemoved?.addListener(async tabId => {
  await loadArms();
  if (armed.has(tabId)) ignore(disarm(tabId));
});
chrome.tabs.onUpdated?.addListener(async tabId => {
  await loadArms();
  const arm = armed.get(tabId);
  // Any change (the commit, a title, the load completing): the browser may have reset the per-tab action values at the
  // commit (Firefox does, before the page has finished loading), so the armed look is applied again at once.
  if (arm) ignore(showArm(arm));
});
chrome.action?.onClicked?.addListener(tab => {
  // A stale per-tab toolbar configuration must never approve an old armed level.
  reportUsed();
  ignore(chrome.action.setPopup?.({ tabId: tab?.id, popup: 'popup.html' }));
  ignore(chrome.action.openPopup?.());
});

chrome.tabs.onRemoved?.addListener(async tabId => {
  await inviteRecovery;
  // An invited tab closed before an agent joined: the invite is revoked (the daemon ignores this once joined).
  if (session?.inviteId && tabId === session.homeTabId && connected) {
    ignore(send('invite_cancel', { inviteId: session.inviteId, reason: 'tab_closed' }));
  }
  endChatInvite(tabId, 'tab_closed');
  for (const intent of inviteIntents.values()) if (intent.tabId === tabId) endInviteIntent(intent, INVITE_CHANGED);
  if (session?.status !== 'active' || !leaseTab(tabId)) return;
  if (!leaseTabClosed(tabId)) endSession('paused', 'tab_changed');
});
chrome.tabs.onUpdated?.addListener(async (tabId, info) => {
  await inviteRecovery;
  for (const intent of inviteIntents.values()) {
    if (intent.tabId === tabId && info.url && originOf(info.url) !== intent.origin) endInviteIntent(intent, INVITE_CHANGED);
  }
  if (info.url && chatInvites.has(tabId) && originOf(info.url) !== chatInvites.get(tabId).origin) {
    endChatInvite(tabId, 'origin_changed');
  }
  if (session?.status === 'active' && tabId === session.tabId && info.url && !sessionCovers(info.url)) {
    endSession('paused', 'origin_changed', leftOrigin(info.url));
  } else if (session?.status === 'active' && info.url && leaseTab(tabId) && !sessionCovers(info.url)) {
    // Another tab of the lease left the approved site: it is no longer part of it.
    session.tabs = session.tabs.filter(entry => entry.tabId !== tabId);
  }
});

// A pending approval's tab navigated or redirected: its window stays open (it closes on the decision, on expiry or
// when the lease ends) and says the page has changed since the agent asked. The approval itself stays bound to the
// revision it was asked on, so an act on the new page fails stale.
chrome.tabs.onUpdated?.addListener((tabId, info) => {
  if (!info.url && info.status !== 'loading') return;
  const moved = [...approvals.values()].filter(entry => entry.tabId === tabId && entry.status === 'pending' && !entry.pageChanged);
  for (const entry of moved) entry.pageChanged = true;
  if (moved.length) publishApprovals();
});

// Keepalive: a ping on the open socket every 20 s; in long-poll mode a cheap extension API call instead.
setInterval(() => {
  if (socketOpen) {
    try {
      socket.send(JSON.stringify({ v: 3, type: 'ping' }));
    } catch {
      // onclose handles a dead socket.
    }
  } else if (longPolling || session) {
    ignore(chrome.storage.session?.get?.('keepalive'));
  }
}, PING_MS);

// Survives worker death: when the alarm fires and nothing is connected, reconnect now.
try {
  ignore(chrome.alarms?.create(RECONNECT_ALARM, { periodInMinutes: 0.5 }));
  chrome.alarms?.onAlarm.addListener(alarm => {
    if (alarm?.name !== RECONNECT_ALARM) return;
    // Remembered domains expire on time even when nothing else happens.
    ignore(reconcileSites());
    ignore(expireArms());
    if (socket || longPolling) return;
    // Not paired: the native host may have been installed since (setup ran).
    if (!pairing) {
      ignore(nativePair());
      return;
    }
    // Superseded by this browser's newer connection: try again only after a while (or when the popup opens).
    // A refused id the worker already replaced once: only the popup tries again.
    if (conflict === 'identity') return;
    if (conflict === 'superseded') {
      if (Date.now() - supersededAt < SUPERSEDED_RETRY_MS) return;
      conflict = null;
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    connect();
  });
} catch {
  // No alarms permission in some test contexts.
}

// A pairing edited in the popup (saved on every keystroke) reconnects once typing settles.
let pairingTimer = null;
chrome.storage.onChanged?.addListener((changes, area) => {
  // A testing environment removed in the popup ends a testing grant on it at once (grantedLevel).
  if (area === 'local' && changes.permissions) {
    testingOrigins = cleanTestingOrigins(changes.permissions.newValue);
    revokeTesting();
  }
  // Secret redaction changed in the popup: the next page call uses it.
  if (area === 'local' && changes.secretRedaction) secretRedaction = cleanSecretRedaction(changes.secretRedaction.newValue);
  // The Approve gate's settings: the next approval and page call use them.
  if (area === 'local' && changes.approvals) {
    approvalSettings = cleanApprovalSettings(changes.approvals.newValue);
    ignore(reportSettings());
  }
  // "Remember domain approvals" turned off: every remembered domain's host permission goes at once.
  if (area === 'local' && changes.domainMemory) ignore(reconcileSites());
  // The per-request budget changed in the popup: the daemon applies it to every later call.
  if (area === 'local' && (changes.budget || changes.openRightAway)) {
    if (changes.budget) {
      budget = cleanBudget(changes.budget.newValue);
      budgetLoaded = true;
    }
    if (changes.openRightAway) openRightAway = changes.openRightAway.newValue !== false;
    ignore(reportSettings());
  }
  if (area !== 'local' || !(changes.endpoint || changes.secret)) return;
  clearTimeout(pairingTimer);
  pairingTimer = setTimeout(async () => {
    const saved = await chrome.storage.local.get(['endpoint', 'secret']);
    await usePairing(validPairing(saved.endpoint, saved.secret));
  }, 400);
});

// A host permission the popup just obtained for an approval in progress (see recentGrants).
chrome.permissions?.onAdded?.addListener?.(async added => {
  for (const pattern of added?.origins ?? []) {
    if (managedPattern(pattern)) recentGrants.set(pattern, Date.now());
    const modal = [...modalIntents.values()].find(intent => intent.owned && intent.started && Date.now() - intent.started < ARM_MS && intent.pattern === pattern);
    if (modal && armed.get(modal.arm.tabId) !== modal.arm) ignore(trackSites([pattern]).then(() => {
      if (armed.get(modal.arm.tabId) !== modal.arm) {
        recentGrants.delete(pattern);
        return reconcileSites();
      }
    }));
  }
  openFromIntent(added?.origins ?? []);
  await inviteRecovery;
  for (const intent of inviteIntents.values()) {
    if (intent.error || !['awaiting', 'granted'].includes(intent.record.state) || added?.origins?.length !== 1 || added.origins[0] !== intent.pattern) continue;
    intent.answered = true;
    intent.record.state = 'granted';
    await saveInviteRecords();
    await checkInviteAccess(intent);
  }
});

chrome.runtime.onStartup?.addListener(() => connect());
chrome.runtime.onInstalled?.addListener(() => connect());

// Worker (re)start: there is no session in memory. Restrict storage to extension contexts, show that a
// reconnect is needed, and connect; the hello with session:null tells the service to pause any lease the
// previous worker held. The saved pairing secret is only ever sent to a valid loopback service endpoint.
ignore(chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }));
ignore(chrome.storage.local.set({ status: 'Reconnect required' }));
storeSession({ requests: [], bundles: [], connection: { connected: false, transport: 'none', paired: false, native: null } });
updateBadge();
ignore(loadTestingOrigins());
ignore(loadSecretRedaction());
ignore(loadApprovalSettings());
// No session survives a worker restart, so no domain host permission does either (remembered domains excepted), and
// no tab mark.
ignore(reconcileSites());
unmarkLeftover();
// Armed tabs survive a worker restart (storage.session); one past its 10 minutes is disarmed by the alarm.
ignore(loadArms());
connect();
