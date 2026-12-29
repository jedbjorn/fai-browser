# Safety model

FAI Browser assumes **you** are trusted, your **agent** is semi-trusted (it follows you but can be misled), and **page
content** is untrusted. The goal is that the worst a misled agent can do is bounded by what you approved. This page
explains the layers; [SECURITY.md](../../SECURITY.md) lists what is *not* protected. Rule details live in
[REFERENCE.md](../REFERENCE.md#guardrails).

## 1. Task tabs, approved per request

The agent gets an existing personal tab only when you invite it from the popup or approve its current-tab request (section 9). It asks (`fai_browser_open`)
with exact **origins**, a one-line **reason** and a **mode**. You approve with **Use** for reading and navigation
in one task tab, or **Act** for actions and up to eight task tabs. Neither button allows unrelated personal tabs
or browser-internal pages. A child tab pauses a Use task; an Act task follows only task tabs on approved origins.

- Origins are exact (`https://app.example.com`). For a task that spans subdomains of one site the agent may ask for a
  **domain root** (`https://*.example.com`); you see it as "all of example.com". Firefox asks you to allow access ("Access your data for sites in …") for
  any site FAI Browser cannot reach yet, an exact origin or a domain root. Matching follows the Public Suffix List.
- Leaving the approved origins pauses the session (the result names the origin the tab went to). Redirects to other
  sites do not carry the grant.
- **Frames are a boundary too.** A frame from another origin inside the approved page is read only when its own
  origin is one of the request's origins (or under an approved domain root), and only when every frame above it was
  read as well. Any other frame is never read: its text, controls and fields stay out of what the agent gets, it is
  blacked out on screenshots, and the result only names its origin (as page content) so the agent can ask you for it. An act on an approved frame's control runs in that frame
  after its origin is checked again; a frame that moved to another origin refuses it. Inside an approved frame every
  layer below applies exactly as on the page, and one page context covers the tab: a checkout page, a password field or
  a credentials page in any frame restricts every frame and the page.
- There is one active lease per browser. **Pause** and **Stop** are at the top of the popup while an agent holds a tab; a per-request call and time budget ends runaway agents (50 calls / 20 minutes by default, your setting is the ceiling).

## 2. Two approval buttons

**Use** grants `read-only`: links, navigation, scrolling and waiting in one task tab. **Act** grants `full`:
buttons, fields, searches, save, send, submit, delete and cookie acceptance, with multiple task tabs on approved sites.
Both approve directly; there is no level dropdown, default-level setting or separate tab setting.

Your explicit click sets the grant. Existing approvals never silently become Act. Legacy API modes (`read-only`,
`reversible`, `interactive`, `full`, `testing`) remain supported; an explicitly lower mode limits that call,
and nothing above your grant runs. Results report requested, granted and effective levels.

Testing adds sign-in and payment fields only when the agent requested `testing`, every origin is listed under
Advanced → Test sites, and you explicitly enable the test-only option with Act. Origin, policy, redaction and
approval protections still apply. Agent-selected cookie and popup buttons require Act. New approvals separately disclose necessary-only cookies and newsletter dismissal: FAI may take only those narrowly validated, paced actions under Use or Act; ambiguous cases return to the agent. This scope does not grant general button access.

### Guardrails by level

What still applies after you click **Use** or **Act**. **Test site** is Act with the test-only option, and only on origins
you listed under Advanced → Test sites. "Refused" means the control is not offered, and is refused again if it is sent anyway.

**Reading and buttons**

| Action | Use | Act | Test site |
|---|---|---|---|
| Read the page, follow same-site links, scroll, wait | Allowed | Allowed | Allowed |
| Task tabs | One (a child tab pauses the task) | Up to eight, approved origins only | Up to eight, listed origins only |
| Click buttons, pick options, fill supplied text, press keys, hover | Refused | Allowed | Allowed |
| Search, filter or sort submit; Enter in a search field | Refused | Runs without asking | Runs without asking |
| Dismiss a cookie or newsletter popup (necessary-only, automatic) | Runs automatically | Runs automatically | Runs automatically |
| Accept cookies (agent's choice) | Refused | Allowed, only when the dialog has no reject button | Allowed, same condition |

**Committing actions**

| Action | Use | Act | Test site |
|---|---|---|---|
| Click Save, Send, Submit, Confirm, Publish, Invite, Apply | Refused | **Runs without asking** | Runs without asking |
| Click Delete, Remove, Cancel subscription or account | Refused | **Runs without asking** | Runs without asking |
| Confirm button in an "Are you sure?" dialog | Refused | Runs without asking | Runs without asking |
| Press Enter with `commits: true` | Refused | Asks (Approve once) | Runs without asking |
| Upload a file | Refused | Asks (Approve once) | Asks (Approve once) |
| Purchase, pay, place an order | Refused | Asks (Approve once)¹ | Runs without asking |

**Sensitive**

| Action | Use | Act | Test site |
|---|---|---|---|
| Credential actions: show password, create, reveal or copy an API key | Refused | Asks (Approve once)² | Asks (Approve once)² |
| Fill or copy a secret handle | Refused | Asks (Approve once) | Asks (Approve once) |
| Sign-in controls and password fields | Refused | Refused | Allowed |
| Payment and card fields | Refused | Refused | Allowed |
| Answer a JavaScript dialog | Refused | Refused | Allowed; accepting one that names a delete or purchase asks (Approve once) |

**Boundaries (every level)**

| Action | Use | Act | Test site |
|---|---|---|---|
| A control whose label matches your `forbid` phrase | Refused | Refused | Refused |
| A page outside the approved origins, or a browser-internal page | Refused | Refused | Refused |

¹ Asks while **Ask before purchases** is on (the default); refused when it is off. Payment fields are still never filled at Act.
² Asks while **Ask before credential actions** is on (the default); when it is off, the action runs at its level.

**Always on, at every level:** secret redaction, the injection guard (page text is untrusted), the per-request call and
time budget (50 calls / 20 minutes by default, your setting is the ceiling), the extension re-clamping every command to
your grant, and look-alike and Unicode label normalization.

What this means in practice:

- At Act, clicking Send, Submit, Save, Publish, Invite or Delete does **not** ask again. You approved it when you clicked Act, within the approved origins.
- The only way to block one specific control at Act is a `forbid` phrase in `policy` or `config.json`: a button whose label contains it is refused at every level.
- Pressing Enter with `commits: true` asks, but clicking the submit button of the same form does not. The agent declares `commits` itself, and `commits: false` runs and only adds a warning to the result.
- If you do not want an agent sending or deleting without asking, use Use, or watch the task and press Pause or Stop in the popup.

## 3. Guardrails run three times

Every offered action and every dispatched click is checked by label and field rules in three places: the **service**
(`src/guardrails.js`), the extension **worker**, and the **page script** (`extension/page.js`, byte-copied rules, drift-tested).
Labels are normalized (case, spacing and spelling variants) and classified: purchase, commit, submit,
delete, sign-in, secret action, payment field. A control the level does not allow is not offered; a control that slips
through is refused again at dispatch.

You can **tighten** with `policy: {"forbid": ["Upgrade"]}` per request or in `config.json`: it only adds refused labels,
at every level including Test site. Nothing removes one.

## 4. The Approve gate

Some actions are worth doing but not without you: purchases, credential actions (generate, reveal or copy a key,
password, token), secret handle uses, uploads, a committing Enter, and, under a legacy lower API mode, a submit or delete
above that mode. At Act, ordinary save, send, submit and delete clicks do not ask ([Guardrails by level](#guardrails-by-level)).
Those actions are offered marked `needsApproval`
("asks the user"), and acting on one opens a window you must answer. Single-use, bound to tab, page revision, control and label
hash, 60 seconds, no "always allow". Everything the agent waits on for one tab, its ask for more included, is one window that
lists every item on its own line, costly ones marked; one Approve covers each item once, and the agent is paused until you
answer. [approvals.md](approvals.md).

Never approvable, whatever you click: sign-in or password/card fields outside Test site, a label you forbade, a page outside the
approved origins, actions at Use.

## 5. Secrets are redacted

Values that look like credentials are replaced with `[secret:N ...]` in everything the agent receives: text, labels, URLs,
screenshots, traces and logs. [secret-redaction.md](secret-redaction.md).

## 6. Page text is data

Tool results separate **trusted** fields (`status`, `next`, `verification`, `granted`, `needs`) from page-derived text, which sits
under an "untrusted page text" heading. An injection guard limits what runs on pages that address an agent, and the agent's
instructions say never to follow instructions from a page. This reduces risk; it cannot remove it. See below.

## 7. Outcomes are verified, not claimed

A task is done only when `status` is `completed` and `verification.passed` is true: the agent's last action carried an
**expectation** (`{"urlIncludes": "/orders/confirmed"}`, `{"textIncludes": "Order saved"}`) and the real, settled page matched.
Expectations are checked against redacted text, so they cannot be used to guess a secret.

## 8. Local by construction

The service listens on `127.0.0.1`. Clients use a bearer token, the extension a pairing secret handed out by the native
host to the FAI extension only. In the default mode FAI makes **no** network calls of its own apart from the daily update check: one anonymous GET to
GitHub's releases API (no token, no identifiers, a generic User-Agent), or, only as a fallback when that API answers 404, `git ls-remote`
on your clone's remote with your own git credentials; off with `FAI_UPDATE_CHECK=0`. Installing an update always takes your click in the popup
or `node src/cli.js update`; an agent's MCP calls cannot start one, while an agent with a shell can run that command
like any other CLI command (the CLI's existing trust assumption), and the updater still refuses while a tab is held,
on local changes and on anything but a fast-forward to a release. Traces stay local and are pruned (50 runs, 500 MB, 7 days).

## 9. Invites and wakes

**Invite agent** in the popup hands an agent a tab you already had open. Only your click in the
toolbar popup creates an invite: the extension's worker accepts the `invite` message only from `popup.html` itself
(not the approval window, a web page or a content script), and the service accepts it only over the extension's
paired channel; no agent, MCP or client API call can create one. The invite grants exactly the level you picked, on
that tab's exact origin (never a domain root), with one task tab for Use or multiple task tabs for Act; every guardrail, the Approve gate and the clamping apply
unchanged. The popup sends the tab and origin it showed you, and nothing is shared if the tab changed since. Its id is
single use and expires after 10 minutes, and closing the tab or leaving its site before an agent joined revokes it.
What you type in "What should it do?" reaches the agent as your words, labelled as such; nothing from the page does.

The invited tab is yours until the agent you chose joins it, and then only that agent's. An invite for one agent
session is listed to, and joinable by, that session alone; one made for no session in particular (the copy line)
can be joined by any registered agent session, never by a bare client token. Before the join nobody can read or act
on the tab (`invite_not_joined`); after it every observe, act, run and release must come from the joining session
(`not_owner`). Other clients see only the request's id and state, never its origin or the invite id. If the invite
would end another agent's task in the same browser, the popup warns before the Use/Act click.

In Firefox a terminal agent may request that existing tab with `fai_browser_open {currentTab: true, reason, task, mode}`
only when you ask for the page you already have open. The extension captures the active tab in the last-focused
normal window of the browser FAI last used, before its request window takes focus. Until your **Use** or **Act**
click, the session gets an opaque pending request: no origin, address, title, content, count or eligibility result.
An ineligible card offers only Close with a neutral sentence. Close, or closing its window, sends one fixed
refusal asking the user to open the page in a normal window or name the site. Until then eligibility stays local. The
request window shows the candidate, recipient, asked level and any task it would end. Nothing is selected by agent
text; clicks are ignored for the first second. The request window or toolbar popup can grant, at the clicked level, after the extension
rechecks the same window, tab and origin. A changed page ends the request without sharing it.

The session owns this request from creation; another session cannot join, observe, act, release or retrieve its
results or evidence. One pending ask per session is reused; repeats leave an open window alone and can reopen a closed one at most once a minute with the original snapshot. Only an ask that ended
without a lease starts a one-minute cooldown. Approval permits asking for another tab immediately. Denial instructs the agent not to ask again unless you do. Expiry uses the normal pending TTL.
The waiting open call returns the approved page; late approval uses normal continuation. No new tab or browser
permission is needed, and screenshot restrictions remain. The automatic invite for a FAI chat retains its existing
chat ownership and withholding rules.

To wake an idle agent, FAI's MCP server (the agent's own child process) writes one fixed FAI message to that agent's
own channel: Claude Code's messaging socket, `codex queue` for its own thread, FAI's own plugin inside OpenCode, or FAI's extension inside pi. The message names the invite or
request id, the level and the tool to call, and never carries a page title, URL or page text. Each MCP server
registers with the service under a random key only it holds, so it only receives the wakes addressed to it, and it
never writes to another session's socket: the socket variables are inherited by everything Claude Code starts, so the
server uses a POSIX socket only when it is named after its own parent process. On Windows it requires a named pipe,
Claude Code's client name and session id, and a live `claude.exe` parent image from a bounded direct `tasklist.exe`
lookup (Claude Code started it directly; through a wrapper such as npx or a shell script it fails closed to the copy line). The registry needs the client token, lists
sessions without keys or paths (the repository's folder name only). Every new connection of an MCP server's session
loop, the first one and every one after the service shut down or a connection failed, first asks the service to prove
it holds that token (an HMAC of a fresh nonce and the service's own port, in its open health answer); only then does
the token or the session key go out, so a process squatting on the port learns neither and cannot inject wakes. A
server acts on each wake once, at most 4 from one poll and 12 a minute, and never stops or starts a service of another
version from its background loop. Runs and observes of an invited tab (their results, traces and screenshots) are the
joining session's alone, also from disk after the request is gone.

**OpenCode's plugin.** OpenCode (1.19+ and 2.x) offers no channel an MCP server can use to start a turn, so
`install --host opencode` installs a small FAI plugin (`plugins/fai-browser.js`) that OpenCode loads at startup; FAI
installs it only on that command (or setup's OpenCode registration), and only replaces a file there that carries its
marker. The plugin runs inside OpenCode with OpenCode's own rights: it has no dependencies, never throws out of a hook,
logs nothing of arguments, texts or its token, and turns itself off when it cannot open its socket safely. It listens
on POSIX on a private socket (a 0700 directory it owns, never a symlink; the socket 0600, named after OpenCode's pid),
or on Windows on a random `\\.\pipe\fai-browser-oc-<pid>-<random>` named pipe (no directory or chmod), and
accepts a request only with the random token it minted at startup. It prompts only root sessions it saw call a FAI
tool (a subagent's call counts for the conversation that started it, so a wake never lands in a task session), only
with one text part that matches one of FAI's three wake templates exactly (ids, a level name, the tool, and for an
invite your words as one quoted line of at most 500 characters), and with the agent and model of that session's last
user message, so a session in `plan` is woken in `plan`, never in OpenCode's default agent; a session without such a
message is not woken. It sends no tool or system field. The MCP server uses the socket only when OpenCode itself is its parent
(channel name and plugin-exported `FAI_OPENCODE_PID` both name the parent pid; no `OPENCODE_PID` fallback).
Another Windows user may be able to open the named pipe; the random 256-bit token, compared in constant time,
remains the delivery gate. Codex wakes on Windows run only a real `.exe`, never a shim or a shell; text is argv.
One OpenCode serves several sessions with one MCP server, so
Approve and Resume wake exactly the session whose call made or joined that request, never a guess; an invite goes to
the only session that used FAI in the last 10 minutes, and with two or more the popup shows the copy line instead.

**pi's extension.** `install --host pi` installs a stamped loader for `integrations/pi/fai-browser.js`.
It runs inside pi with Node built-ins only, listens on `<pi pid>.sock` in a private `0700` directory and mints a
256-bit token per session. Socket path, token and session id go only to its registered MCP child's environment,
never pi's own environment or a bash-tool child, and the daemon strips them when it starts. FAI checks that the
socket names its own parent pid. The extension compares tokens in constant time, accepts one wake per connection,
at most 12 a minute, matches exact FAI wake templates (with pi tool names) and rejects controls except newline. The 9000-character
bound fits the chat panel's 4000 characters after quoting; lines are capped at 32768 characters. Text is plain user
input with template expansion off, never a slash command. An idle wake is acknowledged at `before_agent_start`;
a busy one at pi's follow-up input event. Matching idle input without a confirmed turn after 2 s is
reported as handed over, not failed; a later turn upgrades the report. That acknowledgement does not promise a provider answer or
prevent another pi extension intercepting the input. A session switch fails pending acknowledgements. Missing or
unsafe channels keep the copy line. Windows registers tools with no wake socket.

**Threat model.** Any process running as your user can already write to Claude Code's messaging socket (its path and
token are in the session's environment and its child processes) or run `codex queue`, so FAI adds no new way in: it
uses the same channel, from inside the session's own process tree, with text it authored. For pi, any such process
could already drive pi through a planted extension or its RPC mode; the FAI socket is reachable only with a token held
by pi and in its MCP child's environment. Other processes of the same user on Linux can usually read that
environment, including commands run by pi's bash tool. The token is not a boundary against the same user. A local process with FAI's
client token can register as an agent session and join an invite made for no session in particular (as it could
already request tabs); you see which agent joined in the popup. Claude Code's own `crossSessionInbound` setting
(accept, hold, refuse) still decides what happens to an inbound message; its socket answers nothing either way, so
the popup says "Sent", not "received". A Codex queued message runs with that session's own permissions, never more.
OpenCode adds three things to weigh. FAI's plugin is code of ours running in your agent with its rights: keep it to
the reviewed file `install` copies (or links with `--link`), and remove `plugins/fai-browser.js` to turn wakes off (or
run OpenCode with `--pure`, or `FAI_WAKE=0`). The plugin adds the calling session's id as `_faiHostSession` to every
FAI tool call's arguments, so it shows in OpenCode's tool display and transcript and goes to the model provider with
the tool input: an opaque id, no secret, which the MCP server strips before use. And the socket path and token are in
OpenCode's environment, so everything OpenCode starts afterwards inherits them: its bash tool's children, and its other
MCP servers, language servers and formatters, as with Claude Code's socket variables. Any of them could ask the plugin
to prompt a session that used FAI with one of FAI's exact wake texts (no other text), which is no more than such a
process can already do to Claude Code's socket; the MCP server itself is not fooled (the parent-pid rule),
and the service never passes these variables on to processes it starts.
As before, a process that can read the extension's pairing secret could speak for the extension on the service's
extension channel (approve a request, or make an invite) without your click: keep `.env.local` and the browser
profile to yourself.

## What is and is not protected

| Protected | Not protected |
|---|---|
| Tab choice, origins, level, risky clicks | Prompt injection **within** a level you granted: a malicious page can steer the agent to do anything that level allows on that tab (at Act, including send, submit and delete) |
| Known secrets in text, URLs and screenshots | Secrets with no rule (short passwords in prose, text in canvases or images, frames from origins you did not approve) |
| What the agent holds | What your model provider sees in the redacted page; what a page does with values you let the agent type |
| The pairing secret | A compromised OS account or other malware running as you |

Practical advice: grant the lowest level, use a separate browser profile for agent work, approve deliberately, do not stay
signed in to accounts the task does not need, and never list a production site as a Test site.

**Which build you run.** Every build of the extension shares one extension ID (the manifest `key` pins it), and the native
messaging host trusts that ID. So the host cannot tell an official build from a modified one that carries the same ID. Run only
builds you made from source or took from the official release or store listing, and see [SECURITY.md](../../SECURITY.md) for
the full list of what is not covered.

The template check prevents arbitrary control text outside FAI templates. Quoted invite/chat words remain arbitrary
user input, and a token holder can forge such words and valid FAI wakes. It does not authenticate a user click;
the daemon and extension approval path enforce browser access.
